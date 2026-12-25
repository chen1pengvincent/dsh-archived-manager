/**
 * The destructive state machine: preview -> confirm -> commit for hide,
 * purge, forget, unarchive, restore, discard, repair and retention.
 *
 * Safety contract (preserved from 0.4.4): every target is re-read and verified
 * by container format and file identity before a move/delete; moves are
 * per-file link+unlink with an exclusive destination; deletes are never
 * recursive; quarantine manifests journal every phase so a crash is
 * repairable; occupancy is checked before a destructive preview and again at
 * commit. Projection-cache cleanup runs only after the logs are gone and the
 * archive registry is clear, and only with identity proof (fail-soft).
 */
import { promises as fs } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { ManagerError } from '../contracts/errors.js';
import { assertId, BATCH_RE, MAX_IDS, normalizeIds } from '../contracts/validation.js';
import { stamp } from '../platform/identity.js';
import * as durable from '../platform/durable-write.js';
import { RETENTION_DAYS, retentionDays } from '../state/settings.js';
import { boundaryFor, canonicalizePath } from '../platform/paths.js';
import { assertDirectory, deleteSession, inspectSession, moveSession, protectedContent, readRegularFile, verifyInspection } from './inspection.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const PREVIEW_ACTIONS = new Set(['hide', 'purge', 'restore', 'discard', 'empty', 'retention']);
const PREVIEW_TTL = 5 * 60 * 1000;
const MAX_PREVIEWS = 8;
const RESTART_REASON = '会话仍由当前 DSH 进程加载，需完全退出并重新打开 DSH 后才能彻底删除';

