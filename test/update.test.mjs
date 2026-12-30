import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createUpdater } from '../lib/updater/job.js';
import { PACKAGE_NAME, REPOSITORY, UPDATE_DSH_RANGE, compareVersions, validateRelease, verifyPackage } from '../lib/updater/releases.js';
import { UpdateError, describeError } from '../lib/contracts/errors.js';
import { httpStatus } from '../lib/contracts/codes.js';

const REGISTRY = Symbol.for('dsh-archived-manager.update-jobs.v1');
const registry = () => globalThis[REGISTRY];

function tar(files, types = {}) {
  const chunks = [];
  for (const [name, content] of Object.entries(files)) {
    const bytes = Buffer.from(typeof content === 'string' ? content : JSON.stringify(content));
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write('0000644\0', 100, 8);
    header.write('0000000\0', 108, 8); header.write('0000000\0', 116, 8);
    header.write(bytes.length.toString(8).padStart(11, '0') + '\0', 124, 12);
    header.fill(32, 148, 156); header[156] = (types[name] ?? '0').charCodeAt(0);
    header.write('ustar\0', 257, 6);
    const sum = header.reduce((a, b) => a + b, 0);
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    chunks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}
function release(version, id, overrides = {}) {
  const origin = 'https://github.com/chen1pengvincent/dsh-archived-manager-dsh03';
  const bytes = tar({
    'package/package.json': { name: PACKAGE_NAME, version, main: 'lib/index.js', engines: { dsh: UPDATE_DSH_RANGE }, dsh: { bundle: { patch: './cordis.patch.yml' } }, ...overrides },
    'package/lib/index.js': 'export const fixture = true;',
    'package/cordis.patch.yml': '- insert: []',
  });
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  return {
    bytes,
    raw: {
      id, tag_name: `v${version}`, draft: false, prerelease: false, published_at: '2026-11-05T00:00:00Z',
      html_url: `${origin}/releases/tag/v${version}`,
      assets: [{ id: id + 1000, name: `${PACKAGE_NAME}-${version}.tgz`, browser_download_url: `${origin}/releases/download/v${version}/${PACKAGE_NAME}-${version}.tgz`, digest, size: bytes.length }],
    },
  };
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const until = async (read, predicate, timeout = 4000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await read(); if (predicate(value)) return value; await new Promise((done) => setTimeout(done, 10)); }
  throw new Error('fixture state did not settle');
};

async function fixture(t, config = {}) {
  const home = await fs.mkdtemp(join(tmpdir(), 'archive-update-'));
  const old = release('0.5.0', 26), target = config.target ?? release('0.5.1', 30);
  const routes = new Map();
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    const route = routes.get(path);
    if (!route) { response.writeHead(404); response.end(); return; }
    Promise.resolve(route.handler(request, response)).catch((error) => { response.writeHead(500); response.end(error.message); });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const webServer = {
    getOrigin: () => origin,
    register: (route) => {
      assert.equal(routes.has(route.path), false, 'duplicate survivor route');
      assert.equal(route.auth, 'required', 'survivor routes must require host authentication');
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };
  let row = { name: PACKAGE_NAME, version: '0.5.0', source: 'https://github.com/chen1pengvincent/dsh-archived-manager-dsh03/releases/download/v0.5.0/dsh-archived-manager-0.5.0.tgz', installed: true, enabled: true, removable: true };
  if (config.link) {
    const dir = join(home, 'my-source');
    await fs.mkdir(dir);
    await fs.writeFile(join(dir, 'package.json'), JSON.stringify({ name: PACKAGE_NAME, version: config.linkVersion ?? '0.5.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }));
    await fs.writeFile(join(dir, 'uncommitted.txt'), 'preserve me');
    row = { ...row, version: config.linkVersion ?? '0.5.0', source: `link:${dir}` };
  }
  const operations = [];
  let failInstall = false, removalResult = null, gateCount = 0, blockInstall = null, gateBusy = false, installCalls = 0;
  const pluginManager = {
    listBundles: async () => (row ? [{ ...row }] : []),
    removeBundle: async (name) => {
      assert.equal(name, PACKAGE_NAME); operations.push('remove');
      if (config.removeDisablesThenFails) { row.enabled = false; return { application: 'failed', error: { code: 'network' } }; }
      if (removalResult) return removalResult;
      row = null;
      return { application: 'applied', changed: true };
    },
    installBundle: async (spec, options) => {
      operations.push('install'); installCalls += 1;
      assert.equal(options.saveExact, true);
      if (blockInstall) await blockInstall;
      if (failInstall) return { application: 'failed', error: { code: 'network' } };
      let version;
      if (spec.startsWith('link:')) version = JSON.parse(await fs.readFile(join(spec.slice(5), 'package.json'), 'utf8')).version;
      else {
        const bytes = await fs.readFile(spec);
        const match = [old, target].find((entry) => entry.bytes.equals(bytes));
        assert.ok(match, 'only verified fixed release bytes reach installation');
        version = match.raw.tag_name.slice(1);
      }
      row = { name: PACKAGE_NAME, version, source: config.installedSourceOverride ?? spec, installed: true, enabled: options.enabled, removable: true };
      if (!config.restartRequired) restartRuntime(version);
      return { application: config.restartRequired ? 'restart-required' : 'applied', bundle: PACKAGE_NAME, version, changed: true };
    },
    setBundleEnabled: async (name, enabled) => {
      assert.equal(name, PACKAGE_NAME); operations.push(enabled ? 'enable' : 'disable');
      row.enabled = enabled;
      restartRuntime(enabled ? row.version : null);
      return { application: 'applied', changed: true };
    },
  };
  if (config.updateBundle) {
    pluginManager.updateBundle = async (name, version) => {
      operations.push('update-bundle');
      await new Promise((done) => setTimeout(done, 5));
      row = { ...row, version, source: 'registry:' + PACKAGE_NAME, update: 'registry' };
      return config.updateBundleFail ? { application: 'failed', error: { code: 'network' } } : { application: 'restart-required' };
    };
  }
  const fetchImpl = async (url) => {
    const value = String(url);
    const entries = [old, target];
    const found = value.endsWith('/latest') ? target : entries.find((entry) => value.endsWith(`/releases/${entry.raw.id}`) || value.endsWith(`/releases/tags/${entry.raw.tag_name}`) || value === entry.raw.assets[0].browser_download_url);
    if (!found) return json({}, 404);
    if (value === found.raw.assets[0].browser_download_url) return new Response(config.corrupt && found === target ? Buffer.from('bad') : found.bytes);
    return json(found.raw);
  };
  const enterUpdate = async (fn) => {
    if (gateBusy) throw new Error('data operation busy');
    gateBusy = true; gateCount += 1;
    try { return await fn(); } finally { gateBusy = false; }
  };
  let runtimeVersion = row.version;
  let updater;
  let options;
  let dynamicLayout;
  options = {
    home, pluginManager, webServer, runtimeVersion, enterUpdate, fetchImpl,
    getLayout: () => dynamicLayout,
    ...(config.controlTtlMs ? { controlTtlMs: config.controlTtlMs } : {}),
  };
  function restartRuntime(version) {
    updater = createUpdater({ ...options, runtimeVersion: version });
    updater.ensureRoutes();
    return updater;
  }
  const spawn = (overrides = {}) => {
    const created = createUpdater({ ...options, ...overrides });
    created.ensureRoutes();
    return created;
  };
  updater = spawn();
  const key = `${home}\0${origin}`;
  t.after(async () => {
    updater.closeSurvivors();
    registry().get(key)?.survivors?.dispose?.forEach?.((dispose) => { try { dispose(); } catch { /* ignore */ } });
    registry().delete(key);
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await fs.rm(home, { recursive: true, force: true });
  });
  const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: { origin, ...(body === undefined ? {} : { 'content-type': 'application/json', 'x-archived-manager': '1' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let payload;
    try { payload = await response.json(); } catch { payload = undefined; }
    return { status: response.status, body: payload };
  };
  const prepare = async () => {
    const checked = await updater.check();
    return updater.prepare({ releaseId: checked.release.id, version: checked.release.version, switchFromLink: config.link === true });
  };
  const start = async (prepared, headers = {}) => call('/archived-manager/update/start', {
    method: 'POST',
    body: { jobId: prepared.job.id, confirmToken: prepared.confirmToken },
    headers,
  });
  const action = async (prepared, name, headers = {}) => call('/archived-manager/update/action', {
    method: 'POST',
    body: { jobId: prepared.job.id, action: name },
    headers,
  });
  const rawStatus = async () => call('/archived-manager/update/status');
  const status = async () => { const result = await rawStatus(); return result.body ?? { __status: result.status, job: null }; };
  const restart = async (version) => {
    updater.closeSurvivors();
    registry().delete(key);
    updater = spawn({ runtimeVersion: version });
    await updater.status();
    return updater;
  };
  return {
    home, origin, old, target, options, operations, prepare, start, action, status, rawStatus,
    get updater() { return updater; }, get row() { return row; }, get gateCount() { return gateCount; },
    get installCalls() { return installCalls; },
    set failInstall(value) { failInstall = value; },
    set removalResult(value) { removalResult = value; },
    set blockInstall(value) { blockInstall = value; },
    set gateBusy(value) { gateBusy = value; },
    set row(value) { row = value; },
    setLayout(layout) { dynamicLayout = layout; },
    restart,
  };
}

test('stable release contract and semantic comparison reject prerelease/foreign assets', () => {
  assert.equal(REPOSITORY, 'chen1pengvincent/dsh-archived-manager-dsh03');
  const item = release('0.5.1', 30);
  assert.equal(validateRelease(item.raw).version, '0.5.1');
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1);
  assert.throws(() => validateRelease({ ...item.raw, prerelease: true }), /正式稳定版本/);
  assert.throws(() => validateRelease({ ...item.raw, html_url: 'https://github.com/other/repo/releases/tag/v0.5.1' }), /其他仓库/);
  assert.throws(() => compareVersions('0.5.1-rc.1', '0.5.1'));
});

test('package identity and traversal are rejected before installation', () => {
  const item = release('0.5.1', 30, { name: 'unrelated-package' });
  assert.throws(() => verifyPackage(item.bytes, validateRelease(item.raw)), /不匹配/);
  const bytes = tar({ 'package/../escape': 'x' });
  const metadata = { ...validateRelease(release('0.5.1', 30).raw), size: bytes.length, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` };
  assert.throws(() => verifyPackage(bytes, metadata), /不安全/);
  const wrongEngine = release('0.5.1', 30, { engines: { dsh: '^0.2.0' } });
  assert.throws(() => verifyPackage(wrongEngine.bytes, validateRelease(wrongEngine.raw)), /内核兼容声明不匹配/);
});

test('tar path aliases and PAX size override cannot make unpacking differ from preflight', () => {
  const manifest = { name: PACKAGE_NAME, version: '0.5.1', main: 'lib/index.js', engines: { dsh: UPDATE_DSH_RANGE }, dsh: { bundle: { patch: './cordis.patch.yml' } } };
  const files = { 'package/package.json': manifest, 'package/lib/index.js': 'export {};', 'package/cordis.patch.yml': '- insert: []' };
  const checked = (bytes) => ({ ...validateRelease(release('0.5.1', 30).raw), size: bytes.length, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` });
  for (const alias of ['package//package.json', 'package/PACKAGE.JSON']) {
    const bytes = tar({ ...files, [alias]: { ...manifest, name: 'another-package' } });
    assert.throws(() => verifyPackage(bytes, checked(bytes)), /不安全|重复文件/);
  }
  const pax = tar({ 'package/PaxHeader': '13 size=1234\n', ...files }, { 'package/PaxHeader': 'x' });
  assert.throws(() => verifyPackage(pax, checked(pax)), /扩展目录/);
  const concatenated = gzipSync(Buffer.concat([gunzipSync(tar(files)), gunzipSync(tar({ 'package/package.json': { ...manifest, name: 'another-package' } }))]));
  assert.throws(() => verifyPackage(concatenated, checked(concatenated)), /结束标记/);
});

test('checking and preparing do not mutate the installation; start needs the one-time confirmation', async (t) => {
  const f = await fixture(t);
  const prepared = await f.prepare();
  assert.deepEqual(f.operations, []);
  assert.equal(typeof prepared.confirmToken, 'string');
  assert.equal(prepared.confirmToken.length, 48);
  assert.equal(prepared.job.phase, 'prepared');
  assert.deepEqual(Object.keys(prepared.confirmation).sort(), ['previousKind', 'previousVersion', 'recoveryUrl', 'strategy', 'targetUrl', 'targetVersion', 'warnings']);
  assert.equal(prepared.confirmation.targetVersion, '0.5.1');
  // No token, a wrong token and a wrong job id all fail without touching the installation.
  assert.equal((await f.start({ job: prepared.job })).status, 409);
  assert.equal((await f.start({ job: prepared.job, confirmToken: 'f'.repeat(48) })).status, 409);
  assert.equal((await f.start({ job: { id: 'x'.repeat(48) }, confirmToken: prepared.confirmToken })).status, 410);
  assert.deepEqual(f.operations, []);
  const started = await f.start(prepared);
  assert.equal(started.status, 202);
  await until(() => f.status(), (view) => view.job && view.job.phase === 'installed' && !view.job.busy);
  assert.deepEqual(f.operations, ['remove', 'install']);
  // The token is single-use: a second start on the settled job is refused.
  assert.equal((await f.start(prepared)).status, 409);
  assert.deepEqual(f.operations, ['remove', 'install']);
});

test('the survivor status route answers after the plugin fiber unloads and the job completes', async (t) => {
  const f = await fixture(t);
  let finish;
  f.blockInstall = new Promise((resolve) => { finish = resolve; });
  const prepared = await f.prepare();
  assert.equal((await f.start(prepared)).status, 202);
  await until(() => f.status(), (view) => view.job.phase === 'installing');
  // A fiber unload (detach) must not stop polling or the install.
  f.updater.detach();
  const during = await f.status();
  assert.equal(during.job.phase === 'installing' || during.job.phase === 'installed', true);
  assert.equal(during.runtimeVersion, null);
  finish();
  const settled = await until(() => f.status(), (view) => view.job.phase === 'installed' && !view.job.busy);
  assert.equal(settled.job.installedVersion, '0.5.1');
  assert.deepEqual(f.operations, ['remove', 'install']);
  assert.equal(f.gateCount, 1);
  // A reloaded fiber reattaches to the same settled job without duplicate routes.
  const reloaded = await f.restart('0.5.1');
  assert.equal((await reloaded.status()).job.phase, 'installed');
  await f.status();
});

test('a failed install offers retry/restore; retry does not repeat removal and restore reininstalls the previous bytes', async (t) => {
  const f = await fixture(t);
  f.failInstall = true;
  const prepared = await f.prepare();
  await f.start(prepared);
  const failed = await until(() => f.status(), (view) => view.job.phase === 'failed' && !view.job.busy);
  assert.equal(failed.job.installed, false);
  assert.equal(failed.job.canRetry, true);
  assert.equal(failed.job.canRestore, true);
  f.failInstall = false;
  assert.equal((await f.action(prepared, 'retry')).status, 202);
  await until(() => f.status(), (view) => view.job.phase === 'installed' && !view.job.busy);
  assert.deepEqual(f.operations, ['remove', 'install', 'install']);

  const g = await fixture(t);
  g.failInstall = true;
  const preparedG = await g.prepare();
  await g.start(preparedG);
  await until(() => g.status(), (view) => view.job.phase === 'failed' && !view.job.busy);
  g.failInstall = false;
  assert.equal((await g.action(preparedG, 'restore')).status, 202);
  const restored = await until(() => g.status(), (view) => view.job.phase === 'restored' && !view.job.busy);
  assert.equal(restored.job.installedVersion, '0.5.0');
  assert.deepEqual(g.operations, ['remove', 'install', 'install']);
});

test('same-version link switch is explicit and preserves the source directory', async (t) => {
  const f = await fixture(t, { link: true, linkVersion: '0.5.1' });
  const checked = await f.updater.check();
  await assert.rejects(f.updater.prepare({ releaseId: checked.release.id, version: checked.release.version }), /明确确认/);
  const originalDirectory = f.row.source.slice(5);
  const prepared = await f.prepare();
  await f.start(prepared);
  await until(() => f.status(), (view) => view.job.phase === 'installed' && !view.job.busy);
  assert.deepEqual(f.operations, ['remove', 'install']);
  assert.equal((await f.updater.status()).sourceKind, 'release');
  assert.equal(await fs.readFile(join(originalDirectory, 'uncommitted.txt'), 'utf8'), 'preserve me');
});

test('download corruption or wrong package identity leaves the original installed', async (t) => {
  for (const config of [{ corrupt: true }, { target: release('0.5.1', 30, { name: 'another-package' }) }]) {
    const f = await fixture(t, config);
    await assert.rejects(f.prepare(), /校验失败|不匹配/);
    assert.deepEqual(f.operations, []);
    assert.equal(f.row.version, '0.5.0');
  }
});

test('a removed or changed target is refused before removal', async (t) => {
  const f = await fixture(t);
  const checked = await f.updater.check();
  await assert.rejects(f.updater.prepare({ releaseId: 999, version: checked.release.version }), /先检查/);
  f.target.raw.assets[0].digest = `sha256:${'a'.repeat(64)}`;
  await assert.rejects(f.updater.prepare({ releaseId: checked.release.id, version: checked.release.version }), /已经变化/);
  assert.deepEqual(f.operations, []);
});

test('cross-origin, missing CSRF header and unsupported fields are refused', async (t) => {
  const f = await fixture(t);
  const prepared = await f.prepare();
  assert.equal((await f.start(prepared, { origin: 'https://evil.example' })).status, 403);
  const noHeader = await fetch(`${f.origin}/archived-manager/update/start`, {
    method: 'POST', headers: { origin: f.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ jobId: prepared.job.id, confirmToken: prepared.confirmToken }),
  });
  assert.equal(noHeader.status, 403);
  const extra = await fetch(`${f.origin}/archived-manager/update/action`, {
    method: 'POST', headers: { origin: f.origin, 'content-type': 'application/json', 'x-archived-manager': '1' },
    body: JSON.stringify({ jobId: prepared.job.id, action: 'reconcile', spec: 'other-package' }),
  });
  assert.equal(extra.status, 400);
  assert.deepEqual(f.operations, []);
});

test('cache tampering after preparation is caught before uninstall', async (t) => {
  const f = await fixture(t);
  const prepared = await f.prepare();
  const directory = join(f.home, 'archived-manager', 'update-cache');
  const target = (await fs.readdir(directory)).find((file) => file.startsWith('30-'));
  await fs.writeFile(join(directory, target), 'tampered');
  await f.start(prepared);
  const failed = await until(() => f.status(), (view) => view.job.phase === 'failed' && !view.job.busy);
  assert.match(failed.job.error, /更新记录无法核验|安装包校验失败|保存的更新记录无效/);
  assert.deepEqual(f.operations, []);
  assert.equal(f.row.version, '0.5.0');
});

test('the mutation gate refuses the update before removal and duplicate starts stay single', async (t) => {
  const f = await fixture(t);
  const prepared = await f.prepare();
  f.gateBusy = true;
  await f.start(prepared);
  await until(() => f.status(), (view) => view.job.phase === 'failed' && !view.job.busy);
  assert.deepEqual(f.operations, []);
  f.gateBusy = false;
  f.failInstall = true;
  await until(() => f.updater.inspect(), (view) => view.running === false);
  const starts = await Promise.all([f.action(prepared, 'retry'), f.action(prepared, 'retry')]);
  assert.deepEqual(starts.map((result) => result.status).sort(), [202, 409]);
  await until(() => f.status(), (view) => view.job.phase === 'failed' && !view.job.busy);
});

test('restart-required is preserved and a reload reconciles the interrupted result without reinstallation', async (t) => {
  const f = await fixture(t, { restartRequired: true });
  const prepared = await f.prepare();
  await f.start(prepared);
  await until(() => f.status(), (view) => view.job.phase === 'restart-required' && !view.job.busy);
  const saved = JSON.parse(await fs.readFile(join(f.home, 'archived-manager', 'update-state.json'), 'utf8'));
  saved.job.phase = 'installing';
  await fs.writeFile(join(f.home, 'archived-manager', 'update-state.json'), JSON.stringify(saved));
  const count = f.operations.length;
  const reloaded = await f.restart('0.5.1');
  const state = await reloaded.status();
  assert.equal(state.job.phase, 'installed');
  assert.equal(state.runtimeVersion, '0.5.1');
  assert.equal(f.operations.length, count);
});

test('an interrupted installation with no package stays failed and is never repeated automatically', async (t) => {
  const f = await fixture(t);
  const prepared = await f.prepare();
  const statePath = join(f.home, 'archived-manager', 'update-state.json');
  const saved = JSON.parse(await fs.readFile(statePath, 'utf8'));
  saved.job.phase = 'installing';
  await fs.writeFile(statePath, JSON.stringify(saved));
  f.row = null;
  const reloaded = await f.restart(null);
  const view = await reloaded.status();
  assert.equal(view.job.phase, 'failed');
  assert.equal(view.job.installed, false);
  assert.deepEqual(f.operations, []);
  assert.equal((await f.status()).job.phase, 'failed', 'the survivor status route still answers');
});

test('a registry install stays on npm and defers to the DSH plugin page instead of rewriting its source', async (t) => {
  const f = await fixture(t, { updateBundle: true });
  f.row = { ...f.row, source: `${PACKAGE_NAME}@0.5.0`, update: 'registry' };
  const status = await f.status();
  assert.equal(status.sourceKind, 'registry');
  assert.equal(status.canUpdate, false);
  assert.match(status.capabilityReason, /插件/);
  const checked = await f.updater.check();
  assert.equal(checked.release.version, '0.5.1');
  assert.equal(checked.canUpdate, false);
  await assert.rejects(f.prepare(), (error) => { assert.equal(error.code, 'registry-host'); assert.match(error.message, /npm|插件/); return true; });
  assert.deepEqual(f.operations, []);
  assert.equal(f.row.version, '0.5.0');
  assert.equal(f.row.source, `${PACKAGE_NAME}@0.5.0`);
});

test('the registry-host refusal keeps its actionable message and update status over the wire', () => {
  const error = new UpdateError('registry-host', '当前版本从 npm 安装。请在 DSH 插件页更新。');
  assert.deepEqual(describeError(error), { code: 'registry-host', message: error.message });
  assert.equal(httpStatus('registry-host'), 409);
  assert.notEqual(httpStatus('registry-host'), undefined);
});

test('git installs update through the verified release tarball, never updateBundle', async (t) => {
  const f = await fixture(t, { updateBundle: true });
  f.row = { ...f.row, source: `github:${REPOSITORY}#v0.5.0` };
  const prepared = await f.prepare();
  assert.equal(prepared.confirmation.strategy, 'tarball', 'strategy for git source');
  await f.start(prepared);
  const settled = await until(() => f.status(), (view) => view.job && view.job.phase === 'installed' && !view.job.busy);
  assert.equal(settled.job.installedVersion, '0.5.1');
  assert.equal(settled.job.application, 'applied');
  assert.deepEqual(f.operations, ['remove', 'install'], 'verified remove + install, no public updateBundle call');
  assert.equal(settled.job.error, null);
  // The installed release tarball remains a verified release source for a later update.
  assert.equal(settled.job.targetVersion, '0.5.1');
  assert.ok(!f.operations.includes('update-bundle'));
});

test('a release install can restore the previous verified release after a failed install', async (t) => {
  const f = await fixture(t, { updateBundle: true });
  const prepared = await f.prepare();
  f.failInstall = true;
  await f.start(prepared);
  const failed = await until(() => f.status(), (view) => view.job && view.job.phase === 'failed' && !view.job.busy);
  assert.equal(failed.job.canRestore, true);
  assert.deepEqual(f.operations, ['remove', 'install']);
  f.failInstall = false;
  assert.equal((await f.action(prepared, 'restore')).status, 202);
  const restored = await until(() => f.status(), (view) => view.job && view.job.phase === 'restored' && !view.job.busy);
  assert.equal(restored.job.installedVersion, '0.5.0');
  assert.equal(f.row.version, '0.5.0');
  assert.deepEqual(f.operations, ['remove', 'install', 'install'], 'restore reinstalls the previous release tarball');
  assert.ok(!f.operations.includes('update-bundle'));
});

test('survivor routes expire when idle but never in the middle of an installation', async (t) => {
  const f = await fixture(t, { controlTtlMs: 120 });
  let finish;
  f.blockInstall = new Promise((resolve) => { finish = resolve; });
  const prepared = await f.prepare();
  await f.start(prepared);
  await until(() => f.status(), (view) => view.job.phase === 'installing');
  await new Promise((done) => setTimeout(done, 180));
  assert.equal((await f.status()).ok, true, 'status route survives while the install runs');
  finish();
  await until(() => f.status(), (view) => view.job.phase === 'installed' && !view.job.busy);
  await new Promise((done) => setTimeout(done, 260));
  assert.equal((await f.rawStatus()).status, 404, 'settled survivor routes expire');
});

test('passive status shares the host inventory until it changes; explicit checks always read it', async (t) => {
  const f = await fixture(t);
  const listBundles = t.mock.fn(f.options.pluginManager.listBundles);
  let changed;
  const shared = createUpdater({ ...f.options, pluginManager: { ...f.options.pluginManager, listBundles }, onBundlesChanged: (listener) => { changed = listener; } });
  await Promise.all(Array.from({ length: 8 }, () => shared.status()));
  assert.equal(listBundles.mock.callCount(), 1);
  f.row = null;
  changed();
  assert.equal((await shared.status()).sourceKind, 'missing');
  assert.equal(listBundles.mock.callCount(), 2);
  await shared.check();
  assert.equal(listBundles.mock.callCount(), 3);
  shared.closeSurvivors();
});

test('unchanged completed jobs do not rewrite their state', async (t) => {
  const f = await fixture(t);
  const prepared = await f.prepare();
  await f.start(prepared);
  const settled = await until(() => f.status(), (view) => view.job.phase === 'installed' && !view.job.busy);
  const write = t.mock.method(fs, 'writeFile');
  for (let i = 0; i < 3; i += 1) assert.equal((await f.status()).job.updatedAt, settled.job.updatedAt);
  assert.equal(write.mock.callCount(), 0, 'settled status reads never commit state');
});

test('only the current idle attachment releases the process registry on unload', async (t) => {
  const f = await fixture(t);
  const key = f.home + '\0' + f.origin;
  const newer = createUpdater(f.options);
  f.updater.detach();
  assert.equal(registry().has(key), true, 'survivor routes keep the runtime alive across unload');
  f.updater.closeSurvivors();
  newer.detach();
  assert.equal(registry().has(key), false);
});

test('the updater follows the effective layout after a failed migration falls back to legacy', async (t) => {
  const f = await fixture(t);
  const categoryState = join(f.home, 'state', 'archived-manager', 'update-state.json');
  const categoryCache = join(f.home, 'cache', 'archived-manager', 'update-cache');
  f.setLayout({ updateStatePath: categoryState, updateCacheRoot: categoryCache });
  const prepared = await f.prepare();
  assert.equal(await fs.lstat(categoryState).then(() => true, () => false), true, 'the job uses the category state path');
  assert.ok((await fs.readdir(categoryCache)).length > 0, 'the verified tarball is cached in the category path');
  const legacyState = join(f.home, 'archived-manager', 'update-state.json');
  assert.equal(await fs.lstat(legacyState).then(() => true, () => false), false);
  assert.equal(typeof prepared.confirmToken, 'string');
  // A failed migration makes the manager's effective layout legacy; a reloaded
  // updater must read/write the same document the store uses.
  f.setLayout({ updateStatePath: legacyState, updateCacheRoot: join(f.home, 'archived-manager', 'update-cache') });
  const reloaded = await f.restart(f.row.version);
  const view = await reloaded.status();
  assert.equal(view.job, null, 'the legacy location has no job yet');
  await reloaded.check();
  const second = await reloaded.prepare({ releaseId: 30, version: '0.5.1', switchFromLink: false });
  assert.equal(await fs.lstat(legacyState).then(() => true, () => false), true);
  assert.equal(typeof second.confirmToken, 'string');
});

test('a refused start keeps the confirmation token usable after the installation returns to the confirmed state', async (t) => {
  const f = await fixture(t);
  const prepared = await f.prepare();
  const confirmed = { ...f.row };
  f.row = { ...confirmed, version: '0.0.0' };
  const refused = await f.start(prepared);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'installation-changed');
  assert.deepEqual(f.operations, [], 'nothing was removed');
  f.row = confirmed;
  const retried = await f.start(prepared);
  assert.equal(retried.status, 202, JSON.stringify(retried.body));
  await until(() => f.status(), (view) => view.job.phase === 'installed' && !view.job.busy);
  assert.deepEqual(f.operations, ['remove', 'install']);
});

test('the survivor start route rejects unknown body fields with 400', async (t) => {
  const f = await fixture(t);
  const prepared = await f.prepare();
  const response = await fetch(`${f.origin}/archived-manager/update/start`, {
    method: 'POST',
    headers: { origin: f.origin, 'content-type': 'application/json', 'x-archived-manager': '1' },
    body: JSON.stringify({ jobId: prepared.job.id, confirmToken: prepared.confirmToken, spec: 'other-package' }),
  });
  assert.equal(response.status, 400);
  assert.deepEqual(f.operations, []);
});

test('polling keeps the survivor status route alive past the idle TTL', async (t) => {
  const f = await fixture(t, { controlTtlMs: 140 });
  const prepared = await f.prepare();
  await f.start(prepared);
  await until(() => f.status(), (view) => view.job.phase === 'installed' && !view.job.busy);
  for (let index = 0; index < 5; index += 1) {
    await new Promise((done) => setTimeout(done, 60));
    assert.equal((await f.rawStatus()).status, 200, 'an actively polled page keeps the route alive');
  }
  await new Promise((done) => setTimeout(done, 320));
  assert.equal((await f.rawStatus()).status, 404, 'after the page stops polling the route expires');
});
