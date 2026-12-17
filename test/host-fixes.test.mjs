import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';

import { createManager } from '../lib/manager.js';
import { createUpdater } from '../lib/updater/job.js';
import { createRoutes } from '../lib/routes.js';
import * as durable from '../lib/platform/durable-write.js';
import { BATCH_RE } from '../lib/contracts/validation.js';
import { describeError, errorReason } from '../lib/contracts/errors.js';
import { allowedOriginHeader, isLoopbackAddress, matchesOriginHost } from '../lib/platform/request-origin.js';

const A = 'session-11111111-1111-4111-8111-111111111111';
const B = 'session-22222222-2222-4222-8222-222222222222';
const C = 'session-33333333-3333-4333-8333-333333333333';
const BATCH = '20261201-0000-a';
const PACKAGE_NAME = 'dsh-archived-manager';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const exists = (path) => fs.lstat(path).then(() => true, () => false);
const readJson = async (path) => JSON.parse(await fs.readFile(path, 'utf8'));

async function makeHome() {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'am-fix-')));
  await fs.mkdir(join(home, 'sessions'), { recursive: true });
  return home;
}

/** Write one valid v4 session directory under `root` (defaults to home/sessions). */
async function writeSession(home, id, { root = join(home, 'sessions'), cwd = '/tmp/proj', origin, createdAt = 1700000000000 } = {}) {
  const dir = join(root, '--proj--', id);
  await fs.mkdir(dir, { recursive: true });
  const header = { type: 'session', version: 4, id, createdAt, isSeeded: false, delegationDepth: 0, cwd, ...(origin ? { origin } : {}) };
  const frames = [zstdCompressSync(JSON.stringify(header) + '\n')];
  frames.push(zstdCompressSync(JSON.stringify({ type: 'session/title', seq: 0, time: createdAt + 1, data: { title: 'Title-' + id.slice(-4) } }) + '\n'));
  await fs.writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(frames));
  await fs.writeFile(join(dir, 'session.lock'), '');
  return dir;
}

function categorizedCtx(home, { archived = [], persistenceRoot, extra = {} } = {}) {
  const state = { archived: [...archived] };
  const entity = {
    id: 'ws-1', path: '/tmp/proj', title: '工作', sessionIds: [...archived],
    async attachSession(id) { entity.sessionIds = [id, ...entity.sessionIds.filter((value) => value !== id)]; },
    async detachSession(id) { entity.sessionIds = entity.sessionIds.filter((value) => value !== id); },
  };
  const registry = {
    get archivedSessionIds() { return state.archived; },
    list: () => [entity],
    async unarchiveSession(id) { state.archived = state.archived.filter((value) => value !== id); },
    async resolveByPath(path) { return path === '/tmp/proj' ? entity : undefined; },
  };
  const snapshots = new Map();
  const persistence = {
    ...(persistenceRoot === undefined ? {} : { root: persistenceRoot, config: { root: persistenceRoot } }),
    async stat(id) {
      const dir = (snapshots.get(id) ?? []).dir;
      if (!dir) return undefined;
      const log = join(dir, 'session.v4.jsonl.zstd');
      return (await exists(log)) ? { header: snapshots.get(id).header, location: { kind: 'jsonl', path: log } } : undefined;
    },
    async list() {
      const items = [];
      for (const [id, snapshot] of snapshots) {
        const log = join(snapshot.dir, 'session.v4.jsonl.zstd');
        if (await exists(log)) items.push({ header: snapshot.header, location: { kind: 'jsonl', path: log } });
      }
      return items;
    },
  };
  const ctx = {
    emit(name, ...args) { (ctx.emitted ??= []).push([name, ...args]); },
    get(name) {
      if (name === 'dshHomePath') return () => home;
      if (name === 'dshPath') return (category, ...segments) => join(home, category, ...segments);
      if (name === 'workspaceRegistry') return registry;
      if (name === 'sessionPersistence') return persistence;
      if (name === 'sessions') return { get: () => undefined };
      if (name === 'agents') return { get: () => undefined };
      if (extra && Object.hasOwn(extra, name)) return extra[name];
      if (name === 'schedule') return extra.schedule;
      return undefined;
    },
  };
  const track = (id, dir, header) => snapshots.set(id, { dir, header });
  return { ctx, state, entity, registry, persistence, snapshots, track, emitted: () => ctx.emitted ?? [] };
}

function trackWritten(home, id, dir, opts = {}) {
  const header = { type: 'session', version: 4, id, createdAt: opts.createdAt ?? 1700000000000, isSeeded: false, delegationDepth: 0, cwd: '/tmp/proj', ...(opts.origin ? { origin: opts.origin } : {}) };
  return { id, dir, header };
}

async function waitUntil(read, predicate, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  throw new Error('condition did not settle');
}

// ---------------------------------------------------------------------------
// H-05 — operator root overrides that name the legacy locations must not delete
// ---------------------------------------------------------------------------

test('H-05: root overrides pointing at the legacy layout keep trash and state documents in place', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const legacy = join(home, 'archived-manager');
  const batchDir = join(legacy, 'trash', BATCH, A);
  await fs.mkdir(batchDir, { recursive: true });
  await fs.writeFile(join(batchDir, 'session.v4.jsonl'), '{}\n');
  const manifest = { version: 1, batch: BATCH, createdAt: 1, entries: [{ id: A, original: join(home, 'sessions', '--proj--', A), dir: A, bytes: 3, movedAt: 1, title: 'x' }] };
  await fs.writeFile(join(legacy, 'trash', BATCH, 'manifest.json'), JSON.stringify(manifest));
  await fs.writeFile(join(legacy, 'settings.json'), JSON.stringify({ version: 1, trashRetentionDays: 30, updatedAt: 1 }));
  await fs.writeFile(join(legacy, 'pending-purges.json'), JSON.stringify({ version: 1, entries: [] }));
  await fs.mkdir(join(legacy, 'update-cache'), { recursive: true });
  await fs.writeFile(join(legacy, 'update-cache', 'release.tgz'), 'cached');

  const { ctx } = categorizedCtx(home);
  const manager = createManager(ctx, {
    lockFile: async () => {},
    trashRoot: join(legacy, 'trash'),
    stateRoot: legacy,
    updateCacheRoot: join(legacy, 'update-cache'),
  });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete', JSON.stringify(manager.migration));
  assert.equal(await exists(join(batchDir, 'session.v4.jsonl')), true, 'trash log must survive an overlapping override');
  assert.equal(await exists(join(legacy, 'trash', BATCH, 'manifest.json')), true);
  assert.equal(await exists(join(legacy, 'settings.json')), true, 'legacy settings must survive');
  assert.equal(await exists(join(legacy, 'pending-purges.json')), true);
  assert.equal(await exists(join(legacy, 'update-cache', 'release.tgz')), true);
  assert.equal((await manager.readSettings()).trashRetentionDays, 30);
  const removed = await manager.listRemoved();
  assert.deepEqual(removed.map((entry) => entry.id), [A], 'the batch stays addressable through the overridden trash root');
});

