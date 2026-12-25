import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zstdCompressSync } from 'node:zlib';

import { createManager as createHostManager } from '../lib/manager.js';
import { ManagerError } from '../lib/contracts/errors.js';

const createManager = (ctx) => createHostManager(ctx, { lockFile: async () => {} });

const A = 'session-11111111-1111-4111-8111-111111111111';
const B = 'session-22222222-2222-4222-8222-222222222222';
const C = 'session-33333333-3333-4333-8333-333333333333';
const LAST_PROMPT = 1700000000123;

async function purgeConfirmed(manager, ids) {
  const review = await manager.preview({ action: 'purge', ids });
  return manager.purge(ids, 'PURGE', review.previewToken);
}

async function discardConfirmed(manager, items) {
  const review = await manager.preview({ action: 'discard', items });
  return manager.discard(items, 'DISCARD', review.previewToken);
}


async function makeHome(ids) {
  const home = await fs.mkdtemp(join(tmpdir(), 'am-test-'));
  const project = join(home, 'sessions', '--proj--');
  const cache = join(home, 'storages', 'session_projcache', 'sessions');
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(cache, { recursive: true });
  for (const id of ids) {
    const dir = join(project, id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(JSON.stringify({ type: 'session', version: 4, id, cwd: '/tmp/proj', createdAt: 1700000000000, isSeeded: false, delegationDepth: 0 }) + '\n'));
    await fs.writeFile(join(dir, 'session.lock'), '');
    const bare = id.replace(/^session-/, '');
    await fs.writeFile(join(cache, bare + '.json'), JSON.stringify({
      version: 7,
      record: {
        rows: {
          title: { val: '标题-' + id.slice(8, 12) },
          sessionListMetadata: { val: { blank: false, lastPromptAt: LAST_PROMPT } },
        },
      },
    }));
  }
  return home;
}

function fakeCtx(home, archivedIds, options = {}) {
  const calls = { unarchive: [], detach: [], attach: [] };
  const state = { archived: [...archivedIds] };
  const entity = {
    id: 'ws-1',
    path: '/tmp/proj',
    title: '工作',
    sessionIds: [...archivedIds],
    async attachSession(id) {
      calls.attach.push(id);
      entity.sessionIds = [id, ...entity.sessionIds.filter((value) => value !== id)];
    },
    async detachSession(id) {
      calls.detach.push(id);
      entity.sessionIds = entity.sessionIds.filter((value) => value !== id);
    },
  };
  const registry = {
    get archivedSessionIds() { return state.archived; },
    list() { return [entity]; },
    async unarchiveSession(id) {
      calls.unarchive.push(id);
      state.archived = state.archived.filter((value) => value !== id);
    },
  };
  const snapshots = archivedIds.map((id) => ({
    header: { id, cwd: '/tmp/proj', createdAt: 1700000000000 },
    sizeBytes: 42,
  }));
  const emitted = [];
  const ctx = {
    emit(name, ...args) { emitted.push([name, ...args]); },
    get(name) {
      if (name === 'dshHomePath') return () => home;
      if (name === 'workspaceRegistry') return registry;
      if (name === 'sessionPersistence') return { list: async () => snapshots };
      if (name === 'sessions') return { get: () => (options.resident ? { id: 'x' } : undefined) };
      if (name === 'agents') return { get: () => (options.running ? { status: 'running' } : options.loaded ? { status: 'idle' } : undefined) };
      if (name === 'schedule') return options.schedule;
      return undefined;
    },
  };
  return { ctx, calls, registry, entity, state, emitted };
}

async function timesOf(manager) {
  try {
    return JSON.parse(await fs.readFile(manager.archiveTimesPath, 'utf8')).times;
  } catch {
    return {};
  }
}

test('list reports titles, last-used time, directory size and a null archive time on first run', async (t) => {
  const home = await makeHome([A, B]);
  const { ctx, registry } = fakeCtx(home, [A, B]);
  const workspaces = t.mock.method(registry, 'list');
  const manager = createManager(ctx);
  const report = await manager.list();
  assert.equal(report.items.length, 2);
  const item = report.items.find((entry) => entry.id === A);
  assert.equal(item.title, '标题-1111');
  assert.equal(item.workspace.title, '工作');
  assert.equal(workspaces.mock.callCount(), 1);
  assert.equal(item.lastUsedAt, LAST_PROMPT);
  assert.equal(item.archivedAt, null);
  assert.equal(item.missing, false);
  const expected = (await fs.stat(join(home, 'sessions', '--proj--', A, 'session.v4.jsonl.zstd'))).size
    + (await fs.stat(join(home, 'sessions', '--proj--', A, 'session.lock'))).size;
  assert.equal(item.sizeBytes, expected);
  assert.deepEqual(await timesOf(manager), { [A]: null, [B]: null });
});

