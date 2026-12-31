import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { openGcode, inspectGcode, listPlates } from '../adapters/gcode.js';
import { AppError, logError } from '../domain/errors.js';
import { FileService } from './files.js';
import { PlateNumber, Uuid } from '../domain/schemas.js';
import { toolpathThumbnail } from './thumbnail.js';
export class PreviewService {
  private active = 0;
  constructor(
    private files: FileService,
    private dataDir: string,
    private maxBytes: number,
  ) {}
  file(id: string) {
    const file = this.files.ready(id);
    if (file.format !== 'gcode' && file.format !== 'gcode.3mf')
      throw new AppError('wrong_kind', 'Preview requires a G-code slice result UUID', 409);
    return { ...file, format: file.format };
  }
  async selection(id: string, previewId?: string) {
    Uuid.parse(id);
    const repository = this.files.repository;
    let group = repository.get('plateSet', id);
    if (!group) {
      const selected = repository.get('platePreview', id);
      if (selected) {
        group = repository.get('plateSet', selected.plateId);
        previewId ??= selected.id;
      }
    }
    if (!group) {
      const file = this.file(id);
      group = repository.plateSetForFile(file.id);
      if (!group) {
        const numbers = await this.withFile(file.id, (path) =>
          file.format === 'gcode.3mf' ? listPlates(path) : Promise.resolve([1]),
        );
        // Concurrent initial reads may finish materializing the same file together.
        group = repository.plateSetForFile(file.id);
        if (!group) {
          group = {
            id: randomUUID(),
            rootFileId: file.id,
            fileId: file.id,
            createdAt: file.createdAt,
          };
          const created = group;
          repository.transaction(() => {
            repository.insert('plateSet', created);
            for (const [index, plate] of numbers.entries())
              repository.insert('platePreview', {
                id: index === 0 ? file.id : randomUUID(),
                plateId: created.id,
                fileId: file.id,
                plate,
                sourcePlate: plate,
              });
          });
        }
      }
    }
    const previews = repository.previews(group.id);
    const selected = previewId ? previews.find((p) => p.id === Uuid.parse(previewId)) : previews[0];
    if (!selected)
      throw new AppError('plate_not_found', 'Preview does not belong to this plate', 404);
    this.file(selected.fileId);
    return { group, selected, previews };
  }
  async details(id: string, previewId?: string) {
    const { group, selected, previews } = await this.selection(id, previewId);
    const file = this.file(selected.fileId);
    const stats =
      file.sourceModelId && file.sliceOptions && selected.sourcePlate === (file.plate ?? 1)
        ? {
            // The slicer validated this plate before its immutable result became ready.
            estimatedSeconds: file.estimatedSeconds,
            filamentGrams: file.filamentGrams,
            filamentMillimeters: file.filamentMillimeters,
          }
        : await this.withFile(file.id, async (path) => {
            try {
              return await inspectGcode(
                await openGcode(path, file.format, this.maxBytes, selected.sourcePlate),
              );
            } catch (error) {
              if (!(error instanceof AppError && error.code === 'too_large')) throw error;
              return {
                estimatedSeconds: null,
                filamentGrams: null,
                filamentMillimeters: null,
              };
            }
          });
    return {
      file: {
        id: file.id,
        name: file.name,
        format: file.format,
        state: 'ready' as const,
        ...stats,
      },
      printerProfile: file.sliceOptions?.printerProfile ?? 'a1-mini-0.4',
      version: this.files.repository.version(group.rootFileId),
      plateId: group.id,
      previewId: selected.id,
      plate: selected.plate,
      plates: previews.map(({ id, plate }) => ({ id, plate })),
      displayName:
        file.displayName ??
        (file.sourceModelId ? this.files.metadata(file.sourceModelId).name : file.name),
    };
  }
  async selectedText(id: string, previewId?: string) {
    const { selected } = await this.selection(id, previewId);
    return this.text(selected.fileId, selected.sourcePlate);
  }
  async thumbnail(id: string, previewId?: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { selected } = await this.selection(id, previewId);
    const file = this.file(selected.fileId);
    return this.withFile(file.id, async (path) => {
      signal?.throwIfAborted();
      const text = await this.readText(path, file.format, selected.sourcePlate);
      return toolpathThumbnail(text, signal);
    });
  }
  private assertPlate(plates: number[], plate: number) {
    PlateNumber.parse(plate);
    if (!plates.includes(plate)) throw new AppError('plate_not_found', 'Plate does not exist', 404);
  }
  async latest(rootId: string) {
    this.files.firstSlice(rootId);
    const id = this.files.repository.latest(rootId);
    if (!id) throw new AppError('root_required', 'Use the initial result UUID', 409);
    const { group, selected } = await this.selection(id);
    return { plateId: group.id, previewId: selected.id };
  }
  versions(rootId: string) {
    this.files.firstSlice(rootId);
    const version = this.files.repository.version(rootId);
    if (!version) return [];
    if (version.rootId !== rootId)
      throw new AppError('root_required', 'Use the initial result UUID', 409);
    return this.files.repository.versions(rootId);
  }
  history(cursor?: string, query?: string) {
    let before: { id: string; createdAt: string } | undefined;
    if (cursor) {
      const file = this.file(Uuid.parse(cursor));
      before = { id: file.id, createdAt: file.createdAt };
    }
    const page = this.files.repository.readySlices(25, before, query);
    const items = [];
    for (const file of page.slice(0, 24)) {
      const repository = this.files.repository;
      const preview = repository.get('platePreview', file.id);
      const group = preview
        ? repository.get('plateSet', preview.plateId)
        : repository.plateSetForFile(file.id);
      const previews = group ? repository.previews(group.id) : [];
      const selected = preview ?? previews[0];
      items.push({
        rootId: file.rootId,
        id: file.id,
        ...(group && selected
          ? { plateId: group.id, previewId: selected.id, plateCount: previews.length }
          : {}),
        name: file.displayName ?? this.files.metadata(file.sourceModelId!).name,
        createdAt: file.createdAt,
        format: file.format as 'gcode' | 'gcode.3mf',
        estimatedSeconds: file.estimatedSeconds,
        filamentGrams: file.filamentGrams,
      });
    }
    return { items, nextCursor: page.length > 24 ? items.at(-1)!.id : null };
  }
  async text(id: string, plate?: number) {
    const file = this.file(id);
    return this.withFile(id, (path) => this.readText(path, file.format, plate));
  }
  private async readText(path: string, format: 'gcode' | 'gcode.3mf', plate?: number) {
    const plates = format === 'gcode.3mf' ? await listPlates(path) : [1];
    const selected = plate ?? plates[0]!;
    this.assertPlate(plates, selected);
    const stream = await openGcode(path, format, this.maxBytes, selected),
      chunks: Buffer[] = [];
    let bytes = 0;
    try {
      for await (const chunk of stream) {
        const buffer = Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > this.maxBytes)
          throw new AppError(
            'too_large',
            'Preview exceeds size limit; download the full artifact instead',
            413,
          );
        chunks.push(buffer);
      }
    } finally {
      stream.destroy();
    }
    const buffer = Buffer.concat(chunks, bytes);
    await inspectGcode(Readable.from(buffer));
    return buffer.toString('utf8');
  }
  private async withFile<T>(id: string, fn: (path: string) => Promise<T>) {
    this.file(id);
    if (this.active >= 2)
      throw new AppError('preview_busy', 'Two previews are already being processed', 503);
    this.active++;
    let dir: string | undefined;
    try {
      const root = resolve(this.dataDir, 'preview-tmp');
      await mkdir(root, { recursive: true });
      dir = await mkdtemp(join(root, 'preview-'));
      const path = join(dir, 'source');
      await this.files.materialize(id, path);
      return await fn(path);
    } finally {
      this.active--;
      if (dir)
        await rm(dir, { recursive: true, force: true }).catch((e) =>
          logError('preview_cleanup', id, e),
        );
    }
  }
  async recover() {
    await rm(resolve(this.dataDir, 'preview-tmp'), { recursive: true, force: true });
  }
}
