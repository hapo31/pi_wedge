import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { constants, DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { Repository } from '../src/adapters/repository.js';
import { JobService } from '../src/services/jobs.js';
import { FileService } from '../src/services/files.js';
import { PreviewService } from '../src/services/preview.js';
import { JobSchema, HistoryResponseSchema, VersionSchema } from '../src/domain/schemas.js';
import { MODEL, TOKEN, requestJson, setup } from './helpers.js';

const contexts: Awaited<ReturnType<typeof setup>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of contexts.splice(0)) await c.close();
});
async function context() {
  const c = await setup();
  contexts.push(c);
  const model = await c.files.upload(new File([MODEL], 'original.stl'));
  const post = (fields: Record<string, string>, multipart = false) => {
    if (!multipart)
      return c.app.request('/api/slices', requestJson('POST', { fileId: model.id, ...fields }));
    const body = new FormData();
    body.set('file', new File([MODEL], 'updated.stl'));
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    return c.app.request('/api/slices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body,
    });
  };
  async function slice(fields: Record<string, string> = {}, multipart = false) {
    const response = await post(fields, multipart);
    expect(response.status).toBe(202);
    const job = JobSchema.parse(await response.json());
    await c.jobs.idle();
    const done = c.jobs.get(job.id);
    expect(done.state).toBe('succeeded');
    return done.resultFileId!;
  }
  const history = async (search = '') =>
    HistoryResponseSchema.parse(await (await c.app.request('/history/data' + search)).json());
  return { ...c, model, post, slice, history };
}

