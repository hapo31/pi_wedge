import { afterEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setup, MODEL, TOKEN } from './helpers.js';
import { SliceOptionsSchema, PrintOptionsSchema } from '../src/domain/schemas.js';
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
  expect(
    (
      await (
        await c.app.request('/api/profiles', { headers: { Authorization: `Bearer ${TOKEN}` } })
      ).json()
    ).printers,
  ).toContain('p2s-0.4');
});
