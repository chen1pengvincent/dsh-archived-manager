/**
 * Crash-safe file documents for plugin-owned state.
 *
 * The protocol is modelled on the shipped `@deepseek-ai/dsh-atomic-write`
 * package (same-directory exclusive temp file + rename with bounded Windows
 * retries, `<file>.lock` PID writer lock with dead-holder takeover). This
 * plugin cannot import that package: the installed profile has no
 * `@deepseek-ai/*` dependencies and the asar path is not loadable through a
 * stable public seam. The local implementation additionally fsyncs the file
 * and parent directory where the platform supports it, because trash
 * manifests, the pending-purge journal, the update state and the migration
 * journal are crash-recovery evidence — the shipped helper documents fsync as
 * out of scope.
 */
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const RENAME_RETRY_MS = 20;
const RENAME_RETRY_LIMIT = 10;
const LOCK_WAIT_DEFAULT_MS = 30_000;
const LOCK_RETRY_INITIAL_MS = 20;
const LOCK_RETRY_MAX_MS = 250;
/** Grace before an empty/incomplete lock record is treated as a crashed writer's. */
const LOCK_MALFORMED_GRACE_MS = 10_000;
/** Grace before an abandoned takeover claim may be reclaimed. */
const LOCK_CLAIM_STALE_MS = 30_000;

// The wait must keep the caller alive until the deadline or the lock is free:
// an unref'd timer would let a short-lived process exit while it still waits.
const delay = (ms) => new Promise((done) => { setTimeout(done, ms); });

/** Rename, retrying the transient replacement errors Windows reports. */
async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await fs.rename(from, to); }
    catch (error) {
      const transient = process.platform === 'win32' && ['EACCES', 'EBUSY', 'EPERM'].includes(error.code) && attempt < RENAME_RETRY_LIMIT;
      if (!transient) throw error;
      await delay(RENAME_RETRY_MS * (attempt + 1));
    }
  }
}

