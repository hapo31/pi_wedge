import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrate, representative } from './migrations.js';
import type {
  SliceVersion,
  PreviewVersion,
  FileMetadata,
  PlateSet,
  PlatePreview,
  PrintOperation,
  SliceJob,
  StopPrintOperation,
} from '../domain/schemas.js';
export type StoredJob = SliceJob & {
  reservedResultId: string;
  reslice?: { sourceFileId: string; resultId: string }[];
};
type Records = {
  file: FileMetadata;
  plateSet: PlateSet;
  platePreview: PlatePreview;
  job: StoredJob;
  operation: PrintOperation;
  stopOperation: StopPrintOperation;
};
export class Repository {
  readonly db: DatabaseSync;
  constructor(path: string, options: { claimServer?: boolean } = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    try {
      this.transaction(() => {
        // Never upgrade the schema under another running server.
        if (options.claimServer) this.claimServer();
        migrate(this.db);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private claimServer() {
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS server_owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), pid INTEGER NOT NULL)',
    );
    const owner = this.db.prepare('SELECT pid FROM server_owner WHERE singleton=1').get();
    if (owner) {
      let alive = true;
      try {
        process.kill(Number(owner.pid), 0);
      } catch (e) {
        alive = (e as NodeJS.ErrnoException).code !== 'ESRCH';
      }
      if (alive) throw new Error('DATA_DIR is already owned by another server process');
    }
    this.db
      .prepare(
        'INSERT INTO server_owner(singleton,pid) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET pid=excluded.pid',
      )
      .run(process.pid);
  }
  get<K extends keyof Records>(kind: K, id: string): Records[K] | null {
    const row = this.db
      .prepare('SELECT payload FROM records WHERE kind=? AND id=?')
      .get(kind, id) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as Records[K]) : null;
  }
  all<K extends keyof Records>(kind: K): Records[K][] {
    return (
      this.db.prepare('SELECT payload FROM records WHERE kind=? ORDER BY rowid').all(kind) as {
        payload: string;
      }[]
    ).map((r) => JSON.parse(r.payload) as Records[K]);
  }
  plateSetForFile(fileId: string): PlateSet | null {
    const row = this.db
      .prepare(
        "SELECT payload FROM records WHERE kind='plateSet' AND json_extract(payload,'$.rootFileId')=?",
      )
      .get(fileId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as PlateSet) : null;
  }
  previews(plateId: string): PlatePreview[] {
    return (
      this.db
        .prepare(
          "SELECT payload FROM records WHERE kind='platePreview' AND json_extract(payload,'$.plateId')=? ORDER BY json_extract(payload,'$.plate')",
        )
        .all(plateId) as { payload: string }[]
    ).map((row) => JSON.parse(row.payload) as PlatePreview);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  // Standalone slices and the history page need no reads from versions.
  private versionLinks(id: string) {
    return this.db
      .prepare("SELECT base_id, latest_version_id FROM records WHERE kind='file' AND id=?")
      .get(id)!;
  }
  version(id: string): PreviewVersion | undefined {
    const links = this.versionLinks(id);
    if (!links.base_id && !links.latest_version_id) return;
    return this.db
      .prepare(
        'SELECT root_id AS rootId, result_id AS resultId, version_no AS versionNo FROM versions WHERE result_id=?',
      )
      .get(id) as PreviewVersion;
  }
  latest(rootId: string) {
    const links = this.versionLinks(rootId);
    if (links.base_id) return null;
    if (!links.latest_version_id) return rootId;
    return this.db
      .prepare('SELECT result_id FROM versions WHERE root_id=? ORDER BY version_no DESC LIMIT 1')
      .get(rootId)!.result_id as string;
  }
  versions(rootId: string) {
    return this.db
      .prepare(
        `SELECT result_id AS resultId, previous_id AS previousId,
      version_no AS versionNo, comment FROM versions WHERE root_id=? ORDER BY version_no`,
      )
      .all(rootId) as SliceVersion[];
  }
  // Inside the job's publication transaction. The new file is still staged, so
  // it cannot collide with the root in the unique index of visible results.
  appendVersion(base: FileMetadata, resultId: string, comment?: string) {
    const parent = this.version(base.id);
    const rootId = parent?.rootId ?? base.id;
    if (!parent) {
      this.db
        .prepare('INSERT INTO versions(result_id,root_id,version_no,comment) VALUES(?,?,1,?)')
        .run(rootId, rootId, base.comment ?? null);
    }
    this.db
      .prepare(
        `INSERT INTO versions(result_id,root_id,previous_id,version_no,comment)
      SELECT ?,?,?,max(version_no)+1,? FROM versions WHERE root_id=?`,
      )
      .run(resultId, rootId, base.id, comment ?? null, rootId);
    this.db
      .prepare("UPDATE records SET base_id=? WHERE kind='file' AND id=?")
      .run(base.id, resultId);
    this.db
      .prepare("UPDATE records SET latest_version_id=? WHERE kind='file' AND id=?")
      .run(resultId, rootId);
  }
  readySlices(
    limit: number,
    before?: { id: string; createdAt: string },
    query?: string,
  ): (FileMetadata & { rootId: string })[] {
    const condition = before
      ? "AND (json_extract(f.payload,'$.createdAt') < ? OR (json_extract(f.payload,'$.createdAt') = ? AND f.id < ?))"
      : '';
    const search = query
      ? "AND (instr(lower(coalesce(json_extract(f.payload,'$.displayName'),'')),lower(?)) > 0 OR instr(lower(coalesce(json_extract(m.payload,'$.name'),'')),lower(?)) > 0)"
      : '';
    const statement = this.db.prepare(
      `SELECT f.payload, r.id AS rootId FROM records f INDEXED BY ready_slices_order
       JOIN records r ON CAST(COALESCE(r.latest_version_id,r.id) AS TEXT)=f.id AND ${representative('r.')}
       LEFT JOIN records m
       ON m.kind='file' AND m.id=json_extract(f.payload,'$.sourceModelId')
       WHERE f.kind='file' AND json_extract(f.payload,'$.state')='ready'
       AND json_extract(f.payload,'$.format') IN ('gcode','gcode.3mf')
       AND json_extract(f.payload,'$.parentId') IS NULL
       AND json_extract(f.payload,'$.sourceModelId') IS NOT NULL ${condition} ${search}
       ORDER BY json_extract(f.payload,'$.createdAt') DESC, f.id DESC LIMIT ?`,
    );
    const args: Array<string | number> = [];
    if (before) args.push(before.createdAt, before.createdAt, before.id);
    if (query) args.push(query, query);
    args.push(limit);
    const rows = statement.all(...args) as { payload: string; rootId: string }[];
    return rows.map((row) => ({
      ...(JSON.parse(row.payload) as FileMetadata),
      rootId: row.rootId,
    }));
  }
  save<K extends keyof Records>(kind: K, value: Records[K]) {
    this.db
      .prepare(
        'INSERT INTO records(kind,id,payload) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload',
      )
      .run(kind, value.id, JSON.stringify(value));
  }
  insert<K extends keyof Records>(kind: K, value: Records[K]) {
    this.db
      .prepare('INSERT INTO records(kind,id,payload) VALUES(?,?,?)')
      .run(kind, value.id, JSON.stringify(value));
  }
  close() {
    this.db.close();
  }
}