// ---------------------------------------------------------------------------
// m-02 — batch names are path-free (never `.`/`..`)
// ---------------------------------------------------------------------------

test('m-02: quarantine batch names reject dot segments and leading dots', async () => {
  for (const bad of ['.', '..', '.hidden', '../x', 'a/b', 'a\\b', '']) assert.equal(BATCH_RE.test(bad), false, JSON.stringify(bad));
  for (const good of ['20261201-0000-a', 'legacy-corrupt', 'state-migration', 'a']) assert.equal(BATCH_RE.test(good), true, good);

  const home = await makeHome();
  await fs.mkdir(join(home, 'archived-manager'), { recursive: true });
  await fs.writeFile(join(home, 'archived-manager', 'manifest.json'), JSON.stringify({ version: 1, entries: [] }));
  const { ctx } = categorizedCtx(home);
  const manager = createManager(ctx, { lockFile: async () => {} });
  await manager.ready;
  for (const batch of ['..', '.', '.hidden']) {
    await assert.rejects(() => manager.preview({ action: 'discard', items: [{ id: A, batch }] }), (error) => error.code === 'invalid', batch);
    await assert.rejects(() => manager.restore([{ id: A, batch }]), (error) => error.code === 'invalid', batch);
    await assert.rejects(() => manager.diagnose([{ id: A, batch }]), (error) => error.code === 'invalid', batch);
  }
  await fs.rm(home, { recursive: true, force: true });
});

test('m-02: migration leaves a legacy batch with an unaddressable name in the legacy root', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const legacy = join(home, 'archived-manager');
  const weird = 'bad name';
  const dir = join(legacy, 'trash', weird, A);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, 'session.v4.jsonl'), '{}\n');
  await fs.writeFile(join(legacy, 'trash', weird, 'manifest.json'), JSON.stringify({ version: 1, batch: weird, createdAt: 1, entries: [{ id: A, original: join(home, 'sessions', '--proj--', A), dir: A, bytes: 3, movedAt: 1, title: 'x' }] }));
  const manager = createManager(categorizedCtx(home).ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete');
  assert.equal(await exists(join(legacy, 'trash', weird, 'manifest.json')), true, 'unaddressable batch stays in the legacy root');
  assert.equal(await exists(join(home, 'data', 'archived-manager', 'trash', weird)), false);
  assert.ok(manager.migration.warnings.some((warning) => warning.name === weird));
});

// ---------------------------------------------------------------------------
// H-04 / H-08 — read-only migration refuses legacy writes; recovery replans
// ---------------------------------------------------------------------------

test('H-04: a migration needing review blocks pending/trash/settings/updater writes and keeps corrupt legacy documents', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const legacy = join(home, 'archived-manager');
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(join(legacy, 'settings.json'), JSON.stringify({ version: 1, trashRetentionDays: 30, updatedAt: 1 }));
  await writeSession(home, A);
  const { ctx, track } = categorizedCtx(home, { archived: [A] });
  track(A, join(home, 'sessions', '--proj--', A), trackWritten(home, A, '').header);
  const writers = join(home, 'state', 'archived-manager', '.writers');
  await fs.mkdir(writers, { recursive: true });
  let manager, updater;
  await durable.withFileLock(join(writers, 'migration'), async () => {
    manager = createManager(ctx, { lockFile: async () => {}, migrationLockWaitMs: 150 });
    await manager.ready;
    updater = createUpdater({
      home, pluginManager: { listBundles: async () => [], removeBundle: async () => {}, installBundle: async () => {}, setBundleEnabled: async () => {} }, webServer: { getOrigin: () => 'http://127.0.0.1:4444', register: () => () => {} },
      runtimeVersion: '0.5.0', getLayout: () => manager.layout, ready: manager.ready, isReadOnly: () => manager.stateMode === 'readonly',
      fetchImpl: async () => { throw new Error('network must not be reached'); }, enterUpdate: async (fn) => fn(),
    });
  });
  assert.equal(manager.migration.status, 'readonly');
  assert.match(manager.migration.warnings[0].reason, /另一个进程正在迁移/);
  assert.equal(manager.stateMode, 'readonly');
  await assert.rejects(() => manager.addPending([{ id: A, scope: 'archived', title: 'x' }], { code: 'occupied', message: 'busy' }), { code: 'migration-required' });
  await assert.rejects(() => manager.hide([A]), { code: 'migration-required' });
  await assert.rejects(() => manager.saveSettings({ trashRetentionDays: 7 }), { code: 'migration-required' });
  await assert.rejects(() => manager.sweepTrash(), { code: 'migration-required' });
  assert.equal(await exists(join(legacy, 'pending-purges.json')), false, 'no pending journal may be written while read-only');
  // Corrupt legacy documents are reported, not moved away from the journal's source.
  await fs.writeFile(join(legacy, 'settings.json'), '{ broken');
  assert.deepEqual(await manager.readSettings(), { trashRetentionDays: 0 });
  assert.equal(await exists(join(legacy, 'settings.json')), true);
  await fs.writeFile(join(legacy, 'pending-purges.json'), '{ broken');
  assert.deepEqual(await manager.pending(), []);
  assert.equal(await exists(join(legacy, 'pending-purges.json')), true, 'a corrupt pending journal is not moved while read-only');
  await fs.writeFile(join(legacy, 'archive-times.json'), '{ broken');
  const listed = await manager.list();
  assert.equal(listed.items[0].missing, false);
  assert.equal(await exists(join(legacy, 'archive-times.json')), true, 'a corrupt ledger is not moved or overwritten while read-only');
  assert.equal((await fs.readdir(legacy)).some((name) => name.startsWith('archive-times.json.corrupt-')), false);
  const status = await updater.status();
  assert.equal(status.canUpdate, false);
  assert.match(status.capabilityReason, /迁移/);
  await assert.rejects(() => updater.prepare({ releaseId: 1, version: '0.9.9' }), { code: 'migration-required' });
  assert.equal(await exists(join(legacy, 'update-state.json')), false, 'updater status/prepare must not write legacy state');
  updater.closeSurvivors();
  globalThis[Symbol.for('dsh-archived-manager.update-jobs.v1')]?.delete(`${home}\0http://127.0.0.1:4444`);
});

