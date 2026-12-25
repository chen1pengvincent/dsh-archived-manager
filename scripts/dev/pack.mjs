#!/usr/bin/env node
/**
 * Build one local install artifact without touching any profile.
 *
 *   node scripts/dev/pack.mjs [--version <semver>] [--out <dir>] [--app <path>] [--json]
 *
 * Steps: stage the files `package.json.files` selects into a temp directory,
 * set a unique local version, run the bundled `pnpm pack` with lifecycle
 * scripts disabled, assert the packed file list, preflight `engines.dsh`
 * against the installed DSH version (or --dsh), and record the artifact (sha256 + git state) in
 * `.local-builds/artifacts.jsonl`. Installation is intentionally out of scope.
 *
 * Exit codes: 0 ok, 1 verification failed, 2 precondition not met.
 */
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync, existsSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import {
  LOCAL_BUILDS, REPO_ROOT, appPath, bundledNode, bundledPnpm, installedDshVersion, packageManifest, parseArgs, run, satisfiesDshRange,
} from './lib/runtime.mjs';

const options = parseArgs(process.argv.slice(2));
const app = appPath(options.app);
const node = bundledNode(app);
const pnpm = bundledPnpm(app);
if (!pnpm) {
  console.error('FAIL precondition: bundled pnpm not found (use --app / path to DeepSeek Harness.app, or DSH_APP_PATH)');
  process.exit(2);
}
const manifest = packageManifest();
const range = manifest.engines?.dsh;
if (!range) {
  console.error('FAIL precondition: package.json has no engines.dsh');
  process.exit(2);
}
const dshVersion = options.dsh ?? installedDshVersion(app) ?? '0.4.0-alpha.1';
const engineCheck = satisfiesDshRange(range, dshVersion);
if (!engineCheck.ok) {
  console.error(`FAIL compatibility: engines.dsh=${range} excludes DSH ${dshVersion} (${engineCheck.reason})`);
  process.exit(2);
}
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const version = options.version ?? `${manifest.version.split('-')[0]}-local.${stamp}`;
const outDir = resolve(options.out ?? join(LOCAL_BUILDS, 'tgz'));
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const staging = mkdtempSync(join(tmpdir(), 'dsh-am-pack-'));
const stagingPackage = join(staging, 'package');
try {
  // Stage exactly the shipped paths (tests, docs sources and .git never enter).
  const include = [...new Set(['package.json', ...(manifest.files ?? []).map((entry) => entry.replace(/\/+$/, ''))])];
  for (const entry of include) {
    const source = join(REPO_ROOT, entry);
    if (!existsSync(source)) {
      console.error(`FAIL artifact: declared package path is missing: ${entry}`);
      process.exit(1);
    }
    cpSync(source, join(stagingPackage, entry), { recursive: true, dereference: true });
  }
  const stagedManifest = JSON.parse(readFileSync(join(stagingPackage, 'package.json'), 'utf8'));
  stagedManifest.version = version;
  writeFileSync(join(stagingPackage, 'package.json'), JSON.stringify(stagedManifest, null, 2) + '\n');
  const packed = await new Promise((done, reject) => {
    const child = spawn(node, ['--expose-internals', pnpm, 'pack', '--config.ignore-scripts=true', '--json', '--pack-destination', outDir], { cwd: stagingPackage });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? done(stdout) : reject(new Error(`pnpm pack failed (${code}): ${stderr || stdout}`))));
  });
  const text = packed.trim();
  const report = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  const tarball = resolve(outDir, report.filename);
  const bytes = readFileSync(tarball);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const files = (report.files ?? []).map((file) => file.path.replace(/^package\//, ''));
  const exported = Object.values(manifest.exports ?? {}).filter((entry) => typeof entry === 'string');
  const declaredFiles = include.filter((entry) => statSync(join(REPO_ROOT, entry)).isFile());
  const REQUIRED = [...new Set(['package.json', manifest.main, ...exported, ...declaredFiles]
    .filter((entry) => typeof entry === 'string')
    .map((entry) => entry.replace(/^\.\//, '')))];
  const missing = REQUIRED.filter((file) => !files.includes(file));
  const leaked = files.filter((file) => /^(test\/|node_modules\/|\.git\/|\.local-builds\/|docs\/.*\.(?:jpg|png)$)/.test(file) && !/^docs\//.test(file));
  if (missing.length) {
    console.error('FAIL artifact: missing packed entries ' + missing.join(', '));
    process.exit(1);
  }
  if (leaked.length) {
    console.error('FAIL artifact: unexpected packed entries ' + leaked.join(', '));
    process.exit(1);
  }
  const artifact = {
    name: report.name,
    version,
    tarball,
    sha256,
    size: bytes.length,
    packedAt: new Date().toISOString(),
    dshVersion,
    enginesDsh: range,
    sourceRepoCommit: (await run('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT })).stdout.trim(),
    dirty: null,
  };
  const status = await run('git', ['status', '--porcelain'], { cwd: REPO_ROOT });
  artifact.dirty = status.stdout.trim() !== '';
  mkdirSync(LOCAL_BUILDS, { recursive: true, mode: 0o700 });
  appendFileSync(join(LOCAL_BUILDS, 'artifacts.jsonl'), JSON.stringify(artifact) + '\n');
  const next = `plugin_manager action=install_bundle target=${tarball}`;
  const output = { artifact, version, compatible: engineCheck.ok, next };
  if (options.json) console.log(JSON.stringify(output, null, 2));
  else {
    console.log(`packed ${relative(REPO_ROOT, tarball) || tarball}`);
    console.log(`sha256 ${sha256} (${bytes.length} bytes)`);
    console.log(`compatible with DSH ${dshVersion} (engines.dsh ${range})`);
    console.log('next (run this only when you intend to install; scripts never install):');
    console.log('  ' + next);
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}
