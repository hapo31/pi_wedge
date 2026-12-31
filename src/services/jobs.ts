import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type {
  Slicer,
  ModelConverter,
  ModelFile,
  ParentPlateInput,
  JobWorkspace,
} from '../domain/contracts.js';
import type { FileMetadata, PlatePreview, SliceOptions, SliceJob } from '../domain/schemas.js';
import { JobSchema, Uuid } from '../domain/schemas.js';
import type { PrinterProfile } from '../domain/printers.js';
import type { StoredJob } from '../adapters/repository.js';
import { AppError, safeError, logError } from '../domain/errors.js';
import { CommandError } from '../adapters/command.js';
import { PreviewService } from './preview.js';
import { FileService } from './files.js';
export class JobService {
  private active = new Set<Promise<void>>();
  private stopping = false;
  private persistenceFault = false;
  constructor(
    private files: FileService,
    private slicer: Slicer,
    private converter: ModelConverter,
    private dataDir: string,
    private concurrency: number,
    private maxQueued: number,
    private workspace?: JobWorkspace,
  ) {}
  get(id: string): SliceJob {
    const job = this.files.repository.get('job', Uuid.parse(id));
    if (!job) throw new AppError('job_not_found', 'Slice job UUID does not exist', 404);
    return JobSchema.parse(job);
  }
  assertCapacity() {
    if (this.stopping) throw new AppError('shutting_down', 'Server is stopping', 503);
    if (this.persistenceFault)
      throw new AppError('job_persistence', 'Job processing requires a server restart', 503);
    if (
      this.files.repository.all('job').filter((j) => j.state === 'queued').length >= this.maxQueued
    )
      throw new AppError('queue_full', 'Slice queue is full', 409);
  }
  async validateParent(parentId: string) {
    const supplied = this.files.repository.get('file', Uuid.parse(parentId));
    if (supplied?.parentId)
      throw new AppError(
        'parent_slice_required',
        'Use the root preview UUID as parentId',
        400,
        supplied.parentId,
      );
    const preview = new PreviewService(this.files, this.dataDir, 32 * 1048576);
    const { group, selected, previews } = await preview.selection(parentId);
    if (parentId !== group.rootFileId || selected.id !== group.rootFileId)
      throw new AppError(
        'parent_slice_required',
        'Use the root preview UUID as parentId',
        400,
        group.rootFileId,
      );
    const file = this.files.ready(group.fileId);
    if (file.format !== 'gcode.3mf' || !file.sourceModelId)
      throw new AppError(
        'wrong_kind',
        'Parent must be a server-generated print container preview UUID',
        409,
      );
    if (Math.max(...previews.map((p) => p.plate)) >= 100)
      throw new AppError('plate_limit', 'Plate limit reached', 409);
    return group;
  }
  async createWithParent(
    modelId: string,
    options: SliceOptions,
    name?: string,
    parentId?: string,
    version: Pick<SliceJob, 'baseId' | 'comment'> = {},
  ) {
    if (parentId && (version.baseId || version.comment))
      throw new AppError('invalid_request', 'Plate appends do not create versions', 400);
    if (version.baseId) this.files.firstSlice(version.baseId);
    if (parentId) {
      const group = await this.validateParent(parentId);
      this.assertPrinterProfile(group.fileId, options);
    }
    return this.enqueue({ modelId, options, name, parentId, ...version });
  }
  private assertPrinterProfile(fileId: string, options: SliceOptions) {
    const parent = this.files.ready(fileId);
    if ((parent.sliceOptions?.printerProfile ?? 'a1-mini-0.4') !== options.printerProfile)
      throw new AppError(
        'printer_profile_mismatch',
        'All plates must use the same printer profile',
        409,
      );
  }
  create(modelId: string, options: SliceOptions, name?: string): SliceJob {
    return this.enqueue({ modelId, options, name });
  }
  private modelFormat(modelId: string) {
    const { format } = this.files.ready(modelId);
    if (format !== 'stl' && format !== 'step')
      throw new AppError('wrong_kind', 'Slicing requires an STL/STEP model UUID', 409);
    return format;
  }
  private resliceInput(fileId: string, printerProfile: PrinterProfile) {
    const file = this.files.ready(fileId);
    if (!file.sourceModelId || !file.sliceOptions)
      throw new AppError('plate_source_missing', 'This preview has no reusable source model', 409);
    return {
      modelId: file.sourceModelId,
      options: { ...file.sliceOptions, printerProfile },
      name: file.displayName,
    };
  }
  reslice(previews: PlatePreview[], selected: PlatePreview, printerProfile: PrinterProfile) {
    const input = this.resliceInput(selected.fileId, printerProfile);
    if (previews.length === 1) return this.enqueue(input);

    // Snapshot membership at submission. A combined archive alone cannot identify
    // the source model and settings for each of its plates.
    const reservedResultId = randomUUID();
    const reslice = previews.map(({ id, fileId, plate, sourcePlate }, index) => {
      const file = this.files.ready(fileId);
      if (
        id !== fileId ||
        plate !== index + 1 ||
        sourcePlate !== plate ||
        (file.plate ?? 1) !== plate ||
        !file.sourceModelId ||
        !file.sliceOptions
      )
        throw new AppError(
          'plate_source_missing',
          'Each plate needs its own source model and settings',
          409,
        );
      this.modelFormat(file.sourceModelId);
      return {
        sourceFileId: fileId,
        resultId: id === selected.id ? reservedResultId : randomUUID(),
      };
    });
    return this.enqueue({ ...input, reslice }, reservedResultId);
  }
  private enqueue(
    input: Pick<
      StoredJob,
      'modelId' | 'options' | 'name' | 'parentId' | 'reslice' | 'baseId' | 'comment'
    >,
    reservedResultId = randomUUID(),
  ): SliceJob {
    this.assertCapacity();
    this.modelFormat(input.modelId);
    const job = {
      id: randomUUID(),
      ...input,
      state: 'queued' as const,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      resultFileId: null,
      error: null,
      reservedResultId,
    };
    this.files.repository.insert('job', job);
    queueMicrotask(() => this.pump());
    return this.get(job.id);
  }
  private pump() {
    if (this.stopping || this.persistenceFault) return;
    try {
      for (const job of this.files.repository.all('job').filter((j) => j.state === 'queued')) {
        if (this.active.size >= this.concurrency) break;
        job.state = 'running';
        job.startedAt = new Date().toISOString();
        this.files.repository.save('job', job);
        const task = this.run(job.id)
          .catch((error) => {
            this.persistenceFault = true;
            throw error;
          })
          .finally(() => {
            this.active.delete(task);
            this.pump();
          });
        this.active.add(task);
        void task.catch((error) => {
          this.persistenceFault = true;
          logError('job_persistence', job.id, error);
        });
      }
    } catch (error) {
      this.persistenceFault = true;
      logError('job_persistence', 'queue', error);
    }
  }
  private async slicePlate(
    workDir: string,
    { modelId, options }: Pick<SliceJob, 'modelId' | 'options'>,
    parent?: ParentPlateInput,
  ) {
    const format = this.modelFormat(modelId);
    const path = join(workDir, `model.${format}`);
    await this.files.materialize(modelId, path);
    let input: ModelFile = { id: modelId, path, format, workDir };
    if (input.format === 'step')
      input = await this.converter.convert(input, options.mesh, options.printerProfile);
    const result = parent
      ? await this.slicer.slice(input, options, parent)
      : await this.slicer.slice(input, options);
    if (parent && (result.format !== 'gcode.3mf' || result.plate !== parent.plate))
      throw new AppError('slicer_output_invalid', 'Slicer did not append the requested plate', 422);
    return result;
  }
  private async rebuildSet(
    job: StoredJob,
    plates: NonNullable<StoredJob['reslice']>,
    workDir: string,
  ) {
    const artifacts: FileMetadata[] = [];
    const plateDir = join(workDir, 'plate');
    const previous = join(workDir, 'previous.gcode.3mf');
    for (const [index, { sourceFileId, resultId }] of plates.entries()) {
      const input = this.resliceInput(sourceFileId, job.options.printerProfile);
      await mkdir(plateDir);
      let parent: ParentPlateInput | undefined;
      if (index > 0) {
        parent = { path: join(plateDir, 'parent.gcode.3mf'), plate: index + 1 };
        await rename(previous, parent.path);
      }
      const result = await this.slicePlate(plateDir, input, parent);
      if (!parent && (result.format !== 'gcode.3mf' || (result.plate ?? 1) !== 1))
        throw new AppError('slicer_output_invalid', 'Invalid plate in rebuilt container', 422);
      artifacts.push(
        await this.files.saveResult(
          resultId,
          input.modelId,
          input.options,
          result,
          input.name,
          artifacts[0]?.id,
        ),
      );
      // Keep only the latest container between plates, including on bounded tmpfs.
      if (index + 1 < plates.length) {
        await rename(result.path, previous);
        await rm(plateDir, { recursive: true });
      }
    }
    const repository = this.files.repository;
    const root = artifacts[0]!;
    const plateId = randomUUID();
    repository.transaction(() => {
      repository.insert('plateSet', {
        id: plateId,
        rootFileId: root.id,
        fileId: artifacts.at(-1)!.id,
        createdAt: root.createdAt,
      });
      for (const artifact of artifacts) {
        const plate = artifact.plate ?? 1;
        repository.save('file', { ...artifact, state: 'ready' });
        repository.insert('platePreview', {
          id: artifact.id,
          plateId,
          fileId: artifact.id,
          plate,
          sourcePlate: plate,
        });
        if (artifact.id === job.reservedResultId) job.plate = plate;
      }
      job.plateId = plateId;
      job.resultFileId = job.reservedResultId;
      job.state = 'succeeded';
      job.finishedAt = new Date().toISOString();
      repository.save('job', job);
    });
  }
  private resultIds(job: StoredJob) {
    return job.reslice?.map((plate) => plate.resultId) ?? [job.reservedResultId];
  }
  private async run(id: string) {
    const job = this.files.repository.get('job', id)!;
    let workDir: string | undefined;
    try {
      if (this.workspace) workDir = await this.workspace.create();
      else {
        const root = resolve(this.dataDir, 'tmp');
        await mkdir(root, { recursive: true });
        workDir = await mkdtemp(join(root, 'slice-'));
      }
      if (job.reslice) {
        await this.rebuildSet(job, job.reslice, workDir);
        return;
      }
      let parent: ParentPlateInput | undefined;
      let parentFileId: string | undefined;
      if (job.parentId) {
        const group = await this.validateParent(job.parentId);
        this.assertPrinterProfile(group.fileId, job.options);
        parentFileId = group.fileId;
        const path = join(workDir, 'parent.gcode.3mf');
        await this.files.materialize(group.fileId, path);
        parent = {
          path,
          plate: Math.max(...this.files.repository.previews(group.id).map((p) => p.plate)) + 1,
        };
      }
      const result = await this.slicePlate(workDir, job, parent);
      const artifact = await this.files.saveResult(
        job.reservedResultId,
        job.modelId,
        job.options,
        result,
        job.name,
        job.parentId,
        job.comment,
      );
      const repository = this.files.repository;
      repository.transaction(() => {
        if (job.baseId)
          repository.appendVersion(this.files.firstSlice(job.baseId), artifact.id, job.comment);
        repository.save('file', { ...artifact, state: 'ready' });
        if (job.parentId) {
          const group = repository.plateSetForFile(job.parentId)!;
          if (group.fileId !== parentFileId)
            throw new AppError('parent_changed', 'Parent changed during slicing', 409);
          group.fileId = artifact.id;
          repository.save('plateSet', group);
          repository.insert('platePreview', {
            id: artifact.id,
            plateId: group.id,
            fileId: artifact.id,
            plate: result.plate!,
            sourcePlate: result.plate!,
          });
          job.plateId = group.id;
          job.plate = result.plate!;
        }
        job.resultFileId = artifact.id;
        job.state = 'succeeded';
        job.finishedAt = new Date().toISOString();
        repository.save('job', job);
      });
    } catch (error) {
      job.state = 'failed';
      job.resultFileId = null;
      delete job.plateId;
      delete job.plate;
      job.error = safeError(error);
      logError('slice', id, error);
      if (error instanceof CommandError) {
        try {
          await mkdir(resolve(this.dataDir, 'logs'), { recursive: true });
          await writeFile(resolve(this.dataDir, 'logs', `${id}.log`), error.log, { mode: 0o600 });
        } catch (e) {
          logError('job_log', id, e);
        }
      }
      for (const resultId of this.resultIds(job))
        await this.files.abandon(resultId).catch((e) => logError('job_cleanup', id, e));
    } finally {
      try {
        // Successful jobs are already committed with their results.
        if (job.state === 'failed') {
          job.finishedAt = new Date().toISOString();
          this.files.repository.save('job', job);
        }
      } finally {
        if (workDir) {
          const logDir = job.reslice ? join(workDir, 'plate') : workDir;
          const logs = [];
          for (const name of ['conversion.log', 'orca.log', 'append.log']) {
            try {
              logs.push(name + '\n' + (await readFile(join(logDir, name), 'utf8')));
            } catch {
              /* Tool was not invoked or failed before logging. */
            }
          }
          if (logs.length) {
            try {
              await mkdir(resolve(this.dataDir, 'logs'), { recursive: true });
              await writeFile(resolve(this.dataDir, 'logs', `${id}.log`), logs.join('\n'), {
                mode: 0o600,
              });
            } catch (e) {
              logError('job_log', id, e);
            }
          }
        }
        if (workDir)
          await (
            this.workspace
              ? this.workspace.remove(workDir)
              : rm(workDir, { recursive: true, force: true })
          ).catch((e) => logError('temp_cleanup', id, e));
      }
    }
  }
  async recover() {
    // No other process may own DATA_DIR; stale workspaces belong to interrupted jobs.
    if (this.workspace) await this.workspace.recover();
    else await rm(resolve(this.dataDir, 'tmp'), { recursive: true, force: true });
    for (const job of this.files.repository.all('job').filter((j) => j.state === 'running')) {
      for (const resultId of this.resultIds(job)) await this.files.abandon(resultId);
      job.state = 'failed';
      job.resultFileId = null;
      delete job.plateId;
      delete job.plate;
      job.error = { code: 'interrupted_job', message: 'Slice job interrupted by server restart' };
      job.finishedAt = new Date().toISOString();
      this.files.repository.save('job', job);
    }
    this.pump();
  }
  async stop() {
    this.stopping = true;
    await Promise.all(this.active);
  }
  async idle() {
    while (this.active.size || this.files.repository.all('job').some((j) => j.state === 'queued')) {
      this.pump();
      if (this.persistenceFault) throw new Error('Job processing requires a server restart');
      await Promise.all(this.active);
    }
  }
}
