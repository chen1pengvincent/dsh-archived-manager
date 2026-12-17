import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { service } from '../lib/platform/service.js';

const libRoot = fileURLToPath(new URL('../lib/', import.meta.url));

async function javascriptFiles(directory) {
  const files = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await javascriptFiles(path));
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(path);
  }
  return files;
}

const moduleName = (path) => relative(libRoot, path).split(sep).join('/');

/** Drop comments so examples in documentation are never read as imports. */
function code(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** Static imports/re-exports and literal dynamic imports. */
function specifiers(source) {
  const found = [];
  const text = code(source);
  for (const pattern of [
    /(?:^|[;\n])\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /(?:^|[;\n])\s*export\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const match of text.matchAll(pattern)) found.push(match[1]);
  }
  return found;
}

async function moduleGraph() {
  const files = await javascriptFiles(libRoot);
  const known = new Set(files);
  const graph = new Map();
  for (const path of files) {
    const name = moduleName(path);
    const edges = [];
    for (const specifier of specifiers(await fs.readFile(path, 'utf8'))) {
      if (!specifier.startsWith('.')) continue;
      const target = resolve(dirname(path), specifier);
      assert.equal(known.has(target), true, `${name} has an unresolved relative import: ${specifier}`);
      edges.push(moduleName(target));
    }
    graph.set(name, edges.sort());
  }
  return graph;
}

test('optional host service lookup returns the exact service value', () => {
  const adapter = { list() {} };
  assert.equal(service({ get: (name) => name === 'workspaceRegistry' ? adapter : undefined }, 'workspaceRegistry'), adapter);
});

test('optional host service lookup is fail-soft when the host throws', () => {
  assert.equal(service({ get() { throw new Error('inactive fiber'); } }, 'sessions'), undefined);
});

test('optional host service lookup is fail-soft without a get method', () => {
  assert.equal(service({}, 'sessions'), undefined);
  assert.equal(service(undefined, 'sessions'), undefined);
});

test('optional host service lookup has one production implementation', async () => {
  const definitions = [];
  for (const path of await javascriptFiles(libRoot)) {
    const source = code(await fs.readFile(path, 'utf8'));
    if (/\bfunction\s+service\s*\(/.test(source)
      || /(?:^|[;\n])\s*(?:export\s+)?(?:const|let|var)\s+service\s*=/.test(source)) definitions.push(moduleName(path));
  }
  assert.deepEqual(definitions, ['platform/service.js']);
});

test('production module imports stay resolved and acyclic', async () => {
  const graph = await moduleGraph();
  const visiting = new Set();
  const visited = new Set();
  const cycles = [];
  function visit(name, path) {
    if (visited.has(name)) return;
    if (visiting.has(name)) {
      cycles.push([...path.slice(path.indexOf(name)), name]);
      return;
    }
    visiting.add(name);
    for (const target of graph.get(name) ?? []) visit(target, [...path, target]);
    visiting.delete(name);
    visited.add(name);
  }
  for (const name of graph.keys()) visit(name, [name]);
  assert.deepEqual(cycles, []);
});
