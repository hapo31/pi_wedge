"""Append a server-generated Orca 2.4.2 plate without changing existing G-code.

Uses only the Python standard library. Never extracts ZIP paths to the filesystem.
The caller owns the bounded, disposable workspace and subprocess timeout.
"""
import copy
import json
import math
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from xml.parsers import expat
from xml.sax.saxutils import quoteattr
from pathlib import PurePosixPath

CORE = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02'
PROD = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06'
RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
MODEL = '3D/3dmodel.model'
SETTINGS = 'Metadata/model_settings.config'
INFO = 'Metadata/slice_info.config'
PROJECT = 'Metadata/project_settings.config'
SEQUENCE = 'Metadata/filament_sequence.json'
XML_LIMIT = 8 * 1048576


def require(condition):
    if not condition:
        raise ValueError('Unsupported or invalid Orca print container')


def archive(path, limit):
    z = zipfile.ZipFile(path)
    entries = z.infolist()
    names = [e.filename for e in entries]
    require(len(names) <= 2000 and len(names) == len(set(names)))
    require(sum(e.file_size for e in entries) <= limit * 8)
    for e in entries:
        require(not e.flag_bits & 1 and not e.filename.startswith('/') and '\\' not in e.filename)
        require('..' not in PurePosixPath(e.filename).parts)
    return z


def read(z, name):
    require(z.getinfo(name).file_size <= XML_LIMIT)
    value = z.read(name)
    require(len(value) <= XML_LIMIT)
    return value


def xml(z, name):
    value = read(z, name)
    require(b'<!DOCTYPE' not in value.upper() and b'<!ENTITY' not in value.upper())
    return ET.fromstring(value)


def serialize(root):
    namespace = root.tag[1:].split('}')[0] if root.tag.startswith('{') else ''
    ET.register_namespace('', namespace or CORE)
    ET.register_namespace('p', PROD)
    return ET.tostring(root, encoding='utf-8', xml_declaration=True)


def metadata(element, key):
    return element.find(f"metadata[@key='{key}']")


def number(element, key):
    value = metadata(element, key)
    require(value is not None)
    return int(value.get('value'))


def move(item, dx, dy):
    matrix = [float(n) for n in item.get('transform', '1 0 0 0 1 0 0 0 1 0 0 0').split()]
    require(len(matrix) == 12 and all(math.isfinite(n) for n in matrix))
    matrix[9] += dx
    matrix[10] += dy
    item.set('transform', ' '.join(format(n, '.12g') for n in matrix))