test('H-04: resuming a migration replans a state document changed while the migration was incomplete', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const legacy = join(home, 'archived-manager');
  const stateDir = join(home, 'state', 'archived-manager');
  await fs.mkdir(legacy, { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });
  const oldValue = { version: 1, entries: [] };
  const oldText = JSON.stringify(oldValue);
  await fs.writeFile(join(legacy, 'pending-purges.json'), oldText);
  const digest = sha256(JSON.stringify(oldValue));
  const journal = {
    schema: 1, status: 'moving', from: legacy, to: stateDir, at: new Date().toISOString(), counts: { items: 1, batches: 0 },
    items: [{ kind: 'document', name: 'pending-purges.json', from: join(legacy, 'pending-purges.json'), to: join(stateDir, 'pending-purges.json'), expectedDigest: digest, state: 'pending' }],
  };
  await fs.writeFile(join(stateDir, 'state-migration.json'), JSON.stringify(journal, null, 2));
  const changed = { version: 1, entries: [{ id: A, scope: 'archived', title: 'recorded while interrupted', at: 1 }] };
  await fs.writeFile(join(legacy, 'pending-purges.json'), JSON.stringify(changed));
  const manager = createManager(categorizedCtx(home).ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete', JSON.stringify(manager.migration));
  assert.deepEqual(await readJson(join(stateDir, 'pending-purges.json')), changed, 'the newest source content is migrated');
  assert.equal(await exists(join(legacy, 'pending-purges.json')), false);
  assert.equal((await manager.pending()).length, 1);
  const again = createManager(categorizedCtx(home).ctx, { lockFile: async () => {} });
  await again.ready;
  assert.equal(again.migration.status, 'complete');
});

test('H-04/m-08: a crash after source unlink resumes silently once the target verifies', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const legacy = join(home, 'archived-manager');
  const stateDir = join(home, 'state', 'archived-manager');
  await fs.mkdir(legacy, { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });
  const value = { version: 1, trashRetentionDays: 30, updatedAt: 1 };
  const target = join(stateDir, 'settings.json');
  await fs.writeFile(target, JSON.stringify(value, null, 2));
  const journal = {
    schema: 1, status: 'moving', from: legacy, to: stateDir, at: new Date().toISOString(), counts: { items: 1, batches: 0 },
    items: [{ kind: 'document', name: 'settings.json', from: join(legacy, 'settings.json'), to: target, expectedDigest: sha256(JSON.stringify(value)), state: 'pending' }],
  };
  await fs.writeFile(join(stateDir, 'state-migration.json'), JSON.stringify(journal, null, 2));
  const manager = createManager(categorizedCtx(home).ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete', JSON.stringify(manager.migration));
  assert.deepEqual(manager.migration.warnings, [], 'no spurious leftover-cleanup warning');
  assert.deepEqual(await manager.readSettings(), { trashRetentionDays: 30 });
});

// ---------------------------------------------------------------------------
// H-06 / H-07 — writer lock takeover: claim protocol and stale malformed locks
// ---------------------------------------------------------------------------

test('H-06: two contenders taking over one dead lock never enter the critical section together', async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'am-lock-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const target = join(home, 'state.json');
  const lockPath = `${target}.lock`;
  await fs.writeFile(lockPath, '2147483646\n'); // exited holder
  const originalRead = fs.readFile;
  let initial = 0;
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  fs.readFile = async (path, ...args) => {
    if (path === lockPath && initial < 2) {
      initial += 1;
      const content = await originalRead(path, ...args);
      if (initial === 2) release();
      await barrier;
      return content;
    }
    return originalRead(path, ...args);
  };
  try {
    let active = 0, maxActive = 0;
    const contender = (name) => durable.withFileLock(target, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => { setTimeout(resolve, 60); });
      active -= 1;
      return name;
    }, { waitMs: 4000 });
    const results = await Promise.allSettled([contender('A'), contender('B')]);
    assert.deepEqual(results.map((entry) => entry.status), ['fulfilled', 'fulfilled']);
    assert.equal(maxActive, 1, 'claim protocol must keep the critical section exclusive');
  } finally {
    fs.readFile = originalRead;
  }
});

test('H-07: stale empty/partial lock records are taken over; fresh ones are waited for', async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'am-lock2-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const target = join(home, 'state.json');
  const lockPath = `${target}.lock`;

  await fs.writeFile(lockPath, '');
  const old = new Date(Date.now() - 60_000);
  await fs.utimes(lockPath, old, old);
  const value = await durable.withFileLock(target, async () => 'stale-taken', { waitMs: 2000 });
  assert.equal(value, 'stale-taken');
  assert.equal(await exists(lockPath), false);

  await fs.writeFile(lockPath, 'partial');
  await assert.rejects(() => durable.withFileLock(target, async () => 'never', { waitMs: 120 }), (error) => error.code === 'migration-busy' && error.lockPath === lockPath);
  assert.equal(await exists(lockPath), true, 'a fresh malformed record is never stolen');
  await fs.rm(lockPath, { force: true });
});

