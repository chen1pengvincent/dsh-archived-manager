import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zstdCompressSync } from 'node:zlib';
import { createManager } from '../lib/manager.js';
import { createProjectionCache, sameLifecycle } from '../lib/sessions/projection-cache.js';
import { createListing } from '../lib/sessions/listing.js';

const A = 'session-11111111-1111-4111-8111-111111111111';

async function makeHome(t) {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'am-public-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

/** Write a valid v4 log into `dir` and return its header. */
async function writeLog(dir, id = A, extra = {}) {
  await fs.mkdir(dir, { recursive: true });
  const header = { type: 'session', version: 4, id, createdAt: 1700000000000, isSeeded: false, delegationDepth: 0, cwd: '/tmp/proj', ...extra };
  await fs.writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(JSON.stringify(header) + '\n'));
  await fs.writeFile(join(dir, 'session.lock'), '');
  return header;
}

function registry(archived = [A]) {
  const state = { archived: [...archived] };
  const entity = {
    id: 'ws', path: '/tmp/proj', title: '工作', sessionIds: [...archived],
    async detachSession(id) { entity.sessionIds = entity.sessionIds.filter((value) => value !== id); },
    async attachSession(id) { entity.sessionIds = [id, ...entity.sessionIds]; },
  };
  return {
    state,
    service: {
      get archivedSessionIds() { return state.archived; },
      list: () => [entity],
      async unarchiveSession(id) { state.archived = state.archived.filter((value) => value !== id); },
      async resolveByPath(path) { return path === '/tmp/proj' ? entity : undefined; },
    },
  };
}

/** Build a manager over a custom sessions root with public persistence/projection fakes. */
async function fixture(t, {
  removeDefaultSessions = true,
  snapshots = {},
  projections,
  storageDelete,
  agents,
  sessions,
  worktrees,
} = {}) {
  const home = await makeHome(t);
  if (removeDefaultSessions) await fs.rm(join(home, 'sessions'), { recursive: true, force: true });
  const customRoot = join(home, 'custom-sessions');
  const reg = registry();
  const statCalls = [];
  const deleted = [];
  const ctx = {
    get(name) {
      if (name === 'dshHomePath') return () => home;
      if (name === 'workspaceRegistry') return reg.service;
      if (name === 'sessionPersistence') {
        return {
          async stat(id) { statCalls.push(id); return snapshots[id]; },
          async list() { return Object.values(snapshots); },
        };
      }
      if (name === 'sessionProjections') return projections;
      if (name === 'storageDomain') {
        return {
          get(name2) {
            if (name2 !== 'session_projcache') return undefined;
            return { table: () => ({ async delete(id) { deleted.push(id); return storageDelete ? storageDelete(id) : true; } }) };
          },
        };
      }
      if (name === 'agents') return { get: agents };
      if (name === 'sessions') return { get: sessions };
      if (name === 'worktrees') return worktrees;
      return undefined;
    },
  };
  return { home, customRoot, reg, ctx, statCalls, deleted };
}

