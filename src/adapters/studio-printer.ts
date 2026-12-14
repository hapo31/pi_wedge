import { studioJobName } from './print-name.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { FileMetadata, PrintOptions } from '../domain/schemas.js';
import { PrintTargetSchema } from '../domain/schemas.js';
import type { StudioPrinter } from '../domain/contracts.js';
import { AppError } from '../domain/errors.js';
import type { ConfiguredPrintTarget } from '../services/printer.js';
import { StudioCloudReports } from './studio-cloud.js';
import { PRINTER_PROFILES } from '../domain/printers.js';
import { parsePrinterStatus } from './printer-status.js';
import { CommandError, ProcessRunner } from './command.js';
import type { CommandRunner } from './command.js';

const coordinate = z.number().int().min(0).max(2560);
const point = z.tuple([coordinate, coordinate]);
const anchorIndex = z.number().int().min(0).max(11);
const shift = z.number().int().min(-32).max(32);
const amsDialog = z
  .object({
    printerAnchor: anchorIndex,
    slotAnchor: anchorIndex,
    offsets: z.array(z.tuple([shift, shift])).max(3),
  })
  .strict();
const anchor = z
  .object({
    rect: z.tuple([coordinate, coordinate, coordinate, coordinate]),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
const step = z
  .object({
    title: z.string().min(1).max(150),
    size: point,
    alternateSizes: z.array(point).min(1).max(3).optional(),
    anchors: z.array(anchor).min(1).max(12),
    point,
    popup: z.boolean().optional(),
  })
  .strict()
  .refine(
    ({ point: [x, y], size, alternateSizes, anchors, popup }) =>
      (!alternateSizes || popup === true) &&
      [size, ...(alternateSizes ?? [])].every(
        ([width, height]) =>
          x < width &&
          y < height &&
          anchors.every(
            ({ rect: [left, top, w, h] }) =>
              w > 0 && h > 0 && left + w <= width && top + h <= height,
          ),
      ),
  )
  .refine(({ point: [x, y], anchors }) =>
    anchors.some(
      ({ rect: [left, top, w, h] }) => x >= left && x < left + w && y >= top && y < top + h,
    ),
  );
const workflow = z
  .object({
    open: z.tuple([step, step]),
    steps: z.array(step).min(1).max(12),
    submit: step,
    amsDialog: amsDialog.optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.open[0].title === '$project' &&
      !v.open[0].popup &&
      v.open[1].popup === true &&
      v.steps[0]?.title === '$job' &&
      !v.steps[0].popup &&
      v.submit.title === 'Send print job' &&
      !v.submit.popup &&
      v.submit.anchors.length >= 4,
  )
  .refine(({ steps, submit, amsDialog }) => {
    if (!amsDialog) return true;
    const { printerAnchor, slotAnchor, offsets } = amsDialog;
    const printer = submit.anchors[printerAnchor];
    const slot = submit.anchors[slotAnchor];
    const select = steps[1];
    if (
      !printer ||
      !slot ||
      printer === slot ||
      steps.length !== 3 ||
      !select ||
      select.popup ||
      select.title !== submit.title ||
      select.size[0] !== submit.size[0] ||
      select.size[1] !== submit.size[1] ||
      !steps[2]?.popup ||
      steps[2].title === submit.title
    )
      return false;
    const [x, y] = select.point;
    const [left, top, width, height] = slot.rect;
    const [sx, sy] = submit.point;
    const layouts = [[0, 0] as const, ...offsets];
    function fits({ rect: [l, t, w, h] }: z.infer<typeof anchor>, delta: number) {
      return (
        t + delta >= 0 &&
        t + delta + h <= submit.size[1] &&
        (sx < l || sx >= l + w || sy < t + delta || sy >= t + delta + h)
      );
    }
    return (
      x >= left &&
      x < left + width &&
      y >= top &&
      y < top + height &&
      select.anchors.every(
        ({ rect: [l, t, w, h] }) =>
          l >= left && t >= top && l + w <= left + width && t + h <= top + height,
      ) &&
      new Set(layouts.map(String)).size === layouts.length &&
      layouts.every(
        ([dy, slotDy]) =>
          fits(printer, dy) &&
          fits(slot, slotDy) &&
          (Math.abs(x - sx) > 60 || Math.abs(y + slotDy - sy) > 30),
      )
    );
  });
const supply = z.string().regex(/^(external|[0-9]|1[0-5])$/);
const planSchema = z.record(supply, workflow).refine((v) => {
  if (!Object.keys(v).length || v.external?.amsDialog) return false;
  const hashes = new Set<string>();
  let common: string | undefined;
  for (const { amsDialog, submit } of Object.values(v)) {
    if (!amsDialog) continue;
    const slot = amsDialog.slotAnchor;
    const hash = submit.anchors[slot]?.sha256;
    if (!hash || hashes.has(hash)) return false;
    hashes.add(hash);
    const layout = JSON.stringify({
      amsDialog,
      ...submit,
      anchors: submit.anchors.map((a, index) => (index === slot ? a.rect : a)),
    });
    common ??= layout;
    if (layout !== common) return false;
  }
  return true;
});
type StudioPlan = z.infer<typeof planSchema>;
const targetSchema = PrintTargetSchema.pick({ id: true, name: true, profile: true })
  .extend({
    serial: z.string().regex(/^[a-zA-Z0-9]{1,64}$/),
    planFile: z.string().min(1),
  })
  .strict();
const configSchema = z
  .array(targetSchema)
  .min(1)
  .max(8)
  .refine(
    (targets) =>
      new Set(targets.map((t) => t.id)).size === targets.length &&
      new Set(targets.map((t) => t.serial)).size === targets.length &&
      new Set(targets.map((t) => t.name.trim().toLowerCase())).size === targets.length,
  );

async function jsonFile(path: string) {
  const contents = await readFile(path);
  if (contents.length > 512 * 1024) throw new Error('Configuration exceeds size limit');
  return JSON.parse(contents.toString()) as unknown;
}
const python = '/usr/bin/python3';
const unsupported = () =>
  new AppError('printer_operation_unsupported', 'This operation is not available in Studio', 409);
const outcomeUnknown = () =>
  new AppError('printer_outcome_unknown', 'Studio print outcome is unknown', 504);
const busy = () => new AppError('printer_busy', 'Printer is not ready for a new job', 409);
const isPrinterIdle = (report: Record<string, unknown>) =>
  typeof report.gcode_state === 'string' &&
  ['IDLE', 'FINISH', 'FAILED'].includes(report.gcode_state);

function confirmsStudioPrint(report: Record<string, unknown>, job: string) {
  if (!['PREPARE', 'RUNNING', 'PAUSE', 'FINISH'].includes(String(report.gcode_state))) return false;
  return [report.subtask_name, report.gcode_file].some(
    (name) =>
      typeof name === 'string' &&
      name
        .split('/')
        .at(-1)
        ?.replace(/(?:\.gcode)?\.3mf$|\.gcode$/i, '') === job,
  );
}

export class BambuStudioPrinter implements StudioPrinter {
  private readonly convertScript = resolve('scripts/append-plate.py');
  private readonly driver = resolve('scripts/studio-print.py');
  constructor(
    private readonly reports: Pick<StudioCloudReports, 'readReport'>,
    private readonly runner: CommandRunner,
    private readonly plan: StudioPlan,
    private readonly settings: Pick<
      Config,
      'STUDIO_DISPLAY' | 'STUDIO_XAUTHORITY' | 'STUDIO_TIMEOUT_MS' | 'MAX_ARTIFACT_MB'
    >,
    private readonly units: number,
  ) {}

  async readStatus() {
    return parsePrinterStatus(await this.reports.readReport(), this.units);
  }

  async readActivity(): Promise<'ready' | 'busy'> {
    // A printer without an AMS can still report its job state.
    const report = await this.reports.readReport(
      (p) => typeof p.gcode_state === 'string' && !!p.gcode_state.trim(),
      { poll: true },
    );
    return isPrinterIdle(report) ? 'ready' : 'busy';
  }

  async upload(_file: FileMetadata, _path: string): Promise<{ remotePath: string }> {
    throw unsupported();
  }
  async startPrint(_remotePath: string, _options: PrintOptions, _id: string): Promise<void> {
    throw unsupported();
  }
  async stopPrint(_id: string): Promise<void> {
    throw unsupported();
  }

  async printArtifact(path: string, options: PrintOptions, operationId: string, modelName: string) {
    const slot = options.useAms ? options.amsMapping?.[0] : undefined;
    const source = options.useAms ? String(slot) : 'external';
    if (!this.plan[source])
      throw new AppError(
        'studio_supply_unsupported',
        'The selected supply is not configured in Studio',
        409,
      );
    if (
      !options.bedLeveling ||
      options.flowCalibration ||
      options.vibrationCalibration ||
      options.timelapse
    )
      throw unsupported();
    const before = await this.checkReady(slot);
    const dir = dirname(path);
    const job = studioJobName(modelName, operationId);
    // The GTK chooser can complete a non-ASCII name in a single-file directory.
    const project = join(dir, 'project');
    await mkdir(project, { mode: 0o700 });
    const artifact = join(project, job + '.gcode.3mf');
    const controls = join(dir, 'studio-workflow.json');
    await writeFile(controls, JSON.stringify(this.plan), {
      flag: 'wx',
      mode: 0o600,
    });
    try {
      await this.runner.run(
        python,
        [
          this.convertScript,
          '--studio-plate',
          path,
          artifact,
          String(options.plate),
          String(this.settings.MAX_ARTIFACT_MB * 1048576),
        ],
        dir,
      );
    } catch {
      throw new AppError(
        'invalid_studio_artifact',
        'Could not prepare the sliced plate for Studio',
        422,
      );
    }
    const env = {
      STUDIO_DRIVER_DISPLAY: this.settings.STUDIO_DISPLAY,
      STUDIO_DRIVER_XAUTHORITY: this.settings.STUDIO_XAUTHORITY,
    };
    const args = [controls, source, artifact];
    try {
      const { stdout } = await this.runner.run(python, [this.driver, 'prepare', ...args], dir, env);
      if (stdout.trim() !== 'prepared') throw new Error('Unexpected Studio preparation result');
    } catch (error) {
      const stage =
        error instanceof CommandError &&
        /^studio_prepare:(main|file|plate|dialog|ams|popup|verify)$/.exec(error.log.trim())?.[1];
      throw new AppError(
        'studio_preparation_failed',
        stage ? `Studio preparation failed (${stage})` : 'Could not verify the Studio print dialog',
        502,
      );
    }
    // Only a still-intact prepared marker permits dismissing this job.
    const cancel = async () => {
      await this.runner.run(python, [this.driver, 'cancel', ...args], dir, env).catch(() => {});
    };
    try {
      const after = await this.checkReady(slot);
      if (before !== after)
        throw new AppError('ams_slot_unavailable', 'The selected AMS filament changed', 409);
    } catch (error) {
      await cancel();
      throw error;
    }

    try {
      const { stdout } = await this.runner.run(python, [this.driver, 'submit', ...args], dir, env);
      if (stdout.trim() === 'blocked') {
        await cancel();
        throw new AppError(
          'studio_preparation_failed',
          'The Studio print dialog changed before submission',
          502,
        );
      }
      if (stdout.trim() !== 'clicked') throw outcomeUnknown();
      await this.reports.readReport((report) => confirmsStudioPrint(report, job), {
        reportTimeout: this.settings.STUDIO_TIMEOUT_MS,
      });
    } catch (error) {
      if (error instanceof AppError && error.code === 'studio_preparation_failed') throw error;
      if (error instanceof CommandError && error.code === 'command_unavailable')
        throw new AppError(
          'studio_preparation_failed',
          'Studio submission driver is unavailable',
          502,
        );
      throw outcomeUnknown();
    }
  }

  private async checkReady(slot: number | undefined) {
    const report = await this.reports.readReport(
      (p) =>
        typeof p.gcode_state === 'string' &&
        (slot === undefined || (!!p.ams && typeof p.ams === 'object' && !Array.isArray(p.ams))),
    );
    if (!isPrinterIdle(report)) throw busy();
    if (slot === undefined) return null;
    const tray = parsePrinterStatus(report, this.units).slots.find((s) => s.slot === slot);
    if (tray?.present !== true || tray.material?.toUpperCase() !== 'PLA')
      throw new AppError(
        tray?.present === true ? 'ams_material_mismatch' : 'ams_slot_unavailable',
        'The selected AMS tray must contain identifiable PLA',
        409,
      );
    return tray.color;
  }
}

export async function studioPrinters(config: Config): Promise<ConfiguredPrintTarget[]> {
  if (!config.PRINTER_ENABLED || config.PRINTER_BACKEND !== 'studio') return [];
  try {
    const configPath = resolve(config.STUDIO_PRINTERS_FILE);
    const targets = configSchema.parse(await jsonFile(configPath));
    if (!isAbsolute(config.STUDIO_XAUTHORITY) || !isAbsolute(config.STUDIO_CLOUD_SOCKET))
      throw new Error('Studio socket and Xauthority must be absolute');
    const runner = new ProcessRunner(config.STUDIO_TIMEOUT_MS);
    const registeredDialogs = new Set<string>();
    return await Promise.all(
      targets.map(async ({ id, name, profile, serial, planFile }) => {
        const base = dirname(configPath);
        const plan = planSchema.parse(await jsonFile(resolve(base, planFile)));
        // A copied workflow must not authorize a different physical printer.
        const dialogs = new Set(
          Object.values(plan).map(({ amsDialog, submit }) =>
            amsDialog
              ? submit.anchors[amsDialog.printerAnchor]!.sha256
              : JSON.stringify(submit.anchors),
          ),
        );
        for (const dialog of dialogs) {
          if (registeredDialogs.has(dialog)) throw new Error('Duplicate Studio print dialog');
          registeredDialogs.add(dialog);
        }
        const units = PRINTER_PROFILES[profile].amsUnits;
        const amsSlots = Object.keys(plan)
          .filter((s) => s !== 'external')
          .map(Number);
        if (amsSlots.some((slot) => slot >= units * 4)) throw new Error('AMS slot out of range');
        return {
          id,
          name,
          profile,
          amsSlots,
          externalSpool: !!plan.external,
          printer: new BambuStudioPrinter(
            new StudioCloudReports(config.STUDIO_CLOUD_SOCKET, serial, config.PRINTER_TIMEOUT_MS),
            runner,
            plan,
            config,
            units,
          ),
        };
      }),
    );
  } catch {
    throw new Error('Invalid Studio printer configuration');
  }
}
