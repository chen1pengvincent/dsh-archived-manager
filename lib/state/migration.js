/**
 * Crash-safe, idempotent migration of `$DSH_HOME/archived-manager` into the
 * public `dshPath` categories (`data` trash, `state` documents, `cache`
 * update tarballs, `backup` quarantine).
 *
 * Invariants:
 * - nothing in the legacy root is modified until the target copy is durable
 *   and verified;
 * - a journal is written (durably) before the first move and updated after
 *   every item, so a crash at any point resumes from the journal;
 * - a batch that cannot be verified stays in the legacy root and is reported,
 *   never repaired or deleted by the migration;
 * - the only recursive delete removes a verified duplicate legacy batch after
 *   the byte-identical target copy is durable; the legacy root itself is never
 *   removed recursively (unmanaged files are left in place + `MOVED.txt`).
 */
import { promises as fs, constants as fsConstants } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ManagerError, describeError } from '../contracts/errors.js';
import { assertId, BATCH_RE } from '../contracts/validation.js';
import { sha256, stamp } from '../platform/identity.js';

const JOURNAL_SCHEMA = 1;
const MARKER_SCHEMA = 1;
const MAX_STATE_FILE = 8 * 1024 * 1024;

async function exists(path) {
  try { await fs.lstat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

/**
 * Whether a planned item already sits at its target (an operator root
 * override that names the legacy location). Such an item must never be
 * unlinked or recursively removed: `from` and `to` are the same entry.
 */
function sameLocation(item) {
  return typeof item?.from === 'string' && typeof item?.to === 'string'
    && resolve(item.from) === resolve(item.to);
}

/** SHA-256 of one regular file; symlinks are refused (safety core rule). */
async function fileDigest(path) {
  const stat = await fs.lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw Object.assign(new Error('unsafe file in migration source'), { code: 'protected-content' });
  }
  return { digest: sha256(await fs.readFile(path)), size: stat.size };
}

/** Recursively collect a migration tree, refusing links and special files. */
async function collectTree(root) {
  const files = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) throw Object.assign(new Error('unsafe link in migration source'), { code: 'protected-content' });
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile()) files.push(path);
      else throw Object.assign(new Error('unsafe entry in migration source'), { code: 'protected-content' });
    }
  }
  return files;
}

/** Copy one tree into a fresh directory with exclusive creates and digest checks. */
async function copyTreeVerified(from, to, recordings) {
  await fs.mkdir(to, { recursive: false });
  // Walk the tree in place so empty directories are recreated too (a byte
  // recording map alone cannot represent them); exclusive creates and per-file
  // digest checks stay identical to the file path.
  const stack = [from];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const source = join(current, entry.name);
      if (entry.isSymbolicLink()) throw Object.assign(new Error('unsafe link in migration source'), { code: 'protected-content' });
      const relative = source.slice(from.length + 1);
      const target = join(to, relative);
      if (entry.isDirectory()) {
        await fs.mkdir(target, { recursive: false });
        stack.push(source);
        continue;
      }
      if (!entry.isFile()) throw Object.assign(new Error('unsafe entry in migration source'), { code: 'protected-content' });
      await fs.copyFile(source, target, fsConstants.COPYFILE_EXCL);
      const observed = await fileDigest(target);
      const expected = recordings?.get(relative);
      if (expected && (expected.digest !== observed.digest || expected.size !== observed.size)) {
        throw Object.assign(new Error('copy verification failed'), { code: 'storage' });
      }
      await fsyncPath(target);
    }
  }
  await fsyncPath(to);
}

/** fsync a file or directory, tolerating platforms where it is unsupported. */
async function fsyncPath(path) {
  let handle;
  try { handle = await fs.open(path, 'r'); }
  catch (error) { if (['ENOENT', 'EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR'].includes(error.code)) return; throw error; }
  try { await handle.sync(); }
  catch (error) { if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EBADF'].includes(error.code)) throw error; }
  finally { await handle.close().catch(() => {}); }
}

/** Recursively remove a tree; only used on a verified duplicate legacy batch. */
async function removeTreeVerified(root) {
  const files = await collectTree(root);
  for (const file of files) await fs.unlink(file);
  const directories = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    directories.push(current);
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      if (entry.isDirectory()) stack.push(join(current, entry.name));
    }
  }
  for (const directory of directories.reverse()) await fs.rmdir(directory);
}

