import {
  ExternalStoragesSchema,
  ExternalWriteSchema,
  ExternalWriteResultSchema,
} from './domain/external-storage.js';
import { createRoute, z } from '@hono/zod-openapi';
import type { OpenAPIHono } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { Readable } from 'node:stream';
import type { Services } from './bootstrap.js';
import { AppError } from './domain/errors.js';
import {
  ErrorResponse,
  PreviewSelectionQuery,
  PreviewPlateSchema,
  OperationSchema,
  PrintOptionsSchema,
  BrowserPrintSchema,
  PrinterStatusSchema,
  PrinterIndicatorsSchema,
  PrinterId,
  PrintTargetSchema,
  PrinterProfileSchema,
  Uuid,
  HistoryResponseSchema,
  VersionSchema,
  PreviewVersionSchema,
  SliceNameSchema,
} from './domain/schemas.js';
import type { PreviewService } from './services/preview.js';

const params = z.object({ uuid: Uuid });
const error = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponse } },
});
const errors = {
  400: error('Invalid UUID, idempotency key or unexpected request body'),
  404: error('Slice UUID does not exist'),
  409: error('File not ready, wrong format, busy printer or idempotency conflict'),
  413: error('Preview or request exceeds size limit'),
  422: error('Invalid G-code or print container'),
  503: error('Storage/printer unavailable or printer disabled'),
  500: error('Internal error; inspect server logs by UUID'),
};
const operation = (description: string) => ({
  description,
  content: { 'application/json': { schema: OperationSchema } },
});

