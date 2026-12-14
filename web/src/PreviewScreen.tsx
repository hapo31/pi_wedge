import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
const Viewer = lazy(() => import('./Viewer.js').then((module) => ({ default: module.Viewer })));
import {
  PRINTER_PROFILES,
  PRINTER_PROFILE_IDS,
  type PrinterProfile,
} from '../../src/domain/printers.js';
import { getRouteApi, Link, useParams, useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { fetchPreview, errorMessage } from './api.js';
import { previewDataOptions, previewTextOptions } from './query-options.js';
import { usePreviewLayout } from './App.js';
import { ExternalStoragePanel } from './ExternalStoragePanel.js';
import { StudioPrintPanel } from './StudioPrintPanel.js';
function duration(seconds: number | null) {
  if (seconds === null) return '未取得';
  const minutes = Math.ceil(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}時間 ${minutes % 60}分` : `${minutes}分`;
}
const onViewerReady = () => {};
const previewRoute = getRouteApi('/preview/$plateId');
export function PreviewScreen() {
  const navigate = useNavigate();
  const [reslicing, setReslicing] = useState(false);
  const [writing, setWriting] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [sliceError, setSliceError] = useState('');
  const resliceAbort = useRef<AbortController | null>(null);
  useEffect(() => () => resliceAbort.current?.abort(), []);
  const { plateId: uuid } = previewRoute.useParams();
  const { previewId = '' } = useParams({ strict: false });
  const { updatePreview, setPrintBusy, sidebarHeight, reserveSidebarHeight } = usePreviewLayout();
  const sidebar = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = sidebar.current;
    if (!element) return;
    const measure = () => reserveSidebarHeight(element.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [reserveSidebarHeight]);
  const plateQuery = previewId ? `?previewId=${previewId}` : '';
  const metadata = useQuery(previewDataOptions(uuid, previewId));
  const data = metadata.data;
  const file = data?.file;
  const displayName = data?.displayName ?? '';
  const plateId = data?.plateId ?? uuid;
  const printerProfile = data?.printerProfile ?? 'a1-mini-0.4';
  const textQuery = useQuery({
    ...previewTextOptions(uuid, previewId),
    enabled: metadata.isSuccess,
  });
  const text = textQuery.data ?? '';
  const loading = textQuery.isPending && !textQuery.isError;
  const [downloadError, setDownloadError] = useState('');
  const error = downloadError || (textQuery.error ? errorMessage(textQuery.error) : '');
  useEffect(() => {
    if (data) updatePreview(data);
  }, [data, updatePreview]);
  useEffect(() => {
    setPrintBusy(writing || reslicing || printing);
    return () => setPrintBusy(false);
  }, [writing, reslicing, printing, setPrintBusy]);
  async function reslice(printerProfile: PrinterProfile) {
    if (reslicing) return;
    const abort = new AbortController();
    resliceAbort.current = abort;
    setReslicing(true);
    setSliceError('');
    try {
      let response = await fetchPreview(`/preview/${uuid}/slices${plateQuery}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ printerProfile }),
        signal: abort.signal,
      });
      let job = (await response.json()) as {
        id: string;
        state: string;
        resultFileId: string | null;
        error: { code: string; message: string } | null;
      };
      while (job.state === 'queued' || job.state === 'running') {
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            abort.signal.removeEventListener('abort', finish);
            resolve();
          };
          const timer = setTimeout(finish, 1000);
          abort.signal.addEventListener('abort', finish, { once: true });
          if (abort.signal.aborted) finish();
        });
        abort.signal.throwIfAborted();
        response = await fetchPreview(`/preview/${uuid}/slices/${job.id}${plateQuery}`, {
          signal: abort.signal,
        });
        job = (await response.json()) as typeof job;
      }
      if (job.state !== 'succeeded' || !job.resultFileId)
        throw new Error('スライスできませんでした。モデルの寸法とプロファイルを確認してください。');
      abort.signal.throwIfAborted();
      await navigate({
        to: '/preview/$plateId',
        params: { plateId: job.resultFileId },
        reloadDocument: true,
      });
    } catch (error) {
      if (!abort.signal.aborted) setSliceError(errorMessage(error));
    } finally {
      if (!abort.signal.aborted) setReslicing(false);
    }
  }
  async function download() {
    try {
      const response = await fetchPreview(`/preview/${uuid}/download`);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download =
        displayName && file
          ? `${displayName.replace(/\.(stl|step|stp)$/i, '')}.${file.format}`
          : (file?.name ?? `${uuid}.gcode.3mf`);
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setDownloadError(errorMessage(e));
    }
  }
  function renderStorage(printActions?: ReactNode, printStatus?: string) {
    return (
      <ExternalStoragePanel
        uuid={uuid}
        available={file?.format === 'gcode.3mf'}
        disabled={!file || reslicing || printing}
        onBusy={setWriting}
        printActions={printActions}
        printStatus={printStatus}
      />
    );
  }
  return (
    <>
      <div className="model-area">
        {text ? (
          <Suspense
            fallback={
              <div className="empty-view" role="status">
                読み込み中…
              </div>
            }
          >
            <Viewer
              key={previewId}
              text={text}
              printerProfile={printerProfile}
              onReady={onViewerReady}
            />
          </Suspense>
        ) : (
          <div className="empty-view">
            <span className="empty-icon">◈</span>
            <h1>プレビュー</h1>
            {loading ? (
              <p role="status">読み込み中…</p>
            ) : (
              <p className="error" role="alert">
                {error}
              </p>
            )}
          </div>
        )}
        {text && error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <aside
        className="sidebar"
        ref={sidebar}
        style={{ minHeight: `max(100%, ${sidebarHeight}px)` }}
      >
        <h2>{displayName || (loading ? '読み込み中…' : '—')}</h2>
        {file && <span className="format-tag">{file.format.toUpperCase()}</span>}
        <div className="stats">
          <div>
            <span>推定時間</span>
            <strong>{duration(file?.estimatedSeconds ?? null)}</strong>
          </div>
          <div>
            <span>フィラメント</span>
            <strong>
              {file?.filamentGrams != null ? `${file.filamentGrams.toFixed(1)} g` : '未取得'}
            </strong>
            <small>
              {file?.filamentMillimeters != null
                ? `${(file.filamentMillimeters / 1000).toFixed(2)} m`
                : ''}
            </small>
          </div>
        </div>
        {file && (
          <details className="preview-ids">
            <summary>ID</summary>
            <dl>
              <dt>プレート</dt>
              <dd>
                <Link to="/preview/$plateId" params={{ plateId }} reloadDocument>
                  {plateId}
                </Link>
              </dd>
              <dt>プレビュー</dt>
              <dd>{previewId}</dd>
            </dl>
          </details>
        )}
        <div className="machine-card">
          <label htmlFor="printer-profile">プリンター</label>
          <select
            id="printer-profile"
            value={printerProfile}
            disabled={!file || reslicing || writing || printing}
            onChange={(event) => void reslice(event.target.value as PrinterProfile)}
          >
            {PRINTER_PROFILE_IDS.map((id) => {
              const { name, size } = PRINTER_PROFILES[id];
              return (
                <option key={id} value={id}>
                  {name.replace('Bambu Lab ', '')} · {size} mm
                </option>
              );
            })}
          </select>
          {reslicing && <p role="status">スライス中…</p>}
          {sliceError && (
            <p className="error" role="alert">
              {sliceError}
            </p>
          )}
          <small>0.4 mm ノズル · Generic PLA</small>
        </div>
        {data?.printerEnabled && !!data.printTargets?.length ? (
          <StudioPrintPanel
            key={data.previewId}
            data={data}
            disabled={reslicing || writing}
            onBusy={setPrinting}
            renderStorage={renderStorage}
          />
        ) : (
          renderStorage()
        )}
        {file && (
          <button className="secondary" onClick={() => void download()}>
            ダウンロード
          </button>
        )}
      </aside>
    </>
  );
}
