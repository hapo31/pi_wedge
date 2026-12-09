import type { PrinterStatus } from './api.js';
export function slotLabel(slot: number, lite: boolean) {
  return lite ? `スロット ${slot + 1}` : `${'ABCD'[Math.floor(slot / 4)]}${(slot % 4) + 1}`;
}
export function AmsSettings({
  status,
  loading,
  error,
  selected,
  lite,
  supportedSlots,
  externalSpool,
  onSelect,
  onRefresh,
}: {
  status: PrinterStatus | null;
  loading: boolean;
  error: string;
  selected: number | null;
  lite: boolean;
  supportedSlots: number[];
  externalSpool: boolean;
  onSelect: (slot: number | null) => void;
  onRefresh: () => void;
}) {
  const available =
    status?.slots.filter(
      (s) =>
        supportedSlots.includes(s.slot) &&
        s.present === true &&
        s.material?.toUpperCase() === 'PLA',
    ) ?? [];
  return (
    <section className="ams-panel" aria-label="AMS設定">
      <div className="ams-heading">
        <strong>フィラメント供給</strong>
        <button type="button" className="secondary" onClick={onRefresh} disabled={loading}>
          更新
        </button>
      </div>
      {loading ? (
        <p className="ams-state" role="status">
          AMSの状態を取得中…
        </p>
      ) : error ? (
        <p className="ams-error" role="alert">
          {error}
        </p>
      ) : (
        <p className="ams-state">
          {!status
            ? '状態未取得'
            : status.amsConnected === true
              ? `${lite ? 'AMS Lite' : 'AMS'} 接続済み`
              : status.amsConnected === false
                ? 'AMS未接続'
                : 'AMS接続状態不明'}
          {status && (
            <span>
              {' '}
              ·{' '}
              {new Date(status.observedAt).toLocaleTimeString('ja-JP', {
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              })}
            </span>
          )}
        </p>
      )}
      {status && (
        <p className="ams-state">
          現在:{' '}
          {status.externalSpoolActive === true
            ? '外部スプール'
            : status.currentSlot !== null
              ? `AMS ${slotLabel(status.currentSlot, lite)}`
              : '供給元未取得'}
        </p>
      )}
      {status && (
        <div className="supply-options">
          <label>
            <input
              type="radio"
              name="supply"
              checked={externalSpool && selected === null}
              onChange={() => onSelect(null)}
              disabled={!externalSpool}
            />
            外部スプール
          </label>
          <label>
            <input
              type="radio"
              name="supply"
              checked={selected !== null}
              onChange={() => onSelect(available[0]?.slot ?? null)}
              disabled={status.amsConnected !== true || !available.length}
            />
            {lite ? 'AMS Lite' : 'AMS'}
          </label>
        </div>
      )}
      {status?.amsConnected === true && (
        <div className="ams-slots">
          {status.slots.map((s) => (
            <button
              type="button"
              className={`ams-slot ${selected === s.slot ? 'selected' : ''}`}
              key={s.slot}
              aria-label={`AMS ${slotLabel(s.slot, lite)}`}
              aria-pressed={selected === s.slot}
              disabled={!available.some((tray) => tray.slot === s.slot)}
              onClick={() => onSelect(s.slot)}
            >
              <span className="slot-title">
                {slotLabel(s.slot, lite)}
                <span
                  className="color-swatch"
                  style={{ backgroundColor: s.color ?? '#526373' }}
                  aria-label={s.color ?? '色未取得'}
                />
              </span>
              <strong>
                {s.present === false
                  ? '空'
                  : s.present === null
                    ? '未取得'
                    : (s.material ?? '材料未取得')}
              </strong>
              <small>{s.present === true ? (s.color ?? '色未取得') : '—'}</small>
              {s.active && <small className="slot-active">使用中</small>}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
