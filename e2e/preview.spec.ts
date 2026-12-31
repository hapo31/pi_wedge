import { test, expect } from '@playwright/test';
import { serve } from '@hono/node-server';
import { once } from 'node:events';
import { SliceOptionsSchema } from '../src/domain/schemas.js';
import { GCODE, MODEL, setup } from '../tests/helpers.js';
const id = '0198cdf0-b8f1-4de0-8d67-2d9e95ed019c';
test('renders all layers above 250,000 lines, including a layer above 20,000 commands', async ({
  page,
}, testInfo) => {
  test.setTimeout(120000);
  await page.addInitScript(() => {
    const counters = { parsing: 0, total: 0 };
    Object.assign(window, { previewDraws: counters });
    const record = (gl: WebGL2RenderingContext) => {
      if (!(gl.canvas instanceof HTMLCanvasElement)) return;
      if (gl.canvas.getAttribute('aria-label') !== 'G-codeプレビュー') return;
      counters.total++;
      const message = document.querySelector('.viewport-message[role="status"]')?.textContent;
      const progress = Number(message?.match(/(\d+)%/)?.[1]);
      if (progress > 0 && progress < 70) counters.parsing++;
    };
    const drawArrays = WebGL2RenderingContext.prototype.drawArrays;
    WebGL2RenderingContext.prototype.drawArrays = function (...args) {
      record(this);
      return drawArrays.apply(this, args);
    };
    const drawElements = WebGL2RenderingContext.prototype.drawElements;
    WebGL2RenderingContext.prototype.drawElements = function (...args) {
      record(this);
      return drawElements.apply(this, args);
    };
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const parts = ['G21\nG90\nM83\n'];
  for (let layer = 1; layer <= 12; layer++) {
    parts.push(`; CHANGE_LAYER\nG1 Z${(layer * 0.2).toFixed(1)}\n`);
    for (let command = 0; command < 24000; command++) {
      const x = 15 + (command % 150);
      const y = 15 + Math.floor(command / 160);
      parts.push(`G1 X${x} Y${y} E0.01\n`);
    }
  }
  let prints = 0;
  await page.route(
    /\/preview\/[^/]+\/(?:data|gcode|printer|print|external-storage|download|thumbnail)(?:\?.*)?$/,
    (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/gcode'))
        return route.fulfill({ contentType: 'text/plain', body: parts.join('') });
      if (path.endsWith('/external-storage')) return route.fulfill({ json: { devices: [] } });
      if (path.endsWith('/print')) {
        prints++;
        return route.abort();
      }
      return route.fulfill({
        json: {
          displayName: 'large.stl',
          printerEnabled: false,
          file: { id, format: 'gcode.3mf', state: 'ready' },
        },
      });
    },
  );
  await page.goto(`/preview/${id}/${id}`);
  const slider = page.getByRole('slider', { name: 'レイヤー', exact: true });
  await expect(slider).toBeEnabled({ timeout: 90000 });
  await expect(slider).toHaveAttribute('max', '12');
  await expect(slider).toHaveValue('12');
  await expect(page.locator('.layer-heading')).toContainText('2.40 mm');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as Window & { previewDraws?: { total: number } }).previewDraws?.total ?? 0,
      ),
    )
    .toBeGreaterThan(0);
  expect(
    await page.evaluate(
      () => (window as Window & { previewDraws?: { parsing: number } }).previewDraws?.parsing ?? 0,
    ),
  ).toBe(0);
  await page.getByLabel('このレイヤーのみ').check();
  await slider.fill('1');
  await expect(page.locator('.layer-heading')).toContainText('0.20 mm');
  await page.getByLabel('移動経路').check();
  await slider.fill('12');
  await page.screenshot({ path: testInfo.outputPath('preview-large.png') });
  expect(errors).toEqual([]);
  expect(prints).toBe(0);
});
test('switches from A1 mini to a P2S reslice and shows the larger build volume', async ({
  page,
}) => {
  const resultId = 'a8979c43-b9a6-4d6d-a733-7347800130af';
  const jobId = 'b8979c43-b9a6-4d6d-a733-7347800130af';
  let slices = 0,
    prints = 0;
  await page.route(
    /\/preview\/[^/]+\/(?:data|gcode|printer|print|external-storage|slices)(?:\/[^?]+)?(?:\?.*)?$/,
    async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/gcode'))
        return route.fulfill({ contentType: 'text/plain', body: GCODE });
      if (url.pathname.endsWith('/external-storage'))
        return route.fulfill({ json: { devices: [] } });
      if (url.pathname.endsWith('/print')) {
        prints++;
        return route.abort();
      }
      if (url.pathname.endsWith('/slices')) {
        slices++;
        expect(route.request().method()).toBe('POST');
        expect(route.request().postDataJSON()).toEqual({ printerProfile: 'p2s-0.4' });
        expect(route.request().headers().origin).toBe(new URL(page.url()).origin);
        return route.fulfill({
          status: 202,
          json: { id: jobId, state: 'queued', resultFileId: null, error: null },
        });
      }
      if (url.pathname.endsWith(`/slices/${jobId}`))
        return route.fulfill({
          json: { id: jobId, state: 'succeeded', resultFileId: resultId, error: null },
        });
      const p2s = url.pathname.includes(resultId);
      return route.fulfill({
        json: {
          displayName: 'wide.stl',
          printerProfile: p2s ? 'p2s-0.4' : 'a1-mini-0.4',
          printerEnabled: !p2s,
          file: {
            id: p2s ? resultId : id,
            name: 'wide.gcode.3mf',
            format: 'gcode.3mf',
            state: 'ready',
          },
        },
      });
    },
  );
  await page.route(`**/preview/${resultId}`, (route) =>
    route.fulfill({ status: 302, headers: { Location: `/preview/${resultId}/${resultId}` } }),
  );
  await page.goto(`/preview/${id}/${id}`);
  await expect(page.getByRole('slider', { name: 'レイヤー', exact: true })).toBeEnabled();
  await expect(page.locator('.plate-label')).toContainText('180 × 180 × 180 mm');
  await page.getByLabel('プリンター', { exact: true }).selectOption('p2s-0.4');
  await expect(page.getByText('スライス中…', { exact: true })).toBeVisible();
  await expect(page.getByLabel('プリンター', { exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '書き込む', exact: true })).toBeDisabled();
  await expect(page).toHaveURL(`/preview/${resultId}/${resultId}`);
  await expect(page.getByRole('slider', { name: 'レイヤー', exact: true })).toBeEnabled();
  await expect(page.locator('.plate-label')).toContainText('P2S');
  await expect(page.locator('.plate-label')).toContainText('256 × 256 × 256 mm');
  await expect(page.getByLabel('プリンター', { exact: true })).toHaveValue('p2s-0.4');
  await expect(page.getByRole('button', { name: '書き込む', exact: true })).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(slices).toBe(1);
  expect(prints).toBe(0);
});

