import { z } from '@hono/zod-openapi';
import type { Readable } from 'node:stream';

export const ExternalStorageId = z.string().regex(/^[a-f0-9]{64}$/);
export const ExternalStorageSchema = z.object({
  id: ExternalStorageId,
  name: z.string(),
  size: z.number().int().nonnegative(),
  mounted: z.boolean(),
  writable: z.boolean(),
});
export const ExternalStoragesSchema = z.object({ devices: z.array(ExternalStorageSchema) });
export const ExternalWriteSchema = z.object({ storageId: ExternalStorageId }).strict();
export const ExternalWriteResultSchema = z.object({
  filename: z.string(),
  bytes: z.number().int(),
});
export type ExternalStorageDevice = z.infer<typeof ExternalStorageSchema>;
export interface ExternalStorage {
  list(): Promise<ExternalStorageDevice[]>;
  write(id: string, filename: string, size: number, source: () => Promise<Readable>): Promise<void>;
}
