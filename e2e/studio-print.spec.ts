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
                externalSpool: false,
              },
              {
                id: 'p2s-two',
                name: 'P2S 2',
                profile: 'p2s-0.4',
                amsSlots: [5, 6],
                externalSpool: false,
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
  const outputActions = page.getByRole('group', { name: '出力操作' });
  const write = outputActions.getByRole('button', { name: '書き込む', exact: true });
  const print = outputActions.getByRole('button', { name: '印刷開始', exact: true });
  const dialog = page.getByRole('dialog', { name: '印刷の確認' });
  const destination = dialog.getByLabel('印刷先', { exact: true });
  const submit = dialog.getByRole('button', { name: '印刷', exact: true });
  await expect(write).toBeVisible();
  await expect(print).toBeEnabled();
  await expect(dialog).toBeHidden();
  expect(printers).toEqual([]);
  const [writePosition, printPosition] = await Promise.all([
    write.boundingBox(),
    print.boundingBox(),
  ]);
  expect(writePosition?.y).toBe(printPosition?.y);
  await print.click();
  await expect(dialog.getByText('holder · プレート 2')).toBeVisible();
  await expect(submit).toBeDisabled();
  expect(printers).toEqual([]);
  await destination.selectOption('p2s-one');
  await expect(dialog.getByRole('button', { name: 'AMS A1' })).toBeEnabled();
  await destination.selectOption('p2s-two');
  await expect(dialog.getByRole('button', { name: 'AMS B3' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'AMS A1' })).toHaveCount(0);
  await expect(dialog.getByText('#224466')).toBeVisible();
  await dialog.getByRole('button', { name: 'AMS B2' }).click();
  await expect(submit).toBeEnabled();
  await dialog.getByRole('button', { name: 'キャンセル' }).click();
  await expect(dialog).toBeHidden();
  expect(requests).toBe(0);

  await print.click();
  await expect(destination).toHaveValue('p2s-two');
  await expect(submit).toBeDisabled();
  await dialog.getByRole('button', { name: 'AMS B2' }).click();
  await submit.click();
  await expect(page.getByText('結果が不明です。')).toBeVisible();
  await page.reload();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: '結果を確認' }).click();
  await expect(page.getByText('プリンターが印刷要求を受け付けました。')).toBeVisible();
  expect(printers).toEqual(['p2s-one', 'p2s-two', 'p2s-two']);
  expect(requests).toBe(1);
  expect(lookups).toBe(1);
});

test('A1 mini uses only its registered AMS Lite slots and submits the selected tray', async ({
  page,
}) => {
  const id = '0198cdf0-b8f1-4de0-8d67-2d9e95ed01aa';
  const requests: unknown[] = [];
  await page.route('**/preview/' + id + '/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const action = url.pathname.split('/').at(-1);
    if (action === id) return route.continue();
    if (action === 'data')
      return route.fulfill({
        json: {
          file: { id, state: 'ready', format: 'gcode.3mf' },
          plate: 1,
          plateId: id,
          previewId: id,
          plates: [{ id, plate: 1 }],
          displayName: 'mini',
          printerEnabled: true,
          printerProfile: 'a1-mini-0.4',
          printTargets: [
            {
              id: 'mini',
              name: 'A1 mini',
              profile: 'a1-mini-0.4',
              amsSlots: [0, 1],
              externalSpool: false,
            },
          ],
        },
      });
    if (action === 'gcode') return route.fulfill({ body: GCODE });
    if (action === 'external-storage') return route.fulfill({ json: { devices: [] } });
    if (action === 'printer') {
      expect(url.searchParams.get('printerId')).toBe('mini');
      return route.fulfill({
        json: {
          observedAt: new Date().toISOString(),
          gcodeState: 'IDLE',
          amsConnected: true,
          currentSlot: null,
          externalSpoolActive: false,
          slots: [0, 1, 2, 3].map((slot) => ({
            slot,
            present: slot !== 3,
            material: 'PLA',
            color: '#000000',
          })),
        },
      });
    }
    if (action === 'print') {
      requests.push(request.postDataJSON());
      return route.fulfill({
        json: { id: request.headers()['idempotency-key'], state: 'accepted', error: null },
      });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('/preview/' + id + '/' + id);
  await page.getByRole('button', { name: '印刷開始' }).click();
  const dialog = page.getByRole('dialog', { name: '印刷の確認' });
  await expect(dialog.getByLabel('印刷先')).toHaveValue('mini');
  await expect(dialog.getByText(/AMS Lite 接続済み/)).toBeVisible();
  const confirm = dialog.getByRole('button', { name: '印刷', exact: true });
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'AMS スロット 3' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'AMS スロット 2' }).click();
  expect(requests).toEqual([]);
  await confirm.click();
  await expect(page.getByText('プリンターが印刷要求を受け付けました。')).toBeVisible();
  expect(requests).toEqual([{ printerId: 'mini', useAms: true, amsMapping: [1] }]);
});
