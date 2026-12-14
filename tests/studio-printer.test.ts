import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { BambuStudioPrinter, studioPrinters } from '../src/adapters/studio-printer.js';
import { printName, studioJobName } from '../src/adapters/print-name.js';
import { CommandError, ProcessRunner } from '../src/adapters/command.js';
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

it('keeps model filenames bounded and distinguishes operations even with a shared UUID prefix', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const name = '取付部 (v1.2).STP';
  const first = studioJobName(name, id);
  expect(first).toMatch(/^取付部 \(v1\.2\)\.STP-[a-zA-Z0-9_-]{12}$/);
  expect(studioJobName(name, id)).toBe(first);
  expect(studioJobName(name, id.slice(0, -1) + '6')).not.toBe(first);
  expect(printName('.. /a:b?*\n\u202e.stl')).toBe('_a_b____.stl');
  expect(printName('...')).toBe('model');
  const long = studioJobName('部品'.repeat(50) + '.step', id);
  expect(Buffer.byteLength(long + '.gcode')).toBeLessThan(100);
  expect(long).toMatch(/^[部品]+\.step-[a-zA-Z0-9_-]{12}$/);
});

it('checks the X11 driver with synthetic dialogs and mocked input', async () => {
  await new ProcessRunner(5000).run(
    '/usr/bin/python3',
    ['-B', 'tests/studio-driver.py'],
    process.cwd(),
  );
});

it('validates AMS layout shifts and requires distinct slots on the same dialog', async () => {
  const c = await setup();
  try {
    const config = {
      ...c.config,
      PRINTER_ENABLED: true,
      PRINTER_BACKEND: 'studio' as const,
      STUDIO_XAUTHORITY: '/test',
      STUDIO_PRINTERS_FILE: join(c.dir, 'printers.json'),
    };
    const p2s = {
      id: 'p2s',
      name: 'P2S',
      profile: 'p2s-0.4',
      serial: 'test',
      planFile: 'plan.json',
    };
    await writeFile(config.STUDIO_PRINTERS_FILE, JSON.stringify([p2s]));
    const anchor = (x: number, y: number, char: string) => ({
      rect: [x, y, 10, 10],
      sha256: char.repeat(64),
    });
    const step = (title: string, popup = false) => ({
      title,
      popup,
      point: [10, 20],
      size: [200, 200],
      anchors: [anchor(10, 20, 'a')],
    });
    const workflow = (char: string) => ({
      open: [step('$project'), step('menu', true)],
      steps: [step('$job'), step('Send print job'), step('popup', true)],
      submit: {
        ...step('Send print job'),
        point: [180, 180],
        anchors: [
          anchor(20, 0, 'a'),
          anchor(10, 20, char),
          anchor(30, 30, 'b'),
          anchor(180, 180, 'c'),
        ],
      },
      amsDialog: { printerAnchor: 0, slotAnchor: 1, offsets: [[6, 12]] },
    });
    const load = async (second: ReturnType<typeof workflow>) => {
      await writeFile(join(c.dir, 'plan.json'), JSON.stringify({ 0: workflow('a'), 3: second }));
      return studioPrinters(config);
    };
    await expect(load(workflow('d'))).resolves.toMatchObject([{ amsSlots: [0, 3] }]);
    await expect(load(workflow('a'))).rejects.toThrow('Invalid Studio');
    for (const offsets of [[[0, 0]], [[-1, 12]], [[6, 33]], [[6, 11]]]) {
      const bad = workflow('d');
      bad.amsDialog.offsets = offsets;
      await expect(load(bad)).rejects.toThrow('Invalid Studio');
    }
    await load(workflow('d'));
    const mini = {
      id: 'mini',
      name: 'A1 mini',
      profile: 'a1-mini-0.4',
      serial: 'mini',
      planFile: 'mini.json',
    };
    const register = async (entry: typeof mini) => {
      await writeFile(config.STUDIO_PRINTERS_FILE, JSON.stringify([p2s, entry]));
      return studioPrinters(config);
    };
    const tray = workflow('b');
    tray.submit.anchors[0] = anchor(20, 0, 'e');
    await writeFile(join(c.dir, mini.planFile), JSON.stringify({ 1: tray }));
    await expect(register(mini)).resolves.toMatchObject([
      { id: 'p2s', amsSlots: [0, 3] },
      { id: 'mini', amsSlots: [1] },
    ]);
    for (const entry of [
      { ...mini, serial: p2s.serial },
      { ...mini, name: p2s.name },
      { ...mini, planFile: p2s.planFile },
      { ...mini, host: 'localhost' },
    ]) {
      await expect(register(entry)).rejects.toThrow('Invalid Studio');
    }
    await writeFile(join(c.dir, mini.planFile), JSON.stringify({ 4: tray }));
    await expect(register(mini)).rejects.toThrow('Invalid Studio');
  } finally {
    await c.close();
  }
});

