/**
 * Pending permanent-deletion journal (schema version 1).
 *
 * Deliberately minimal: enough to find the Session again and explain why it is
 * still here, never conversation text. Survives DSH restarts until the
 * deletion succeeds or the user clears it. Every read-modify-write is serialized
 * in-process and commits are atomic durable replaces.
 */
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { ManagerError } from '../contracts/errors.js';
import { assertId, BATCH_RE } from '../contracts/validation.js';
import { boundaryFor } from '../platform/paths.js';

const PENDING_MAX = 500;
const PENDING_TITLE_MAX = 300;
const PENDING_REASON_MAX = 500;

/**
 * @param options.layout - resolved layout (`pendingPath` may be the legacy root
 *   while migration is incomplete).
 * @param options.durable - durable write helpers.
 * @param options.assertDirectory - verified directory boundary check.
 */
export function createPendingJournal({ layout, durable, assertDirectory }) {
  const pendingPath = layout.pendingPath;
  const home = layout.home;
  let pendingTail = Promise.resolve();
  let pendingNotice;
  const withPendingLock = (run) => {
    const next = pendingTail.then(run, run);
    pendingTail = next.then(() => {}, () => {});
    return next;
  };

  function pendingKey(entry) {
    return entry.scope === 'removed' ? `removed:${entry.batch}:${entry.id}` : `archived:${entry.id}`;
  }

  function sanitizePending(value) {
    if (!value || typeof value !== 'object') return undefined;
    let id;
    try { id = assertId(value.id); } catch { return undefined; }
    const scope = value.scope === 'removed' ? 'removed' : 'archived';
    let batch;
    if (scope === 'removed') {
      if (typeof value.batch !== 'string' || !BATCH_RE.test(value.batch)) return undefined;
      batch = value.batch;
    }
    const title = typeof value.title === 'string' && value.title.trim()
      ? value.title.trim().slice(0, PENDING_TITLE_MAX)
      : id;
    const at = Number.isFinite(value.at) ? value.at : Date.now();
    const lastCode = typeof value.lastCode === 'string' ? value.lastCode.slice(0, 64) : undefined;
    const lastReason = typeof value.lastReason === 'string' ? value.lastReason.slice(0, PENDING_REASON_MAX) : undefined;
    return { id, scope, ...(batch ? { batch } : {}), title, at, ...(lastCode ? { lastCode } : {}), ...(lastReason ? { lastReason } : {}) };
  }

  async function quarantinePending(error) {
    const destination = `${pendingPath}.corrupt-${Date.now()}`;
    try { await fs.rename(pendingPath, destination); } catch (renameError) {
      if (renameError.code !== 'ENOENT') throw renameError;
    }
    pendingNotice = `待删记录文件无法解析（${error.message}），已另存为 ${destination}`;
  }

  async function readPendingEntries() {
    let parsed;
    try {
      parsed = JSON.parse(await fs.readFile(pendingPath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      await quarantinePending(error).catch(() => {});
      return [];
    }
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      await quarantinePending(new Error('unexpected pending file schema')).catch(() => {});
      return [];
    }
    const seen = new Set();
    const entries = [];
    for (const value of parsed.entries) {
      const entry = sanitizePending(value);
      if (!entry) continue;
      const key = pendingKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(entry);
    }
    if (entries.length > PENDING_MAX) pendingNotice = `待删记录超过 ${PENDING_MAX} 条，较早的记录已省略；请先完成或手动清除一部分`;
    return entries.slice(-PENDING_MAX);
  }

  async function writePendingEntries(entries) {
    if (entries.length === 0) {
      await fs.unlink(pendingPath).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      pendingNotice = undefined;
      return;
    }
    await fs.mkdir(dirname(pendingPath), { recursive: true, mode: 0o700 });
    await assertDirectory(boundaryFor(layout, dirname(pendingPath)), dirname(pendingPath));
    await durable.writeJsonDurable(pendingPath, { version: 1, entries });
    pendingNotice = undefined;
  }

  async function addPendingEntries(items, reason = {}) {
    if (!Array.isArray(items)) throw new ManagerError('invalid', 'items required');
    return withPendingLock(() => addPendingEntriesUnlocked(items, reason));
  }

  async function addPendingEntriesUnlocked(items, reason) {
    const current = await readPendingEntries();
    const byKey = new Map(current.map((entry) => [pendingKey(entry), entry]));
    const now = Date.now();
    for (const item of items || []) {
      const candidate = sanitizePending({
        ...item,
        at: now,
        lastCode: item?.lastCode ?? reason.code,
        lastReason: item?.lastReason ?? reason.message,
      });
      if (!candidate) continue;
      const key = pendingKey(candidate);
      const existing = byKey.get(key);
      byKey.set(key, existing ? {
        ...existing,
        title: candidate.title || existing.title,
        ...(candidate.lastCode ? { lastCode: candidate.lastCode } : {}),
        ...(candidate.lastReason ? { lastReason: candidate.lastReason } : {}),
      } : candidate);
    }
    const entries = [...byKey.values()].sort((a, b) => a.at - b.at).slice(-PENDING_MAX);
    await writePendingEntries(entries);
    return entries;
  }

  async function removePendingEntries(items) {
    if (!Array.isArray(items)) throw new ManagerError('invalid', 'items required');
    return withPendingLock(() => removePendingEntriesUnlocked(items));
  }

  async function removePendingEntriesUnlocked(items) {
    const keys = new Set(items.map((item) => pendingKey(item)));
    if (keys.size === 0) return readPendingEntries();
    const current = await readPendingEntries();
    const entries = current.filter((entry) => !keys.has(pendingKey(entry)));
    if (entries.length !== current.length) await writePendingEntries(entries);
    return entries;
  }

  async function clearPendingEntries() {
    return withPendingLock(async () => {
      await writePendingEntries([]);
      pendingNotice = undefined;
      return [];
    });
  }

  async function convertPendingToRemoved(id, batch, title) {
    return withPendingLock(async () => {
      const current = await readPendingEntries();
      const existing = current.find((entry) => entry.id === id && entry.scope === 'archived');
      if (!existing) return current;
      const entries = current.filter((entry) => entry !== existing);
      entries.push({ ...existing, scope: 'removed', batch, title: existing.title || title || id });
      await writePendingEntries(entries);
      return entries;
    });
  }

  async function pendingView() {
    return { items: await readPendingEntries(), ...(pendingNotice ? { warning: pendingNotice } : {}) };
  }

  return {
    path: pendingPath,
    read: readPendingEntries,
    add: addPendingEntries,
    remove: removePendingEntries,
    clear: clearPendingEntries,
    convertToRemoved: convertPendingToRemoved,
    view: pendingView,
    notice: () => pendingNotice,
  };
}