test('keeps all plates and the selected position after switching printer models', async ({
  page,
}) => {
  // Exercise the real preview routes and redirect with an isolated queue and fake slicer.
  const c = await setup();
  const server = serve({ fetch: c.app.fetch, hostname: '127.0.0.1', port: 0 });
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    const model = await c.files.upload(new File([MODEL], 'model.stl'));
    const options = SliceOptionsSchema.parse({});
    const first = c.jobs.create(model.id, options, 'Part 1');
    await c.jobs.idle();
    const root = c.jobs.get(first.id).resultFileId!;
    for (const plate of [2, 3, 4])
      await c.jobs.createWithParent(model.id, options, `Part ${plate}`, root);
    await c.jobs.idle();
    await page.route('**/external-storage', (route) => route.fulfill({ json: { devices: [] } }));
    await page.goto(`http://127.0.0.1:${address.port}/preview/${root}`);
    const plates = page.getByRole('navigation', { name: 'プレート' }).getByRole('button');
    const picker = page.getByLabel('プリンター', { exact: true });
    await plates.nth(1).click();
    await expect(page.getByRole('heading', { name: 'Part 2' })).toBeVisible();
    await picker.selectOption('p2s-0.4');
    await expect(picker).toHaveValue('p2s-0.4');
    await expect(plates).toHaveCount(4);
    await expect(plates.nth(1)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('heading', { name: 'Part 2' })).toBeVisible();
    await plates.nth(3).click();
    await expect(page.getByRole('heading', { name: 'Part 4' })).toBeVisible();
    await expect(picker).toHaveValue('p2s-0.4');
  } finally {
    server.close();
    await c.close();
  }
});
