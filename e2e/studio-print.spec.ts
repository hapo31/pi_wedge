import { expect, test } from '@playwright/test';
import { GCODE } from '../tests/helpers.js';

test('confirms the Studio destination and AMS tray, then looks up an uncertain operation without dispatching again', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const plateId = '0198cdf0-b8f1-4de0-8d67-2d9e95ed019c';
  const previewId = '0198cdf0-b8f1-4de0-8d67-2d9e95ed019d';
  const other = '0198cdf0-b8f1-4de0-8d67-2d9e95ed019e';
  const printers: string[] = [];
  let operationId: string | undefined;
  let requests = 0;
  let lookups = 0;
  await page.route(
    /\/preview\/[^/]+\/(?:data|gcode|printer|print(?:\/[^/]+)?|external-storage|thumbnail)(?:\?.*)?$/,
    (route) => {
      const url = new URL(route.request().url());
      const action = url.pathname.split('/')[3];
      if (action === 'data')
        return route.fulfill({
          json: {
            file: { id: previewId, state: 'ready', format: 'gcode.3mf' },
            displayName: 'holder',
            printerEnabled: true,
            printerProfile: 'p2s-0.4',
            plate: 2,
            plateId,
            previewId,
            plates: [
              { id: other, plate: 1 },
              { id: previewId, plate: 2 },
            ],
            printTargets: [
              {
                id: 'p2s-one',
                name: 'P2S 1',
                profile: 'p2s-0.4',
                amsSlots: [0],
                externalSpool: true,
              },
              {
                id: 'p2s-two',
                name: 'P2S 2',
                profile: 'p2s-0.4',
                amsSlots: [5, 6],
                externalSpool: true,
              },
            ],
          },
        });
      if (action === 'gcode') return route.fulfill({ contentType: 'text/plain', body: GCODE });
      if (action === 'external-storage') return route.fulfill({ json: { devices: [] } });
      if (action === 'thumbnail') return route.fulfill({ status: 404 });
      if (action === 'printer') {
        expect(url.searchParams.get('previewId')).toBe(previewId);
        const printerId = url.searchParams.get('printerId')!;
        printers.push(printerId);
        return route.fulfill({
          json: {
            observedAt: new Date().toISOString(),
            gcodeState: 'IDLE',
            amsConnected: true,
            currentSlot: null,
            externalSpoolActive: false,
            slots:
              printerId === 'p2s-one'
                ? [{ slot: 0, present: true, material: 'PLA', color: '#111111' }]
                : [
                    { slot: 5, present: true, material: 'PLA', color: '#224466' },
                    { slot: 6, present: true, material: 'PETG', color: '#990000' },
                  ],
          },
        });
      }
      if (route.request().method() === 'GET') {
        expect(url.pathname.endsWith('/print/' + operationId)).toBe(true);
        lookups++;
        return route.fulfill({ json: { id: operationId, state: 'accepted', error: null } });
      }
      requests++;
      operationId = route.request().headers()['idempotency-key'];
      expect(route.request().postDataJSON()).toEqual({
        printerId: 'p2s-two',
        useAms: true,
        amsMapping: [5],
      });
      expect(url.searchParams.get('previewId')).toBe(previewId);
      return route.fulfill({
        status: 504,
        json: { id: operationId, state: 'unknown', error: null },
      });
    },
  );

  await page.goto('/preview/' + plateId + '/' + previewId);
  const destination = page.getByLabel('印刷先', { exact: true });
  await destination.selectOption('p2s-one');
  await expect(page.getByRole('button', { name: 'AMS A1' })).toBeEnabled();
  await destination.selectOption('p2s-two');
  await expect(page.getByRole('button', { name: 'AMS B3' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'AMS A1' })).toHaveCount(0);
  await page.getByRole('button', { name: 'AMS B2' }).click();
  const outputActions = page.getByRole('group', { name: '出力操作' });
  const write = outputActions.getByRole('button', { name: '書き込む', exact: true });
  const print = outputActions.getByRole('button', { name: '印刷開始', exact: true });
  await expect(write).toBeVisible();
  await expect(print).toBeEnabled();
  const [writePosition, printPosition] = await Promise.all([
    write.boundingBox(),
    print.boundingBox(),
  ]);
  expect(writePosition?.y).toBe(printPosition?.y);
  page.once('dialog', async (dialog) => {
    expect(dialog.message()).toContain('P2S 2 · AMS B2 · PLA · #224466');
    expect(dialog.message()).toContain('プレート 2');
    await dialog.dismiss();
  });
  await print.click();
  expect(requests).toBe(0);
  page.once('dialog', (dialog) => dialog.accept());
  await print.click();
  await expect(page.getByText('結果が不明です。')).toBeVisible();
  await page.reload();
  await expect(destination).toHaveValue('p2s-two');
  await page.getByRole('button', { name: '結果を確認' }).click();
  await expect(page.getByText('プリンターが印刷要求を受け付けました。')).toBeVisible();
  expect(printers.slice(0, 2)).toEqual(['p2s-one', 'p2s-two']);
  expect(requests).toBe(1);
  expect(lookups).toBe(1);
});
