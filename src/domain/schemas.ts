import { z } from '@hono/zod-openapi';
import { PRINTER_PROFILE_IDS } from './printers.js';
export const PrinterProfileSchema = z.enum(PRINTER_PROFILE_IDS);
export const Uuid = z.string().uuid().openapi({ example: '0198cdf0-b8f1-4de0-8d67-2d9e95ed019c' });
export const PlateNumber = z.number().int().min(1).max(100);
export const PlateQuery = z
  .object({
    plate: z
      .string()
      .regex(/^[1-9]\d{0,2}$/)
      .transform(Number)
      .pipe(PlateNumber)
      .optional(),
  })
  .strict();
export const PreviewSelectionQuery = z.object({ previewId: Uuid.optional() }).strict();
export const PreviewPlateSchema = z.object({ id: Uuid, plate: PlateNumber });
export type PlateSet = { id: string; rootFileId: string; fileId: string; createdAt: string };
export type PlatePreview = {
  id: string;
  plateId: string;
  fileId: string;
  plate: number;
  sourcePlate: number;
};
export const ErrorInfo = z.object({
  code: z.string(),
  message: z.string(),
  parentId: Uuid.optional(),
});
export const ErrorResponse = z.object({ error: ErrorInfo }).openapi('ErrorResponse');
export const SliceNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine(
    (name) =>
      ![...name].some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ),
    'Control characters are not allowed',
  );
export const VersionCommentSchema = z
  .string()
  .regex(/^[^\r\n\u0085\u2028\u2029]*$/)
  .pipe(SliceNameSchema)
  .openapi({
    minLength: 1,
    maxLength: 80,
    description: 'Single line, trimmed. Visible on the trusted LAN.',
    example: '穴径を変更',
  });
export const VersionSchema = z
  .object({
    resultId: Uuid,
    previousId: Uuid.nullable(),
    versionNo: z.number().int().positive(),
    comment: VersionCommentSchema.nullable(),
  })
  .openapi('SliceVersion');
export type SliceVersion = z.infer<typeof VersionSchema>;
export const PreviewVersionSchema = z.object({
  rootId: Uuid,
  resultId: Uuid,
  versionNo: z.number().int().positive(),
});
export type PreviewVersion = z.infer<typeof PreviewVersionSchema>;
export const SliceOptionsSchema = z
  .object({
    printerProfile: PrinterProfileSchema.default('a1-mini-0.4'),
    filamentProfile: z.literal('generic-pla').default('generic-pla'),
    layerHeight: z.number().min(0.08).max(0.28).default(0.2),
    infillDensity: z.number().min(0).max(100).default(15),
    support: z.boolean().default(false),
    mesh: z
      .object({
        linearDeflection: z.number().min(0.01).max(1).default(0.1),
        angularDeflection: z.number().min(0.05).max(1).default(0.5),
      })
      .strict()
      .default({ linearDeflection: 0.1, angularDeflection: 0.5 }),
    settings: z
      .object({
        brim: z
          .boolean()
          .optional()
          .openapi({ description: 'Set false to disable brim or true to use automatic brim.' }),
        wallLoops: z.number().int().min(1).max(10).optional(),
        topShellLayers: z.number().int().min(0).max(20).optional(),
        bottomShellLayers: z.number().int().min(0).max(20).optional(),
      })
      .strict()
      .default({}),
  })
  .strict()
  .openapi('SliceOptions');
export type SliceOptions = z.infer<typeof SliceOptionsSchema>;
export const FileSchema = z
  .object({
    id: Uuid,
    name: z.string(),
    displayName: SliceNameSchema.optional(),
    comment: VersionCommentSchema.optional(),
    format: z.enum(['stl', 'step', 'gcode', 'gcode.3mf']),
    size: z.number().int().nonnegative(),
    createdAt: z.string().datetime(),
    sourceModelId: Uuid.nullable(),
    parentId: Uuid.optional(),
    plate: PlateNumber.optional(),
    sliceOptions: SliceOptionsSchema.nullable(),
    state: z.enum(['staging', 'ready', 'failed']),
    error: ErrorInfo.nullable(),
    estimatedSeconds: z.number().nonnegative().nullable(),
    filamentGrams: z.number().nonnegative().nullable(),
    filamentMillimeters: z.number().nonnegative().nullable(),
  })
  .openapi('FileMetadata');
export type FileMetadata = z.infer<typeof FileSchema>;
export const JobSchema = z
  .object({
    id: Uuid,
    modelId: Uuid,
    baseId: Uuid.optional(),
    comment: VersionCommentSchema.optional(),
    parentId: Uuid.optional(),
    plate: PlateNumber.optional(),
    plateId: Uuid.optional(),
    name: SliceNameSchema.optional(),
    options: SliceOptionsSchema,
    state: z.enum(['queued', 'running', 'succeeded', 'failed']),
    createdAt: z.string().datetime(),
    startedAt: z.string().datetime().nullable(),
    finishedAt: z.string().datetime().nullable(),
    resultFileId: Uuid.nullable(),
    error: ErrorInfo.nullable(),
  })
  .openapi('SliceJob');
export type SliceJob = z.infer<typeof JobSchema>;
export const HistoryItemSchema = z
  .object({
    rootId: Uuid,
    id: Uuid,
    plateId: Uuid.optional(),
    previewId: Uuid.optional(),
    plateCount: z.number().int().positive().optional(),
    name: z.string(),
    createdAt: z.string().datetime(),
    format: z.enum(['gcode', 'gcode.3mf']),
    estimatedSeconds: z.number().nonnegative().nullable(),
    filamentGrams: z.number().nonnegative().nullable(),
  })
  .openapi('SliceHistoryItem');
