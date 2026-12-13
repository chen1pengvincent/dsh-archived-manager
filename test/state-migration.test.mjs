import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createManager } from '../lib/manager.js';
import * as durable from '../lib/platform/durable-write.js';

const A = 'session-11111111-1111-4111-8111-111111111111';
const BATCH = '20261201-0000-a';

async function makeHome(t) {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'am-migrate-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

async function writeJson(path, value) {
  await fs.mkdir(join(path, '..'), { recursive: true });
  await fs.writeFile(path, JSON.stringify(value));
}

async function seedLegacy(home, { batch = true } = {}) {
  const legacy = join(home, 'archived-manager');
  if (batch) {
    const dir = join(legacy, 'trash', BATCH, A);
    await fs.mkdir(dir, { recursive: true });
    const manifest = {
      version: 1,
      batch: BATCH,
      createdAt: 1,
      entries: [{ id: A, original: join(home, 'sessions', '--p--', A), dir: A, bytes: 12, movedAt: 1, title: '归档会话' }],
    };
    await writeJson(join(legacy, 'trash', BATCH, 'manifest.json'), manifest);
    await fs.writeFile(join(dir, 'session.v4.jsonl'), '{}\n');
  }
  await writeJson(join(legacy, 'archive-times.json'), { version: 2, initialized: true, times: { [A]: null }, updatedAt: 1 });
  await writeJson(join(legacy, 'settings.json'), { version: 1, trashRetentionDays: 30, updatedAt: 1 });
  await writeJson(join(legacy, 'pending-purges.json'), { version: 1, entries: [] });
  await writeJson(join(legacy, 'update-state.json'), { schema: 1, receipt: null, job: null });
  await fs.mkdir(join(legacy, 'update-cache'), { recursive: true });
  await fs.writeFile(join(legacy, 'update-cache', 'release.tgz'), 'verified bytes');
  await fs.writeFile(join(legacy, 'notes.txt'), 'unmanaged user file');
  return legacy;
}

function categorizedCtx(home, archived = [A]) {
  const state = { archived: [...archived] };
  return {
    state,
    ctx: {
      get(name) {
        if (name === 'dshHomePath') return () => home;
        if (name === 'dshPath') return (category, ...segments) => join(home, category, ...segments);
        if (name === 'workspaceRegistry') {
          return {
            get archivedSessionIds() { return state.archived; },
            list: () => [],
            async unarchiveSession(id) { state.archived = state.archived.filter((value) => value !== id); },
          };
        }
        return undefined;
      },
    },
  };
}

async function readJson(path) { return JSON.parse(await fs.readFile(path, 'utf8')); }
async function exists(path) { return fs.lstat(path).then(() => true, () => false); }

test('a categorized host with no legacy state writes a complete marker and never creates the legacy root', async (t) => {
  const home = await makeHome(t);
  const { ctx } = categorizedCtx(home, []);
  const manager = createManager(ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete');
  const marker = await readJson(join(home, 'state', 'archived-manager', 'state-migration.json'));
  assert.equal(marker.status, 'complete');
  assert.equal(marker.from, join(home, 'archived-manager'));
  assert.equal(await exists(join(home, 'archived-manager')), false);
  assert.equal((await manager.list()).items.length, 0);
});

test('legacy documents, trash batches and cache migrate byte-identically under dshPath categories', async (t) => {
  const home = await makeHome(t);
  const legacy = await seedLegacy(home);
  const originalManifest = await fs.readFile(join(legacy, 'trash', BATCH, 'manifest.json'));
  const { ctx } = categorizedCtx(home);
  const manager = createManager(ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete', JSON.stringify(manager.migration));
  const targetTrash = join(home, 'data', 'archived-manager', 'trash', BATCH);
  assert.deepEqual(await fs.readFile(join(targetTrash, 'manifest.json')), originalManifest, 'manifest bytes are copied unchanged');
  assert.equal(await fs.readFile(join(targetTrash, A, 'session.v4.jsonl'), 'utf8'), '{}\n');
  assert.equal(await fs.readFile(join(home, 'cache', 'archived-manager', 'update-cache', 'release.tgz'), 'utf8'), 'verified bytes');
  assert.equal((await readJson(join(home, 'state', 'archived-manager', 'pending-purges.json'))).version, 1);
  assert.equal((await readJson(join(home, 'state', 'archived-manager', 'update-state.json'))).schema, 1);
  // The imported retention value is effective and the legacy file is gone.
  assert.deepEqual(await manager.readSettings(), { trashRetentionDays: 30 });
  assert.equal(await exists(join(legacy, 'settings.json')), false);
  // User leftovers are never deleted; a pointer documents the new layout.
  assert.equal(await fs.readFile(join(legacy, 'notes.txt'), 'utf8'), 'unmanaged user file');
  assert.match(await fs.readFile(join(legacy, 'MOVED.txt'), 'utf8'), /state\/archived-manager/);
  // The trash is visible through the migrated root.
  const removed = await manager.listRemoved();
  assert.equal(removed.length, 1);
  assert.equal(removed[0].id, A);
  // A second start is a no-op and keeps the marker.
  const second = createManager(ctx, { lockFile: async () => {} });
  await second.ready;
  assert.equal(second.migration.status, 'complete');
  assert.equal((await second.listRemoved()).length, 1);
});

test('an unverifiable batch stays in the legacy root, is surfaced read-only, and never aborts the migration', async (t) => {
  const home = await makeHome(t);
  const legacy = await seedLegacy(home);
  // A stray sibling makes this batch unverifiable (must never be migrated/repaired).
  await fs.writeFile(join(legacy, 'trash', BATCH, 'independent.txt'), 'keep');
  const { ctx } = categorizedCtx(home);
  const manager = createManager(ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete');
  assert.equal(await fs.readFile(join(legacy, 'trash', BATCH, 'independent.txt'), 'utf8'), 'keep');
  assert.equal(await exists(join(home, 'data', 'archived-manager', 'trash', BATCH)), false);
  const removed = await manager.listRemoved();
  assert.equal(removed.length, 1, 'batch is still resolved from the legacy root');
  assert.equal(removed.warnings[0].batch, BATCH);
  // Documents still migrated despite the batch warning.
  assert.equal(await exists(join(home, 'state', 'archived-manager', 'archive-times.json')), true);
});

test('a corrupt state document is quarantined into backup and migration still completes', async (t) => {
  const home = await makeHome(t);
  const legacy = await seedLegacy(home, { batch: false });
  await fs.writeFile(join(legacy, 'settings.json'), '{ broken');
  const { ctx } = categorizedCtx(home, []);
  const manager = createManager(ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete');
  assert.deepEqual(await manager.readSettings(), { trashRetentionDays: 0 });
  const backups = await fs.readdir(join(home, 'backup', 'archived-manager'));
  assert.ok(backups.some((name) => name.startsWith('settings.corrupt-')));
  assert.equal(await exists(join(legacy, 'settings.json')), false);
});

test('a crash mid-migration resumes from the journal after the process restarts', async (t) => {
  const home = await makeHome(t);
  await seedLegacy(home);
  const { ctx } = categorizedCtx(home);
  // Fail the first trash rename once to simulate a crash after the journal.
  const originalRename = fs.rename;
  let failed = false;
  fs.rename = async (from, to) => {
    if (!failed && String(from).includes('archived-manager') && String(from).includes('trash')) {
      failed = true;
      throw Object.assign(new Error('simulated crash'), { code: 'EIO' });
    }
    return originalRename(from, to);
  };
  let crashed;
  try { crashed = createManager(ctx, { lockFile: async () => {} }); await crashed.ready; }
  finally { fs.rename = originalRename; }
  assert.equal(crashed.migration.status, 'failed');
  const journal = await readJson(join(home, 'state', 'archived-manager', 'state-migration.json'));
  assert.equal(journal.status, 'moving');
  assert.ok(journal.items.some((item) => item.state === 'pending'));
  // A later start resumes the journal instead of starting over.
  const resumed = createManager(ctx, { lockFile: async () => {} });
  await resumed.ready;
  assert.equal(resumed.migration.status, 'complete', JSON.stringify(resumed.migration));
  assert.equal(await exists(join(home, 'data', 'archived-manager', 'trash', BATCH, 'manifest.json')), true);
  assert.equal((await resumed.listRemoved()).length, 1);
});

test('an EXDEV move falls back to verified copy + confined source removal', async (t) => {
  const home = await makeHome(t);
  const legacy = await seedLegacy(home);
  const originalManifest = await fs.readFile(join(legacy, 'trash', BATCH, 'manifest.json'));
  const { ctx } = categorizedCtx(home);
  const originalRename = fs.rename;
  fs.rename = async (from, to) => {
    if (String(from).includes(join('trash', BATCH)) && String(to).includes(join('data', 'archived-manager'))) {
      throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
    }
    return originalRename(from, to);
  };
  try {
    const manager = createManager(ctx, { lockFile: async () => {} });
    await manager.ready;
    assert.equal(manager.migration.status, 'complete', JSON.stringify(manager.migration));
  } finally { fs.rename = originalRename; }
  const target = join(home, 'data', 'archived-manager', 'trash', BATCH);
  assert.deepEqual(await fs.readFile(join(target, 'manifest.json')), originalManifest);
  assert.equal(await fs.readFile(join(target, A, 'session.v4.jsonl'), 'utf8'), '{}\n');
  assert.equal(await exists(join(legacy, 'trash', BATCH)), false, 'verified duplicate legacy batch is removed');
});

test('a stale migration lock left by a dead process is taken over', async (t) => {
  const home = await makeHome(t);
  await seedLegacy(home);
  const writers = join(home, 'state', 'archived-manager', '.writers');
  await fs.mkdir(writers, { recursive: true });
  await fs.writeFile(join(writers, 'migration.lock'), '999999\n');
  const { ctx } = categorizedCtx(home);
  const started = Date.now();
  const manager = createManager(ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete');
  assert.ok(Date.now() - started < 5000, 'dead-holder takeover must not wait for the full lock timeout');
  assert.equal(await exists(join(writers, 'migration.lock')), false);
});

test('a live concurrent migration lock leaves the legacy view readable and moves nothing', async (t) => {
  const home = await makeHome(t);
  const legacy = await seedLegacy(home);
  const writers = join(home, 'state', 'archived-manager', '.writers');
  await fs.mkdir(writers, { recursive: true });
  const lockName = join(writers, 'migration');
  let manager;
  await durable.withFileLock(lockName, async () => {
    manager = createManager(categorizedCtx(home).ctx, { lockFile: async () => {}, migrationLockWaitMs: 150 });
    await manager.ready;
  });
  assert.equal(manager.migration.status, 'readonly');
  assert.ok(manager.migration.warnings.some((warning) => /另一个进程/.test(warning.reason)));
  // Legacy data remains authoritative and untouched while another process owns
  // the migration lock.
  assert.equal(await exists(join(legacy, 'archive-times.json')), true);
  assert.equal(await exists(join(home, 'data', 'archived-manager', 'trash')), false);
  assert.equal((await manager.listRemoved()).length, 1);
  // The ledger and settings are still served from the legacy view.
  assert.deepEqual(await manager.readSettings(), { trashRetentionDays: 30 });
});

// ---------------------------------------------------------------------------
// Failure / recovery surfacing (review B1, M2, migration minors)
// ---------------------------------------------------------------------------

/** Fail the first write of a packing temp file whose name contains `needle`. */
function failTempWriteOnce(t, needle, code = 'ENOSPC') {
  const original = fs.open;
  let armed = true;
  fs.open = async (path, ...args) => {
    if (armed && String(path).includes(needle) && String(path).endsWith('.tmp')) {
      armed = false;
      throw Object.assign(new Error(`simulated ${code}`), { code });
    }
    return original(path, ...args);
  };
  t.after(() => { fs.open = original; });
  return () => { fs.open = original; };
}

async function listRouteJson(routes, path) {
  const route = routes.find((entry) => entry.path === path);
  const request = { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' }, on() {}, destroy() {} };
  const response = { writeHead() {}, end(body) { response.body = body; } };
  await route.handler(request, response);
  return JSON.parse(response.body);
}

test('a failed migration still lists batches already moved to the category root and reports it', async (t) => {
  const home = await makeHome(t);
  await seedLegacy(home);
  // A second category-root batch, as after a partial migration on this boot.
  const { ctx } = categorizedCtx(home);
  const logged = [];
  ctx.logger = () => ({ warn: (...args) => logged.push(args) });
  const restoreOpen = failTempWriteOnce(t, 'archive-times.json');
  const manager = createManager(ctx, { lockFile: async () => {} });
  await manager.ready;
  restoreOpen();
  assert.equal(manager.migration.status, 'failed', JSON.stringify(manager.migration));
  // Both batches are visible through the dual-root trash resolver even though
  // the effective layout is the legacy view.
  const removed = await manager.listRemoved();
  assert.equal(removed.length, 1, 'the migrated batch is still visible');
  assert.equal(removed[0].id, A);
  assert.equal(await exists(join(home, 'data', 'archived-manager', 'trash', BATCH, 'manifest.json')), true);
  const report = await manager.migrationReport();
  assert.equal(report.status, 'failed');
  assert.equal(report.stateMode, 'readonly');
  assert.ok(report.warnings.length > 0);
  assert.ok((await manager.migrationWarnings()).some((warning) => warning.batch === 'state-migration'));
  assert.ok(logged.length >= 1, 'the migration failure is logged exactly through ctx.logger');
  // The next start resumes the journal and completes.
  const resumed = createManager(ctx, { lockFile: async () => {} });
  await resumed.ready;
  assert.equal(resumed.migration.status, 'complete', JSON.stringify(resumed.migration));
  assert.equal((await resumed.listRemoved()).length, 1);
});

test('the trash is visible from both roots while a migration runs in read-only mode', async (t) => {
  const home = await makeHome(t);
  await seedLegacy(home);
  const { ctx } = categorizedCtx(home);
  const targetBatch = '20261202-0000-b';
  const targetDir = join(home, 'data', 'archived-manager', 'trash', targetBatch, A);
  await fs.mkdir(targetDir, { recursive: true });
  await writeJson(join(home, 'data', 'archived-manager', 'trash', targetBatch, 'manifest.json'), {
    version: 1, batch: targetBatch, createdAt: 1,
    entries: [{ id: A, original: join(home, 'sessions', '--p--', A), dir: A, bytes: 8, movedAt: 1, title: 'target' }],
  });
  const writers = join(home, 'state', 'archived-manager', '.writers');
  await fs.mkdir(writers, { recursive: true });
  let manager;
  await durable.withFileLock(join(writers, 'migration'), async () => {
    manager = createManager(ctx, { lockFile: async () => {}, migrationLockWaitMs: 120 });
    await manager.ready;
  });
  assert.equal(manager.migration.status, 'readonly');
  const removed = await manager.listRemoved();
  assert.equal(removed.length, 2, 'legacy and category batches are both visible');
  assert.deepEqual(removed.map((entry) => entry.batch).sort(), [BATCH, targetBatch].sort());
});

test('the list/removed/health routes expose migration warnings through existing fields', async () => {
  const { createRouteTable } = await import('../lib/contracts/routes.js');
  const fakeManager = {
    version: '0.5.0',
    home: '/tmp/home',
    stateMode: 'readonly',
    capabilities: {
      sessionPersistence: { available: true }, projections: { available: false },
      storageDomain: { available: false }, workspaceRegistry: { available: true },
      desktopFiles: { available: false }, pluginManager: { available: false },
      worktrees: { available: false }, homePaths: { dshPath: true },
    },
    async migrationReport() {
      return { status: 'readonly', stateMode: 'readonly', counts: {}, warnings: ['状态目录迁移未完成'], notices: [], leftovers: ['notes.txt'] };
    },
    async migrationWarnings() { return [{ batch: 'state-migration', kind: 'migration', reason: '状态目录迁移未完成' }]; },
    healthSnapshot() {
      return { booted: true, status: 'readonly', stateMode: 'readonly', counts: {}, warnings: ['状态目录迁移未完成'], notices: [], leftovers: ['notes.txt'] };
    },
    async list() { return { items: [], removed: [], removedWarnings: [], attachments: { bytes: 0, files: 0 } }; },
    async listRemoved() { const removed = []; removed.warnings = []; return removed; },
  };
  const routes = createRouteTable({ manager: fakeManager, updater: { status: async () => ({}), check: async () => ({}), prepare: async () => ({}) }, version: '0.5.0' });
  const list = await listRouteJson(routes, '/archived-manager/list');
  assert.deepEqual(list.removedWarnings, [{ batch: 'state-migration', kind: 'migration', reason: '状态目录迁移未完成' }]);
  const removed = await listRouteJson(routes, '/archived-manager/removed');
  assert.deepEqual(removed.removedWarnings, [{ batch: 'state-migration', kind: 'migration', reason: '状态目录迁移未完成' }]);
  const health = await listRouteJson(routes, '/archived-manager/health');
  assert.equal(health.migration.status, 'readonly');
  assert.deepEqual(health.migration.warnings, ['状态目录迁移未完成']);
  assert.equal(health.stateMode, 'readonly');
});

test('a batch containing a symlink stays in the legacy root instead of aborting migration', async (t) => {
  const home = await makeHome(t);
  await seedLegacy(home);
  const legacy = join(home, 'archived-manager');
  const outside = await makeHome(t);
  await fs.symlink(outside, join(legacy, 'trash', BATCH, 'linked'));
  const { ctx } = categorizedCtx(home);
  const manager = createManager(ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete');
  assert.ok(manager.migration.warnings.some((warning) => warning.kind === 'trash' && warning.name === BATCH));
  assert.equal(await exists(join(legacy, 'trash', BATCH, 'manifest.json')), true, 'the batch stays in the legacy root');
  assert.equal(await exists(join(home, 'state', 'archived-manager', 'archive-times.json')), true, 'other items still migrate');
  assert.equal((await manager.listRemoved()).length, 1, 'the retained batch remains visible');
});

test('EXDEV copy verification failure keeps the legacy batch and a retry completes', async (t) => {
  const home = await makeHome(t);
  const legacy = await seedLegacy(home);
  const originalCopy = fs.copyFile;
  let armed = true;
  fs.copyFile = async (from, to, ...args) => {
    await originalCopy(from, to, ...args);
    if (armed && String(to).includes('.incoming-')) {
      armed = false;
      await fs.writeFile(to, 'corrupted copy');
    }
    return undefined;
  };
  const originalRename = fs.rename;
  fs.rename = async (from, to, ...args) => {
    if (String(from).includes(join('archived-manager', 'trash')) && String(to).includes(join('data', 'archived-manager'))) {
      throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
    }
    return originalRename(from, to, ...args);
  };
  let manager;
  try {
    const { ctx } = categorizedCtx(home);
    manager = createManager(ctx, { lockFile: async () => {} });
    await manager.ready;
  } finally {
    fs.copyFile = originalCopy;
    fs.rename = originalRename;
  }
  assert.equal(manager.migration.status, 'failed', JSON.stringify(manager.migration));
  assert.equal(await exists(join(legacy, 'trash', BATCH, 'manifest.json')), true, 'source batch is retained after a failed verified copy');
  assert.equal(await fs.readFile(join(legacy, 'trash', BATCH, A, 'session.v4.jsonl'), 'utf8'), '{}\n');
  const resumed = createManager(categorizedCtx(home).ctx, { lockFile: async () => {} });
  await resumed.ready;
  assert.equal(resumed.migration.status, 'complete', JSON.stringify(resumed.migration));
  assert.equal(await exists(join(home, 'data', 'archived-manager', 'trash', BATCH, 'manifest.json')), true);
});

test('EXDEV quarantine of a corrupt file copies and verifies the file instead of treating it as a directory', async (t) => {
  const home = await makeHome(t);
  const legacy = await seedLegacy(home, { batch: false });
  await fs.writeFile(join(legacy, 'settings.json'), '{ broken');
  const originalRename = fs.rename;
  fs.rename = async (from, to, ...args) => {
    if (String(from).endsWith('settings.json')) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
    return originalRename(from, to, ...args);
  };
  let manager;
  try {
    manager = createManager(categorizedCtx(home, []).ctx, { lockFile: async () => {} });
    await manager.ready;
  } finally { fs.rename = originalRename; }
  assert.equal(manager.migration.status, 'complete', JSON.stringify(manager.migration));
  const backups = await fs.readdir(join(home, 'backup', 'archived-manager'));
  const corrupt = backups.find((name) => name.startsWith('settings.corrupt-'));
  assert.ok(corrupt);
  assert.equal(await fs.readFile(join(home, 'backup', 'archived-manager', corrupt), 'utf8'), '{ broken');
  assert.equal(await exists(join(legacy, 'settings.json')), false);
});

test('crash resume removes a verified duplicate legacy source left by an interrupted copy', async (t) => {
  const home = await makeHome(t);
  const legacy = await seedLegacy(home);
  const target = join(home, 'data', 'archived-manager', 'trash', BATCH);
  await fs.mkdir(target, { recursive: true });
  await fs.copyFile(join(legacy, 'trash', BATCH, 'manifest.json'), join(target, 'manifest.json'));
  const manifestDigest = (await import('node:crypto')).createHash('sha256').update(await fs.readFile(join(target, 'manifest.json'))).digest('hex');
  await writeJson(join(home, 'state', 'archived-manager', 'state-migration.json'), {
    schema: 1, status: 'moving', from: legacy, to: join(home, 'state', 'archived-manager'),
    at: new Date().toISOString(), counts: { items: 1, batches: 1 },
    items: [{ kind: 'trash', name: BATCH, from: join(legacy, 'trash', BATCH), to: target, manifestDigest, state: 'done' }],
  });
  const manager = createManager(categorizedCtx(home).ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete', JSON.stringify(manager.migration));
  assert.equal(await exists(join(legacy, 'trash', BATCH)), false, 'the verified duplicate source is removed on resume');
  assert.equal(await exists(join(target, 'manifest.json')), true);
  assert.equal((await manager.listRemoved()).length, 1);
});

test('routes resolve the updater against the effective legacy layout after a failed migration', async (t) => {
  const { createRoutes } = await import('../lib/routes.js');
  const home = await makeHome(t);
  await seedLegacy(home);
  const { ctx } = categorizedCtx(home);
  const origin = 'http://127.0.0.1:4999';
  const registered = new Map();
  const webServer = {
    getOrigin: () => origin,
    register(route) { registered.set(route.path, route); return () => registered.delete(route.path); },
  };
  const restoreOpen = failTempWriteOnce(t, 'archive-times.json');
  t.after(() => globalThis[Symbol.for('dsh-archived-manager.update-jobs.v1')]?.delete(`${home}\0${origin}`));
  // The manager boots asynchronously inside createRoutes: keep the injected
  // write failure armed until the first route call has awaited that boot.
  const routes = createRoutes(ctx, { webServer, lockFile: async () => {} });
  const call = async (route, { method = 'GET', headers = {} } = {}) => {
    const request = { method, headers, socket: { remoteAddress: '127.0.0.1' }, on() {}, destroy() {} };
    const response = { writeHead(status) { response.status = status; }, end(body) { response.body = body; } };
    await route.handler(request, response);
    return { status: response.status, body: JSON.parse(response.body) };
  };
  // Finish the manager boot (health is best-effort and non-blocking) before
  // placing an INVALID document at the category path: an updater bound to the
  // category layout would refuse to load, while the effective legacy layout has
  // no state yet.
  const healthRoute = routes.find((route) => route.path === '/archived-manager/health');
  let health;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    health = await call(healthRoute, { headers: { host: '127.0.0.1:4999' } });
    if (health.body.migration.booted) break;
    await new Promise((done) => setTimeout(done, 20));
  }
  restoreOpen();
  assert.equal(health.body.migration.booted, true);
  assert.equal(health.body.migration.status, 'failed');
  assert.equal(health.body.stateMode, 'readonly');
  await fs.mkdir(join(home, 'state', 'archived-manager'), { recursive: true });
  await fs.writeFile(join(home, 'state', 'archived-manager', 'update-state.json'), '{ not valid json');
  const status = await call([...registered.values()].find((route) => route.path === '/archived-manager/update/status'), {
    headers: { host: '127.0.0.1:4999' },
  });
  assert.equal(status.status, 200);
  assert.equal(status.body.ok, true);
  assert.equal(status.body.job, null);
  assert.doesNotMatch(status.body.capabilityReason ?? '', /更新记录|无法读取上次更新记录/, 'the updater did not read the category state document');
});

test('/health answers immediately while the migration lock is held, then converges', async (t) => {
  const { createRouteTable } = await import('../lib/contracts/routes.js');
  const home = await makeHome(t);
  await seedLegacy(home);
  const { ctx } = categorizedCtx(home);
  const writers = join(home, 'state', 'archived-manager', '.writers');
  await fs.mkdir(writers, { recursive: true });
  const updater = { status: async () => ({}), check: async () => ({}), prepare: async () => ({}) };
  let manager;
  await durable.withFileLock(join(writers, 'migration'), async () => {
    manager = createManager(ctx, { lockFile: async () => {}, migrationLockWaitMs: 5000 });
    const routes = createRouteTable({ manager, updater, version: '0.5.0' });
    const healthRoute = routes.find((route) => route.path === '/archived-manager/health');
    const read = async () => {
      const request = { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' }, on() {}, destroy() {} };
      const response = { writeHead(status) { response.status = status; }, end(body) { response.body = body; } };
      await healthRoute.handler(request, response);
      return { status: response.status, body: JSON.parse(response.body) };
    };
    const started = Date.now();
    const first = await read();
    assert.equal(first.status, 200, 'health answers while boot is waiting for the migration lock');
    assert.ok(Date.now() - started < 1000, 'health does not await the migration lock');
    assert.equal(first.body.migration.status, 'starting');
    assert.equal(first.body.stateMode, 'starting');
  });
  await manager.ready.catch(() => {});
  const routes = createRouteTable({ manager, updater, version: '0.5.0' });
  const healthRoute = routes.find((route) => route.path === '/archived-manager/health');
  const request = { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' }, on() {}, destroy() {} };
  const response = { writeHead(status) { response.status = status; }, end(body) { response.body = body; } };
  await healthRoute.handler(request, response);
  const settled = JSON.parse(response.body);
  assert.equal(settled.migration.booted, true);
  assert.notEqual(settled.migration.status, 'starting');
});

test('/health still answers after a hard boot rejection', async (t) => {
  const { createRouteTable } = await import('../lib/contracts/routes.js');
  const home = await makeHome(t);
  await seedLegacy(home);
  const { ctx } = categorizedCtx(home);
  const originalMkdir = fs.mkdir;
  fs.mkdir = async (path, ...args) => {
    if (String(path).endsWith('.writers')) throw Object.assign(new Error('EACCES: writers directory denied'), { code: 'EACCES' });
    return originalMkdir(path, ...args);
  };
  let manager;
  try {
    manager = createManager(ctx, { lockFile: async () => {} });
    // Boot runs asynchronously; keep the injected failure armed until the
    // readiness promise settles.
    await manager.ready.catch(() => {});
  } finally { fs.mkdir = originalMkdir; }
  const routes = createRouteTable({ manager, updater: { status: async () => ({}), check: async () => ({}), prepare: async () => ({}) }, version: '0.5.0' });
  const healthRoute = routes.find((route) => route.path === '/archived-manager/health');
  const request = { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' }, on() {}, destroy() {} };
  const response = { writeHead(status) { response.status = status; }, end(body) { response.body = body; } };
  await healthRoute.handler(request, response);
  const health = JSON.parse(response.body);
  assert.equal(response.status, 200);
  assert.equal(health.migration.booted, true);
  assert.equal(health.migration.status, 'failed');
  assert.ok(health.migration.warnings.length > 0);
});