test('list resolves a DSH 0.4 workspace through its default environment when the record has no legacy path', async (t) => {
  const home = await makeHome([A]);
  const { ctx, entity, registry } = fakeCtx(home, [A]);
  delete entity.path;
  entity.defaultEnvironmentId = 'env-1';
  registry.environments = {
    get: (id) => id === 'env-1'
      ? { id, resources: [{ kind: 'dir', path: '/tmp/proj' }, { kind: 'dir', path: '/tmp/proj-extra' }] }
      : undefined,
  };
  registry.resolveBySession = (id) => id === A ? entity : undefined;
  const manager = createManager(ctx);
  const report = await manager.list();
  const item = report.items.find((entry) => entry.id === A);
  assert.deepEqual(item.workspace, { id: 'ws-1', title: '工作', path: '/tmp/proj' });
});

test('hide records the DSH 0.4 workspace owner and restore reattaches to that exact owner', async (t) => {
  const home = await makeHome([A]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { ctx, entity, registry } = fakeCtx(home, [A]);
  delete entity.path;
  entity.defaultEnvironmentId = 'env-1';
  registry.environments = {
    get: (id) => id === 'env-1'
      ? { id, resources: [{ kind: 'dir', path: '/tmp/proj' }, { kind: 'dir', path: '/tmp/proj-extra' }] }
      : undefined,
  };
  registry.get = (id) => id === entity.id ? entity : undefined;
  registry.resolveBySession = (id) => entity.sessionIds.includes(id) ? entity : undefined;
  const manager = createManager(ctx);
  const [hidden] = await manager.hide([A]);
  assert.equal(hidden.ok, true);
  assert.equal(entity.sessionIds.includes(A), false, 'the trash move detached the session from its workspace');
  const [batch] = await fs.readdir(join(home, 'archived-manager', 'trash'));
  const manifest = JSON.parse(await fs.readFile(join(home, 'archived-manager', 'trash', batch, 'manifest.json'), 'utf8'));
  assert.equal(manifest.entries[0].workspaceId, 'ws-1');
  assert.equal(manifest.entries[0].workspacePath, '/tmp/proj');
  const removed = await manager.listRemoved();
  assert.deepEqual(removed[0].workspace, { id: 'ws-1', title: '工作', path: '/tmp/proj' },
    'the trash row resolves its recorded owner by id after the workspace accounting was cleared');
  const [restored] = await manager.restore(removed);
  assert.equal(restored.ok, true);
  assert.equal(restored.workspaceAttached, true);
  assert.equal(entity.sessionIds.includes(A), true);
});

test('a session archived after the first run gets an observation timestamp', async () => {
  const home = await makeHome([A, B]);
  const { ctx, state } = fakeCtx(home, [A, B]);
  const manager = createManager(ctx);
  await manager.list();
  state.archived.push(C);
  const times = await manager.syncArchiveTimes();
  assert.equal(times[A], null);
  assert.equal(typeof times[C], 'number');
  assert.ok(times[C] > 0);
});

test('last-used falls back to the newest log mtime when the cache has no timestamp', async () => {
  const home = await makeHome([A]);
  const cache = join(home, 'storages', 'session_projcache', 'sessions', A.replace(/^session-/, '') + '.json');
  await fs.writeFile(cache, JSON.stringify({ version: 7, record: { rows: { title: { val: '无时间' } } } }));
  const { ctx } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  const report = await manager.list();
  assert.equal(typeof report.items[0].lastUsedAt, 'number');
  assert.ok(report.items[0].lastUsedAt > 0);
});

test('hide moves the directory into the quarantine, clears the record and drops its archive time', async () => {
  const home = await makeHome([A, B]);
  const { ctx, calls } = fakeCtx(home, [A, B]);
  const manager = createManager(ctx);
  await manager.list();
  const results = await manager.hide([A]);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].action, 'hide');
  assert.equal(await fs.stat(join(home, 'sessions', '--proj--', A)).catch(() => undefined), undefined);
  const batches = await fs.readdir(join(home, 'archived-manager', 'trash'));
  assert.equal(batches.length, 1);
  const manifest = JSON.parse(await fs.readFile(join(home, 'archived-manager', 'trash', batches[0], 'manifest.json'), 'utf8'));
  assert.equal(manifest.entries.length, 1);
  assert.equal(manifest.entries[0].id, A);
  assert.equal(manifest.entries[0].workspacePath, '/tmp/proj');
  assert.deepEqual(calls.unarchive, [A]);
  assert.deepEqual(calls.detach, [A]);
  const times = await timesOf(manager);
  assert.equal(A in times, false);
  assert.equal(B in times, true);
  const report = await manager.list();
  assert.deepEqual(report.items.map((entry) => entry.id), [B]);
  assert.equal(report.removed.length, 1);
});

