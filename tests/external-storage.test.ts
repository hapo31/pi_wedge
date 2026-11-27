import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { LinuxExternalStorage, deviceNumber } from '../src/adapters/external-storage.js';
import { ExternalStorageService } from '../src/services/external-storage.js';
import { createApp } from '../src/app.js';
import { SliceOptionsSchema } from '../src/domain/schemas.js';
import {
  ExternalStoragesSchema,
  ExternalWriteResultSchema,
} from '../src/domain/external-storage.js';
import { MODEL, setup } from './helpers.js';

const directories: string[] = [];
const contexts: Awaited<ReturnType<typeof setup>>[] = [];
afterEach(async () => {
  for (const c of contexts.splice(0)) await c.close();
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'pi-wedge-usb-'));
  directories.push(dir);
  const node = {
    path: '/dev/test1',
    type: 'part',
    tran: null,
    ro: false,
    size: 32_000_000_000,
    label: 'USB memory',
    uuid: 'F61A-0EC1',
    fstype: 'exfat',
    mountpoints: [dir] as (string | null)[],
    'maj:min': deviceNumber((await stat(dir, { bigint: true })).dev),
  };
  const root = {
    ...node,
    path: '/dev/test',
    type: 'disk',
    tran: 'usb',
    uuid: null,
    fstype: null,
    mountpoints: [null],
    children: [node],
  };
  const run = vi.fn(async (_command: string, _args: string[], _cwd: string) => ({
    stdout: JSON.stringify({ blockdevices: [root] }),
    stderr: '',
  }));
  const storage = new LinuxExternalStorage({ run });
  return { dir, node, root, run, storage, id: (await storage.list())[0]!.id };
}
async function context(storage: LinuxExternalStorage) {
  const c = await setup();
  contexts.push(c);
  const externalStorage = new ExternalStorageService(c.files, storage);
  const model = await c.files.upload(new File([MODEL], 'cube.stl'));
  const job = c.jobs.create(model.id, SliceOptionsSchema.parse({}), 'cube');
  await c.jobs.idle();
  const id = c.jobs.get(job.id).resultFileId!;
  const app = createApp({ ...c, externalStorage });
  return { ...c, app, id, externalStorage, model };
}
const post = (
  storageId: string,
  extra: Record<string, unknown> = {},
  origin: string | null = 'http://localhost',
): RequestInit => ({
  method: 'POST',
  headers: { ...(origin ? { Origin: origin } : {}), 'Content-Type': 'application/json' },
  body: JSON.stringify({ storageId, ...extra }),
});

