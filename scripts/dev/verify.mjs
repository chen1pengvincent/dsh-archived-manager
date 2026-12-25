#!/usr/bin/env node
/** Read-only verification that a local tarball matches this exact source tree. */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { LOCAL_BUILDS, REPO_ROOT, packageManifest, parseArgs } from './lib/runtime.mjs';

const options = parseArgs(process.argv.slice(2));
const failures = [];
const rows = [];
const record = (name, ok, detail) => { rows.push({ name, ok, detail }); if (!ok) failures.push(name); };
const EXPECTED_REPOSITORY = 'chen1pengvincent/dsh-archived-manager-dsh03';
const EXPECTED_DSH = '^0.3.0-rc.1 || ^0.4.0-alpha.1';

function latestArtifact() {
  const path = join(LOCAL_BUILDS, 'artifacts.jsonl');
  if (!existsSync(path)) return undefined;
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).at(-1);
}
function sourceFiles(path) {
  const absolute = join(REPO_ROOT, path);
  if (statSync(absolute).isFile()) return [path];
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name);
    return entry.isDirectory() ? sourceFiles(child) : entry.isFile() ? [child] : [];
  });
}
function readTar(bytes) {
  const tar = gunzipSync(bytes);
  const files = new Map();
  const entries = [];
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').split('\0')[0];
    const size = parseInt(header.subarray(124, 136).toString('utf8').trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0 || at + 512 + size > tar.length) throw new Error('invalid tar entry size');
    const type = String.fromCharCode(header[156]);
    entries.push(name);
    if (type === '0' || type === '\0') files.set(name, tar.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return { entries, files };
}

const artifact = options.tarball ? { tarball: options.tarball } : latestArtifact();
if (!artifact) {
  console.error('FAIL precondition: no .local-builds artifact and no --tarball given');
  process.exit(2);
}
const tarball = artifact.tarball.startsWith('/') ? artifact.tarball : join(REPO_ROOT, artifact.tarball);
record('artifact exists', existsSync(tarball), tarball);
if (existsSync(tarball)) {
  const bytes = readFileSync(tarball);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (artifact.sha256) record('sha256 matches record', sha256 === artifact.sha256, sha256);
  try {
    const { entries, files } = readTar(bytes);
    record('npm package/ prefix', entries.every((name) => name === 'package' || name.startsWith('package/')), `${entries.length} entries`);
    record('has no tests', !entries.some((name) => name.includes('/test/') || name.endsWith('.test.mjs')));
    record('has no node_modules', !entries.some((name) => name.includes('node_modules/')));
    const sourceManifest = packageManifest();
    const declared = [...new Set(['package.json', ...(sourceManifest.files ?? []).map((entry) => entry.replace(/\/+$/, ''))])];
    const missingSource = declared.filter((entry) => !existsSync(join(REPO_ROOT, entry)));
    record('declared source paths exist', missingSource.length === 0, missingSource.join(', ') || 'all present');
    const expectedFiles = declared.filter((entry) => existsSync(join(REPO_ROOT, entry))).flatMap(sourceFiles);
    const missingPacked = expectedFiles.filter((entry) => !files.has(`package/${entry}`));
    record('all declared source files packed', missingPacked.length === 0, missingPacked.join(', ') || `${expectedFiles.length} files`);
    const stale = expectedFiles.filter((entry) => entry !== 'package.json' && files.has(`package/${entry}`) && !files.get(`package/${entry}`).equals(readFileSync(join(REPO_ROOT, entry))));
    record('packed bytes match current source', stale.length === 0, stale.join(', ') || 'all compared files identical');
    const manifest = JSON.parse(files.get('package/package.json')?.toString('utf8') ?? 'null');
    const version = manifest?.version;
    const versionOk = version === sourceManifest.version || version?.startsWith(`${sourceManifest.version}-local.`);
    record('packed version matches manifest or local build', versionOk, version);
    record('packed manifest matches current metadata', isDeepStrictEqual(manifest, { ...sourceManifest, version }), 'only local version may differ');
    record('exact engines.dsh', manifest?.engines?.dsh === EXPECTED_DSH, manifest?.engines?.dsh);
    record('dsh bundle patch declared', typeof manifest?.dsh?.bundle?.patch === 'string');
    record('client platform declared', manifest?.dsh?.client?.platform === 'web');
    const releases = files.get('package/lib/updater/releases.js')?.toString('utf8') ?? '';
    record('dedicated new-kernel repository', releases.includes(`export const REPOSITORY = '${EXPECTED_REPOSITORY}';`), EXPECTED_REPOSITORY);
    record('packed client version matches', files.get('package/client/index.js')?.toString('utf8').includes(`var CLIENT_VERSION = "${sourceManifest.version}";`) === true);
  } catch (error) {
    record('tarball and metadata readable', false, error.message);
  }
}
if (options.live) {
  const base = String(options.base ?? process.env.DSH_WEB_URL ?? 'http://127.0.0.1:50197').replace(/\/$/, '');
  const probe = async (path, expected) => {
    let status;
    try {
      const response = await fetch(base + path, { redirect: 'manual', signal: AbortSignal.timeout(4000) });
      status = response.status;
    } catch (error) {
      record(`live ${path}`, false, error.message);
      return;
    }
    record(`live ${path}`, status === expected, `HTTP ${status} (expected ${expected})`);
  };
  await probe('/', 401);
  await probe('/nonexistent-xyz', 404);
  await probe('/archived-manager/health', 401);
  await probe('/archived-manager/list', 401);
}
if (options.json) console.log(JSON.stringify({ ok: failures.length === 0, failures, rows }, null, 2));
else {
  for (const row of rows) console.log(`${row.ok ? 'ok  ' : 'FAIL'} ${row.name}${row.detail ? ' — ' + row.detail : ''}`);
  console.log(failures.length ? `verify: ${failures.length} failure(s)` : 'verify: all checks passed');
}
process.exit(failures.length === 0 ? 0 : 1);