test('hide refuses a session that is not archived', async () => {
  const home = await makeHome([A]);
  const { ctx } = fakeCtx(home, []);
  const manager = createManager(ctx);
  const results = await manager.hide([A]);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].code, 'not-archived');
});

test('hide refuses a running session', async () => {
  const home = await makeHome([A]);
  const { ctx } = fakeCtx(home, [A], { running: true });
  const manager = createManager(ctx);
  const results = await manager.hide([A]);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].code, 'occupied');
  assert.notEqual(await fs.stat(join(home, 'sessions', '--proj--', A)).catch(() => undefined), undefined);
});

test('purge requires the PURGE confirmation and removes the directory and its archive time', async () => {
  const home = await makeHome([A]);
  const { ctx, calls } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  await assert.rejects(() => manager.purge([A], 'nope'), (error) => error instanceof ManagerError && error.code === 'confirm');
  await assert.rejects(() => manager.purge([A], 'PURGE'), (error) => error instanceof ManagerError && error.code === 'confirm');
  const review = await manager.preview({ action: 'purge', ids: [A] });
  const results = await manager.purge([A], 'PURGE', review.previewToken);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].action, 'purge');
  assert.equal(await fs.stat(join(home, 'sessions', '--proj--', A)).catch(() => undefined), undefined);
  assert.deepEqual(calls.unarchive, [A]);
  assert.equal(A in (await timesOf(manager)), false);
});

test('restore moves a hidden directory back to its original path', async () => {
  const home = await makeHome([A]);
  const { ctx, calls } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  await manager.hide([A]);
  const removed = await manager.listRemoved();
  assert.equal(removed.length, 1);
  const results = await manager.restore([{ batch: removed[0].batch, id: A }]);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].batch, removed[0].batch);
  const stat = await fs.stat(join(home, 'sessions', '--proj--', A));
  assert.equal(stat.isDirectory(), true);
  assert.deepEqual(calls.attach, [A]);
  assert.equal((await manager.listRemoved()).length, 0);
});

test('restore refuses a traversal batch name and an unknown id', async () => {
  const home = await makeHome([A]);
  const { ctx } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  await manager.hide([A]);
  const removed = await manager.listRemoved();
  await assert.rejects(() => manager.restore([{ batch: '../escape', id: A }]), { code: 'invalid' });
  const badId = await manager.restore([{ batch: removed[0].batch, id: C }]);
  assert.equal(badId[0].ok, false);
  assert.equal(badId[0].batch, removed[0].batch);
});

test('invalid ids and path traversal are rejected before touching disk', async () => {
  const home = await makeHome([A]);
  const { ctx } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  await assert.rejects(() => manager.hide(['../../etc/passwd']), (error) => error instanceof ManagerError && error.code === 'invalid');
});

test('a missing directory requires an explicit record-only action', async () => {
  const home = await makeHome([]);
  const { ctx, calls } = fakeCtx(home, [C]);
  const manager = createManager(ctx);
  await manager.list();
  const hidden = await manager.hide([C]);
  assert.equal(hidden[0].ok, false);
  assert.equal(hidden[0].code, 'files-missing');
  assert.deepEqual(calls.unarchive, []);
  await assert.rejects(() => manager.purge([C], 'PURGE'), (error) => error instanceof ManagerError && error.code === 'confirm');
  const result = await manager.forget([C]);
  assert.equal(result[0].action, 'forget');
  assert.deepEqual(calls.unarchive, [C]);
  assert.equal(C in (await timesOf(manager)), false);
});

test('emptyTrash removes every batch and reports bytes', async () => {
  const home = await makeHome([A, B]);
  const { ctx } = fakeCtx(home, [A, B]);
  const manager = createManager(ctx);
  await manager.hide([A]);
  await manager.hide([B]);
  const review = await manager.preview({ action: 'empty' });
  const result = await manager.emptyTrash('EMPTY', review.targets, review.previewToken);
  assert.equal(result.removed, 2);
  assert.ok(result.bytes > 0);
  assert.deepEqual(await fs.readdir(join(home, 'archived-manager', 'trash')), []);
});

test('forget clears a missing record but refuses a session whose files still exist', async () => {
  const home = await makeHome([A]);
  const { ctx, calls } = fakeCtx(home, [A, C]);
  const manager = createManager(ctx);
  await manager.list();
  const ok = await manager.forget([C]);
  assert.equal(ok[0].ok, true);
  assert.equal(ok[0].action, 'forget');
  assert.deepEqual(calls.unarchive, [C]);
  const refused = await manager.forget([A]);
  assert.equal(refused[0].ok, false);
  assert.equal(refused[0].code, 'files-exist');
  assert.notEqual(await fs.stat(join(home, 'sessions', '--proj--', A)).catch(() => undefined), undefined);
});

