import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRegistry, workspaceDirectories } from '../lib/workspace/registry.js';
import { createCatalog } from '../lib/sessions/catalog.js';
import { createManager } from '../lib/manager.js';

const MAIN = '/tmp/compat-main';
const EXTRA = '/tmp/compat-extra';
const OTHER_MAIN = '/tmp/compat-other';

function environments(records) {
  return {
    get(id) { return records[id]; },
    mainDirectory(id) { return records[id]?.resources?.[0]?.path; },
  };
}

function v3Registry() {
  const calls = { attach: [], detach: [] };
  const first = {
    id: 'ws-v3',
    title: '新版工作区',
    defaultEnvironmentId: 'env-v3',
    sessionIds: ['session-extra'],
    async attachSession(id) {
      calls.attach.push(id);
      first.sessionIds = [id, ...first.sessionIds.filter((value) => value !== id)];
    },
    async detachSession(id) {
      calls.detach.push(id);
      first.sessionIds = first.sessionIds.filter((value) => value !== id);
    },
  };
  const second = {
    id: 'ws-owner',
    title: '归属工作区',
    defaultEnvironmentId: 'env-owner',
    sessionIds: ['session-owner'],
    async attachSession(id) { second.sessionIds = [id, ...second.sessionIds.filter((value) => value !== id)]; },
  };
  const registry = {
    entities: [first, second],
    calls,
    list() { return [first, second]; },
    get(id) { return [first, second].find((entity) => entity.id === id); },
    environments: environments({
      'env-v3': { id: 'env-v3', resources: [{ kind: 'dir', path: MAIN }, { kind: 'dir', path: EXTRA }] },
      'env-owner': { id: 'env-owner', resources: [{ kind: 'dir', path: OTHER_MAIN }] },
    }),
    async resolveByPath(path) { return path === MAIN ? first : path === OTHER_MAIN ? second : undefined; },
    resolveBySession(id) { return id === 'session-owner' ? second : id === 'session-extra' ? first : undefined; },
    async unarchiveSession() {},
  };
  return registry;
}

function catalogFor(registry) {
  const ctx = { get(name) { return name === 'workspaceRegistry' ? registry : undefined; } };
  return createCatalog({
    ctx,
    layout: { home: '/tmp/compat-home', sessionsRoot: '/tmp/compat-home/sessions', projcacheRoot: '/tmp/compat-home/cache' },
    support: {},
  });
}

test('workspace directories come from DSH 0.4 environments and retain the DSH 0.3 path fallback', () => {
  const registry = v3Registry();
  assert.deepEqual(workspaceDirectories(registry, registry.entities[0]), [MAIN, EXTRA]);
  assert.deepEqual(workspaceDirectories({}, { id: 'legacy', path: '/tmp/legacy' }), ['/tmp/legacy']);
  // A version 3 entity has no `path`; mainDirectory still resolves when the
  // environments object exposes only that reader.
  assert.deepEqual(workspaceDirectories({ environments: { mainDirectory: () => MAIN } }, { defaultEnvironmentId: 'env-v3' }), [MAIN]);
});

test('DSH 0.4 membership comes from session accounting, never from a matching directory', () => {
  const registry = v3Registry();
  const workspaceOf = catalogFor(registry).createWorkspaceLookup();
  assert.deepEqual(workspaceOf(EXTRA, { sessionId: 'session-extra' }), { id: 'ws-v3', title: '新版工作区', path: MAIN },
    'a session working in a secondary folder names its owning workspace and opens its main directory');
  assert.deepEqual(workspaceOf('/tmp/shared-or-stale', { sessionId: 'session-owner' }), { id: 'ws-owner', title: '归属工作区', path: OTHER_MAIN });
  assert.deepEqual(workspaceOf(MAIN, { sessionId: 'session-ungrouped' }), { id: undefined, title: 'compat-main', path: MAIN },
    'an ungrouped session whose cwd lies in a workspace directory stays ungrouped');
  // A trash row written by an older plugin version has only a path; keep the
  // readable legacy fallback there without letting new DSH 0.4 rows use it.
  assert.deepEqual(workspaceOf(MAIN, { allowPathFallback: true }), { id: 'ws-v3', title: '新版工作区', path: MAIN });
  // A recorded workspace id survives the detach performed by a trash move.
  assert.deepEqual(workspaceOf('/tmp/anything', { workspaceId: 'ws-v3' }), { id: 'ws-v3', title: '新版工作区', path: MAIN });
  assert.deepEqual(workspaceOf('/tmp/anything', { workspaceId: 'ws-removed' }), { id: undefined, title: 'anything', path: '/tmp/anything' });
});

