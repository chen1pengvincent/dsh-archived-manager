#!/usr/bin/env node
/**
 * Read-only verification of a local packaged artifact and (optionally) the
 * running host's route presence.
 *
 *   node scripts/dev/verify.mjs [--tarball <abs.tgz>] [--live] [--base <url>] [--json]
 *
 * Checks: artifact exists, its sha256 matches the recorded record (when known),
 * the tar layout uses the npm `package/` prefix with the expected entry files
 * and no tests, and package.json carries version/engines. `--live` additionally
 * probes the unauthenticated routes that prove the plugin is mounted (401) vs
 * absent (404) and the remote-access guard. Exit: 0 ok, 1 mismatch.
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { LOCAL_BUILDS, REPO_ROOT, parseArgs } from './lib/runtime.mjs';

const options = parseArgs(process.argv.slice(2));
const failures = [];
const rows = [];
const record = (name, ok, detail) => { rows.push({ name, ok, detail }); if (!ok) failures.push(name); };

function latestArtifact() {
  const path = join(LOCAL_BUILDS, 'artifacts.jsonl');
  if (!existsSync(path)) return undefined;
  const records = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return records.at(-1);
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
  let entries = [];
  try {
    const tar = gunzipSync(bytes);
    for (let at = 0; at + 512 <= tar.length;) {
      const header = tar.subarray(at, at + 512);
      if (header.every((byte) => byte === 0)) break;
      const name = header.subarray(0, 100).toString('utf8').split('\0')[0];
      const sizeText = header.subarray(124, 136).toString('utf8').trim();
      const size = parseInt(sizeText || '0', 8);
      entries.push(name);
      at += 512 + Math.ceil(size / 512) * 512;
    }
  } catch (error) {
    record('tarball is gzip+tar', false, error.message);
  }
  if (entries.length) {
    const packagePrefix = entries.every((name) => name === 'package' || name.startsWith('package/'));
    record('npm package/ prefix', packagePrefix, `${entries.length} entries`);
    record('manifest present', entries.includes('package/package.json'));
    record('has no tests', !entries.some((name) => name.includes('/test/') || name.endsWith('.test.mjs')));
    record('has no node_modules', !entries.some((name) => name.includes('node_modules/')));
    if (entries.includes('package/package.json')) {
      try {
        // Re-read the packed manifest from the tar payload.
        const tar = gunzipSync(bytes);
        let offset = 0, manifest;
        for (let at = 0; at + 512 <= tar.length;) {
          const header = tar.subarray(at, at + 512);
          if (header.every((byte) => byte === 0)) break;
          const name = header.subarray(0, 100).toString('utf8').split('\0')[0];
          const size = parseInt(header.subarray(124, 136).toString('utf8').trim() || '0', 8);
          if (name === 'package/package.json') { manifest = JSON.parse(tar.subarray(at + 512, at + 512 + size).toString('utf8')); break; }
          at += 512 + Math.ceil(size / 512) * 512; offset = at;
        }
        record('packed version is local', /^0\.5\.0-local\.|^0\.5\.0$/.test(manifest?.version ?? ''), manifest?.version);
        record('engines.dsh declared', typeof manifest?.engines?.dsh === 'string', manifest?.engines?.dsh);
        record('dsh bundle patch declared', typeof manifest?.dsh?.bundle?.patch === 'string');
        record('client platform declared', manifest?.dsh?.client?.platform === 'web');
      } catch (error) {
        record('packed manifest readable', false, error.message);
      }
    }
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