it('migrates v1 without rewriting payloads or inferring versions, reopens v2 and refuses future schemas', async () => {
  const c = await context();
  const first = await c.slice(),
    second = await c.slice();
  const appended = await c.slice({ parentId: first });
  const plateId = c.repository.plateSetForFile(first)!.id;
  const path = join(c.dir, 'legacy.sqlite');
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE records(kind TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(kind,id)); PRAGMA user_version=1;`,
  );
  const rows = c.repository.db.prepare('SELECT kind,id,payload FROM records ORDER BY rowid').all();
  for (const row of rows)
    db.prepare('INSERT INTO records VALUES(?,?,?)').run(row.kind!, row.id!, row.payload!);
  db.exec('CREATE TABLE server_owner(singleton INTEGER PRIMARY KEY, pid INTEGER NOT NULL)');
  db.prepare('INSERT INTO server_owner VALUES(1,?)').run(process.pid);
  expect(() => new Repository(path, { claimServer: true })).toThrow('already owned');
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
  db.close();
  for (let i = 0; i < 2; i++) {
    const migrated = new Repository(path);
    expect(migrated.db.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
    expect(migrated.db.prepare('SELECT kind,id,payload FROM records ORDER BY rowid').all()).toEqual(
      rows,
    );
    expect(migrated.db.prepare('SELECT * FROM versions').all()).toEqual([]);
    expect(
      migrated
        .readySlices(24)
        .map((f) => f.rootId)
        .sort(),
    ).toEqual([first, second].sort());
    const files = new FileService(migrated, c.storage, 1048576, 1048576);
    const preview = new PreviewService(files, c.dir, 1048576);
    expect(await preview.details(plateId, appended)).toMatchObject({
      plate: 2,
      previewId: appended,
    });
    expect(await preview.latest(first)).toEqual({ plateId, previewId: first });
    if (i) migrated.db.exec('PRAGMA user_version=3');
    migrated.close();
  }
  expect(() => new Repository(path)).toThrow('newer');
});

it('keeps the direct parent across branches and resolves the latest at click time even at equal timestamps', async () => {
  const c = await context();
  const a = await c.slice({ comment: ' 初期形状 ', name: '旧型' });
  const original = await c.app.request('/preview/' + a);
  const b = await c.slice({ baseId: a, comment: '穴径を変更' });
  const third = await c.slice({ baseId: b, comment: 'リブを追加' });
  const stale = (await c.history()).items[0]!;
  expect(stale).toMatchObject({ id: third, rootId: a });
  const d = await c.slice({ baseId: a, comment: ' 薄型 ', name: '新型' }, true);
  c.repository.save('file', { ...c.files.ready(d), createdAt: c.files.ready(third).createdAt });
  const tree = await c.app.request('/history/' + a + '/versions');
  expect(tree.headers.get('Cache-Control')).toBe('no-store');
  const versions = await tree.json();
  expect(VersionSchema.array().parse(versions)).toEqual(versions);
  expect(versions).toEqual([
    { resultId: a, previousId: null, versionNo: 1, comment: '初期形状' },
    { resultId: b, previousId: a, versionNo: 2, comment: '穴径を変更' },
    { resultId: third, previousId: b, versionNo: 3, comment: 'リブを追加' },
    { resultId: d, previousId: a, versionNo: 4, comment: '薄型' },
  ]);
  expect(c.repository.all('plateSet')).toHaveLength(1);
  expect((await c.history()).items).toEqual([
    expect.objectContaining({ id: d, rootId: a, name: '新型' }),
  ]);
  for (const q of ['original', '旧型', '薄型'])
    expect((await c.history('?q=' + q)).items).toHaveLength(0);
  for (const q of ['updated', '新型']) expect((await c.history('?q=' + q)).items).toHaveLength(1);
  expect(await (await c.app.request('/history/data')).text()).not.toMatch(
    /comment|sliceOptions|sourceModelId|薄型/,
  );
  const latest = await c.app.request('/history/' + stale.rootId + '/latest');
  expect(latest.status).toBe(302);
  expect(latest.headers.get('Location')).toBe(
    `/preview/${c.repository.plateSetForFile(d)!.id}/${d}`,
  );
  expect((await c.app.request('/preview/' + a)).headers.get('Location')).toEqual(
    original.headers.get('Location'),
  );
  expect(c.repository.all('plateSet')).toHaveLength(2);
  expect((await c.app.request('/history/' + b + '/latest')).status).toBe(409);
  expect((await c.app.request('/history/' + b + '/versions')).status).toBe(409);
  expect(c.repository.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const links = c.repository.db
    .prepare(
      'SELECT id,base_id,latest_version_id FROM records WHERE base_id IS NOT NULL OR latest_version_id IS NOT NULL ORDER BY rowid',
    )
    .all();
  expect(links).toEqual(
    [
      [a, null, d],
      [b, a, null],
      [third, b, null],
      [d, a, null],
    ].map(([id, base_id, latest_version_id]) => ({ id, base_id, latest_version_id })),
  );
  const other = await c.slice();
  await c.slice({ baseId: other });
  const unrelated = await c.slice();
  expect(() =>
    c.repository.db
      .prepare('INSERT INTO versions(result_id,root_id,previous_id,version_no) VALUES(?,?,?,5)')
      .run(unrelated, a, other),
  ).toThrow(/FOREIGN KEY/);
  expect(c.adapter.startPrint).not.toHaveBeenCalled();
});

it('checks both request formats before uploading or enqueuing, including appended and non-ready results', async () => {
  const c = await context();
  const root = await c.slice();
  const child = await c.slice({ parentId: root });
  const pending = randomUUID();
  c.repository.insert('file', { ...c.files.ready(root), id: pending, state: 'staging' });
  const before = c.repository.all('file');
  const cases: [Record<string, string>, number][] = [
    [{ baseId: 'bad' }, 400],
    [{ baseId: randomUUID() }, 404],
    [{ baseId: c.model.id }, 409],
    [{ baseId: child }, 409],
    [{ baseId: pending }, 409],
    [{ baseId: root, parentId: root }, 400],
    [{ parentId: root, comment: 'abc' }, 400],
  ];
  for (const comment of ['', '   ', 'x'.repeat(81), 'a\nb', 'a\r', 'a\u2028b', 'x\u0000y'])
    cases.push([{ comment }, 400]);
  for (const [fields, status] of cases)
    for (const multipart of [true, false])
      expect((await c.post(fields, multipart)).status).toBe(status);
  expect(c.repository.all('file')).toEqual(before);
  expect(c.repository.all('job')).toHaveLength(2);
});

it('does not publish an interrupted or failed branch, including rollback after updating the latest pointer', async () => {
  const c = await context();
  const root = await c.slice();
  for (const count of [0, 2]) {
    const before = await c.history();
    const original = c.repository.transaction.bind(c.repository);
    vi.spyOn(c.repository, 'transaction').mockImplementationOnce((fn) =>
      original(() => {
        fn();
        throw new Error('commit failure');
      }),
    );
    for (const failure of ['commit', 'storage']) {
      if (failure === 'storage')
        vi.spyOn(c.storage, 'put').mockRejectedValueOnce(new Error('storage failure'));
      const job = JobSchema.parse(await (await c.post({ baseId: root })).json());
      await c.jobs.idle();
      const saved = c.repository.get('job', job.id)!;
      expect(saved.state).toBe('failed');
      expect(c.files.metadata(saved.reservedResultId).state).toBe('failed');
      expect(await c.storage.head(saved.reservedResultId)).toBeNull();
      expect(c.repository.versions(root)).toHaveLength(count);
      expect(await c.history()).toEqual(before);
    }
    await c.slice({ baseId: root });
  }
  expect(c.repository.versions(root).map((v) => v.versionNo)).toEqual([1, 2, 3]);
});

it('rechecks the base inside the publication transaction after storage succeeds', async () => {
  const c = await context();
  const root = await c.slice();
  const base = c.files.ready(root);
  const put = c.storage.put.bind(c.storage);
  vi.spyOn(c.storage, 'put').mockImplementationOnce(async (...args) => {
    await put(...args);
    expect(c.files.metadata(args[0]).state).toBe('staging');
    c.repository.save('file', { ...base, state: 'failed' });
  });
  const accepted = JobSchema.parse(await (await c.post({ baseId: root, comment: '更新' })).json());
  expect(accepted).toMatchObject({ baseId: root, comment: '更新' });
  await c.jobs.idle();
  expect(c.jobs.get(accepted.id)).toMatchObject({
    state: 'failed',
    resultFileId: null,
    error: { code: 'file_not_ready' },
  });
  expect(c.repository.versions(root)).toHaveLength(0);
  expect((await c.history()).items).toHaveLength(0);
});

it('recovers a persisted queue without ever publishing an interrupted staged slice', async () => {
  const c = await context();
  const root = await c.slice();
  const job = c.repository.all('job')[0]!;
  await c.jobs.stop();
  const interrupted = randomUUID(),
    queued = randomUUID();
  const template = { ...job, baseId: root, comment: '再開', resultFileId: null, finishedAt: null };
  c.repository.insert('job', {
    ...template,
    id: randomUUID(),
    state: 'running',
    reservedResultId: interrupted,
  });
  c.repository.insert('job', {
    ...template,
    id: randomUUID(),
    state: 'queued',
    reservedResultId: queued,
  });
  const { file, stream } = await c.files.download(root);
  c.repository.insert('file', { ...file, id: interrupted, state: 'staging' });
  await c.storage.put(interrupted, stream, file.size);
  const repo = new Repository(join(c.dir, 'metadata.sqlite'));
  const files = new FileService(repo, c.storage, 1048576, 1048576);
  const jobs = new JobService(files, c.slicer, c.converter, c.dir, 1, 20);
  try {
    await files.recover();
    expect(files.metadata(interrupted).state).toBe('failed');
    expect(repo.readySlices(24).map((f) => f.id)).toEqual([root]);
    await jobs.recover();
    await jobs.idle();
    expect(await c.storage.head(interrupted)).toBeNull();
    expect(repo.versions(root)[1]).toEqual({
      versionNo: 2,
      previousId: root,
      resultId: queued,
      comment: '再開',
    });
    expect(repo.latest(root)).toBe(queued);
    expect(repo.readySlices(24).map((f) => f.id)).toEqual([queued]);
  } finally {
    await jobs.stop();
    repo.close();
  }
});

it('paginates after grouping and reads standalone paths without the versions table', async () => {
  const c = await context();
  const standalone = await c.slice();
  const root = await c.slice();
  const latest = await c.slice({ baseId: root });
  const stamp = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
  const setTime = (id: string, n: number) =>
    c.repository.save('file', { ...c.files.ready(id), createdAt: stamp(n) });
  setTime(standalone, 0);
  setTime(root, 59);
  setTime(latest, 1);
  for (let i = 2; i <= 24; i++)
    c.repository.insert('file', {
      ...c.files.ready(standalone),
      id: randomUUID(),
      createdAt: stamp(i),
    });
  c.repository.db.setAuthorizer((action, table) =>
    action === constants.SQLITE_READ && table === 'versions'
      ? constants.SQLITE_DENY
      : constants.SQLITE_OK,
  );
  const page = await c.history();
  expect(page.items).toHaveLength(24);
  expect(page.nextCursor).toBe(latest);
  expect((await c.history('?cursor=' + latest)).items.map((item) => item.id)).toEqual([standalone]);
  expect((await c.app.request('/history/' + standalone + '/latest')).status).toBe(302);
  expect((await c.app.request('/preview/' + standalone + '/data')).status).toBe(200);
  expect(() => c.repository.versions(root)).toThrow();
});

it('keeps plate appends, downloads and machine changes scoped to the selected version', async () => {
  const c = await context();
  const a = await c.slice();
  const plate = await c.slice({ parentId: a });
  const b = await c.slice({ baseId: a });
  const other = await c.slice({ parentId: b });
  const preview = new PreviewService(c.files, c.dir, 1048576);
  const old = await preview.details(plate);
  expect(old.version).toEqual({ rootId: a, resultId: a, versionNo: 1 });
  expect((await preview.details(other)).version).toEqual({ rootId: a, resultId: b, versionNo: 2 });
  expect((await c.history()).items).toMatchObject([{ id: b, plateCount: 2 }]);
  const download = vi.spyOn(c.files, 'download');
  const response = await c.app.request('/preview/' + old.plateId + '/download');
  await response.arrayBuffer();
  expect(download).toHaveBeenCalledWith(plate);
  const selection = await preview.selection(plate);
  const job = c.jobs.reslice(selection.previews, selection.selected, 'p2s-0.4');
  await c.jobs.idle();
  expect((await preview.details(c.jobs.get(job.id).resultFileId!)).version).toBeUndefined();
  expect((await c.history()).items).toHaveLength(2);
  expect(c.repository.latest(a)).toBe(b);
});

it('documents both registration formats and LAN visibility', async () => {
  const c = await context();
  const spec = await (await c.app.request('/openapi.json')).json();
  const route = spec.paths['/api/slices'].post;
  for (const format of ['application/json', 'multipart/form-data']) {
    const properties = route.requestBody.content[format].schema.properties;
    expect(properties.baseId).toBeDefined();
    expect(properties.comment).toMatchObject({ minLength: 1, maxLength: 80 });
  }
  expect(spec.components.schemas.SliceVersion.properties.comment.type).toEqual(['string', 'null']);
  expect(route.description).toContain('trusted LAN');
  for (const path of ['/history/{uuid}/latest', '/history/{uuid}/versions']) {
    expect(spec.paths[path].get.security).toEqual([]);
    expect(
      (await c.app.request(path.replace('{uuid}', randomUUID()) + '?unexpected=1')).status,
    ).toBe(400);
  }
});
