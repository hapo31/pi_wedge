import { expect, test } from '@playwright/test';
import { GCODE } from '../tests/helpers.js';

const plateId = 'b8979c43-b9a6-4d6d-a733-7347800130af';
const first = '0198cdf0-b8f1-4de0-8d67-2d9e95ed019c';
const second = '0198cdf0-b8f1-4de0-8d67-2d9e95ed019d';
const usb = {
  id: 'a'.repeat(64),
  name: 'USB memory',
  size: 32_000_000_000,
  mounted: false,
  writable: true,
};
const readonly = { ...usb, id: 'b'.repeat(64), name: 'Readonly', writable: false };
const endpoints =
  /\/preview\/[^/]+\/(?:data|gcode|external-storage|thumbnail|print|printer)(?:\?.*)?$/;
function metadata(previewId: string, printerProfile = 'p2s-0.4') {
  return {
    plateId,
    previewId,
    plates: [
      { id: first, plate: 1 },
      { id: second, plate: 2 },
    ],
    plate: previewId === first ? 1 : 2,
    displayName: 'cube.stl',
    printerEnabled: false,
    printerProfile,
    file: {
      id: first,
      format: 'gcode.3mf',
      state: 'ready',
      estimatedSeconds: 62,
      filamentGrams: 1.2,
    },
  };
}

test('selects USB, writes once while locking navigation, and exports P2S without printer setup', async ({
  page,
}, testInfo) => {
  let writes = 0,
    metadataReads = 0,
    textReads = 0;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route(endpoints, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith('/data')) {
      metadataReads++;
      return route.fulfill({ json: metadata(first) });
    }
    if (url.pathname.endsWith('/gcode')) {
      textReads++;
      return route.fulfill({ contentType: 'text/plain', body: GCODE });
    }
    if (url.pathname.endsWith('/thumbnail'))
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      });
    expect(url.pathname.endsWith('/external-storage')).toBe(true);
    if (request.method() === 'GET') return route.fulfill({ json: { devices: [usb, readonly] } });
    writes++;
    expect(request.postDataJSON()).toEqual({ storageId: usb.id });
    expect(request.headers().origin).toBe(new URL(page.url()).origin);
    expect(request.headers().authorization).toBeUndefined();
    await pending;
    return route.fulfill({ json: { filename: 'cube.gcode.3mf', bytes: 123 } });
  });
  try {
    await page.goto(`/preview/${plateId}/${first}`);
    await expect(page.getByRole('slider', { name: 'レイヤー', exact: true })).toBeEnabled();
    await expect(page.getByText('1.2 g', { exact: true })).toBeVisible();
    await expect(page.getByText('2分', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '印刷', exact: true })).toHaveCount(0);
    await expect(page.getByText('プリンター未設定', { exact: true })).toHaveCount(0);
    const write = page.getByRole('button', { name: '書き込む', exact: true });
    await expect(write).toBeDisabled();
    await expect(page.locator('option', { hasText: 'Readonly' })).toBeDisabled();
    const select = page.getByLabel('外部ストレージ', { exact: true });
    await select.selectOption(usb.id);
    await expect(write).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath('usb-desktop.png'), fullPage: true });
    await write.click();
    await expect(page.getByRole('button', { name: '書き込み中…', exact: true })).toBeDisabled();
    await expect(select).toBeDisabled();
    await expect(page.getByLabel('プリンター', { exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'プレート 2', exact: true })).toBeDisabled();
    expect(writes).toBe(1);
    finish();
    await expect(page.getByRole('status')).toHaveText('cube.gcode.3mf を書き込みました。');
    await expect(write).toBeEnabled();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: testInfo.outputPath('usb-mobile.png'), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.reload();
    await expect(write).toBeDisabled();
    expect(writes).toBe(1);
    expect(metadataReads).toBe(2);
    expect(textReads).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    finish();
  }
});

test('refreshes USB devices, discards stale selection on failure, and never retries a failed write', async ({
  page,
}) => {
  let lists = 0,
    writes = 0,
    metadataReads = 0,
    textReads = 0;
  await page.route(endpoints, (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith('/data')) {
      metadataReads++;
      return route.fulfill({ json: metadata(first) });
    }
    if (url.pathname.endsWith('/gcode')) {
      textReads++;
      return route.fulfill({ contentType: 'text/plain', body: GCODE });
    }
    if (url.pathname.endsWith('/thumbnail'))
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      });
    expect(url.pathname.endsWith('/external-storage')).toBe(true);
    if (request.method() === 'POST') {
      writes++;
      return route.fulfill({ status: 409, json: { error: { code: 'external_storage_missing' } } });
    }
    lists++;
    if (lists === 2)
      return route.fulfill({
        status: 503,
        json: { error: { code: 'external_storage_unavailable' } },
      });
    return route.fulfill({ json: { devices: lists === 4 ? [] : [usb] } });
  });
  await page.goto(`/preview/${plateId}/${first}`);
  const select = page.getByLabel('外部ストレージ', { exact: true });
  const write = page.getByRole('button', { name: '書き込む', exact: true });
  await select.selectOption(usb.id);
  await write.click();
  await expect(page.getByRole('alert')).toContainText('取り外されました');
  expect(writes).toBe(1);
  await page.getByRole('button', { name: '更新', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('取得できません');
  await expect(write).toBeDisabled();
  await page.getByRole('button', { name: '更新', exact: true }).click();
  await select.selectOption(usb.id);
  await expect(write).toBeEnabled();
  await page.getByRole('button', { name: '更新', exact: true }).click();
  await expect(select).toHaveValue('');
  await expect(write).toBeDisabled();
  expect(metadataReads).toBe(1);
  expect(textReads).toBe(1);
  expect(writes).toBe(1);
});

test('does not export an invalid or unsupported slice', async ({ page }) => {
  let exports = 0;
  await page.route(endpoints, (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/external-storage')) exports++;
    if (url.pathname.endsWith('/data'))
      return route.fulfill({ status: 404, json: { error: { code: 'file_not_found' } } });
    return route.abort();
  });
  await page.goto(`/preview/${plateId}/${first}`);
  await expect(page.getByRole('alert')).toHaveText('ファイルが見つかりません。');
  await expect(page.getByRole('button', { name: '書き込む', exact: true })).toBeDisabled();
  expect(exports).toBe(0);
});