test('a session whose log lives outside ~/.dsh/sessions is listed and purged via snapshot.location', async (t) => {
  const f = await fixture(t);
  const dir = join(f.customRoot, '--proj--', A);
  const header = await writeLog(dir);
  f.ctx.get = ((get) => (name) => {
    if (name === 'sessionPersistence') {
      return {
        async stat(id) { return id === A ? { header, location: { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zstd') } } : undefined; },
        async list() { return [{ header, location: { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zstd') } }]; },
      };
    }
    return get(name);
  })(f.ctx.get);
  const manager = createManager(f.ctx, { lockFile: async () => {} });
  const report = await manager.list();
  assert.equal(report.items.length, 1);
  assert.equal(report.items[0].path, dir);
  assert.equal(report.items[0].missing, false);
  const preview = await manager.preview({ action: 'purge', ids: [A] });
  assert.equal(preview.targets.length, 1);
  const results = await manager.purge([A], 'PURGE', preview.previewToken);
  assert.equal(results[0].ok, true, JSON.stringify(results[0]));
  assert.equal(await fs.lstat(dir).then(() => true, () => false), false, 'configured-root session log is removed');
});

test('an unknown future log format is fail-closed and never reported as missing', async (t) => {
  const f = await fixture(t);
  const dir = join(f.home, 'sessions', '--proj--', A);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, 'session.v9.jsonl.zstd'), zstdCompressSync(JSON.stringify({ type: 'session', version: 9, id: A, createdAt: 1, isSeeded: false, delegationDepth: 0 }) + '\n'));
  const header = { type: 'session', version: 9, id: A, createdAt: 1, isSeeded: false, delegationDepth: 0 };
  f.ctx.get = ((get) => (name) => name === 'sessionPersistence'
    ? { async stat() { return { header, location: { kind: 'jsonl', path: join(dir, 'session.v9.jsonl.zstd') } }; }, async list() { return [{ header, location: { kind: 'jsonl', path: join(dir, 'session.v9.jsonl.zstd') } }]; } }
    : get(name))(f.ctx.get);
  const manager = createManager(f.ctx, { lockFile: async () => {} });
  const report = await manager.list();
  assert.equal(report.items[0].missing, false, 'an unreadable known location is never treated as missing');
  assert.equal(report.items[0].capabilities.purge.code, 'protected-content');
  const preview = await manager.preview({ action: 'purge', ids: [A] });
  assert.equal(preview.targets.length, 0);
  assert.equal(preview.blocked[0].code, 'protected-content');
  // The archive registration survives a refused purge; forget cannot clear it
  // while files still exist, and unarchive remains the registry-only escape.
  const results = await manager.purge([A], 'PURGE', preview.previewToken).catch((error) => [{ ok: false, code: error.code }]);
  assert.equal(results[0].ok, false);
  assert.deepEqual(f.reg.state.archived, [A]);
  const forget = await manager.forget([A]);
  assert.equal(forget[0].ok, false);
  assert.deepEqual(f.reg.state.archived, [A]);
  assert.equal(await fs.lstat(join(dir, 'session.v9.jsonl.zstd')).then(() => true, () => false), true);
});

test('logs above the 256 MiB cap are fail-closed, never missing and never deleted', async (t) => {
  const f = await fixture(t);
  const dir = join(f.home, 'sessions', '--proj--', A);
  const header = await writeLog(dir);
  const log = join(dir, 'session.v4.jsonl.zstd');
  await fs.truncate(log, 256 * 1024 * 1024 + 1);
  f.ctx.get = ((get) => (name) => name === 'sessionPersistence'
    ? { async stat() { return { header, location: { kind: 'jsonl', path: log } }; }, async list() { return [{ header, location: { kind: 'jsonl', path: log } }]; } }
    : get(name))(f.ctx.get);
  const manager = createManager(f.ctx, { lockFile: async () => {} });
  const report = await manager.list();
  assert.equal(report.items[0].missing, false);
  assert.equal(report.items[0].capabilities.purge.code, 'protected-content');
  const preview = await manager.preview({ action: 'purge', ids: [A] });
  assert.equal(preview.blocked[0].code, 'protected-content');
  assert.equal(await fs.lstat(log).then(() => true, () => false), true);
});

test('purge cleans the projection-cache record only after identity proof and re-stat', async (t) => {
  const f = await fixture(t);
  const dir = join(f.home, 'sessions', '--proj--', A);
  const header = await writeLog(dir);
  let identityAtCleanup = header;
  const snapshots = { [A]: { header, location: { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zstd') } } };
  f.ctx.get = ((get) => (name) => {
    if (name === 'sessionPersistence') {
      return {
        async stat(id) {
          const path = join(dir, 'session.v4.jsonl.zstd');
          const present = await fs.lstat(path).then(() => true, () => false);
          if (!present) return undefined;
          return { header: { ...identityAtCleanup, id }, location: { kind: 'jsonl', path } };
        },
        async list() { return Object.values(snapshots); },
      };
    }
    if (name === 'sessionProjections') {
      return { getProjectionsFromCache(headerArg) { return headerArg.createdAt === header.createdAt ? { values: { title: '缓存标题' } } : undefined; } };
    }
    return get(name);
  })(f.ctx.get);
  const manager = createManager(f.ctx, { lockFile: async () => {} });
  const preview = await manager.preview({ action: 'purge', ids: [A] });
  const results = await manager.purge([A], 'PURGE', preview.previewToken);
  assert.equal(results[0].ok, true, JSON.stringify(results[0]));
  assert.equal(results[0].projectionCache, 'cleaned');
  assert.deepEqual(f.deleted, [A]);
});

test('projection-cache cleanup skips on id reuse, missing record, unavailable domain or delete failure', async (t) => {
  const cases = [
    { name: 'id reuse', identityShift: 1, expect: 'skipped' },
    { name: 'record absent', projections: { getProjectionsFromCache: () => undefined }, expect: 'absent' },
    { name: 'domain unavailable', storageDomainUnavailable: true, expect: 'skipped' },
    { name: 'delete fails', storageDelete: () => { throw new Error('domain write failed'); }, expect: 'skipped' },
  ];
  for (const testCase of cases) await t.test(testCase.name, async (t) => {
    const f = await fixture(t, { projections: testCase.projections });
    const dir = join(f.home, 'sessions', '--proj--', A);
    const header = await writeLog(dir);
    f.ctx.get = ((get) => (name) => {
      if (name === 'sessionPersistence') {
        return {
          async stat() {
            if (testCase.identityShift) {
              // A new session lifecycle materialized under the reused id.
              return { header: { ...header, createdAt: header.createdAt + testCase.identityShift }, location: { kind: 'jsonl', path: join(dir, 'new-lifecycle.v4.jsonl.zstd') } };
            }
            const present = await fs.lstat(join(dir, 'session.v4.jsonl.zstd')).then(() => true, () => false);
            if (!present) return undefined;
            return { header, location: { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zstd') } };
          },
          async list() { return [{ header, location: { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zstd') } }]; },
        };
      }
      if (name === 'sessionProjections') {
        return testCase.projections ?? { getProjectionsFromCache: (headerArg) => headerArg.createdAt === header.createdAt ? { values: { title: 't' } } : undefined };
      }
      if (name === 'storageDomain' && testCase.storageDomainUnavailable) return undefined;
      if (name === 'storageDomain') {
        return { get: () => ({ table: () => ({ async delete(id) { f.deleted.push(id); if (testCase.storageDelete) testCase.storageDelete(); return true; } }) }) };
      }
      return get(name);
    })(f.ctx.get);
    const manager = createManager(f.ctx, { lockFile: async () => {} });
    const preview = await manager.preview({ action: 'purge', ids: [A] });
    const results = await manager.purge([A], 'PURGE', preview.previewToken);
    assert.equal(results[0].ok, true, `${testCase.name}: log purge still succeeds`);
    assert.equal(results[0].projectionCache, testCase.expect, JSON.stringify(results[0]));
    if (testCase.expect === 'skipped') assert.match(results[0].projectionCacheWarning, /.+/);
    if (testCase.expect === 'cleaned' || testCase.storageDelete) assert.deepEqual(f.deleted, [A]);
    else assert.deepEqual(f.deleted, []);
  });
});

test('a live loaded session blocks the purge before any projection-cache cleanup', async (t) => {
  const f = await fixture(t, { agents: () => ({ status: 'idle' }) });
  const dir = join(f.home, 'sessions', '--proj--', A);
  const header = await writeLog(dir);
  const manager = createManager(f.ctx, { lockFile: async () => {} });
  const preview = await manager.preview({ action: 'purge', ids: [A] });
  assert.equal(preview.blocked[0].code, 'restart-required');
  const results = await manager.purge([A], 'PURGE', preview.previewToken).catch(() => [{ ok: false }]);
  assert.equal(results[0].ok, false);
  assert.deepEqual(f.deleted, []);
  assert.equal(await fs.lstat(join(dir, 'session.v4.jsonl.zstd')).then(() => true, () => false), true);
});

test('retained worktree checkouts are surfaced in list/diagnose/preview and never deleted', async (t) => {
  const f = await fixture(t);
  const dir = join(f.home, 'sessions', '--proj--', A);
  const header = await writeLog(dir);
  const cleanupCalls = [];
  const checkout = '/tmp/retained-worktree';
  f.ctx.get = ((get) => (name) => {
    if (name === 'sessionPersistence') {
      return {
        async stat() { return fs.lstat(join(dir, 'session.v4.jsonl.zstd')).then(() => ({ header, location: { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zstd') } }), () => undefined); },
        async list() { return [{ header, location: { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zstd') } }]; },
      };
    }
    if (name === 'sessionProjections') {
      return { getProjectionsFromCache(headerArg) { return headerArg.createdAt === header.createdAt ? { values: { worktree: [{ owned: true, worktree: { path: checkout } }], workingDirectory: '/tmp/proj' } } : undefined; } };
    }
    if (name === 'worktrees') return { async cleanupOf(id) { cleanupCalls.push(id); return { state: 'retained' }; } };
    return get(name);
  })(f.ctx.get);
  const manager = createManager(f.ctx, { lockFile: async () => {} });
  const report = await manager.list();
  assert.deepEqual(report.items[0].worktree.paths, [checkout]);
  assert.equal(report.items[0].worktree.retained, true);
  const diagnosis = await manager.diagnose([A]);
  assert.deepEqual(diagnosis.items[0].worktree.paths, [checkout]);
  const preview = await manager.preview({ action: 'purge', ids: [A] });
  assert.deepEqual(preview.targets[0].worktree.paths, [checkout]);
  assert.equal(cleanupCalls.length >= 1, true);
  const results = await manager.purge([A], 'PURGE', preview.previewToken);
  assert.equal(results[0].ok, true);
  assert.equal(await fs.lstat(checkout).then(() => true, () => false), false, 'the plugin never creates/deletes a worktree');
});

test('config root overrides drive the categorized layout and migration source', async (t) => {
  const home = await makeHome(t);
  const legacy = join(home, 'archived-manager');
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(join(legacy, 'settings.json'), JSON.stringify({ version: 1, trashRetentionDays: 7 }));
  const customState = join(home, 'custom-state');
  const ctx = { get: (name) => (name === 'dshHomePath' ? () => home : undefined) };
  const manager = createManager(ctx, { lockFile: async () => {}, config: { stateRoot: customState } });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete');
  assert.equal(await fs.lstat(join(customState, 'settings.json')).then(() => true, () => false), true);
  assert.deepEqual(await manager.readSettings(), { trashRetentionDays: 7 });
});

test('projection-cache lifecycle identity compares every released header field', () => {
  const header = { version: 4, createdAt: 1700000000000, cwd: '/tmp/proj', isSeeded: false };
  assert.equal(sameLifecycle(header, { ...header }), true);
  for (const field of ['version', 'createdAt', 'cwd', 'isSeeded']) {
    assert.equal(sameLifecycle(header, { ...header, [field]: field === 'isSeeded' ? true : header[field] + 1 }), false, field);
  }
  assert.equal(sameLifecycle(header, undefined), false);
});

test('diagnose reports a free or external lock and never leaks an unexpected internal error', async () => {
  const base = {
    catalog: {
      COLD_TITLE_BUDGET: 1024,
      sessionDirs: async () => new Map(),
      locate: async () => '/tmp/home/sessions/--p--/' + A,
      snapshots: async () => new Map(),
      metadataOf: async () => ({}),
      sessionLogStats: async () => ({ bytes: 0, sizeKnown: true }),
      createWorkspaceLookup: () => () => ({}),
      attachmentStats: async () => ({ bytes: 0, files: 0 }),
    },
    registry: { archivedSet: () => new Set([A]), agentOf: () => undefined, residentSession: async () => false },
    trash: { listRemoved: async () => Object.assign([], { warnings: [] }), getEntry: async () => ({ directory: '/tmp/home/sessions/--p--/' + A }) },
    support: {
      blocked: (code, reason) => ({ code, reason }),
      unfinished: () => false,
      activityOf: async () => true,
      activitiesOf: async () => [],
      lockHolder: async (path) => ({ pid: 4242, name: 'DSH', self: false, path }),
      diskCapability: () => true,
      normalizeDiagnose: (input) => input.map((value) => (typeof value === 'string' ? { id: value } : value)),
    },
    layout: { home: '/tmp/home' },
    syncArchiveTimes: async () => ({}),
  };
  const free = createListing({ ...base, occupancy: { lockStatus: async () => ({ state: 'free', path: '/tmp/lock' }) } });
  const freeReport = await free.diagnose([A]);
  assert.equal(freeReport.items[0].state, 'free');
  const busy = createListing({ ...base, occupancy: { lockStatus: async () => ({ state: 'busy', path: '/tmp/lock' }) } });
  const external = await busy.diagnose([A]);
  assert.equal(external.items[0].state, 'external');
  assert.equal(external.items[0].holder.pid, 4242);
  const broken = createListing({ ...base, occupancy: { lockStatus: async () => { throw new TypeError('home is not defined'); } } });
  const unknown = await broken.diagnose([A]);
  assert.equal(unknown.items[0].state, 'unknown');
  assert.equal(unknown.items[0].lock.reason, undefined, 'unexpected internal messages never reach the UI');
});

test('a sessionPersistence.stat failure is unconfirmed, never missing, and blocks cleanup', async (t) => {
  const f = await fixture(t);
  const dir = join(f.home, 'sessions', '--proj--', A);
  const header = await writeLog(dir);
  f.ctx.get = ((get) => (name) => name === 'sessionPersistence'
    ? {
      async stat() { throw new Error('backend temporarily unavailable'); },
      async list() { return [{ header, location: { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zstd') } }]; },
    }
    : get(name))(f.ctx.get);
  const manager = createManager(f.ctx, { lockFile: async () => {} });
  const report = await manager.list();
  assert.equal(report.items[0].missing, false, 'a stat failure is not "missing"');
  assert.equal(report.items[0].protected, true);
  assert.equal(report.items[0].capabilities.purge.code, 'protected-content');
  assert.equal(report.items[0].capabilities.unarchive.code, 'protected-content');
  const preview = await manager.preview({ action: 'purge', ids: [A] });
  assert.equal(preview.targets.length, 0);
  assert.equal(preview.blocked[0].code, 'protected-content');
  const forget = await manager.forget([A]);
  assert.equal(forget[0].ok, false, 'cleanup cannot clear the registration');
  assert.deepEqual(f.reg.state.archived, [A]);
  assert.equal(await fs.lstat(join(dir, 'session.v4.jsonl.zstd')).then(() => true, () => false), true);
});

test('projection-cache cleanup refuses a header whose id differs from the deletion target', async () => {
  const deleted = [];
  const cache = createProjectionCache({
    ctx: { get: (name) => (name === 'sessionProjections' ? { getProjectionsFromCache: () => ({ values: { title: 't' } }) } : undefined) },
    registry: { agentOf: () => undefined, residentSession: async () => false },
  });
  const result = await cache.cleanup(A, { id: 'session-99999999-9999-4999-8999-999999999999', version: 4, createdAt: 1, cwd: '/tmp', isSeeded: false });
  assert.equal(result.status, 'skipped');
  assert.match(result.warning, /会话头与目标不一致/);
  assert.deepEqual(deleted, []);
});

test('restore after a sessionsRoot change returns a clear migration-required refusal', async (t) => {
  const f = await fixture(t);
  const dir = join(f.home, 'sessions', '--proj--', A);
  const header = await writeLog(dir);
  f.ctx.get = ((get) => (name) => name === 'sessionPersistence'
    ? {
      async stat() { return fs.lstat(join(dir, 'session.v4.jsonl.zstd')).then(() => ({ header, location: { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zstd') } }), () => undefined); },
      async list() { return [{ header, location: { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zstd') } }]; },
    }
    : get(name))(f.ctx.get);
  const first = createManager(f.ctx, { lockFile: async () => {} });
  assert.equal((await first.hide([A]))[0].ok, true);
  const removed = await first.listRemoved();
  assert.equal(removed.length, 1);
  const otherRoot = join(f.home, 'other-sessions');
  await fs.mkdir(otherRoot, { recursive: true });
  const second = createManager(f.ctx, { lockFile: async () => {}, sessionsRoot: otherRoot });
  const preview = await second.preview({ action: 'restore', items: [{ id: A, batch: removed[0].batch }] });
  assert.equal(preview.targets.length, 0);
  assert.equal(preview.blocked[0].code, 'migration-required');
  assert.match(preview.blocked[0].reason, /原会话目录已变化/);
  const results = await second.restore([{ id: A, batch: removed[0].batch }], 'missing-token').catch((error) => [{ ok: false, code: error.code }]);
  assert.equal(results[0].ok, false);
  assert.equal(await fs.lstat(join(f.home, 'data', 'archived-manager', 'trash', removed[0].batch)).then(() => true, () => false), true);
});
