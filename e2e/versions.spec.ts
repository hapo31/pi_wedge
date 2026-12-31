import { serve } from '@hono/node-server';
import { test, expect } from '@playwright/test';
import { MODEL, requestJson, setup } from '../tests/helpers.js';

test('resolves stale history, selects branches and pins the print to the displayed plate', async ({
  page,
}) => {
  // Real routes and local storage, isolated from the configured server's data.
  const c = await setup();
  const server = serve({ fetch: c.app.fetch, hostname: '127.0.0.1', port: 0 });
  try {
    const model = await c.files.upload(new File([MODEL], 'case.stl'));
    const slice = async (name: string, fields: Record<string, string> = {}) => {
      const response = await c.app.request(
        '/api/slices',
        requestJson('POST', { fileId: model.id, name, ...fields }),
      );
      expect(response.status).toBe(202);
      const job = await response.json();
      await c.jobs.idle();
      return c.jobs.get(job.id).resultFileId!;
    };
    const a = await slice('ケース');
    const b = await slice('ケース B', { baseId: a, comment: '穴径を変更' });
    const plate = await slice('ふた', { parentId: b });
    const third = await slice('ケース C', { baseId: b, comment: 'リブを追加' });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test server port');
    const origin = `http://127.0.0.1:${address.port}`;
    const prints: string[] = [];
    let trees = 0;
    page.on('request', (r) => {
      if (r.url().endsWith('/versions')) trees++;
    });
    await page.route('**/external-storage', (r) => r.fulfill({ json: { devices: [] } }));
    await page.route('**/preview/*/data?*', async (r) => {
      const response = await r.fetch();
      const data = await response.json();
      return r.fulfill({
        json: {
          ...data,
          printerEnabled: true,
          printTargets: [
            { id: 'test', name: 'Test', profile: 'a1-mini-0.4', amsSlots: [], externalSpool: true },
          ],
        },
      });
    });
    await page.route('**/printer?*', (r) =>
      r.fulfill({ json: { observedAt: new Date().toISOString(), amsConnected: false, slots: [] } }),
    );
    await page.route('**/print?*', (r) => {
      prints.push(r.request().url());
      return r.fulfill({
        json: { id: r.request().headers()['idempotency-key'], state: 'accepted', error: null },
      });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin + '/history');
    const row = page.getByRole('link', { name: /ケース C/ });
    await expect(row).toHaveAttribute('href', `/history/${a}/latest`);
    expect(trees).toBe(0);
    const fourth = await slice('ケース D', { baseId: a, comment: '薄型に変更' });
    await row.click();
    await expect(page.getByRole('heading', { name: 'ケース D' })).toBeVisible();
    const latest = page.url();
    expect(latest.endsWith('/' + fourth)).toBe(true);
    await page.goBack();
    await expect(page).toHaveURL(origin + '/history');
    await page.getByRole('button', { name: 'バージョン' }).click();
    await expect(page.getByRole('link', { name: /v4.*薄型に変更.*v1 から.*最新/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /v3.*リブを追加.*v2 から/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /v1.*初版/ })).toBeVisible();
    expect(c.repository.plateSetForFile(third)).toBeNull();
    expect(trees).toBe(1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await page.getByRole('link', { name: /穴径を変更/ }).click();
    const set = c.repository.plateSetForFile(b)!;
    const canonical = origin + '/preview/' + set.id + '/';
    await expect(page).toHaveURL(canonical + b);
    await page.getByRole('button', { name: 'プレート 2' }).click();
    await expect(page).toHaveURL(canonical + plate);
    const picker = page.getByRole('button', { name: 'バージョン v2' });
    await picker.click();
    await expect(page.locator('.version-tree [aria-current]')).toContainText('穴径を変更');
    await page.getByRole('link', { name: /リブを追加/ }).click();
    await expect(page.getByRole('heading', { name: 'ケース C' })).toBeVisible();
    const old = page.url();
    expect(old.endsWith('/' + third)).toBe(true);
    await page.goBack();
    await expect(page).toHaveURL(canonical + plate);
    await page.goForward();
    await expect(page).toHaveURL(old);
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'ふた' })).toBeVisible();
    await slice('ケース E', { baseId: third, comment: '高さを変更' });
    await picker.click();
    await expect(page.getByRole('link', { name: /高さを変更.*最新/ })).toBeVisible();
    expect(prints).toEqual([]);
    await page.getByLabel('プリンター', { exact: true }).selectOption('test');
    await page.getByRole('button', { name: '印刷開始' }).click();
    await expect(page.getByRole('dialog')).toContainText('ふた · プレート 2');
    await page.getByRole('button', { name: '印刷', exact: true }).click();
    await expect
      .poll(() => prints)
      .toEqual([origin + `/preview/${set.id}/print?previewId=${plate}`]);
  } finally {
    await page.close();
    server.close();
    await c.close();
  }
});