describe('Linux USB storage', () => {
  it('lists mounted/unmounted USB partitions without leaking paths; never mounts on read', async () => {
    const f = await fixture();
    f.node.mountpoints = [null];
    expect(await f.storage.list()).toEqual([
      { id: f.id, name: 'USB memory', size: f.node.size, mounted: false, writable: true },
    ]);
    expect(f.run.mock.calls.every(([command]) => command === 'lsblk')).toBe(true);
    f.root.tran = 'nvme';
    expect(await f.storage.list()).toEqual([]);
    f.root.tran = 'usb';
    f.node.mountpoints = ['/'];
    expect(await f.storage.list()).toEqual([]);
  });
  it('writes exact bytes, flushes and never overwrites a file or symlink', async () => {
    const f = await fixture();
    const source = vi.fn(async () => Readable.from(Buffer.from('container')));
    await f.storage.write(f.id, 'cube.gcode.3mf', 9, source);
    expect(await readFile(join(f.dir, 'cube.gcode.3mf'), 'utf8')).toBe('container');
    await expect(f.storage.write(f.id, 'cube.gcode.3mf', 9, source)).rejects.toMatchObject({
      code: 'external_file_exists',
    });
    const protectedFile = join(f.dir, 'protected');
    await writeFile(protectedFile, 'unchanged');
    await symlink(protectedFile, join(f.dir, 'link.gcode.3mf'));
    await expect(f.storage.write(f.id, 'link.gcode.3mf', 9, source)).rejects.toMatchObject({
      code: 'external_file_exists',
    });
    expect(await readFile(protectedFile, 'utf8')).toBe('unchanged');
    expect(source).toHaveBeenCalledOnce();
  });
  it('mounts only a detected USB on explicit write, then rediscovers the mount', async () => {
    const f = await fixture();
    f.node.mountpoints = [null];
    f.run.mockImplementation(async (command) => {
      if (command === 'udisksctl') f.node.mountpoints = [f.dir];
      return { stdout: JSON.stringify({ blockdevices: [f.root] }), stderr: '' };
    });
    await f.storage.write(f.id, 'slice.gcode.3mf', 3, async () => Readable.from('zip'));
    expect(f.run).toHaveBeenCalledWith(
      'udisksctl',
      ['mount', '--block-device', '/dev/test1', '--no-user-interaction'],
      '/',
    );
    expect(await readFile(join(f.dir, 'slice.gcode.3mf'), 'utf8')).toBe('zip');
  });
  it('rejects unknown IDs, readonly, insufficient space, changed mounts and path traversal before reading', async () => {
    const f = await fixture();
    const source = vi.fn(async () => Readable.from('zip'));
    await expect(
      f.storage.write('a'.repeat(64), 'slice.gcode.3mf', 3, source),
    ).rejects.toMatchObject({ code: 'external_storage_missing' });
    f.node.ro = true;
    expect((await f.storage.list())[0]!.writable).toBe(false);
    await expect(f.storage.write(f.id, 'slice.gcode.3mf', 3, source)).rejects.toMatchObject({
      code: 'external_storage_readonly',
    });
    f.node.ro = false;
    await expect(
      f.storage.write(f.id, 'slice.gcode.3mf', Number.MAX_SAFE_INTEGER, source),
    ).rejects.toMatchObject({ code: 'external_storage_full' });
    f.node['maj:min'] = '8:999';
    const changedId = (await f.storage.list())[0]!.id;
    await expect(f.storage.write(changedId, 'slice.gcode.3mf', 3, source)).rejects.toMatchObject({
      code: 'external_storage_missing',
    });
    await expect(f.storage.write(f.id, '../slice.gcode.3mf', 3, source)).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(source).not.toHaveBeenCalled();
    expect(await readdir(f.dir)).toEqual([]);
  });
  it('removes incomplete writes on size mismatch, read failure and disconnect', async () => {
    const f = await fixture();
    for (const text of ['ab', 'abcd']) {
      await expect(
        f.storage.write(f.id, 'slice.gcode.3mf', 3, async () => Readable.from(text)),
      ).rejects.toMatchObject({ code: 'storage_size_mismatch' });
      expect(await readdir(f.dir)).toEqual([]);
    }
    await expect(
      f.storage.write(f.id, 'slice.gcode.3mf', 3, async () => {
        throw new Error('secret');
      }),
    ).rejects.toMatchObject({ code: 'external_storage_write_failed' });
    expect(await readdir(f.dir)).toEqual([]);
    await expect(
      f.storage.write(f.id, 'slice.gcode.3mf', 3, async () => {
        f.node.uuid = 'removed';
        return Readable.from('zip');
      }),
    ).rejects.toMatchObject({ code: 'external_storage_missing' });
    expect(await readdir(f.dir)).toEqual([]);
  });
  it('returns bounded errors on inventory or mount failures', async () => {
    const f = await fixture();
    f.node.mountpoints = [null];
    f.run.mockImplementation(async (command) => {
      if (command === 'udisksctl') throw new Error('secret path');
      return { stdout: JSON.stringify({ blockdevices: [f.root] }), stderr: '' };
    });
    await expect(
      f.storage.write(f.id, 'slice.gcode.3mf', 3, async () => Readable.from('zip')),
    ).rejects.toMatchObject({ code: 'external_storage_mount_failed' });
    f.run.mockResolvedValue({ stdout: 'invalid', stderr: 'secret' });
    await expect(f.storage.list()).rejects.toMatchObject({ code: 'external_storage_unavailable' });
  });
});