test('sync never touches the store while the registry service is unavailable', async () => {
  const home = await makeHome([]);
  const ctx = { get(name) { return name === 'dshHomePath' ? () => home : undefined; } };
  const manager = createManager(ctx);
  const times = await manager.syncArchiveTimes();
  assert.deepEqual(times, {});
  await assert.rejects(() => fs.readFile(manager.archiveTimesPath));
});

test('an uninitialized legacy store is migrated to null archive times', async () => {
  const home = await makeHome([A]);
  const { ctx } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  await fs.mkdir(join(home, 'archived-manager'), { recursive: true });
  await fs.writeFile(manager.archiveTimesPath, JSON.stringify({ version: 1, times: { [A]: 12345 } }));
  const times = await manager.syncArchiveTimes();
  assert.equal(times[A], null);
  const stored = JSON.parse(await fs.readFile(manager.archiveTimesPath, 'utf8'));
  assert.equal(stored.initialized, true);
  assert.equal(stored.times[A], null);
});

test('unarchive uses the native registry action, leaves files in place and forgets the archive time', async () => {
  const home = await makeHome([A]);
  const { ctx, calls, registry } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  await manager.list();
  const results = await manager.unarchive([A]);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].action, 'unarchive');
  assert.deepEqual(calls.unarchive, [A]);
  assert.deepEqual(calls.detach, []);
  assert.notEqual(await fs.stat(join(home, 'sessions', '--proj--', A)).catch(() => undefined), undefined);
  assert.equal(A in (await timesOf(manager)), false);
  assert.equal((await manager.list()).items.length, 0);
  assert.equal(registry.archivedSessionIds.length, 0);
});

test('unarchive clears a record whose files are gone, matching native DSH semantics', async () => {
  const home = await makeHome([]);
  const { ctx, calls } = fakeCtx(home, [C]);
  const manager = createManager(ctx);
  const results = await manager.unarchive([C]);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].action, 'unarchive');
  assert.deepEqual(calls.unarchive, [C]);
});

test('discard permanently removes one quarantine entry only after confirmation', async () => {
  const home = await makeHome([A, B]);
  const { ctx } = fakeCtx(home, [A, B]);
  const manager = createManager(ctx);
  await manager.hide([A]);
  await manager.hide([B]);
  const removed = await manager.listRemoved();
  const target = removed.find((entry) => entry.id === A);
  await assert.rejects(() => manager.discard([{ batch: target.batch, id: A }], 'nope'), (error) => error instanceof ManagerError && error.code === 'confirm');
  await assert.rejects(() => manager.discard([{ batch: target.batch, id: A }], 'DISCARD'), (error) => error instanceof ManagerError && error.code === 'confirm');
  const review = await manager.preview({ action: 'discard', items: [{ batch: target.batch, id: A }] });
  const results = await manager.discard([{ batch: target.batch, id: A }], 'DISCARD', review.previewToken);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].action, 'discard');
  assert.ok(results[0].bytes > 0);
  assert.equal(await fs.stat(join(home, 'sessions', '--proj--', A)).catch(() => undefined), undefined);
  const left = await manager.listRemoved();
  assert.equal(left.length, 1);
  assert.equal(left[0].id, B);
});

