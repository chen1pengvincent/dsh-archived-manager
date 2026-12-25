#!/usr/bin/env node
/**
 * Unit-test runner for this work tree: runs the whole Node test suite on the
 * Desktop app's bundled Node and reports the aggregate counts.
 *
 *   node scripts/dev/test-matrix.mjs [--json] [--app <path>]
 *
 * Exit codes: 0 pass, 1 failed, 2 environment/precondition problem.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, appPath, bundledNode, installedDshVersion, packageManifest, parseArgs, run, satisfiesDshRange } from './lib/runtime.mjs';

const options = parseArgs(process.argv.slice(2));
const app = appPath(options.app);
const manifest = packageManifest();
const range = manifest.engines?.dsh;
if (!range) {
  console.error('FAIL precondition: package.json has no engines.dsh');
  process.exit(2);
}
const dshVersion = options.dsh ?? installedDshVersion(app) ?? '0.4.0-alpha.1';
const engineCheck = satisfiesDshRange(range, dshVersion);
if (!engineCheck.ok) {
  console.error(`FAIL precondition: engines.dsh=${range} excludes ${dshVersion} (${engineCheck.reason})`);
  process.exit(2);
}
const testFiles = readdirSync(join(REPO_ROOT, 'test')).filter((name) => name.endsWith('.test.mjs')).sort().map((name) => join('test', name));
const node = bundledNode(app);
const result = await run(node, ['--test', ...testFiles], { cwd: REPO_ROOT, stdio: 'inherit' });
const summary = { files: testFiles.length, exitCode: result.code, node, app: app ?? null, dshVersion };
if (options.json) console.log(JSON.stringify({ ...summary, ok: result.code === 0 }, null, 2));
else console.log(`test-matrix: ${testFiles.length} files, exit ${result.code}`);
process.exit(result.code === 0 ? 0 : 1);