test('m-04: a non-regular/oversized archive-time ledger is quarantined and rebuilt; listing still succeeds', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  // First boot completes the migration with no legacy state.
  const first = createManager(categorizedCtx(home).ctx, { lockFile: async () => {} });
  await first.ready;
  assert.equal(first.migration.status, 'complete');
  // Make the target ledger a symlink: readRaw refuses non-regular documents and
  // the manager quarantines it instead of reading its target.
  const ledger = join(home, 'state', 'archived-manager', 'archive-times.json');
  await fs.writeFile(join(home, 'elsewhere.json'), '{}');
  await fs.rm(ledger, { force: true });
  await fs.symlink(join(home, 'elsewhere.json'), ledger);
  const manager = createManager(categorizedCtx(home).ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete');
  const report = await manager.list();
  assert.equal(report.items.length, 0);
  const backups = await fs.readdir(join(home, 'backup', 'archived-manager'));
  assert.ok(backups.some((name) => name.startsWith('archive-times.corrupt-')));
  assert.equal(await exists(join(home, 'elsewhere.json')), true, 'the symlink target is untouched');
  assert.equal(await exists(ledger), true, 'a fresh regular ledger is written');
  assert.equal((await fs.lstat(ledger)).isSymbolicLink(), false);
});

test('m-09: a legacy batch whose manifest has an invalid session id stays in the legacy root with a warning', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const legacy = join(home, 'archived-manager');
  const dir = join(legacy, 'trash', BATCH, 'wrong-id-dir');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, 'session.v4.jsonl'), '{}\n');
  await fs.writeFile(join(legacy, 'trash', BATCH, 'manifest.json'), JSON.stringify({ version: 1, batch: BATCH, createdAt: 1, entries: [{ id: 'not-a-uuid-session', dir: 'wrong-id-dir', bytes: 3, movedAt: 1, title: 'x' }] }));
  const manager = createManager(categorizedCtx(home).ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete');
  assert.equal(await exists(join(legacy, 'trash', BATCH, 'manifest.json')), true, 'read-side-invalid batch is not moved');
  assert.equal(await exists(join(home, 'data', 'archived-manager', 'trash', BATCH)), false);
  assert.ok(manager.migration.warnings.some((warning) => warning.name === BATCH && /invalid session id/.test(warning.reason)));
  const removed = await manager.listRemoved();
  assert.equal(removed.length, 0);
  assert.ok(removed.warnings.some((warning) => warning.batch === BATCH));
});

test('m-10: an oversized pending journal is quarantined into backup and reported', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const legacy = join(home, 'archived-manager');
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(join(legacy, 'pending-purges.json'), Buffer.alloc(8 * 1024 * 1024 + 32, 0x20));
  const manager = createManager(categorizedCtx(home).ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.deepEqual(await manager.pending(), []);
  assert.equal(await exists(join(legacy, 'pending-purges.json')), false);
  const backups = await fs.readdir(join(home, 'backup', 'archived-manager'));
  assert.ok(backups.some((name) => name.startsWith('pending-purges.corrupt-')), JSON.stringify(backups));
});

test('m-18: repair of a purging entry clears the projection cache using the recorded header', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = await writeSession(home, A);
  const header = trackWritten(home, A, dir).header;
  let deleted;
  const projections = {
    getProjectionsFromCache(candidate) {
      return candidate?.id === A && candidate.createdAt === header.createdAt ? { rows: { title: { val: 'x' } } } : undefined;
    },
  };
  const storageDomain = {
    get(name) {
      if (name !== 'session_projcache') return undefined;
      return { table: () => ({ async delete(id) { deleted = id; return true; } }) };
    },
  };
  const { ctx, track } = categorizedCtx(home, { archived: [A], extra: { sessionProjections: projections, storageDomain } });
  track(A, dir, header);
  const manager = createManager(ctx, { lockFile: async () => {} });
  assert.equal((await manager.hide([A]))[0].ok, true);
  const removed = await manager.listRemoved();
  const manifestPath = join(manager.trashRoot, removed[0].batch, 'manifest.json');
  const manifest = await readJson(manifestPath);
  manifest.entries[0].phase = 'purging';
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  // Simulate the crash window: logs already gone, manifest still lists the entry.
  await fs.rm(join(manager.trashRoot, removed[0].batch, A), { recursive: true, force: true });
  const [repaired] = await manager.repair([{ id: A, batch: removed[0].batch }]);
  assert.equal(repaired.ok, true, JSON.stringify(repaired));
  assert.equal(repaired.removed, true);
  assert.equal(repaired.projectionCache, 'cleaned', JSON.stringify(repaired));
  assert.equal(deleted, A);
});

test('n-04: an inherited worktree creation (owned:false) is not reported as a retained checkout', async () => {
  const { createWorktreeObserver } = await import('../lib/sessions/worktrees.js');
  const header = { id: A, createdAt: 1 };
  const make = (creations) => createWorktreeObserver({
    ctx: { get(name) { return name === 'sessionProjections' ? { getProjectionsFromCache: () => ({ values: { worktree: creations } }) } : undefined; } },
    support: { latestLog: () => ({ header }) },
  });
  const inherited = await make([{ owned: false, worktree: { path: '/tmp/parent-wt' } }]).observeHeader(header);
  assert.equal(inherited, undefined);
  const owned = await make([{ owned: true, worktree: { path: '/tmp/own-wt' } }]).observeHeader(header);
  assert.deepEqual(owned, { retained: true, paths: ['/tmp/own-wt'] });
});

// ---------------------------------------------------------------------------
// m-01 — removed notifications cover partial/repair paths and skip subagents
// ---------------------------------------------------------------------------