it('reads the hexadecimal AMS occupancy mask reported by a P2S', () => {
  const status = parsePrinterStatus({ ams: { ams_exist_bits: '1', tray_exist_bits: 'f' } }, 4);
  expect(status.slots.map(({ present }) => present)).toEqual([true, true, true, true]);
});

it('lists only names and activity for all Studio profiles and isolates offline printers', async () => {
  const c = await setup();
  try {
    const path = '/printers/status';
    expect(await (await c.app.request(path)).json()).toEqual([]);
    const states = ['IDLE', 'RUNNING', null, 'PAUSE', 'FINISH', 'FAILED', 'PREPARE'];
    const config = { ...c.config, PRINTER_ENABLED: true, PRINTER_BACKEND: 'studio' as const };
    const run = vi.fn();
    const reports = states.map((state) => ({
      readReport: vi.fn(async (matches?: (report: Record<string, unknown>) => boolean) => {
        const report = { gcode_state: state };
        if (!matches?.(report)) throw new Error('unavailable');
        return report;
      }),
    }));
    const targets = reports.map((reader, i) => ({
      id: 'studio-' + i,
      name: 'Printer ' + i,
      profile: i ? ('p2s-0.4' as const) : ('a1-mini-0.4' as const),
      amsSlots: [1],
      externalSpool: true,
      printer: new BambuStudioPrinter(reader, { run }, {}, config, 1),
    }));
    const printer = new PrinterService(c.files, c.adapter, c.dir, targets);
    const app = createApp({ ...c, config, printer });
    expect((await app.request(path + '?printerId=studio-1')).status).toBe(400);
    const [first, second] = await Promise.all([app.request(path), app.request(path)]);
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('no-store');
    const expected = ['ready', 'busy', 'offline', 'busy', 'ready', 'ready', 'busy'].map(
      (state, i) => ({ name: 'Printer ' + i, state }),
    );
    expect(await first.json()).toEqual(expected);
    expect(await second.json()).toEqual(expected);
    expect(await (await app.request(path)).json()).toEqual(expected);
    for (const reader of reports) expect(reader.readReport).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(c.adapter.readStatus).not.toHaveBeenCalled();
    const spec = await (await app.request('/openapi.json')).json();
    expect(spec.paths[path].get).toMatchObject({
      operationId: 'listBrowserPrinterIndicators',
      security: [],
      responses: {
        200: {
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/PrinterIndicators' } },
          },
        },
      },
    });
    expect(spec.components.schemas.PrinterIndicators.items.properties.state.enum).toEqual([
      'offline',
      'ready',
      'busy',
    ]);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5100);
    reports[2]!.readReport.mockResolvedValueOnce({ gcode_state: 'IDLE' });
    expect((await printer.studioIndicators())[2]?.state).toBe('ready');
  } finally {
    vi.restoreAllMocks();
    await c.close();
  }
});

