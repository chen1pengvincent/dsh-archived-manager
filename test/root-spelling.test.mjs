import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zstdCompressSync } from 'node:zlib';
import { createManager } from '../lib/manager.js';
import { assertDirectory } from '../lib/sessions/inspection.js';
import { resolveLayout } from '../lib/platform/paths.js';

const A = 'session-11111111-1111-4111-8111-111111111111';

async function tempDir(t, prefix) {
  const directory = await fs.realpath(await fs.mkdtemp(join(tmpdir(), prefix)));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** A symlink spelling of `target` inside a temporary parent. */
async function symlinkSpelling(t, target, name = 'link') {
  const parent = await fs.mkdtemp(join(tmpdir(), 'am-spelling-'));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const link = join(parent, name);
  await fs.symlink(target, link);
  return link;
}

async function writeSession(realHome, id = A) {
  const directory = join(realHome, 'sessions', '--proj--', id);
  await fs.mkdir(directory, { recursive: true });
  const header = { type: 'session', version: 4, id, createdAt: 1700000000000, isSeeded: false, delegationDepth: 0, cwd: '/tmp/proj' };
  await fs.writeFile(join(directory, 'session.v4.jsonl.zstd'), zstdCompressSync(JSON.stringify(header) + '\n'));
  await fs.writeFile(join(directory, 'session.lock'), '');
  return { directory, header };
}

function registry(archived = [A]) {
  const state = { archived: [...archived] };
  const entity = {
    id: 'ws', path: '/tmp/proj', title: '工作', sessionIds: [],
    async attachSession(id) { entity.sessionIds = [id, ...entity.sessionIds.filter((value) => value !== id)]; },
    async detachSession(id) { entity.sessionIds = entity.sessionIds.filter((value) => value !== id); },
  };
  return {
    state,
    service: {
      get archivedSessionIds() { return state.archived; },
      list: () => [entity],
      async unarchiveSession(id) { state.archived = state.archived.filter((value) => value !== id); },
      async resolveByPath() { return entity; },
    },
  };
}

/** Host context whose public services spell roots through `homeSpelling`. */
function ctxFor(homeSpelling, sessionLocation, header, reg, dshPathFor) {
  return {
    get(name) {
      if (name === 'dshHomePath') return () => homeSpelling;
      if (name === 'dshPath' && dshPathFor) return dshPathFor;
      if (name === 'workspaceRegistry') return reg.service;
      if (name === 'sessionPersistence') {
        const snapshot = { header, location: { kind: 'jsonl', path: join(sessionLocation, 'session.v4.jsonl.zstd') } };
        const present = () => fs.lstat(snapshot.location.path).then(() => true, () => false);
        return {
          async stat(id) { return id === header.id && await present() ? snapshot : undefined; },
          async list() { return (await present()) ? [snapshot] : []; },
        };
      }
      if (name === 'agents' || name === 'sessions') return { get: () => undefined };
      return undefined;
    },
  };
}

test('a symlinked configured home does not break list/inspect/hide/restore/purge', async (t) => {
  const realHome = await tempDir(t, 'am-real-home-');
  const linkHome = await symlinkSpelling(t, realHome, 'home');
  const { header } = await writeSession(realHome);
  const reg = registry([A]);
  const ctx = ctxFor(linkHome, join(linkHome, 'sessions', '--proj--', A), header, reg);
  const manager = createManager(ctx, { lockFile: async () => {} });
  const report = await manager.list();
  assert.equal(report.items.length, 1);
  assert.equal(report.items[0].missing, false, 'the session resolves through the symlinked home');
  assert.equal(report.items[0].protected, undefined);
  assert.equal(report.items[0].capabilities.unarchive, true, 'unarchive is not falsely blocked');
  assert.equal(report.items[0].capabilities.purge, true, 'purge is not falsely blocked');
  // Registry-only unarchive still works, then restore the archive marker.
  assert.equal((await manager.unarchive([A]))[0].ok, true);
  reg.state.archived = [A];
  // Hide into the quarantine, resolve it from the legacy trash root, restore it.
  assert.equal((await manager.hide([A]))[0].ok, true);
  const removed = await manager.listRemoved();
  assert.equal(removed.length, 1);
  const restorePreview = await manager.preview({ action: 'restore', items: [{ id: A, batch: removed[0].batch }] });
  assert.equal(restorePreview.targets.length, 1, JSON.stringify(restorePreview.blocked));
  const restored = await manager.restore([{ id: A, batch: removed[0].batch }], restorePreview.previewToken);
  assert.equal(restored[0].ok, true, JSON.stringify(restored[0]));
  assert.equal(await fs.lstat(join(realHome, 'sessions', '--proj--', A, 'session.v4.jsonl.zstd')).then(() => true, () => false), true);
  reg.state.archived = [A];
  // Permanent purge through the same spelling.
  const purgePreview = await manager.preview({ action: 'purge', ids: [A] });
  assert.equal(purgePreview.targets.length, 1, JSON.stringify(purgePreview.blocked));
  const purged = await manager.purge([A], 'PURGE', purgePreview.previewToken);
  assert.equal(purged[0].ok, true, JSON.stringify(purged[0]));
  assert.equal(await fs.lstat(join(realHome, 'sessions', '--proj--', A)).then(() => true, () => false), false);
});

test('assertDirectory resolves a symlinked root but still rejects links inside the tree', async (t) => {
  const realRoot = await tempDir(t, 'am-real-root-');
  await fs.mkdir(join(realRoot, 'sub'));
  const linkRoot = await symlinkSpelling(t, realRoot, 'root');
  // Root spelled through a symlink and target through either spelling both work.
  assert.equal((await assertDirectory(linkRoot, join(linkRoot, 'sub'))).isDirectory(), true);
  assert.equal((await assertDirectory(realRoot, join(linkRoot, 'sub'))).isDirectory(), true);
  assert.equal((await assertDirectory(linkRoot, realRoot)).isDirectory(), true);
  // A symlink *inside* the trusted tree is still refused.
  const outside = await tempDir(t, 'am-outside-');
  await fs.symlink(outside, join(realRoot, 'linked'));
  await assert.rejects(() => assertDirectory(linkRoot, join(linkRoot, 'linked')), { code: 'protected-content' });
  await assert.rejects(() => assertDirectory(realRoot, join(realRoot, 'linked')), { code: 'protected-content' });
  // Genuine escapes are refused.
  await assert.rejects(() => assertDirectory(linkRoot, outside), { code: 'protected-content' });
  await assert.rejects(() => assertDirectory(realRoot, join(realRoot, '..', 'elsewhere')), { code: 'protected-content' });
});

test('a symlinked session root configured outside the home is accepted by list and purge', async (t) => {
  const home = await tempDir(t, 'am-home-');
  const realSessions = await tempDir(t, 'am-real-sessions-');
  const linkSessions = await symlinkSpelling(t, realSessions, 'sessions');
  // Materialize the session under the real root; the service spells it via the link.
  const directory = join(realSessions, '--proj--', A);
  await fs.mkdir(directory, { recursive: true });
  const header = { type: 'session', version: 4, id: A, createdAt: 1700000000000, isSeeded: false, delegationDepth: 0, cwd: '/tmp/proj' };
  await fs.writeFile(join(directory, 'session.v4.jsonl.zstd'), zstdCompressSync(JSON.stringify(header) + '\n'));
  await fs.writeFile(join(directory, 'session.lock'), '');
  const reg = registry([A]);
  const ctx = ctxFor(home, join(linkSessions, '--proj--', A), header, reg);
  const manager = createManager(ctx, { lockFile: async () => {}, sessionsRoot: linkSessions });
  const report = await manager.list();
  assert.equal(report.items[0].missing, false);
  assert.equal(report.items[0].capabilities.purge, true);
  const preview = await manager.preview({ action: 'purge', ids: [A] });
  assert.equal(preview.targets.length, 1, JSON.stringify(preview.blocked));
  assert.equal((await manager.purge([A], 'PURGE', preview.previewToken))[0].ok, true);
  assert.equal(await fs.lstat(directory).then(() => true, () => false), false);
});

test('a symlinked trash root configured outside the home supports hide/restore/discard', async (t) => {
  const home = await tempDir(t, 'am-home-');
  const realTrash = await tempDir(t, 'am-real-trash-');
  const linkTrash = await symlinkSpelling(t, realTrash, 'trash');
  const { header, directory } = await writeSession(home);
  const reg = registry([A]);
  const ctx = ctxFor(home, directory, header, reg);
  const manager = createManager(ctx, { lockFile: async () => {}, trashRoot: linkTrash });
  assert.equal((await manager.hide([A]))[0].ok, true);
  const removed = await manager.listRemoved();
  assert.equal(removed.length, 1);
  assert.equal(await fs.lstat(join(realTrash, removed[0].batch, 'manifest.json')).then(() => true, () => false), true);
  const preview = await manager.preview({ action: 'restore', items: [{ id: A, batch: removed[0].batch }] });
  assert.equal(preview.targets.length, 1, JSON.stringify(preview.blocked));
  assert.equal((await manager.restore([{ id: A, batch: removed[0].batch }], preview.previewToken))[0].ok, true);
  reg.state.archived = [A];
  await manager.hide([A]);
  const entry = (await manager.listRemoved())[0];
  const discard = await manager.preview({ action: 'discard', items: [{ id: entry.id, batch: entry.batch }] });
  assert.equal(discard.targets.length, 1, JSON.stringify(discard.blocked));
  assert.equal((await manager.discard([{ id: entry.id, batch: entry.batch }], 'DISCARD', discard.previewToken))[0].ok, true);
  assert.equal(await fs.lstat(join(realTrash, entry.batch)).then(() => true, () => false), false);
});

test('migration resolves a symlinked configured home and dshPath spelling', async (t) => {
  const realHome = await tempDir(t, 'am-real-home-');
  const linkHome = await symlinkSpelling(t, realHome, 'home');
  const legacy = join(realHome, 'archived-manager');
  const batch = '20261201-0000-a';
  await fs.mkdir(join(legacy, 'trash', batch, A), { recursive: true });
  await fs.writeFile(join(legacy, 'trash', batch, 'manifest.json'), JSON.stringify({
    version: 1, batch, createdAt: 1,
    entries: [{ id: A, original: join(realHome, 'sessions', '--proj--', A), dir: A, bytes: 10, movedAt: 1, title: 't' }],
  }));
  await fs.writeFile(join(legacy, 'trash', batch, A, 'session.v4.jsonl'), '{}\n');
  const reg = registry([A]);
  const ctx = {
    get(name) {
      if (name === 'dshHomePath') return () => linkHome;
      if (name === 'dshPath') return (category, ...segments) => join(linkHome, category, ...segments);
      if (name === 'workspaceRegistry') return reg.service;
      return undefined;
    },
  };
  const manager = createManager(ctx, { lockFile: async () => {} });
  await manager.ready;
  assert.equal(manager.migration.status, 'complete', JSON.stringify(manager.migration));
  assert.equal(await fs.lstat(join(realHome, 'data', 'archived-manager', 'trash', batch, 'manifest.json')).then(() => true, () => false), true);
  const removed = await manager.listRemoved();
  assert.equal(removed.length, 1);
  assert.equal(removed[0].id, A);
});

test('a symlink inside a session directory still blocks destructive actions under a symlinked home', async (t) => {
  const realHome = await tempDir(t, 'am-real-home-');
  const linkHome = await symlinkSpelling(t, realHome, 'home');
  const { header, directory } = await writeSession(realHome);
  const outside = await tempDir(t, 'am-outside-');
  await fs.symlink(outside, join(directory, 'linked'));
  const reg = registry([A]);
  const ctx = ctxFor(linkHome, join(linkHome, 'sessions', '--proj--', A), header, reg);
  const manager = createManager(ctx, { lockFile: async () => {} });
  const report = await manager.list();
  assert.equal(report.items[0].capabilities.purge.code, 'protected-content');
  const preview = await manager.preview({ action: 'purge', ids: [A] });
  assert.equal(preview.blocked[0].code, 'protected-content');
  const hidden = await manager.hide([A]);
  assert.equal(hidden[0].ok, false);
  assert.equal(await fs.lstat(join(directory, 'linked')).then(() => true, () => false), true);
});

test('a nested symlink chain (symlinked home + symlinked sessions root) supports list/hide/restore', async (t) => {
  const realHome = await tempDir(t, 'am-real-home-');
  const linkHome = await symlinkSpelling(t, realHome, 'home');
  // The sessions root itself is a symlink below the symlinked home:
  //   linkHome/sessions -> realHome/real-sessions
  const realSessions = join(realHome, 'real-sessions');
  await fs.mkdir(join(realSessions, '--proj--', A), { recursive: true });
  await fs.symlink(realSessions, join(realHome, 'sessions'));
  const header = { type: 'session', version: 4, id: A, createdAt: 1700000000000, isSeeded: false, delegationDepth: 0, cwd: '/tmp/proj' };
  const file = join(realSessions, '--proj--', A, 'session.v4.jsonl.zstd');
  await fs.writeFile(file, zstdCompressSync(JSON.stringify(header) + '\n'));
  await fs.writeFile(join(realSessions, '--proj--', A, 'session.lock'), '');
  // Public services report the configured chain spelling.
  const reg = registry([A]);
  const ctx = ctxFor(linkHome, join(linkHome, 'sessions', '--proj--', A), header, reg);
  const layout = resolveLayout(ctx, {});
  assert.equal(layout.sessionsRoot, realSessions, 'layout roots are fully canonicalized');
  const manager = createManager(ctx, { lockFile: async () => {} });
  const report = await manager.list();
  assert.equal(report.items[0].missing, false, 'the chained location resolves');
  assert.equal(report.items[0].capabilities.unarchive, true);
  assert.equal((await manager.hide([A]))[0].ok, true, 'hide through the nested chain works');
  const removed = await manager.listRemoved();
  assert.equal(removed.length, 1);
  const preview = await manager.preview({ action: 'restore', items: [{ id: A, batch: removed[0].batch }] });
  assert.equal(preview.targets.length, 1, JSON.stringify(preview.blocked));
  const restored = await manager.restore([{ id: A, batch: removed[0].batch }], preview.previewToken);
  assert.equal(restored[0].ok, true, JSON.stringify(restored[0]));
  assert.equal(await fs.lstat(file).then(() => true, () => false), true);
  // A symlink inside the trusted (real) session tree is still refused.
  reg.state.archived = [A];
  const outside = await tempDir(t, 'am-outside-');
  await fs.symlink(outside, join(realSessions, '--proj--', A, 'linked'));
  const blocked = await manager.list();
  assert.equal(blocked.items[0].capabilities.purge.code, 'protected-content');
});