test('discard refuses a manifest directory that escapes its batch', async () => {
  const home = await makeHome([A]);
  const { ctx } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  await manager.hide([A]);
  const removed = await manager.listRemoved();
  const manifestPath = join(home, 'archived-manager', 'trash', removed[0].batch, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  manifest.entries[0].dir = '../escape';
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const review = await manager.preview({ action: 'discard', items: [{ batch: removed[0].batch, id: A }] });
  assert.equal(review.blocked[0].code, 'invalid');
});

test('settings default to off and sweep only entries older than the retention window', async () => {
  const home = await makeHome([A, B]);
  const { ctx } = fakeCtx(home, [A, B]);
  const manager = createManager(ctx);
  assert.deepEqual(await manager.readSettings(), { trashRetentionDays: 0 });
  await manager.hide([A]);
  await manager.hide([B]);
  const removed = await manager.listRemoved();
  const old = removed.find((entry) => entry.id === A);
  const manifestPath = join(home, 'archived-manager', 'trash', old.batch, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  manifest.entries[0].movedAt = Date.now() - 40 * 86400000;
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const review = await manager.preview({ action: 'retention', trashRetentionDays: 7 });
  assert.deepEqual(review.targets.map(({ id }) => id), [A]);
  const saved = await manager.saveSettings({ trashRetentionDays: 7, items: review.targets, previewToken: review.previewToken });
  assert.equal(saved.settings.trashRetentionDays, 7);
  assert.equal(saved.swept.removed, 1);
  const left = await manager.listRemoved();
  assert.equal(left.length, 1);
  assert.equal(left[0].id, B);
  await assert.rejects(() => manager.saveSettings({ trashRetentionDays: 5 }), (error) => error instanceof ManagerError && error.code === 'invalid');
});

test('retention and unarchive only inspect unrelated quarantined rows when displaying them', async (t) => {
  const home = await makeHome([A, B]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { ctx } = fakeCtx(home, [A, B]);
  const manager = createManager(ctx);
  assert.equal((await manager.hide([A]))[0].ok, true);
  const [entry] = await manager.listRemoved();
  const isolated = join(manager.trashRoot, entry.batch, entry.dir);
  const readdir = t.mock.method(fs, 'readdir');
  const activity = t.mock.fn(async () => []);
  ctx.waterfall = activity;
  await fs.writeFile(manager.settingsPath, JSON.stringify({ trashRetentionDays: 7 }));

  assert.equal((await manager.sweepTrash()).removed, 0);
  assert.equal((await manager.unarchive([B]))[0].ok, true);
  assert.equal(readdir.mock.calls.some(({ arguments: [path] }) => path === isolated), false);
  assert.equal(activity.mock.callCount(), 0);

  readdir.mock.resetCalls();
  const report = await manager.list();
  assert.deepEqual(report.items, []);
  assert.deepEqual(report.removed.map(({ id }) => id), [A]);
  assert.equal(readdir.mock.calls.some(({ arguments: [path] }) => path === manager.sessionsRoot), false);
  assert.equal(readdir.mock.calls.filter(({ arguments: [path] }) => path === isolated).length, 1);
  assert.ok(activity.mock.callCount() > 0);
});

test('moving a session does not delete scheduled tasks as a side effect', async () => {
  const home = await makeHome([A]);
  const stopped = [];
  const schedule = { async stopSessionTasks(id) { stopped.push(id); } };
  const { ctx } = fakeCtx(home, [A], { schedule });
  const manager = createManager(ctx);
  assert.equal((await manager.hide([A]))[0].ok, true);
  assert.deepEqual(stopped, []);
});

test('concurrent attachment statistics share one scan of the attachment store', async (t) => {
  const home = await makeHome([]);
  const { ctx } = fakeCtx(home, []);
  const manager = createManager(ctx);
  const dir = join(home, 'attachments', 'v1', 'objects', 'ab');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, 'abc'), '0123456789');
  const readdir = t.mock.method(fs, 'readdir');
  const stats = await Promise.all(Array.from({ length: 3 }, () => manager.attachmentStats()));
  assert.deepEqual(stats, Array(3).fill({ bytes: 10, files: 1 }));
  const root = join(manager.home, 'attachments');
  assert.equal(readdir.mock.calls.filter(({ arguments: [path] }) => path === root).length, 1);
});

test('restore validates the manifest directory before touching the filesystem', async () => {
  const home = await makeHome([A]);
  const { ctx } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  await manager.hide([A]);
  const removed = await manager.listRemoved();
  const manifestPath = join(home, 'archived-manager', 'trash', removed[0].batch, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  manifest.entries[0].dir = '../escape';
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const results = await manager.restore([{ batch: removed[0].batch, id: A }]);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].code, 'invalid');
  assert.equal(await fs.stat(join(home, 'sessions', '--proj--', A)).catch(() => undefined), undefined);
});

test('repairing a stale manifest entry does not touch session files', async () => {
  const home = await makeHome([A]);
  const { ctx } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  await manager.hide([A]);
  const removed = await manager.listRemoved();
  const target = join(home, 'archived-manager', 'trash', removed[0].batch, removed[0].dir);
  await fs.rm(target, { recursive: true, force: true });
  const review = await manager.preview({ action: 'discard', items: [{ batch: removed[0].batch, id: A }] });
  assert.equal(review.blocked[0].code, 'files-missing');
  const [repaired] = await manager.repair(removed);
  assert.equal(repaired.ok, true);
  assert.deepEqual(await manager.listRemoved(), []);
});