export const HistoryResponseSchema = z
  .object({
    items: z.array(HistoryItemSchema),
    nextCursor: Uuid.nullable(),
  })
  .openapi('SliceHistoryPage');
export const PrinterId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
export const PrintTargetSchema = z.object({
  id: PrinterId,
  name: z.string().min(1).max(60),
  profile: PrinterProfileSchema,
  amsSlots: z.array(z.number().int().min(0).max(15)).max(16),
  externalSpool: z.boolean(),
});
export type PrintTarget = z.infer<typeof PrintTargetSchema>;
export const PrinterIndicatorsSchema = z
  .array(
    PrintTargetSchema.pick({ name: true })
      .extend({ state: z.enum(['offline', 'ready', 'busy']) })
      .strict(),
  )
  .max(8)
  .openapi('PrinterIndicators', { example: [{ name: 'P2S', state: 'ready' }] });
export type PrinterIndicators = z.infer<typeof PrinterIndicatorsSchema>;
const AmsSlot = z.number().int().min(0).max(15);
const PrintOptionsBase = z
  .object({
    plate: PlateNumber,
    printerId: PrinterId.optional(),
    bedLeveling: z.boolean().default(true),
    flowCalibration: z.boolean().default(false),
    vibrationCalibration: z.boolean().default(false),
    timelapse: z.boolean().default(false),
    useAms: z.boolean().default(false),
    amsMapping: z.array(AmsSlot).max(1).optional().openapi({
      description: 'One standard AMS slot (4 × unit + tray). Required when useAms is true.',
    }),
  })
  .strict();
function validateAms(
  v: { useAms: boolean; amsMapping?: number[]; printerId?: string },
  c: z.RefinementCtx,
) {
  if (v.useAms && v.amsMapping?.length !== 1)
    c.addIssue({ code: 'custom', message: 'useAms requires one amsMapping slot' });
  if (!v.useAms && v.amsMapping)
    c.addIssue({ code: 'custom', message: 'amsMapping requires useAms' });
  if (!v.printerId && v.amsMapping?.some((slot) => slot > 3))
    c.addIssue({ code: 'custom', message: 'The default printer supports slots 0–3' });
}
export const PrintOptionsSchema = PrintOptionsBase.extend({ plate: PlateNumber.default(1) })
  .superRefine(validateAms)
  .openapi('PrintOptions');
export type PrintOptions = z.infer<typeof PrintOptionsSchema>;
export const PrintRequestOptionsSchema = PrintOptionsBase.extend({
  plate: PlateNumber.optional().openapi({
    description: 'Omit to print the result metadata plate, or plate 1 for legacy results.',
  }),
})
  .superRefine(validateAms)
  .openapi('PrintRequestOptions');
export type PrintRequestOptions = z.infer<typeof PrintRequestOptionsSchema>;
export const PrintRequestSchema = z
  .object({
    fileId: Uuid,
    options: PrintRequestOptionsSchema.default({
      bedLeveling: true,
      flowCalibration: false,
      vibrationCalibration: false,
      timelapse: false,
      useAms: false,
    }),
  })
  .strict()
  .openapi('PrintRequest');
export const OperationSchema = z
  .object({
    id: Uuid,
    fileId: Uuid,
    options: PrintOptionsSchema,
    state: z.enum(['pending', 'accepted', 'failed', 'unknown']),
    createdAt: z.string().datetime(),
    error: ErrorInfo.nullable(),
  })
  .openapi('PrintOperation');
export type PrintOperation = z.infer<typeof OperationSchema>;
export const StopRequestSchema = z.object({}).strict().openapi('StopPrintRequest');
export const StopOperationSchema = z
  .object({
    id: Uuid,
    action: z.literal('stop'),
    state: z.enum(['pending', 'accepted', 'failed', 'unknown']),
    createdAt: z.string().datetime(),
    error: ErrorInfo.nullable(),
  })
  .openapi('StopPrintOperation');
export type StopPrintOperation = z.infer<typeof StopOperationSchema>;
export const PrinterOperationSchema = z
  .union([OperationSchema, StopOperationSchema])
  .openapi('PrinterOperation');

export const PrinterStatusSchema = z
  .object({
    observedAt: z.string().datetime(),
    gcodeState: z.string().max(40).nullable(),
    amsConnected: z.boolean().nullable(),
    currentSlot: AmsSlot.nullable(),
    externalSpoolActive: z.boolean().nullable(),
    slots: z
      .array(
        z.object({
          slot: AmsSlot,
          present: z.boolean().nullable(),
          material: z.string().max(40).nullable(),
          color: z
            .string()
            .regex(/^#[0-9A-F]{6}$/)
            .nullable(),
          remainingPercent: z.number().int().min(0).max(100).nullable(),
          active: z.boolean(),
        }),
      )
      .max(16),
  })
  .openapi('PrinterStatus');
export type PrinterStatus = z.infer<typeof PrinterStatusSchema>;
export const BrowserPrintSchema = z
  .object({
    printerId: PrinterId.optional(),
    useAms: z.boolean().default(false),
    amsMapping: z.array(AmsSlot).length(1).optional(),
  })
  .strict()
  .superRefine((v, c) => {
    if (v.useAms !== Boolean(v.amsMapping))
      c.addIssue({
        code: 'custom',
        message: 'AMS use requires exactly one slot; external spool must omit amsMapping',
      });
  })
  .openapi('BrowserPrintSettings');