export function registerPreviewRoutes(
  app: OpenAPIHono,
  services: Services & { ready?: boolean },
  preview: PreviewService,
) {
  app.use('/preview/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (services.ready === false)
      throw new AppError('dependency_unavailable', 'Restore storage and restart the server', 503);
    await next();
  });
  app.use('/history/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (services.ready === false)
      throw new AppError('dependency_unavailable', 'Restore storage and restart the server', 503);
    await next();
  });
  app.openapi(
    createRoute({
      method: 'get',
      path: '/printers/status',
      operationId: 'listBrowserPrinterIndicators',
      security: [],
      summary: 'List Studio printer indicators on the trusted LAN',
      description:
        'Read-only Studio cloud status, without direct printer connections. Returns display names and activity in configuration order, cached for five seconds. Unreachable printers are offline. Empty when Studio printing is disabled. No AMS data or physical action.',
      request: { query: z.object({}).strict() },
      responses: {
        200: {
          description: 'Studio printer indicators',
          content: { 'application/json': { schema: PrinterIndicatorsSchema } },
        },
        400: error('Unexpected query parameter'),
      },
    }),
    async (c) => {
      c.header('Cache-Control', 'no-store');
      return c.json(await services.printer.studioIndicators(), 200);
    },
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/history/data',
      operationId: 'listBrowserSliceHistory',
      security: [],
      summary: 'List ready slices on the trusted LAN',
      description:
        'Public on the trusted LAN. Reads SQLite only and returns up to 24 ready slice summaries in newest-first order. Only the first plate of each plate set is listed; appended results are excluded before search and pagination. Each series appears once. id, search, order and cursor use the latest successful result. Use rootId with /history/{uuid}/latest to resolve it again on navigation. Plate IDs/counts are included after first preview access. Comments are omitted. Optional q searches display names and source model filenames of listed results; cursor is the last result UUID from the previous page. No model bodies, settings, tokens, printer state or physical side effects.',
      request: {
        query: z.object({ cursor: Uuid.optional(), q: SliceNameSchema.optional() }).strict(),
      },
      responses: {
        200: {
          description: 'Ready slice summaries',
          content: { 'application/json': { schema: HistoryResponseSchema } },
        },
        400: errors[400],
        404: errors[404],
        409: errors[409],
        503: errors[503],
      },
    }),
    async (c) =>
      c.json(await preview.history(c.req.valid('query').cursor, c.req.valid('query').q), 200),
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/history/{uuid}/latest',
      operationId: 'openLatestSliceVersion',
      security: [],
      summary: 'Open the latest successful slice from its initial result UUID',
      description:
        'Trusted LAN. Resolves the first plate at request time. Optional resolve=json returns the canonical IDs instead of redirecting. No printing or new slice.',
      request: { params, query: z.object({ resolve: z.literal('json').optional() }).strict() },
      responses: {
        302: { description: 'Canonical /preview/{plateId}/{previewId} URL' },
        200: {
          description: 'Canonical preview identifiers',
          content: { 'application/json': { schema: z.object({ plateId: Uuid, previewId: Uuid }) } },
        },
        ...errors,
      },
    }),
    async (c) => {
      const target = await preview.latest(c.req.valid('param').uuid);
      if (c.req.valid('query').resolve) return c.json(target, 200);
      return c.redirect(`/preview/${target.plateId}/${target.previewId}`, 302);
    },
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/history/{uuid}/versions',
      operationId: 'listSliceVersions',
      security: [],
      summary: 'Read a version tree by initial result UUID',
      description:
        'Public on the trusted LAN, including comments. Ordered by successful publication, newest last. Empty for standalone results. SQLite only. No plate initialization or physical action.',
      request: { params, query: z.object({}).strict() },
      responses: {
        200: {
          description: 'Versions with direct parents',
          content: { 'application/json': { schema: z.array(VersionSchema) } },
        },
        400: errors[400],
        404: errors[404],
        409: errors[409],
        503: errors[503],
      },
    }),
    (c) => c.json(preview.versions(c.req.valid('param').uuid), 200),
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/preview/{uuid}/data',
      operationId: 'getBrowserPreviewData',
      security: [],
      summary: 'Load a LAN preview without token entry',
      description:
        'Public on the trusted LAN. Returns the selected version identifiers and number for multi-version sets, ready slice metadata, chosen display name or original model filename, and Studio printer choices (id, name and profile). Only matching print targets include supply options. Switching profiles requires a new slice. Reuses saved statistics when they describe the selected server-generated plate, including null statistics; otherwise inspects the selected G-code within the preview size limit. Initial UUID assignment may read the archive directory. Metadata success does not guarantee that the G-code body is available or within the preview limit; body requests still read and validate it. Does not expose the model body or API token. No physical printer action.',
      request: { params, query: PreviewSelectionQuery },
      responses: {
        200: {
          description: 'Preview statistics and printer availability',
          content: {
            'application/json': {
              schema: z
                .object({
                  file: z.object({
                    id: Uuid,
                    name: z.string(),
                    format: z.enum(['gcode', 'gcode.3mf']),
                    state: z.literal('ready'),
                    estimatedSeconds: z.number().nullable(),
                    filamentGrams: z.number().nullable(),
                    filamentMillimeters: z.number().nullable(),
                  }),
                  displayName: z.string(),
                  printerEnabled: z.boolean(),
                  printerChoices: z
                    .array(PrintTargetSchema.pick({ id: true, name: true, profile: true }))
                    .max(8)
                    .optional(),
                  printTargets: z.array(PrintTargetSchema).optional(),
                  printerProfile: PrinterProfileSchema,
                  plateId: Uuid,
                  previewId: Uuid,
                  plate: z.number().int(),
                  plates: z.array(PreviewPlateSchema),
                  version: PreviewVersionSchema.optional(),
                })
                .openapi('BrowserPreviewData'),
            },
          },
        },
        ...errors,
      },
    }),
    async (c) => {
      const details = await preview.details(
        c.req.valid('param').uuid,
        c.req.valid('query').previewId,
      );
      const studio =
        services.config.PRINTER_ENABLED && services.config.PRINTER_BACKEND === 'studio';
      const targets =
        studio &&
        details.file.format === 'gcode.3mf' &&
        services.files.ready(details.file.id).sourceModelId
          ? services.printer.destinations(details.printerProfile)
          : [];
      return c.json(
        {
          ...details,
          printerEnabled:
            services.config.PRINTER_ENABLED &&
            (services.config.PRINTER_BACKEND === 'studio'
              ? targets.length > 0
              : details.printerProfile === 'a1-mini-0.4'),
          ...(studio ? { printerChoices: services.printer.printerChoices() } : {}),
          ...(targets.length ? { printTargets: targets } : {}),
        },
        200,
      );
    },
  );
  const externalStorage = () => {
    if (!services.externalStorage)
      throw new AppError('external_storage_unavailable', 'USB storage is not configured', 503);
    return services.externalStorage;
  };
  app.openapi(
    createRoute({
      method: 'get',
      path: '/preview/{uuid}/external-storage',
      operationId: 'listBrowserExternalStorage',
      security: [],
      summary: 'List connected USB storage for a ready slice',
      description:
        'Trusted LAN, ready slice UUID required. Lists USB filesystem IDs, labels, capacity, mounted and writable flags only. No device paths, mountpoints, credentials or file listing. Includes unmounted devices. Read-only; does not mount, write or print.',
      request: { params, query: z.object({}).strict() },
      responses: {
        200: {
          description: 'Connected USB filesystems',
          content: { 'application/json': { schema: ExternalStoragesSchema } },
        },
        ...errors,
      },
    }),
    async (c) => {
      await preview.selection(c.req.valid('param').uuid);
      return c.json({ devices: await externalStorage().list() }, 200);
    },
  );
  app.use('/preview/:uuid/external-storage', async (c, next) => {
    if (c.req.method === 'POST' && c.req.header('Origin') !== new URL(c.req.url).origin)
      throw new AppError('forbidden_origin', 'USB write requires the same preview origin', 403);
    await next();
  });
  app.use(
    '/preview/:uuid/external-storage',
    bodyLimit({
      maxSize: 1024,
      onError: (c) =>
        c.json({ error: { code: 'too_large', message: 'Request size limit exceeded' } }, 413),
    }),
  );
  app.use('/preview/:uuid/external-storage', async (c, next) => {
    if (
      c.req.method === 'POST' &&
      c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
    )
      throw new AppError('unsupported_media_type', 'USB write requires application/json', 415);
    await next();
  });
  app.openapi(
    createRoute({
      method: 'post',
      path: '/preview/{uuid}/external-storage',
      operationId: 'writeBrowserExternalStorage',
      security: [],
      summary: 'Write the complete plate-set gcode.3mf to a selected USB filesystem',
      description:
        'PHYSICAL SIDE EFFECT: mounts the selected USB filesystem if necessary and writes the latest complete plate-set gcode.3mf, identical to browser download. Same-Origin POST, no CORS, strict application/json up to 1 KiB. Only a server-issued storageId is accepted; no client paths. Does not start a printer. Single write at a time. Rechecks the device, pins the mount directory, uses exclusive creation, checks byte count and flushes before success. Existing files are never overwritten; repeated requests return 409 external_file_exists. No automatic retries.',
      request: {
        params,
        query: z.object({}).strict(),
        headers: z.object({
          Origin: z.url().openapi({ example: 'http://raspberrypi.local:3000' }),
        }),
        body: {
          required: true,
          content: {
            'application/json': {
              schema: ExternalWriteSchema,
              example: { storageId: 'a'.repeat(64) },
            },
          },
        },
      },
      responses: {
        200: {
          description: 'USB write flushed successfully',
          content: { 'application/json': { schema: ExternalWriteResultSchema } },
        },
        403: error('Missing or mismatched Origin'),
        415: error('USB write requires application/json'),
        ...errors,
      },
    }),
    async (c) => {
      const { group } = await preview.selection(c.req.valid('param').uuid);
      return c.json(
        await externalStorage().write(group.fileId, c.req.valid('json').storageId),
        200,
      );
    },
  );
  const slicePath = '/preview/:uuid/slices';
  app.use(slicePath, async (c, next) => {
    if (c.req.method === 'POST' && c.req.header('Origin') !== new URL(c.req.url).origin)
      throw new AppError(
        'forbidden_origin',
        'Slice must be requested from the same preview origin',
        403,
      );
    await next();
  });
  app.use(
    slicePath,
    bodyLimit({
      maxSize: 1024,
      onError: (c) =>
        c.json({ error: { code: 'too_large', message: 'Request size limit exceeded' } }, 413),
    }),
  );
  const browserSlice = z.object({ printerProfile: PrinterProfileSchema }).strict();
  const browserJob = z.object({
    id: Uuid,
    state: z.enum(['queued', 'running', 'succeeded', 'failed']),
    resultFileId: Uuid.nullable(),
    error: ErrorResponse.shape.error.nullable(),
  });
  app.openapi(
    createRoute({
      method: 'post',
      path: '/preview/{uuid}/slices',
      operationId: 'resliceBrowserPreview',
      security: [],
      summary: 'Reslice a ready preview for another printer',
      description:
        'Trusted LAN. Same-Origin POST, no CORS, application/json up to 1 KiB. Rebuilds the entire plate set in order as one queued job, changing only the allowlisted printer profile. Each plate requires its own stored source and slice options (409 otherwise). Publishes a new set only on complete success, leaving the original intact. Never uploads to or starts a printer.',
      request: {
        params,
        query: PreviewSelectionQuery,
        headers: z.object({ Origin: z.url() }),
        body: {
          required: true,
          content: {
            'application/json': { schema: browserSlice, example: { printerProfile: 'p2s-0.4' } },
          },
        },
      },
      responses: {
        202: {
          description: 'Queued slice; poll the job UUID under this preview',
          content: { 'application/json': { schema: browserJob } },
        },
        403: error('Missing or mismatched Origin'),
        ...errors,
        409: error(
          'Plate source or settings unavailable (plate_source_missing), file not ready or queue full',
        ),
      },
    }),
    async (c) => {
      const { selected, previews } = await preview.selection(
        c.req.valid('param').uuid,
        c.req.valid('query').previewId,
      );
      const job = services.jobs.reslice(previews, selected, c.req.valid('json').printerProfile);
      return c.json(
        { id: job.id, state: job.state, resultFileId: job.resultFileId, error: job.error },
        202,
      );
    },
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/preview/{uuid}/slices/{jobId}',
      operationId: 'getBrowserReslice',
      security: [],
      summary: 'Read the reslice status for a ready preview',
      description:
        'Returns only job UUID, state, result UUID and bounded error for a job using this preview source. On success, resultFileId opens the corresponding selected plate in the new set via /preview/{resultFileId}. No source model or slice settings. Read-only; never prints.',
      request: { params: params.extend({ jobId: Uuid }), query: PreviewSelectionQuery },
      responses: {
        200: {
          description: 'queued/running/succeeded/failed; resultFileId is available only on success',
          content: { 'application/json': { schema: browserJob } },
        },
        ...errors,
      },
    }),
    async (c) => {
      const { selected } = await preview.selection(
        c.req.valid('param').uuid,
        c.req.valid('query').previewId,
      );
      const file = preview.file(selected.fileId);
      const job = services.jobs.get(c.req.valid('param').jobId);
      if (!file.sourceModelId || job.modelId !== file.sourceModelId)
        throw new AppError('job_not_found', 'Job does not belong to this preview source', 404);
      return c.json(
        { id: job.id, state: job.state, resultFileId: job.resultFileId, error: job.error },
        200,
      );
    },
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/preview/{uuid}/gcode',
      operationId: 'getBrowserPreviewGcode',
      security: [],
      summary: 'Read the selected slice toolpath without token entry',
      description: `Public on the trusted LAN. Extracts the full G-code for previewId within this plate UUID (default first available). Limit ${services.config.MAX_PREVIEW_MB} MiB after decompression; no total line-count limit. No physical printer action.`,
      request: { params, query: PreviewSelectionQuery },
      responses: {
        200: {
          description: 'Bounded G-code text',
          content: {
            'text/plain': { schema: z.string(), example: 'G21\nG90\nM83\nG1 X10 Y10 Z0.2 E1\n' },
          },
        },
        ...errors,
      },
    }),
    async (c) =>
      c.text(
        await preview.selectedText(c.req.valid('param').uuid, c.req.valid('query').previewId),
        200,
      ),
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/preview/{uuid}/thumbnail',
      operationId: 'getBrowserPlateThumbnail',
      security: [],
      summary: 'Read a bounded top view of the selected plate',
      description:
        'Trusted LAN, ready slice only. Generates a top view from the selected plate G-code with at most 4096 sampled segments. Generation yields in bounded batches, supports cancellation and shares the two-preview processing limit; busy returns 503 preview_busy. No model bodies, settings or physical action.',
      request: { params, query: PreviewSelectionQuery },
      responses: {
        200: {
          description: 'Plate thumbnail',
          content: { 'image/svg+xml': { schema: z.string() } },
        },
        ...errors,
      },
    }),
    async (c) => {
      const svg = await preview.thumbnail(
        c.req.valid('param').uuid,
        c.req.valid('query').previewId,
        c.req.raw.signal,
      );
      c.header('Content-Type', 'image/svg+xml');
      return c.body(svg, 200);
    },
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/preview/{uuid}/download',
      operationId: 'downloadBrowserSlice',
      security: [],
      summary: 'Download the selected slice without token entry',
      description:
        'Public on the trusted LAN. Streams only a ready G-code/gcode.3mf slice; model download and file listing are not available here. No physical printer action.',
      request: { params },
      responses: {
        200: {
          description: 'Stored print artifact',
          content: {
            'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) },
          },
        },
        ...errors,
      },
    }),
    async (c) => {
      const id = c.req.valid('param').uuid;
      const { group } = await preview.selection(id);
      const { file, stream } = await services.files.download(group.fileId);
      return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(file.size),
          'Content-Disposition': `attachment; filename="${file.id}.${file.format}"`,
          'Cache-Control': 'no-store',
        },
      });
    },
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/preview/{uuid}/printer',
      operationId: 'getBrowserPrinterStatus',
      security: [],
      summary: 'Read AMS state for a ready LAN preview',
      description:
        'Trusted LAN, ready slice UUID required. In Studio mode, printerId selects a configured destination of the same sliced profile and requests a fresh cloud snapshot. LAN mode may use a snapshot cached for five seconds. Returns bounded printer state and AMS trays. Read-only.',
      request: {
        params,
        query: z.object({ previewId: Uuid.optional(), printerId: PrinterId.optional() }).strict(),
      },
      responses: {
        200: {
          description: 'Printer and AMS snapshot',
          content: { 'application/json': { schema: PrinterStatusSchema } },
        },
        502: error('Printer status unavailable'),
        ...errors,
      },
    }),
    async (c) => {
      const { printerId, previewId } = c.req.valid('query');
      const { selected } = await preview.selection(c.req.valid('param').uuid, previewId);
      if (!services.config.PRINTER_ENABLED)
        throw new AppError('printer_disabled', 'Printer is not configured', 503);
      const studio = services.config.PRINTER_BACKEND === 'studio';
      if (printerId || studio) {
        const file = services.files.ready(selected.fileId);
        if (file.format !== 'gcode.3mf' || !file.sourceModelId)
          throw new AppError('wrong_kind', 'Printer status requires a printable slice', 409);
        services.printer.validateDestination(
          printerId,
          file.sliceOptions?.printerProfile ?? 'a1-mini-0.4',
        );
      }
      return c.json(await services.printer.status(studio, printerId), 200);
    },
  );
  app.use('/preview/:uuid/print', async (c, next) => {
    if (c.req.method === 'POST' && c.req.header('Origin') !== new URL(c.req.url).origin)
      throw new AppError(
        'forbidden_origin',
        'Print must be requested from the same preview origin',
        403,
      );
    await next();
  });
  app.use(
    '/preview/:uuid/print',
    bodyLimit({
      maxSize: 1024,
      onError: (c) =>
        c.json({ error: { code: 'too_large', message: 'Request size limit exceeded' } }, 413),
    }),
  );
  app.use('/preview/:uuid/print', async (c, next) => {
    if (
      c.req.method === 'POST' &&
      c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' &&
      (await c.req.text()).length
    )
      throw new AppError('invalid_request', 'Print settings require application/json', 400);
    await next();
  });
  app.openapi(
    createRoute({
      method: 'post',
      path: '/preview/{uuid}/print',
      operationId: 'startBrowserPrint',
      security: [],
      summary: 'Start the previewed print after explicit browser confirmation',
      description:
        'PHYSICAL SIDE EFFECT: transfers the chosen plate, heats and moves the printer. Same-origin POST with an Idempotency-Key UUID, after browser confirmation. Studio mode requires application/json with printerId and useAms. If useAms is true, amsMapping contains one slot (4 × unit + tray). LAN mode also accepts an empty body for external-spool defaults. Query previewId selects the confirmed plate. pending → accepted/failed/unknown. The job name uses the source model filename. Studio sends it to Bambu Cloud with an operation-specific suffix and requires matching job telemetry for acceptance. Repeat the same key to retrieve its prior result.',
      request: {
        params,
        query: PreviewSelectionQuery,
        headers: z.object({
          Origin: z.url().openapi({ example: 'http://raspberrypi.local:3000' }),
          'Idempotency-Key': Uuid,
        }),
        body: {
          required: false,
          content: {
            'application/json': {
              schema: BrowserPrintSchema,
              example: { useAms: true, amsMapping: [0] },
            },
          },
        },
      },
      responses: {
        200: operation('Command accepted or previous operation returned'),
        502: operation('Transfer or command failed'),
        504: operation('Unknown result; inspect physical printer before another operation'),
        403: error('Missing or cross-origin Origin header'),
        ...errors,
      },
    }),
    async (c) => {
      const raw = await c.req.text();
      let settings = BrowserPrintSchema.parse({});
      if (raw.length) {
        if (
          c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
        )
          throw new AppError('invalid_request', 'Print settings require application/json', 400);
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          throw new AppError('invalid_request', 'Invalid print settings JSON', 400);
        }
        settings = BrowserPrintSchema.parse(body);
      }
      const { selected } = await preview.selection(
        c.req.valid('param').uuid,
        c.req.valid('query').previewId,
      );
      if (!services.config.PRINTER_ENABLED)
        throw new AppError('printer_disabled', 'Printer is not configured', 503);
      const op = await services.printer.print(
        selected.fileId,
        PrintOptionsSchema.parse({ ...settings, plate: selected.sourcePlate }),
        c.req.valid('header')['Idempotency-Key'],
      );
      return c.json(op, op.state === 'unknown' ? 504 : op.state === 'failed' ? 502 : 200);
    },
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: '/preview/{uuid}/print/{operationId}',
      operationId: 'getBrowserPrintOperation',
      security: [],
      summary: 'Read an existing print operation for this preview',
      description:
        'Requires the exact print operation UUID as well as its preview. Reads storage without dispatching the operation.',
      request: { params: params.extend({ operationId: Uuid }), query: PreviewSelectionQuery },
      responses: { 200: operation('Stored print operation'), ...errors },
    }),
    async (c) => {
      const { uuid, operationId } = c.req.valid('param');
      const { selected } = await preview.selection(uuid, c.req.valid('query').previewId);
      const op = services.printer.get(operationId);
      if (
        'action' in op ||
        op.fileId !== selected.fileId ||
        op.options.plate !== selected.sourcePlate
      )
        throw new AppError(
          'operation_not_found',
          'Print operation does not belong to this preview',
          404,
        );
      return c.json(op, 200);
    },
  );
}
