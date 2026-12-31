import type { DatabaseSync } from 'node:sqlite';

// Used both by the partial index and the history join.
export const representative = (alias: string) => `
  ${alias}kind='file' AND ${alias}base_id IS NULL
  AND json_extract(${alias}payload,'$.state')='ready'
  AND json_extract(${alias}payload,'$.format') IN ('gcode','gcode.3mf')
  AND json_extract(${alias}payload,'$.parentId') IS NULL
  AND json_extract(${alias}payload,'$.sourceModelId') IS NOT NULL`;

// Called inside BEGIN IMMEDIATE, including the version check.
export function migrate(db: DatabaseSync) {
  const version = db.prepare('PRAGMA user_version').get()!.user_version as number;
  if (version > 2) throw new Error('Database schema newer than application');
  if (version < 1)
    db.exec(`
    CREATE TABLE IF NOT EXISTS records (
      kind TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(kind,id)
    );
    PRAGMA user_version=1;
  `);
  if (version < 2)
    db.exec(`
    ALTER TABLE records ADD COLUMN base_id TEXT;
    ALTER TABLE records ADD COLUMN latest_version_id TEXT;
    CREATE TABLE versions (
      kind TEXT NOT NULL DEFAULT 'file' CHECK(kind='file'),
      result_id TEXT PRIMARY KEY NOT NULL,
      root_id TEXT NOT NULL,
      previous_id TEXT,
      version_no INTEGER NOT NULL,
      comment TEXT,
      UNIQUE(root_id,version_no),
      UNIQUE(root_id,result_id),
      CHECK((version_no=1 AND root_id=result_id AND previous_id IS NULL)
        OR (version_no>1 AND root_id<>result_id AND previous_id IS NOT NULL AND previous_id<>result_id)),
      FOREIGN KEY(kind,result_id) REFERENCES records(kind,id),
      FOREIGN KEY(root_id,previous_id) REFERENCES versions(root_id,result_id)
    ) STRICT;
    CREATE INDEX version_children ON versions(root_id,previous_id);
    CREATE INDEX IF NOT EXISTS ready_slices_order ON records(json_extract(payload,'$.createdAt') DESC, id DESC)
      WHERE kind='file' AND json_extract(payload,'$.state')='ready'
      AND json_extract(payload,'$.format') IN ('gcode','gcode.3mf')
      AND json_extract(payload,'$.sourceModelId') IS NOT NULL;
    CREATE UNIQUE INDEX history_representatives ON records(CAST(COALESCE(latest_version_id,id) AS TEXT))
      WHERE ${representative('')};
    PRAGMA user_version=2;
  `);
}