test('m-01: partial hide and its repair notify clients, and subagent sessions are left out', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await writeSession(home, A);
  await writeSession(home, B);
  const { ctx, state, registry, track } = categorizedCtx(home, { archived: [A, B] });
  track(A, join(home, 'sessions', '--proj--', A), trackWritten(home, A, '').header);
  track(B, join(home, 'sessions', '--proj--', B), trackWritten(home, B, '').header);
  const originalUnarchive = registry.unarchiveSession;
  let failOnce = true;
  registry.unarchiveSession = async (id) => {
    if (failOnce) { failOnce = false; throw new Error('registry write failed'); }
    return originalUnarchive(id);
  };
  const manager = createManager(ctx, { lockFile: async () => {} });
  const [partial] = await manager.hide([A]);
  assert.equal(partial.ok, false);
  assert.equal(partial.logsMoved, true, JSON.stringify(partial));
  assert.ok(ctx.emitted.some(([name, id]) => name === 'api-session/removed' && id === A), 'a moved log must notify even when the result is partial');
  const removed = await manager.listRemoved();
  const [repaired] = await manager.repair([{ id: A, batch: removed[0].batch }]);
  assert.equal(repaired.ok, true);
  assert.equal(repaired.removed, true);
  assert.equal(ctx.emitted.length, 2, 'hide partial emitted once and repair emitted once');
  assert.deepEqual(ctx.emitted.map(([, id]) => id), [A, A]);
  assert.deepEqual(state.archived, [B]);
  await fs.rm(home, { recursive: true, force: true });
});

test('m-01: a purged subagent session emits no removed event; a normal purge does', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dirA = await writeSession(home, A, { origin: 'subagent' });
  const dirB = await writeSession(home, B);
  const { ctx, track } = categorizedCtx(home, { archived: [A, B] });
  track(A, dirA, trackWritten(home, A, dirA, { origin: 'subagent' }).header);
  track(B, dirB, trackWritten(home, B, dirB).header);
  const manager = createManager(ctx, { lockFile: async () => {} });
  const review = await manager.preview({ action: 'purge', ids: [A, B] });
  const results = await manager.purge([A, B], 'PURGE', review.previewToken);
  assert.deepEqual(results.map((result) => result.ok), [true, true]);
  const ids = ctx.emitted.filter(([name]) => name === 'api-session/removed').map(([, id]) => id);
  assert.deepEqual(ids, [B], 'the DSH client treats removed-for-subagent as a status, so it is skipped');
});

test('m-01: retention sweeps notify through sweepTrash and saveSettings', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await writeSession(home, A);
  await writeSession(home, B);
  const { ctx, track } = categorizedCtx(home, { archived: [A, B] });
  track(A, join(home, 'sessions', '--proj--', A), trackWritten(home, A, '').header);
  track(B, join(home, 'sessions', '--proj--', B), trackWritten(home, B, '').header);
  const manager = createManager(ctx, { lockFile: async () => {} });
  await manager.hide([A, B]);
  const age = async (id) => {
    const entries = await manager.listRemoved();
    const entry = entries.find((value) => value.id === id);
    const manifestPath = join(manager.trashRoot, entry.batch, 'manifest.json');
    const manifest = await readJson(manifestPath);
    manifest.entries = manifest.entries.map((value) => (value.id === id ? { ...value, movedAt: Date.now() - 40 * 24 * 60 * 60 * 1000 } : value));
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
  };
  const count = (id) => ctx.emitted.filter(([name, value]) => name === 'api-session/removed' && value === id).length;
  // Save the 30-day policy while nothing is expired yet, then age A and sweep.
  const initial = await manager.preview({ action: 'retention', trashRetentionDays: 30 });
  assert.equal(initial.targets.length, 0);
  await manager.saveSettings({ trashRetentionDays: 30, items: [], previewToken: initial.previewToken });
  await age(A);
  const beforeSweep = count(A);
  const direct = await manager.sweepTrash();
  assert.equal(direct.removed, 1, JSON.stringify(direct));
  assert.equal(count(A), beforeSweep + 1, 'the sweep wrapper notifies clients');
  // Now B expires; saving settings with the acknowledged preview sweeps and notifies too.
  await age(B);
  const retention = await manager.preview({ action: 'retention', trashRetentionDays: 30 });
  const bTarget = retention.targets.find((target) => target.id === B);
  assert.ok(bTarget, JSON.stringify(retention));
  const beforeSave = count(B);
  const saved = await manager.saveSettings({ trashRetentionDays: 30, items: [bTarget], previewToken: retention.previewToken });
  assert.equal(saved.swept.removed, 1, JSON.stringify(saved.swept));
  assert.equal(count(B), beforeSave + 1, 'saveSettings retention sweep notifies clients');
});

// ---------------------------------------------------------------------------
// H-01 — restore uses the host-resolved session root
// ---------------------------------------------------------------------------

test('H-01: a session under a custom root inside the home can be hidden and restored', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const customRoot = join(home, 'custom-sessions');
  const dir = await writeSession(home, A, { root: customRoot });
  const { ctx, track } = categorizedCtx(home, { archived: [A], persistenceRoot: customRoot });
  track(A, dir, trackWritten(home, A, dir).header);
  const manager = createManager(ctx, { lockFile: async () => {} });
  assert.equal((await manager.list()).items[0].missing, false);
  const [hidden] = await manager.hide([A]);
  assert.equal(hidden.ok, true, JSON.stringify(hidden));
  const removed = await manager.listRemoved();
  const preview = await manager.preview({ action: 'restore', items: [{ id: A, batch: removed[0].batch }] });
  assert.equal(preview.targets.length, 1, JSON.stringify(preview.blocked));
  const [restored] = await manager.restore([{ id: A, batch: removed[0].batch }], preview.previewToken);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.restored, true);
  assert.equal(await exists(join(dir, 'session.v4.jsonl.zstd')), true, 'log returns to the custom root');
});

