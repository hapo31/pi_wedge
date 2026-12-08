import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ExternalStorageDevice } from '../../src/domain/external-storage.js';
import { errorMessage, fetchPreview } from './api.js';

export function ExternalStoragePanel({
  uuid,
  available,
  disabled,
  onBusy,
  printActions,
  printStatus,
}: {
  uuid: string;
  available: boolean;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  printActions?: ReactNode;
  printStatus?: string;
}) {
  const [selectedId, setSelectedId] = useState('');
  const [message, setMessage] = useState('');
  const [writeError, setWriteError] = useState('');
  const writing = useRef(false);
  const [busy, setBusy] = useState(false);
  const devices = useQuery({
    queryKey: ['external-storage', uuid],
    queryFn: async ({ signal }) => {
      const response = await fetchPreview(`/preview/${uuid}/external-storage`, { signal });
      return ((await response.json()) as { devices: ExternalStorageDevice[] }).devices;
    },
    enabled: available,
    staleTime: 0,
    gcTime: 0,
  });
  const list = devices.isError ? [] : (devices.data ?? []);
  const selected = list.find((device) => device.id === selectedId);
  async function write() {
    if (writing.current || !selected?.writable || disabled || devices.isFetching) return;
    writing.current = true;
    setBusy(true);
    onBusy(true);
    setMessage('');
    setWriteError('');
    try {
      const response = await fetchPreview(`/preview/${uuid}/external-storage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storageId: selected.id }),
      });
      const result = (await response.json()) as { filename: string };
      setMessage(`${result.filename} を書き込みました。`);
    } catch (error) {
      setWriteError(errorMessage(error));
    } finally {
      writing.current = false;
      setBusy(false);
      onBusy(false);
    }
  }
  return (
    <div className="export-panel">
      <div className="export-heading">
        <label htmlFor="external-storage">外部ストレージ</label>
        <button
          className="secondary"
          disabled={!available || disabled || busy || devices.isFetching}
          onClick={() => {
            setSelectedId('');
            setMessage('');
            setWriteError('');
            void devices.refetch();
          }}
        >
          更新
        </button>
      </div>
      <select
        id="external-storage"
        value={selected ? selectedId : ''}
        disabled={!available || disabled || busy || devices.isFetching}
        onChange={(event) => {
          setSelectedId(event.target.value);
          setMessage('');
          setWriteError('');
        }}
      >
        <option value="">
          {devices.isFetching
            ? '取得中…'
            : list.length
              ? '書き込み先を選択'
              : 'USBストレージがありません'}
        </option>
        {list.map((device) => (
          <option key={device.id} value={device.id} disabled={!device.writable}>
            {device.name} · {(device.size / 1e9).toFixed(1)} GB
            {!device.writable ? ' · 書き込み不可' : ''}
          </option>
        ))}
      </select>
      {!available && <p>書き込みには .gcode.3mf が必要です。</p>}
      <div className="export-actions" role="group" aria-label="出力操作">
        <button
          type="button"
          className="export-button"
          disabled={!available || disabled || busy || devices.isFetching || !selected?.writable}
          onClick={() => void write()}
        >
          {busy ? '書き込み中…' : '書き込む'}
        </button>
        {printActions}
      </div>
      {printStatus && <p role="status">{printStatus}</p>}
      {(writeError || devices.error) && (
        <p className="error" role="alert">
          {writeError || errorMessage(devices.error)}
        </p>
      )}
      {message && (
        <p className="export-message success" role="status">
          {message}
        </p>
      )}
    </div>
  );
}
