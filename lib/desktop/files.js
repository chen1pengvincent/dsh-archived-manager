/**
 * Desktop file actions: status verification plus `/files` and `/open-folder`.
 *
 * 0.3.0-rc.1 removed `ctx.sessionController.openWorkspacePath` and
 * `workspaceDesktop()`; the public replacement is `ctx.desktopFiles`:
 * `canOpen()` reports availability and `open({path, action?}, signal)`
 * re-verifies the Host path through `ctx.fs` itself before handing it to the
 * OS. This module keeps the plugin's own path status pre-check (unmapped /
 * file-missing / directory-missing / permission-denied / desktop-unavailable)
 * so the UI copy and behavior stay identical, then delegates the open.
 */
import { promises as fs } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { ManagerError } from '../contracts/errors.js';
import { assertId } from '../contracts/validation.js';
import { inspectSession } from '../sessions/inspection.js';
import { boundaryFor } from '../platform/paths.js';

function service(ctx, name) {
  try { return ctx.get(name); }
  catch { return undefined; }
}

const OPEN_TIMEOUT_MS = 30_000;

/**
 * @param options.ctx - host context.
 * @param options.layout - resolved layout (`home`).
 * @param options.catalog - catalog adapter (`locate`).
 * @param options.registry - registry adapter (`archived`).
 * @param options.trash - trash adapter (`readManifest`).
 * @param options.support - leaf helpers (`latestLog`).
 */
export function createDesktopFiles({ ctx, layout, catalog, registry, trash, support }) {
  const home = layout.home;
  const { locate } = catalog;
  const { archived } = registry;
  const { readManifest, assertEntryDir } = trash;
  const { latestLog } = support;

  async function fileRecords(payload) {
    const id = assertId(payload?.id);
    let directory, workspacePath;
    if (payload.batch !== undefined) {
      const { manifest, batchDir } = await readManifest(payload.batch);
      const matching = manifest.entries.filter((entry) => entry?.id === id);
      if (matching.length !== 1) throw new ManagerError('not-found', '隔离记录不存在或不唯一');
      directory = join(batchDir, assertEntryDir(matching[0].dir));
      workspacePath = matching[0].workspacePath;
    } else {
      if (!archived().has(id)) throw new ManagerError('not-archived', 'session is not archived');
      directory = await locate(id);
    }
    if (!directory) throw new ManagerError('files-missing', '会话记录已不存在，无法读取已记录的文件位置');
    // Read from disk without opening/resuming a session; quarantine works too.
    const checked = await inspectSession(boundaryFor(layout, directory), directory, id, { allowUnknown: true, includeRecordedFiles: true });
    const latest = latestLog(checked);
    workspacePath = latest.header.cwd || workspacePath;
    return { files: latest.recordedFiles, workspacePath, warning: checked.warning };
  }

  async function locationStatus(path, workspace = false) {
    const unavailable = (status, reason) => ({ status, reason, canOpen: false });
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return unavailable('unmapped', '路径无法映射到当前主机');
    const adapter = service(ctx, 'fs');
    if (!adapter || typeof adapter.processPathFromHostPath !== 'function' || typeof adapter.resolve !== 'function' || typeof adapter.processPath !== 'function') return unavailable('unmapped', '当前环境没有可验证的主机路径映射');
    try {
      const mapped = adapter.processPathFromHostPath(path);
      if (mapped === undefined) return unavailable('unmapped', '路径无法映射到当前主机');
      const parent = workspace ? path : dirname(path);
      // A known path may be missing, but no ancestor guess is substituted.
      let target;
      try { target = await fs.lstat(path); }
      catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
      if (target?.isSymbolicLink()) return unavailable('unmapped', '文件位置是链接，无法确认原位置');
      if (target && !(workspace ? target.isDirectory() : target.isFile())) return unavailable('invalid', workspace ? '工作区位置不是目录' : '记录位置不是普通文件');
      let parentStat;
      try { parentStat = await fs.stat(parent); }
      catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return unavailable('directory-missing', '所在文件夹已不存在');
        throw error;
      }
      if (!parentStat.isDirectory()) return unavailable('directory-missing', '所在文件夹已不存在');
      await fs.access(parent, 4);
      const verifiedHostPath = target ? await fs.realpath(path) : join(await fs.realpath(parent), basename(path));
      const roundTrip = adapter.processPath(await adapter.resolve(mapped, {}));
      if (typeof roundTrip !== 'string' || !isAbsolute(roundTrip)) return unavailable('unmapped', '路径无法映射到当前主机');
      const mappedCanonical = target ? await fs.realpath(roundTrip) : join(await fs.realpath(dirname(roundTrip)), basename(roundTrip));
      if (mappedCanonical !== verifiedHostPath) return unavailable('unmapped', '路径无法映射到当前主机');
      const desktop = service(ctx, 'desktopFiles');
      let desktopAvailable = false;
      try {
        desktopAvailable = typeof desktop?.canOpen === 'function' && desktop.canOpen() === true;
        if (desktopAvailable && typeof desktop.hostDesktop === 'function') desktopAvailable = desktop.hostDesktop()?.available !== false;
      } catch { desktopAvailable = false; }
      if (!desktopAvailable) return unavailable('desktop-unavailable', '当前主机没有可用的桌面文件管理器');
      return { status: target ? 'available' : 'file-missing', reason: target ? '' : '文件已不存在，可打开已记录的所在文件夹', canOpen: true, verifiedHostPath };
    } catch (error) {
      return unavailable(error.code === 'EACCES' || error.code === 'EPERM' ? 'permission-denied' : 'unavailable', error.code === 'EACCES' || error.code === 'EPERM' ? '没有访问此文件夹的权限' : '无法核对文件位置');
    }
  }

  async function files(payload) {
    const records = await fileRecords(payload);
    const publicLocation = async (path, workspace = false) => { const { verifiedHostPath, ...status } = await locationStatus(path, workspace); return status; };
    const files = await Promise.all(records.files.map(async (file) => ({ ...file, ...await publicLocation(file.path) })));
    const workspace = records.workspacePath ? { path: records.workspacePath, ...await publicLocation(records.workspacePath, true) } : null;
    return { files, workspace, coverage: 'recorded-only', ...(records.warning ? { warning: records.warning } : {}) };
  }

  async function openFolder(payload) {
    const records = await fileRecords(payload);
    const workspace = payload.workspace === true;
    const path = workspace ? records.workspacePath : records.files.find((file) => file.path === payload.path)?.path;
    if (!path) throw new ManagerError('invalid', '请求的位置没有对应的会话结构化记录');
    const status = await locationStatus(path, workspace);
    if (!status.canOpen) throw new ManagerError(status.status, status.reason);
    // Reveal an existing regular file. Only a verified directory uses open.
    const target = workspace ? status.verifiedHostPath : status.status === 'file-missing' ? dirname(status.verifiedHostPath) : status.verifiedHostPath;
    const desktop = service(ctx, 'desktopFiles');
    if (!desktop || typeof desktop.open !== 'function') throw new ManagerError('desktop-unavailable', '当前主机没有可用的桌面文件管理器');
    const signal = AbortSignal.timeout(OPEN_TIMEOUT_MS);
    // `desktopFiles.open` re-verifies the Host path through `ctx.fs`; the
    // pre-check above supplies the user-facing status and refuses mismatches.
    await desktop.open({ path: target, ...(!workspace && status.status === 'available' ? { action: 'reveal' } : {}) }, signal);
    return { opened: true, directory: workspace ? path : dirname(path), status: status.status };
  }

  return { locationStatus, fileRecords, files, openFolder };
}
