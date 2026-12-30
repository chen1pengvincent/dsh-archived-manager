/**
 * One-package self update, owned by a process-global job rather than by the
 * replaced Cordis fiber.
 *
 * The upgrade path is a byte-verified GitHub release tarball (the plugin's
 * integrity story): download+verify into the `cache` category, snapshot the
 * current installation, then `removeBundle` → `installBundle` → verify, with
 * restore-on-failure. Release URL, pinned Git and local `link:` sources use
 * this verified-tarball path: `pluginManager.updateBundle`
 * in DSH 0.3.0 cannot restore an older version (it refuses downgrades) and
 * needs a pinned Git spec the release-based confirmation does not carry, so
 * deploying the verified release tarball through remove+install is the only
 * strategy that supports both update and restore for those sources.
 *
 * An npm registry copy is deliberately upgraded through DSH's own plugin page
 * instead. Reinstalling a cached tarball here would replace its registry
 * dependency with a local file, removing the host's future one-click update.
 *
 * The in-page UI needs no external control page: `prepare` returns a one-time
 * confirmation token plus the fixed target/recovery URLs, `start` consumes the
 * token, and the page polls the survivor status route. Survivor routes are
 * registered directly on the host web server (outside the plugin fiber's
 * effect) so they keep answering while the package is removed/reinstalled;
 * they carry their own lifetime and are disposed when the job settles + TTL.
 */
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { UpdateError } from '../contracts/errors.js';
import * as durable from '../platform/durable-write.js';
import { allowedOriginHeader, isLoopbackAddress, matchesOriginHost } from '../platform/request-origin.js';
import {
  PACKAGE_NAME,
  REPOSITORY,
  compareVersions,
  isVersion,
  latestRelease,
  releaseById,
  releaseByVersion,
  stableAssetUrl,
} from './releases.js';
import { cacheRelease, packageCachePath, verifyCachedRelease } from './cache.js';

const REGISTRY = Symbol.for('dsh-archived-manager.update-jobs.v1');
const ACTIVE = new Set(['removing', 'installing', 'restoring', 'verifying']);
const TOKEN = /^[a-f0-9]{48}$/;
const PHASES = new Set(['prepared', ...ACTIVE, 'installed', 'restart-required', 'restored', 'failed', 'unknown']);
const DEFAULT_TTL = 24 * 60 * 60 * 1000;
const CONFIRM_TTL = 5 * 60 * 1000;
const MAX_BODY = 4 * 1024;
const HOST_REGISTRY_UPDATE_NOTICE = '当前版本从 npm 安装。请在 DSH 的「插件 → 会话管理」详情页点击「更新」，以保留 npm 安装来源与后续一键更新能力。';
const globals = () => (globalThis[REGISTRY] ??= new Map());
const copy = (value) => JSON.parse(JSON.stringify(value));
const message = (error) => (error instanceof UpdateError || ['migration-required', 'updating'].includes(error?.code)
  ? error.message : '操作未能完成，请核对当前安装状态后重试。');
const unwrap = (value) => {
  if (value && typeof value.ok === 'boolean') {
    if (!value.ok) throw new UpdateError('host', '宿主未能确认操作结果，请先重新核对。');
    return value.value;
  }
  return value;
};
const safeCode = (value) => (typeof value === 'string' && /^[a-z-]{1,80}$/.test(value) ? value : 'host');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function checkedStoredRelease(release) {
  if (!release || !Number.isSafeInteger(release.id) || release.id <= 0 || !Number.isSafeInteger(release.assetId) || release.assetId <= 0
    || !isVersion(release.version) || release.tag !== `v${release.version}` || release.assetUrl !== stableAssetUrl(release.version)
    || release.htmlUrl !== `https://github.com/${REPOSITORY}/releases/tag/v${release.version}`
    || !/^sha256:[a-f0-9]{64}$/.test(release.digest ?? '') || !Number.isSafeInteger(release.size) || release.size <= 0 || release.size > 20 * 1024 * 1024) {
    throw new UpdateError('state', '保存的更新记录无法核验，请使用插件管理器检查安装。');
  }
  return release;
}

function validatePrevious(previous) {
  if (!previous || !isVersion(previous.version) || typeof previous.enabled !== 'boolean' || typeof previous.originalSource !== 'string') {
    throw new UpdateError('state', '保存的原版本记录无效。');
  }
  if (previous.kind === 'release') {
    checkedStoredRelease(previous.release);
    if (previous.release.version !== previous.version) throw new UpdateError('state', '保存的原版本记录不一致。');
  } else if (previous.kind === 'link') {
    if (typeof previous.source !== 'string' || !previous.source.startsWith('link:') || !isAbsolute(previous.source.slice(5)) || previous.source.includes('\0')) {
      throw new UpdateError('state', '保存的源码链接无效。');
    }
  } else throw new UpdateError('state', '保存的安装来源无效。');
  return previous;
}

