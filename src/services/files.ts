import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { basename } from 'node:path';
import type { ObjectStorage, SliceResult } from '../domain/contracts.js';
import type { FileMetadata, SliceOptions } from '../domain/schemas.js';
import { Uuid, FileSchema } from '../domain/schemas.js';
import { AppError, safeError, logError } from '../domain/errors.js';
import { Repository } from '../adapters/repository.js';
export function validateModel(name: string, bytes: Buffer): 'stl' | 'step' {
  const validation = scanModel(name, bytes);
  for (;;) {
    const result = validation.next();
    if (result.done) return result.value;
  }
}
function* scanModel(name: string, bytes: Buffer): Generator<void, 'stl' | 'step'> {
  let checkpoint = 65536;
  const ext = name.toLowerCase().split('.').pop();
  if (ext === 'step' || ext === 'stp') {
    const head = bytes.subarray(0, 1024).toString('ascii'),
      tail = bytes.subarray(-1024).toString('ascii');
    if (!head.includes('ISO-10303-21;') || !tail.includes('END-ISO-10303-21;'))
      throw new AppError('invalid_file', 'Invalid STEP exchange file', 400);
    return 'step';
  }
  if (ext !== 'stl')
    throw new AppError('unsupported_format', 'Only STL and STEP model uploads are supported', 415);
  if (bytes.length >= 84) {
    const count = bytes.readUInt32LE(80);
    if (count > 0 && bytes.length === 84 + count * 50) {
      if (count > 1000000) throw new AppError('invalid_file', 'STL triangle limit exceeded', 400);
      for (let i = 0; i < count; i++) {
        for (let j = 0; j < 12; j++)
          if (!Number.isFinite(bytes.readFloatLE(84 + i * 50 + j * 4)))
            throw new AppError('invalid_file', 'Non-finite STL coordinates', 400);
        if (84 + (i + 1) * 50 >= checkpoint) {
          checkpoint += 65536;
          yield;
        }
      }
      return 'stl';
    }
  }
  // Scan bytes without constructing a string or an array of all matches.
  const ascii = (i: number) => (bytes[i] ?? 0) & 0x7f;
  const word = (i: number) => {
    if (i < 0 || i >= bytes.length) return false;
    const c = ascii(i);
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;
  };
  const space = (i: number) => {
    if (i >= bytes.length) return false;
    const c = ascii(i);
    return c === 32 || (c >= 9 && c <= 13);
  };
  const matches = (i: number, value: string) => {
    if (i + value.length > bytes.length) return false;
    for (let j = 0; j < value.length; j++) if (ascii(i + j) !== value.charCodeAt(j)) return false;
    return true;
  };
  let vertices = 0,
    facets = 0,
    invalid = false,
    endsolid = false,
    first = 0;
  while (space(first)) {
    first++;
    if (first >= checkpoint) {
      checkpoint = first + 65536;
      yield;
    }
  }
  const solid =
    bytes.toString('ascii', first, first + 5).toLowerCase() === 'solid' && !word(first + 5);
  if (!solid) throw new AppError('invalid_file', 'Invalid ASCII or binary STL', 400);
  for (let i = first + 5; i < bytes.length; i++) {
    if (i >= checkpoint) {
      checkpoint = i + 65536;
      yield;
    }
    if (matches(i, 'endsolid')) endsolid = true;
    if (!word(i - 1) && matches(i, 'endfacet') && !word(i + 8)) {
      if (++facets > 1000000) invalid = true;
      i += 7;
    } else if (!word(i - 1) && matches(i, 'vertex') && space(i + 6)) {
      let pos = i + 6;
      for (let axis = 0; axis < 3; axis++) {
        while (space(pos)) {
          pos++;
          if (pos >= checkpoint) {
            checkpoint = pos + 65536;
            yield;
          }
        }
        const start = pos;
        while (pos < bytes.length && !space(pos) && pos - start <= 1024) pos++;
        // A coordinate this long is not a useful numeric value for a model.
        if (
          pos === start ||
          pos - start > 1024 ||
          !Number.isFinite(Number(bytes.toString('ascii', start, pos)))
        ) {
          invalid = true;
          break;
        }
      }
      if (invalid) break;
      if (++vertices > 3000000) {
        invalid = true;
        break;
      }
      i = pos - 1;
    }
    if (invalid) break;
  }
  if (!endsolid || !facets || vertices !== facets * 3 || invalid)
    throw new AppError('invalid_file', 'Invalid ASCII or binary STL', 400);
  return 'stl';
}
export class FileService {
  constructor(
    public readonly repository: Repository,
    public readonly storage: ObjectStorage,
    private maxUpload: number,
    private maxArtifact: number,
  ) {}
  metadata(id: string) {
    const file = this.repository.get('file', Uuid.parse(id));
    if (!file) throw new AppError('file_not_found', 'File UUID does not exist', 404);
    return FileSchema.parse(file);
  }
  ready(id: string) {
    const f = this.metadata(id);
    if (f.state !== 'ready') throw new AppError('file_not_ready', 'File is not ready', 409);
    return f;
  }
  firstSlice(id: string) {
    const file = this.ready(id);
    if (
      !file.sourceModelId ||
      file.parentId ||
      (file.plate ?? 1) !== 1 ||
      (file.format !== 'gcode' && file.format !== 'gcode.3mf')
    )
      throw new AppError('first_slice_required', 'Use a ready first-plate slice result UUID', 409);
    return file;
  }
  async upload(file: File) {
    if (file.size === 0) throw new AppError('invalid_file', 'Empty upload', 400);
    if (file.size > this.maxUpload)
      throw new AppError('too_large', 'Upload size limit exceeded', 413);
    const bytes = Buffer.from(await file.arrayBuffer());
    const validation = scanModel(file.name, bytes);
    let result = validation.next();
    while (!result.done) {
      await setImmediate();
      result = validation.next();
    }
    const format = result.value;
    const name =
      basename(file.name.replaceAll('\\', '/'))
        .split('')
        .filter((c) => c.charCodeAt(0) > 31 && c.charCodeAt(0) !== 127)
        .join('')
        .slice(0, 255) || `model.${format}`;
    return this.persist(
      {
        id: randomUUID(),
        name,
        format,
        size: bytes.length,
        sourceModelId: null,
        sliceOptions: null,
        estimatedSeconds: null,
        filamentGrams: null,
        filamentMillimeters: null,
      },
      Readable.from(bytes),
    );
  }
  async saveResult(
    id: string,
    sourceModelId: string,
    options: SliceOptions,
    result: SliceResult,
    displayName?: string,
    parentId?: string,
    comment?: string,
  ) {
    const { path, format, plate } = result;
    const size = (await stat(path)).size;
    if (!size || size > this.maxArtifact)
      throw new AppError('too_large', 'Slice artifact size limit exceeded', 413);
    return this.persist(
      {
        id,
        name: `${id}.${format}`,
        displayName,
        comment,
        parentId,
        plate,
        format,
        size,
        sourceModelId,
        sliceOptions: options,
        estimatedSeconds: result.estimatedSeconds,
        filamentGrams: result.filamentGrams,
        filamentMillimeters: result.filamentMillimeters,
      },
      createReadStream(path),
      'deferred',
    );
  }
  private async persist(
    fields: Omit<FileMetadata, 'createdAt' | 'state' | 'error'>,
    body: Readable,
    publication: 'immediate' | 'deferred' = 'immediate',
  ) {
    const record: FileMetadata = {
      ...fields,
      createdAt: new Date().toISOString(),
      state: 'staging',
      error: null,
    };
    this.repository.insert('file', record);
    try {
      await this.storage.put(record.id, body, record.size);
      if (publication === 'immediate') {
        record.state = 'ready';
        this.repository.save('file', record);
      }
      return record;
    } catch (error) {
      body.destroy();
      record.state = 'failed';
      record.error = safeError(error);
      this.repository.save('file', record);
      await this.storage.delete(record.id).catch((e) => logError('storage_cleanup', record.id, e));
      logError('file_write', record.id, error);
      throw new AppError('storage_unavailable', 'File storage failed', 503);
    }
  }
  async download(id: string) {
    const file = this.ready(id);
    try {
      const head = await this.storage.head(id);
      if (!head || head.size !== file.size) throw new Error('missing');
      return { file, stream: await this.storage.get(id) };
    } catch (error) {
      logError('file_read', id, error);
      throw new AppError('storage_unavailable', 'Stored file is missing or unavailable', 503);
    }
  }
  async materialize(id: string, path: string) {
    const { file, stream } = await this.download(id);
    let bytes = 0;
    await pipeline(
      stream,
      new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          cb(
            bytes > file.size
              ? new AppError('storage_size_mismatch', 'Stored file size mismatch', 503)
              : null,
            chunk,
          );
        },
      }),
      createWriteStream(path, { flags: 'wx', mode: 0o600 }),
    );
    if (bytes !== file.size)
      throw new AppError('storage_size_mismatch', 'Stored file size mismatch', 503);
  }
  async recover() {
    for (const file of this.repository.all('file').filter((f) => f.state === 'staging')) {
      // Only a job transaction can publish a slice, even if its put completed.
      if (file.sourceModelId) {
        await this.abandon(file.id);
        continue;
      }
      const head = await this.storage.head(file.id);
      if (head?.size === file.size) {
        file.state = 'ready';
        file.error = null;
      } else {
        await this.storage.delete(file.id);
        file.state = 'failed';
        file.error = {
          code: 'interrupted_write',
          message: 'Incomplete storage write during restart',
        };
      }
      this.repository.save('file', file);
    }
  }
  async abandon(id: string) {
    const f = this.repository.get('file', id);
    if (f) {
      f.state = 'failed';
      f.error = {
        code: 'interrupted_job',
        message: 'Result was interrupted before job completion',
      };
      this.repository.save('file', f);
    }
    await this.storage.delete(id);
  }
}