def origin(plate, count, size):
    # Orca PartPlate: ceil(sqrt(count)) columns, bed dimension * 1.2 stride.
    cols = math.ceil(math.sqrt(count))
    return ((plate - 1) % cols * size * 1.2, -((plate - 1) // cols) * size * 1.2)


def mesh_objects(z, name):
    # Mesh XML can exceed XML_LIMIT. Keep only object headers, never the vertices
    # or triangles, and preserve the original mesh bytes when writing it back.
    parser = expat.ParserCreate()
    objects = []
    def start(tag, attrs):
        require(tag != 'component')  # Server-generated submodels contain meshes.
        if tag == 'object':
            require(len(objects) < 65535 and int(attrs['id']) > 0)
            objects.append((parser.CurrentByteIndex, attrs))
    def reject(*args):
        require(False)
    parser.StartElementHandler = start
    parser.StartDoctypeDeclHandler = reject
    parser.EntityDeclHandler = reject
    with z.open(name) as src:
        while chunk := src.read(1048576):
            parser.Parse(chunk, False)
    parser.Parse(b'', True)
    require(objects and len({attrs['id'] for _, attrs in objects}) == len(objects))
    return objects


def unique_mesh_ids(model, settings, sources):
    # Bambu/Orca cache shared meshes by numeric ID alone, even across .model
    # paths. Renaming the path is insufficient: every distinct mesh needs a
    # package-wide ID, including model_settings' part/shared-mesh references.
    resources = model.find(f'{{{CORE}}}resources')
    next_id = max((int(e.get('id')) for e in resources), default=0) + 1
    meshes, ids = {}, {}
    for path, (source, name) in sources.items():
        if not (path.startswith('3D/Objects/') and path.endswith('.model')):
            continue
        meshes[path] = mesh_objects(source, name)
        for _, attrs in meshes[path]:
            ids[('/' + path, attrs['id'])] = str(next_id)
            next_id += 1
    for obj in resources:
        parts = {}
        for component in obj.findall(f'{{{CORE}}}components/{{{CORE}}}component'):
            path, old = component.get(f'{{{PROD}}}path'), component.get('objectid')
            if path:
                require((path, old) in ids and old not in parts)
                parts[old] = (path, ids[(path, old)])
        config = settings.find(f"object[@id='{obj.get('id')}']")
        if config is not None:
            for part in config.findall('part'):
                old = part.get('id')
                require(old in parts)
                path, new = parts[old]
                shared = metadata(part, 'mesh_shared')
                if shared is not None:
                    require((path, shared.get('value')) in ids)
                    shared.set('value', ids[(path, shared.get('value'))])
                part.set('id', new)
        for component in obj.findall(f'{{{CORE}}}components/{{{CORE}}}component'):
            path, old = component.get(f'{{{PROD}}}path'), component.get('objectid')
            if path:
                new = ids[(path, old)]
                component.set('objectid', new)
                uuid = component.get(f'{{{PROD}}}UUID')
                if uuid:
                    component.set(f'{{{PROD}}}UUID', f'{int(new):08x}' + uuid[8:])
    return meshes, ids


def write_mesh(src, write, objects, ids, path):
    position = 0
    for offset, attrs in objects:
        while position < offset:
            chunk = src.read(min(1048576, offset - position))
            require(chunk)
            write(chunk)
            position += len(chunk)
        header, quote = bytearray(), None
        while True:
            chunk = src.read(1)
            require(chunk and len(header) < 65536)
            header.extend(chunk)
            if quote:
                if chunk == quote:
                    quote = None
            elif chunk in (b'"', b"'"):
                quote = chunk
            elif chunk == b'>':
                break
        position += len(header)
        attrs = attrs.copy()
        attrs['id'] = ids[('/' + path, attrs['id'])]
        if 'p:UUID' in attrs:
            attrs['p:UUID'] = f"{int(attrs['id']):08x}" + attrs['p:UUID'][8:]
        end = '/>' if header.rstrip().endswith(b'/>') else '>'
        write(('<object' + ''.join(' ' + k + '=' + quoteattr(v) for k, v in attrs.items()) + end).encode())
    while chunk := src.read(1048576):
        write(chunk)


def write_archive(output_path, sources, replacements, meshes, ids, limit):
    total = 0
    with zipfile.ZipFile(output_path, 'x', compression=zipfile.ZIP_DEFLATED, compresslevel=1) as output:
        for target, (source, name) in sources.items():
            require(len(output.namelist()) < 2000)
            with output.open(target, 'w') as dst:
                def write(chunk):
                    nonlocal total
                    total += len(chunk)
                    require(total <= limit * 8)
                    dst.write(chunk)
                if target in replacements:
                    write(replacements[target])
                else:
                    with source.open(name) as src:
                        if target in meshes:
                            write_mesh(src, write, meshes[target], ids, target)
                        else:
                            while chunk := src.read(1048576):
                                write(chunk)
    require(__import__('os').path.getsize(output_path) <= limit)


def repair(input_path, output_path, limit):
    with archive(input_path, limit) as source:
        sources = {name: (source, name) for name in source.namelist()}
        model, settings = xml(source, MODEL), xml(source, SETTINGS)
        meshes, ids = unique_mesh_ids(model, settings, sources)
        write_archive(output_path, sources, {MODEL: serialize(model), SETTINGS: serialize(settings)}, meshes, ids, limit)
        print(json.dumps({'repaired': True}))


def bambu_settings(input_path, output_path, limit):
    # Convert only the three known Orca 2.4.2 enum spellings after slicing.
    # G-code (including its config comments), checksums and models stay intact.
    with archive(input_path, limit) as source:
        project = json.loads(read(source, PROJECT))
        require(isinstance(project, dict))
        for key, old, new in (
            ('ensure_vertical_shell_thickness', 'ensure_all', 'enabled'),
            ('ironing_pattern', 'rectilinear', 'zig-zag'),
            ('support_ironing_pattern', 'rectilinear', 'zig-zag'),
        ):
            if project.get(key) == old:
                project[key] = new
        sources = {name: (source, name) for name in source.namelist()}
        replacements = {PROJECT: json.dumps(project, ensure_ascii=False, indent=2).encode('utf-8')}
        write_archive(output_path, sources, replacements, {}, {}, limit)
        print(json.dumps({'bambu_settings': True}))


def append(parent_path, new_path, output_path, limit):
    with archive(parent_path, limit) as parent, archive(new_path, limit) as new:
        numbers = sorted(int(m[1]) for n in parent.namelist() if (m := re.fullmatch(r'Metadata/plate_([1-9]\d*)\.gcode', n)))
        require(numbers and numbers[-1] < 100)
        require([n for n in new.namelist() if re.fullmatch(r'Metadata/plate_[1-9]\d*\.gcode', n)] == ['Metadata/plate_1.gcode'])
        plate = numbers[-1] + 1
        model = xml(parent, MODEL)
        added_model = xml(new, MODEL)
        settings, added_settings = xml(parent, SETTINGS), xml(new, SETTINGS)
        info, added_info = xml(parent, INFO), xml(new, INFO)
        require(len(added_settings.findall('plate')) == 1 and len(added_info.findall('plate')) == 1)
        printer_model = None
        size = None
        for z in (parent, new):
            project = json.loads(read(z, 'Metadata/project_settings.config'))
            model_name = project.get('printer_model')
            require(model_name in ('Bambu Lab A1 mini', 'Bambu Lab P2S') and project.get('nozzle_diameter') == ['0.4'])
            require(printer_model is None or printer_model == model_name)
            printer_model = model_name
            size = 180 if model_name == 'Bambu Lab A1 mini' else 256
        resources = model.find(f'{{{CORE}}}resources')
        build = model.find(f'{{{CORE}}}build')
        added_resources = added_model.find(f'{{{CORE}}}resources')
        added_build = added_model.find(f'{{{CORE}}}build')
        require(all(e is not None for e in (resources, build, added_resources, added_build)))
        max_id = max((int(e.get('id')) for e in resources), default=0)
        ids = {e.get('id'): str(max_id + i + 1) for i, e in enumerate(added_resources)}
        paths = {}
        for name in new.namelist():
            if name.startswith('3D/Objects/') and name.endswith('.model'):
                paths['/' + name] = f'/3D/Objects/plate_{plate}_{PurePosixPath(name).name}'
            elif name.startswith('Metadata/plate_1'):
                paths['/' + name] = '/' + name.replace('Metadata/plate_1', f'Metadata/plate_{plate}', 1)
        def rename(value):
            return paths.get(value, paths.get('/' + value, '/' + value).lstrip('/') if not value.startswith('/') else value)
        uuid_index = 0
        def references(element):
            nonlocal uuid_index
            for e in element.iter():
                uuid_index += 1
                for key, value in list(e.attrib.items()):
                    if key == f'{{{PROD}}}path':
                        require(value in paths)
                        e.set(key, paths[value])
                    elif key in ('objectid', 'object_id') and not e.get(f'{{{PROD}}}path'):
                        require(value in ids)
                        e.set(key, ids[value])
                    elif key == f'{{{PROD}}}UUID':
                        # Preserve Orca's UUID suffix while assigning a distinct backup ID.
                        e.set(key, f'{plate * 65536 + uuid_index:08x}' + value[8:])
                    elif key == 'value':
                        if e.get('key') == 'object_id':
                            require(value in ids)
                            e.set(key, ids[value])
                        else:
                            e.set(key, rename(value))
        # Moving the grid after a column count change affects only model transforms.
        instance_plate = {}
        for p in settings.findall('plate'):
            for inst in p.findall('model_instance'):
                instance_plate[(str(number(inst, 'object_id')), number(inst, 'instance_id'))] = number(p, 'plater_id')
        instances = {}
        for item in build:
            oid = item.get('objectid')
            index = instances.get(oid, 0)
            instances[oid] = index + 1
            p = instance_plate.get((oid, index))
            require(p is not None)
            before, after = origin(p, numbers[-1], size), origin(p, plate, size)
            move(item, after[0] - before[0], after[1] - before[1])
        for obj in added_resources:
            obj = copy.deepcopy(obj)
            obj.set('id', ids[obj.get('id')])
            references(obj)
            resources.append(obj)
        for item in added_build:
            item = copy.deepcopy(item)
            references(item)
            move(item, *origin(plate, plate, size))
            build.append(item)
        for obj in added_settings.findall('object'):
            obj = copy.deepcopy(obj)
            obj.set('id', ids[obj.get('id')])
            references(obj)
            settings.append(obj)
        added_plate = copy.deepcopy(added_settings.find('plate'))
        references(added_plate)
        metadata(added_plate, 'plater_id').set('value', str(plate))
        settings.append(added_plate)
        sliced_plate = copy.deepcopy(added_info.find('plate'))
        metadata(sliced_plate, 'index').set('value', str(plate))
        info.append(sliced_plate)
        sources = {name: (parent, name) for name in parent.namelist()}
        for old, target in paths.items():
            target = target.lstrip('/')
            require(target not in sources)
            sources[target] = (new, old.lstrip('/'))
        meshes, mesh_ids = unique_mesh_ids(model, settings, sources)
        replacements = {MODEL: serialize(model), SETTINGS: serialize(settings), INFO: serialize(info)}
        for name in ['3D/_rels/3dmodel.model.rels', 'Metadata/_rels/model_settings.config.rels']:
            tree = xml(parent, name)
            for relation in xml(new, name):
                value = copy.deepcopy(relation)
                value.set('Target', rename(value.get('Target')))
                value.set('Id', f'pi-wedge-{plate}-{len(tree)}')
                tree.append(value)
            replacements[name] = serialize(tree)
        sequence = json.loads(read(parent, SEQUENCE))
        sequence[f'plate_{plate}'] = json.loads(read(new, SEQUENCE))['plate_1']
        replacements[SEQUENCE] = json.dumps(sequence).encode()
        write_archive(output_path, sources, replacements, meshes, mesh_ids, limit)
        print(json.dumps({'plate': plate}))


def studio_plate(input_path, output_path, plate, limit):
    """Build a single-plate, sliced-only copy for Studio. Never re-slice."""
    require(1 <= plate <= 100)
    with archive(input_path, limit) as source:
        model, settings, info = (xml(source, name) for name in (MODEL, SETTINGS, INFO))
        for tag in ('resources', 'build'):
            element = model.find(f'{{{CORE}}}{tag}')
            require(element is not None)
            element.clear()
        model.set('xmlns:p', PROD)
        model.set('xmlns:BambuStudio', 'http://schemas.bambulab.com/package/2021')
        selected = next(p for p in settings.findall('plate') if number(p, 'plater_id') == plate)
        selected_info = next(p for p in info.findall('plate') if number(p, 'index') == plate)
        filaments = selected_info.findall('filament')
        require(len(filaments) == 1 and filaments[0].get('type') == 'PLA')
        for instance in selected.findall('model_instance'):
            selected.remove(instance)
        metadata(selected, 'plater_id').set('value', '1')
        metadata(selected, 'gcode_file').set('value', 'Metadata/plate_1.gcode')
        metadata(selected_info, 'index').set('value', '1')
        for item in list(info.findall('plate')):
            if item is not selected_info:
                info.remove(item)
        selected_settings = ET.Element('config')
        selected_settings.append(selected)

        old_prefix = f'Metadata/plate_{plate}'
        new_prefix = 'Metadata/plate_1'
        require(all(old_prefix + suffix in source.namelist() for suffix in ('.gcode', '.gcode.md5')))
        sources = {}
        for name in source.namelist():
            if name.startswith('3D/') and name != MODEL:
                continue
            match = re.match(r'Metadata/plate_([1-9]\d*)(?=[._]|$)', name)
            if match and int(match[1]) != plate:
                continue
            target = new_prefix + name[len(old_prefix):] if match else name
            require(target not in sources)
            sources[target] = (source, name)
        replacements = {
            MODEL: serialize(model),
            SETTINGS: serialize(selected_settings),
            INFO: serialize(info),
        }
        for name in ('_rels/.rels', 'Metadata/_rels/model_settings.config.rels'):
            tree = xml(source, name)
            for relation in list(tree):
                target = relation.get('Target').lstrip('/')
                if re.match(r'Metadata/plate_[1-9]\d*(?=[._]|$)', target):
                    if not target.startswith((old_prefix + '.', old_prefix + '_')):
                        tree.remove(relation)
                        continue
                    target = new_prefix + target[len(old_prefix):]
                    relation.set('Target', '/' + target)
                if target not in sources:
                    tree.remove(relation)
            replacements[name] = serialize(tree)
        if SEQUENCE in sources:
            sequence = json.loads(read(source, SEQUENCE))
            replacements[SEQUENCE] = json.dumps({'plate_1': sequence[f'plate_{plate}']}).encode()
        write_archive(output_path, sources, replacements, {}, {}, limit)


if __name__ == '__main__':
    try:
        if sys.argv[1] == '--bambu-settings':
            bambu_settings(sys.argv[2], sys.argv[3], int(sys.argv[4]))
        elif sys.argv[1] == '--repair':
            repair(sys.argv[2], sys.argv[3], int(sys.argv[4]))
        elif sys.argv[1] == '--studio-plate':
            studio_plate(sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5]))
        else:
            append(sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]))
    except Exception:
        # No paths, archive metadata or tool/config contents in public failures.
        print('Invalid or unsupported print container', file=sys.stderr)
        sys.exit(1)