test('H-01: a session under a custom root outside the home works through list/hide/restore', async (t) => {
  const home = await makeHome();
  const outside = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'am-outside-')));
  t.after(() => Promise.all([fs.rm(home, { recursive: true, force: true }), fs.rm(outside, { recursive: true, force: true })]));
  const dir = await writeSession(home, A, { root: outside });
  const { ctx, track } = categorizedCtx(home, { archived: [A], persistenceRoot: outside });
  track(A, dir, trackWritten(home, A, dir).header);
  const manager = createManager(ctx, { lockFile: async () => {} });
  const report = await manager.list();
  assert.equal(report.items[0].protected, undefined, JSON.stringify(report.items[0]));
  assert.equal(report.items[0].missing, false);
  const [hidden] = await manager.hide([A]);
  assert.equal(hidden.ok, true, JSON.stringify(hidden));
  const removed = await manager.listRemoved();
  const [restored] = await manager.restore([{ id: A, batch: removed[0].batch }]);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(await exists(join(dir, 'session.v4.jsonl.zstd')), true);
});

test('H-01: a changed host session root refuses restore at preview and keeps the trash entry', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = await writeSession(home, A);
  const firstCtx = categorizedCtx(home, { archived: [A], persistenceRoot: join(home, 'sessions') });
  firstCtx.track(A, dir, trackWritten(home, A, dir).header);
  const first = createManager(firstCtx.ctx, { lockFile: async () => {} });
  assert.equal((await first.hide([A]))[0].ok, true);
  const removed = await first.listRemoved();

  const otherRoot = join(home, 'other-sessions');
  await fs.mkdir(otherRoot, { recursive: true });
  const second = createManager(categorizedCtx(home, { archived: [], persistenceRoot: otherRoot }).ctx, { lockFile: async () => {} });
  const preview = await second.preview({ action: 'restore', items: [{ id: A, batch: removed[0].batch }] });
  assert.equal(preview.targets.length, 0);
  assert.equal(preview.blocked[0].code, 'migration-required');
  assert.match(preview.blocked[0].reason, /原会话目录已变化/);
  const results = await second.restore([{ id: A, batch: removed[0].batch }], 'token').catch((error) => [{ ok: false, code: error.code }]);
  assert.equal(results[0].ok, false);
  assert.equal(await exists(join(home, 'data', 'archived-manager', 'trash', removed[0].batch)), true);
  assert.equal(await exists(join(home, 'sessions', '--proj--', A, 'session.v4.jsonl.zstd')), false);
});

test('H-01: an older manifest with a stale originRoot still restores from the real root', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const customRoot = join(home, 'custom-sessions');
  const dir = await writeSession(home, A, { root: customRoot });
  const { ctx, track } = categorizedCtx(home, { archived: [A], persistenceRoot: customRoot });
  track(A, dir, trackWritten(home, A, dir).header);
  const manager = createManager(ctx, { lockFile: async () => {} });
  assert.equal((await manager.hide([A]))[0].ok, true);
  const removed = await manager.listRemoved();
  const manifestPath = join(manager.trashRoot, removed[0].batch, 'manifest.json');
  const manifest = await readJson(manifestPath);
  manifest.entries[0].originRoot = join(home, 'sessions'); // the old, wrong layout root
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const [restored] = await manager.restore([{ id: A, batch: removed[0].batch }]);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(await exists(join(dir, 'session.v4.jsonl.zstd')), true);
});

// ---------------------------------------------------------------------------
// m-03 / m-12 / n-05
// ---------------------------------------------------------------------------

test('m-03: the cold-title budget charges the log size, not the whole allowance', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const ids = [];
  for (let i = 0; i < 12; i += 1) {
    const id = `session-${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`;
    ids.push(id);
    await writeSession(home, id);
  }
  const { ctx, track } = categorizedCtx(home, { archived: ids });
  for (const id of ids) track(id, join(home, 'sessions', '--proj--', id), trackWritten(home, id, '').header);
  const manager = createManager(ctx, { lockFile: async () => {} });
  const report = await manager.list();
  assert.equal(report.items.filter((item) => item.title.startsWith('Title-')).length, 12, JSON.stringify(report.items.map((item) => item.title)));
});

test('m-12: a malformed archived id never becomes a projection-cache file path', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true });
  const secret = join(home, 'storages', 'secret.json');
  await fs.writeFile(secret, JSON.stringify({ record: { rows: { title: { val: 'LEAKED' } } } }));
  const { ctx } = categorizedCtx(home, { archived: ['../../secret'] });
  const manager = createManager(ctx, { lockFile: async () => {} });
  const report = await manager.list();
  assert.equal(report.items[0].title, '../../secret');
  assert.notEqual(report.items[0].title, 'LEAKED');
});

test('n-05: filesystem failures map to friendly codes without raw paths', () => {
  const raw = Object.assign(new Error("EACCES: permission denied, open '/Users/secret/path'"), { code: 'EACCES' });
  assert.deepEqual(describeError(raw), { code: 'permission-denied', message: '没有访问该文件或目录的权限。' });
  assert.equal(errorReason(raw), '没有访问该文件或目录的权限。');
  assert.equal(errorReason(new Error('internal secret detail')), undefined);
  assert.deepEqual(describeError(new Error('internal secret detail')), { code: 'storage', message: '操作未能完成，请核对当前状态后重试。' });
});

// ---------------------------------------------------------------------------
// m-11 / m-13 — HTTP body handling and loopback authority aliases
// ---------------------------------------------------------------------------

test('m-13: loopback authority helpers accept localhost/127/8 and reject foreign origins', () => {
  const origin = 'http://127.0.0.1:4545';
  assert.equal(matchesOriginHost(origin, '127.0.0.1:4545'), true);
  assert.equal(matchesOriginHost(origin, 'localhost:4545'), true);
  assert.equal(matchesOriginHost(origin, '[::1]:4545'), true);
  assert.equal(matchesOriginHost(origin, 'localhost:9999'), false);
  assert.equal(matchesOriginHost(origin, 'attacker.example:4545'), false);
  assert.equal(allowedOriginHeader(origin, 'localhost:4545', 'http://localhost:4545'), true);
  assert.equal(allowedOriginHeader(origin, 'localhost:4545', 'http://127.0.0.1:4545'), false);
  assert.equal(allowedOriginHeader(origin, '127.0.0.1:4545', 'http://evil.example'), false);
  assert.equal(allowedOriginHeader(origin, '127.0.0.1:4545', 'https://127.0.0.1:4545'), false);
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('127.0.0.2'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('192.168.1.2'), false);
});