/** fsync a path; unsupported filesystems (EINVAL/ENOTSUP/EPERM) degrade to a no-op. */
async function syncPath(path, flags) {
  let handle;
  try { handle = await fs.open(path, flags); }
  catch (error) { if (['ENOENT', 'EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR'].includes(error.code)) return; throw error; }
  try { await handle.sync(); }
  catch (error) { if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EBADF'].includes(error.code)) throw error; }
  finally { await handle.close().catch(() => {}); }
}

/**
 * Replace one file atomically and durably.
 * @param filename - destination path.
 * @param content - complete next content.
 * @param options - `mode`, `dirMode`, `durable` (default true).
 */
export async function writeFileDurable(filename, content, { mode = 0o600, dirMode = 0o700, durable = true } = {}) {
  await fs.mkdir(dirname(filename), { recursive: true, mode: dirMode });
  const temporary = `${filename}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const handle = await fs.open(temporary, 'wx', mode);
    try {
      await handle.writeFile(content);
      if (durable) await handle.sync().catch((error) => { if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EBADF'].includes(error.code)) throw error; });
    } finally { await handle.close(); }
    await renameWithRetry(temporary, filename);
    if (durable) await syncPath(dirname(filename), 'r');
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** Serialize one JSON document with the stable 2-space layout used since 0.4.4. */
export async function writeJsonDurable(filename, value, options) {
  await writeFileDurable(filename, JSON.stringify(value, null, 2), options);
}

/** Read and parse a JSON document, returning `undefined` for a missing file. */
export async function readJsonDocument(filename, { maxBytes = 8 * 1024 * 1024 } = {}) {
  let source;
  try { source = await fs.readFile(filename); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  if (source.length > maxBytes) throw Object.assign(new Error('state document is too large'), { code: 'protected-content' });
  return JSON.parse(source.toString('utf8'));
}

/**
 * Hold the cross-process writer lock for `filename` around one operation.
 * The lock is `<filename>.lock` created with `wx` and recording the holder
 * PID; a dead holder's lock is taken over exactly like the shipped helper.
 * @param filename - document whose writers this lock serializes.
 * @param operation - read-modify-write body.
 * @param options - `waitMs`, `signal`.
 */
export async function withFileLock(filename, operation, { waitMs = LOCK_WAIT_DEFAULT_MS, signal } = {}) {
  const lockPath = `${filename}.lock`;
  await fs.mkdir(dirname(filename), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  let pause = LOCK_RETRY_INITIAL_MS;
  for (;;) {
    signal?.throwIfAborted?.();
    try {
      await fs.writeFile(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
      break;
    } catch (error) {
      const contention = error.code === 'EEXIST'
        || (process.platform === 'win32' && error.code === 'EPERM'
          && await fs.lstat(lockPath).then(() => true, () => false));
      if (!contention) throw error;
      if (await takeoverExitedLock(lockPath)) continue;
    }
    if (Date.now() >= deadline) {
      throw Object.assign(new Error('another process still holds the state lock'), { code: 'migration-busy', lockPath });
    }
    await delay(pause);
    pause = Math.min(pause * 2, LOCK_RETRY_MAX_MS);
  }
  try { return await operation(); }
  finally {
    // Remove only our own record: if the lock was replaced (for example an
    // operator removed it while we ran), the successor's lock must survive.
    try {
      const current = await fs.readFile(lockPath, 'utf8');
      if (current === `${process.pid}\n`) await fs.rm(lockPath, { force: true });
    } catch { /* already gone */ }
  }
}

/** Read one lock record, or undefined when it cannot be read. */
async function readLockRecord(lockPath) {
  try {
    const stat = await fs.lstat(lockPath);
    // A real record is a PID and newline. Anything larger is malformed residue;
    // never read an unbounded file into memory to classify it.
    if (!stat.isFile() || stat.size > 64) return '';
    return await fs.readFile(lockPath, 'utf8');
  } catch { return undefined; }
}

/** Whether a recorded holder PID is proven gone (ESRCH). */
function holderExited(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

/**
 * Serialize contenders removing the same dead lock through a claim file named
 * after the record they observed (the shipped dsh-atomic-write protocol). The
 * claim holder re-reads the record and re-probes the PID before removing, so it
 * can never delete a lock a faster contender already acquired. A crashed claim
 * older than {@link LOCK_CLAIM_STALE_MS} is reclaimed.
 */
async function claimTakeover(claimPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fs.writeFile(claimPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
      return true;
    } catch (error) {
      if (error.code === 'EPERM') return false;
      if (error.code !== 'EEXIST') throw error;
      const stat = await fs.lstat(claimPath).catch(() => undefined);
      if (!stat || !stat.isFile() || Date.now() - stat.mtimeMs < LOCK_CLAIM_STALE_MS) return false;
      await fs.rm(claimPath, { force: true }).catch(() => {});
    }
  }
  return false;
}

/**
 * Remove a lock left by a process that no longer exists, or an incomplete
 * record old enough to be a crashed writer's residue; false on a live holder or
 * a fresh/uncertain record.
 */
async function takeoverExitedLock(lockPath) {
  const record = await readLockRecord(lockPath);
  if (record === undefined) return false;
  const match = /^(\d+)\n$/.exec(record);
  if (match) {
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid) return false;
    if (!holderExited(pid)) return false;
    const claimPath = `${lockPath}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`;
    if (!await claimTakeover(claimPath)) return false;
    try {
      if (await readLockRecord(lockPath) !== record || !holderExited(pid)) return false;
      await fs.rm(lockPath, { force: true }).catch(() => {});
      return true;
    } finally {
      await fs.rm(claimPath, { force: true }).catch(() => {});
    }
  }
  // Incomplete/empty record: a live contender can be observed here between its
  // exclusive create and the PID write, so only an old record is taken over.
  const stat = await fs.lstat(lockPath).catch(() => undefined);
  if (!stat || !stat.isFile() || Date.now() - stat.mtimeMs < LOCK_MALFORMED_GRACE_MS) return false;
  const token = `${stat.mtimeMs}:${stat.size}:${record}`;
  const claimPath = `${lockPath}.takeover-${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;
  if (!await claimTakeover(claimPath)) return false;
  try {
    const current = await readLockRecord(lockPath);
    const currentStat = await fs.lstat(lockPath).catch(() => undefined);
    if (current !== record || !currentStat || !currentStat.isFile()
      || currentStat.mtimeMs !== stat.mtimeMs || currentStat.size !== stat.size) return false;
    // A valid live/dead record that appeared meanwhile is re-evaluated next pass.
    if (/^(\d+)\n$/.test(record)) return false;
    await fs.rm(lockPath, { force: true }).catch(() => {});
    return true;
  } finally {
    await fs.rm(claimPath, { force: true }).catch(() => {});
  }
}
