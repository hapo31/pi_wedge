import { test, expect } from '@playwright/test';

const id = '0198cdf0-b8f1-4de0-8d67-2d9e95ed019c';
const printers = [
  { name: 'A1 mini', state: 'offline' },
  { name: 'P2S 1', state: 'ready' },
  { name: 'P2S 2', state: 'busy' },
];

test('shows activity on the right of both headers and reveals names on a phone', async ({
  page,
}) => {
  await page.route('**/printers/status', (route) => route.fulfill({ json: printers }));
  await page.route('**/history/data', (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } }),
  );
  await page.route('**/preview/*/data*', (route) => route.fulfill({ status: 404 }));
  for (const path of ['/history', `/preview/${id}/${id}`]) {
    await page.goto(path);
    const header = page.getByRole('banner');
    const indicators = header.getByRole('button', {
      name: /A1 mini オフライン、P2S 1 準備OK、P2S 2 ビジー/,
    });
    const dots = indicators.locator('.printer-dot');
    await expect(dots).toHaveCount(3);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(dots.nth(0)).toHaveCSS('background-color', 'rgb(137, 150, 165)');
      await expect(dots.nth(1)).toHaveCSS('background-color', 'rgb(71, 218, 134)');
      await expect(dots.nth(2)).toHaveCSS('background-color', 'rgb(255, 153, 61)');
      const last = (await dots.last().boundingBox())!;
      expect(last.x).toBeGreaterThan(width - 120);
      expect(last.y + last.height).toBeLessThan(76);
      await indicators.click();
      const details = header.getByRole('list', { name: 'プリンターの状態' });
      await expect(details.getByRole('listitem')).toHaveText([
        'A1 miniオフライン',
        'P2S 1準備OK',
        'P2S 2ビジー',
      ]);
      await page.keyboard.press('Escape');
      await expect(details).toBeHidden();
    }
  }
});

test('fits eight printers in a narrow header and refreshes after a failed read', async ({
  page,
}) => {
  await page.clock.install();
  await page.setViewportSize({ width: 320, height: 720 });
  let failed = false;
  await page.route('**/printers/status', (route) =>
    failed
      ? route.fulfill({ status: 503 })
      : route.fulfill({
          json: Array.from({ length: 8 }, (_, i) => ({ name: 'P'.repeat(59) + i, state: 'busy' })),
        }),
  );
  await page.route('**/preview/*/data*', (route) => route.fulfill({ status: 404 }));
  await page.goto(`/preview/${id}/${id}`);
  const header = page.getByRole('banner');
  const dots = header.locator('button .printer-dot');
  await expect(dots).toHaveCount(8);
  expect(await header.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  for (const dot of await dots.all()) {
    const box = (await dot.boundingBox())!;
    expect(box.y).toBeGreaterThan(0);
    expect(box.y + box.height).toBeLessThan(76);
    expect(box.x + box.width).toBeLessThan(320);
  }
  failed = true;
  await page.clock.fastForward(16_000);
  await expect(dots.first()).toHaveAttribute('data-state', 'offline');
  failed = false;
  await page.clock.fastForward(16_000);
  await expect(dots.first()).toHaveAttribute('data-state', 'busy');
});