test('m-11: real HTTP rejects oversized and non-object bodies with 400 and accepts localhost same-origin', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await writeSession(home, A);
  const { ctx, track } = categorizedCtx(home, { archived: [A] });
  track(A, join(home, 'sessions', '--proj--', A), trackWritten(home, A, '').header);
  const table = new Map();
  let origin;
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://x');
    const route = table.get(pathname);
    if (!route) { response.writeHead(404); response.end(); return; }
    try { await route.handler(request, response); }
    catch (error) { if (!response.headersSent) response.writeHead(500); response.end(String(error)); }
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }));
  const port = server.address().port;
  origin = `http://127.0.0.1:${port}`;
  for (const route of createRoutes(ctx, { webServer: { getOrigin: () => origin, register: () => () => {} }, lockFile: async () => {} })) table.set(route.path, route);

  const call = async (path, { method = 'POST', headers = {}, body } = {}) => {
    const response = await fetch(origin + path, {
      method,
      headers: { origin, host: `127.0.0.1:${port}`, 'x-archived-manager': '1', 'content-type': 'application/json', ...headers },
      body,
    });
    let payload;
    try { payload = await response.json(); } catch { payload = undefined; }
    return { status: response.status, payload };
  };
  const oversize = await call('/archived-manager/hide', { body: JSON.stringify({ ids: [A], pad: 'x'.repeat(70 * 1024) }) });
  assert.equal(oversize.status, 400, JSON.stringify(oversize));
  assert.equal(oversize.payload.code, 'invalid');
  for (const path of ['/archived-manager/hide', '/archived-manager/repair', '/archived-manager/purge', '/archived-manager/settings/save', '/archived-manager/pending/add']) {
    const response = await call(path, { body: 'null' });
    assert.equal(response.status, 400, `${path}: ${JSON.stringify(response)}`);
    assert.equal(response.payload.code, 'invalid');
  }
  const badPending = await call('/archived-manager/pending/forget', { body: JSON.stringify({ items: [null] }) });
  assert.equal(badPending.status, 400, JSON.stringify(badPending));
  assert.equal(badPending.payload.code, 'invalid');

  // Host localhost on the same port is a loopback alias DSH accepts; a matching
  // Origin is required for browser requests.
  const rawGet = (headers) => new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path: '/archived-manager/list', method: 'GET', headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(await rawGet({ host: `localhost:${port}`, origin: `http://localhost:${port}` }), 200, 'localhost same-origin list must be accepted');
  assert.equal(await rawGet({ host: `localhost:${port}`, origin }), 403, 'localhost Host with a 127.0.0.1 Origin is cross-origin');
  assert.equal(await rawGet({ host: `attacker.example:${port}`, origin: `http://attacker.example:${port}` }), 403);
  assert.equal(await rawGet({ host: `127.0.0.1:${port}`, origin: 'http://evil.example' }), 403);
});

// ---------------------------------------------------------------------------
// m-05 / m-06 — updater state recovery and migration readiness
// ---------------------------------------------------------------------------

test('m-05: a corrupt update-state document is quarantined and the updater recovers without a restart', async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'am-upd-fix-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const stateDir = join(home, 'state', 'archived-manager');
  await fs.mkdir(stateDir, { recursive: true });
  const stateFile = join(stateDir, 'update-state.json');
  await fs.writeFile(stateFile, '{"schema":1, "receipt": ');
  const webServer = { getOrigin: () => 'http://127.0.0.1:4567', register: () => () => {} };
  const pluginManager = { listBundles: async () => [] };
  const layout = { updateStatePath: stateFile, backupDir: join(home, 'backup', 'archived-manager') };
  const updater = createUpdater({ home, pluginManager, webServer, runtimeVersion: '0.5.0', getLayout: () => layout, enterUpdate: async (fn) => fn() });
  const status = await updater.status();
  assert.match(status.notice ?? '', /隔离到备份/);
  assert.equal(await exists(stateFile), false);
  const backups = await fs.readdir(layout.backupDir);
  assert.ok(backups.some((name) => name.startsWith('update-state.corrupt-')));
  updater.closeSurvivors();
  globalThis[Symbol.for('dsh-archived-manager.update-jobs.v1')]?.delete(`${home}\0http://127.0.0.1:4567`);
});

test('m-05/m-06: an unquarantinable state recovers once removed, and status waits for migration', async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'am-upd-fix2-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const stateDir = join(home, 'state', 'archived-manager');
  await fs.mkdir(stateDir, { recursive: true });
  const stateFile = join(stateDir, 'update-state.json');
  await fs.writeFile(stateFile, 'not json');
  const blocker = join(home, 'not-a-directory');
  await fs.writeFile(blocker, 'file');
  const layout = { updateStatePath: stateFile, backupDir: blocker };
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const updater = createUpdater({
    home, pluginManager: { listBundles: async () => [] }, webServer: { getOrigin: () => 'http://127.0.0.1:4568', register: () => () => {} },
    runtimeVersion: '0.5.0', getLayout: () => layout, ready, enterUpdate: async (fn) => fn(),
  });
  let settled = false;
  const pending = updater.status().then((value) => { settled = true; return value; });
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  assert.equal(settled, false, 'status must wait for the migration/boot promise');
  resolveReady();
  const blocked = await pending;
  assert.equal(blocked.canUpdate, false);
  assert.match(blocked.capabilityReason, /无法读取上次更新记录/);
  assert.equal(await exists(stateFile), true, 'unquarantinable state stays in place');
  await fs.rm(stateFile, { force: true });
  const recovered = await updater.status();
  assert.equal(recovered.capabilityReason?.includes('无法读取上次更新记录') ?? false, false, 'removing the bad file lets the same updater instance reload');
  updater.closeSurvivors();
  globalThis[Symbol.for('dsh-archived-manager.update-jobs.v1')]?.delete(`${home}\0http://127.0.0.1:4568`);
});

// ---------------------------------------------------------------------------
// H-03 — cross-process locks on the pending journal and trash manifests
// ---------------------------------------------------------------------------