test('a DSH 0.3 registry without session accounting keeps its path-based workspace lookup', () => {
  const legacy = { list: () => [{ id: 'ws-old', title: '旧工作区', path: '/tmp/legacy' }] };
  const workspaceOf = catalogFor(legacy).createWorkspaceLookup();
  assert.deepEqual(workspaceOf('/tmp/legacy/'), { id: 'ws-old', title: '旧工作区', path: '/tmp/legacy' });
  assert.deepEqual(workspaceOf('/tmp/other'), { id: undefined, title: 'other', path: '/tmp/other' });
});

test('a DSH 0.4 session already accounted by a workspace needs no re-attachment', async () => {
  const registry = v3Registry();
  const { reattach } = createRegistry({ ctx: { get: (name) => name === 'workspaceRegistry' ? registry : undefined } });
  assert.deepEqual(await reattach('session-extra', EXTRA), { attached: true });
  assert.deepEqual(registry.calls.attach, [], 'an already-accounted session is not moved or duplicated');
});

test('the owner captured before a trash move is restored even when two workspaces share the directory', async () => {
  const calls = [];
  const make = (id, title) => ({
    id,
    title,
    defaultEnvironmentId: `env-${id}`,
    sessionIds: id === 'ws-second' ? ['session-x'] : [],
    async attachSession(session) { calls.push(['attach', id, session]); this.sessionIds = [session, ...this.sessionIds.filter((value) => value !== session)]; },
    async detachSession(session) { calls.push(['detach', id, session]); this.sessionIds = this.sessionIds.filter((value) => value !== session); },
  });
  const first = make('ws-first', '第一个工作区');
  const second = make('ws-second', '第二个工作区');
  const registry = {
    list: () => [first, second],
    get: (id) => [first, second].find((entity) => entity.id === id),
    resolveByPath: async () => first,
    resolveBySession: (id) => second.sessionIds.includes(id) ? second : first.sessionIds.includes(id) ? first : undefined,
    archivedSessionIds: ['session-x'],
    async unarchiveSession() { this.archivedSessionIds = []; },
  };
  const { ownerOf, clearRegistry, reattach } = createRegistry({ ctx: { get: (name) => name === 'workspaceRegistry' ? registry : undefined } });
  const owner = ownerOf('session-x');
  assert.equal(owner?.id, 'ws-second');
  await clearRegistry('session-x');
  assert.deepEqual(second.sessionIds, []);
  assert.deepEqual(await reattach('session-x', '/shared', owner.id), { attached: true });
  assert.deepEqual(second.sessionIds, ['session-x']);
  assert.deepEqual(first.sessionIds, [], 'the first workspace sharing the directory is never guessed');
  assert.deepEqual(calls.filter(([kind]) => kind === 'attach'), [['attach', 'ws-second', 'session-x']]);
});

test('a vanished recorded owner is reported ungrouped rather than guessed from a shared path', async () => {
  const first = { id: 'ws-first', title: '第一个工作区', path: '/shared', sessionIds: [], async attachSession(id) { first.sessionIds = [id]; } };
  const registry = {
    list: () => [first],
    get: () => undefined,
    resolveByPath: async () => first,
    resolveBySession: () => undefined,
  };
  const { reattach } = createRegistry({ ctx: { get: (name) => name === 'workspaceRegistry' ? registry : undefined } });
  const result = await reattach('session-x', '/shared', 'ws-removed');
  assert.equal(result.attached, false);
  assert.match(result.warning, /原工作区已不存在/);
  assert.deepEqual(first.sessionIds, []);
});

