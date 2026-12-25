/**
 * Read-only inventory views: the archive list and the pre-destructive
 * diagnostics. Both compose the catalog, trash and registry adapters; neither
 * mutates anything.
 */
import { ManagerError, errorReason } from '../contracts/errors.js';
import { boundaryFor } from '../platform/paths.js';

/**
 * @param options.catalog - catalog adapter.
 * @param options.registry - registry adapter.
 * @param options.trash - trash adapter.
 * @param options.support - leaf helpers.
 * @param options.occupancy - occupancy adapter.
 * @param options.layout - resolved layout.
 */
export function createListing({ catalog, registry, trash, support, occupancy, layout, syncArchiveTimes, worktrees }) {
  const COLD_TITLE_BUDGET = catalog.COLD_TITLE_BUDGET;
  const { sessionDirs, locate, snapshots, metadataOf, sessionLogStats, createWorkspaceLookup, attachmentStats } = catalog;
  const { archivedSet, agentOf, residentSession } = registry;
  const { listRemoved, getEntry } = trash;
  const { blocked, unfinished, activityOf, activitiesOf, diskCapability, lockHolder, normalizeDiagnose } = support;

  async function list() {
    const archive = archivedSet();
    if (archive === undefined) throw new ManagerError('storage', '归档登记暂不可用');
    const ids = [...archive];
    const [dirs, snap, times] = await Promise.all([
      ids.length ? sessionDirs() : undefined, ids.length ? snapshots() : undefined, syncArchiveTimes(),
    ]);
    const items = [];
    const coldTitle = { remaining: COLD_TITLE_BUDGET };
    const workspaceOf = createWorkspaceLookup();
    const removed = await listRemoved(coldTitle, workspaceOf);
    const pending = new Set(removed.filter(unfinished).map((entry) => entry.id));
    for (const id of ids) {
      let path, pathError;
      try { path = await locate(id, dirs); } catch (error) { pathError = error; }
      const snapshot = snap.get(id);
      const header = snapshot ? snapshot.header : undefined;
      const meta = await metadataOf(id, header);
      const worktree = header && worktrees ? await worktrees.observeHeader(header) : undefined;
      const logStats = path === undefined ? { bytes: 0, sizeKnown: !pathError } : await sessionLogStats(path, id, meta.title ? undefined : coldTitle);
      const activity = await activityOf(id);
      const agent = agentOf(id);
      const loaded = Boolean(agent);
      const running = agent?.status === 'running';
      const missing = path === undefined && !pathError;
      const unavailable = pathError ? blocked(pathError.code, pathError.message)
        : pending.has(id) ? blocked('repair-required', '已有未完成操作，请在隔离区处理')
        : true;
      const source = unavailable !== true ? unavailable : missing ? blocked('files-missing', '会话日志已缺失') : true;
      const cleanup = unavailable !== true ? unavailable : activity !== true ? activity
        : missing ? true : blocked('files-exist', '会话日志仍在原位置');
      const destructive = source !== true ? source
        : loaded ? blocked('restart-required', '会话仍由当前 DSH 进程加载，需完全退出并重新打开 DSH 后才能彻底删除')
        : activity !== true ? activity
        : diskCapability(logStats);
      // Unarchiving is a registry edit, not a file operation: a missing log must
      // not block it (native DSH allows unarchiving when the session is gone).
      const unarchive = unavailable !== true ? unavailable
        : running ? blocked('running', '会话正在运行')
        : true;
      const sizeBytes = logStats.bytes;
      const logMtime = logStats.lastUsedAt;
      const lastUsedAt = meta.lastPromptAt !== undefined
        ? meta.lastPromptAt
        : typeof logMtime === 'number' ? logMtime : null;
      const archivedAt = typeof times[id] === 'number' ? times[id] : null;
      items.push({
        id,
        missing,
        capabilities: { unarchive, hide: destructive, purge: destructive, forget: cleanup },
        ...(pathError ? { protected: true, protectionReason: pathError.message } : {}),
        path,
        title: meta.title || logStats.title || id,
        workspace: workspaceOf(header ? header.cwd : undefined, { sessionId: id }),
        createdAt: header && typeof header.createdAt === 'number' ? header.createdAt : null,
        lastUsedAt,
        archivedAt,
        sizeBytes,
        sizeKnown: logStats.sizeKnown,
        ...(worktree ? { worktree } : {}),
        ...(logStats.warning ? { sizeWarning: logStats.warning } : {}),
        resident: await residentSession(id),
        loaded,
        running,
      });
    }
    items.sort((a, b) => (b.lastUsedAt || b.createdAt || 0) - (a.lastUsedAt || a.createdAt || 0) || a.id.localeCompare(b.id));
    const attachments = await attachmentStats();
    return { items, removed, removedWarnings: removed.warnings || [], attachments };
  }

  async function diagnose(input) {
    const targets = normalizeDiagnose(input);
    let dirs, dirsError;
    if (targets.some((target) => !target.batch)) {
      try { dirs = await sessionDirs(); }
      catch (error) { dirsError = error; }
    }
    const items = [];
    let holderBudget = 8;
    let snapshotsById;
    if (targets.some((target) => !target.batch) && worktrees) {
      snapshotsById = await snapshots().catch(() => new Map());
    }
    for (const target of targets) {
      const id = target.id;
      const agent = agentOf(id);
      const running = agent?.status === 'running';
      const loaded = Boolean(agent);
      const activities = await activitiesOf(id);
      let path, pathError;
      if (target.batch) {
        try { path = (await getEntry(target)).directory; } catch (error) { pathError = error; }
      } else if (dirsError) {
        pathError = dirsError;
      } else {
        try { path = await locate(id, dirs); } catch (error) { pathError = error; }
      }
      let lock, holder;
      if (path !== undefined) {
        try { lock = await occupancy.lockStatus(boundaryFor(layout, path), path); }
        catch (error) {
          // Only a coded refusal may explain itself; an unexpected internal
          // failure must not leak its message into the user-facing reason.
          const reason = errorReason(error);
          lock = { state: 'unknown', ...(reason !== undefined ? { reason } : {}) };
        }
        if (lock?.state === 'busy' && holderBudget > 0) {
          holderBudget -= 1;
          holder = await lockHolder(lock.path);
        }
      }
      const state = pathError ? 'unavailable'
        : path === undefined ? 'missing'
        : running ? 'running'
        : activities.length > 0 ? 'activity'
        : loaded ? 'loaded'
        : lock?.state === 'busy' ? 'external'
        : lock?.state === 'unknown' ? 'unknown'
        : 'free';
      const header = snapshotsById?.get(id)?.header;
      const worktree = header ? await worktrees.observeHeader(header) : undefined;
      items.push({
        id,
        state,
        loaded,
        running,
        activities,
        ...(worktree ? { worktree } : {}),
        ...(lock ? { lock: { state: lock.state, ...(lock.reason ? { reason: lock.reason } : {}) } } : {}),
        ...(holder ? { holder } : {}),
        ...(pathError ? { code: pathError.code || 'protected-content', reason: pathError.message } : {}),
      });
    }
    return { items };
  }

  return { list, diagnose };
}
