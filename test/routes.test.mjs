import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { zstdCompressSync } from 'node:zlib';

import { createRoutes as createHostRoutes } from '../lib/routes.js';

const createRoutes = (ctx, options) => createHostRoutes(ctx, { lockFile: async () => {}, ...options });

const PACKAGE_VERSION = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')).version;

const A = 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

async function makeHome() {
  const home = await fs.mkdtemp(join(tmpdir(), 'am-routes-'));
  const dir = join(home, 'sessions', '--proj--', A);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(JSON.stringify({ type: 'session', version: 4, id: A, createdAt: 1, isSeeded: false, delegationDepth: 0, cwd: '/tmp/proj' }) + '\n'));
  return home;
}

function fakeCtx(home, options = {}) {
  const state = { archived: [A] };
  const entity = { id: 'ws', path: '/tmp/proj', title: '工作', sessionIds: [A], async detachSession(id) { entity.sessionIds = entity.sessionIds.filter((value) => value !== id); } };
  const registry = {
    get archivedSessionIds() { return state.archived; },
    list: () => [entity],
    async unarchiveSession(id) { state.archived = state.archived.filter((value) => value !== id); },
  };
  return {
    get(name) {
      if (name === 'dshHomePath') return () => home;
      if (name === 'workspaceRegistry') return registry;
      if (name === 'sessionPersistence') return { list: async () => [{ header: { id: A, cwd: '/tmp/proj', createdAt: 1 }, sizeBytes: 7 }] };
      if (name === 'sessions') return { get: () => undefined };
      if (name === 'agents') return { get: () => (options.loaded ? { status: 'idle' } : undefined) };
      return undefined;
    },
  };
}

function makeReq({ method = 'GET', headers = {}, body, remote = '127.0.0.1' } = {}) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  stream.method = method;
  stream.headers = headers;
  stream.socket = { remoteAddress: remote };
  return stream;
}

function makeRes() {
  const res = { status: 0, headers: {}, body: '' };
  res.writeHead = (status, headers) => { res.status = status; Object.assign(res.headers, headers || {}); };
  res.end = (body) => { res.body = body || ''; };
  return res;
}

async function call(route, options) {
  const req = makeReq(options);
  const res = makeRes();
  await route.handler(req, res);
  let json;
  try { json = JSON.parse(res.body); } catch { json = undefined; }
  return { status: res.status, json };
}

function route(routes, path) {
  return routes.find((entry) => entry.path === path);
}

test('GET list returns archived items for a loopback same-origin caller', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home));
  const result = await call(route(routes, '/archived-manager/list'), { method: 'GET', headers: {} });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.items.length, 1);
  assert.equal(result.json.items[0].id, A);
  assert.equal(result.json.version, PACKAGE_VERSION);
});

test('POST without the custom header is refused', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home));
  const result = await call(route(routes, '/archived-manager/hide'), { method: 'POST', body: { ids: [A] } });
  assert.equal(result.status, 403);
});

test('POST hide with header and loopback moves the session', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home));
  const result = await call(route(routes, '/archived-manager/hide'), {
    method: 'POST',
    headers: { 'x-archived-manager': '1' },
    body: { ids: [A] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.results[0].ok, true);
  assert.equal(await fs.stat(join(home, 'sessions', '--proj--', A)).catch(() => undefined), undefined);
});

test('a cross-origin POST is refused', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home));
  const result = await call(route(routes, '/archived-manager/hide'), {
    method: 'POST',
    headers: { 'x-archived-manager': '1', origin: 'http://evil.example', host: '127.0.0.1:43120' },
    body: { ids: [A] },
  });
  assert.equal(result.status, 403);
});

test('a non-loopback caller is refused', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home));
  const result = await call(route(routes, '/archived-manager/list'), { method: 'GET', remote: '10.0.0.9' });
  assert.equal(result.status, 403);
});

test('a wrong method is refused with 405', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home));
  const result = await call(route(routes, '/archived-manager/hide'), { method: 'GET', headers: {} });
  assert.equal(result.status, 405);
});

test('purge without the confirmation body is refused', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home));
  const result = await call(route(routes, '/archived-manager/purge'), {
    method: 'POST',
    headers: { 'x-archived-manager': '1' },
    body: { ids: [A] },
  });
  assert.equal(result.status, 409);
});

