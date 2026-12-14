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
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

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

/** realpath when the path exists, otherwise its resolved spelling. */
function realpathIfPossible(path) {
  try { return realpathSync(path); }
  catch { return resolve(path); }
}

/**
 * Re-spell a path whose leading root is written through a symlink: when `from`
 * is the configured spelling and `to` the resolved one, map the same suffix.
 * This is purely lexical for the root prefix and never follows links below it.
 */
function mapRootSpelling(path, from, to) {
  const target = resolve(path);
  if (typeof from !== 'string' || typeof to !== 'string' || from === to) return target;
  if (target === from) return to;
  if (target.startsWith(from + sep)) return join(to, target.slice(from.length + 1));
  return target;
}

/** Whether `path` is `root` or lies below it (lexically). */
function within(root, path) {
  if (!root) return false;
  const suffix = relative(root, path);
  return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep));
}

/**
 * Resolve the complete document layout once per manager.
 * @param ctx - host context (never stored by lower modules).
 * @param options - coarse root overrides (`home`, `sessionsRoot`, `stateRoot`,
 *   `trashRoot`, `updateCacheRoot`, `backupRoot`, `legacyRoot`, `forceCategories`).
 * @returns frozen layout describing every document path.
 */
export function resolveLayout(ctx, options = {}) {
  const configured = resolve(options.home ?? resolveHome(ctx));
  // `configuredHome` is the spelling public services may return; `home` is the
  // canonical spelling every plugin-owned root uses. A path that only differs
  // by this root prefix is re-spelled, never blindly realpathed.
  const home = realpathIfPossible(configured);
  const aliases = [];
  const canonicalRoot = (path) => {
    const mapped = mapRootSpelling(path, configured, home);
    const canonical = realpathIfPossible(mapped);
    if (mapped !== canonical && !aliases.some(([from, to]) => from === mapped && to === canonical)) aliases.push([mapped, canonical]);
    return canonical;
  };
  const dshPath = service(ctx, 'dshPath');
  const legacyRoot = canonicalRoot(override(options.legacyRoot) ?? join(home, OWNER));
  const categoryOverrides = options.stateRoot || options.trashRoot || options.updateCacheRoot || options.backupRoot || options.sessionsRoot;
  // Without a category provider and without explicit overrides the historical
  // layout is authoritative and no migration runs (unit tests/headless hosts).
  const categorized = typeof dshPath === 'function' || Boolean(categoryOverrides) || options.forceCategories === true;
  const category = (name, ...segments) => {
    if (typeof dshPath === 'function') {
      try { return canonicalRoot(dshPath(name, OWNER, ...segments)); }
      catch { /* fall through to the equivalent default path */ }
    }
    return join(home, name, OWNER, ...segments);
  };
  const stateRoot = canonicalRoot(override(options.stateRoot) ?? (categorized ? category('state') : legacyRoot));
  const dataRoot = canonicalRoot(override(options.trashRoot) ?? (categorized ? category('data') : legacyRoot));
  const cacheRoot = canonicalRoot(override(options.updateCacheRoot) ?? (categorized ? category('cache') : legacyRoot));
  const backupRoot = canonicalRoot(override(options.backupRoot) ?? (categorized ? category('backup') : legacyRoot));
  const trashRoot = categorized && !override(options.trashRoot)
    ? join(dataRoot, 'trash')
    : canonicalRoot(override(options.trashRoot) ?? join(legacyRoot, 'trash'));
  const updateCacheRoot = categorized && !override(options.updateCacheRoot)
    ? join(cacheRoot, 'update-cache')
    : canonicalRoot(override(options.updateCacheRoot) ?? join(legacyRoot, 'update-cache'));
  const document = (name) => categorized ? join(stateRoot, name) : join(legacyRoot, name);
  // Trash is materialized in whichever root held a batch: the category/override
  // root plus the legacy root (unverifiable or pending batches stay there). The
  // list is preserved by `legacyDocumentView` so a failed/read-only migration
  // never hides batches already moved to the category root.
  const legacyTrashRoot = join(legacyRoot, 'trash');
  const trashRoots = Object.freeze([...new Set([trashRoot, ...(categorized ? [legacyTrashRoot] : [])])]);
  // Top-level legacy locations (`sessions/`, `attachments/`, `storages/`) are
  // already public per dsh-home-paths; derive them from the resolved home so a
  // symlinked home (/tmp -> /private/tmp) never produces two spellings of the
  // same root, which would trip the verified-directory boundary check.
  const configuredSessionsRoot = override(options.sessionsRoot);
  const sessionsRoot = canonicalRoot(configuredSessionsRoot ?? join(home, 'sessions'));
  const attachmentsRoot = join(home, 'attachments');
  // Include the configured→canonical home alias even when no other root was
  // re-spelled, so callers can canonicalize a public-service path cheaply.
  if (configured !== home && !aliases.some(([from]) => from === configured)) aliases.push([configured, home]);
  const layout = {
    home,
    configuredHome: configured,
    categorized,
    legacyRoot,
    owner: OWNER,
    sessionsRoot,
    // An operator override is authoritative for session boundaries/restores;
    // otherwise the public sessionPersistence root decides (see catalog).
    sessionsRootConfigured: Boolean(configuredSessionsRoot),
    attachmentsRoot,
    projcacheRoot: join(home, 'storages', 'session_projcache', 'sessions'),
    trashRoot,
    trashRoots,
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
    aliases: Object.freeze(aliases.map(([from, to]) => Object.freeze([from, to]))),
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

/**
 * Re-spell one path through the layout's root aliases (configured home and any
 * symlinked configured root). Only the root prefix is rewritten; components
 * below the root are never followed.
 * @param layout - resolved layout.
 * @param path - path from a public service or a caller.
 * @returns canonical spelling of the same (lexical) location.
 */
export function canonicalizePath(layout, path) {
  if (typeof path !== 'string' || path.length === 0) return path;
  let target = resolve(path);
  const aliases = layout.aliases ?? [];
  // Re-apply the alias table until it stabilizes: a path can be spelled through
  // a chain of symlinked roots (e.g. symlinked home → symlinked sessions root),
  // so one pass can stop at an intermediate spelling that is itself an alias.
  // The loop is lexical on root prefixes only and strictly bounded.
  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false;
    for (const [from, to] of aliases) {
      let next;
      if (target === from) next = to;
      else if (target.startsWith(from + sep)) next = join(to, target.slice(from.length + 1));
      if (next !== undefined && next !== target) { target = next; changed = true; }
    }
    if (!changed) break;
  }
  return target;
}

/**
 * Pick the trusted boundary root for one path: the deepest configured root
 * that contains it (home, sessions root, trash/state/cache/backup overrides or
 * the legacy root). Paths outside every configured root fall back to the home
 * boundary, which `assertDirectory` will refuse as out of range.
 * @param layout - resolved layout.
 * @param path - directory/file path about to be verified.
 * @returns boundary root path.
 */
export function boundaryFor(layout, path) {
  const target = canonicalizePath(layout, path);
  const roots = [
    layout.sessionsRoot,
    ...(layout.trashRoots ?? []),
    layout.trashRoot,
    layout.stateRoot,
    layout.backupDir,
    layout.updateCacheRoot,
    layout.legacyRoot,
    layout.attachmentsRoot,
    layout.home,
  ].filter((root) => typeof root === 'string' && root.length > 0);
  let best;
  for (const root of roots) {
    if (!within(root, target)) continue;
    if (!best || root.length > best.length) best = root;
  }
  return best ?? layout.home;
}
