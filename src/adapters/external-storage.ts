import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, open, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import type { ExternalStorage, ExternalStorageDevice } from '../domain/external-storage.js';
import { AppError } from '../domain/errors.js';
import { ProcessRunner, type CommandRunner } from './command.js';

const block = z.object({
  path: z.string().regex(/^\/dev\/[a-zA-Z0-9_./-]+$/),
  type: z.string(),
  tran: z.string().nullable(),
  ro: z.boolean(),
  size: z.number().int().nonnegative(),
  label: z.string().nullable(),
  uuid: z.string().nullable(),
  fstype: z.string().nullable(),
  mountpoints: z.array(z.string().nullable()),
  'maj:min': z.string().regex(/^\d+:\d+$/),
});
type Block = z.infer<typeof block> & { children?: Block[] };
const tree: z.ZodType<Block> = block.extend({ children: z.lazy(() => tree.array()).optional() });
const inventory = z.object({ blockdevices: tree.array() });
type Target = { device: ExternalStorageDevice; block: Block; mount: string | undefined };
const systemMount = (mount: string | null) =>
  mount !== null &&
  /^\/(?:$|boot(?:\/|$)|usr(?:\/|$)|var(?:\/|$)|home(?:\/|$)|etc(?:\/|$))/.test(mount);
const flatten = (node: Block): Block[] => [node, ...(node.children ?? []).flatMap(flatten)];

// Linux dev_t encoding, also used by stat(2). Keep bigint arithmetic to avoid 32-bit truncation.
export function deviceNumber(value: bigint) {
  const major = ((value >> 8n) & 0xfffn) | ((value >> 32n) & 0xfffff000n);
  const minor = (value & 0xffn) | ((value >> 12n) & 0xffffff00n);
  return `${major}:${minor}`;
}
export class LinuxExternalStorage implements ExternalStorage {
  constructor(private runner: CommandRunner = new ProcessRunner(15000, 1024 * 1024)) {}

  private async scan(): Promise<Target[]> {
    try {
      const { stdout } = await this.runner.run(
        'lsblk',
        [
          '--json',
          '--bytes',
          '--tree',
          '--output',
          'PATH,TYPE,TRAN,RO,SIZE,LABEL,UUID,FSTYPE,MOUNTPOINTS,MAJ:MIN',
        ],
        '/',
      );
      const roots = inventory.parse(JSON.parse(stdout)).blockdevices;
      const targets: Target[] = [];
      for (const root of roots) {
        const nodes = flatten(root);
        if (root.tran !== 'usb' || nodes.some((node) => node.mountpoints.some(systemMount)))
          continue;
        for (const node of nodes) {
          if (
            !['disk', 'part'].includes(node.type) ||
            !node.uuid ||
            !node.fstype ||
            ['crypto_LUKS', 'LVM2_member', 'linux_raid_member', 'swap', 'zfs_member'].includes(
              node.fstype,
            )
          )
            continue;
          const mount = node.mountpoints.find((path) => path?.startsWith('/')) ?? undefined;
          let writable = !root.ro && !node.ro;
          if (mount && writable) {
            try {
              await access(mount, constants.W_OK);
            } catch {
              writable = false;
            }
          }
          targets.push({
            block: node,
            mount,
            device: {
              id: createHash('sha256')
                .update(`${node.path}\0${node.uuid}\0${node['maj:min']}`)
                .digest('hex'),
              name: (node.label || `USB ${node.uuid}`)
                .split('')
                .filter((c) => c.charCodeAt(0) > 31 && c.charCodeAt(0) !== 127)
                .join('')
                .slice(0, 100),
              size: node.size,
              mounted: Boolean(mount),
              writable,
            },
          });
        }
      }
      return targets;
    } catch {
      throw new AppError('external_storage_unavailable', 'Could not enumerate USB storage', 503);
    }
  }
  async list() {
    return (await this.scan()).map(({ device }) => device);
  }
  private async target(id: string) {
    const target = (await this.scan()).find(({ device }) => device.id === id);
    if (!target)
      throw new AppError('external_storage_missing', 'USB storage was disconnected', 409);
    if (!target.device.writable)
      throw new AppError('external_storage_readonly', 'USB storage is not writable', 409);
    return target;
  }
  async write(
    id: string,
    filename: string,
    size: number,
    source: () => Promise<import('node:stream').Readable>,
  ) {
    if (
      !/^[^/\\]+\.gcode\.3mf$/.test(filename) ||
      [...filename].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
      Buffer.byteLength(filename) > 240
    )
      throw new AppError('invalid_request', 'Invalid export filename', 400);
    let target = await this.target(id);
    if (!target.mount) {
      try {
        await this.runner.run(
          'udisksctl',
          ['mount', '--block-device', target.block.path, '--no-user-interaction'],
          '/',
        );
      } catch {
        throw new AppError(
          'external_storage_mount_failed',
          'USB mount failed; check server permissions',
          503,
        );
      }
      target = await this.target(id);
    }
    if (!target.mount)
      throw new AppError('external_storage_mount_failed', 'USB storage is not mounted', 503);
    const directory = await open(
      target.mount,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    ).catch(() => {
      throw new AppError('external_storage_missing', 'USB mount is unavailable', 409);
    });
    let created = false;
    // Anchor all file operations to the open mount directory. Unplug/unmount cannot
    // redirect a later write or cleanup to the server's underlying mountpoint.
    const path = join(`/proc/self/fd/${directory.fd}`, filename);
    try {
      if (deviceNumber((await directory.stat({ bigint: true })).dev) !== target.block['maj:min'])
        throw new AppError('external_storage_missing', 'USB mount changed', 409);
      const space = await statfs(`/proc/self/fd/${directory.fd}`, { bigint: true });
      if (space.bavail * space.bsize < BigInt(size))
        throw new AppError('external_storage_full', 'USB storage has insufficient free space', 409);
      const output = await open(path, 'wx', 0o600);
      created = true;
      try {
        let bytes = 0;
        await pipeline(
          await source(),
          new Writable({
            write(chunk: Buffer, _encoding, callback) {
              bytes += chunk.length;
              if (bytes > size) {
                callback(new AppError('storage_size_mismatch', 'Stored file size mismatch', 503));
                return;
              }
              void output.writeFile(chunk).then(() => callback(), callback);
            },
          }),
          { signal: AbortSignal.timeout(120000) },
        );
        if (bytes !== size)
          throw new AppError('storage_size_mismatch', 'Stored file size mismatch', 503);
        await output.sync();
        const current = await this.target(id);
        if (current.mount !== target.mount)
          throw new AppError('external_storage_missing', 'USB mount changed during export', 409);
      } finally {
        await output.close();
      }
    } catch (error) {
      if (created) await unlink(path).catch(() => {});
      if (error instanceof AppError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST')
        throw new AppError('external_file_exists', 'Export file already exists', 409);
      if (code === 'ENOSPC')
        throw new AppError('external_storage_full', 'USB storage is full', 409);
      if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM')
        throw new AppError('external_storage_readonly', 'USB storage is not writable', 409);
      throw new AppError(
        'external_storage_write_failed',
        'USB write failed; check the device',
        503,
      );
    } finally {
      await directory.close();
    }
  }
}