test('purge with confirmation but no preview token is refused', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home));
  const result = await call(route(routes, '/archived-manager/purge'), {
    method: 'POST',
    headers: { 'x-archived-manager': '1' },
    body: { ids: [A], confirm: 'PURGE' },
  });
  assert.equal(result.status, 409);
  assert.equal(result.json.code, 'confirm');
});

test('the pending route returns an empty queue', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home));
  const result = await call(route(routes, '/archived-manager/pending'), { method: 'GET', headers: {} });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.deepEqual(result.json.items, []);
});

test('diagnose reports a loaded idle session as restart-required', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home, { loaded: true }));
  const result = await call(route(routes, '/archived-manager/diagnose'), {
    method: 'POST',
    headers: { 'x-archived-manager': '1' },
    body: { ids: [A] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.items[0].id, A);
  assert.equal(result.json.items[0].state, 'loaded');
  assert.equal(result.json.items[0].loaded, true);
  assert.equal(result.json.items[0].running, false);
});

test('health reports the home directory and package version', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home));
  const result = await call(route(routes, '/archived-manager/health'), { method: 'GET', headers: {} });
  assert.equal(result.status, 200);
  assert.equal(result.json.home, await fs.realpath(home));
  assert.equal(result.json.version, PACKAGE_VERSION);
});

test('the settings routes read and save the quarantine retention window', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home));
  const read = await call(route(routes, '/archived-manager/settings'), { method: 'GET', headers: {} });
  assert.equal(read.status, 200);
  assert.equal(read.json.settings.trashRetentionDays, 0);
  const headers = { 'x-archived-manager': '1' };
  const unconfirmed = await call(route(routes, '/archived-manager/settings/save'), { method: 'POST', headers, body: { trashRetentionDays: 30 } });
  assert.equal(unconfirmed.json.code, 'confirm');
  const preview = await call(route(routes, '/archived-manager/preview'), {
    method: 'POST', headers, body: { action: 'retention', trashRetentionDays: 30 },
  });
  const saved = await call(route(routes, '/archived-manager/settings/save'), {
    method: 'POST', headers, body: { trashRetentionDays: 30, items: preview.json.targets, previewToken: preview.json.previewToken },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.settings.trashRetentionDays, 30);
});

test('the unarchive route uses the native registry action', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home));
  const result = await call(route(routes, '/archived-manager/unarchive'), {
    method: 'POST', headers: { 'x-archived-manager': '1' }, body: { ids: [A] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.results[0].action, 'unarchive');
});

test('known host origin rejects matching attacker Host/Origin and serves update status locally', async () => {
  const home = await makeHome();
  const routes = createRoutes(fakeCtx(home), { webServer: { getOrigin: () => 'http://127.0.0.1:43120', register: () => () => {} } });
  const health = route(routes, '/archived-manager/health');
  const denied = await call(health, { headers: { host: 'attacker.example:43120', origin: 'http://attacker.example:43120' } });
  assert.equal(denied.status, 403);
  const local = await call(health, { headers: { host: '127.0.0.1:43120', origin: 'http://127.0.0.1:43120' } });
  assert.equal(local.status, 200);
  // The update status route is survivor-owned (registered directly on the web
  // server so it outlives this fiber); the fiber route table only carries the
  // check/prepare calls.
  assert.equal(route(routes, '/archived-manager/update/status'), undefined);
  assert.ok(route(routes, '/archived-manager/update/check'), 'fiber still exposes the explicit check call');
  assert.ok(route(routes, '/archived-manager/update/prepare'), 'fiber still exposes the explicit prepare call');
});

test('list reports protected unreadable quarantine content without calling it empty', async () => {
  const home = await makeHome();
  const batch = join(home, 'archived-manager', 'trash', 'broken-batch');
  await fs.mkdir(batch, { recursive: true });
  await fs.writeFile(join(batch, 'manifest.json'), '{broken');
  await fs.writeFile(join(batch, 'independent.txt'), 'retain');
  const result = await call(route(createRoutes(fakeCtx(home)), '/archived-manager/list'), { headers: {} });
  assert.equal(result.status, 200);
  assert.equal(result.json.items.length, 1);
  assert.equal(result.json.removed.length, 0);
  assert.equal(result.json.removedWarnings.length, 1);
  assert.equal(result.json.removedWarnings[0].batch, 'broken-batch');
  assert.equal(await fs.readFile(join(batch, 'independent.txt'), 'utf8'), 'retain');
});
