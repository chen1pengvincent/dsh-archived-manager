/**
 * State/document layout for the archive manager.
 *
 * Paths are sourced from public DSH services: `ctx.dshHomePath` for the
 * harness home and `ctx.dshPath(category, owner, …)` for the XDG-style
 * categories. A composition without those providers (headless hosts and unit
 * tests) keeps the historical all-in-one `$DSH_HOME/archived-manager` layout,
 * which is also the migration source for installations moving to categories.
 *
 * Categories: trash is user data (`data`), journals/indexes are `state`,
 * verified update tarballs are rebuildable (`cache`), quarantined or
 * pre-migration copies are `backup`.
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const OWNER = 'archived-manager';

/** Read an optional host service without letting a fiber miss throw. */
function service(ctx, name) {
  try { return ctx.get(name); }
  catch { return undefined; }
}

/**
 * Resolve the harness home, preferring the public `dshHomePath` provider and
 * falling back to `$DSH_HOME` then `~/.dsh` exactly like `resolveDshHome`.
 * @param ctx - host context.
 * @returns absolute home path.
 */
export function resolveHome(ctx) {
  try {
    const provided = service(ctx, 'dshHomePath');
    const value = typeof provided === 'function' ? provided() : provided;
    if (typeof value === 'string' && value.trim() !== '') return resolve(value);
  } catch { /* fall through */ }
  const env = process.env.DSH_HOME;
  if (typeof env === 'string' && env.trim() !== '') return resolve(env);
  return join(homedir(), '.dsh');
}

/** Resolve one optional root override; blank values are ignored. */
function override(value) {
  return typeof value === 'string' && value.trim() !== '' ? resolve(value) : undefined;
}

/**
 * Resolve the complete document layout once per manager.
 * @param ctx - host context (never stored by lower modules).
 * @param options - coarse root overrides (`home`, `sessionsRoot`, `stateRoot`,
 *   `trashRoot`, `updateCacheRoot`, `backupRoot`, `legacyRoot`, `forceCategories`).
 * @returns frozen layout describing every document path.
 */
export function resolveLayout(ctx, options = {}) {
  const configured = options.home ?? resolveHome(ctx);
  let home;
  try { home = realpathSync(configured); } catch { home = configured; }
  const dshPath = service(ctx, 'dshPath');
  const legacyRoot = override(options.legacyRoot) ?? join(home, OWNER);
  const categoryOverrides = options.stateRoot || options.trashRoot || options.updateCacheRoot || options.backupRoot || options.sessionsRoot;
  // Without a category provider and without explicit overrides the historical
  // layout is authoritative and no migration runs (unit tests/headless hosts).
  const categorized = typeof dshPath === 'function' || Boolean(categoryOverrides) || options.forceCategories === true;
  const category = (name, ...segments) => {
    if (typeof dshPath === 'function') {
      try { return dshPath(name, OWNER, ...segments); }
      catch { /* fall through to the equivalent default path */ }
    }
    return join(home, name, OWNER, ...segments);
  };
  const stateRoot = override(options.stateRoot) ?? (categorized ? category('state') : legacyRoot);
  const dataRoot = override(options.trashRoot) ?? (categorized ? category('data') : legacyRoot);
  const cacheRoot = override(options.updateCacheRoot) ?? (categorized ? category('cache') : legacyRoot);
  const backupRoot = override(options.backupRoot) ?? (categorized ? category('backup') : legacyRoot);
  const trashRoot = categorized && !override(options.trashRoot) ? join(dataRoot, 'trash') : (override(options.trashRoot) ?? join(legacyRoot, 'trash'));
  const updateCacheRoot = categorized && !override(options.updateCacheRoot) ? join(cacheRoot, 'update-cache') : (override(options.updateCacheRoot) ?? join(legacyRoot, 'update-cache'));
  const document = (name) => categorized ? join(stateRoot, name) : join(legacyRoot, name);
  // Top-level legacy locations (`sessions/`, `attachments/`, `storages/`) are
  // already public per dsh-home-paths; derive them from the resolved home so a
  // symlinked home (/tmp -> /private/tmp) never produces two spellings of the
  // same root, which would trip the verified-directory boundary check.
  const sessionsRoot = override(options.sessionsRoot) ?? join(home, 'sessions');
  const attachmentsRoot = join(home, 'attachments');
  const layout = {
    home,
    configuredHome: configured,
    categorized,
    legacyRoot,
    owner: OWNER,
    sessionsRoot,
    attachmentsRoot,
    projcacheRoot: join(home, 'storages', 'session_projcache', 'sessions'),
    trashRoot,
    stateRoot,
    dataRoot,
    cacheRoot,
    backupRoot,
    backupDir: join(backupRoot),
    writersRoot: join(stateRoot, '.writers'),
    archiveTimesPath: document('archive-times.json'),
    settingsPath: document('settings.json'),
    pendingPath: document('pending-purges.json'),
    updateStatePath: document('update-state.json'),
    migrationPath: document('state-migration.json'),
    movedNoticePath: join(legacyRoot, 'MOVED.txt'),
    updateCacheRoot,
    legacyPaths: Object.freeze({
      archiveTimesPath: join(legacyRoot, 'archive-times.json'),
      settingsPath: join(legacyRoot, 'settings.json'),
      pendingPath: join(legacyRoot, 'pending-purges.json'),
      updateStatePath: join(legacyRoot, 'update-state.json'),
      trashRoot: join(legacyRoot, 'trash'),
      updateCacheRoot: join(legacyRoot, 'update-cache'),
    }),
  };
  return Object.freeze(layout);
}

/**
 * The read/write view of a layout before a category migration completed: every
 * document and the trash resolve to the legacy root, so the plugin stays fully
 * usable at any crash point (and after a migration that needs review).
 * @param layout - resolved layout.
 * @returns a frozen legacy-document view.
 */
export function legacyDocumentView(layout) {
  return Object.freeze({
    ...layout,
    categorized: false,
    trashRoot: layout.legacyPaths.trashRoot,
    archiveTimesPath: layout.legacyPaths.archiveTimesPath,
    settingsPath: layout.legacyPaths.settingsPath,
    pendingPath: layout.legacyPaths.pendingPath,
    updateStatePath: layout.legacyPaths.updateStatePath,
    updateCacheRoot: layout.legacyPaths.updateCacheRoot,
  });
}
