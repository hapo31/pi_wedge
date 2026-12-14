import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Printer, StudioPrinter } from '../domain/contracts.js';
import type {
  FileMetadata,
  PrintRequestOptions,
  PrintOperation,
  StopPrintOperation,
  PrinterStatus,
  PrinterIndicators,
  PrintTarget,
} from '../domain/schemas.js';
import { PrintOptionsSchema, Uuid } from '../domain/schemas.js';
import type { PrinterProfile } from '../domain/printers.js';
import { AppError, safeError, logError } from '../domain/errors.js';
import { listPlates } from '../adapters/gcode.js';
import { FileService } from './files.js';
export type ConfiguredPrintTarget = PrintTarget & { printer: StudioPrinter };
export class PrinterService {
  private busy = false;
  private indicators?: { result: Promise<PrinterIndicators>; expires: number };
  async studioIndicators(): Promise<PrinterIndicators> {
    if (this.indicators && Date.now() < this.indicators.expires) return this.indicators.result;
    // Share a single read across browsers, including failures from offline printers.
    const result = Promise.all(
      this.targets.map(async ({ name, printer }) => {
        try {
          return { name, state: await printer.readActivity() };
        } catch {
          return { name, state: 'offline' as const };
        }
      }),
    );
    const snapshot = { result, expires: Infinity };
    this.indicators = snapshot;
    try {
      return await result;
    } finally {
      snapshot.expires = Date.now() + 5000;
    }
  }
  private snapshots = new Map<Printer, PrinterStatus>();
  private statusRequests = new Map<Printer, Promise<PrinterStatus>>();
  async status(fresh = false, printerId?: string): Promise<PrinterStatus> {
    const { printer } = this.destination(printerId);
    const snapshot = this.snapshots.get(printer);
    if (!fresh && snapshot && Date.now() - Date.parse(snapshot.observedAt) < 5000) return snapshot;
    const pending = this.statusRequests.get(printer);
    if (pending) return pending;
    const request = printer
      .readStatus()
      .then((status) => {
        this.snapshots.set(printer, status);
        return status;
      })
      .finally(() => {
        this.statusRequests.delete(printer);
      });
    this.statusRequests.set(printer, request);
    return request;
  }
  constructor(
    private files: FileService,
    private printer: Printer,
    private dataDir: string,
    private targets: ConfiguredPrintTarget[] = [],
  ) {}
  printerChoices() {
    return this.targets.map(({ id, name, profile }) => ({ id, name, profile }));
  }
  destinations(profile: PrinterProfile): PrintTarget[] {
    return this.targets
      .filter((target) => target.profile === profile)
      .map(({ id, name, profile, amsSlots, externalSpool }) => ({
        id,
        name,
        profile,
        amsSlots,
        externalSpool,
      }));
  }
  validateDestination(printerId: string | undefined, profile: PrinterProfile) {
    const target = this.destination(printerId);
    if (target.profile !== profile)
      throw new AppError(
        'printer_profile_mismatch',
        'The selected printer does not match the sliced printer profile',
        409,
      );
    return target.printer;
  }
  private destination(id?: string) {
    if (!this.targets.length && !id) return { printer: this.printer, profile: 'a1-mini-0.4' };
    const target = this.targets.find((target) => target.id === id);
    if (!target) throw new AppError('printer_not_configured', 'Choose a configured printer', 409);
    return target;
  }
  private file(id: string, printerId?: string) {
    const file = this.files.ready(id);
    if (file.format !== 'gcode.3mf' || !file.sourceModelId)
      throw new AppError('wrong_kind', 'Printing requires a server-generated gcode.3mf UUID', 409);
    const printer = this.validateDestination(
      printerId,
      file.sliceOptions?.printerProfile ?? 'a1-mini-0.4',
    );
    return { file, printer };
  }
  private modelName(file: FileMetadata, plate: number) {
    // An appended result can also print an earlier plate from its combined 3MF.
    if (file.parentId && plate !== file.plate) {
      const group = this.files.repository.plateSetForFile(file.parentId);
      const preview =
        group && this.files.repository.previews(group.id).find((p) => p.plate === plate);
      if (preview) file = this.files.metadata(preview.fileId);
    }
    return this.files.metadata(file.sourceModelId!).name;
  }
  private async withFile<T>(id: string, fn: (path: string) => Promise<T>) {
    const root = resolve(this.dataDir, 'printer-tmp');
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, 'transfer-'));
    try {
      const path = join(dir, 'artifact.gcode.3mf');
      await this.files.materialize(id, path);
      return await fn(path);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch((e) =>
        logError('printer_cleanup', id, e),
      );
    }
  }
  async upload(fileId: string) {
    if (this.targets.length)
      throw new AppError(
        'printer_operation_unsupported',
        'Studio only transfers whole print jobs',
        409,
      );
    const { file } = this.file(fileId);
    if (this.busy)
      throw new AppError('printer_busy', 'Another printer operation is in progress', 409);
    this.busy = true;
    try {
      return {
        fileId,
        ...(await this.withFile(fileId, (path) => this.printer.upload(file, path))),
      };
    } finally {
      this.busy = false;
    }
  }
  get(id: string) {
    const uuid = Uuid.parse(id);
    const op =
      this.files.repository.get('operation', uuid) ??
      this.files.repository.get('stopOperation', uuid);
    if (!op) throw new AppError('operation_not_found', 'Print operation UUID does not exist', 404);
    return op;
  }
  private operations() {
    return [
      ...this.files.repository.all('operation'),
      ...this.files.repository.all('stopOperation'),
    ];
  }
  private saveOperation(op: PrintOperation | StopPrintOperation) {
    if ('action' in op) this.files.repository.save('stopOperation', op);
    else this.files.repository.save('operation', op);
  }
  async print(
    fileId: string,
    requested: PrintRequestOptions,
    key: string,
  ): Promise<PrintOperation> {
    Uuid.parse(key);
    if (this.files.repository.get('stopOperation', key))
      throw new AppError(
        'idempotency_conflict',
        'This Idempotency-Key was used for a stop request',
        409,
      );
    const existing = this.files.repository.get('operation', key);
    if (existing && existing.fileId !== fileId)
      throw new AppError(
        'idempotency_conflict',
        'This Idempotency-Key was used for a different request',
        409,
      );
    const options = PrintOptionsSchema.parse({
      ...requested,
      plate: requested.plate ?? this.files.metadata(fileId).plate ?? 1,
    });
    if (existing) {
      if (JSON.stringify(existing.options) !== JSON.stringify(options))
        throw new AppError(
          'idempotency_conflict',
          'This Idempotency-Key was used for a different request',
          409,
        );
      return existing;
    }
    const { file, printer } = this.file(fileId, options.printerId);
    if (this.busy)
      throw new AppError('printer_busy', 'Another printer operation is in progress', 409);
    if (this.operations().some((o) => o.state === 'unknown' || o.state === 'pending'))
      throw new AppError(
        'printer_outcome_unknown',
        'An earlier print operation has an unknown outcome. Resolve it before another print.',
        409,
      );
    this.busy = true;
    const operation: PrintOperation = {
      id: key,
      fileId,
      options,
      state: 'pending',
      createdAt: new Date().toISOString(),
      error: null,
    };
    try {
      this.files.repository.insert('operation', operation);
      let dispatched = false;
      try {
        if (options.useAms) {
          const status = await this.status(true, options.printerId),
            slot = status.slots.find((s) => s.slot === options.amsMapping?.[0]);
          if (status.amsConnected !== true || slot?.present !== true)
            throw new AppError(
              'ams_slot_unavailable',
              'Selected AMS slot is empty or its state is unknown',
              409,
            );
          if (slot.material && slot.material.toUpperCase() !== 'PLA')
            throw new AppError(
              'ams_material_mismatch',
              'Selected AMS material does not match the Generic PLA slice',
              409,
            );
        }
        await this.withFile(fileId, async (path) => {
          if (!(await listPlates(path)).includes(options.plate))
            throw new AppError('plate_not_found', 'Plate does not exist', 404);
          const modelName = this.modelName(file, options.plate);
          if (printer.printArtifact) {
            dispatched = true;
            await printer.printArtifact(path, options, key, modelName);
            return;
          }
          const { remotePath } = await printer.upload(file, path);
          dispatched = true;
          await printer.startPrint(remotePath, options, key, modelName);
        });
        operation.state = 'accepted';
      } catch (error) {
        operation.state =
          (error instanceof AppError && error.code === 'printer_outcome_unknown') ||
          (dispatched && !(error instanceof AppError))
            ? 'unknown'
            : 'failed';
        operation.error =
          operation.state === 'unknown'
            ? {
                code: 'printer_outcome_unknown',
                message: 'Print command outcome is unknown. Check the printer before retrying.',
              }
            : safeError(error);
        logError('printer', key, error);
      } finally {
        this.files.repository.save('operation', operation);
      }
      return operation;
    } finally {
      this.busy = false;
    }
  }
  async stopPrint(key: string): Promise<StopPrintOperation> {
    Uuid.parse(key);
    if (this.files.repository.get('operation', key))
      throw new AppError(
        'idempotency_conflict',
        'This Idempotency-Key was used for a print request',
        409,
      );
    const existing = this.files.repository.get('stopOperation', key);
    if (existing) return existing;
    if (this.targets.length)
      throw new AppError(
        'printer_operation_unsupported',
        'Stop the job in Studio or on the printer',
        409,
      );
    if (this.busy)
      throw new AppError('printer_busy', 'Another printer operation is in progress', 409);
    if (
      this.files.repository
        .all('stopOperation')
        .some((o) => o.state === 'pending' || o.state === 'unknown')
    )
      throw new AppError(
        'printer_outcome_unknown',
        'An earlier stop operation has an unknown outcome. Resolve it before another stop.',
        409,
      );
    // An unresolved start must not prevent an explicit stop. It remains unresolved
    // afterwards: a stop ACK cannot establish whether that start was accepted.
    const operation: StopPrintOperation = {
      id: key,
      action: 'stop',
      state: 'pending',
      createdAt: new Date().toISOString(),
      error: null,
    };
    this.files.repository.insert('stopOperation', operation);
    this.busy = true;
    try {
      await this.printer.stopPrint(key);
      operation.state = 'accepted';
    } catch (error) {
      operation.state =
        !(error instanceof AppError) || error.code === 'printer_outcome_unknown'
          ? 'unknown'
          : 'failed';
      operation.error =
        operation.state === 'unknown'
          ? {
              code: 'printer_outcome_unknown',
              message: 'Stop command outcome is unknown. Check the printer before retrying.',
            }
          : safeError(error);
      logError('printer_stop', key, error);
    } finally {
      try {
        this.saveOperation(operation);
      } finally {
        this.busy = false;
      }
    }
    return operation;
  }
  resolveUnknown(id: string, outcome: 'accepted' | 'failed', note: string) {
    const op = this.get(id);
    if (op.state !== 'unknown')
      throw new AppError('operation_not_unknown', 'Only an unknown operation can be resolved', 409);
    op.state = outcome;
    op.error =
      outcome === 'failed'
        ? {
            code: 'manually_resolved',
            message:
              'action' in op
                ? 'Administrator confirmed stop was not accepted'
                : 'Administrator confirmed print did not start',
          }
        : null;
    this.saveOperation(op);
    console.info(
      JSON.stringify({
        event: 'print_outcome_resolved',
        operationId: id,
        outcome,
        noteLength: note.length,
      }),
    );
    return op;
  }
  async recover() {
    await rm(resolve(this.dataDir, 'printer-tmp'), { recursive: true, force: true });
    for (const operation of this.operations().filter((o) => o.state === 'pending')) {
      operation.state = 'unknown';
      operation.error = {
        code: 'printer_outcome_unknown',
        message:
          'Server stopped during printer command dispatch. Check the printer before retrying.',
      };
      this.saveOperation(operation);
    }
  }
  async stop() {
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