describe('trusted LAN USB export', () => {
  it('lists and writes the full latest plate-set download with a stable filename and no printer activity', async () => {
    const f = await fixture();
    const c = await context(f.storage);
    const path = `/preview/${c.id}/external-storage`;
    const list = await c.app.request(path);
    expect(list.status).toBe(200);
    expect(list.headers.get('Cache-Control')).toBe('no-store');
    expect(ExternalStoragesSchema.parse(await list.json()).devices[0]!.id).toBe(f.id);
    const first = await c.app.request(path, post(f.id));
    expect(first.status).toBe(200);
    const result = ExternalWriteResultSchema.parse(await first.json());
    expect(result.filename).toBe(`cube-${c.id}.gcode.3mf`);
    const download = await c.app.request(`/preview/${c.id}/download`);
    expect(await readFile(join(f.dir, result.filename))).toEqual(
      Buffer.from(await download.arrayBuffer()),
    );
    const second = await c.app.request(path, post(f.id));
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: 'external_file_exists' } });
    expect(c.adapter.startPrint).not.toHaveBeenCalled();
    expect(c.adapter.upload).not.toHaveBeenCalled();
  });
  it('rejects missing/cross Origin, invalid IDs, paths, unknown keys, oversized requests and model UUIDs', async () => {
    const f = await fixture();
    const c = await context(f.storage);
    const path = `/preview/${c.id}/external-storage`;
    for (const origin of [null, 'null', 'http://elsewhere.example'])
      expect((await c.app.request(path, post(f.id, {}, origin))).status).toBe(403);
    for (const body of [{ path: '/tmp' }, { other: true }])
      expect((await c.app.request(path, post(f.id, body))).status).toBe(400);
    expect((await c.app.request(path, post('../tmp'))).status).toBe(400);
    expect((await c.app.request(path + '?path=/tmp')).status).toBe(400);
    expect(
      (
        await c.app.request(path, {
          method: 'POST',
          headers: { Origin: 'http://localhost', 'Content-Type': 'text/plain' },
          body: JSON.stringify({ storageId: f.id }),
        })
      ).status,
    ).toBe(415);

    expect((await c.app.request(path, post(f.id, { padding: 'x'.repeat(2048) }))).status).toBe(413);
    expect(
      (await c.app.request(`/preview/${c.model.id}/external-storage`, post(f.id))).status,
    ).toBe(409);
    expect((await c.app.request('/preview/invalid/external-storage')).status).toBe(400);
    const preflight = await c.app.request(path, {
      method: 'OPTIONS',
      headers: { Origin: 'http://elsewhere.example' },
    });
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(await readdir(f.dir)).toEqual([]);
  });
  it('exports appended plates from the latest container rather than the original snapshot', async () => {
    const f = await fixture();
    const c = await context(f.storage);
    await c.app.request(`/preview/${c.id}/data`);
    const child = await c.jobs.createWithParent(
      c.model.id,
      SliceOptionsSchema.parse({}),
      'second',
      c.id,
    );
    await c.jobs.idle();
    const latest = c.jobs.get(child.id).resultFileId!;
    const response = await c.app.request(`/preview/${c.id}/external-storage`, post(f.id));
    expect(response.status).toBe(200);
    const result = ExternalWriteResultSchema.parse(await response.json());
    expect(result.filename).toBe(`second-${latest}.gcode.3mf`);
    const download = await c.app.request(`/preview/${c.id}/download`);
    expect(await readFile(join(f.dir, result.filename))).toEqual(
      Buffer.from(await download.arrayBuffer()),
    );
    expect(result.bytes).toBeGreaterThan(c.files.ready(c.id).size);
  });
  it('serializes USB writes and waits for completion before shutdown', async () => {
    const f = await fixture();
    const c = await context(f.storage);
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const write = vi.spyOn(f.storage, 'write').mockImplementation(() => pending);
    const first = c.externalStorage.write(c.id, f.id);
    await expect(c.externalStorage.write(c.id, f.id)).rejects.toMatchObject({
      code: 'external_storage_busy',
    });
    let stopped = false;
    const stop = c.externalStorage.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    complete();
    await first;
    await stop;
    expect(stopped).toBe(true);
    expect(write).toHaveBeenCalledOnce();
    await expect(c.externalStorage.write(c.id, f.id)).rejects.toMatchObject({
      code: 'dependency_unavailable',
    });
  });
  it('documents the shared schemas, origin restriction, physical side effect and errors', async () => {
    const f = await fixture();
    const c = await context(f.storage);
    const spec = await (await c.app.request('/openapi.json')).json();
    const routes = spec.paths['/preview/{uuid}/external-storage'];
    for (const route of [routes.get, routes.post]) {
      expect(route.security).toEqual([]);
      expect(route.operationId).toBeTruthy();
      for (const status of [400, 404, 409, 503]) expect(route.responses[status]).toBeDefined();
    }
    expect(routes.post.description).toContain('PHYSICAL SIDE EFFECT');
    expect(routes.post.parameters).toContainEqual(
      expect.objectContaining({ name: 'Origin', in: 'header', required: true }),
    );
    expect(routes.post.requestBody.content['application/json'].schema.additionalProperties).toBe(
      false,
    );
  });
});
