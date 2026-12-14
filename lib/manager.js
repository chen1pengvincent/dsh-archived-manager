/**
 * Composition root for the archive manager: resolves the public DSH services
 * once, runs the crash-safe state migration, then wires the small modules in
 * dependency order (`platform → state → sessions → workspace → desktop`).
 *
 * No lower module reads `ctx`; they receive plain adapter objects built here.
 * `createManager(ctx, options)` keeps the exact 0.4.4 shape so host tests and
 * alternate compositions (headless/no-category hosts) keep working. The state
 * migration is asynchronous, so every returned operation awaits `ready` first;
 * the object shape itself stays synchronous.
 */
import { promises as fs, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { ManagerError } from './contracts/errors.js';
import { probeCapabilities } from './contracts/capabilities.js';
import { assertDirectory, readRegularFile } from './sessions/inspection.js';
import { createSessionOccupancy } from './sessions/occupancy.js';
import { createSupport } from './sessions/support.js';
import { createRegistry } from './workspace/registry.js';
import { createCatalog } from './sessions/catalog.js';
import { createPendingJournal } from './state/pending.js';
import { createTrash } from './sessions/trash.js';
import { createOperations } from './sessions/operations.js';
import { createListing } from './sessions/listing.js';
import { createDesktopFiles } from './desktop/files.js';
import { createProjectionCache } from './sessions/projection-cache.js';
import { createWorktreeObserver } from './sessions/worktrees.js';
import { createStateStore } from './state/store.js';
import { migrateState } from './state/migration.js';
import { observeArchiveTimes } from './state/ledger.js';
import { RETENTION_DAYS } from './state/settings.js';
import { createSerialQueue } from './platform/concurrency.js';
import * as durable from './platform/durable-write.js';
import { boundaryFor, legacyDocumentView, resolveLayout } from './platform/paths.js';

/** Installed package version; reported by `/health` and the update panel. */
export const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/**
 * Create the manager bound to one host context.
 * @param ctx - host Cordis context.
 * @param options - `lockFile` (occupancy fixture), root path overrides, `config`.
 * @returns the manager API consumed by routes and tests.
 */
export function createManager(ctx, options = {}) {
  // Operator root overrides from the Standard Schema config participate in the
  // layout/migration resolution (retention stays in the plugin state document).
  const resolved = resolveLayout(ctx, { ...options, ...(options.config ?? {}) });
  const capabilities = probeCapabilities(ctx, options.config ?? {});
  const notices = [];
  const onNotice = (message) => { notices.push(message); };
  const queue = createSerialQueue();
  let updatePending = false;
  let updateRun;

  const occupancy = createSessionOccupancy(ctx, { lockFile: options.lockFile });
  const support = createSupport({ ctx, occupancy });
  const registry = createRegistry({ ctx });
  const archiveState = { layout: resolved, migration: { status: resolved.categorized ? 'pending' : 'legacy', counts: {}, warnings: [] } };
  const api = {};
  // Synchronous best-effort health snapshot: `/health` must answer immediately
  // (support calls it exactly while a migration lock is contended or a boot is
  // failing), so it never awaits the boot/ready promise. The heavier reports on
  // `/list`/`/removed` continue to await readiness.
  const healthState = {
    booted: false,
    status: 'starting',
    stateMode: 'starting',
    counts: {},
    warnings: [],
    notices: [],
    leftovers: [],
  };

  /** Serialize mutating operations; reads stay concurrent. */
  function serial(fn) {
    if (updatePending || options.isUpdating?.()) return Promise.reject(new ManagerError('updating', '插件更新期间暂不可修改会话数据'));
    return queue.run(fn);
  }

  /** Reserve the mutation queue before an updater can uninstall this plugin. */
  function enterUpdate(fn) {
    if (updatePending) return Promise.reject(new ManagerError('updating', '插件正在更新'));
    updatePending = true;
    updateRun = queue.run(fn).finally(() => { updatePending = false; });
    return updateRun;
  }

  async function boot() {
    if (archiveState.layout.categorized) {
      archiveState.migration = await migrateState({ layout: archiveState.layout, durable, onNotice, lockWaitMs: options.migrationLockWaitMs ?? 30_000 });
    }
    const mode = archiveState.migration.status === 'complete' ? 'target'
      : archiveState.migration.status === 'legacy' ? 'fallback'
      : 'readonly';
    const layout = mode === 'target' ? archiveState.layout : legacyDocumentView(archiveState.layout);
    archiveState.layout = layout;
    const store = createStateStore({
      layout: archiveState.layout,
      durable,
      onNotice,
      mode: mode === 'target' ? 'target' : mode === 'readonly' ? 'readonly' : 'fallback',
    });
    archiveState.store = store;

    async function readSettings() {
      const { value } = await store.read('settings', {
        validate: (settings) => settings && RETENTION_DAYS.has(Number(settings.trashRetentionDays)),
      });
      return { trashRetentionDays: value ? Number(value.trashRetentionDays) : 0 };
    }
    async function writeSettings(days) {
      await store.update('settings', () => ({ version: 1, trashRetentionDays: days, updatedAt: Date.now() }));
    }

    const catalog = createCatalog({ ctx, layout, support });
    const pending = createPendingJournal({ layout, durable, assertDirectory });
    const trash = createTrash({ layout, durable, catalog, registry, support });
    const projectionCache = createProjectionCache({ ctx, registry });
    const worktrees = createWorktreeObserver({ ctx, support });

    const syncArchiveTimes = observeArchiveTimes(ctx, {
      ledgerPath: layout.archiveTimesPath,
      archivedSet: registry.archivedSet,
      async read() {
        const raw = await store.readRaw('archiveTimes');
        if (!raw) throw Object.assign(new Error('archive times are absent'), { code: 'ENOENT' });
        return raw.bytes;
      },
      async backup(source) {
        const raw = await store.readRaw('archiveTimes');
        const target = raw?.path ?? layout.archiveTimesPath;
        await assertDirectory(boundaryFor(layout, dirname(target)), dirname(target));
        const current = await readRegularFile(target, source.length);
        if (!current.bytes.equals(source)) throw new Error('Archive time ledger changed while recovering it');
        await fs.rename(target, target + '.corrupt-' + randomUUID());
      },
      async write(record) {
        await fs.mkdir(dirname(layout.archiveTimesPath), { recursive: true, mode: 0o700 });
        await assertDirectory(boundaryFor(layout, dirname(layout.archiveTimesPath)), dirname(layout.archiveTimesPath));
        await store.writeRaw('archiveTimes', Buffer.from(JSON.stringify(record, null, 2)));
      },
    });

    const operations = createOperations({
      layout,
      catalog,
      registry,
      trash,
      pending,
      support,
      occupancy,
      serial,
      syncArchiveTimes,
      readSettings,
      writeSettings,
      cleanupProjection: (id, header) => projectionCache.cleanup(id, header),
      observeWorktrees: (inspection) => worktrees.observe(inspection),
    });
    const listing = createListing({ catalog, registry, trash, support, occupancy, layout, syncArchiveTimes, worktrees });
    const desktop = createDesktopFiles({ ctx, layout, catalog, registry, trash, support });

    if (typeof ctx.effect === 'function') {
      try {
        ctx.effect(() => {
          const run = async () => {
            try { await operations.sweepTrash(); }
            catch { /* retention is best-effort; never take the host down */ }
          };
          const initial = setTimeout(run, 15_000);
          if (initial && typeof initial.unref === 'function') initial.unref();
          const timer = setInterval(run, 6 * 60 * 60 * 1000);
          if (timer && typeof timer.unref === 'function') timer.unref();
          return () => { clearTimeout(initial); clearInterval(timer); };
        }, 'archived-manager: trash retention');
      } catch { /* test contexts without a Cordis effect */ }
    }

    // Migration/recovery evidence is exposed through existing surfaces: `/health`
    // data and the `removedWarnings` list row warnings (no new UI). Leftover
    // legacy entries are enumerated, not deleted.
    let leftovers = [];
    try {
      const legacyRoot = archiveState.layout.legacyRoot ?? resolved.legacyRoot;
      const names = await fs.readdir(legacyRoot).catch(() => []);
      leftovers = names.filter((name) => name !== 'MOVED.txt').sort();
    } catch { leftovers = []; }
    const migrationReport = () => ({
      status: archiveState.migration.status,
      stateMode: store.mode,
      counts: archiveState.migration.counts ?? {},
      warnings: (archiveState.migration.warnings ?? []).map((warning) => warning?.reason ?? String(warning)),
      notices: notices.slice(),
      leftovers,
    });
    const migrationWarnings = () => {
      const report = migrationReport();
      const reasons = [...new Set([...report.warnings, ...report.notices])];
      return reasons.map((reason) => ({ batch: 'state-migration', kind: 'migration', reason }));
    };
    const bootReport = migrationReport();
    Object.assign(healthState, {
      booted: true,
      status: bootReport.status,
      stateMode: bootReport.stateMode,
      counts: bootReport.counts,
      warnings: bootReport.warnings.slice(),
      notices: bootReport.notices.slice(),
      leftovers: bootReport.leftovers.slice(),
    });
    if (archiveState.migration.status !== 'complete' || migrationReport().warnings.length > 0) {
      try {
        const logger = typeof ctx.logger === 'function' ? ctx.logger('archived-manager') : ctx.logger;
        const report = migrationReport();
        logger?.warn?.('state migration: %s%s', report.status, report.warnings.length ? ` (${report.warnings.join('; ')})` : '');
      } catch { /* logging is best-effort */ }
    }
    Object.assign(api, {
      store,
      migrationReport,
      migrationWarnings,
      capabilities,
      migration: archiveState.migration,
      readSettings,
      writeSettings,
      list: listing.list,
      diagnose: listing.diagnose,
      pending: pending.read,
      pendingView: pending.view,
      addPending: pending.add,
      forgetPending: pending.remove,
      clearPending: pending.clear,
      preview: operations.preview,
      repair: operations.repair,
      hide: operations.hide,
      purge: operations.purge,
      forget: operations.forget,
      unarchive: operations.unarchive,
      discard: operations.discard,
      restore: operations.restore,
      listRemoved: operations.listRemoved,
      emptyTrash: operations.emptyTrash,
      files: desktop.files,
      openFolder: desktop.openFolder,
      saveSettings: operations.saveSettings,
      sweepTrash: operations.sweepTrash,
      attachmentStats: catalog.attachmentStats,
      syncArchiveTimes,
      enterUpdate,
      isUpdating: () => updatePending,
    });

    // A Session removed from the Sessions root also leaves the DSH Session list.
    // The Host forwards `api-session/removed` (declared and allowlisted by
    // dsh-api-session-controller/dsh-api-remotes) so an open browser drops the
    // row immediately; without it a client keeps a stale summary until the next
    // full list pull and shows a deleted Session under "未分组" as missing.
    const REMOVING_METHODS = ['hide', 'purge', 'forget', 'discard', 'emptyTrash', 'sweepTrash'];
    const removedIds = (result) => {
      const ids = [];
      const visit = (value) => {
        if (Array.isArray(value)) { for (const entry of value) visit(entry); return; }
        if (value === null || typeof value !== 'object') return;
        if (typeof value.id === 'string' && value.ok === true) ids.push(value.id);
        for (const nested of Object.values(value)) visit(nested);
      };
      visit(result);
      return [...new Set(ids)];
    };
    const notifySessionRemoved = (result) => {
      if (typeof ctx.emit !== 'function') return;
      for (const id of removedIds(result)) {
        try { ctx.emit('api-session/removed', id); }
        catch { /* notification is best-effort; the delete already succeeded */ }
      }
    };
    for (const method of REMOVING_METHODS) {
      const original = api[method];
      if (typeof original !== 'function') continue;
      api[method] = async (...args) => {
        const result = await original(...args);
        notifySessionRemoved(result);
        return result;
      };
    }
  }

  const ready = boot();
  // A migration failure is reported through the manager state, never as an
  // unhandled rejection; operations still run in the legacy/read-only view.
  ready.catch((error) => {
    const reason = error?.message || String(error);
    archiveState.migration = { status: 'failed', counts: {}, warnings: [{ kind: 'migration', reason }] };
    onNotice('归档管理状态目录初始化失败：' + reason);
    Object.assign(healthState, { booted: true, status: 'failed', stateMode: 'starting', warnings: [reason], notices: notices.slice() });
  });
  const whenReady = (fn) => (...args) => ready.then(() => fn(...args));

  return {
    ready,
    get home() { return archiveState.layout.home; },
    get layout() { return archiveState.layout; },
    get migration() { return archiveState.migration; },
    migrationReport: whenReady(() => api.migrationReport()),
    migrationWarnings: whenReady(() => api.migrationWarnings()),
    /** Sync best-effort health data; never waits for boot/migration. */
    healthSnapshot: () => ({
      booted: healthState.booted,
      status: healthState.status,
      stateMode: healthState.stateMode,
      counts: { ...healthState.counts },
      warnings: healthState.warnings.slice(),
      notices: healthState.notices.slice(),
      leftovers: healthState.leftovers.slice(),
    }),
    get capabilities() { return capabilities; },
    get stateMode() { return archiveState.store?.mode ?? null; },
    notices: () => notices.splice(0),
    enterUpdate,
    isUpdating: () => updatePending,
    get sessionsRoot() { return archiveState.layout.sessionsRoot; },
    get trashRoot() { return archiveState.layout.trashRoot; },
    get archiveTimesPath() { return archiveState.layout.archiveTimesPath; },
    get settingsPath() { return archiveState.layout.settingsPath; },
    get pendingPath() { return archiveState.layout.pendingPath; },
    get updateStatePath() { return archiveState.layout.updateStatePath; },
    get updateCacheRoot() { return archiveState.layout.updateCacheRoot; },
    get backupDir() { return archiveState.layout.backupDir; },
    get drainUpdate() { return updateRun; },
    syncArchiveTimes: whenReady(() => api.syncArchiveTimes()),
    list: whenReady(() => api.list()),
    diagnose: whenReady((input) => api.diagnose(input)),
    pending: whenReady(() => api.pending()),
    pendingView: whenReady(() => api.pendingView()),
    addPending: whenReady((items, reason) => api.addPending(items, reason)),
    forgetPending: whenReady((items) => api.forgetPending(items)),
    clearPending: whenReady(() => api.clearPending()),
    preview: whenReady((payload) => api.preview(payload)),
    repair: whenReady((items) => api.repair(items)),
    hide: whenReady((ids, token) => api.hide(ids, token)),
    purge: whenReady((ids, confirm, token) => api.purge(ids, confirm, token)),
    forget: whenReady((ids) => api.forget(ids)),
    unarchive: whenReady((ids) => api.unarchive(ids)),
    discard: whenReady((items, confirm, token) => api.discard(items, confirm, token)),
    restore: whenReady((items, token) => api.restore(items, token)),
    listRemoved: whenReady((coldTitle, workspaceOf) => api.listRemoved(coldTitle, workspaceOf)),
    emptyTrash: whenReady((confirm, items, token) => api.emptyTrash(confirm, items, token)),
    files: whenReady((payload) => api.files(payload)),
    openFolder: whenReady((payload) => api.openFolder(payload)),
    readSettings: whenReady(() => api.readSettings()),
    saveSettings: whenReady((payload) => api.saveSettings(payload)),
    sweepTrash: whenReady(() => api.sweepTrash()),
    attachmentStats: whenReady(() => api.attachmentStats()),
    version: PACKAGE_VERSION,
  };
}