function validateState(state) {
  if (!state || state.schema !== 1) throw new UpdateError('state', '保存的更新记录无法识别。');
  if (state.receipt) checkedStoredRelease(state.receipt);
  if (state.job) {
    if (!TOKEN.test(state.job.id ?? '') || !PHASES.has(state.job.phase)) throw new UpdateError('state', '保存的更新任务无效。');
    checkedStoredRelease(state.job.target);
    validatePrevious(state.job.previous);
    if (typeof state.job.createdAt !== 'string' || typeof state.job.updatedAt !== 'string') throw new UpdateError('state', '保存的更新时间无效。');
  }
  return state;
}

function resultError(result, step) {
  if (result?.application === 'failed' || result?.application === 'cancelled') {
    const code = safeCode(result.error?.code);
    const detail = code === 'stop-profile' ? '当前宿主不能在线卸载此插件，请保持原安装，并在插件管理器处理。'
      : code === 'bundle-in-use' ? '插件仍被使用，未继续安装。' : `${step}未完成，请查看当前安装状态。`;
    throw new UpdateError(code, detail);
  }
  if (!result || !['applied', 'restart-required', 'overridden'].includes(result.application)) {
    throw new UpdateError('unknown', '宿主没有返回可确认的结果，请先核对安装状态。');
  }
  if (result.application === 'overridden') throw new UpdateError('overridden', '宿主配置覆盖了这次修改，请在插件管理器核对。');
  return result;
}

/**
 * @param options Captured host services, loaded version, mutation gate, layout
 *   paths and optional plugin-manager event subscription.
 */
