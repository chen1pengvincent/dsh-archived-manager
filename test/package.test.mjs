import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { REPOSITORY, UPDATE_DSH_RANGE } from '../lib/updater/releases.js';

const readJson = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));

test('package exposes localized plugin metadata and the DSH bundle contract', async () => {
  const pkg = await readJson('../package.json');
  const en = await readJson('../locale/en.json');
  const zh = await readJson('../locale/zh.json');
  assert.equal(pkg.version, '1.0.0');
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
  assert.deepEqual(pkg.engines, { node: '>=24', dsh: '^0.3.0-rc.1 || ^0.4.0-alpha.1' });
  assert.ok(en.meta.description);
  assert.ok(zh.meta.description);
});

test('release metadata pins the new and legacy kernel installation tracks', async () => {
  const pkg = await readJson('../package.json');
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const client = await readFile(new URL('../client/index.js', import.meta.url), 'utf8');
  assert.ok(client.includes(`var CLIENT_VERSION = "${pkg.version}";`));
  assert.ok(readme.includes(`releases/download/v${pkg.version}/dsh-archived-manager-${pkg.version}.tgz`));
  assert.ok(readme.includes('releases/download/v0.4.5/dsh-archived-manager-0.4.5.tgz'));
  assert.equal(REPOSITORY, 'chen1pengvincent/dsh-archived-manager-dsh03');
  assert.ok(readme.includes(`https://github.com/${REPOSITORY}/releases/download/v${pkg.version}/dsh-archived-manager-${pkg.version}.tgz`));
  assert.ok(!readme.includes('releases/download/v0.4.4/'));
  assert.ok(!readme.includes('releases/tag/v0.4.4'));
  assert.ok(readme.includes('独立 Release 仓库'));
  assert.ok(!readme.includes('releases/download/v0.5.0/'));
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.1 || ^0.4.0-alpha.1');
  assert.equal(pkg.engines.dsh, UPDATE_DSH_RANGE);
});
