import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SliceVersion } from '../../src/domain/schemas.js';
import { errorMessage } from './api.js';
import { versionOptions } from './query-options.js';

// A straight lineage stays in one column. Draw side branches first and
// return to the parent's column for the last child, even on a long chain.
function treeRows(versions: SliceVersion[]) {
  const children = new Map<string, SliceVersion[]>();
  for (const version of versions) {
    if (!version.previousId) continue;
    const siblings = children.get(version.previousId) ?? [];
    siblings.push(version);
    children.set(version.previousId, siblings);
  }
  const rows = [];
  const pending = versions[0] ? [{ version: versions[0], depth: 0, fork: false }] : [];
  while (pending.length) {
    const node = pending.pop()!;
    const branches = children.get(node.version.resultId) ?? [];
    rows.push({ ...node, continues: branches.length > 0 });
    for (let i = branches.length - 1; i >= 0; i--) {
      const fork = i !== branches.length - 1;
      pending.push({ version: branches[i]!, depth: node.depth + Number(fork), fork });
    }
  }
  return rows;
}

function VersionTree({ rootId, currentId }: { rootId: string; currentId?: string }) {
  const result = useQuery(versionOptions(rootId));
  if (result.isPending) return <p role="status">読み込み中…</p>;
  if (result.isError) return <p role="alert">{errorMessage(result.error)}</p>;
  const latest = result.data.at(-1)?.resultId;
  const numbers = new Map(result.data.map((v) => [v.resultId, v.versionNo]));
  return (
    <ol className="version-tree">
      {treeRows(result.data).map(({ version, depth, fork, continues }) => (
        <li key={version.resultId}>
          <a
            href={`/preview/${version.resultId}`}
            aria-current={version.resultId === currentId ? 'true' : undefined}
          >
            <span className="version-graph" aria-hidden="true">
              <span className={fork ? 'fork' : ''} style={{ width: depth * 16 }} />
              <i
                className={`node ${version.previousId && !fork ? 'incoming' : ''} ${continues ? 'outgoing' : ''}`}
              />
            </span>
            <strong>v{version.versionNo}</strong>
            <span className="version-comment">
              {version.comment ?? (version.previousId ? '—' : '初版')}
              {version.previousId && <small>v{numbers.get(version.previousId)} から</small>}
            </span>
            {version.resultId === latest && <span className="latest-label">最新</span>}
          </a>
        </li>
      ))}
    </ol>
  );
}

export function VersionPicker({
  rootId,
  currentId,
  versionNo,
  disabled,
}: {
  rootId: string;
  currentId?: string;
  versionNo?: number;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const expanded = open && !disabled;
  return (
    <div
      className="version-picker"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && expanded) {
          setOpen(false);
          event.currentTarget.querySelector('button')?.focus();
        }
      }}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={id}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        {versionNo ? `バージョン v${versionNo}` : 'バージョン'}
        <span aria-hidden="true">{expanded ? '▴' : '▾'}</span>
      </button>
      <div id={id} hidden={!expanded} className="version-panel">
        {expanded && <VersionTree rootId={rootId} currentId={currentId} />}
      </div>
    </div>
  );
}
