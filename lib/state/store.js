/**
 * Schema-versioned JSON documents with corruption quarantine and a legacy
 * read fallback while migration is incomplete.
 *
 * Every read-modify-write of a document goes through `withFileLock` and every
 * commit is an atomic durable replace, so a second DSH process cannot
 * interleave a trash manifest or pending journal with this one.
 */
import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import { ManagerError } from '../contracts/errors.js';
import { stamp } from '../platform/identity.js';

/** Document name → target/legacy path mapping. */
function documentTable(layout) {
  return {
    archiveTimes: { target: layout.archiveTimesPath, legacy: layout.legacyPaths.archiveTimesPath, version: [1, 2] },
    settings: { target: layout.settingsPath, legacy: layout.legacyPaths.settingsPath, version: [1] },
    pending: { target: layout.pendingPath, legacy: layout.legacyPaths.pendingPath, version: [1] },
    updateState: { target: layout.updateStatePath, legacy: layout.legacyPaths.updateStatePath, schema: [1] },
    migration: { target: layout.migrationPath, legacy: null, schema: [1] },
  };
}

/**
 * @param options.layout - resolved layout from `platform/paths.js`.
 * @param options.durable - durable write/lock helpers.
 * @param options.onNotice - receives user-readable corruption notices.
 * @param options.mode - `target` | `fallback` (serve legacy when target is
 *   absent; used before/while migration completes) | `readonly` (legacy
 *   read-only after a migration needs review).
 */
export function createStateStore({ layout, durable, onNotice = () => {}, mode = layout.categorized ? 'target' : 'fallback' }) {
  const documents = documentTable(layout);
  let activeMode = mode;

  /** @returns `{ target, legacy }` paths for a logical document. */
  function pathsOf(name) {
    const entry = documents[name];
    if (!entry) throw new ManagerError('storage', `unknown state document: ${name}`);
    return entry;
  }

  /** Path to read from: target when present (or in target mode), else legacy. */
  async function readPath(name) {
    const { target, legacy } = pathsOf(name);
    if (activeMode === 'readonly') return legacy;
    if (activeMode === 'target') return target;
    if (await exists(target)) return target;
    if (legacy && await exists(legacy)) return legacy;
    return target;
  }

  /** Path a write must land on: the active document location after migration. */
  function writePath(name, readFrom) {
    const { target, legacy } = pathsOf(name);
    // While migration is incomplete the read path may be legacy; keep writes
    // beside the data so a later migration moves the newest document.
    if (activeMode === 'fallback' && readFrom === legacy) return legacy;
    return target;
  }

  async function exists(path) {
    if (!path) return false;
    try { await fs.lstat(path); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }

  /** Move a corrupt document into the backup category and report it once. */
  async function quarantine(name, source, reason) {
    if (!source) return;
    // While the migration needs review the legacy documents are the recovery
    // journal's source of truth: moving one would break the resume. Report and
    // keep the original file untouched for the operator.
    if (activeMode === 'readonly') {
      onNotice(`状态文件 ${basename(source)} 无法解析（${reason}）；迁移待人工核对，已保留原文件`);
      return;
    }
    await fs.mkdir(layout.backupDir, { recursive: true, mode: 0o700 }).catch(() => {});
    const destination = join(layout.backupDir, `${name}.corrupt-${stamp()}.json`);
    try {
      await fs.rename(source, destination);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        await fs.copyFile(source, destination).then(() => fs.rm(source, { force: true })).catch(() => {});
        onNotice(`无法隔离损坏的状态文件 ${basename(source)}（${error.message}），已保留原文件`);
        return;
      }
    }
    onNotice(`状态文件 ${basename(source)} 无法解析（${reason}），已另存为 ${destination}`);
  }

  /**
   * Read one document.
   * @param name - logical document name.
   * @param options - `validate(value)` returning true when the value is usable.
   * @returns `{ value, path }`, or `{ value: undefined, missing: true }`.
   */
  async function read(name, { validate, maxBytes = 8 * 1024 * 1024 } = {}) {
    const path = await readPath(name);
    let source;
    try { source = await fs.readFile(path); }
    catch (error) {
      if (error.code === 'ENOENT') return { value: undefined, missing: true, path };
      throw error;
    }
    if (source.length > maxBytes) {
      await quarantine(name, path, '文件过大');
      return { value: undefined, missing: true, path };
    }
    let value;
    try { value = JSON.parse(source.toString('utf8')); }
    catch (error) {
      await quarantine(name, path, error.message);
      return { value: undefined, missing: true, path };
    }
    if (validate && !validate(value)) {
      await quarantine(name, path, '内容结构不符合预期');
      return { value: undefined, missing: true, path };
    }
    return { value, path };
  }

  /**
   * Durable read-modify-write of one document under its cross-process lock.
   * @param name - logical document name.
   * @param change - receives the current value (or undefined) and returns the
   *   next value; `undefined` means "leave unchanged".
   * @returns the written value, or undefined when unchanged/read-only.
   */
  async function update(name, change, { validate } = {}) {
    if (activeMode === 'readonly') throw new ManagerError('migration-required', '状态目录迁移需要人工核对，暂不能修改设置');
    const { target } = pathsOf(name);
    return durable.withFileLock(target, async () => {
      const current = (await read(name, { validate })).value;
      const next = await change(current);
      if (next === undefined) return current;
      const path = writePath(name, (await readPath(name)));
      await durable.writeJsonDurable(path, next);
      return next;
    });
  }

  /**
   * Raw bytes of a document for consumers that keep their own queue (ledger).
   * A document larger than `maxBytes` is refused before it is read into memory;
   * the error carries the offending path so the caller can quarantine it.
   */
  async function readRaw(name, { maxBytes = 8 * 1024 * 1024 } = {}) {
    const path = await readPath(name);
    let stat;
    try { stat = await fs.lstat(path); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw Object.assign(new Error('state document is not a regular file'), { code: 'protected-content', path });
    }
    if (stat.size > maxBytes) {
      throw Object.assign(new Error('state document is too large'), { code: 'protected-content', path });
    }
    try { return { bytes: await fs.readFile(path), path }; }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  }

  /** Durable raw write (atomic replace + fsync) to the active document path. */
  async function writeRaw(name, bytes) {
    if (activeMode === 'readonly') throw new ManagerError('migration-required', '状态目录迁移需要人工核对，暂不能写入状态');
    const path = await readPath(name);
    await durable.writeFileDurable(path, bytes, { mode: 0o600, dirMode: 0o700 });
    return path;
  }

  /** The path a document is currently read from (for `/health` diagnostics). */
  async function currentPath(name) { return readPath(name); }

  return {
    layout,
    paths: pathsOf,
    read,
    readRaw,
    writeRaw,
    currentPath,
    update,
    quarantine,
    /** Current fallback mode (exposed for `/health` diagnostics). */
    get mode() { return activeMode; },
    /** Manager start decides the mode after the migration engine ran. */
    setMode(next) { activeMode = next; },
  };
}