test('H-03: concurrent processes appending pending records keep every record', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const worker = join(home, 'pending-worker.mjs');
  await fs.writeFile(worker, `
import { createPendingJournal } from ${JSON.stringify(new URL('../lib/state/pending.js', import.meta.url).href)};
import * as durable from ${JSON.stringify(new URL('../lib/platform/durable-write.js', import.meta.url).href)};
import { assertDirectory } from ${JSON.stringify(new URL('../lib/sessions/inspection.js', import.meta.url).href)};
import { join } from 'node:path';
const home = process.argv[2]; const index = Number(process.argv[3]);
const id = 'session-' + String(index).padStart(8, '0') + '-1111-4111-8111-111111111111';
const layout = { home, pendingPath: join(home, 'state', 'archived-manager', 'pending-purges.json') };
const journal = createPendingJournal({ layout, durable, assertDirectory });
await journal.add([{ id, scope: 'archived', title: 'x' + index }], { code: 'occupied', message: 'busy' });
`);
  const total = 8;
  await Promise.all(Array.from({ length: total }, (_, index) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, home, String(index)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${index} failed: ${stderr}`))));
  })));
  const entries = await readJson(join(home, 'state', 'archived-manager', 'pending-purges.json'));
  assert.equal(entries.entries.length, total, 'locked read-modify-write must not drop concurrent records');
});

test('H-03: concurrent discards on one quarantine batch stay consistent', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await writeSession(home, A);
  await writeSession(home, B);
  const { ctx, track } = categorizedCtx(home, { archived: [A, B] });
  track(A, join(home, 'sessions', '--proj--', A), trackWritten(home, A, '').header);
  track(B, join(home, 'sessions', '--proj--', B), trackWritten(home, B, '').header);
  const manager = createManager(ctx, { lockFile: async () => {} });
  await manager.hide([A, B]);
  const removed = await manager.listRemoved();
  const batch = removed[0].batch;
  assert.equal(removed.length, 2);

  const worker = join(home, 'trash-worker.mjs');
  await fs.writeFile(worker, `
import { promises as fs } from 'node:fs';
import { createManager } from ${JSON.stringify(new URL('../lib/manager.js', import.meta.url).href)};
const home = process.argv[2]; const batch = process.argv[3]; const id = process.argv[4]; const startAt = Number(process.argv[5]);
const originalRename = fs.rename;
fs.rename = async (from, to, ...rest) => {
  if (String(to).endsWith('manifest.json')) await new Promise((resolve) => { setTimeout(resolve, 120); });
  return originalRename(from, to, ...rest);
};
const ctx = { get(name) {
  if (name === 'dshHomePath') return () => home;
  if (name === 'workspaceRegistry') return { get archivedSessionIds() { return []; }, list: () => [], async unarchiveSession() {} };
  if (name === 'sessionPersistence') return { list: async () => [] };
  return undefined;
} };
const manager = createManager(ctx, { lockFile: async () => {} });
await manager.ready;
const preview = await manager.preview({ action: 'discard', items: [{ id, batch }] });
while (Date.now() < startAt) await new Promise((resolve) => { setTimeout(resolve, 5); });
let results;
try { results = await manager.discard([{ id, batch }], 'DISCARD', preview.previewToken); }
catch (error) { results = [{ id, ok: false, code: error.code || 'error' }]; }
process.stdout.write(JSON.stringify(results));
`);
  const startAt = Date.now() + 250;
  const runWorker = (id) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, home, batch, id, String(startAt)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`worker failed: ${stderr}`));
      try { resolve(JSON.parse(stdout || '[]')); } catch { reject(new Error(`bad worker output: ${stdout}`)); }
    });
  });
  const results = (await Promise.all([runWorker(A), runWorker(B)])).flat();
  const okIds = new Set(results.filter((result) => result.ok).map((result) => result.id));
  // Every batch entry that remains in the manifest must have its directory, and
  // every deleted log must be gone from both the manifest and the trash.
  const remaining = await manager.listRemoved();
  const remainingIds = new Set(remaining.map((entry) => entry.id));
  const manifestEntries = await readJson(join(manager.trashRoot, batch, 'manifest.json')).then((value) => value.entries, () => []);
  for (const entry of manifestEntries) {
    assert.equal(await exists(join(manager.trashRoot, batch, entry.dir, 'session.v4.jsonl.zstd')), true, `listed entry ${entry.id} must have its log`);
  }
  for (const id of [A, B]) {
    const logExists = await exists(join(manager.trashRoot, batch, id, 'session.v4.jsonl.zstd'));
    assert.equal(logExists, !okIds.has(id), `log presence of ${id} must match its discard result`);
    assert.equal(remainingIds.has(id), logExists, `remaining listing of ${id} must match the on-disk log`);
  }
  assert.ok(remaining.warnings.length === 0, JSON.stringify(remaining.warnings));
});

// ---------------------------------------------------------------------------
// H-02 / m-06 wiring: routes pass readiness/read-only to the updater
// ---------------------------------------------------------------------------

test('H-02: routes pass manager readiness and read-only state to the updater', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const origin = 'http://127.0.0.1:4599';
  const registered = new Map();
  const webServer = { getOrigin: () => origin, register: (route) => { registered.set(route.path, route); return () => registered.delete(route.path); } };
  const { ctx } = categorizedCtx(home);
  const routes = createRoutes(ctx, { webServer, lockFile: async () => {} });
  assert.ok(routes.length > 0);
  t.after(() => globalThis[Symbol.for('dsh-archived-manager.update-jobs.v1')]?.delete(`${home}\0${origin}`));
  const statusRoute = [...registered.values()].find((route) => route.path === '/archived-manager/update/status');
  assert.ok(statusRoute, 'survivor status route is registered');
  const request = { method: 'GET', headers: { host: `127.0.0.1:4599`, origin }, socket: { remoteAddress: '127.0.0.1' }, on() {}, destroy() {}, resume() {} };
  const response = { writeHead(status) { response.status = status; }, end(body) { response.body = body; } };
  await statusRoute.handler(request, response);
  assert.equal(response.status, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.ok, true);
  assert.equal(body.job ?? null, null);
});
