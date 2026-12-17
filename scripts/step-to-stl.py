"""Convert STEP solids to binary STL in millimetres with Open CASCADE."""
import json
import math
import os
import struct

from OCP.Bnd import Bnd_Box
from OCP.BRep import BRep_Tool
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Reader
from OCP.StlAPI import StlAPI_Writer
from OCP.TopAbs import TopAbs_FACE, TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS


with open(os.environ['PI_WEDGE_CONVERSION_CONFIG'], encoding='utf-8') as source:
    config = json.load(source)

reader = STEPControl_Reader()
if reader.ReadFile(config['input']) != IFSelect_RetDone:
    raise ValueError('Invalid STEP file')
reader.SetSystemLengthUnit(1.0)
roots = reader.NbRootsForTransfer()
if not roots or reader.TransferRoots() != roots:
    raise ValueError('STEP contains no readable shapes')
shape = reader.OneShape()
if shape.IsNull() or not BRepCheck_Analyzer(shape).IsValid():
    raise ValueError('Invalid STEP shape')
solids = TopExp_Explorer(shape, TopAbs_SOLID)
count = 0
while solids.More():
    count += 1
    solids.Next()
if not count:
    raise ValueError('STEP contains no solid')

bounds = Bnd_Box()
BRepBndLib.AddOptimal_s(shape, bounds, False, False)
low, high = bounds.CornerMin(), bounds.CornerMax()
dimensions = [high.Coord(i) - low.Coord(i) for i in (1, 2, 3)]
if any(not math.isfinite(d) or d <= 0 or d > config['buildSize'] + 1e-7 for d in dimensions):
    raise ValueError('STEP dimensions exceed selected build volume (mm)')

mesh = BRepMesh_IncrementalMesh(
    shape, config['linearDeflection'], False, config['angularDeflection'], False
)
if not mesh.IsDone():
    raise ValueError('STEP meshing failed')
# Bound output before writing it and reject partially meshed solids.
faces = TopExp_Explorer(shape, TopAbs_FACE)
triangles = 0
while faces.More():
    face = TopoDS.Face(faces.Current())
    triangulation = BRep_Tool.Triangulation_s(face, TopLoc_Location())
    if triangulation is None or not triangulation.NbTriangles():
        raise ValueError('STEP contains an unmeshed face')
    triangles += triangulation.NbTriangles()
    if triangles > 1_000_000:
        raise ValueError('STEP mesh exceeds triangle limit')
    faces.Next()
if not triangles:
    raise ValueError('STEP mesh is empty')

writer = StlAPI_Writer()
writer.ASCIIMode = False
if not writer.Write(shape, config['output']):
    raise ValueError('STL export failed')
with open(config['output'], 'rb') as stl:
    stl.seek(80)
    written, = struct.unpack('<I', stl.read(4))
    if written != triangles or os.fstat(stl.fileno()).st_size != 84 + 50 * triangles:
        raise ValueError('Incomplete STL export')
print(json.dumps({'solids': count, 'triangles': triangles, 'dimensionsMm': dimensions}))
