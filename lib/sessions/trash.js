/**
 * Quarantine ("Recently Deleted") manifests and read-only listing.
 *
 * A manifest is schema version 1 and is the journal that makes an interrupted
 * move or delete repairable. Every manifest commit is a durable atomic replace
 * and the batch directory is never removed recursively: unrelated siblings
 * always survive.
 */
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ManagerError } from '../contracts/errors.js';
import { assertDirectory, protectedContent, readRegularFile } from './inspection.js';
import { assertId, BATCH_RE } from '../contracts/validation.js';
import { boundaryFor } from '../platform/paths.js';

/**
 * @param options.layout - resolved layout (`trashRoot` may be the legacy root
 *   while migration is incomplete).
 * @param options.durable - durable write helpers.
 * @param options.catalog - catalog adapter (log stats / workspace lookup).
 * @param options.registry - workspace-registry adapter.
 * @param options.support - leaf helpers.
 */
export function createTrash({ layout, durable, catalog, registry, support }) {
  const { trashRoot, home } = layout;
  // A crashed EXDEV copy can leave a `.incoming-*` directory beside the
  // batches; it is internal staging, not a quarantine batch, so listings skip
  // it instead of reporting an unverifiable batch on every load.
  const INCOMING_RE = /^\.incoming-[0-9A-Za-z-]+$/;
  // Resolve each batch from whichever root holds it, in every migration state:
  // the category/override root and the legacy root may both contain quarantine
  // batches (unverifiable batches stay legacy; a failed/read-only migration must
  // never hide batches already moved to the category root).
  const roots = [...new Set(layout.trashRoots ?? [trashRoot])];
  const { sessionLogStats, createWorkspaceLookup } = catalog;
  const { agentOf } = registry;
  const { blocked, unfinished, activityOf, diskCapability } = support;

  async function readManifest(batch) {
    if (typeof batch !== 'string' || !BATCH_RE.test(batch)) throw new ManagerError('invalid', 'invalid quarantine batch');
    for (const root of roots) {
      const batchDir = join(root, batch);
      let stat;
      try { stat = await assertDirectory(boundaryFor(layout, batchDir), batchDir); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      void stat;
      const manifestPath = join(batchDir, 'manifest.json');
      let source;
      try { source = await readRegularFile(manifestPath, 4 * 1024 * 1024); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      let manifest;
      try { manifest = JSON.parse(source.bytes.toString('utf8')); }
      catch { throw protectedContent('隔离清单无法读取'); }
      if (!manifest || manifest.version !== 1 || (manifest.batch !== undefined && manifest.batch !== batch) || !Array.isArray(manifest.entries)) throw protectedContent('隔离清单无效');
      return { manifest, manifestPath, batchDir, fingerprint: source.fingerprint };
    }
    throw protectedContent('隔离清单无法读取');
  }

  async function saveManifest(batch, manifest, expectedFingerprint) {
    // Locate the batch first so the cross-process lock lives beside the trash
    // root (in `<data|legacy root>/.writers`) instead of inside the batch
    // directory, where a lock file would look like an unlisted sibling.
    const located = await readManifest(batch);
    const lockBase = join(dirname(dirname(located.batchDir)), '.writers', `trash-${batch}`);
    return durable.withFileLock(lockBase, async () => {
      const { manifestPath, batchDir, fingerprint } = await readManifest(batch);
      if (expectedFingerprint !== undefined && fingerprint !== expectedFingerprint) throw protectedContent('操作期间隔离清单发生变化');
      await assertDirectory(boundaryFor(layout, batchDir), batchDir);
      await durable.writeJsonDurable(manifestPath, manifest);
      if (manifest.entries.length !== 0) return (await readRegularFile(manifestPath, 4 * 1024 * 1024)).fingerprint;
      const names = await fs.readdir(batchDir);
      if (names.length !== 1 || names[0] !== 'manifest.json') return;
      await readRegularFile(manifestPath, 4 * 1024 * 1024);
      await fs.unlink(manifestPath);
      await fs.rmdir(batchDir).catch(() => {}); // new siblings are preserved
      return undefined;
    });
  }

  function trashResult(results) {
    return {
      removed: results.filter((result) => result.ok).length,
      bytes: results.reduce((sum, result) => sum + (result.bytes || 0), 0),
      failed: results.filter((result) => !result.ok).length,
      results,
    };
  }

  function assertEntryDir(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 120) {
      throw new ManagerError('invalid', 'invalid quarantine directory');
    }
    if (basename(value) !== value || value === '.' || value === '..' || value.indexOf('\\') >= 0) {
      throw new ManagerError('invalid', 'invalid quarantine directory');
    }
    return value;
  }

  function trashCohort(entries, action, cutoff) {
    return entries.filter((entry) => action === 'empty' || (typeof entry.movedAt === 'number' && entry.movedAt <= cutoff));
  }

  async function readTrashEntries(describeEntry) {
    const known = new Set();
    const entries = [], warnings = [];
    for (const root of roots) {
    let batches;
    try { batches = await fs.readdir(root, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const batch of batches) {
      if (INCOMING_RE.test(batch.name)) continue;
      if (known.has(batch.name)) { warnings.push({ batch: batch.name, reason: '同名隔离批次在迁移前后目录中重复，已保留' }); continue; }
      known.add(batch.name);
      if (!batch.isDirectory() || !BATCH_RE.test(batch.name)) {
        warnings.push({ batch: batch.name, reason: '隔离区含无法确认的路径，已保留' });
        continue;
      }
      try {
        const { manifest, batchDir } = await readManifest(batch.name);
        const seen = new Set();
        for (const entry of manifest.entries) {
          try {
            assertId(entry?.id); assertEntryDir(entry?.dir);
            if (seen.has(entry.id)) throw protectedContent('隔离清单对象不唯一');
            seen.add(entry.id);
          } catch (error) { warnings.push({ batch: batch.name, reason: error.message }); continue; }
          const item = describeEntry ? await describeEntry(entry, batchDir) : entry;
          entries.push({ ...item, batch: batch.name });
        }
        const known = new Set(['manifest.json', ...manifest.entries.map((entry) => entry?.dir)]);
        if ((await fs.readdir(batchDir)).some((name) => !known.has(name))) warnings.push({ batch: batch.name, reason: '批次内含未列入会话清单的内容，已保留' });
      } catch (error) { warnings.push({ batch: batch.name, reason: error.message || '隔离清单无法读取，已保留' }); }
    }
    }
    entries.sort((a, b) => (b.movedAt || 0) - (a.movedAt || 0));
    return { entries, warnings };
  }

  async function listRemoved(coldTitle, workspaceOf = createWorkspaceLookup()) {
    const { entries, warnings } = await readTrashEntries(async (entry, batchDir) => {
      const knownTitle = entry.title && entry.title !== entry.id;
      const stats = await sessionLogStats(join(batchDir, entry.dir), entry.id, knownTitle ? undefined : coldTitle);
      const agent = agentOf(entry.id);
      const loaded = Boolean(agent);
      const activity = loaded
        ? blocked('restart-required', '会话仍由当前 DSH 进程加载，需完全退出并重新打开 DSH 后才能彻底删除')
        : await activityOf(entry.id);
      // A loaded session cannot be repaired or discarded until DSH releases
      // its write handle, and an active job/schedule must be stopped first.
      // Surface either blocker before the repair-required state; only after
      // it clears does the repair entry become reachable.
      const blockedActivity = loaded || activity !== true;
      const capability = blockedActivity ? activity
        : unfinished(entry) ? blocked('repair-required', '上次操作尚未完成，请先核对状态')
        : diskCapability(stats);
      const repairable = blockedActivity ? activity
        : unfinished(entry) || stats.missing ? activity : blocked('repair-unneeded', '无需核对');
      const { moveFiles, logDirectory, ...visible } = entry;
      return { ...visible, title: knownTitle ? entry.title : stats.title || entry.id, workspace: workspaceOf(entry.workspacePath, entry.workspaceId ? { workspaceId: entry.workspaceId } : { allowPathFallback: true }), bytes: stats.bytes, sizeKnown: stats.sizeKnown, ...(stats.warning ? { sizeWarning: stats.warning } : {}), capabilities: { restore: capability, discard: capability, repair: repairable }, loaded };
    });
    return Object.defineProperty(entries, 'warnings', { value: warnings });
  }

  async function unfinishedTrashIds() {
    const { entries } = await readTrashEntries();
    return new Set(entries.filter(unfinished).map((entry) => entry.id));
  }

  async function getEntry(target) {
    const { manifest, batchDir, fingerprint } = await readManifest(target.batch);
    const matches = manifest.entries.filter((entry) => entry?.id === target.id);
    if (matches.length !== 1) throw new ManagerError('not-found', '隔离记录不存在或不唯一');
    const entry = matches[0];
    return { manifest, fingerprint, entry, directory: join(batchDir, assertEntryDir(entry.dir)) };
  }

  return {
    readManifest,
    saveManifest,
    readTrashEntries,
    listRemoved,
    unfinishedTrashIds,
    getEntry,
    trashCohort,
    trashResult,
    assertEntryDir,
  };
}