test('cold projection cache falls back only to a verified structured session title', async () => {
  const home = await makeHome([A]);
  const cache = join(home, 'storages', 'session_projcache', 'sessions', A.replace(/^session-/, '') + '.json');
  await fs.unlink(cache);
  const header = { type: 'session', version: 4, id: A, createdAt: 1, isSeeded: false, delegationDepth: 0 };
  const events = [
    { type: 'session/title', seq: 0, time: 2, data: { title: '旧标题', source: { kind: 'user' }, messageSeqs: [] } },
    { type: 'session/title', seq: 1, time: 3, data: { title: '冷缓存仍可查找', source: { kind: 'user' }, messageSeqs: [] } },
  ];
  await fs.writeFile(join(home, 'sessions', '--proj--', A, 'session.v4.jsonl.zstd'), Buffer.concat([zstdCompressSync(JSON.stringify(header) + '\n'), zstdCompressSync(events.map(JSON.stringify).join('\n') + '\n')]));
  const { ctx } = fakeCtx(home, [A]);
  const report = await createManager(ctx).list();
  assert.equal(report.items[0].title, '冷缓存仍可查找');
});


test('hide reports moved logs and repairs only the outstanding registry step', async (t) => {
  const home = await makeHome([A]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { ctx, registry, state } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  const unarchive = registry.unarchiveSession;
  registry.unarchiveSession = async () => { throw new Error('registry unavailable'); };
  const [result] = await manager.hide([A]);
  assert.equal(result.ok, false);
  assert.equal(result.partial, true);
  assert.equal(result.logsMoved, true);
  assert.deepEqual(state.archived, [A]);
  const report = await manager.list();
  assert.equal(report.items[0].capabilities.forget.code, 'repair-required');
  assert.equal(report.removed[0].capabilities.discard.code, 'repair-required');
  registry.unarchiveSession = unarchive;
  assert.equal((await manager.repair(report.removed))[0].ok, true);
  const reconciled = await manager.list();
  assert.deepEqual(reconciled.items, []);
  assert.equal(reconciled.removed[0].capabilities.restore, true);
});

test('a loaded unfinished removed entry reports the restart blocker before repair', async (t) => {
  const home = await makeHome([A]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const options = {};
  const { ctx } = fakeCtx(home, [A], options);
  const manager = createManager(ctx);
  await manager.hide([A]);
  const [batch] = await fs.readdir(join(home, 'archived-manager', 'trash'));
  const manifestPath = join(home, 'archived-manager', 'trash', batch, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const isolated = join(home, 'archived-manager', 'trash', batch, manifest.entries[0].dir);
  const stat = await fs.stat(isolated);
  manifest.entries[0].phase = 'deleting';
  manifest.entries[0].moveFiles = [];
  manifest.entries[0].logDirectory = { dev: stat.dev, ino: stat.ino };
  // Simulate a purge that removed the log but stopped before clearing the manifest.
  await fs.rm(join(isolated, 'session.v4.jsonl.zstd'));
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  options.loaded = true;
  const loaded = (await manager.listRemoved())[0];
  assert.equal(loaded.loaded, true);
  assert.equal(loaded.capabilities.discard.code, 'restart-required');
  assert.equal(loaded.capabilities.repair.code, 'restart-required');
  const [blocked] = await manager.repair([{ id: A, batch: loaded.batch }]);
  assert.equal(blocked.code, 'restart-required');
  options.loaded = false;
  ctx.waterfall = async () => [{ kind: 'job', items: [{ id: 'job-1', label: '同步任务' }] }];
  const busy = (await manager.listRemoved())[0];
  assert.equal(busy.capabilities.discard.code, 'occupied');
  assert.equal(busy.capabilities.repair.code, 'occupied');
  delete ctx.waterfall;
  const after = (await manager.listRemoved())[0];
  assert.equal(after.capabilities.discard.code, 'repair-required');
  assert.equal(after.capabilities.repair, true);
  const [repaired] = await manager.repair([{ id: A, batch: after.batch }]);
  assert.equal(repaired.ok, true);
  assert.deepEqual(await manager.listRemoved(), []);
});

test('restore reconciles a failed manifest commit without moving the files a second time', async (t) => {
  const home = await makeHome([A]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { ctx, calls } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  await manager.hide([A]);
  const entries = await manager.listRemoved();
  const rename = fs.rename;
  let manifestWrites = 0;
  fs.rename = async (source, target) => {
    if (target.endsWith('/manifest.json') && ++manifestWrites === 2) throw Object.assign(new Error('manifest write failed'), { code: 'EIO' });
    return rename(source, target);
  };
  let result;
  try { [result] = await manager.restore(entries); } finally { fs.rename = rename; }
  assert.equal(result.partial, true);
  assert.equal(result.logsRestored, true);
  assert.ok(await fs.stat(join(home, 'sessions', '--proj--', A, 'session.v4.jsonl.zstd')));
  assert.equal((await manager.listRemoved())[0].capabilities.repair, true);
  assert.equal((await manager.repair(entries))[0].ok, true);
  assert.deepEqual(calls.attach, [A, A]); // host reattachment is idempotent.
  assert.deepEqual(await manager.listRemoved(), []);
});

test('a confirmed purge refuses a changed log before touching any selected records', async (t) => {
  const home = await makeHome([A, B]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { ctx, state } = fakeCtx(home, [A, B]);
  const manager = createManager(ctx);
  const review = await manager.preview({ action: 'purge', ids: [A, B] });
  assert.deepEqual(review.targets.map(({ id }) => id), [A, B]);
  const changed = join(home, 'sessions', '--proj--', B, 'session.v4.jsonl.zstd');
  await fs.writeFile(changed, zstdCompressSync(JSON.stringify({ type: 'session', version: 4, id: B, createdAt: 2, isSeeded: false, delegationDepth: 0 }) + '\n'));
  await assert.rejects(() => manager.purge([A, B], 'PURGE', review.previewToken), { code: 'state-changed' });
  assert.ok(await fs.stat(join(home, 'sessions', '--proj--', A, 'session.v4.jsonl.zstd')));
  assert.deepEqual(state.archived, [A, B]);
});

test('saving retention uses exact reviewed entries and the timer uses the policy in its queue slot', async (t) => {
  const home = await makeHome([A, B]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { ctx } = fakeCtx(home, [A, B]);
  const manager = createManager(ctx);
  await manager.hide([A]);
  await manager.hide([B]);
  const [newer, older] = await manager.listRemoved();
  const age = async (entry) => {
    const path = join(manager.trashRoot, entry.batch, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(path));
    manifest.entries[0].movedAt = Date.now() - 100 * 86400000;
    await fs.writeFile(path, JSON.stringify(manifest));
  };
  const initial = await manager.preview({ action: 'retention', trashRetentionDays: 7 });
  assert.deepEqual(initial.targets, []);
  await age(older);
  await assert.rejects(() => manager.saveSettings({ trashRetentionDays: 7, items: [], previewToken: initial.previewToken }), { code: 'state-changed' });
  assert.equal((await manager.readSettings()).trashRetentionDays, 0);
  const reviewed = await manager.preview({ action: 'retention', trashRetentionDays: 7 });
  assert.deepEqual(reviewed.targets.map(({ id }) => id), [older.id]);
  const enabled = await manager.saveSettings({ trashRetentionDays: 7, items: reviewed.targets, previewToken: reviewed.previewToken });
  assert.equal(enabled.swept.removed, 1);
  await age(newer);
  await Promise.all([manager.saveSettings({ trashRetentionDays: 0 }), manager.sweepTrash()]);
  assert.deepEqual((await manager.listRemoved()).map(({ id }) => id), [newer.id]);
});

test('discard partial progress remains visible and requires explicit repair before another delete', async (t) => {
  const home = await makeHome([A]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { ctx } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  const old = join(home, 'sessions', '--proj--', A, 'session.v3.jsonl');
  await fs.writeFile(old, JSON.stringify({ type: 'session', version: 3, id: A, createdAt: 1, isSeeded: false, delegationDepth: 0 }) + '\n');
  await manager.hide([A]);
  const entries = await manager.listRemoved();
  const unlink = fs.unlink;
  fs.unlink = async (path) => {
    if (path.endsWith('/session.v4.jsonl.zstd')) throw Object.assign(new Error('fixture delete interruption'), { code: 'EIO' });
    return unlink(path);
  };
  let result;
  try { [result] = await discardConfirmed(manager, entries); } finally { fs.unlink = unlink; }
  assert.equal(result.partial, true);
  assert.ok(result.bytes > 0);
  assert.equal((await manager.listRemoved())[0].capabilities.discard.code, 'repair-required');
  assert.equal((await manager.repair(entries))[0].ok, true);
  assert.equal((await discardConfirmed(manager, entries))[0].ok, true);
});


test('repair after an incomplete direct purge releases untouched remaining logs for a new decision', async (t) => {
  const home = await makeHome([A]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { ctx, state } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  const directory = await fs.realpath(join(home, 'sessions', '--proj--', A));
  const legacy = join(directory, 'session.v3.jsonl');
  const current = join(directory, 'session.v4.jsonl.zstd');
  await fs.writeFile(legacy, JSON.stringify({ type: 'session', version: 3, id: A, createdAt: 1, isSeeded: false, delegationDepth: 0 }) + '\n');
  const unlink = fs.unlink;
  fs.unlink = async (path) => {
    if (path === current) throw Object.assign(new Error('fixture delete interruption'), { code: 'EIO' });
    return unlink(path);
  };
  let result;
  try { [result] = await purgeConfirmed(manager, [A]); } finally { fs.unlink = unlink; }
  assert.equal(result.partial, true);
  assert.ok(result.bytes > 0);
  await assert.rejects(fs.stat(legacy), { code: 'ENOENT' });
  const report = await manager.list();
  assert.equal(report.items[0].capabilities.purge.code, 'repair-required');
  assert.equal(report.removed[0].capabilities.repair, true);
  assert.equal((await manager.repair(report.removed))[0].ok, true);
  assert.ok(await fs.stat(current));
  assert.deepEqual(state.archived, [A]);
  assert.deepEqual(await manager.listRemoved(), []);
});

test('direct purge repair clears only the registry after logs are gone and preserves late independent files', async (t) => {
  const home = await makeHome([A]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { ctx, state } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  const directory = await fs.realpath(join(home, 'sessions', '--proj--', A));
  const independent = join(directory, 'keep.txt');
  const rmdir = fs.rmdir;
  fs.rmdir = async (path) => {
    if (path === directory) await fs.writeFile(independent, 'user output');
    return rmdir(path);
  };
  let result;
  try { [result] = await purgeConfirmed(manager, [A]); } finally { fs.rmdir = rmdir; }
  assert.equal(result.partial, true);
  assert.ok(result.bytes > 0);
  const report = await manager.list();
  assert.equal((await manager.repair(report.removed))[0].ok, true);
  assert.equal(await fs.readFile(independent, 'utf8'), 'user output');
  assert.deepEqual(state.archived, []);
  assert.deepEqual(await manager.listRemoved(), []);
});


test('discard repair keeps an independent file after the verified logs are gone', async (t) => {
  const home = await makeHome([A]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { ctx } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  await manager.hide([A]);
  const entries = await manager.listRemoved();
  const directory = join(manager.trashRoot, entries[0].batch, entries[0].dir);
  const independent = join(directory, 'keep.txt');
  const rmdir = fs.rmdir;
  fs.rmdir = async (path) => {
    if (path === directory) await fs.writeFile(independent, 'user output');
    return rmdir(path);
  };
  let result;
  try { [result] = await discardConfirmed(manager, entries); } finally { fs.rmdir = rmdir; }
  assert.equal(result.partial, true);
  assert.ok(result.bytes > 0);
  const [repaired] = await manager.repair(entries);
  assert.equal(repaired.ok, true);
  assert.match(repaired.warning, /内容已保留/);
  assert.equal(await fs.readFile(independent, 'utf8'), 'user output');
  const removed = await manager.listRemoved();
  assert.deepEqual(removed, []);
  assert.ok(removed.warnings.length);
});


test('an idle but loaded session is reported as needing a DSH restart', async () => {
  const home = await makeHome([A]);
  const { ctx } = fakeCtx(home, [A], { loaded: true });
  const manager = createManager(ctx);
  const report = await manager.list();
  const item = report.items[0];
  assert.equal(item.loaded, true);
  assert.equal(item.running, false);
  assert.equal(item.capabilities.purge.code, 'restart-required');
  assert.match(item.capabilities.purge.reason, /完全退出/);
  const diagnosis = await manager.diagnose([A]);
  assert.equal(diagnosis.items[0].state, 'loaded');
  assert.equal(diagnosis.items[0].loaded, true);
});

test('pending deletion records are minimal, deduplicated and removable', async () => {
  const home = await makeHome([A]);
  const { ctx } = fakeCtx(home, [A]);
  const manager = createManager(ctx);
  await manager.addPending([{ id: A, scope: 'archived', title: '会话 A' }], { code: 'restart-required', message: '需要重启' });
  await manager.addPending([{ id: A, scope: 'archived', title: '会话 A' }], { code: 'occupied', message: '仍被占用' });
  const entries = await manager.pending();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].lastCode, 'occupied');
  assert.equal(entries[0].lastReason, '仍被占用');
  assert.equal(entries[0].title, '会话 A');
  const raw = await fs.readFile(manager.pendingPath, 'utf8');
  assert.equal(raw.includes('session.v4'), false);
  await manager.forgetPending([{ id: A }]);
  assert.deepEqual(await manager.pending(), []);
});


test('removing a Session notifies the client Session list (api-session/removed)', async () => {
  const home = await makeHome([A, B]);
  const { ctx, emitted } = fakeCtx(home, [A, B]);
  const manager = createManager(ctx);
  await purgeConfirmed(manager, [A]);
  assert.ok(emitted.some(([name, id]) => name === 'api-session/removed' && id === A), 'purge emits removal for its id');
  await manager.hide([B]);
  assert.ok(emitted.some(([name, id]) => name === 'api-session/removed' && id === B), 'hide emits removal for its id');
});