it('exposes compatible destinations, reads the selected printer and persists a single Studio dispatch', async () => {
  const c = await setup();
  try {
    const studio = {
      ...c.adapter,
      readActivity: vi.fn(async () => 'ready' as const),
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
      {
        ...info,
        id: 'mini',
        name: 'A1 mini',
        profile: 'a1-mini-0.4',
        printer: { ...c.adapter, readActivity: studio.readActivity },
      },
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
    expect(metadata.printerChoices).toEqual([
      { id: info.id, name: info.name, profile: info.profile },
      { id: 'p2s-farm', name: 'Farm P2S', profile: info.profile },
      { id: 'mini', name: 'A1 mini', profile: 'a1-mini-0.4' },
    ]);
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
      'studio.stl',
    );
    expect(studio.upload).not.toHaveBeenCalled();
    expect(studio.startPrint).not.toHaveBeenCalled();
    const spec = await (await app.request('/openapi.json')).json();
    expect(
      Object.keys(
        spec.components.schemas.BrowserPreviewData.properties.printerChoices.items.properties,
      ),
    ).toEqual(['id', 'name', 'profile']);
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
  ['clicked', 'path', undefined],
  ['clicked', 'previous', 'printer_outcome_unknown'],
  ['clicked', 'untagged', 'printer_outcome_unknown'],
  ['prepared', 'changed', 'ams_slot_unavailable'],
  ['failure', 'popup', 'studio_preparation_failed'],
  ['failure', 'raw', 'studio_preparation_failed'],
] as const)(
  'requires exact job telemetry after the guarded Studio click (%s, %s)',
  async (click, ack, errorCode) => {
    const c = await setup();
    try {
      const id = randomUUID();
      const name = '治具 V1.2.stl';
      const expected = studioJobName(name, id);
      let reads = 0;
      const readReport = vi.fn(async (match?: (p: Record<string, unknown>) => boolean) => {
        if (++reads === 2 && ack === 'changed') return { ...report, ams: {} };
        if (!match || match(report)) return report;
        const names: Record<string, string> = {
          exact: expected + '.gcode',
          previous: studioJobName(name, randomUUID()),
          untagged: name,
        };
        const job = {
          gcode_state: 'RUNNING',
          subtask_name: names[ack] ?? 'another-job-' + expected,
          gcode_file: ack === 'path' ? '/cache/' + expected + '.gcode.3mf' : '',
        };
        if (match(job)) return job;
        throw new AppError('printer_status_unavailable', 'No matching report', 502);
      });
      const run = vi.fn(async (_command: string, args: string[]) => {
        if (args[1] === 'prepare' && click === 'failure')
          throw new CommandError(
            'command_failed',
            'failed',
            ack === 'popup' ? 'studio_prepare:popup\n' : 'sensitive data',
          );
        return {
          stdout: args[1] === 'prepare' ? 'prepared' : args[1] === 'submit' ? click : '',
          stderr: '',
        };
      });
      const steps = {
        title: 'Send print job',
        size: [1, 1] as [number, number],
        anchors: [],
        point: [0, 0] as [number, number],
      };
      const adapter = new BambuStudioPrinter(
        { readReport },
        { run },
        {
          '5': { open: [steps, steps], steps: [steps], submit: steps },
          '0': { open: [steps, steps], steps: [steps], submit: steps },
        },
        c.config,
        4,
      );
      const job = adapter.printArtifact(
        join(c.dir, 'artifact.gcode.3mf'),
        PrintOptionsSchema.parse({ printerId: 'p2s', useAms: true, amsMapping: [5], plate: 2 }),
        id,
        name,
      );
      if (errorCode) await expect(job).rejects.toMatchObject({ code: errorCode });
      else await expect(job).resolves.toBeUndefined();
      expect(
        Object.keys(JSON.parse(await readFile(join(c.dir, 'studio-workflow.json'), 'utf8'))),
      ).toEqual(['0', '5']);
      if (click === 'failure') {
        await expect(job).rejects.toMatchObject({
          message:
            ack === 'popup'
              ? 'Studio preparation failed (popup)'
              : 'Could not verify the Studio print dialog',
        });
      }
      expect(run.mock.calls.map(([, args]) => args[1])).toEqual([
        '--studio-plate',
        'prepare',
        ...(['blocked', 'clicked'].includes(click) ? ['submit'] : []),
        ...(['blocked', 'prepared'].includes(click) ? ['cancel'] : []),
      ]);
      expect(run.mock.calls[0]?.[1].slice(3, 5)).toEqual([
        join(c.dir, 'project', expected + '.gcode.3mf'),
        '2',
      ]);
      expect(readReport).toHaveBeenCalledTimes(
        click === 'clicked' ? 3 : click === 'failure' ? 1 : 2,
      );
    } finally {
      await c.close();
    }
  },
);
