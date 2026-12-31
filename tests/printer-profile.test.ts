import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setup, GCODE, MODEL, TOKEN } from './helpers.js';
import { SliceOptionsSchema, PrintOptionsSchema } from '../src/domain/schemas.js';
import { PreviewService } from '../src/services/preview.js';
import { JobService } from '../src/services/jobs.js';
const contexts: Array<Awaited<ReturnType<typeof setup>>> = [];
afterEach(async () => {
  for (const c of contexts.splice(0)) await c.close();
});
async function context() {
  const c = await setup();
  contexts.push(c);
  const model = await c.files.upload(new File([MODEL], 'model.stl'));
  const job = c.jobs.create(
    model.id,
    SliceOptionsSchema.parse({ infillDensity: 25, settings: { brim: false } }),
  );
  await c.jobs.idle();
  return { c, model, id: c.jobs.get(job.id).resultFileId! };
}
async function fourPlates() {
  const { c, id } = await context();
  const preview = new PreviewService(c.files, c.dir, 1048576);
  for (const plate of [2, 3, 4]) {
    const model = await c.files.upload(new File([MODEL], `plate-${plate}.stl`));
    await c.jobs.createWithParent(
      model.id,
      SliceOptionsSchema.parse({ settings: { wallLoops: plate } }),
      `Plate ${plate}`,
      id,
    );
    await c.jobs.idle();
  }
  const original = await preview.details(id);
  const path = `/preview/${original.plateId}/slices`;
  const query = `?previewId=${original.plates[1]!.id}`;
  const start = () =>
    c.app.request(path + query, {
      method: 'POST',
      headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
      body: JSON.stringify({ printerProfile: 'p2s-0.4' }),
    });
  return { c, preview, original, path, query, start };
}
it('rebuilds the entire set in order and redirects to the same selected plate', async () => {
  const { c, preview, original, path, query, start } = await fourPlates();
  const response = await start();
  expect(response.status).toBe(202);
  const { id } = await response.json();
  await c.jobs.idle();
  expect(c.jobs.get(id)).not.toHaveProperty('reslice');
  const job = await (await c.app.request(`${path}/${id}${query}`)).json();
  expect(job.state).toBe('succeeded');
  const next = await preview.details(job.resultFileId);
  expect(next.plates).toHaveLength(4);
  expect(next.plateId).not.toBe(original.plateId);
  expect(next.plate).toBe(2);
  expect(next.previewId).toBe(job.resultFileId);
  const redirect = await c.app.request(`/preview/${job.resultFileId}`);
  expect(redirect.headers.get('Location')).toBe(`/preview/${next.plateId}/${next.previewId}`);
  const latest = c.repository.get('plateSet', next.plateId)!;
  expect(latest.rootFileId).toBe(next.plates[0]!.id);
  expect(latest.fileId).toBe(next.plates[3]!.id);
  for (const [index, plate] of next.plates.entries()) {
    const before = c.files.ready(original.plates[index]!.id);
    const after = c.files.ready(plate.id);
    expect(plate.plate).toBe(index + 1);
    expect(after.parentId).toBe(index ? latest.rootFileId : undefined);
    expect(after.displayName).toBe(before.displayName);
    expect(after.sourceModelId).toBe(before.sourceModelId);
    expect(after.sliceOptions).toEqual({ ...before.sliceOptions, printerProfile: 'p2s-0.4' });
    expect(await preview.text(latest.fileId, plate.plate)).toEqual(GCODE);
  }
  expect(await preview.details(original.plateId)).toEqual(original);
  expect(preview.history().items.map((item) => item.plateCount)).toEqual([4, 4]);
  expect(c.adapter.upload).not.toHaveBeenCalled();
  expect(c.adapter.startPrint).not.toHaveBeenCalled();
});
it('does not expose a partial set when a later plate fails', async () => {
  const { c, preview, original, start } = await fourPlates();
  const slicer = vi.mocked(c.slicer.slice);
  const slice = slicer.getMockImplementation()!;
  const counts: number[] = [];
  slicer.mockImplementation(async (...args) => {
    counts.push(preview.history().items.length);
    if (args[2]?.plate === 3) throw new Error('plate does not fit');
    return slice(...args);
  });
  const { id } = await (await start()).json();
  await c.jobs.idle();
  expect(counts).toEqual([1, 1, 1]);
  expect(c.jobs.get(id)).toMatchObject({ state: 'failed', resultFileId: null });
  expect(c.repository.all('plateSet')).toHaveLength(1);
  expect(await preview.details(original.plateId)).toEqual(original);
  const staged = c.repository
    .all('file')
    .filter((f) => f.sliceOptions?.printerProfile === 'p2s-0.4');
  expect(staged).toHaveLength(2);
  for (const file of staged) {
    expect(file.state).toBe('failed');
    expect(await c.storage.head(file.id)).toBeNull();
  }
});
it('refuses to silently drop plates without reusable source settings', async () => {
  const { c, original, start } = await fourPlates();
  const last = c.files.ready(original.plates[3]!.id);
  c.repository.save('file', { ...last, sliceOptions: null });
  const response = await start();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: 'plate_source_missing' } });
  expect(c.repository.all('job')).toHaveLength(4);
});
it('recovers queued sets and discards every staged plate of an interrupted rebuild', async () => {
  const { c, preview, original } = await fourPlates();
  const { previews, selected } = await preview.selection(original.plateId, original.plates[1]!.id);
  const interrupted = c.jobs.reslice(previews, selected, 'p2s-0.4');
  const queued = c.jobs.reslice(previews, selected, 'p2s-0.4');
  await c.jobs.stop();
  const running = c.repository.get('job', interrupted.id)!;
  c.repository.save('job', { ...running, state: 'running' });
  const partial = running.reslice!.slice(0, 2);
  for (const { sourceFileId, resultId } of partial) {
    const { file, stream } = await c.files.download(sourceFileId);
    c.repository.insert('file', { ...file, id: resultId, state: 'staging' });
    await c.storage.put(resultId, stream, file.size);
  }
  const restarted = new JobService(c.files, c.slicer, c.converter, c.dir, 1, 20);
  try {
    await c.files.recover();
    await restarted.recover();
    await restarted.idle();
    expect(restarted.get(interrupted.id).error?.code).toBe('interrupted_job');
    for (const { resultId } of partial) {
      expect(c.files.metadata(resultId).state).toBe('failed');
      expect(await c.storage.head(resultId)).toBeNull();
    }
    const rebuilt = await preview.details(restarted.get(queued.id).resultFileId!);
    expect(rebuilt.plates).toHaveLength(4);
    expect(rebuilt.plate).toBe(2);
    expect(preview.history().items).toHaveLength(2);
  } finally {
    await restarted.stop();
  }
});
it('reslices the stored model with P2S settings, retains options and prevents A1 mini dispatch', async () => {
  const { c, id } = await context();
  c.config.PRINTER_ENABLED = true;
  const response = await c.app.request(`/preview/${id}/slices`, {
    method: 'POST',
    headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
    body: JSON.stringify({ printerProfile: 'p2s-0.4' }),
  });
  expect(response.status).toBe(202);
  const queued = await response.json();
  await c.jobs.idle();
  const status = await c.app.request(`/preview/${id}/slices/${queued.id}`);
  expect(status.status).toBe(200);
  const done = await status.json();
  expect(done.state).toBe('succeeded');
  expect(done).not.toHaveProperty('options');
  expect(done).not.toHaveProperty('modelId');
  const result = c.files.ready(done.resultFileId);
  expect(result.sliceOptions).toMatchObject({
    printerProfile: 'p2s-0.4',
    infillDensity: 25,
    settings: { brim: false },
  });
  expect(await (await c.app.request(`/preview/${result.id}/data`)).json()).toMatchObject({
    printerProfile: 'p2s-0.4',
    printerEnabled: false,
  });
  await expect(c.printer.upload(result.id)).rejects.toMatchObject({
    code: 'printer_profile_mismatch',
  });
  await expect(
    c.printer.print(result.id, PrintOptionsSchema.parse({}), randomUUID()),
  ).rejects.toMatchObject({ code: 'printer_profile_mismatch' });
  await expect(
    c.jobs.createWithParent(
      result.sourceModelId!,
      SliceOptionsSchema.parse({}),
      undefined,
      result.id,
    ),
  ).rejects.toMatchObject({ code: 'printer_profile_mismatch' });
  expect(c.files.ready(id).sliceOptions?.printerProfile).toBe('a1-mini-0.4');
  expect(c.adapter.upload).not.toHaveBeenCalled();
  expect(c.adapter.startPrint).not.toHaveBeenCalled();
});
it('bounds browser reslicing and requires same origin and an explicit allowlisted printer', async () => {
  const { c, id } = await context();
  const path = `/preview/${id}/slices`;
  for (const origin of [undefined, 'http://elsewhere']) {
    expect(
      (
        await c.app.request(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
          body: '{"printerProfile":"p2s-0.4"}',
        })
      ).status,
    ).toBe(403);
  }
  for (const body of [
    {},
    { printerProfile: 'arbitrary' },
    { printerProfile: 'p2s-0.4', layerHeight: 0.1 },
  ]) {
    expect(
      (
        await c.app.request(path, {
          method: 'POST',
          headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(400);
  }
  expect(
    (
      await c.app.request(path, {
        method: 'POST',
        headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
        body: JSON.stringify({ printerProfile: 'p2s-0.4', extra: 'x'.repeat(2048) }),
      })
    ).status,
  ).toBe(413);
  const other = await c.files.upload(new File([MODEL], 'other.stl'));
  const job = c.jobs.create(other.id, SliceOptionsSchema.parse({}));
  expect((await c.app.request(`${path}/${job.id}`)).status).toBe(404);
  const spec = await (await c.app.request('/openapi.json')).json();
  expect(spec.components.schemas.SliceOptions.properties.printerProfile.enum).toEqual([
    'a1-mini-0.4',
    'p2s-0.4',
  ]);
  expect(spec.components.schemas.SliceOptions.properties.settings.properties.brim.type).toBe(
    'boolean',
  );
  expect(spec.paths['/preview/{uuid}/slices'].post.security).toEqual([]);
  expect(spec.paths['/preview/{uuid}/slices'].post.responses['403']).toBeDefined();
  expect(spec.paths['/preview/{uuid}/slices'].post.responses['409'].description).toContain(
    'plate_source_missing',
  );
  expect(spec.paths['/preview/{uuid}/slices/{jobId}'].get.description).toContain('selected plate');
  expect(
    (
      await (
        await c.app.request('/api/profiles', { headers: { Authorization: `Bearer ${TOKEN}` } })
      ).json()
    ).printers,
  ).toContain('p2s-0.4');
});
