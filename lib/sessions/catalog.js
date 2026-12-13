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
import { assertDirectory, inspectSession, lightSessionStats, protectedContent } from './inspection.js';
import { boundaryFor, canonicalizePath } from '../platform/paths.js';

const COLD_TITLE_BUDGET = 2 * 1024 * 1024;
const MAX_COLD_TITLE_LOG = 256 * 1024;

function service(ctx, name) {
  try { return ctx.get(name); }
  catch { return undefined; }
}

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
        await assertDirectory(boundaryFor(layout, directory), directory);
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
        await assertDirectory(boundaryFor(layout, found), found);
        return found;
      }
    }
    return undefined;
  }

  async function metadataOf(id, header) {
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
    let byPath;
    const key = (path) => path.replace(/[\\/]+$/, '');
    return (cwd) => {
      if (typeof cwd !== 'string') return undefined;
      if (!byPath) {
        const registry = service(ctx, 'workspaceRegistry');
        const entries = new Map();
        for (const entity of typeof registry?.list === 'function' ? registry.list() : []) {
          if (typeof entity?.path !== 'string') continue;
          const path = key(entity.path);
          if (!entries.has(path)) entries.set(path, { id: entity.id, title: entity.title, path: entity.path });
        }
        byPath = entries;
      }
      return byPath.get(key(cwd)) ?? { id: undefined, title: basename(cwd) || cwd, path: cwd };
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
      const stats = await lightSessionStats(boundaryFor(layout, directory), directory);
      let title;
      const budget = Math.min(MAX_COLD_TITLE_LOG, coldTitle?.remaining ?? 0);
      if (stats.sizeKnown && stats.bytes > 0 && stats.bytes <= budget) {
        coldTitle.remaining -= budget;
        try {
          const checked = await inspectSession(boundaryFor(layout, directory), directory, id, { allowUnknown: true, maxDecodedBytes: budget });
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
    locate,
    metadataOf,
    createWorkspaceLookup,
    snapshots,
    sessionLogStats,
    attachmentStats,
  };
}