export function createOperations(options) {
  const { layout, catalog, registry, trash, pending, support, occupancy, serial, syncArchiveTimes, readSettings, writeSettings, cleanupProjection, observeWorktrees } = options;
  const { trashRoot } = layout;
  const { sessionDirs, locate, snapshots, metadataOf, sessionBoundary, originRootOf, hostSessionRoots } = catalog;
  const { archivedSet, archived, runningAgent, residentSession, agentOf, ownerOf, clearRegistry, reattach, unarchiveSession } = registry;
  const { readManifest, saveManifest, readTrashEntries, unfinishedTrashIds, getEntry, trashCohort, trashResult } = trash;
  const { read: readPendingEntries, add: addPendingEntries, remove: removePendingEntries, clear: clearPendingEntries, convertToRemoved: convertPendingToRemoved } = pending;
  const { blocked, unfinished, activityOf, diskCapability, resultError, withOccupancy, inventory, latestLog, existsOnDisk } = support;
  const previews = new Map();

  async function archivePath(id, dirs) {
    const ids = archivedSet();
    if (!ids) throw new ManagerError('storage', '归档登记暂不可用');
    if (!ids.has(id)) throw new ManagerError('not-archived', '会话已离开归档列表，请刷新');
    return locate(id, dirs);
  }

  /**
   * Resolve the session directory a quarantine entry restores to.
   *
   * The target root is derived from the recorded original path (not from the
   * plugin's layout root: the host `sessionPersistence` root may be custom),
   * and must be one of the host's current session roots. A changed host root is
   * reported as `migration-required` before any move happens.
   */
  async function originalPath(entry) {
    if (typeof entry.original !== 'string') throw protectedContent('原位置无效');
    // Older manifests (or operators) may spell the path through symlinked roots;
    // re-spell the root prefix deterministically before validating the directory.
    const canonical = canonicalizePath(layout, entry.original);
    const bare = entry.id.replace(/^session-/, '');
    if (![bare, 'session-' + bare].includes(basename(canonical))) throw protectedContent('原目录与会话不符');
    const project = basename(dirname(canonical));
    if (!project || project === '.' || project === '..') throw protectedContent('原位置无效');
    const root = await originRootOf(canonical);
    const currentRoots = await hostSessionRoots();
    if (!currentRoots.has(root)) {
      throw new ManagerError('migration-required', '原会话目录已变化，无法自动还原；请在插件管理器处理，或清理该条记录');
    }
    const original = join(root, project, basename(canonical));
    try {
      await assertDirectory(root, root);
      // The project directory may legitimately be absent (a restore recreates
      // it; a purge repair runs after the log directory is gone). Verify it
      // when present, but never mistake absence for an unsafe path.
      try { await assertDirectory(root, dirname(original)); }
      catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
    catch (error) {
      if (error?.code === 'protected-content') {
        throw new ManagerError('migration-required', '原会话目录已变化或无法验证，无法自动还原；请在插件管理器处理，或清理该条记录');
      }
      throw error;
    }
    return { original, root };
  }

  async function inspectTarget(path, id) {
    try {
      return await inspectSession(await sessionBoundary(path), path, id);
    } catch (error) {
      if (error?.code === 'ENOENT') throw new ManagerError('files-missing', '会话日志已缺失，请刷新后单独清理失效记录');
      throw error;
    }
  }

  /**
   * Best-effort projection-cache cleanup after a repair finishes a deletion.
   * The identity-checked adapter fails soft; a skipped cleanup never changes
   * the repair outcome.
   */
  async function cleanupProjectionSafe(id, header) {
    if (typeof cleanupProjection !== 'function' || !header) return undefined;
    try { return await cleanupProjection(id, header); }
    catch { return undefined; }
  }

  const projectionFields = (projection) => (projection
    ? { projectionCache: projection.status, ...(projection.warning ? { projectionCacheWarning: projection.warning } : {}) }
    : {});

  async function discardEntry(target, revisions) {
    const { batch } = target;
    const { checked, entry, manifest, fingerprint } = await planTarget('discard', target);
    confirmRevision(revisions, target, checked, entry);
    const bytes = checked.files.reduce((sum, file) => sum + file.size, 0);
    const origin = latestLog(checked)?.header?.origin;
    let started = false, deleted = false, projection;
    try {
      await withOccupancy(checked, async (held) => {
        entry.phase = 'deleting';
        entry.moveFiles = inventory(checked);
        entry.logDirectory = { dev: checked.dev, ino: checked.ino };
        const stagedFingerprint = await saveManifest(batch, manifest, fingerprint);
        started = true;
        const header = latestLog(held.inspection)?.header;
        await deleteSession(held.inspection);
        deleted = true;
        manifest.entries.splice(manifest.entries.indexOf(entry), 1);
        await saveManifest(batch, manifest, stagedFingerprint);
        projection = await cleanupProjection(target.id, header);
      });
      await removePendingEntries([{ id: target.id, scope: 'removed', batch }]).catch(() => {});
      return { ...target, ok: true, action: 'discard', bytes, ...(origin ? { origin } : {}), ...(projection ? { projectionCache: projection.status, ...(projection.warning ? { projectionCacheWarning: projection.warning, warning: projection.warning } : {}) } : {}) };
    } catch (error) {
      const result = resultError(error, 'discard', target, deleted ? {
        partial: true, bytes, logsDeleted: true, code: 'manifest-pending', error: '会话日志已永久删除，隔离登记尚待核对', ...(origin ? { origin } : {})
      } : started ? { partial: true, ...(origin ? { origin } : {}) } : {});
      if (!result.partial && ['occupied', 'occupancy-unavailable', 'running', 'restart-required'].includes(result.code)) {
        await addPendingEntries([{
          id: target.id, scope: 'removed', batch, title: entry.title || target.id,
        }], { code: result.code, message: result.error }).catch(() => {});
      }
      return result;
    }
  }

  async function discardTargets(targets, revisions) {
    const results = [];
    for (const target of targets) {
      try { results.push(await discardEntry(target, revisions)); }
      catch (error) {
        const result = resultError(error, 'discard', target);
        if (!result.partial && ['occupied', 'occupancy-unavailable', 'running', 'restart-required'].includes(result.code)) {
          await addPendingEntries([{
            id: target.id, scope: 'removed', batch: target.batch, title: target.title || target.id,
          }], { code: result.code, message: result.error }).catch(() => {});
        }
        results.push(result);
      }
    }
    return trashResult(results);
  }

  async function sweepTrash() {
    return serial(async () => {
      const { trashRetentionDays: days } = await readSettings();
      if (days === 0) return trashResult([]);
      const cutoff = Date.now() - days * DAY_MS;
      const { entries, warnings } = await readTrashEntries();
      const targets = trashCohort(entries, 'retention', cutoff).filter((entry) => !unfinished(entry));
      const report = await discardTargets(targets.map(({ id, batch }) => ({ id, batch })));
      for (const warning of warnings) {
        report.results.push({ batch: warning.batch, ok: false, code: 'protected-content', error: warning.reason });
        report.failed++;
      }
      return report;
    });
  }

  async function saveSettings(payload) {
    const days = retentionDays(payload?.trashRetentionDays);
    return serial(async () => {
      let targets = [], revisions;
      if (days !== 0) {
        if (!payload.previewToken || !Array.isArray(payload.items)) throw new ManagerError('confirm', '请先核对现有隔离会话');
        targets = payload.items.length ? entriesFrom(payload.items, Number.MAX_SAFE_INTEGER) : [];
        revisions = await confirmPreview(payload.previewToken, 'retention', targets, days);
      }
      await writeSettings(days);
      return { settings: { trashRetentionDays: days }, swept: await discardTargets(targets, revisions) };
    });
  }

  async function unarchive(ids) {
    const targets = normalizeIds(ids);
    return serial(async () => {
      const pending = await unfinishedTrashIds();
      const results = [];
      for (const id of targets) {
        try {
          if (pending.has(id)) throw new ManagerError('repair-required', '已有未完成操作，请在隔离区处理');
          if (await runningAgent(id)) throw new ManagerError('running', 'session is running; stop it first');
          // Native registry semantics: unarchiving only edits the archive set and
          // runs no session-existence check, so an entry whose log is gone still
          // resolves. Destructive actions stay blocked with `files-missing`.
          const archive = archivedSet();
          if (!archive) throw new ManagerError('storage', '归档登记暂不可用');
          if (!archive.has(id)) throw new ManagerError('not-archived', '会话已离开归档列表，请刷新');
          // Match the list capability: a session whose location is protected or
          // unverifiable is never unarchived through a direct route call. A
          // missing log stays allowed (native DSH permits unarchiving it).
          await locate(id);
          await unarchiveSession(id);
          const remaining = archivedSet();
          if (!remaining || remaining.has(id)) throw new ManagerError('registry-pending', '宿主未确认取消归档');
          await syncArchiveTimes();
          results.push({ id, ok: true, action: 'unarchive' });
        } catch (error) { results.push(resultError(error, 'unarchive', { id })); }
      }
      return results;
    });
  }

  async function discard(items, confirm, previewToken) {
    if (confirm !== 'DISCARD') throw new ManagerError('confirm', 'confirmation missing');
    const targets = entriesFrom(items);
    return serial(async () => {
      const revisions = await confirmPreview(previewToken, 'discard', targets);
      return (await discardTargets(targets, revisions)).results;
    });
  }

  function inspectionRevision(checked, entry) {
    const identity = [checked.directory, checked.dev, checked.ino, checked.files.map((file) => [file.name, file.fingerprint, file.digest])];
    return createHash('sha256').update(JSON.stringify([identity, entry?.original, entry?.movedAt])).digest('hex');
  }

  function entriesFrom(items, limit = MAX_IDS) {
    if (!Array.isArray(items) || items.length === 0 || items.length > limit) throw new ManagerError('invalid', '隔离记录数量无效');
    const entries = items.map((item) => {
      if (typeof item?.batch !== 'string' || !BATCH_RE.test(item.batch)) throw new ManagerError('invalid', '隔离批次无效');
      return { id: assertId(item.id), batch: item.batch };
    });
    if (new Set(entries.map(targetKey)).size !== entries.length) throw new ManagerError('invalid', '隔离记录重复');
    return entries;
  }

  function targetKey(item) { return item.batch ? [item.batch, item.id].join('/') : item.id; }

  async function planTarget(action, target, dirs) {
    const { id } = target;
    const agent = agentOf(id);
    if (agent?.status === 'running') throw new ManagerError('occupied', '会话正在运行，请先停止当前回合');
    if (agent) throw new ManagerError('restart-required', RESTART_REASON);
    await occupancy.check(id);
    if (!target.batch) {
      const path = await archivePath(id, dirs);
      if (!path) throw new ManagerError('files-missing', '会话日志已缺失，请刷新后单独清理失效记录');
      return { title: (await metadataOf(id)).title, checked: await inspectTarget(path, id) };
    }
    const current = await getEntry(target);
    if (unfinished(current.entry)) throw new ManagerError('repair-required', '上次操作尚未完成，请先核对状态');
    if (action === 'restore') {
      // Resolves the host root and refuses a root that changed since the move.
      const { original } = await originalPath(current.entry);
      if (await existsOnDisk(original)) throw new ManagerError('exists', '原位置已存在会话目录');
    }
    return { ...current, title: current.entry.title, checked: await inspectTarget(current.directory, id) };
  }

  async function planPreview(action, input, cutoff) {
    const archive = action === 'hide' || action === 'purge';
    const global = action === 'empty' || action === 'retention';
    const removed = global ? await readTrashEntries() : undefined;
    const candidates = archive ? normalizeIds(input.ids).map((id) => ({ id }))
      : global ? trashCohort(removed.entries, action, cutoff)
      : entriesFrom(input.items);
    const dirs = archive ? await sessionDirs() : undefined;
    const pending = archive ? await unfinishedTrashIds() : new Set();
    const targets = [], excluded = [], revisions = new Map();
    for (const candidate of candidates) {
      const { id, batch, title } = candidate;
      const key = batch ? { id, batch } : { id };
      try {
        if (pending.has(id)) throw new ManagerError('repair-required', '已有未完成操作，请在隔离区处理');
        const plan = await planTarget(action, key, dirs);
        await occupancy.probe(plan.checked);
        const worktree = await observeWorktrees?.(plan.checked);
        targets.push({ ...key, title: plan.title || title || latestLog(plan.checked)?.title || id, bytes: plan.checked.files.reduce((sum, file) => sum + file.size, 0), ...(worktree ? { worktree } : {}) });
        const { logs, ...fileState } = plan.checked;
        revisions.set(targetKey(key), { target: key, fileState, revision: inspectionRevision(plan.checked, plan.entry) });
      } catch (error) { excluded.push({ ...key, title: title || id, code: error.code || 'storage', reason: error.message }); }
    }
    if (removed?.warnings) {
      for (const warning of removed.warnings) excluded.push({ batch: warning.batch, code: 'protected-content', reason: warning.reason });
    }
    return { targets, blocked: excluded, revisions, cohort: global ? candidates.map(targetKey) : undefined };
  }

  async function preview(payload) {
    const action = payload?.action;
    if (!PREVIEW_ACTIONS.has(action)) throw new ManagerError('invalid', '操作类型无效');
    const days = action === 'retention' ? retentionDays(payload.trashRetentionDays) : undefined;
    if (days === 0) throw new ManagerError('invalid', '关闭自动清理无需预览');
    const cutoff = days === undefined ? undefined : Date.now() - days * DAY_MS;
    const { revisions, cohort, ...summary } = await planPreview(action, payload, cutoff);
    while (previews.size >= MAX_PREVIEWS) previews.delete(previews.keys().next().value);
    const previewToken = randomUUID();
    previews.set(previewToken, { action, days, cutoff, revisions, cohort, expires: Date.now() + PREVIEW_TTL });
    return { action, ...summary, previewToken };
  }

  async function confirmPreview(token, action, targets, days) {
    if (token === undefined) {
      if (['purge', 'discard', 'empty', 'retention'].includes(action)) {
        throw new ManagerError('confirm', '请先预览并确认删除范围，再执行此操作');
      }
      return undefined;
    }
    const previous = previews.get(token);
    previews.delete(token);
    const keys = targets.map(targetKey);
    if (!previous || previous.expires < Date.now() || previous.action !== action || previous.days !== days || !sameTargets(previous.revisions.keys(), keys)) {
      throw changedScope();
    }
    try {
      if (previous.cohort) {
        const current = trashCohort((await readTrashEntries()).entries, action, previous.cutoff);
        if (!sameTargets(previous.cohort, current.map(targetKey))) throw changedScope();
      }
      const archivedAction = action === 'hide' || action === 'purge';
      const dirs = archivedAction ? await sessionDirs() : undefined;
      for (const { target, fileState, revision } of previous.revisions.values()) {
        await occupancy.check(target.id);
        if (target.batch) {
          const { entry, directory } = await getEntry(target);
          if (unfinished(entry) || fileState.directory !== directory || revision !== inspectionRevision(fileState, entry)) throw changedScope();
          if (action === 'restore' && await existsOnDisk((await originalPath(entry)).original)) throw changedScope();
        } else if (await archivePath(target.id, dirs) !== fileState.directory) throw changedScope();
        await verifyInspection(fileState);
      }
    } catch { throw changedScope(); }
    return previous.revisions;
  }

  function confirmRevision(revisions, target, checked, entry) {
    if (revisions && revisions.get(targetKey(target))?.revision !== inspectionRevision(checked, entry)) throw changedScope();
  }

  async function hide(ids, previewToken) {
    const targets = normalizeIds(ids).map((id) => ({ id }));
    return serial(async () => {
      const revisions = await confirmPreview(previewToken, 'hide', targets);
      const dirs = await sessionDirs();
      const snap = await snapshots();
      const pending = await unfinishedTrashIds();
      const batch = stamp();
      const batchDir = join(trashRoot, batch);
      const manifestPath = join(batchDir, 'manifest.json');
      const manifest = { version: 1, batch, createdAt: Date.now(), entries: [] };
      let manifestFingerprint;
      const results = [];
      for (const target of targets) {
        const { id } = target;
        let moved = false, entry;
        try {
          if (pending.has(id)) throw new ManagerError('repair-required', '已有未完成操作，请在隔离区处理');
          const { checked, title } = await planTarget('hide', target, dirs);
          confirmRevision(revisions, target, checked);
          const size = checked.files.reduce((sum, file) => sum + file.size, 0);
          const origin = latestLog(checked)?.header?.origin;
          await withOccupancy(checked, async (held) => {
            const path = checked.directory;
            if (await archivePath(id, dirs) !== path) throw changedScope();
            await fs.mkdir(trashRoot, { recursive: true });
            await assertDirectory(boundaryFor(layout, trashRoot), trashRoot);
            if (manifest.entries.length === 0) await fs.mkdir(batchDir);
            await assertDirectory(boundaryFor(layout, batchDir), batchDir);
            const destination = join(batchDir, basename(path));
            // Capture the owning Workspace before clearRegistry detaches the
            // Session: in DSH 0.4 membership is by id and several Workspaces
            // may share the recorded directory, so restore must not guess.
            const workspaceId = ownerOf(id)?.id;
            entry = {
              id, original: path, dir: basename(path), bytes: size, movedAt: Date.now(),
              title: title || latestLog(checked)?.title || id,
              workspacePath: snap.get(id)?.header?.cwd || checked.logs.at(-1)?.header.cwd,
              ...(typeof workspaceId === 'string' && workspaceId !== '' ? { workspaceId } : {}),
              resident: await residentSession(id),
              originRoot: await originRootOf(path),
              originHeader: (() => { const header = latestLog(checked)?.header; return header ? { id: header.id, createdAt: header.createdAt, cwd: header.cwd, isSeeded: header.isSeeded, version: header.version, ...(header.origin ? { origin: header.origin } : {}) } : undefined; })(),
              phase: 'moving', moveFiles: inventory(checked),
            };
            manifest.entries.push(entry);
            try {
              if (manifestFingerprint === undefined) {
                await durable.writeJsonDurable(manifestPath, manifest);
                manifestFingerprint = (await readRegularFile(manifestPath, 4 * 1024 * 1024)).fingerprint;
              } else {
                manifestFingerprint = await saveManifest(batch, manifest, manifestFingerprint);
              }
            } catch (error) {
              manifest.entries.pop();
              if (manifest.entries.length === 0) await fs.rmdir(batchDir).catch(() => {});
              throw error;
            }
            try {
              await moveSession(held.inspection, boundaryFor(layout, destination), destination, { lockDestination: held.lockDestination });
            } catch (error) {
              moved = error.filesMoved === true;
              if (!await existsOnDisk(destination)) {
                manifest.entries.pop();
                manifestFingerprint = await saveManifest(batch, manifest, manifestFingerprint);
                entry = undefined;
              }
              throw error;
            }
            moved = true;
            entry.phase = 'detaching';
            manifestFingerprint = await saveManifest(batch, manifest, manifestFingerprint);
            await clearRegistry(id);
            await syncArchiveTimes();
            delete entry.phase;
            delete entry.moveFiles;
            manifestFingerprint = await saveManifest(batch, manifest, manifestFingerprint);
          });
          await convertPendingToRemoved(id, batch, target.title || id).catch(() => {});
          results.push({ id, ok: true, action: 'hide', bytes: size, ...(origin ? { origin } : {}) });
        } catch (error) {
          const origin = entry?.originHeader?.origin ?? entry?.origin;
          results.push(resultError(error, 'hide', target, entry ? { partial: true, recoveryBatch: batch, logsMoved: moved, ...(origin ? { origin } : {}) } : {}));
        }
      }
      return results;
    });
  }

  async function recordPurge(checked, title) {
    const batch = stamp();
    const batchDir = join(trashRoot, batch);
    await fs.mkdir(trashRoot, { recursive: true });
    await assertDirectory(boundaryFor(layout, trashRoot), trashRoot);
    await fs.mkdir(batchDir);
    await assertDirectory(boundaryFor(layout, batchDir), batchDir);
    const header = latestLog(checked)?.header;
    const entry = {
      id: checked.id, original: checked.directory, dir: basename(checked.directory),
      title: title || latestLog(checked)?.title || checked.id,
      originRoot: await originRootOf(checked.directory),
      ...(header ? { originHeader: { id: header.id, createdAt: header.createdAt, cwd: header.cwd, isSeeded: header.isSeeded, version: header.version, ...(header.origin ? { origin: header.origin } : {}) } } : {}),
      phase: 'purging', moveFiles: inventory(checked),
      logDirectory: { dev: checked.dev, ino: checked.ino },
    };
    const manifest = { version: 1, batch, createdAt: Date.now(), entries: [entry] };
    const path = join(batchDir, 'manifest.json');
    try {
      await durable.writeJsonDurable(path, manifest);
      const { fingerprint } = await readManifest(batch);
      return { batch, manifest, fingerprint };
    } catch (error) {
      await fs.rmdir(batchDir).catch(() => {});
      throw error;
    }
  }

  async function purge(ids, confirm, previewToken) {
    if (confirm !== 'PURGE') throw new ManagerError('confirm', 'confirmation missing');
    const targets = normalizeIds(ids).map((id) => ({ id }));
    return serial(async () => {
      const revisions = await confirmPreview(previewToken, 'purge', targets);
      const dirs = await sessionDirs();
      const pending = await unfinishedTrashIds();
      const results = [];
      for (const target of targets) {
        const { id } = target;
        let journal, deleted = false, bytes, title = id, projection, origin;
        try {
          if (pending.has(id)) throw new ManagerError('repair-required', '已有未完成操作，请在隔离区处理');
          const plan = await planTarget('purge', target, dirs);
          const { checked } = plan;
          title = plan.title || id;
          origin = latestLog(checked)?.header?.origin;
          confirmRevision(revisions, target, checked);
          bytes = checked.files.reduce((sum, file) => sum + file.size, 0);
          await withOccupancy(checked, async (held) => {
            if (await archivePath(id, dirs) !== checked.directory) throw changedScope();
            journal = await recordPurge(held.inspection, title);
            const header = latestLog(held.inspection)?.header;
            await deleteSession(held.inspection);
            deleted = true;
            await clearRegistry(id);
            await syncArchiveTimes();
            journal.manifest.entries = [];
            await saveManifest(journal.batch, journal.manifest, journal.fingerprint);
            projection = await cleanupProjection(id, header);
          });
          await removePendingEntries([{ id }]).catch(() => {});
          results.push({ id, ok: true, action: 'purge', bytes, ...(origin ? { origin } : {}), ...(projection ? { projectionCache: projection.status, ...(projection.warning ? { projectionCacheWarning: projection.warning, warning: projection.warning } : {}) } : {}) });
        } catch (error) {
          const partial = journal ? {
            partial: true, recoveryBatch: journal.batch,
            code: 'repair-required',
            error: deleted ? '会话日志已永久删除，请在最近删除核对剩余登记'
              : '永久删除尚未完成，请在最近删除核对剩余日志',
            ...(deleted ? { bytes, logsDeleted: true } : {}),
            ...(origin ? { origin } : {}),
          } : {};
          const result = resultError(error, 'purge', target, partial);
          if (!journal && ['occupied', 'occupancy-unavailable', 'running', 'restart-required'].includes(result.code)) {
            await addPendingEntries([{ id, scope: 'archived', title }], { code: result.code, message: result.error }).catch(() => {});
          }
          results.push(result);
        }
      }
      return results;
    });
  }

  async function forget(ids) {
    const targets = normalizeIds(ids);
    return serial(async () => {
      const dirs = await sessionDirs();
      const pending = await unfinishedTrashIds();
      const results = [];
      for (const id of targets) {
        try {
          if (pending.has(id)) throw new ManagerError('repair-required', '已有未完成操作，请在隔离区处理');
          await occupancy.check(id);
          if (await archivePath(id, dirs) !== undefined) throw new ManagerError('files-exist', '会话日志仍在原位置');
          await clearRegistry(id);
          await syncArchiveTimes();
          results.push({ id, ok: true, action: 'forget', bytes: 0 });
        } catch (error) { results.push(resultError(error, 'forget', { id })); }
      }
      return results;
    });
  }

  async function restore(items, previewToken) {
    const targets = entriesFrom(items);
    return serial(async () => {
      const revisions = await confirmPreview(previewToken, 'restore', targets);
      const results = [];
      for (const target of targets) {
        try {
          const result = await restoreEntry(target, revisions);
          results.push(result);
        } catch (error) { results.push(resultError(error, 'restore', target)); }
      }
      return results;
    });
  }

  async function restoreEntry(target, revisions) {
    const { id, batch } = target;
    const { entry, manifest, fingerprint, checked } = await planTarget('restore', target);
    confirmRevision(revisions, target, checked, entry);
    const { original, root } = await originalPath(entry);
    let started = false, moved = false, association;
    try {
      await withOccupancy(checked, async (held) => {
        await fs.mkdir(dirname(original), { recursive: true });
        await assertDirectory(root, dirname(original));
        entry.phase = 'restoring';
        entry.moveFiles = inventory(checked);
        const stagedFingerprint = await saveManifest(batch, manifest, fingerprint);
        started = true;
        await moveSession(held.inspection, root, original, { lockDestination: held.lockDestination });
        moved = true;
        association = await reattach(id, entry.workspacePath, entry.workspaceId);
        manifest.entries.splice(manifest.entries.indexOf(entry), 1);
        await saveManifest(batch, manifest, stagedFingerprint);
      });
      return { ...target, ok: true, action: 'restore', restored: true, workspaceAttached: association.attached, ...(association.warning ? { warning: association.warning } : {}) };
    } catch (error) {
      moved ||= error.filesMoved === true;
      const partial = started ? { partial: true, logsRestored: moved, recoveryBatch: batch } : {};
      return resultError(error, 'restore', target, moved ? {
        ...partial, code: 'manifest-pending', error: '会话日志已回到原位置，隔离登记尚待核对'
      } : partial);
    }
  }

  async function repair(items) {
    const targets = entriesFrom(items);
    return serial(async () => {
      const results = [];
      for (const target of targets) {
        try { results.push(await repairEntry(target)); }
        catch (error) { results.push(resultError(error, 'repair', target)); }
      }
      return results;
    });
  }

  async function remainingLogNames(directory, entry) {
    const current = await assertDirectory(await sessionBoundary(directory), directory);
    if (current.dev !== entry.logDirectory?.dev || current.ino !== entry.logDirectory?.ino || !Array.isArray(entry.moveFiles)) {
      throw new ManagerError('repair-required', '会话目录已变化，已保留现有文件');
    }
    const names = await fs.readdir(directory);
    const logs = names.filter((name) => /^session.*\.jsonl(?:\..*)?$/.test(name) || entry.moveFiles.some((file) => file[0] === name));
    return { logs, residual: names.length > 0 };
  }

  async function repairPurge(target, pending) {
    const { id, batch } = target;
    const { entry, manifest, fingerprint } = pending;
    const { original } = await originalPath(entry);
    const located = await locate(id);
    const locatedReal = located ? await fs.realpath(located).catch(() => resolve(located)) : undefined;
    const originalReal = await fs.realpath(original).catch(() => resolve(original));
    if (locatedReal && locatedReal !== originalReal) throw new ManagerError('repair-required', '会话在其他位置存在，请在宿主核对');
    const recordedOrigin = entry.originHeader?.origin ?? entry.origin;
    let residual = false;
    if (locatedReal) {
      const observed = await remainingLogNames(original, entry);
      if (observed.logs.length) {
        const checked = await inspectSession(await sessionBoundary(original), original, id);
        if (!inventory(checked).every(([name, digest]) => entry.moveFiles.some((file) => file[0] === name && file[1] === digest))) {
          throw new ManagerError('repair-required', '剩余日志与上次操作记录不一致，已保留现有文件');
        }
        await withOccupancy(checked, () => saveManifest(batch, { ...manifest, entries: [] }, fingerprint));
        const origin = latestLog(checked)?.header?.origin ?? recordedOrigin;
        return { ...target, ok: true, action: 'repair', ...(origin ? { origin } : {}), warning: '剩余日志仍在已归档，可重新预览删除范围' };
      }
      residual = observed.residual;
    }
    await clearRegistry(id);
    await syncArchiveTimes();
    await saveManifest(batch, { ...manifest, entries: [] }, fingerprint);
    const projection = await cleanupProjectionSafe(id, entry.originHeader);
    return { ...target, ok: true, action: 'repair', removed: true, ...(recordedOrigin ? { origin: recordedOrigin } : {}), ...projectionFields(projection), ...(residual ? { warning: '剩余内容已保留在原目录' } : {}) };
  }

  async function repairEntry(target) {
    const { id, batch } = target;
    const agent = agentOf(id);
    if (agent?.status === 'running') throw new ManagerError('occupied', '会话仍在运行，停止后再处理');
    if (agent) throw new ManagerError('restart-required', RESTART_REASON);
    await occupancy.check(id);
    const pending = await getEntry(target);
    const { entry, manifest, fingerprint, directory } = pending;
    if (entry.phase === 'purging') return repairPurge(target, pending);
    if (entry.phase === undefined || entry.phase === 'deleting') {
      const recordedOrigin = entry.originHeader?.origin ?? entry.origin;
      if (!await existsOnDisk(directory)) {
        manifest.entries.splice(manifest.entries.indexOf(entry), 1);
        await saveManifest(batch, manifest, fingerprint);
        const projection = await cleanupProjectionSafe(id, entry.originHeader);
        return { ...target, ok: true, action: 'repair', removed: true, ...(recordedOrigin ? { origin: recordedOrigin } : {}), ...projectionFields(projection) };
      }
      if (entry.phase === undefined) throw new ManagerError('repair-unneeded', '此会话没有待核对的操作');
      const observed = await remainingLogNames(directory, entry);
      if (observed.logs.length === 0) {
        manifest.entries.splice(manifest.entries.indexOf(entry), 1);
        await saveManifest(batch, manifest, fingerprint);
        const projection = await cleanupProjectionSafe(id, entry.originHeader);
        return { ...target, ok: true, action: 'repair', removed: true, ...(recordedOrigin ? { origin: recordedOrigin } : {}), ...projectionFields(projection), ...(observed.residual ? { warning: '隔离目录中的其他内容已保留' } : {}) };
      }
      const checked = await inspectSession(await sessionBoundary(directory), directory, id);
      if (!Array.isArray(entry.moveFiles) || !inventory(checked).every(([name, digest]) =>
        entry.moveFiles.some((file) => file[0] === name && file[1] === digest))) {
        throw new ManagerError('repair-required', '剩余日志与上次操作记录不一致，已保留现有文件');
      }
      await withOccupancy(checked, async () => {
        delete entry.phase;
        delete entry.moveFiles;
        delete entry.logDirectory;
        await saveManifest(batch, manifest, fingerprint);
      });
      return { ...target, ok: true, action: 'repair', warning: '已核对剩余日志，可重新预览删除范围' };
    }
    if (!['moving', 'detaching', 'restoring'].includes(entry.phase)) {
      throw new ManagerError('repair-required', '隔离操作状态无法识别，已保留现有文件');
    }
    const { original } = await originalPath(entry);
    const [sourceExists, trashExists] = await Promise.all([existsOnDisk(original), existsOnDisk(directory)]);
    if (sourceExists === trashExists) throw new ManagerError('repair-required', '无法确认日志完整位置，已保留现有文件');
    const restored = entry.phase === 'restoring' && sourceExists;
    const moved = [ 'moving', 'detaching' ].includes(entry.phase) && trashExists;
    if (!restored && !moved && entry.phase === 'detaching') throw new ManagerError('repair-required', '无法确认隔离结果，已保留现有文件');
    const inspectedDirectory = sourceExists ? original : directory;
    const checked = await inspectSession(await sessionBoundary(inspectedDirectory), inspectedDirectory, id);
    if (!Array.isArray(entry.moveFiles) || JSON.stringify(inventory(checked)) !== JSON.stringify(entry.moveFiles)) {
      throw new ManagerError('repair-required', '日志与上次操作的记录不一致，已保留现有文件');
    }
    let association;
    const origin = latestLog(checked)?.header?.origin ?? entry.originHeader?.origin ?? entry.origin;
    await withOccupancy(checked, async () => {
      if (moved) {
        await clearRegistry(id);
        await syncArchiveTimes();
      }
      if (restored) association = await reattach(id, entry.workspacePath, entry.workspaceId);
      // The file move either completed or fully rolled back; keep an entry only while logs remain here.
      if (trashExists) {
        delete entry.phase;
        delete entry.moveFiles;
      } else {
        manifest.entries.splice(manifest.entries.indexOf(entry), 1);
      }
      await saveManifest(batch, manifest, fingerprint);
    });
    const projection = moved ? await cleanupProjectionSafe(id, latestLog(checked)?.header) : undefined;
    return { ...target, ok: true, action: 'repair', ...(origin ? { origin } : {}), ...(moved ? { removed: true } : {}), ...(restored ? { restored: true } : {}), ...projectionFields(projection), ...(association?.warning ? { warning: association.warning } : {}) };
  }

  async function emptyTrash(confirm, expectedItems, previewToken) {
    if (confirm !== 'EMPTY') throw new ManagerError('confirm', 'confirmation missing');
    if (!Array.isArray(expectedItems)) throw new ManagerError('invalid', '需要清空确认时的完整隔离记录');
    const targets = expectedItems.length ? entriesFrom(expectedItems, Number.MAX_SAFE_INTEGER) : [];
    return serial(async () => {
      const revisions = await confirmPreview(previewToken, 'empty', targets);
      return discardTargets(targets, revisions);
    });
  }

  const sameTargets = (before, after) => JSON.stringify([...before].sort()) === JSON.stringify([...after].sort());

  const changedScope = () => new ManagerError('state-changed', '操作范围或会话内容已变化，请重新核对并确认');

  return {
    preview, hide, purge, forget, unarchive, discard, restore, repair, emptyTrash,
    sweepTrash, saveSettings, listRemoved: (coldTitle, workspaceOf) => trash.listRemoved(coldTitle, workspaceOf),
  };
}
