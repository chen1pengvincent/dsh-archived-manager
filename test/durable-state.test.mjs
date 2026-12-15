import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as durable from '../lib/platform/durable-write.js';
import { createStateStore } from '../lib/state/store.js';
import { resolveLayout } from '../lib/platform/paths.js';

async function dir(t) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'am-durable-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('durable writes create private parents, replace atomically and leave no temp files', async (t) => {
  const root = await dir(t);
  const file = join(root, 'nested', 'state.json');
  await durable.writeJsonDurable(file, { version: 1, value: 'first' });
  await durable.writeJsonDurable(file, { version: 1, value: 'second' });
  assert.deepEqual(await durable.readJsonDocument(file), { version: 1, value: 'second' });
  assert.deepEqual(await fs.readdir(join(root, 'nested')), ['state.json']);
  const mode = (await fs.lstat(file)).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('the cross-process writer lock serializes read-modify-write cycles and releases on failure', async (t) => {
  const root = await dir(t);
  const file = join(root, 'counter.json');
  await durable.writeJsonDurable(file, { count: 0 });
  let active = 0, maximum = 0;
  await Promise.all(Array.from({ length: 8 }, () => durable.withFileLock(file, async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    const current = await durable.readJsonDocument(file);
    await new Promise((done) => setTimeout(done, 5));
    await durable.writeJsonDurable(file, { count: current.count + 1 });
    active -= 1;
  })));
  assert.equal(maximum, 1, 'only one lock holder at a time');
  assert.equal((await durable.readJsonDocument(file)).count, 8);
  assert.equal(await fs.lstat(`${file}.lock`).then(() => true, () => false), false);
  await assert.rejects(durable.withFileLock(file, async () => { throw new Error('boom'); }));
  assert.equal(await fs.lstat(`${file}.lock`).then(() => true, () => false), false, 'lock released on failure');
});

test('a stale lock held by an exited process is taken over', async (t) => {
  const root = await dir(t);
  const file = join(root, 'document.json');
  await fs.mkdir(root, { recursive: true });
  await durable.writeFileDurable(file, '{}');
  await fs.writeFile(`${file}.lock`, '999999\n');
  const started = Date.now();
  await durable.withFileLock(file, async () => {});
  assert.ok(Date.now() - started < 3000);
  assert.equal(await fs.lstat(`${file}.lock`).then(() => true, () => false), false);
});

test('the state store quarantines corrupt documents and refuses writes in read-only migration mode', async (t) => {
  const root = await dir(t);
  const ctx = { get: (name) => (name === 'dshHomePath' ? () => root : name === 'dshPath' ? (category, ...segments) => join(root, category, ...segments) : undefined) };
  const layout = resolveLayout(ctx, {});
  const onNotice = [];
  const store = createStateStore({ layout, durable, onNotice: (message) => onNotice.push(message), mode: 'target' });
  await fs.mkdir(join(root, 'state', 'archived-manager'), { recursive: true });
  await fs.writeFile(layout.settingsPath, '{ broken');
  const reading = await store.read('settings', { validate: () => true });
  assert.equal(reading.value, undefined);
  const backups = await fs.readdir(join(root, 'backup', 'archived-manager'));
  assert.ok(backups.some((name) => name.startsWith('settings.corrupt-')));
  assert.equal(await fs.lstat(layout.settingsPath).then(() => true, () => false), false);
  assert.equal(onNotice.length, 1);
  // Unknown schema versions are quarantined, never silently rewritten.
  await fs.writeFile(layout.settingsPath, JSON.stringify({ version: 99, trashRetentionDays: 90 }));
  assert.equal((await store.read('settings', { validate: (value) => value.version === 1 })).value, undefined);
  const readonly = createStateStore({ layout, durable, mode: 'readonly' });
  await assert.rejects(() => readonly.update('settings', () => ({ version: 1, trashRetentionDays: 0 })), { code: 'migration-required' });
});
