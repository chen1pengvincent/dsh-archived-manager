/**
 * Session catalog: where each archived session's log lives and how a read-only
 * row is described.
 *
 * Preferred source is the public `ctx.sessionPersistence` snapshot
 * `location` (backend-resolved log path) plus
 * `ctx.sessionProjections.getProjectionsFromCache` for titles/last-prompt
 * metadata. The historical directory scan and projection-file read remain as
 * fallbacks for compositions without those services; `/health` reports which
 * source is active.
 */
import { promises as fs } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ManagerError } from '../contracts/errors.js';
import { assertId } from '../contracts/validation.js';
import { assertDirectory, inspectSession, lightSessionStats, protectedContent } from './inspection.js';
import { boundaryFor, canonicalizePath } from '../platform/paths.js';
import { service } from '../platform/service.js';
import { workspaceDirectories } from '../workspace/registry.js';

const COLD_TITLE_BUDGET = 2 * 1024 * 1024;
const MAX_COLD_TITLE_LOG = 256 * 1024;

/**
 * @param options.ctx - host context.
 * @param options.layout - resolved document layout (fallback roots).
 * @param options.support - leaf helpers.
 */
export function createCatalog({ ctx, layout, support }) {
  const home = layout.home;
  const sessionsRoot = layout.sessionsRoot;
  const projcacheRoot = layout.projcacheRoot;
  const { dirStats, latestLog } = support;
  let attachmentCache, attachmentScan;
  // Roots observed on concrete artifacts during this process (used when a
  // composition exposes no backend root and lists no snapshots, e.g. test and
  // headless fixtures).
  const observedRoots = new Set();
  let baseRootsCache;

  async function realpathIfPossible(path) {
    try { return await fs.realpath(path); }
    catch { return resolve(path); }
  }

  /** The root of a session artifact directory: `<root>/<project>/<session-id>`. */
  function sessionRootOf(directory) {
    return dirname(dirname(resolve(directory)));
  }

  /** The root of a materialized log path: `<root>/<project>/<session-id>/<file>`. */
  function rootOfLogPath(logPath) {
    return dirname(dirname(dirname(resolve(logPath))));
  }

  /**
   * The session roots this host currently uses.
   *
   * An explicit plugin `sessionsRoot` override is authoritative. Otherwise the
   * public `sessionPersistence` service decides: the JSONL backend exposes its
   * resolved root, and materialized snapshots carry `location.path`. Snapshots
   * and roots observed on artifacts during this process are included so a
   * custom root works even when no session exists at the moment of the call.
   * Compositions without any evidence keep the historical layout root.
   * @returns {Promise<Set<string>>} canonical root paths.
   */
  async function hostSessionRoots() {
    if (layout.sessionsRootConfigured) return new Set([await realpathIfPossible(layout.sessionsRoot)]);
    // Resolving backend roots through `persistence.list()` on every boundary
    // check would make a large archive O(n²); cache the backend-derived base for
    // a short interval while always unioning roots observed in this process.
    const now = Date.now();
    if (!baseRootsCache || now - baseRootsCache.at > 2000) {
      const base = new Set();
      const persistence = service(ctx, 'sessionPersistence');
      let exposedRoot;
      try {
        const candidate = typeof persistence?.root === 'string' ? persistence.root
          : typeof persistence?.config?.root === 'string' ? persistence.config.root : undefined;
        if (typeof candidate === 'string' && candidate.trim() !== '') exposedRoot = candidate;
      } catch { /* fall through to snapshots */ }
      if (exposedRoot !== undefined) base.add(await realpathIfPossible(exposedRoot));
      try {
        const list = typeof persistence?.list === 'function' ? await persistence.list() : [];
        for (const snapshot of list ?? []) {
          const location = snapshot?.location;
          if (location?.kind === 'jsonl' && typeof location.path === 'string' && location.path !== '') {
            base.add(await realpathIfPossible(rootOfLogPath(location.path)));
          }
        }
      } catch { /* keep the roots already known */ }
      baseRootsCache = { at: now, roots: base };
    }
    const roots = new Set(baseRootsCache.roots);
    for (const root of observedRoots) roots.add(root);
    if (roots.size === 0) roots.add(await realpathIfPossible(layout.sessionsRoot));
    return roots;
  }

  /**
   * Trusted boundary root for one session or quarantine directory. Session
   * directories under a host-resolved root use that root; quarantine and other
   * layout-owned paths keep `boundaryFor`.
   */
  async function sessionBoundary(directory) {
    const candidate = await realpathIfPossible(sessionRootOf(directory));
    const roots = await hostSessionRoots();
    if (roots.has(candidate)) return candidate;
    return boundaryFor(layout, directory);
  }

  /** Canonical session root that owns one session artifact directory. */
  async function originRootOf(directory) {
    return realpathIfPossible(sessionRootOf(directory));
  }
  async function sessionDirs() {
    const map = new Map();
    let projects;
    try {
      await assertDirectory(sessionsRoot, sessionsRoot);
      projects = await fs.readdir(sessionsRoot, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return map;
      throw error;
    }
    for (const project of projects) {
      if (!project.isDirectory() && !project.isSymbolicLink()) continue;
      const projectPath = join(sessionsRoot, project.name);
      let entries;
      try {
        await assertDirectory(sessionsRoot, projectPath);
        entries = await fs.readdir(projectPath, { withFileTypes: true });
      } catch (error) {
        // An unreadable project may contain the requested id. Never call it
        // missing and clear its registry record on incomplete enumeration.
        throw error;
      }
      for (const entry of entries) {
        if (map.has(entry.name)) map.set(entry.name, null);
        else map.set(entry.name, join(projectPath, entry.name));
      }
    }
    return map;
  }

  async function physicalRoot() {
    return await fs.realpath(sessionsRoot).catch(() => resolve(sessionsRoot));
  }

  async function locate(id, dirs) {
    // Preferred: the public backend-resolved artifact location. It comes from
    // the configured persistence root (never a hardcoded ~/.dsh/sessions) and a
    // later root change cannot misplace the log. The directory's basename must
    // still name this session, and destructive work re-verifies its contents.
    const persistence = service(ctx, 'sessionPersistence');
    if (typeof persistence?.stat === 'function') {
      let snapshot;
      try { snapshot = await persistence.stat(id); }
      catch (error) {
        // Only a proven absence means "missing". Any other stat failure is
        // unconfirmed: fail closed so cleanup cannot clear the archive record.
        const absent = error?.code === 'ENOENT' || error?.name === 'SessionPersistenceNotFoundError' || error?.name === 'SessionPersistenceMissingError';
        if (!absent) throw protectedContent('无法确认会话位置：' + (error?.message || 'stat failed'));
        snapshot = undefined;
      }
      if (snapshot === undefined) return undefined;
      const location = snapshot.location;
      if (location && location.kind === 'jsonl' && typeof location.path === 'string') {
        // A public service may spell the configured home through a symlink
        // (`$TMPDIR`); re-spell only the root prefix before the boundary check.
        const directory = canonicalizePath(layout, dirname(location.path));
        const name = basename(directory);
        const bare = id.replace(/^session-/, '');
        if (![bare, 'session-' + bare, id].includes(name)) throw protectedContent('会话位置与会话不符');
        observedRoots.add(await originRootOf(directory));
        await assertDirectory(await sessionBoundary(directory), directory);
        return directory;
      }
      // No materialized artifact: fall through to the directory scan.
    }
    const map = dirs || (await sessionDirs());
    const candidates = [id];
    if (id.startsWith('session-')) candidates.push(id.slice('session-'.length));
    else candidates.push('session-' + id);
    if (candidates.filter((candidate) => map.has(candidate)).length > 1) throw protectedContent('存在重复会话目录');
    for (const candidate of candidates) {
      const found = map.get(candidate);
      if (found !== undefined) {
        if (found === null) throw protectedContent('存在重复会话目录');
        observedRoots.add(await originRootOf(found));
        await assertDirectory(await sessionBoundary(found), found);
        return found;
      }
    }
    return undefined;
  }

  async function metadataOf(id, header) {
    // An archived id from a corrupt or foreign workspace record must never
    // become a file path below the projection-cache root.
    try { assertId(id); } catch { return {}; }
    // Preferred: the public zero-I/O projection read, identity-bound to the
    // snapshot header (no log open, no projection-file parsing).
    const projections = service(ctx, 'sessionProjections');
    if (header && typeof projections?.getProjectionsFromCache === 'function') {
      try {
        let block = projections.getProjectionsFromCache(header, ['title', 'sessionListMetadata']);
        if (block === undefined) block = projections.getProjectionsFromCache(header, ['title', 'sessionListMetadata'], { acceptLowerFormatVersion: true });
        if (block?.values) {
          const result = {};
          const title = block.values.title;
          const lastPromptAt = block.values.sessionListMetadata?.lastPromptAt;
          if (typeof title === 'string' && title.trim() !== '') result.title = title;
          if (typeof lastPromptAt === 'number' && isFinite(lastPromptAt)) result.lastPromptAt = lastPromptAt;
          if (Object.keys(result).length > 0) return result;
        }
      } catch { /* fall back to the historical projection-file read */ }
    }
    const bare = id.startsWith('session-') ? id.slice('session-'.length) : id;
    const result = {};
    for (const candidate of bare === id ? [id] : [bare, id]) {
      try {
        const parsed = JSON.parse(await fs.readFile(join(projcacheRoot, candidate + '.json'), 'utf8'));
        const rows = parsed && parsed.record && parsed.record.rows ? parsed.record.rows : {};
        const title = rows.title ? rows.title.val : undefined;
        const lastPromptAt = rows.sessionListMetadata && rows.sessionListMetadata.val
          ? rows.sessionListMetadata.val.lastPromptAt
          : undefined;
        if (result.title === undefined && typeof title === 'string' && title.trim() !== '') result.title = title;
        if (result.lastPromptAt === undefined && typeof lastPromptAt === 'number' && isFinite(lastPromptAt)) {
          result.lastPromptAt = lastPromptAt;
        }
        if (result.title !== undefined && result.lastPromptAt !== undefined) return result;
      } catch {
        /* next candidate */
      }
    }
    return result;
  }

  function createWorkspaceLookup() {
    let byPath, registry;
    const key = (path) => path.replace(/[\\/]+$/, '');
    const viewOf = (entity, fallbackPath) => {
      const directories = workspaceDirectories(registry, entity);
      return { id: entity.id, title: entity.title, path: directories[0] ?? fallbackPath };
    };
    const fallback = (cwd) => ({ id: undefined, title: basename(cwd) || cwd, path: cwd });
    /**
     * @param cwd - recorded Session directory, used only for display/legacy lookup.
     * @param options.sessionId - live archived Session whose durable owner is authoritative.
     * @param options.workspaceId - owner captured before a trash move detached the Session.
     * @param options.allowPathFallback - allow directory inference for an old trash
     *   row that predates the recorded workspaceId.
     */
    return (cwd, { sessionId, workspaceId, allowPathFallback = false } = {}) => {
      registry ??= service(ctx, 'workspaceRegistry');
      if (typeof sessionId === 'string' && typeof registry?.resolveBySession === 'function') {
        try {
          const owner = registry.resolveBySession(sessionId);
          if (owner) return viewOf(owner, typeof cwd === 'string' ? cwd : undefined);
        } catch { /* fall back to the recorded directory */ }
      }
      if (typeof workspaceId === 'string' && workspaceId !== '') {
        try {
          const owner = typeof registry?.get === 'function'
            ? registry.get(workspaceId)
            : typeof registry?.list === 'function' ? registry.list().find((entity) => entity?.id === workspaceId) : undefined;
          if (owner) return viewOf(owner, typeof cwd === 'string' ? cwd : undefined);
        } catch { /* treat a vanished workspace as unrecorded */ }
      }
      if (typeof cwd !== 'string') return undefined;
      // DSH 0.4 decouples Session membership from directories and several
      // Workspaces may share one. Never invent ownership from a matching path
      // once the registry exposes session accounting.
      const ownershipAware = typeof registry?.resolveBySession === 'function';
      if (ownershipAware && (workspaceId || !allowPathFallback)) return fallback(cwd);
      if (!byPath) {
        const entries = new Map();
        for (const entity of typeof registry?.list === 'function' ? registry.list() : []) {
          const directories = workspaceDirectories(registry, entity);
          if (directories.length === 0) continue;
          const entry = { id: entity.id, title: entity.title, path: directories[0] };
          for (const directory of directories) {
            const path = key(directory);
            if (!entries.has(path)) entries.set(path, entry);
          }
        }
        byPath = entries;
      }
      return byPath.get(key(cwd)) ?? fallback(cwd);
    };
  }

  async function snapshots() {
    const persistence = service(ctx, 'sessionPersistence');
    if (!persistence || typeof persistence.list !== 'function') return new Map();
    try {
      const list = await persistence.list();
      return new Map(list.map((snapshot) => [snapshot.header.id, snapshot]));
    } catch {
      return new Map();
    }
  }

  async function sessionLogStats(directory, id, coldTitle) {
    try {
      const boundary = await sessionBoundary(directory);
      const stats = await lightSessionStats(boundary, directory);
      let title;
      const budget = Math.min(MAX_COLD_TITLE_LOG, coldTitle?.remaining ?? 0);
      if (stats.sizeKnown && stats.bytes > 0 && stats.bytes <= budget) {
        coldTitle.remaining -= stats.bytes;
        try {
          const checked = await inspectSession(boundary, directory, id, { allowUnknown: true, maxDecodedBytes: budget });
          title = latestLog(checked)?.title;
        } catch { /* large or unreadable cold log; keep the native metadata or ID */ }
      }
      return { ...stats, title };
    } catch (error) {
      return { bytes: 0, sizeKnown: false, missing: error.code === 'ENOENT', warning: error.code === 'ENOENT' ? '会话日志已不存在' : '无法核对会话日志' };
    }
  }

  async function attachmentStats() {
    if (attachmentCache && Date.now() - attachmentCache.at < 60_000) return attachmentCache.value;
    return attachmentScan ??= dirStats(layout.attachmentsRoot).then((value) => {
      attachmentCache = { at: Date.now(), value };
      return value;
    }).finally(() => { attachmentScan = undefined; });
  }

  return {
    COLD_TITLE_BUDGET,
    sessionDirs,
    physicalRoot,
    hostSessionRoots,
    sessionBoundary,
    originRootOf,
    locate,
    metadataOf,
    createWorkspaceLookup,
    snapshots,
    sessionLogStats,
    attachmentStats,
  };
}
