import type { ExternalStorage } from '../domain/external-storage.js';
import { ExternalStorageId } from '../domain/external-storage.js';
import { AppError } from '../domain/errors.js';
import { Uuid } from '../domain/schemas.js';
import type { FileService } from './files.js';

export class ExternalStorageService {
  private busy = false;
  private stopping = false;
  private completed = Promise.resolve();
  constructor(
    private files: FileService,
    private storage: ExternalStorage,
  ) {}
  list() {
    return this.storage.list();
  }
  async write(fileId: string, storageId: string) {
    Uuid.parse(fileId);
    ExternalStorageId.parse(storageId);
    const file = this.files.ready(fileId);
    if (file.format !== 'gcode.3mf')
      throw new AppError('external_format_unsupported', 'USB export requires gcode.3mf', 409);
    if (this.stopping) throw new AppError('dependency_unavailable', 'Server is stopping', 503);
    if (this.busy) throw new AppError('external_storage_busy', 'Another USB write is running', 409);
    this.busy = true;
    let complete!: () => void;
    this.completed = new Promise<void>((resolve) => {
      complete = resolve;
    });
    try {
      const name =
        (
          file.displayName ??
          (file.sourceModelId ? this.files.metadata(file.sourceModelId).name : 'slice')
        )
          .replace(/\.(?:stl|step|stp|gcode\.3mf)$/i, '')
          .replace(/[<>:"/\\|?*]/g, '_')
          .split('')
          .map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? '_' : c))
          .join('')
          .replace(/[. ]+$/g, '') || 'slice';
      const prefix = [...name].slice(0, 35).join('');
      const filename = `${prefix}-${file.id}.gcode.3mf`;
      await this.storage.write(
        storageId,
        filename,
        file.size,
        async () => (await this.files.download(file.id)).stream,
      );
      return { filename, bytes: file.size };
    } finally {
      this.busy = false;
      complete();
    }
  }
  async stop() {
    this.stopping = true;
    await this.completed;
  }
}
