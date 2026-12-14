import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { PRINTER_PROFILES } from '../../src/domain/printers.js';
import { useQuery } from '@tanstack/react-query';
import { ApiError, errorMessage, fetchPreview } from './api.js';
import type { BrowserPrintSettings, Operation, PreviewData } from './api.js';
import { AmsSettings, slotLabel } from './AmsSettings.js';
import { PrintController } from './print-controller.js';
import type { PrintState } from './print-controller.js';
import { printerStatusOptions } from './query-options.js';

const initial: PrintState = { busy: false, key: null, message: '', operation: null };

async function sendPrint(path: string, key: string, settings: BrowserPrintSettings) {
  // The operation itself is also returned on transfer failure or uncertain dispatch.
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(settings),
  });
  const result = (await response.json()) as Operation;
  if (result.id === key && ['accepted', 'failed', 'pending', 'unknown'].includes(result.state))
    return result;
  throw new ApiError(
    response.status,
    result.error?.code ?? 'request_failed',
    'Print request failed',
  );
}

export function StudioPrintPanel({
  data,
  disabled,
  onBusy,
  renderStorage,
}: {
  data: PreviewData;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  renderStorage: (printActions: ReactNode, printStatus: string) => ReactNode;
}) {
  const { plateId, previewId, plate, displayName } = data;
  const targets = data.printTargets ?? [];
  const [destination, setDestination] = useState(targets.length === 1 ? targets[0]!.id : '');
  const [slot, setSlot] = useState<number | null>(null);
  const [state, setState] = useState<PrintState>(initial);
  const [dialogOpen, setDialogOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const target = targets.find((printer) => printer.id === destination);
  const lite = target ? PRINTER_PROFILES[target.profile].amsLite : false;
  const search = '?previewId=' + encodeURIComponent(previewId);
  const printPath = '/preview/' + plateId + '/print';
  const controller = useMemo(
    () =>
      new PrintController(
        (_id, key, options) => sendPrint(printPath + search, key, options),
        setState,
        () => dialog.current?.open === true,
      ),
    [printPath, search],
  );
  useEffect(() => {
    const saved = controller.restore(previewId);
    if (saved.printerId) setDestination(saved.printerId);
    setSlot(saved.useAms ? (saved.amsMapping?.[0] ?? null) : null);
  }, [controller, previewId]);
  useEffect(() => {
    onBusy(state.busy);
    return () => onBusy(false);
  }, [state.busy, onBusy]);
  const unresolved =
    !!state.key && (!state.operation || ['pending', 'unknown'].includes(state.operation.state));
  const retry = unresolved && state.missing === true;
  const printer = useQuery({
    ...printerStatusOptions(plateId, previewId, destination),
    enabled: dialogOpen && !!target && !unresolved,
  });
  const status = printer.isError || printer.isFetching ? null : (printer.data ?? null);
  const tray = status?.slots.find((entry) => entry.slot === slot);
  const supplyReady =
    slot === null
      ? target?.externalSpool
      : status?.amsConnected === true &&
        target?.amsSlots.includes(slot) &&
        tray?.present === true &&
        tray.material?.toUpperCase() === 'PLA';
  const canSubmit = !disabled && !state.busy && !!target && (retry || (!!status && supplyReady));

  function openDialog() {
    if (!retry) setSlot(null);
    dialog.current?.showModal();
    setDialogOpen(true);
  }

  function confirmPrint() {
    if (!target || !canSubmit || !dialog.current?.open) return;
    void controller.start(previewId, {
      printerId: target.id,
      useAms: slot !== null,
      ...(slot !== null ? { amsMapping: [slot] } : {}),
    });
    dialog.current.close();
  }

  const printActions = (
    <>
      {unresolved && (
        <button
          type="button"
          className="secondary"
          disabled={state.busy}
          onClick={() =>
            void controller.check(previewId, async (key) => {
              const response = await fetchPreview(printPath + '/' + key + search);
              return (await response.json()) as Operation;
            })
          }
        >
          結果を確認
        </button>
      )}
      {(!unresolved || retry) && (
        <button
          type="button"
          className="export-button"
          disabled={disabled || state.busy}
          onClick={openDialog}
        >
          {retry ? '同じ印刷要求を再送' : '印刷開始'}
        </button>
      )}
    </>
  );

  return (
    <>
      {renderStorage(printActions, state.message)}
      <dialog
        ref={dialog}
        className="print-dialog"
        aria-labelledby="studio-print-title"
        onClose={() => setDialogOpen(false)}
      >
        <h2 id="studio-print-title">{retry ? '印刷要求を再送' : '印刷の確認'}</h2>
        <p className="print-dialog-plate">
          {displayName} · プレート {plate}
        </p>
        <div className="machine-card">
          <label htmlFor="studio-printer">印刷先</label>
          <select
            id="studio-printer"
            value={target?.id ?? ''}
            disabled={retry}
            onChange={(event) => {
              setDestination(event.target.value);
              setSlot(null);
            }}
          >
            <option value="" disabled>
              プリンターを選択
            </option>
            {targets.map((printer) => (
              <option value={printer.id} key={printer.id}>
                {printer.name}
              </option>
            ))}
          </select>
        </div>
        {retry ? (
          <p>{slot === null ? '外部スプール' : 'AMS ' + slotLabel(slot, lite)}</p>
        ) : target && dialogOpen ? (
          <AmsSettings
            status={status}
            loading={printer.isFetching}
            error={printer.error ? errorMessage(printer.error) : ''}
            selected={slot}
            lite={lite}
            supportedSlots={target.amsSlots}
            externalSpool={target.externalSpool}
            onSelect={setSlot}
            onRefresh={() => void printer.refetch()}
          />
        ) : null}
        <div className="export-actions">
          <button
            type="button"
            className="secondary"
            autoFocus
            onClick={() => dialog.current?.close()}
          >
            キャンセル
          </button>
          <button
            type="button"
            className="export-button"
            disabled={!canSubmit}
            onClick={confirmPrint}
          >
            {retry ? '再送' : '印刷'}
          </button>
        </div>
      </dialog>
    </>
  );
}
