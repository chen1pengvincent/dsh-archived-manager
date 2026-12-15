/**
 * Shared leaf helpers: activity/occupancy probes, repository scan facts and
 * the small predicates/results used by every session module.
 */
import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { ManagerError, describeError } from '../contracts/errors.js';
import { assertId, BATCH_RE, MAX_IDS } from '../contracts/validation.js';

const execFileAsync = promisify(execFile);

/**
 * @param options.ctx - host context (waterfall probes only).
 * @param options.occupancy - lease/occupancy adapter.
 */
export function createSupport({ ctx, occupancy }) {
  const blocked = (code, reason) => ({ code, reason });

  const unfinished = (entry) => entry.phase !== undefined;

async function dirStats(directory) {
  let total = 0;
  let files = 0;
  const stack = [directory];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isSymbolicLink()) continue; // never follow links out of the tree
      else {
        try {
          total += (await fs.lstat(path)).size;
          files += 1;
        } catch {
          /* removed mid-walk */
        }
      }
    }
  }
  return { bytes: total, files };
}

  function latestLog(checked) {
    return checked.logs.reduce((best, log) => !best || log.header.version > best.header.version ? log : best, null);
  }

  async function activityOf(id) {
    try { await occupancy.check(id); return true; }
    catch (error) { return blocked(error.code || 'protected-content', error.message); }
  }

  async function activitiesOf(id) {
    if (typeof ctx.waterfall !== 'function') return [];
    const bare = id.replace(/^session-/, '');
    const candidates = bare === id ? [id] : [id, bare];
    const kinds = new Map();
    for (const sessionId of candidates) {
      let activities;
      try {
        activities = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]));
      } catch {
        continue;
      }
      if (!Array.isArray(activities)) continue;
      for (const activity of activities) {
        if (!activity || typeof activity.kind !== 'string') continue;
        const current = kinds.get(activity.kind) || { kind: activity.kind, items: [] };
        if (Array.isArray(activity.items)) {
          for (const item of activity.items.slice(0, 50)) {
            const label = typeof item?.label === 'string' && item.label.trim()
              ? item.label.trim().slice(0, 200)
              : typeof item?.id === 'string' ? item.id.slice(0, 200) : undefined;
            if (label && !current.items.includes(label)) current.items.push(label);
          }
        }
        kinds.set(activity.kind, current);
      }
    }
    return [...kinds.values()];
  }

  async function lockHolder(path) {
    if (process.platform === 'win32') return undefined;
    for (const command of ['/usr/sbin/lsof', '/usr/bin/lsof', 'lsof']) {
      try {
        const { stdout } = await execFileAsync(command, ['-nP', '-w', '-Fpcn', '--', path], { timeout: 1500, maxBuffer: 64 * 1024 });
        let pid, name;
        for (const line of stdout.split('\n')) {
          if (line.startsWith('p')) pid = Number(line.slice(1));
          else if (line.startsWith('c')) name = line.slice(1);
          if (Number.isInteger(pid) && pid > 0 && name) break;
        }
        if (!Number.isInteger(pid) || pid <= 0) return undefined;
        return { pid, ...(name ? { name: name.slice(0, 120) } : {}), self: pid === process.pid };
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        return undefined;
      }
    }
    return undefined;
  }

  function diskCapability(stats) {
    return stats.warning ? blocked('protected-content', stats.warning) : true;
  }

  async function existsOnDisk(path) {
    try { await fs.lstat(path); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }

  function inventory(checked) {
    return checked.files.filter((file) => file.name !== 'session.lock').map((file) => [file.name, file.digest]);
  }

  function resultError(error, action, target, extra = {}) {
    const partial = extra.partial === true || error.bytesDeleted > 0 || error.deletedFiles?.length > 0;
    const wire = describeError(error);
    const { error: overrideError, code: overrideCode, ...rest } = extra;
    return {
      ...target, ok: false, action, error: overrideError ?? wire.message, code: overrideCode ?? wire.code,
      ...(partial ? { partial: true } : {}),
      ...(error.bytesDeleted === undefined ? {} : { bytes: error.bytesDeleted }),
      ...rest,
    };
  }

  async function withOccupancy(checked, run) {
    const held = await occupancy.hold(checked);
    try { return await run(held); }
    finally { await held.release(); }
  }

  function normalizeDiagnose(input) {
    if (!Array.isArray(input) || input.length === 0) throw new ManagerError('invalid', 'items required');
    if (input.length > MAX_IDS) throw new ManagerError('invalid', 'too many items');
    const seen = new Set();
    const targets = [];
    for (const value of input) {
      const item = typeof value === 'string' ? { id: value } : value;
      if (!item || typeof item !== 'object') throw new ManagerError('invalid', 'invalid session reference');
      const id = assertId(item.id);
      let batch;
      if (item.batch !== undefined) {
        if (typeof item.batch !== 'string' || !BATCH_RE.test(item.batch)) throw new ManagerError('invalid', 'invalid quarantine batch');
        batch = item.batch;
      }
      const key = batch ? `${batch}/${id}` : `archived/${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(batch ? { id, batch } : { id });
    }
    return targets;
  }

  return { blocked, unfinished, dirStats, latestLog, activityOf, activitiesOf, lockHolder, diskCapability, existsOnDisk, inventory, resultError, withOccupancy, normalizeDiagnose };
}