test('re-attachment finds a DSH 0.4 workspace through a secondary directory when resolveByPath names only the main one', async () => {
  const registry = v3Registry();
  delete registry.resolveBySession;
  const target = registry.entities[0];
  target.sessionIds = [];
  const { reattach } = createRegistry({ ctx: { get: (name) => name === 'workspaceRegistry' ? registry : undefined } });
  assert.deepEqual(await reattach('session-restored', EXTRA), { attached: true });
  assert.deepEqual(registry.calls.attach, ['session-restored']);
  assert.equal(target.sessionIds.includes('session-restored'), true);
});

test('a missing legacy directory does not stop the stored environment fallback', async () => {
  const registry = v3Registry();
  delete registry.resolveBySession;
  const target = registry.entities[0];
  target.sessionIds = [];
  registry.resolveByPath = async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }); };
  const { reattach } = createRegistry({ ctx: { get: (name) => name === 'workspaceRegistry' ? registry : undefined } });
  assert.deepEqual(await reattach('session-legacy-missing', EXTRA), { attached: true });
  assert.equal(target.sessionIds.includes('session-legacy-missing'), true);
});

test('a DSH 0.3 legacy workspace without environments keeps matching by its direct path', async () => {
  const entity = { id: 'ws-old', title: '旧工作区', path: '/tmp/legacy', sessionIds: [], async attachSession(id) { entity.sessionIds = [id]; } };
  const registry = { list: () => [entity] };
  const { reattach } = createRegistry({ ctx: { get: (name) => name === 'workspaceRegistry' ? registry : undefined } });
  assert.deepEqual(await reattach('session-legacy', '/tmp/legacy'), { attached: true });
  assert.deepEqual(entity.sessionIds, ['session-legacy']);
});

test('a ghost DSH 0.4 workspace account filtered from sessionIds is still detachable by its durable owner', async () => {
  const calls = [];
  const ghost = {
    id: 'ws-ghost',
    title: '幽灵工作区',
    sessionIds: [],
    async detachSession(id) { calls.push(id); this.ghostAccount = false; },
  };
  const registry = {
    list: () => [ghost],
    get: (id) => id === ghost.id ? ghost : undefined,
    resolveBySession: (id) => id === 'session-ghost' && ghost.ghostAccount !== false ? ghost : undefined,
    archivedSessionIds: [],
    async unarchiveSession() {},
  };
  ghost.ghostAccount = true;
  const { clearRegistry } = createRegistry({ ctx: { get: (name) => name === 'workspaceRegistry' ? registry : undefined } });
  await clearRegistry('session-ghost');
  assert.deepEqual(calls, ['session-ghost']);
});

test('capabilities re-probe services that finish activating after the manager was created', async (t) => {
  const home = await fs.mkdtemp(join(tmpdir(), 'am-capabilities-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const services = new Map();
  const ctx = { get: (name) => name === 'dshHomePath' ? () => home : services.get(name) };
  const manager = createManager(ctx, { lockFile: async () => {} });
  try {
    assert.equal(manager.capabilities.workspaceRegistry.available, false, 'not active yet when the plugin is applied');
    services.set('workspaceRegistry', { list: () => [], async unarchiveSession() {} });
    assert.equal(manager.capabilities.workspaceRegistry.available, true, 'becomes visible once DSH finishes opening the registry');
    assert.equal(manager.capabilities.workspaceRegistry.list, true);
    services.delete('workspaceRegistry');
    assert.equal(manager.capabilities.workspaceRegistry.available, false);
  } finally {
    await manager.ready.catch(() => {});
  }
});