export function createUpdater(options) {
  const home = resolve(options.home);
  // The manager's effective layout is only known after its crash-safe state
  // migration settles (failed/readonly boots fall back to the legacy view), so
  // resolve the paths lazily through the composition root instead of freezing
  // the pre-boot (category) layout here.
  const effectiveLayout = () => {
    const value = typeof options.getLayout === 'function' ? options.getLayout() : options.layout;
    return value && typeof value === 'object' ? value : {};
  };
  const statePath = () => effectiveLayout().updateStatePath ?? join(home, 'archived-manager', 'update-state.json');
  const cacheRoot = () => effectiveLayout().updateCacheRoot ?? join(home, 'archived-manager', 'update-cache');
  let origin = null;
  try { origin = options.webServer?.getOrigin?.() ?? null; } catch { /* unavailable */ }
  const key = `${home}\0${origin ?? ''}`;
  let shared = globals().get(key);
  if (!shared) {
    shared = {
      state: { schema: 1, receipt: null, job: null },
      loaded: false, loading: null, loadError: null, saving: Promise.resolve(),
      survivors: null, running: null, submitting: false, preparing: false, generation: 0,
    };
    globals().set(key, shared);
  }
  shared.generation += 1;
  const attachment = {
    runtimeVersion: options.runtimeVersion ?? null,
    enterUpdate: options.enterUpdate,
    readRuntimeVersion: options.readRuntimeVersion,
  };
  shared.attachment = attachment;
  const manager = options.pluginManager;
  const methods = {};
  for (const name of ['listBundles', 'removeBundle', 'installBundle', 'setBundleEnabled']) {
    if (typeof manager?.[name] === 'function') methods[name] = manager[name].bind(manager);
  }
  const register = typeof options.webServer?.register === 'function' ? options.webServer.register.bind(options.webServer) : null;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date().toISOString());
  const ttl = options.controlTtlMs ?? DEFAULT_TTL;
  const confirmTtl = options.confirmTtlMs ?? CONFIRM_TTL;
  // The manager's crash-safe migration settles before the layout is final and
  // before the legacy documents may be written; every updater entry waits for
  // it and refuses mutations while the migration needs review.
  const isReadOnly = () => (typeof options.isReadOnly === 'function' ? options.isReadOnly() === true : false);
  const waitReady = async () => {
    const ready = options.ready;
    if (ready === undefined || ready === null) return;
    try {
      if (typeof ready === 'function') await ready();
      else if (typeof ready.then === 'function') await ready;
    } catch { /* boot failure is surfaced by the manager */ }
  };
  let checked = null, detached = false;
  const capabilityReason = !origin || !register || !methods.listBundles || !methods.removeBundle || !methods.installBundle
    ? '当前宿主未提供完整更新能力。'
    : typeof shared.attachment.enterUpdate !== 'function' ? '当前宿主无法确认会话操作已经结束。' : null;
  const matchesRelease = (row, release) => row?.installed === true && row.version === release.version
    && [release.assetUrl, packageCachePath(cacheRoot(), release), `file:${packageCachePath(cacheRoot(), release)}`].includes(row.source);
  const matchesDesired = (row, job, restoring) => {
    if (!restoring) return matchesRelease(row, job.target);
    if (row?.installed !== true || row.version !== job.previous.version) return false;
    if (row.source === job.previous.originalSource) return true;
    return job.previous.kind === 'link' ? row.source === job.previous.source : matchesRelease(row, job.previous.release);
  };

  async function save() {
    if (isReadOnly()) return;
    const snapshot = JSON.stringify(shared.state, null, 2);
    const next = shared.saving.catch(() => {}).then(async () => {
      if (snapshot === shared.persistedState) return;
      // Serialize state rewrites across DSH processes sharing one home.
      await durable.withFileLock(statePath(), () => durable.writeFileDurable(statePath(), snapshot, { mode: 0o600, dirMode: 0o700 }));
      shared.persistedState = snapshot;
    });
    shared.saving = next;
    return next;
  }
  /**
   * Move an unreadable update-state document into the backup category and reset
   * to an empty state, so a torn write cannot permanently disable the updater.
   */
  async function recoverCorruptState() {
    const source = statePath();
    const backupDir = effectiveLayout().backupDir ?? join(home, 'backup', 'archived-manager');
    const destination = join(backupDir, `update-state.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.json`);
    try {
      await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
      await fs.rename(source, destination);
    } catch (renameError) {
      if (renameError.code !== 'ENOENT') {
        try { await fs.copyFile(source, destination); await fs.rm(source, { force: true }); }
        catch { return false; }
      }
    }
    shared.state = { schema: 1, receipt: null, job: null };
    shared.persistedState = undefined;
    shared.loadError = null;
    shared.loading = null;
    shared.recoveryNotice = `上次更新记录无法解析，已隔离到备份目录 ${destination.split(/[\\/]/).pop()}`;
    return true;
  }
  async function load() {
    if (shared.loaded) {
      if (!shared.loadError) return;
      // An operator may remove the unreadable document; allow a fresh load then.
      const gone = await fs.lstat(statePath()).then(() => false, (error) => error.code === 'ENOENT');
      if (!gone) throw shared.loadError;
      shared.loaded = false;
      shared.loading = null;
      shared.loadError = null;
    }
    await waitReady();
    shared.loading ??= (async () => {
      try {
        const stored = await durable.readJsonDocument(statePath());
        shared.state = stored === undefined ? { schema: 1, receipt: null, job: null } : validateState(stored);
        shared.persistedState = JSON.stringify(shared.state, null, 2);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          const recovered = await recoverCorruptState();
          if (!recovered) shared.loadError = error instanceof UpdateError ? error : new UpdateError('state', '无法读取上次更新记录，请先在插件管理器核对。');
        }
      }
      shared.loaded = true;
      if (shared.loadError) throw shared.loadError;
      const job = shared.state.job;
      if (job && ACTIVE.has(job.phase)) {
        job.phase = 'unknown';
        job.error = '上次更新被 DSH 退出中断；正在重新核对实际安装，不会自动重复卸载。';
        job.updatedAt = now();
        await save();
      }
      if (job) ensureSurvivors();
    })();
    await shared.loading;
  }
  async function rowNow() {
    if (!methods.listBundles) throw new UpdateError('unavailable', capabilityReason);
    const rows = unwrap(await methods.listBundles());
    if (!Array.isArray(rows)) throw new UpdateError('unknown', '无法确认当前安装状态。');
    return rows.find((row) => row.name === PACKAGE_NAME) ?? null;
  }
  async function runningVersion() {
    const current = shared.attachment;
    if (typeof current?.readRuntimeVersion === 'function') {
      try { return await current.readRuntimeVersion(); } catch { return null; }
    }
    return current?.runtimeVersion ?? null;
  }
  function publicJob(job = shared.state.job, ignoreSubmission = false) {
    if (!job) return null;
    const installed = job.observed?.installed === true;
    const known = job.observed?.known === true;
    const active = !!shared.running || (!ignoreSubmission && shared.submitting) || ACTIVE.has(job.phase);
    const selectionMatches = job.observed?.enabled === job.previous.enabled;
    const atTarget = matchesRelease(job.observed, job.target) && selectionMatches;
    const atPrevious = matchesDesired(job.observed, job, true) && selectionMatches;
    return {
      id: job.id,
      phase: job.phase,
      busy: active,
      targetVersion: job.target.version,
      previousVersion: job.previous.version,
      installedVersion: known ? (installed ? job.observed.version ?? null : null) : null,
      installationKnown: known,
      installed,
      enabled: job.observed?.enabled ?? null,
      runtimeVersion: shared.attachment?.runtimeVersion ?? null,
      error: job.error ?? null,
      application: job.application ?? null,
      strategy: job.strategy ?? 'tarball',
      canRetry: !active && known && !atTarget && ['failed', 'unknown'].includes(job.phase),
      canRestore: !active && known && !atPrevious && ['failed', 'unknown'].includes(job.phase),
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      targetUrl: job.target.assetUrl,
      recoveryUrl: job.previous.kind === 'release' ? job.previous.release.assetUrl : job.previous.source,
      previousKind: job.previous.kind,
    };
  }
  if (options.onBundlesChanged) {
    attachment.readDisplayInventory = rowNow;
    options.onBundlesChanged(() => {
      attachment.displayRow = null;
      shared.invalidatedRead = shared.inventoryReads ?? 0;
    });
  }
  function rowForDisplay() {
    const job = shared.state.job;
    const active = shared.attachment;
    if (!active.runtimeVersion || !active.readDisplayInventory || shared.running || shared.preparing || shared.submitting
      || (job && job.phase !== 'installed' && job.phase !== 'restored')) return rowNow();
    const cached = active.displayRow;
    if (cached && cached.job === job && Date.now() < cached.expires) return cached.read;
    const entry = { job, expires: Date.now() + 60_000, read: active.readDisplayInventory() };
    active.displayRow = entry;
    entry.read.catch(() => { if (active.displayRow === entry) active.displayRow = null; });
    return entry.read;
  }
  async function readInstallation(readRow = rowNow) {
    if (readRow === rowNow) shared.attachment.displayRow = null;
    const job = shared.state.job;
    const order = (shared.inventoryReads = (shared.inventoryReads ?? 0) + 1);
    let row, error;
    try { row = await readRow(); }
    catch (cause) { error = cause; }
    const runtimeVersion = await runningVersion();
    if (!shared.lastInventory || order > shared.lastInventory.order) shared.lastInventory = { job, order, row, error };
    return { ...shared.lastInventory, runtimeVersion };
  }
  async function observe(job, settleUnknown = false, installation) {
    const snapshot = installation ?? await readInstallation();
    if (job !== shared.state.job || (settleUnknown && shared.running)) return;
    if (snapshot.order !== shared.lastInventory.order || snapshot.order <= (shared.invalidatedRead ?? 0) || snapshot.job !== job) {
      if (!settleUnknown) { job.updatedAt = now(); await save(); }
      return;
    }
    const { row, error, runtimeVersion: runtime } = snapshot;
    const observed = { known: !error, installed: row?.installed === true, version: row?.version ?? null, source: row?.source ?? null, enabled: row?.enabled ?? null };
    const changed = Object.keys(observed).some((name) => observed[name] !== job.observed?.[name]);
    const previousPhase = job.phase;
    job.observed = observed;
    if (!error) {
      const restoring = job.intent === 'restore';
      const desiredFound = matchesDesired(row, job, restoring) && row.enabled === job.previous.enabled;
      if ((settleUnknown && job.phase === 'unknown') || (job.phase === 'restart-required' && desiredFound && runtime === row.version)) {
        if (desiredFound) {
          job.phase = runtime === row.version || job.previous.enabled === false ? (restoring ? 'restored' : 'installed') : 'restart-required';
          job.error = null;
          shared.state.receipt = restoring ? (job.previous.kind === 'release' ? job.previous.release : null) : job.target;
        } else if (row?.installed && row.version === job.previous.version) {
          job.phase = 'failed';
          job.error = row.enabled === false && job.previous.enabled === true ? '上次更新未完成，原版本仍在但已停用；可恢复原来的安装。' : '上次更新未完成，原版本仍已安装。';
        } else if (!row?.installed) {
          job.phase = 'failed';
          job.error = '当前插件未安装，可重试目标版本或恢复原来的安装。';
        }
      }
    }
    if (changed || job.phase !== previousPhase || !settleUnknown) job.updatedAt = now();
    await save();
  }
  async function status({ fresh = false } = {}) {
    try { await load(); }
    catch (error) {
      return {
        runtimeVersion: await runningVersion(), installedVersion: null, sourceKind: 'unknown', source: null,
        busy: false, canUpdate: false, capabilityReason: message(error), job: null,
      };
    }
    const installation = await readInstallation(fresh ? rowNow : rowForDisplay);
    const { row, error, runtimeVersion } = installation;
    const readOnly = isReadOnly();
    const issue = capabilityReason
      ?? (readOnly ? '状态目录迁移尚未完成或需要人工核对，暂不能在线更新插件；请先处理迁移提示并重启 DSH。' : null)
      ?? (error ? message(error) : null);
    const job = shared.state.job;
    if (job) {
      ensureSurvivors();
      if (!shared.running && job.phase !== 'prepared') await observe(job, true, installation);
    }
    const kind = error ? 'unknown' : sourceKind(row, shared.state, cacheRoot());
    const registryManaged = kind === 'registry';
    return {
      runtimeVersion,
      installedVersion: row?.version ?? null,
      sourceKind: kind,
      source: row?.source ?? null,
      busy: !!shared.running || shared.preparing,
      canUpdate: !issue && !registryManaged && !!row?.installed && row.removable !== false && ['link', 'release', 'git'].includes(kind),
      capabilityIssue: issue ?? null,
      capabilityReason: issue ?? (registryManaged ? HOST_REGISTRY_UPDATE_NOTICE
        : (!['link', 'release', 'git'].includes(kind) ? '当前安装来源无法核验，请在插件管理器检查。' : null)),
      remoteAccess: 'loopback-only',
      ...(shared.recoveryNotice ? { notice: shared.recoveryNotice } : {}),
      job: publicJob(),
    };
  }
  async function check() {
    await load();
    const current = await status({ fresh: true });
    const release = await latestRelease(fetchImpl);
    checked = release;
    const currentVersion = current.installedVersion ?? current.runtimeVersion;
    const difference = compareVersions(release.version, currentVersion);
    return { ...current, release: copy(release), relation: difference > 0 ? 'newer' : difference < 0 ? 'older' : 'same', checkedAt: now() };
  }
  async function previousFor(row, kind) {
    if (kind === 'link') {
      const previous = { kind, version: row.version, source: row.source, originalSource: row.source, enabled: row.enabled !== false };
      await verifyLink(previous);
      return previous;
    }
    const release = await releaseByVersion(row.version, fetchImpl);
    await cacheRelease(cacheRoot(), release, fetchImpl);
    return { kind: 'release', version: row.version, release, originalSource: row.source, enabled: row.enabled !== false };
  }
  async function verifyLink(previous) {
    validatePrevious(previous);
    const directory = previous.source.slice(5);
    let manifest;
    try { manifest = JSON.parse(await (await import('node:fs')).promises.readFile(join(directory, 'package.json'), 'utf8')); }
    catch { throw new UpdateError('link', '原来的源码目录已不可读，请在插件管理器恢复安装。'); }
    if (manifest.name !== PACKAGE_NAME || manifest.version !== previous.version || !manifest.dsh?.bundle) {
      throw new UpdateError('link', '原来的源码名称或版本已变化，不能自动恢复该链接。');
    }
    return previous.source;
  }
  async function prepare(payload) {
    if (shared.running || shared.submitting || shared.preparing) throw new UpdateError('busy', '已有更新正在处理。');
    shared.preparing = true;
    try {
      await load();
      if (isReadOnly()) throw new UpdateError('migration-required', '状态目录迁移尚未完成或需要人工核对，暂不能在线更新插件；请先处理迁移提示并重启 DSH。');
      if (capabilityReason) throw new UpdateError('unavailable', capabilityReason);
      if (!checked || payload?.releaseId !== checked.id || payload?.version !== checked.version) throw new UpdateError('target', '请先检查并确认这个稳定版本。');
      const row = await rowNow();
      const kind = sourceKind(row, shared.state, cacheRoot());
      if (kind === 'registry') throw new UpdateError('registry-host', HOST_REGISTRY_UPDATE_NOTICE);
      if (!row?.installed || row.removable === false || !['link', 'release', 'git'].includes(kind)) throw new UpdateError('source', '当前安装不能通过此入口更新。');
      if (kind === 'link' && payload.switchFromLink !== true) throw new UpdateError('link-confirmation', '本地源码链接不会自动覆盖，请明确确认切换为发布版。');
      if (compareVersions(checked.version, row.version) < 0) throw new UpdateError('downgrade', '当前版本高于稳定版，不会自动降级。');
      if (checked.version === row.version && kind !== 'link') throw new UpdateError('same-version', '当前已是这个稳定版本。');
      const target = await releaseById(checked.id, fetchImpl);
      if (['version', 'assetId', 'digest', 'size', 'assetUrl'].some((field) => target[field] !== checked[field])) throw new UpdateError('target-changed', '确认后的安装包已经变化，请重新检查。');
      await cacheRelease(cacheRoot(), target, fetchImpl);
      const previous = await previousFor(row, kind);
      const refreshed = await rowNow();
      if (!refreshed?.installed || refreshed.version !== row.version || refreshed.source !== row.source || refreshed.enabled !== row.enabled) throw new UpdateError('installation-changed', '准备期间安装已变化，请重新检查。');
      const stamp = now();
      const confirmToken = randomBytes(24).toString('hex');
      const job = {
        id: randomBytes(24).toString('hex'), phase: 'prepared', target, previous,
        // One verified-tarball strategy for every install source; see the
        // module header for why `pluginManager.updateBundle` is not used.
        strategy: 'tarball',
        createdAt: stamp, updatedAt: stamp, error: null,
        observed: { known: true, installed: true, version: row.version, source: row.source, enabled: row.enabled },
        confirmTokenHash: sha256(confirmToken),
        confirmExpiresAt: Date.now() + confirmTtl,
      };
      shared.state.job = job;
      shared.persistedState = undefined;
      await save();
      ensureSurvivors();
      return {
        job: publicJob(job),
        confirmation: {
          targetVersion: target.version,
          previousVersion: previous.version,
          previousKind: previous.kind,
          targetUrl: target.assetUrl,
          recoveryUrl: previous.kind === 'release' ? previous.release.assetUrl : previous.source,
          strategy: job.strategy,
          warnings: [
            '更新过程中请保持 DSH 运行。关闭页面不会取消已经开始的安装。',
            previous.kind === 'link' ? '这次会切换为稳定发布版；原源码目录和其中的改动会保留。' : '安装后可能需要重启 DSH。',
          ],
        },
        confirmToken,
      };
    } finally {
      shared.preparing = false;
      releaseIfIdle();
    }
  }
  async function phase(job, name) {
    job.phase = name;
    job.updatedAt = now();
    await save();
  }
  async function runJob(job, action) {
    const restoring = action === 'restore';
    const desiredVersion = restoring ? job.previous.version : job.target.version;
    job.intent = restoring ? 'restore' : 'update';
    job.error = null;
    try {
      const enter = shared.attachment.enterUpdate;
      if (typeof enter !== 'function') throw new UpdateError('busy', '当前无法确认会话操作已经结束。');
      await enter(async () => {
        if (!restoring) {
          const available = await releaseById(job.target.id, fetchImpl);
          if (['version', 'assetId', 'digest', 'size', 'assetUrl'].some((field) => available[field] !== job.target[field])) throw new UpdateError('target-changed', '已确认的发布目标已撤回或变化，未开始卸载。请重新检查。');
          if (action === 'retry') await cacheRelease(cacheRoot(), job.target, fetchImpl);
        }
        const current = await rowNow();
        const alreadyDesired = matchesDesired(current, job, restoring);
        const spec = alreadyDesired ? null : restoring && job.previous.kind === 'link' ? await verifyLink(job.previous) : await verifyCachedRelease(cacheRoot(), restoring ? job.previous.release : job.target);
        let outcome;
        if (alreadyDesired) {
          if (current.enabled !== job.previous.enabled) {
            await phase(job, restoring ? 'restoring' : 'installing');
            outcome = resultError(unwrap(await methods.setBundleEnabled(PACKAGE_NAME, job.previous.enabled)), '恢复启用状态');
          } else outcome = { application: (await runningVersion()) === desiredVersion || job.previous.enabled === false ? 'applied' : 'restart-required' };
        } else {
          if (current?.installed) {
            const originalUnchanged = current.version === job.previous.version && current.source === job.previous.originalSource;
            if (!originalUnchanged && !(restoring && matchesRelease(current, job.target))) throw new UpdateError('installation-changed', '安装已由其他操作修改，未再次卸载。请先核对。');
            await phase(job, 'removing');
            const generation = shared.generation;
            resultError(unwrap(await methods.removeBundle(PACKAGE_NAME)), '卸载');
            const afterRemoval = await rowNow();
            if (afterRemoval?.installed) throw new UpdateError('remove-unconfirmed', '旧版本仍在安装列表中，未继续安装。');
            if (generation === shared.generation) shared.attachment.runtimeVersion = null;
            await observe(job);
          }
          await phase(job, restoring ? 'restoring' : 'installing');
          const result = unwrap(await methods.installBundle(spec, { enabled: job.previous.enabled, saveExact: true, requestId: `archived-update-${job.id}-${randomBytes(6).toString('hex')}` }));
          outcome = resultError(result, '安装');
          if ((result.bundle && result.bundle !== PACKAGE_NAME) || (result.version && result.version !== desiredVersion)) throw new UpdateError('package-mismatch', '宿主返回的安装目标不匹配，必须在插件管理器核对。');
        }
        await phase(job, 'verifying');
        const installed = await rowNow();
        if (!matchesDesired(installed, job, restoring) || installed.enabled !== job.previous.enabled) throw new UpdateError('install-unconfirmed', '尚未确认目标版本、来源和启用状态，请先核对后再重试。');
        job.application = outcome.application;
        if (restoring) shared.state.receipt = job.previous.kind === 'release' ? job.previous.release : null;
        else shared.state.receipt = job.target;
        const runtime = await runningVersion();
        const restartNeeded = outcome.application === 'restart-required' || (job.previous.enabled !== false && runtime !== desiredVersion);
        job.phase = restartNeeded ? 'restart-required' : restoring ? 'restored' : 'installed';
        job.error = null;
        await observe(job);
      });
    } catch (error) {
      job.phase = error?.code === 'unknown' ? 'unknown' : 'failed';
      job.error = message(error);
      await observe(job).catch(() => { job.error = '无法保存或确认更新结果，请在插件管理器核对实际安装。'; });
    } finally {
      scheduleRetention();
    }
  }
  /** Validate the one-time token without consuming it. */
  function checkConfirmation(job, token) {
    if (typeof token !== 'string' || token.length === 0) throw new UpdateError('confirm', '缺少更新确认信息，请重新准备更新。');
    if (job.phase !== 'prepared') throw new UpdateError('state', '此更新已经提交，请先核对结果。');
    if (typeof job.confirmTokenHash !== 'string' || typeof job.confirmExpiresAt !== 'number' || job.confirmExpiresAt < Date.now()) {
      throw new UpdateError('expired', '更新确认已过期，请重新准备更新。');
    }
    if (sha256(token) !== job.confirmTokenHash) throw new UpdateError('confirm', '更新确认无效，请重新准备更新。');
  }

  /**
   * Consume the token only after every pre-start check passed, so a refused
   * start (installation changed, busy gate, …) can be retried with the same
   * confirmation instead of forcing a new prepare.
   */
  function consumeConfirmation(job, token) {
    checkConfirmation(job, token);
    job.confirmTokenHash = undefined;
    job.confirmExpiresAt = undefined;
    job.confirmedAt = now();
  }
  async function startAction(request) {
    const job = shared.state.job;
    if (!job || request?.jobId !== job.id) throw new UpdateError('expired', '这个更新任务已过期，请重新检查更新。');
    if (shared.running || shared.submitting || shared.preparing) throw new UpdateError('busy', '更新正在进行，请等待结果。');
    const action = request?.action ?? 'start';
    if (action === 'reconcile') { await observe(job, true); return publicJob(job); }
    if (!['start', 'retry', 'restore'].includes(action)) throw new UpdateError('invalid', '无效的操作。');
    await waitReady();
    if (isReadOnly()) throw new UpdateError('migration-required', '状态目录迁移尚未完成或需要人工核对，暂不能在线更新插件；请先处理迁移提示并重启 DSH。');
    shared.submitting = true;
    try {
      if (action === 'start') {
        checkConfirmation(job, request.confirmToken);
        const current = await rowNow();
        if (!current?.installed || current.version !== job.previous.version || current.source !== job.previous.originalSource || current.enabled !== job.previous.enabled) {
          throw new UpdateError('installation-changed', '当前安装已变化，请重新检查更新。');
        }
        consumeConfirmation(job, request.confirmToken);
        await save();
      } else {
        await observe(job, true);
        const view = publicJob(job, true);
        if (!(action === 'retry' ? view.canRetry : view.canRestore)) throw new UpdateError('state', '当前状态不允许这个恢复操作，请先核对安装。');
      }
      shared.running = Promise.resolve().then(() => runJob(job, action)).finally(() => { shared.running = null; });
      return publicJob(job);
    } finally {
      shared.submitting = false;
      releaseIfIdle();
    }
  }
  function send(response, code, body) {
    response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    response.end(JSON.stringify(body));
  }
  function survivorAllowed(request) {
    try {
      const address = request.socket?.remoteAddress;
      if (!isLoopbackAddress(address)) return false;
      if (!origin || !matchesOriginHost(origin, request.headers.host)) return false;
      if (!allowedOriginHeader(origin, request.headers.host, request.headers.origin)) return false;
      if (request.headers['sec-fetch-site'] === 'cross-site') return false;
      return true;
    } catch { return false; }
  }
  async function readJsonBody(request) {
    const chunks = [];
    let length = 0;
    for await (const chunk of request) {
      length += chunk.length;
      if (length > MAX_BODY) throw new UpdateError('invalid', '请求过大。');
      chunks.push(chunk);
    }
    let payload;
    try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new UpdateError('invalid', '请求格式无效。'); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new UpdateError('invalid', '请求格式无效。');
    return payload;
  }
  function survivorHandler(routePath) {
    return async (request, response) => {
      if (!survivorAllowed(request)) return send(response, 403, { ok: false, error: '只允许从当前本机页面访问。' });
      try {
        // An open page polling the route keeps it alive; disposal only happens
        // after a full TTL without requests.
        scheduleRetention();
        await load();
        if (routePath === 'status') {
          if (request.method !== 'GET') return send(response, 405, { ok: false, error: 'method not allowed' });
          const view = await status();
          return send(response, 200, { ok: true, ...view });
        }
        if (request.method !== 'POST') return send(response, 405, { ok: false, error: 'method not allowed' });
        if (request.headers['x-archived-manager'] !== '1') return send(response, 403, { ok: false, error: '操作校验失败。' });
        const payload = await readJsonBody(request);
        if (routePath === 'start') {
          const startFields = new Set(['jobId', 'confirmToken']);
          if (Object.keys(payload).some((field) => !startFields.has(field))) throw new UpdateError('invalid', '请求包含不支持的内容。');
          const job = await startAction({ jobId: payload.jobId, action: 'start', confirmToken: payload.confirmToken });
          return send(response, 202, { ok: true, job });
        }
        const fields = new Set(['jobId', 'action']);
        if (Object.keys(payload).some((field) => !fields.has(field))) throw new UpdateError('invalid', '请求包含不支持的内容。');
        const job = await startAction({ jobId: payload.jobId, action: payload.action });
        return send(response, 202, { ok: true, job });
      } catch (error) {
        return send(response, error?.code === 'expired' ? 410 : error?.code === 'invalid' ? 400 : 409, { ok: false, code: safeCode(error?.code), error: message(error) });
      }
    };
  }
  function ensureSurvivors() {
    if (shared.survivors || !register || !origin) return;
    const dispose = [];
    try {
      for (const name of ['status', 'start', 'action']) {
        dispose.push(register({
          kind: 'exact',
          path: `/archived-manager/update/${name}`,
          auth: 'required',
          handler: survivorHandler(name),
        }));
      }
    } catch (error) {
      for (const teardown of dispose.reverse()) { try { teardown(); } catch { /* ignore */ } }
      throw error;
    }
    shared.survivors = { dispose, timer: null };
    scheduleRetention();
  }
  function scheduleRetention() {
    const survivors = shared.survivors;
    if (!survivors) return;
    clearTimeout(survivors.timer);
    survivors.timer = setTimeout(() => {
      if (shared.running || shared.submitting || shared.preparing) { scheduleRetention(); return; }
      if (ACTIVE.has(shared.state.job?.phase)) { scheduleRetention(); return; }
      for (const teardown of survivors.dispose.reverse()) { try { teardown(); } catch { /* ignore */ } }
      shared.survivors = null;
      releaseIfIdle();
    }, ttl);
    survivors.timer.unref?.();
  }
  function releaseIfIdle() {
    if (detached && globals().get(key) === shared && shared.attachment === attachment && !shared.state.job && !shared.survivors
      && !shared.running && !shared.preparing && !shared.submitting) {
      globals().delete(key);
    }
  }
  return {
    status,
    check,
    prepare,
    startAction,
    isUpdating: () => !!shared.running,
    /** Register the survivor routes eagerly when the host exposes the seam. */
    ensureRoutes: () => { ensureSurvivors(); },
    /** Update surface remains reachable after this fiber unloads. */
    detach: () => {
      if (shared.attachment !== attachment) return;
      detached = true;
      attachment.runtimeVersion = null;
      attachment.readRuntimeVersion = undefined;
      attachment.readDisplayInventory = undefined;
      attachment.displayRow = null;
      if (shared.loading && !shared.loaded) shared.loading.then(releaseIfIdle, releaseIfIdle);
      else releaseIfIdle();
    },
    /** Host-shutdown/test cleanup only. Never call this for archive plugin unload. */
    closeSurvivors: () => {
      const survivors = shared.survivors;
      if (!survivors) return;
      clearTimeout(survivors.timer);
      for (const teardown of survivors.dispose.reverse()) { try { teardown(); } catch { /* ignore */ } }
      shared.survivors = null;
    },
    /** Test/shutdown visibility into the shared runtime. */
    inspect: () => ({ job: publicJob(), running: !!shared.running, survivors: !!shared.survivors }),
  };
}

/** Classify the installed row's source for status copy. */
function sourceKind(row, state, cacheRoot) {
  if (!row?.installed) return 'missing';
  if (typeof row.source !== 'string') return 'unknown';
  if (row.source.startsWith('link:') && isAbsolute(row.source.slice(5))) return 'link';
  if (row.update === 'registry') return 'registry';
  if (!isVersion(row.version)) return 'unknown';
  if ([stableAssetUrl(row.version), `github:${REPOSITORY}#v${row.version}`, `git+https://github.com/${REPOSITORY}.git#v${row.version}`, `https://github.com/${REPOSITORY}.git#v${row.version}`].includes(row.source)) return 'release';
  const candidates = [state.receipt, state.job?.target, state.job?.previous?.release].filter(Boolean);
  if (candidates.some((release) => release.version === row.version && [packageCachePath(cacheRoot, release), `file:${packageCachePath(cacheRoot, release)}`].includes(row.source))) return 'release';
  // Check the release URL before the broad github/git pattern: a Release asset
  // URL also starts with https://github.com and must not be reported as a git
  // install.
  if (row.update === 'git' || /^(github|git\+https|https:\/\/github\.com)/.test(row.source)) return 'git';
  return 'unknown';
}