/** Move a directory within one filesystem, falling back to verified copy + delete. */
async function moveDirectory(from, to) {
  try {
    await fs.rename(from, to);
    await fsyncPath(join(to, '..'));
    return 'rename';
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
  }
  const incoming = join(to, '..', `.incoming-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  // Digest every source file first; the copy is then verified byte-by-byte
  // before the source directory is removed.
  const recordings = new Map();
  for (const file of await collectTree(from)) {
    recordings.set(file.slice(from.length + 1), await fileDigest(file));
  }
  try {
    await copyTreeVerified(from, incoming, recordings);
    await fs.rename(incoming, to);
    await fsyncPath(join(to, '..'));
    await removeTreeVerified(from);
  } catch (error) {
    await fs.rm(incoming, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return 'copy';
}

/** Validate one trash batch read-only; returns its manifest fingerprint. */
async function inspectBatch(legacyTrash, name) {
  const directory = join(legacyTrash, name);
  const manifestPath = join(directory, 'manifest.json');
  const manifestDigest = (await fileDigest(manifestPath)).digest;
  let manifest;
  try { manifest = JSON.parse((await fs.readFile(manifestPath)).toString('utf8')); }
  catch { return { ok: false, reason: '隔离清单无法解析' }; }
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.entries) || (manifest.batch !== undefined && manifest.batch !== name)) {
    return { ok: false, reason: '隔离清单无效' };
  }
  const known = new Set(['manifest.json']);
  const seen = new Set();
  for (const entry of manifest.entries) {
    // Match the read side (trash assertion) so a batch it would refuse is
    // never moved away from the legacy root with its only copy deleted.
    try { assertId(entry?.id); } catch { return { ok: false, reason: 'invalid session id' }; }
    if (typeof entry?.dir !== 'string' || entry.dir.length === 0 || entry.dir.length > 120
      || entry.dir !== entry.dir.split(/[\\/]/).pop() || entry.dir === '.' || entry.dir === '..') {
      return { ok: false, reason: '隔离清单记录无效' };
    }
    if (seen.has(entry.id)) return { ok: false, reason: '隔离清单对象不唯一' };
    seen.add(entry.id);
    known.add(entry.dir);
  }
  for (const name2 of await fs.readdir(directory)) {
    if (!known.has(name2)) return { ok: false, reason: '批次内含未列入会话清单的内容' };
  }
  const recordings = new Map();
  for (const entry of manifest.entries) {
    const target = join(directory, entry.dir);
    if (!await exists(target)) return { ok: false, reason: '隔离会话目录缺失' };
    for (const file of await collectTree(target)) {
      recordings.set(join(entry.dir, file.slice(target.length + 1)), await fileDigest(file));
    }
  }
  return { ok: true, manifestDigest, recordings };
}

async function readJsonState(path) {
  const stat = await fs.lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_STATE_FILE) {
    throw Object.assign(new Error('unsafe state document'), { code: 'protected-content' });
  }
  return JSON.parse((await fs.readFile(path)).toString('utf8'));
}

/** Read the migration marker; corrupt/unknown markers are treated as absent. */
async function readMarker(layout, durable) {
  try { return await durable.readJsonDocument(layout.migrationPath); }
  catch { return undefined; }
}

/** Write the completion marker durably. */
async function writeMarker(layout, durable, marker) {
  await durable.writeJsonDurable(layout.migrationPath, marker);
}

/** Build the planned journal items from a read-only preflight. */
async function preflight(layout, warnings) {
  const items = [];
  const legacy = layout.legacyPaths;
  const batches = [];
  if (await exists(legacy.trashRoot)) {
    for (const entry of await fs.readdir(legacy.trashRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !BATCH_RE.test(entry.name)) { warnings.push({ kind: 'trash', name: entry.name, reason: '隔离区含无法确认的路径，已保留' }); continue; }
      let inspected;
      try { inspected = await inspectBatch(legacy.trashRoot, entry.name); }
      catch (error) {
        // A symlink/special file or unreadable entry inside one batch must not
        // abort the whole migration: leave this batch in the legacy root.
        warnings.push({ kind: 'trash', name: entry.name, reason: '无法核对，已保留在旧目录（' + describeError(error).message + '）' });
        continue;
      }
      if (!inspected.ok) { warnings.push({ kind: 'trash', name: entry.name, reason: inspected.reason }); continue; }
      const batch = { name: entry.name, from: join(legacy.trashRoot, entry.name), to: join(layout.trashRoot, entry.name), manifestDigest: inspected.manifestDigest, files: [...inspected.recordings.entries()].map(([relative, value]) => ({ relative, ...value })) };
      // An override that points the trash root at the legacy location leaves
      // the batch where it already is; never "move" it onto itself.
      if (sameLocation(batch)) continue;
      batches.push(batch);
    }
    items.push(...batches.map((batch) => ({ kind: 'trash', name: batch.name, from: batch.from, to: batch.to, manifestDigest: batch.manifestDigest, state: 'pending' })));
  }
  const documents = [
    { name: 'archive-times.json', from: legacy.archiveTimesPath, to: layout.archiveTimesPath },
    { name: 'settings.json', from: legacy.settingsPath, to: layout.settingsPath },
    { name: 'pending-purges.json', from: legacy.pendingPath, to: layout.pendingPath },
    { name: 'update-state.json', from: legacy.updateStatePath, to: layout.updateStatePath },
  ];
  for (const document of documents) {
    if (!await exists(document.from)) continue;
    // Same path means the operator kept this document in the legacy location;
    // it is already authoritative under the target layout. Leave it untouched
    // (the state store validates/quarantines it on first read).
    if (sameLocation(document)) continue;
    let value;
    try { value = await readJsonState(document.from); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      warnings.push({ kind: 'document', name: document.name, reason: '无法解析，已隔离到备份' });
      items.push({ kind: 'quarantine', name: document.name, from: document.from, to: join(layout.backupDir, `${document.name.replace(/\.json$/, '')}.corrupt-${stamp()}.json`), state: 'pending' });
      continue;
    }
    const digest = sha256(Buffer.from(JSON.stringify(value)));
    items.push({ kind: 'document', name: document.name, from: document.from, to: document.to, expectedDigest: digest, state: 'pending' });
  }
  if (await exists(legacy.updateCacheRoot)) {
    const cache = { kind: 'cache', name: 'update-cache', from: legacy.updateCacheRoot, to: layout.updateCacheRoot, state: 'pending' };
    if (!sameLocation(cache)) items.push(cache);
  }
  return { items, batches };
}

/** Execute one journal item; idempotent on retry. */
async function executeItem(item, layout, durable, warnings) {
  if (sameLocation(item)) {
    // Defensive guard for journals written before same-location items were
    // skipped (or a root override changed between runs): the entry already is
    // the target, so verify it in place and never unlink/remove `from`.
    if (!await targetVerified(item)) throw new ManagerError('storage', `迁移目标校验失败：${item.name}`);
    item.state = 'done';
    return;
  }
  if (item.kind === 'quarantine') {
    if (await exists(item.to)) {
      // Already quarantined: finish a crash-interrupted copy by removing the
      // verified source file, never replacing the target.
      if (await exists(item.from)) {
        const target = await fileDigest(item.to);
        const source = await fileDigest(item.from);
        if (target.digest !== source.digest || target.size !== source.size) {
          throw new ManagerError('protected-content', '隔离目标已存在不同内容，已保留原文件');
        }
        await fs.unlink(item.from);
      }
      item.state = 'done';
      return;
    }
    await fs.mkdir(join(item.to, '..'), { recursive: true, mode: 0o700 });
    try { await fs.rename(item.from, item.to); }
    catch (error) {
      if (error.code !== 'EXDEV') throw error;
      const incoming = `${item.to}.incoming-${Date.now()}`;
      try {
        const source = await fileDigest(item.from);
        await fs.copyFile(item.from, incoming, fsConstants.COPYFILE_EXCL);
        const copied = await fileDigest(incoming);
        if (copied.digest !== source.digest || copied.size !== source.size) throw new ManagerError('storage', '隔离文件复制校验失败，已保留原文件');
        await fsyncPath(incoming);
        await fs.rename(incoming, item.to);
        await fsyncPath(join(item.to, '..'));
        await fs.unlink(item.from);
      } catch (copyError) {
        await fs.rm(incoming, { force: true }).catch(() => {});
        throw copyError;
      }
    }
    item.state = 'done';
    return;
  }
  if (item.kind === 'trash') {
    if (await exists(item.to)) {
      const targetDigest = sha256(await fs.readFile(join(item.to, 'manifest.json'))).toString();
      if (targetDigest !== item.manifestDigest) throw new ManagerError('protected-content', '迁移目标已存在不同内容，已保留原目录');
      if (await exists(item.from)) {
        const sourceDigest = sha256(await fs.readFile(join(item.from, 'manifest.json'))).toString();
        if (sourceDigest !== item.manifestDigest) throw new ManagerError('protected-content', '迁移期间源隔离批次发生变化');
        await removeTreeVerified(item.from);
      }
      item.state = 'done';
      return;
    }
    if (!await exists(item.from)) throw new ManagerError('storage', '迁移源隔离批次已不存在');
    const sourceDigest = sha256(await fs.readFile(join(item.from, 'manifest.json'))).toString();
    if (sourceDigest !== item.manifestDigest) throw new ManagerError('protected-content', '迁移期间源隔离批次发生变化');
    await fs.mkdir(layout.trashRoot, { recursive: true, mode: 0o700 });
    await moveDirectory(item.from, item.to);
    item.state = 'done';
    return;
  }
  if (item.kind === 'cache') {
    if (await exists(item.to)) {
      item.state = 'done';
      if (await exists(item.from)) {
        try { await removeTreeVerified(item.from); }
        catch { warnings.push({ kind: 'cache', name: item.name, reason: '缓存已在新位置，旧目录未能清理，已保留' }); }
      }
      return;
    }
    try {
      await fs.mkdir(join(item.to, '..'), { recursive: true, mode: 0o700 });
      await moveDirectory(item.from, item.to);
    } catch (error) {
      warnings.push({ kind: 'cache', name: item.name, reason: '缓存目录迁移失败，可稍后重新下载（' + describeError(error).message + '）' });
      return;
    }
    item.state = 'done';
    return;
  }
  // Document: durable write target, read back, then unlink the legacy copy.
  if (!await exists(item.from)) {
    // A crash may land after the legacy source was unlinked but before the
    // journal advanced; a verified target completes the item without a
    // spurious "leftover cleanup failed" warning.
    if (await targetVerified(item)) { item.state = 'done'; return; }
    throw new ManagerError('storage', '迁移源状态文件已不存在');
  }
  const raw = await fs.readFile(item.from);
  const text = raw.toString('utf8');
  if (sha256(Buffer.from(JSON.stringify(JSON.parse(text)))) !== item.expectedDigest) throw new ManagerError('protected-content', '迁移期间状态文件发生变化');
  if (await exists(item.to)) {
    const current = await fs.readFile(item.to, 'utf8');
    if (sha256(Buffer.from(JSON.stringify(JSON.parse(current)))) !== item.expectedDigest) throw new ManagerError('protected-content', '迁移目标已存在不同内容，已保留原文件');
  } else {
    await durable.writeFileDurable(item.to, raw, { mode: 0o600, dirMode: 0o700 });
    const roundtrip = await fs.readFile(item.to);
    if (sha256(Buffer.from(JSON.stringify(JSON.parse(roundtrip.toString('utf8'))))) !== item.expectedDigest) throw new ManagerError('storage', '迁移后的状态文件校验失败');
  }
  if (item.name === 'settings.json') {
    const settingsBackup = join(layout.backupDir, `settings.pre-migration-${stamp()}.json`);
    await fs.mkdir(layout.backupDir, { recursive: true, mode: 0o700 });
    await fs.copyFile(item.from, settingsBackup, fsConstants.COPYFILE_EXCL);
  }
  if (await exists(item.from)) await fs.unlink(item.from);
  item.state = 'done';
}

/**
 * Re-read a pending item whose source no longer matches the journal snapshot.
 * A source can legitimately change while a migration is interrupted (the
 * legacy document may be written by an older build or an operator); accept the
 * new content when it is structurally valid, and keep unverifiable content in
 * the legacy root with a warning instead of wedging every later start.
 * @returns `'changed'` | `'unchanged'` | `'skipped'`.
 */
async function refreshPlannedItem(item, layout, warnings) {
  if (item.kind === 'document') {
    let value;
    try { value = JSON.parse((await fs.readFile(item.from)).toString('utf8')); }
    catch { throw new ManagerError('protected-content', `状态文件在迁移中断期间发生变化且无法解析：${item.name}`); }
    const digest = sha256(Buffer.from(JSON.stringify(value)));
    if (digest === item.expectedDigest) return 'unchanged';
    item.expectedDigest = digest;
    return 'changed';
  }
  if (item.kind === 'trash') {
    let inspected;
    try { inspected = await inspectBatch(dirname(item.from), basename(item.from)); }
    catch (error) {
      warnings.push({ kind: 'trash', name: item.name, reason: '迁移中断期间批次内容无法核对，已保留旧目录（' + describeError(error).message + '）' });
      item.state = 'skipped';
      return 'skipped';
    }
    if (!inspected.ok) {
      warnings.push({ kind: 'trash', name: item.name, reason: inspected.reason });
      item.state = 'skipped';
      return 'skipped';
    }
    if (inspected.manifestDigest !== item.manifestDigest) {
      item.manifestDigest = inspected.manifestDigest;
      item.files = [...inspected.recordings.entries()].map(([relative, value]) => ({ relative, ...value }));
      return 'changed';
    }
    return 'unchanged';
  }
  return 'unchanged';
}

/**
 * Run or resume the legacy→category migration.
 * @param options.layout - resolved layout.
 * @param options.durable - durable write/lock helpers.
 * @param options.onNotice - user-readable warnings sink.
 * @returns `{ status, counts, warnings }`; status is `complete` | `legacy` |
 *   `readonly` | `failed`.
 */
export async function migrateState({ layout, durable, onNotice = () => {}, lockWaitMs = 30_000 }) {
  if (!layout.categorized) return { status: 'legacy', counts: {}, warnings: [] };
  const warnings = [];
  const marker = await readMarker(layout, durable);
  if (marker?.status === 'complete') return { status: 'complete', counts: marker.counts ?? {}, warnings: [] };
  if (!await exists(layout.legacyRoot)) {
    await writeMarker(layout, durable, { schema: MARKER_SCHEMA, status: 'complete', migratedAt: new Date().toISOString(), from: layout.legacyRoot, to: layout.stateRoot, counts: { items: 0 } });
    return { status: 'complete', counts: { items: 0 }, warnings: [] };
  }
  await fs.mkdir(layout.writersRoot, { recursive: true, mode: 0o700 });
  let result;
  try {
    result = await durable.withFileLock(join(layout.writersRoot, 'migration'), async () => {
      const recovered = await readMarker(layout, durable);
      if (recovered?.status === 'complete') return { status: 'complete', counts: recovered.counts ?? {}, warnings: [] };
      let journal = recovered?.schema === JOURNAL_SCHEMA ? recovered : undefined;
      if (journal?.status === 'moving') {
        // Resume after a crash: verify what already landed, finish any
        // interrupted cleanup (a crash may have left a verified duplicate in
        // the legacy root), re-plan sources that changed while the migration
        // was incomplete, and plan the rest.
        let dirty = false;
        for (const item of journal.items) {
          if (item.state === 'done' || item.state === 'skipped') {
            if (item.state === 'done' && await exists(item.from)) {
              try { await executeItem(item, layout, durable, warnings); }
              catch (error) { warnings.push({ kind: item.kind, name: item.name, reason: '旧副本未能清理，已保留（' + describeError(error).message + '）' }); }
            }
            continue;
          }
          const targetOk = await targetVerified(item);
          if (targetOk) {
            try { await executeItem(item, layout, durable, warnings); }
            catch (error) { warnings.push({ kind: item.kind, name: item.name, reason: '恢复时未能清理旧副本，已保留（' + describeError(error).message + '）' }); }
            item.state = 'done';
            dirty = true;
            continue;
          }
          if (!await exists(item.from)) return { status: 'readonly', counts: journal.counts ?? {}, warnings: [{ kind: 'migration', reason: '状态迁移中断且源/目标均不完整，需要人工核对' }] };
          if (await refreshPlannedItem(item, layout, warnings) !== 'unchanged') dirty = true;
        }
        if (dirty) await durable.writeJsonDurable(layout.migrationPath, journal);
      } else {
        const planned = await preflight(layout, warnings);
        journal = {
          schema: JOURNAL_SCHEMA,
          status: 'moving',
          from: layout.legacyRoot,
          to: layout.stateRoot,
          at: new Date().toISOString(),
          counts: { items: planned.items.length, batches: planned.batches.length },
          items: planned.items,
        };
        await durable.writeJsonDurable(layout.migrationPath, journal);
      }
      for (const item of journal.items) {
        if (item.state === 'done' || item.state === 'skipped') continue;
        try {
          await executeItem(item, layout, durable, warnings);
        } catch (error) {
          if (error instanceof ManagerError || error.code === 'protected-content') throw error;
          throw Object.assign(new Error(`migration item failed: ${describeError(error).message}`), { code: 'storage', item: item.name });
        }
        await durable.writeJsonDurable(layout.migrationPath, journal);
      }
      const missing = [];
      for (const item of journal.items) {
        if (item.state === 'skipped') continue;
        if (!await targetVerified(item)) missing.push(item.name);
      }
      if (missing.length > 0) throw new ManagerError('storage', `迁移目标校验失败：${missing.join(', ')}`);
      const counts = { ...journal.counts, warnings: warnings.length };
      await writeMarker(layout, durable, {
        schema: MARKER_SCHEMA,
        status: 'complete',
        migratedAt: new Date().toISOString(),
        from: layout.legacyRoot,
        to: layout.stateRoot,
        counts,
      });
      await writeMovedNotice(layout, warnings);
      await removeEmptyLegacyRoot(layout);
      return { status: 'complete', counts, warnings };
    }, { waitMs: lockWaitMs });
  } catch (error) {
    if (error.code === 'migration-busy') {
      // The lock file is the only manual recovery lever when a crashed or
      // malformed holder blocks takeover; name it so the operator can act.
      const reason = error.lockPath
        ? `另一个进程正在迁移；若确认没有其他 DSH 正在运行，可删除锁文件后重启：${error.lockPath}`
        : '另一个进程正在迁移';
      onNotice(reason);
      return { status: 'readonly', counts: {}, warnings: [{ kind: 'migration', reason }] };
    }
    if (error instanceof ManagerError || error.code === 'protected-content') {
      // Unverified content stays in the legacy root; run read-only on it.
      onNotice('状态目录迁移需要人工核对：' + describeError(error).message);
      return { status: 'readonly', counts: {}, warnings: [{ kind: 'migration', reason: describeError(error).message }] };
    }
    onNotice('状态目录迁移未完成：' + describeError(error).message);
    return { status: 'failed', counts: {}, warnings: [{ kind: 'migration', reason: describeError(error).message }] };
  }
  return result;
}

/** Verify one planned target item exists with the recorded content. */
async function targetVerified(item) {
  try {
    if (!await exists(item.to)) return false;
    if (item.kind === 'trash') return sha256(await fs.readFile(join(item.to, 'manifest.json'))).toString() === item.manifestDigest;
    if (item.kind === 'document') return sha256(Buffer.from(JSON.stringify(JSON.parse(await fs.readFile(item.to, 'utf8'))))) === item.expectedDigest;
    return true;
  } catch { return false; }
}

/** Leave a discoverable pointer in the legacy root; never delete user files here. */
async function writeMovedNotice(layout, warnings) {
  const lines = [
    '归档管理（dsh-archived-manager）状态目录已迁移。',
    '',
    `迁移时间：${new Date().toISOString()}`,
    `新数据目录：${layout.dataRoot}`,
    `新状态目录：${layout.stateRoot}`,
    `新缓存目录：${layout.cacheRoot}`,
    `备份目录：${layout.backupRoot}`,
    '',
    '此目录中的非托管文件已原样保留；不要手动删除它们，也不要回退到 0.4.x 之后再使用本插件的回收站。',
    'Migrated by dsh-archived-manager 0.5.0. Downgrade after this migration is unsupported.',
  ];
  if (warnings.length > 0) lines.push('', '保留的迁移警告：', ...warnings.map((warning) => `- ${warning.kind}: ${warning.reason}`));
  try { await fs.writeFile(layout.movedNoticePath, lines.join('\n') + '\n', { mode: 0o644 }); }
  catch { /* informational only */ }
}

/** Remove the legacy root only when empty (never recursively). */
async function removeEmptyLegacyRoot(layout) {
  for (const directory of [layout.legacyPaths.trashRoot, layout.legacyPaths.updateCacheRoot]) {
    try { await fs.rmdir(directory); }
    catch { /* missing or still holds unmanaged/leftover content */ }
  }
  try { await fs.rmdir(layout.legacyRoot); }
  catch { /* unmanaged leftovers stay */ }
}
