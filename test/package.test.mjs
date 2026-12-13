import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const readJson = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));

test('package exposes localized plugin metadata and the DSH bundle contract', async () => {
  const pkg = await readJson('../package.json');
  const en = await readJson('../locale/en.json');
  const zh = await readJson('../locale/zh.json');
  assert.equal(pkg.version, '0.5.0');
  assert.deepEqual(pkg.dsh, {
    bundle: { patch: './cordis.patch.yml' },
    client: { platform: 'web' },
  });
  assert.ok(pkg.files.includes('locale/'));
  assert.ok(pkg.files.includes('docs/'), 'README-linked docs must ship in the package');
  assert.equal(pkg.exports['./locale/en.json'], './locale/en.json');
  assert.equal(pkg.exports['./locale/zh.json'], './locale/zh.json');
  assert.equal(en.meta.title, 'Session Manager');
  assert.equal(zh.meta.title, '会话管理');
  assert.deepEqual(pkg.engines, { node: '>=24', dsh: '^0.3.0-rc.1' });
  assert.ok(en.meta.description);
  assert.ok(zh.meta.description);
});
