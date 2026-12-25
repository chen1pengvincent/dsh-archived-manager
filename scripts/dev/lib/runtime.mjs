/**
 * Shared runtime facts for the local dev scripts: the Desktop app's bundled
 * Node/pnpm, the plugin work tree root, and a small spawn helper.
 *
 * Every script here is zero-dependency and runs on the bundled Node. Nothing
 * ever installs into a profile: `pack.mjs` only writes a tarball, and
 * `verify.mjs` only reads it (or probes the live host read-only).
 */
import { accessSync, constants, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Repository root (…/dsh-archived-manager). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
/** Persistent local artifact directory (gitignored). */
export const LOCAL_BUILDS = join(REPO_ROOT, '.local-builds');

/** The Desktop app bundle path (override with `--app` or `DSH_APP_PATH`). */
export function appPath(override) {
  const candidate = override || process.env.DSH_APP_PATH || '/Applications/DeepSeek Harness.app';
  try { accessSync(candidate, constants.R_OK); return candidate; }
  catch { return undefined; }
}

/** Bundled Node binary; falls back to the current process. */
export function bundledNode(app) {
  if (app) {
    const candidate = join(app, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node');
    try { accessSync(candidate, constants.X_OK); return candidate; }
    catch { /* fall through */ }
  }
  return process.execPath;
}

/** Bundled pnpm entry (a .mjs run by the bundled Node). */
export function bundledPnpm(app) {
  if (!app) return undefined;
  const candidate = join(app, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs');
  try { accessSync(candidate, constants.R_OK); return candidate; }
  catch { return undefined; }
}

/** Read the package manifest of this repository. */
export function packageManifest() {
  return JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
}

/** Version of the DSH Desktop runtime described by the app's primary-runtime manifest. */
export function installedDshVersion(app = appPath()) {
  if (!app) return undefined;
  try {
    const info = JSON.parse(readFileSync(join(app, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'runtime.json'), 'utf8'));
    return typeof info.desktopVersion === 'string' && info.desktopVersion.trim() !== '' ? info.desktopVersion.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Run one child process to completion.
 * @param command - executable.
 * @param args - argument list.
 * @param options - `cwd`, `env`, `stdio`.
 * @returns `{ code, signal, stdout, stderr }`.
 */
export function run(command, args, { cwd = REPO_ROOT, env = process.env, stdio = 'pipe' } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(command, args, { cwd, env, stdio });
    let stdout = '', stderr = '';
    if (child.stdout) child.stdout.on('data', (chunk) => { stdout += chunk; });
    if (child.stderr) child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => done({ code, signal, stdout, stderr }));
  });
}

/** Parse a small `--flag value` argument list. */
export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (!value.startsWith('--')) continue;
    const name = value.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { options[name] = next; i += 1; }
    else options[name] = true;
  }
  return options;
}

/** Parse a semver string into comparable parts (missing parts are 0). */
export function parseSemver(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(value ?? '').trim());
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ?? null };
}

function comparePrerelease(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const left = a.split('.'), right = b.split('.');
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    if (left[i] === undefined) return -1;
    if (right[i] === undefined) return 1;
    const leftNumber = /^\d+$/.test(left[i]) ? Number(left[i]) : undefined;
    const rightNumber = /^\d+$/.test(right[i]) ? Number(right[i]) : undefined;
    if (leftNumber !== undefined && rightNumber !== undefined) {
      if (leftNumber !== rightNumber) return leftNumber > rightNumber ? 1 : -1;
      continue;
    }
    if (leftNumber !== undefined) return -1;
    if (rightNumber !== undefined) return 1;
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

/** Compare two semver strings; undefined when either is invalid. */
export function compareSemver(a, b) {
  const left = parseSemver(a), right = parseSemver(b);
  if (!left || !right) return undefined;
  for (const field of ['major', 'minor', 'patch']) {
    if (left[field] !== right[field]) return left[field] > right[field] ? 1 : -1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

/**
 * Whether a version satisfies an `||`-separated list of caret ranges, such as
 * this plugin's `^0.3.0-rc.1 || ^0.4.0-alpha.1`. Only caret alternatives are
 * used by this repository; any other form is reported as unsupported so
 * `pack.mjs` fails closed.
 */
export function satisfiesDshRange(range, version) {
  const parsed = parseSemver(version);
  if (!parsed) return { ok: false, reason: `invalid DSH version: ${version}` };
  const alternatives = String(range ?? '').trim().split('||').map((value) => value.trim()).filter(Boolean);
  if (alternatives.length === 0) return { ok: false, reason: `unsupported engines.dsh range: ${range}` };
  for (const alternative of alternatives) {
    const match = /^\^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(alternative);
    if (!match) return { ok: false, reason: `unsupported engines.dsh range: ${range}` };
    const base = `${match[1]}.${match[2]}.${match[3]}${match[4] ? `-${match[4]}` : ''}`;
    if (Number(match[1]) === 0) {
      // Caret below 1.0 pins the minor series and accepts prereleases/patches at
      // or above the lower bound inside that series.
      if (parsed.major !== 0 || parsed.minor !== Number(match[2])) continue;
      if (compareSemver(version, base) < 0) continue;
      return { ok: true };
    }
    if (parsed.major !== Number(match[1])) continue;
    if (compareSemver(version, base) < 0) continue;
    return { ok: true };
  }
  return { ok: false, reason: `${version} is outside ${range}` };
}
