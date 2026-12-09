import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { BambuStudioPrinter } from '../src/adapters/studio-printer.js';
import { parsePrinterStatus } from '../src/adapters/printer-status.js';
import { PrinterService } from '../src/services/printer.js';
import { PrintOptionsSchema, SliceOptionsSchema } from '../src/domain/schemas.js';
import { AppError } from '../src/domain/errors.js';
import { MODEL, setup } from './helpers.js';

const report = {
  gcode_state: 'IDLE',
  ams: {
    ams_exist_bits: '2',
    tray_exist_bits: '20',
    ams: [
      { id: '1', tray: [{ id: '1', tray_type: 'PLA', tray_color: '112233FF', tray_uuid: 'rfid' }] },
    ],
  },
};

it('reads the hexadecimal AMS occupancy mask reported by a P2S', () => {
  const status = parsePrinterStatus({ ams: { ams_exist_bits: '1', tray_exist_bits: 'f' } }, 4);
  expect(status.slots.map(({ present }) => present)).toEqual([true, true, true, true]);
});

it('exposes compatible destinations, reads the selected printer and persists a single Studio dispatch', async () => {
  const c = await setup();
  try {
    const studio = {
      ...c.adapter,
      printArtifact: vi.fn(async () => {}),
      readStatus: vi.fn(async () => parsePrinterStatus(report, 4)),
    };
    const second = { ...studio, readStatus: vi.fn(async () => parsePrinterStatus(report, 4)) };
    const info = {
      id: 'p2s-workshop',
      name: 'Workshop P2S',
      profile: 'p2s-0.4' as const,
      amsSlots: [5],
      externalSpool: true,
    };
    const printer = new PrinterService(c.files, c.adapter, c.dir, [
      { ...info, printer: studio },
      { ...info, id: 'p2s-farm', name: 'Farm P2S', printer: second },
      { ...info, id: 'mini', profile: 'a1-mini-0.4', printer: c.adapter },
    ]);
    const app = createApp({
      ...c,
      config: { ...c.config, PRINTER_ENABLED: true, PRINTER_BACKEND: 'studio' },
      printer,
    });
    const model = await c.files.upload(new File([MODEL], 'studio.stl'));
    const job = c.jobs.create(model.id, SliceOptionsSchema.parse({ printerProfile: 'p2s-0.4' }));
    await c.jobs.idle();
    const id = c.jobs.get(job.id).resultFileId!;
    const start = '/preview/' + id;
    const metadata = await (await app.request(start + '/data')).json();
    expect(metadata).toMatchObject({
      printerEnabled: true,
      printTargets: [info, { ...info, id: 'p2s-farm', name: 'Farm P2S' }],
    });
    expect(Object.keys(metadata.printTargets[0])).toEqual(Object.keys(info));
    expect(studio.readStatus).not.toHaveBeenCalled();
    expect((await app.request(start + '/printer?printerId=mini')).status).toBe(409);
    const statusPath = start + '/printer?printerId=p2s-workshop';
    const status = await (await app.request(statusPath)).json();
    expect(status.slots.find(({ slot }: { slot: number }) => slot === 5)).toMatchObject({
      material: 'PLA',
      color: '#112233',
      present: true,
    });
    expect(JSON.stringify(status)).not.toContain('rfid');
    // Opening the print dialog again must not reuse the earlier snapshot.
    expect((await app.request(statusPath)).status).toBe(200);
    expect(studio.readStatus).toHaveBeenCalledTimes(2);
    expect(second.readStatus).not.toHaveBeenCalled();
    const key = randomUUID();
    const options = { printerId: info.id, useAms: true, amsMapping: [5] };
    const post = (printerId: string, origin?: string) =>
      app.request(start + '/print', {
        method: 'POST',
        headers: {
          ...(origin ? { Origin: origin } : {}),
          'Idempotency-Key': key,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ...options, printerId }),
      });
    expect((await post(info.id)).status).toBe(403);
    expect(studio.printArtifact).not.toHaveBeenCalled();
    const sent = await post(info.id, 'http://localhost');
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ id: key, state: 'accepted', options });
    expect((await post('p2s-farm', 'http://localhost')).status).toBe(409);
    expect((await post(info.id, 'http://localhost')).status).toBe(200);
    const read = await app.request(start + '/print/' + key);
    expect(await read.json()).toMatchObject({ state: 'accepted' });
    expect(studio.printArtifact).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/artifact\.gcode\.3mf$/),
      expect.objectContaining({ ...options, plate: 1 }),
      key,
    );
    expect(studio.upload).not.toHaveBeenCalled();
    expect(studio.startPrint).not.toHaveBeenCalled();
    const spec = await (await app.request('/openapi.json')).json();
    expect(spec.paths['/preview/{uuid}/print/{operationId}'].get.operationId).toBe(
      'getBrowserPrintOperation',
    );
    expect(spec.paths['/preview/{uuid}/printer'].get.parameters).toContainEqual(
      expect.objectContaining({ in: 'query', name: 'printerId' }),
    );
  } finally {
    await c.close();
  }
});

it.each([
  ['blocked', '', 'studio_preparation_failed'],
  ['clicked', 'unrelated', 'printer_outcome_unknown'],
  ['clicked', 'exact', undefined],
] as const)(
  'requires exact job telemetry after the guarded Studio click (%s, %s)',
  async (click, ack, errorCode) => {
    const c = await setup();
    try {
      const id = randomUUID();
      const readReport = vi.fn(async (match?: (p: Record<string, unknown>) => boolean) => {
        if (!match || match(report)) return report;
        const job = {
          gcode_state: 'RUNNING',
          subtask_name: ack === 'exact' ? id : 'another-job-' + id,
        };
        if (match(job)) return job;
        throw new AppError('printer_status_unavailable', 'No matching report', 502);
      });
      const run = vi.fn(async (_command: string, args: string[]) => ({
        stdout: args[1] === 'prepare' ? 'prepared' : args[1] === 'submit' ? click : '',
        stderr: '',
      }));
      const steps = {
        title: 'Send print job',
        size: [1, 1] as [number, number],
        anchors: [],
        point: [0, 0] as [number, number],
      };
      const adapter = new BambuStudioPrinter(
        { readReport },
        { run },
        { '5': { open: [steps, steps], steps: [steps], submit: steps } },
        c.config,
        4,
      );
      const job = adapter.printArtifact(
        join(c.dir, 'artifact.gcode.3mf'),
        PrintOptionsSchema.parse({ printerId: 'p2s', useAms: true, amsMapping: [5], plate: 2 }),
        id,
      );
      if (errorCode) await expect(job).rejects.toMatchObject({ code: errorCode });
      else await expect(job).resolves.toBeUndefined();
      expect(run.mock.calls.map(([, args]) => args[1])).toEqual([
        '--studio-plate',
        'prepare',
        'submit',
      ]);
      expect(run.mock.calls[0]?.[1].slice(3, 5)).toEqual([join(c.dir, id + '.gcode.3mf'), '2']);
      expect(readReport).toHaveBeenCalledTimes(click === 'clicked' ? 3 : 2);
    } finally {
      await c.close();
    }
  },
);
