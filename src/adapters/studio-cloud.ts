import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { AppError } from '../domain/errors.js';

const snapshot = z
  .object({
    serial: z.string(),
    print: z
      .object({
        gcode_state: z.string().trim().min(1).max(40),
        subtask_name: z.string().max(1024).optional(),
        gcode_file: z.string().max(1024).optional(),
        ams: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  })
  .strict();
const unavailable = () =>
  new AppError('printer_status_unavailable', 'Studio cloud status is unavailable', 502);

export class StudioCloudReports {
  constructor(
    private readonly socket: string,
    private readonly serial: string,
    private readonly timeout: number,
  ) {}

  private async request(timeout: number) {
    const client = createConnection({ path: this.socket });
    const timer = setTimeout(() => client.destroy(unavailable()), timeout);
    try {
      client.end(this.serial);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of client) {
        size += chunk.length;
        if (size > 65536) throw unavailable();
        chunks.push(chunk);
      }
      const data = snapshot.parse(JSON.parse(Buffer.concat(chunks).toString()));
      if (data.serial !== this.serial) throw unavailable();
      return data.print;
    } catch {
      throw unavailable();
    } finally {
      clearTimeout(timer);
      client.destroy();
    }
  }

  async readReport(
    matches: (report: Record<string, unknown>) => boolean = () => true,
    { reportTimeout, poll = false }: { reportTimeout?: number; poll?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const limit = poll ? Math.min(12000, this.timeout) : (reportTimeout ?? this.timeout);
    const deadline = Date.now() + limit;
    // Only an already submitted job waits for subsequent cloud snapshots.
    do {
      const report = await this.request(Math.max(1, deadline - Date.now()));
      if (matches(report)) return report;
      if (!reportTimeout || Date.now() + 3000 >= deadline) break;
      await delay(3000);
    } while (Date.now() < deadline);
    throw unavailable();
  }
}
