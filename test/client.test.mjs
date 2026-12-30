import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { CODES } from '../lib/contracts/codes.js';

function makeReact(values) {
  let index = 0, refIndex = 0, effectIndex = 0;
  const state = values.slice();
  if (state[1]) state[1] = state[1].map((item) => item.capabilities !== undefined ? item : {
    ...item, capabilities: item.missing ? { forget: true } : { unarchive: true, hide: true, purge: true },
  });
  if (state[2]) state[2] = state[2].map((item) => item.capabilities !== undefined ? item : {
    ...item, capabilities: { restore: true, discard: true },
  });
  const refs = [], effects = [];
  return {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: (initial) => {
      const slot = index++;
      if (slot >= state.length || state[slot] === undefined) state[slot] = initial;
      return [state[slot], (next) => {
        const current = state[slot] === undefined ? initial : state[slot];
        state[slot] = typeof next === 'function' ? next(current) : next;
      }];
    },
    useEffect: (fn, deps) => { effects[effectIndex++] = { fn, deps }; },
    useRef: (initial) => { const slot = refIndex++; return refs[slot] || (refs[slot] = { current: initial === undefined ? null : initial }); },
    reset() { index = 0; refIndex = 0; effectIndex = 0; },
    state, effects,
  };
}

async function loadClient(react, language = 'zh-CN', extras = {}) {
  const code = await readFile(new URL('../client/index.js', import.meta.url), 'utf8');
  let captured;
  const fakeRequire = (name) => {
    if (name === 'react') return react;
    throw new Error('unexpected require: ' + name);
  };
  const { window: extraWindow, document: extraDocument, navigator: _navigator, ...globals } = extras;
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { captured = entry.factory(fakeRequire); } }, ...extraWindow },
    document: {
      createElement: () => ({ setAttribute() {}, textContent: '' }),
      head: { appendChild() {} },
      ...extraDocument,
    },
    navigator: { language },
    Symbol, Object, Array, Date, JSON, Math, RegExp, String, Number, isFinite, Error, console, URL,
    fetch(url, options) {
      if (!url.endsWith('/preview')) throw new Error('unmocked request: ' + url);
      const body = JSON.parse(options.body);
      const items = body.ids ? react.state[1].filter((item) => body.ids.includes(item.id)) :
        body.items ? react.state[2].filter((item) => body.items.some((target) => target.id === item.id && target.batch === item.batch)) : react.state[2];
      const targets = items.map((item) => ({ id: item.id, batch: item.batch, title: item.title, bytes: item.bytes ?? item.sizeBytes }));
      return response({ targets, blocked: [], previewToken: 'preview-token' });
    },
    ...globals,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  react.document = sandbox.document;
  return captured;
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  return textOf(node.children);
}

function findAll(node, predicate, out) {
  const result = out || [];
  if (node === null || node === undefined || typeof node !== 'object') return result;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, result);
    return result;
  }
  if (predicate(node)) result.push(node);
  for (const child of node.children || []) findAll(child, predicate, result);
  return result;
}

function findByClass(node, className) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByClass(child, className);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const classes = node.props && typeof node.props.className === 'string' ? node.props.className.split(/\s+/) : [];
  if (classes.includes(className)) return node;
  for (const child of node.children || []) {
    const found = findByClass(child, className);
    if (found !== undefined) return found;
  }
  return undefined;
}

const ITEM = {
  id: 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  title: '测试会话',
  workspace: { title: '工作', path: '/tmp/proj' },
  lastUsedAt: 1700000000000,
  archivedAt: 1790000000000,
  sizeBytes: 123456,
  missing: false,
  running: false,
  resident: false,
};

const REMOVED = {
  batch: '20261026-1000',
  id: 'session-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  title: '隔离会话',
  workspace: '工作',
  movedAt: Date.now() - 3 * 86400000,
  bytes: 1024 * 1024,
};

function preview(kind, entries = [], extra = {}) {
  return {
    kind, targets: entries.map((item) => ({ ...item, bytes: item.bytes ?? item.sizeBytes })),
    blocked: [], checked: false, previewToken: 'preview-token', ...extra,
  };
}

function pageValues(overrides) {
  const base = [
    'archived', [], [], 'ready', null, [], null, false, null,
    [], '', 'all', 'lastUsed', '', 'movedAt', null,
    { trashRetentionDays: 0 }, { bytes: 0, files: 0 }, null,
    null, '', {}, null, '', 0, '', [],
    [], false, null,
  ];
  const values = base.map((value, index) => Object.prototype.hasOwnProperty.call(overrides, index) ? overrides[index] : value);
  for (const key of Object.keys(overrides)) {
    const index = Number(key);
    if (Number.isInteger(index) && index >= values.length) values[index] = overrides[key];
  }
  return values;
}

async function pageRenderer(values, extras = {}) {
  const react = makeReact(values);
  const client = await loadClient(react, extras.navigator || 'zh-CN', extras);
  let component;
  let activeLocale = extras.locale;
  const dictionaries = {};
  const locale = extras.locale === undefined ? undefined : {
    register(ns, dictionary) {
      dictionaries[ns] = dictionary;
      return () => {};
    },
    bind(ns) {
      return (key, vars) => {
        const dictionary = dictionaries[ns] && dictionaries[ns][activeLocale];
        let text = dictionary && dictionary[key];
        if (typeof text !== 'string') return key;
        if (vars) {
          for (const [name, value] of Object.entries(vars)) text = text.replaceAll('{' + name + '}', String(value));
        }
        return text;
      };
    },
  };
  const ctx = {
    inject(names, callback) {
      callback({
        slots: {
          inject(name, factory) { factory(); },
          register(spec, rendered) { component = rendered; return () => {}; },
        },
      });
    },
    ...(locale ? { locale, effect(factory) { return factory(); } } : {}),
    ...(extras.sessions ? { sessions: extras.sessions } : {}),
    ...(extras.get ? { get: extras.get } : {}),
  };
  client.apply(ctx);
  const render = () => {
    react.reset();
    return component();
  };
  render.state = react.state;
  render.effects = react.effects;
  render.document = react.document;
  render.setLocale = (localeId) => { activeLocale = localeId; };
  render.dictionaries = dictionaries;
  return render;
}

async function renderPage(values) {
  const render = await pageRenderer(values);
  return render();
}

function listRows(tree) {
  return findAll(tree, (node) => node.props && node.props.role === 'listitem');
}

function assertRowSelection(row, expected, message) {
  const classes = row.props.className.split(/\s+/);
  const checkbox = findAll(row, (node) => node.type === 'input' && node.props.type === 'checkbox')[0];
  assert.equal(classes.includes('selected'), expected, message + ': row highlight');
  assert.equal(checkbox.props.checked, expected, message + ': checkbox');
}

function assertToolbarNeutral(tree, message) {
  const toolbar = findByClass(tree, 'am-toolbar');
  assert.notEqual(toolbar, undefined, message + ': toolbar exists');
  assert.equal(toolbar.props.className, 'am-toolbar', message + ': toolbar never takes selection highlight');
}

test('client bundle exports a plugin and registers the settings section', async () => {
  const client = await loadClient(makeReact([]));
  assert.equal(client.name, 'archived-manager');
  assert.deepEqual([...client.inject], ['slots', 'locale']);
  assert.equal(typeof client.apply, 'function');
  const registered = [];
  const ctx = {
    inject(names, callback) {
      assert.deepEqual([...names], ['slots']);
      callback({
        slots: {
          inject(name, factory) { assert.equal(name, 'settings.section'); factory(); },
          register(spec, component) { registered.push({ spec, component }); return () => {}; },
        },
      });
    },
  };
  client.apply(ctx);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].spec.name, 'settings.section');
  assert.equal(registered[0].spec.id, 'archived-manager');
  assert.equal(registered[0].spec.order, 55);
  assert.equal(typeof registered[0].spec.label(), 'string');
  assert.equal(typeof registered[0].component, 'function');
  const tree = registered[0].component();
  assert.equal(tree.type, 'div');
  assert.equal(tree.props.className, 'am-page');
  assert.ok(tree.children.length >= 3);
});

test('the page follows the DSH locale service even when navigator is en-US', async () => {
  const client = await loadClient(makeReact(pageValues({ 1: [ITEM] })), 'en-US');
  const dictionaries = {};
  const locale = {
    register(ns, dictionary) {
      dictionaries[ns] = dictionary;
      return () => {};
    },
    bind(ns) {
      return (key, vars) => {
        const dictionary = dictionaries[ns] && dictionaries[ns].zh;
        let text = dictionary && dictionary[key];
        if (typeof text !== 'string') return key;
        if (vars) {
          for (const [name, value] of Object.entries(vars)) text = text.replaceAll('{' + name + '}', String(value));
        }
        return text;
      };
    },
  };
  let registered;
  const ctx = {
    locale,
    effect(factory) { return factory(); },
    inject(names, callback) {
      assert.deepEqual([...names], ['slots']);
      callback({
        slots: {
          inject(name, factory) { assert.equal(name, 'settings.section'); factory(); },
          register(spec, component) { registered = { spec, component }; return () => {}; },
        },
      });
    },
  };
  client.apply(ctx);
  assert.ok(dictionaries.archivedManager, 'dictionary registered');
  assert.deepEqual(
    Object.keys(dictionaries.archivedManager.zh).sort(),
    Object.keys(dictionaries.archivedManager.en).sort(),
  );
  assert.equal(registered.spec.locale, 'archivedManager');
  assert.equal(registered.spec.label(), '会话管理');
  const text = textOf(registered.component());
  assert.ok(text.includes('会话管理'), text);
  assert.ok(!text.includes('Session Manager'), text);
});

test('client survives a shell without a settings domain', async () => {
  const client = await loadClient(makeReact([]));
  const ctx = { inject(names, callback) { callback({ slots: undefined }); } };
  assert.doesNotThrow(() => client.apply(ctx));
});


test('the workbench keeps its controls and list area across tabs, empty, loading and stale states', async () => {
  const structuralSlots = ['am-viewbar', 'am-controls', 'am-summary', 'am-toolbar', 'am-list-area'];
  for (const tab of ['archived', 'removed']) {
    const querySlot = tab === 'archived' ? 10 : 13;
    for (const values of [
      { 3: 'ready' },
      { 1: [ITEM], 2: [REMOVED], [querySlot]: 'no-match' },
      { 3: 'loading' },
      { 3: 'stale', 1: [ITEM], 2: [REMOVED] },
    ]) {
      const tree = await renderPage(pageValues({ 0: tab, ...values }));
      const workbench = findByClass(tree, 'am-workbench');
      assert.deepEqual(workbench.children.map((node) => node.props.className), structuralSlots);
      assert.equal(findByClass(tree, 'am-stats-grid'), undefined);
      assert.ok(findByClass(workbench, 'am-refresh'));
      assert.ok(buttonNamed(workbench, '范围'));
      assert.ok(buttonNamed(workbench, '批量操作 ▾'));
    }
  }
  const empty = await renderPage(pageValues({}));
  assert.ok(textOf(findByClass(empty, 'am-list-area')).includes('暂无已归档会话'));
  assert.equal(checkboxOf(findByClass(empty, 'am-toolbar')).props.disabled, true);
  assert.equal(buttonNamed(findByClass(empty, 'am-toolbar'), '彻底删除').props.disabled, true);
});

test('loading and initial failure do not show fake zero-value scope data', async () => {
  for (const phase of ['loading', 'failed']) {
    const client = await loadClient(makeReact(['archived', [], [], phase, null, [], null, false, null]));
    let component;
    client.apply({
      inject(names, callback) {
        callback({
          slots: {
            inject(name, factory) { factory(); },
            register(spec, rendered) { component = rendered; return () => {}; },
          },
        });
      },
    });
    const tree = component();
    assert.equal(findByClass(tree, 'am-stats-grid'), undefined);
    assert.equal(findByClass(tree, 'am-scope'), undefined);
    const summary = findByClass(tree, 'am-summary');
    assert.ok(summary);
    assert.equal(textOf(summary).includes('0 B'), false);
    const viewbar = findByClass(tree, 'am-viewbar');
    assert.notEqual(viewbar, undefined);
    assert.notEqual(findByClass(viewbar, 'am-refresh'), undefined);
    if (phase === 'loading') assert.equal(findByClass(viewbar, 'am-refresh').props.disabled, true);
  }
});

test('the confirm flow renders as a modal with release summary', async () => {
  const values = ['archived', [ITEM], [], 'ready', null, [], preview('purge', [ITEM]), false, null];
  const client = await loadClient(makeReact(values));
  let component;
  const ctx = {
    inject(names, callback) {
      callback({
        slots: {
          inject(name, factory) { factory(); },
          register(spec, rendered) { component = rendered; return () => {}; },
        },
      });
    },
  };
  client.apply(ctx);
  const tree = component();
  const modal = findByClass(tree, 'am-modal-backdrop');
  assert.notEqual(modal, undefined);
  const text = textOf(modal);
  assert.ok(text.includes('彻底删除 1 个会话'), text);
  assert.ok(text.includes('预计释放 121 KB'), text);
  assert.equal(findAll(tree, (node) => node.props.role === 'dialog').length, 1);
  assert.ok(findByClass(modal, 'am-modal').props.className.includes('danger'));
  const go = findAll(modal, (node) => node.type === 'button' && textOf(node) === '彻底删除 1 条')[0];
  assert.notEqual(go, undefined);
  assert.ok(go.props.className.includes('hazard'), go.props.className);
  assert.equal(go.props.disabled, true);
  assert.equal(textOf(tree).includes('测试会话'), true);
});

test('stale records have their own cleanup modal without a danger checkbox', async () => {
  const missing = { ...ITEM, missing: true, sizeBytes: 0 };
  const values = ['archived', [missing], [], 'ready', null, [], preview('cleanup', [missing]), false, null];
  const client = await loadClient(makeReact(values));
  let component;
  const ctx = {
    inject(names, callback) {
      callback({
        slots: {
          inject(name, factory) { factory(); },
          register(spec, rendered) { component = rendered; return () => {}; },
        },
      });
    },
  };
  client.apply(ctx);
  const tree = component();
  const modal = findByClass(tree, 'am-modal-backdrop');
  assert.notEqual(modal, undefined);
  const text = textOf(modal);
  assert.ok(text.includes('清理 1 条失效归档记录'), text);
  assert.ok(text.includes('不会删除任何文件'), text);
  assert.equal(text.includes('我已知晓'), false);
});

test('with only stale rows selected only the applicable cleanup action is offered', async () => {
  const missing = { ...ITEM, missing: true, sizeBytes: 0 };
  const values = ['archived', [missing], [], 'ready', null, [missing.id], null, false, null];
  const client = await loadClient(makeReact(values));
  let component;
  const ctx = {
    inject(names, callback) {
      callback({
        slots: {
          inject(name, factory) { factory(); },
          register(spec, rendered) { component = rendered; return () => {}; },
        },
      });
    },
  };
  client.apply(ctx);
  const tree = component();
  const buttons = findAll(tree, (node) => node.type === 'button');
  const purge = buttons.find((node) => textOf(node) === '彻底删除');
  const hide = buttons.find((node) => textOf(node) === '移到最近删除');
  const cleanup = buttons.find((node) => textOf(node).indexOf('清理失效记录') === 0);
  assert.equal(purge.props.disabled, true, 'the permanent action stays in its fixed position');
  assert.equal(hide, undefined);
  assert.notEqual(cleanup, undefined);
  assert.equal(cleanup.props.disabled, false);
});

test('the quarantine tab offers bulk restore, individual discard and retention controls', async () => {
  const client = await loadClient(makeReact(pageValues({
    0: 'removed', 2: [REMOVED], 16: { trashRetentionDays: 30 }, 17: { bytes: 6500000, files: 37 }, 18: 'scope',
  })));
  let component;
  const ctx = {
    inject(names, callback) {
      callback({
        slots: {
          inject(name, factory) { factory(); },
          register(spec, rendered) { component = rendered; return () => {}; },
        },
      });
    },
  };
  client.apply(ctx);
  const tree = component();
  const text = textOf(tree);
  assert.ok(text.includes('自动清理 · 30 天'), text);
  assert.ok(text.includes('30 天'), text);
  assert.ok(text.includes('附件'), text);
  const buttons = findAll(tree, (node) => node.type === 'button');
  assert.notEqual(buttons.find((node) => textOf(node) === '恢复到侧栏'), undefined);
  assert.notEqual(buttons.find((node) => textOf(node) === '彻底删除'), undefined);
  assert.notEqual(buttons.find((node) => textOf(node) === '清空全部 (1)'), undefined);
  assert.ok(findAll(tree, (node) => node.props['aria-label'] === '自动清理').some((node) => node.type === 'button'));
});

test('search narrows the list and the showing counter follows it', async () => {
  const other = { ...ITEM, id: 'session-cccccccc-cccc-4ccc-8ccc-cccccccccccc', title: '另一个会话', missing: true, sizeBytes: 0 };
  const client = await loadClient(makeReact(pageValues({ 1: [ITEM, other], 10: '测试' })));
  let component;
  const ctx = {
    inject(names, callback) {
      callback({
        slots: {
          inject(name, factory) { factory(); },
          register(spec, rendered) { component = rendered; return () => {}; },
        },
      });
    },
  };
  client.apply(ctx);
  const tree = component();
  assert.ok(textOf(tree).includes('显示 1 / 2'), textOf(tree));
});

test('the retention confirmation is a danger modal with its own checkbox', async () => {
  const client = await loadClient(makeReact(pageValues({ 6: preview('retention', [], { days: 30 }) })));
  let component;
  const ctx = {
    inject(names, callback) {
      callback({
        slots: {
          inject(name, factory) { factory(); },
          register(spec, rendered) { component = rendered; return () => {}; },
        },
      });
    },
  };
  client.apply(ctx);
  const tree = component();
  const modal = findByClass(tree, 'am-modal-backdrop');
  assert.notEqual(modal, undefined);
  const text = textOf(modal);
  assert.ok(text.includes('保存自动清理设置'), text);
  assert.ok(text.includes('满 30 天'), text);
  const go = findAll(modal, (node) => node.type === 'button' && textOf(node) === '保存设置')[0];
  assert.notEqual(go, undefined);
  assert.equal(go.props.disabled, true);
});


test('a partial failure exposes the failed session and reason in the result dialog', async () => {
  const render = await pageRenderer(pageValues({
    1: [ITEM],
    15: { title: '部分完成：成功 1 个，失败 1 个', failures: [{ title: '测试会话', reason: '会话正在运行' }] },
  }));
  const tree = render();
  assert.equal(findByClass(tree, 'am-report'), undefined);
  assert.ok(textOf(findByClass(tree, 'am-summary')).includes('部分完成'));
  const dialog = openResults(render);
  assert.ok(textOf(dialog).includes('测试会话 · 会话正在运行'));
  assert.equal(listRows(render()).length, 1);
});

test('archived rows expose native unarchive before the quarantine action', async () => {
  const client = await loadClient(makeReact(pageValues({ 1: [ITEM], 5: [ITEM.id], 18: 'batch' })));
  let component;
  const ctx = {
    inject(names, callback) {
      callback({
        slots: {
          inject(name, factory) { factory(); },
          register(spec, rendered) { component = rendered; return () => {}; },
        },
      });
    },
  };
  client.apply(ctx);
  const tree = component();
  const unarchiveButtons = findAll(tree, (node) => node.type === 'button' && textOf(node).startsWith('取消归档'));
  assert.ok(unarchiveButtons.length >= 2);
  assert.ok(unarchiveButtons.some((node) => node.props.disabled === false));
  assert.ok(textOf(tree).includes('移到最近删除'));
});

test('archived rows highlight exactly their own selection for all, single and none', async () => {
  const other = { ...ITEM, id: 'session-cccccccc-cccc-4ccc-8ccc-cccccccccccc', title: '另一个会话' };
  const cases = [
    { name: 'select all', selected: [ITEM.id, other.id], expected: [true, true] },
    { name: 'first only', selected: [ITEM.id], expected: [true, false] },
    { name: 'second only', selected: [other.id], expected: [false, true] },
    { name: 'none', selected: [], expected: [false, false] },
  ];
  for (const scenario of cases) {
    const tree = await renderPage(pageValues({ 1: [ITEM, other], 5: scenario.selected }));
    const rows = listRows(tree);
    assert.equal(rows.length, 2, scenario.name);
    rows.forEach((row, index) => assertRowSelection(row, scenario.expected[index], scenario.name + ' row ' + index));
    assertToolbarNeutral(tree, scenario.name);
  }
});

test('quarantine rows use the same per-entry selection highlight contract', async () => {
  const other = { ...REMOVED, id: 'session-dddddddd-dddd-4ddd-8ddd-dddddddddddd', title: '另一个隔离会话' };
  const firstKey = REMOVED.batch + '/' + REMOVED.id;
  const secondKey = other.batch + '/' + other.id;
  const cases = [
    { selected: [firstKey, secondKey], expected: [true, true] },
    { selected: [firstKey], expected: [true, false] },
    { selected: [secondKey], expected: [false, true] },
    { selected: [], expected: [false, false] },
  ];
  for (const [index, scenario] of cases.entries()) {
    const tree = await renderPage(pageValues({ 0: 'removed', 2: [REMOVED, other], 9: scenario.selected }));
    const rows = listRows(tree);
    assert.equal(rows.length, 2);
    rows.forEach((row, rowIndex) => assertRowSelection(row, scenario.expected[rowIndex], 'quarantine case ' + index + ' row ' + rowIndex));
    assertToolbarNeutral(tree, 'quarantine case ' + index);
  }
});

test('clicking select all and row checkboxes updates highlights after rerender', async () => {
  const other = { ...ITEM, id: 'session-cccccccc-cccc-4ccc-8ccc-cccccccccccc', title: '另一个会话' };
  const render = await pageRenderer(pageValues({ 1: [ITEM, other] }));
  const checkbox = (node) => findAll(node, (child) => child.type === 'input' && child.props.type === 'checkbox')[0];

  let tree = render();
  let rows = listRows(tree);
  checkbox(rows[0]).props.onChange();
  tree = render();
  rows = listRows(tree);
  assertRowSelection(rows[0], true, 'single unselected row becomes selected');
  assertRowSelection(rows[1], false, 'single selection leaves other row untouched');
  assertToolbarNeutral(tree, 'archived single click');

  checkbox(findByClass(tree, 'am-toolbar')).props.onChange();
  tree = render();
  rows = listRows(tree);
  rows.forEach((row, index) => assertRowSelection(row, true, 'clicked select all row ' + index));
  assertToolbarNeutral(tree, 'archived select-all click');

  checkbox(rows[0]).props.onChange();
  tree = render();
  rows = listRows(tree);
  assertRowSelection(rows[0], false, 'deselected first row');
  assertRowSelection(rows[1], true, 'second row remains selected');
  const mixedSelectAll = checkbox(findByClass(tree, 'am-toolbar'));
  assert.equal(mixedSelectAll.props['aria-checked'], 'mixed');

  checkbox(rows[1]).props.onChange();
  tree = render();
  rows = listRows(tree);
  rows.forEach((row, index) => assertRowSelection(row, false, 'deselected all row ' + index));
  assert.equal(findByClass(tree, 'am-toolbar').props.className.includes('active'), false);

  const selectAllAgain = checkbox(findByClass(tree, 'am-toolbar'));
  selectAllAgain.props.onChange();
  tree = render();
  listRows(tree).forEach((row, index) => assertRowSelection(row, true, 'reselected all row ' + index));
  checkbox(findByClass(tree, 'am-toolbar')).props.onChange();
  tree = render();
  listRows(tree).forEach((row, index) => assertRowSelection(row, false, 'clicked select all off row ' + index));
});

test('quarantine select-all clicks also drive per-row highlights and partial selection', async () => {
  const other = { ...REMOVED, id: 'session-dddddddd-dddd-4ddd-8ddd-dddddddddddd', title: '另一个隔离会话' };
  const render = await pageRenderer(pageValues({ 0: 'removed', 2: [REMOVED, other] }));
  const checkbox = (node) => findAll(node, (child) => child.type === 'input' && child.props.type === 'checkbox')[0];

  let tree = render();
  let rows = listRows(tree);
  checkbox(rows[0]).props.onChange();
  tree = render();
  rows = listRows(tree);
  assertRowSelection(rows[0], true, 'quarantine single unselected row becomes selected');
  assertRowSelection(rows[1], false, 'quarantine single selection leaves other row untouched');

  checkbox(findByClass(tree, 'am-toolbar')).props.onChange();
  tree = render();
  rows = listRows(tree);
  rows.forEach((row, index) => assertRowSelection(row, true, 'quarantine clicked all row ' + index));

  checkbox(rows[0]).props.onChange();
  tree = render();
  rows = listRows(tree);
  assertRowSelection(rows[0], false, 'quarantine deselected first');
  assertRowSelection(rows[1], true, 'quarantine second remains selected');

  checkbox(findByClass(tree, 'am-toolbar')).props.onChange();
  tree = render();
  listRows(tree).forEach((row, index) => assertRowSelection(row, true, 'quarantine partial to all row ' + index));
  checkbox(findByClass(tree, 'am-toolbar')).props.onChange();
  tree = render();
  listRows(tree).forEach((row, index) => assertRowSelection(row, false, 'quarantine clicked all off row ' + index));
});

test('a selected quarantine entry enables bulk restore and bulk delete', async () => {
  const key = REMOVED.batch + '/' + REMOVED.id;
  const client = await loadClient(makeReact(pageValues({ 0: 'removed', 2: [REMOVED], 9: [key], 18: 'batch' })));
  let component;
  const ctx = {
    inject(names, callback) {
      callback({
        slots: {
          inject(name, factory) { factory(); },
          register(spec, rendered) { component = rendered; return () => {}; },
        },
      });
    },
  };
  client.apply(ctx);
  const tree = component();
  assert.ok(textOf(findByClass(tree, 'am-toolbar')).includes('已选 1 条'));
  const buttons = findAll(tree, (node) => node.type === 'button');
  const restore = buttons.find((node) => textOf(node) === '恢复到侧栏 (1)');
  const discard = buttons.find((node) => textOf(node) === '彻底删除 (1)');
  assert.notEqual(restore, undefined);
  assert.equal(restore.props.disabled, false);
  assert.notEqual(discard, undefined);
  assert.equal(discard.props.disabled, false);
});

test('discarding a quarantine entry uses the danger modal and names the scope', async () => {
  const values = pageValues({
    0: 'removed',
    2: [REMOVED],
    6: preview('discard', [REMOVED]),
  });
  const client = await loadClient(makeReact(values));
  let component;
  const ctx = {
    inject(names, callback) {
      callback({
        slots: {
          inject(name, factory) { factory(); },
          register(spec, rendered) { component = rendered; return () => {}; },
        },
      });
    },
  };
  client.apply(ctx);
  const tree = component();
  const modal = findByClass(tree, 'am-modal-backdrop');
  assert.notEqual(modal, undefined);
  const text = textOf(modal);
  assert.ok(text.includes('彻底删除最近删除中的 1 个会话'), text);
  assert.ok(text.includes('独立文件会保留'), text);
  const go = findAll(modal, (node) => node.type === 'button' && textOf(node) === '彻底删除 1 条')[0];
  assert.notEqual(go, undefined);
  assert.equal(go.props.disabled, true);
});


test('sorting uses an in-app dropdown and the details dialog shows full timestamps', async () => {
  const render = await pageRenderer(pageValues({ 1: [ITEM], 18: 'sort' }));
  const tree = render();
  assert.equal(findAll(tree, (node) => node.type === 'select').length, 0);
  const trigger = findAll(tree, (node) => node.type === 'button' && node.props['aria-label'] === '排序')[0];
  assert.equal(trigger.props['aria-haspopup'], 'listbox');
  assert.equal(trigger.props['aria-expanded'], true);
  const menu = findByClass(tree, 'am-select-menu');
  for (const label of ['最后使用', '首次发现归档', '体积', '标题']) assert.ok(textOf(menu).includes(label));
  assert.equal(findByClass(tree, 'am-row-times'), undefined);
  buttonNamed(listRows(tree)[0], ITEM.title).props.onClick(event());
  assert.equal(findByClass(render(), 'am-select-menu'), undefined);
  const times = findByClass(findByClass(render(), 'am-info-modal'), 'am-row-times');
  assert.ok(textOf(times).includes('最后使用'));
  assert.ok(textOf(times).includes('首次发现归档'));
  assert.ok(textOf(times).includes('2026'));
});

test('the quarantine retention picker is also an in-app dropdown', async () => {
  const client = await loadClient(makeReact(pageValues({
    0: 'removed',
    2: [REMOVED],
    16: { trashRetentionDays: 30 },
    18: 'retention',
  })));
  let component;
  const ctx = {
    inject(names, callback) {
      callback({
        slots: {
          inject(name, factory) { factory(); },
          register(spec, rendered) { component = rendered; return () => {}; },
        },
      });
    },
  };
  client.apply(ctx);
  const tree = component();
  assert.equal(findAll(tree, (node) => node.type === 'select').length, 0);
  const menu = findByClass(tree, 'am-select-menu');
  assert.notEqual(menu, undefined);
  const menuText = textOf(menu);
  assert.ok(menuText.includes('关闭'), menuText);
  assert.ok(menuText.includes('7 天'), menuText);
  assert.ok(menuText.includes('30 天'), menuText);
  assert.ok(menuText.includes('90 天'), menuText);
  const selected = findAll(menu, (node) => node.props && node.props['aria-selected'] === true);
  assert.equal(selected.length, 1);
  assert.equal(textOf(selected[0]).includes('30 天'), true);
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
const response = (data, status = 200) => Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => data });
const buttonNamed = (tree, name) => findAll(tree, (node) => node.type === 'button' && textOf(node) === name)[0];
const checkboxOf = (tree) => findAll(tree, (node) => node.type === 'input' && node.props.type === 'checkbox')[0];
const event = () => ({ currentTarget: { focus() {}, isConnected: true }, preventDefault() {}, stopPropagation() {} });
function selectBatchAction(render, label, trigger) {
  const open = event();
  if (trigger) open.currentTarget = trigger;
  buttonNamed(render(), '批量操作 ▾').props.onClick(open);
  buttonNamed(findByClass(render(), 'am-batch-menu'), label).props.onClick(event());
}

function openResults(render) {
  buttonNamed(render(), '查看结果').props.onClick(event());
  return findByClass(render(), 'am-info-modal');
}

const manyItems = (count, extra = {}) => Array.from({ length: count }, (_, index) => ({ ...ITEM, id: 'session-item-' + index, title: '会话 ' + index, ...extra }));

test('each bulk action enforces 200 targets, while a mixed selection may exceed 200 in total', async () => {
  for (const count of [200, 201]) {
    const items = manyItems(count);
    const calls = [];
    const render = await pageRenderer(pageValues({ 1: items, 5: items.map((item) => item.id), 18: 'batch' }), { fetch: (url) => { calls.push(url); return new Promise(() => {}); } });
    const tree = render();
    const action = buttonNamed(tree, '取消归档 (' + count + ')');
    assert.equal(action.props.disabled, count > 200);
    assert.equal(buttonNamed(tree, '彻底删除 (' + count + ')').props.disabled, count > 200);
    assert.equal(findAll(tree, (node) => node.props.className === 'am-selected-count').length, 1);
    action.props.onClick(event());
    if (count <= 200) buttonNamed(findByClass(render(), 'am-modal'), '取消归档').props.onClick(event());
    assert.equal(calls.length, count > 200 ? 0 : 1);
    if (count > 200) assert.ok(textOf(tree).includes('单次最多处理 200 条'));
  }
  const files = manyItems(200);
  const missing = { ...ITEM, id: 'missing', missing: true };
  const tree = await renderPage(pageValues({ 1: [...files, missing], 5: [...files.map((item) => item.id), missing.id], 18: 'batch' }));
  assert.equal(buttonNamed(tree, '取消归档 (200)').props.disabled, false);
  assert.equal(buttonNamed(tree, '清理失效记录 (1)').props.disabled, false);
  assert.equal(textOf(tree).includes('单次最多处理 200 条'), false);
});

test('running and hidden entries never contribute to selected count, highlights, or action scope', async () => {
  const running = { ...ITEM, id: 'running', title: 'running', running: true };
  const hidden = { ...ITEM, id: 'hidden', title: 'other' };
  const render = await pageRenderer(pageValues({ 1: [ITEM, running, hidden], 5: [ITEM.id, running.id, hidden.id], 10: '测试' }));
  let tree = render();
  assert.equal(listRows(tree).length, 1);
  assert.ok(textOf(findByClass(tree, 'am-toolbar')).includes('已选 1 条'));
  render.state[10] = '';
  tree = render();
  assertRowSelection(listRows(tree).find((row) => textOf(row).includes('running')), false, 'running row');
  assert.equal(checkboxOf(listRows(tree).find((row) => textOf(row).includes('running'))).props.disabled, true);
});

test('in-flight mutation freezes selection and filtering and rejects duplicate submit before rerender', async () => {
  const calls = [];
  const render = await pageRenderer(pageValues({ 1: [ITEM], 5: [ITEM.id] }), { fetch: (url) => { calls.push(url); return new Promise(() => {}); } });
  selectBatchAction(render, '取消归档 (1)');
  const action = buttonNamed(findByClass(render(), 'am-modal'), '取消归档');
  action.props.onClick(event());
  action.props.onClick(event());
  assert.equal(calls.length, 1);
  let tree = render();
  assert.ok(textOf(tree).includes('正在处理 1 条'));
  assert.equal(checkboxOf(listRows(tree)[0]).props.disabled, true);
  assert.equal(findAll(tree, (node) => node.type === 'input' && node.props.type === 'search')[0].props.disabled, true);
  checkboxOf(listRows(tree)[0]).props.onChange();
  checkboxOf(findByClass(tree, 'am-toolbar')).props.onChange();
  assert.equal(buttonNamed(tree, '批量操作 ▾').props.disabled, true);
  tree = render();
  assertRowSelection(listRows(tree)[0], true, 'still selected while processing');
});

test('all failure reasons remain available after partial success and the other tab keeps its selection', async () => {
  const items = manyItems(7);
  const results = items.map((item, index) => ({ id: item.id, ok: index === 0, error: '原因 ' + index }));
  const removedKey = REMOVED.batch + '/' + REMOVED.id;
  const render = await pageRenderer(pageValues({ 1: items, 2: [REMOVED], 5: items.map((item) => item.id), 9: [removedKey] }), { fetch: (url) => {
    if (url.endsWith('/unarchive')) return response({ ok: false, results });
    if (url.endsWith('/list')) return response({ items: items.slice(1), removed: [REMOVED] });
    if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
    throw new Error('unexpected ' + url);
  } });
  selectBatchAction(render, '取消归档 (7)');
  buttonNamed(findByClass(render(), 'am-modal'), '取消归档').props.onClick(event());
  await tick();
  let tree = render();
  assert.equal(listRows(tree).length, 6);
  assert.equal(findByClass(tree, 'am-report'), undefined);
  const dialog = openResults(render);
  assert.equal(findAll(dialog, (node) => node.props.className === 'am-report-item').length, 6);
  assert.ok(textOf(dialog).includes('原因 6'));
  assert.equal(render.state[9][0], removedKey);
  assert.deepEqual([...render.state[5]], items.slice(1).map((item) => item.id));
});

test('cleaning only stale records preserves selected file-backed records', async () => {
  const missing = { ...ITEM, id: 'missing', missing: true };
  const render = await pageRenderer(pageValues({ 1: [ITEM, missing], 5: [ITEM.id, missing.id] }), { fetch: (url) => {
    if (url.endsWith('/forget')) return response({ ok: true, results: [{ id: missing.id, ok: true }] });
    if (url.endsWith('/list')) return response({ items: [ITEM], removed: [] });
    if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
    throw new Error(url);
  } });
  selectBatchAction(render, '清理失效记录 (1)');
  buttonNamed(findByClass(render(), 'am-modal'), '清理记录').props.onClick(event());
  await tick();
  assert.deepEqual([...render.state[5]], [ITEM.id]);
  assertRowSelection(listRows(render())[0], true, 'unaffected selected file-backed record');
});

test('lost mutation response reconciles once, retains the last list and blocks changes if refresh fails', async () => {
  const calls = [];
  const render = await pageRenderer(pageValues({ 1: [ITEM], 5: [ITEM.id] }), { fetch: (url) => {
    calls.push(url);
    if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
    return Promise.reject(new Error('connection lost'));
  } });
  selectBatchAction(render, '取消归档 (1)');
  buttonNamed(findByClass(render(), 'am-modal'), '取消归档').props.onClick(event());
  await tick();
  const tree = render();
  assert.equal(calls.filter((url) => url.endsWith('/unarchive')).length, 1);
  assert.equal(calls.filter((url) => url.endsWith('/list')).length, 1);
  assert.ok(textOf(findByClass(tree, 'am-summary')).includes('刷新失败'));
  const dialog = openResults(render);
  assert.ok(textOf(dialog).includes('结果未确认'));
  assert.ok(textOf(dialog).includes('列表尚未刷新'));
  assert.equal(listRows(tree).length, 1);
  assert.equal(buttonNamed(tree, '批量操作 ▾').props.disabled, true);
  assertRowSelection(listRows(tree)[0], true, 'uncertain result retains selection');
});

test('quarantine global clear includes hidden entries, freezes the full snapshot, and is separate from selected deletion', async () => {
  const hidden = { ...REMOVED, id: 'hidden', title: '未匹配会话' };
  const calls = [];
  const render = await pageRenderer(pageValues({ 0: 'removed', 2: [REMOVED, hidden], 13: 'no-match' }), { fetch: (url, options) => {
    const body = options.body && JSON.parse(options.body);
    calls.push({ url, body });
    if (url.endsWith('/preview')) return response({ targets: [REMOVED, hidden], blocked: [], previewToken: 'global-preview' });
    return new Promise(() => {});
  } });
  const tree = render();
  assert.equal(checkboxOf(findByClass(tree, 'am-toolbar')).props.disabled, true);
  buttonNamed(tree, '清空全部 (2)').props.onClick(event());
  await tick();
  let modal = findByClass(render(), 'am-modal');
  assert.ok(textOf(modal).includes('范围包含搜索隐藏的记录'));
  assert.ok(textOf(modal).includes('清空最近删除'));
  checkboxOf(modal).props.onChange({ target: { checked: true } });
  render.state[2] = [REMOVED, hidden, { ...REMOVED, id: 'arrived-later' }];
  modal = findByClass(render(), 'am-modal');
  buttonNamed(modal, '彻底删除 2 条').props.onClick(event());
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, { action: 'empty' });
  assert.equal(calls[1].body.previewToken, 'global-preview');
  assert.deepEqual(calls[1].body.items, [{ id: REMOVED.id, batch: REMOVED.batch }, { id: hidden.id, batch: hidden.batch }]);
});

test('every destructive confirmation appears once and names its actual target count', async () => {
  for (const confirm of [
    preview('purge', [ITEM]),
    preview('hide', [ITEM]),
    preview('cleanup', [ITEM]),
    preview('discard', [REMOVED]),
    preview('empty', [REMOVED]),
    preview('retention', [], { days: 30 }),
  ]) {
    const tree = await renderPage(pageValues({ 1: [ITEM], 2: [REMOVED], 6: confirm }));
    assert.equal(findAll(tree, (node) => node.props.role === 'dialog').length, 1, confirm.kind);
  }
});

test('recorded files load only on demand and use exact archived or quarantine identities for folder opens', async () => {
  for (const entry of [ITEM, REMOVED]) {
    const isRemoved = Boolean(entry.batch);
    const calls = [];
    const fileData = { ok: true, coverage: 'recorded-only', files: [{ path: '/tmp/output/a.txt', name: 'a.txt', directory: '/tmp/output', sources: ['write'], status: 'file-missing', reason: '文件已不存在', canOpen: true }, { path: '/tmp/gone/b.txt', name: 'b.txt', directory: '/tmp/gone', status: 'parent-missing', reason: '父目录已不存在', canOpen: false }], workspace: { path: '/tmp/work', status: 'available', canOpen: true } };
    const render = await pageRenderer(pageValues({ 0: isRemoved ? 'removed' : 'archived', 1: isRemoved ? [] : [entry], 2: isRemoved ? [entry] : [] }), { fetch: (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return response(url.endsWith('/files') ? fileData : { ok: true }); } });
    let tree = render();
    assert.equal(calls.length, 0);
    buttonNamed(listRows(tree)[0], entry.title).props.onClick(event());
    assert.equal(calls.length, 0, 'opening details does not fetch file locations');
    buttonNamed(findByClass(render(), 'am-info-modal'), '查看关联文件').props.onClick(event());
    await tick();
    tree = render();
    assert.ok(textOf(tree).includes('文件已不存在'));
    assert.ok(textOf(tree).includes('可能不包含全部历史产物'));
    const opens = findAll(tree, (node) => node.type === 'button' && textOf(node) === '打开所在文件夹');
    assert.equal(opens[0].props.disabled, false);
    assert.equal(opens[1].props.disabled, true);
    opens[0].props.onClick(event());
    buttonNamed(tree, '打开工作区').props.onClick(event());
    await tick();
    const identity = isRemoved ? { id: entry.id, batch: entry.batch } : { id: entry.id };
    assert.deepEqual(calls[0].body, identity);
    assert.deepEqual(calls[1].body, { ...identity, path: '/tmp/output/a.txt' });
    assert.deepEqual(calls[2].body, { ...identity, workspace: true });
  }
});

test('version label distinguishes runtime mismatch and a local source switches through an in-page confirmation', async () => {
  const mismatch = await renderPage(pageValues({ 19: { runtimeVersion: '0.2.6', installedVersion: '0.3.1', sourceKind: 'link' } }));
  assert.ok(textOf(mismatch).includes('更新待生效'));
  const calls = [], opened = [];
  const status = { ok: true, runtimeVersion: '0.3.1', installedVersion: '0.3.1', sourceKind: 'link', busy: false, canUpdate: true, job: null };
  const release = { id: 17, version: '0.3.1', htmlUrl: 'https://github.com/chen1pengvincent/dsh-archived-manager/releases/tag/v0.3.1' };
  const preparedJob = { id: 'job', phase: 'prepared', busy: false, targetVersion: '0.3.1', previousVersion: '0.3.1', previousKind: 'link', targetUrl: 'https://example.test/target.tgz', recoveryUrl: 'link:/tmp/source', installed: true, installationKnown: true, canRetry: false, canRestore: false };
  const startedJob = { ...preparedJob, phase: 'installing', busy: true };
  const render = await pageRenderer(pageValues({ 19: status }), { window: { open: (...args) => opened.push(args), location: { origin: 'http://localhost:3119' } }, fetch: (url, options) => {
    calls.push({ url, body: options.body && JSON.parse(options.body) });
    if (url.endsWith('/check')) return response({ ...status, release, relation: 'same', checkedAt: 1793900000000 });
    if (url.endsWith('/prepare')) return response({
      ok: true,
      job: preparedJob,
      confirmToken: 'a'.repeat(48),
      confirmation: { targetVersion: '0.3.1', previousVersion: '0.3.1', previousKind: 'link', targetUrl: 'https://example.test/target.tgz', recoveryUrl: 'link:/tmp/source', strategy: 'tarball', warnings: [] },
    });
    if (url.endsWith('/update/start')) return response({ ok: true, job: startedJob });
    if (url.endsWith('/update/status')) return response(status);
    throw new Error(url);
  } });
  buttonNamed(render(), '检查更新').props.onClick(event());
  await tick();
  assert.equal(calls.length, 1, 'checking never installs');
  let tree = render();
  assert.ok(textOf(tree).includes('已是最新稳定版 v0.3.1'));
  buttonNamed(tree, '切换为发布版').props.onClick(event());
  await tick();
  assert.deepEqual(calls.find((call) => call.url.endsWith('/prepare')).body, { releaseId: 17, version: '0.3.1', switchFromLink: true });
  assert.equal(opened.length, 0, 'the update flow never opens an external control page');
  tree = render();
  const dialog = findByClass(tree, 'am-update-modal');
  assert.notEqual(dialog, undefined, 'the in-page confirmation dialog opens');
  const dialogText = textOf(dialog);
  assert.ok(dialogText.includes('确认在线更新'), dialogText);
  assert.ok(dialogText.includes('目标 v0.3.1'), dialogText);
  assert.ok(dialogText.includes('更新过程中请保持 DSH 运行'), dialogText);
  buttonNamed(dialog, '开始更新').props.onClick(event());
  await tick();
  const startCall = calls.find((call) => call.url.endsWith('/update/start'));
  assert.deepEqual(startCall.body, { jobId: 'job', confirmToken: 'a'.repeat(48) });
  tree = render();
  const progress = textOf(findByClass(tree, 'am-update-modal'));
  assert.ok(progress.includes('正在安装目标版本'), progress);
  assert.ok(progress.includes('在线更新'), progress);
});

test('a page reload while a job is active resumes the progress card from the status route', async () => {
  const job = { id: 'job', phase: 'installing', busy: true, targetVersion: '0.5.1', previousVersion: '0.5.0', previousKind: 'release', installedVersion: '0.5.0', installationKnown: true, installed: true, canRetry: false, canRestore: false, targetUrl: 'https://example.test/t.tar.gz', recoveryUrl: 'https://example.test/p.tgz' };
  const render = await pageRenderer(pageValues({ 19: { ok: true, runtimeVersion: '0.5.0', installedVersion: '0.5.0', sourceKind: 'release', job } }), { fetch: (url) => {
    if (url.endsWith('/update/status')) return response({ ok: true, runtimeVersion: '0.5.0', installedVersion: '0.5.0', sourceKind: 'release', job });
    throw new Error(url);
  } });
  assert.equal(findByClass(render(), 'am-update-modal'), undefined, 'nothing is open until the resume effect runs');
  const resume = render.effects.find((effect) => Array.isArray(effect.deps) && effect.deps.length === 2 && typeof effect.deps[0] === 'string' && typeof effect.deps[1] === 'string');
  assert.notEqual(resume, undefined, 'the reload-resume effect exists');
  resume.fn();
  const dialog = findByClass(render(), 'am-update-modal');
  assert.notEqual(dialog, undefined);
  assert.ok(textOf(dialog).includes('正在安装目标版本'), textOf(dialog));
  assert.ok(textOf(dialog).includes('在线更新'));
});

test('update installation is unavailable during a data operation, during update, or when a downgrade would be required', async () => {
  const status = { runtimeVersion: '0.3.1', installedVersion: '0.3.1', sourceKind: 'release', canUpdate: true, release: { id: 1, version: '0.4.1' }, relation: 'newer' };
  for (const changes of [{ 7: true }, { 19: { ...status, busy: true } }]) {
    const tree = await renderPage(pageValues({ 1: [ITEM], 18: 'version', 19: status, ...changes }));
    assert.equal(buttonNamed(tree, '更新到 v0.4.1').props.disabled, true);
    assert.equal(buttonNamed(tree, '取消归档').props.disabled, true);
  }
  const tree = await renderPage(pageValues({ 18: 'version', 19: { ...status, sourceKind: 'link', relation: 'older', release: { version: '0.2.6' } } }));
  assert.equal(buttonNamed(tree, '切换为发布版'), undefined);
  assert.ok(textOf(tree).includes('不会自动降级'));
});

test('unknown sizes are shown as unconfirmed and excluded from list, selection and confirmation totals', async () => {
  const unknown = { ...ITEM, id: 'unknown', title: '不可核对会话', sizeKnown: false, sizeBytes: 0, sizeWarning: '无法确认会话日志大小，未计入日志占用', protected: true, protectionReason: '含异常链接，未处理' };
  const known = { ...ITEM, sizeKnown: true, sizeWarning: '存在未读取的非会话文件或不支持的日志格式' };
  const tree = await renderPage(pageValues({ 1: [known, unknown], 5: [known.id, unknown.id], 18: 'batch' }));
  const rows = listRows(tree);
  const unknownRow = rows.find((row) => textOf(row).includes('不可核对会话'));
  const knownRow = rows.find((row) => textOf(row).includes('测试会话'));
  assert.equal(textOf(findByClass(unknownRow, 'am-log-size')), '日志占用 未确认');
  assert.equal(textOf(findByClass(knownRow, 'am-log-size')), '日志占用 121 KB');
  const detailRender = await pageRenderer(pageValues({ 1: [known, unknown] }));
  for (const item of [known, unknown]) {
    buttonNamed(detailRender(), item.title).props.onClick(event());
    const details = findByClass(detailRender(), 'am-info-modal');
    assert.ok(textOf(details).includes(item.protectionReason || item.sizeWarning));
    buttonNamed(details, '关闭').props.onClick(event());
  }
  for (const className of ['am-summary', 'am-batch-menu']) {
    const text = textOf(findByClass(tree, className));
    assert.ok(text.includes('121 KB'), className + ' ' + text);
    assert.ok(text.includes('1 条日志大小未确认，未计入合计'), className + ' ' + text);
  }
  const confirmation = await renderPage(pageValues({
    1: [known, unknown], 6: preview('purge', [known, { ...unknown, sizeBytes: undefined }]),
  }));
  const confirmationSize = textOf(findByClass(confirmation, 'am-modal-summary'));
  assert.ok(confirmationSize.includes('121 KB'));
  assert.ok(confirmationSize.includes('1 条日志大小未确认，未计入合计'));
  const onlyUnknown = await renderPage(pageValues({ 0: 'removed', 2: [{ ...REMOVED, sizeKnown: false, bytes: 0, sizeWarning: '未能读取日志' }] }));
  assert.equal(textOf(findByClass(listRows(onlyUnknown)[0], 'am-log-size')), '日志占用 未确认');
  assert.ok(textOf(findByClass(onlyUnknown, 'am-summary')).includes('日志占用 未确认'));
});

test('dialog focus waits through refresh, then falls back to a current enabled selection or refresh control', async () => {
  for (const nextPhase of ['ready', 'stale']) {
    let focused = 'body';
    const original = { isConnected: true, disabled: false, focus() { focused = 'original'; } };
    const render = await pageRenderer(pageValues({ 1: [ITEM], 5: [ITEM.id] }), {
      document: { activeElement: original }, window: { addEventListener() {}, removeEventListener() {} },
    });
    selectBatchAction(render, '移到最近删除 (1)', original);
    let tree = render();
    const cancel = buttonNamed(findByClass(tree, 'am-modal'), '取消');
    cancel.props.ref.current = { isConnected: true, disabled: false, focus() { focused = 'cancel'; } };
    const dialogEffect = render.effects.findLast((entry) => entry.deps[0] === true && entry.deps[1] === false);
    const cleanup = dialogEffect.fn();
    assert.equal(focused, 'cancel');
    original.isConnected = false;
    render.state[6] = null;
    render.state[3] = 'loading';
    tree = render();
    const bindControls = (tree) => {
      const all = checkboxOf(findByClass(tree, 'am-toolbar'));
      all.props.ref({ isConnected: true, disabled: all.props.disabled, focus() { focused = 'all'; } });
      const refresh = findByClass(tree, 'am-refresh');
      refresh.props.ref.current = { isConnected: true, disabled: refresh.props.disabled, focus() { focused = 'refresh'; } };
    };
    bindControls(tree);
    cleanup();
    focused = 'body';
    render.effects.find((entry) => entry.deps.length === 6).fn();
    assert.equal(focused, 'body', 'all current controls are disabled while refreshing');
    render.state[3] = nextPhase;
    tree = render();
    bindControls(tree);
    render.effects.find((entry) => entry.deps.length === 6).fn();
    assert.equal(focused, nextPhase === 'ready' ? 'all' : 'refresh', nextPhase);
  }
});

test('unreadable quarantine batches remain visible as warnings and never imply the entire quarantine is empty', async () => {
  const warnings = [{ batch: 'legacy-corrupt', reason: '隔离清单无法读取，内容已保留' }];
  const render = await pageRenderer(pageValues({ 0: 'removed', 26: warnings }));
  let tree = render();
  assert.ok(textOf(findByClass(tree, 'am-summary')).includes('无法确认的批次'));
  assert.ok(textOf(tree).includes('没有可显示的最近删除会话'));
  assert.ok(textOf(tree).includes('最近删除（已知 0）'));
  const details = openResults(render);
  assert.ok(textOf(details).includes('已知会话数量不包含这些内容'));
  assert.ok(textOf(details).includes('legacy-corrupt · 隔离清单无法读取，内容已保留'));
  assert.equal(textOf(tree).includes('最近删除为空'), false);
  assert.equal(checkboxOf(findByClass(tree, 'am-toolbar')).props.disabled, true);
  tree = await renderPage(pageValues({ 0: 'removed', 2: [REMOVED], 26: warnings }));
  assert.equal(listRows(tree).length, 1);
  assert.ok(textOf(tree).includes('最近删除（已知 1）'));
  assert.equal(buttonNamed(tree, '恢复到侧栏').props.disabled, false, 'a warning does not lock verified entries');
});

test('state-migration notices use their own wording instead of the trash-batch warning copy', async () => {
  const migration = { batch: 'state-migration', kind: 'migration', reason: '状态目录迁移未完成' };
  let render = await pageRenderer(pageValues({ 0: 'removed', 26: [migration] }));
  let tree = render();
  const summary = textOf(findByClass(tree, 'am-summary'));
  assert.ok(summary.includes('状态目录迁移有 1 条提示'), summary);
  assert.equal(summary.includes('无法确认的批次'), false);
  const details = openResults(render);
  assert.ok(textOf(details).includes('状态目录迁移 · 状态目录迁移未完成'), textOf(details));
  assert.equal(textOf(details).includes('无法确认的批次'), false);

  const batch = { batch: 'legacy-corrupt', reason: '隔离清单无法读取，内容已保留' };
  render = await pageRenderer(pageValues({ 0: 'removed', 26: [migration, batch] }));
  tree = render();
  const mixed = textOf(findByClass(tree, 'am-summary'));
  assert.ok(mixed.includes('有 2 条保留内容需要确认'), mixed);
  assert.equal(mixed.includes('无法确认的批次'), false);
});

test('list refresh stores quarantine warnings returned alongside known entries', async () => {
  const warnings = [{ batch: 'unknown-batch', reason: '无法核对，已保留' }];
  const render = await pageRenderer(pageValues({ 0: 'removed' }), { fetch: (url) => {
    if (url.endsWith('/list')) return response({ items: [], removed: [], removedWarnings: warnings });
    if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
    throw new Error(url);
  } });
  findByClass(render(), 'am-refresh').props.onClick(event());
  await tick();
  const tree = render();
  assert.ok(textOf(openResults(render)).includes('unknown-batch · 无法核对，已保留'));
  assert.ok(textOf(tree).includes('没有可显示的最近删除会话'));
  assert.equal(textOf(tree).includes('最近删除为空'), false);
});

test('version details toggle shares the version row and exposes its keyboard-accessible disclosure state', async () => {
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const render = await pageRenderer(pageValues({ 19: { runtimeVersion: version, installedVersion: version, sourceKind: 'link', busy: false } }));
  let tree = render();
  const line = findByClass(tree, 'am-version-line');
  assert.ok(textOf(line).includes(`v${version}`));
  const toggle = buttonNamed(line, '版本详情');
  assert.notEqual(toggle, undefined, 'the disclosure button is on the version row');
  assert.equal(toggle.props.type, 'button');
  assert.equal(toggle.props['aria-expanded'], false);
  assert.equal(findByClass(tree, 'am-version-details'), undefined, 'collapsed details do not reserve a second row');
  assert.notEqual(toggle.props.tabIndex, -1);
  toggle.props.onClick(event());
  tree = render();
  const panel = findByClass(tree, 'am-version-details');
  assert.equal(panel.props.id, toggle.props['aria-controls']);
  assert.ok(textOf(panel).includes(`页面版本：v${version}`));
  assert.ok(textOf(panel).includes(`服务版本：${version}`));
  assert.equal(buttonNamed(tree, '版本详情').props['aria-expanded'], true);
  buttonNamed(tree, '版本详情').props.onClick(event());
  assert.equal(findByClass(render(), 'am-version-details'), undefined);
});

test('individual and bulk deletion buttons open the same explicit confirmation without a more menu', async () => {
  for (const isRemoved of [false, true]) {
    const another = isRemoved ? { ...REMOVED, id: 'session-another', title: '另一个隔离会话' } : { ...ITEM, id: 'session-another', title: '另一个会话' };
    const entries = isRemoved ? [REMOVED, another] : [ITEM, another];
    const selection = entries.map((item) => isRemoved ? item.batch + '/' + item.id : item.id);
    const values = pageValues({ 0: isRemoved ? 'removed' : 'archived', 1: isRemoved ? [] : entries, 2: isRemoved ? entries : [], 5: isRemoved ? [] : selection, 9: isRemoved ? selection : [] });
    const render = await pageRenderer(values);
    let tree = render();
    assert.equal(findAll(tree, (node) => node.props['aria-haspopup'] === 'menu').length, 0);
    const rowDelete = buttonNamed(listRows(tree)[0], '彻底删除');
    assert.notEqual(rowDelete, undefined);
    assert.ok(rowDelete.props.className.split(' ').includes('danger'));
    rowDelete.props.onClick(event());
    tree = render();
    assert.equal(findAll(tree, (node) => node.props.role === 'dialog').length, 1);
    let modal = findByClass(tree, 'am-modal');
    assert.equal(buttonNamed(modal, '彻底删除 1 条').props.disabled, true);
    buttonNamed(modal, '取消').props.onClick(event());
    tree = render();
    const batchDelete = buttonNamed(findByClass(tree, 'am-toolbar'), '彻底删除 (2)');
    assert.notEqual(batchDelete, undefined);
    assert.ok(batchDelete.props.className.split(' ').includes('danger'));
    batchDelete.props.onClick(event());
    modal = findByClass(render(), 'am-modal');
    assert.equal(buttonNamed(modal, '彻底删除 2 条').props.disabled, true);
    await tick();
    assert.deepEqual([...render.state[6].targets].map((item) => isRemoved ? item.batch + '/' + item.id : item.id), selection);
  }
});

test('delete preview uses host targets and retains skipped selections when scope changes', async () => {
  const allowed = { ...ITEM, capabilities: { unarchive: true, hide: true, purge: true } };
  const changed = { ...allowed, id: 'changed', title: '状态已变化的会话' };
  const protectedItem = { ...allowed, id: 'protected', title: '受保护会话', capabilities: {
    unarchive: true,
    hide: { code: 'protected-content', reason: '日志目录包含独立文件' },
    purge: { code: 'protected-content', reason: '日志目录包含独立文件' },
  } };
  const calls = [];
  const render = await pageRenderer(pageValues({
    1: [allowed, changed, protectedItem], 5: [allowed.id, changed.id, protectedItem.id],
  }), { fetch: (url, options) => {
    const body = options.body && JSON.parse(options.body);
    calls.push({ url, body });
    if (url.endsWith('/preview')) return response({
      targets: [{ id: allowed.id, title: allowed.title, bytes: allowed.sizeBytes }],
      blocked: [{ id: changed.id, code: 'occupied', reason: '宿主仍占用会话' }],
      previewToken: 'exact-purge',
    });
    if (url.endsWith('/purge')) return response({ ok: true, results: [{ id: allowed.id, ok: true }] });
    if (url.endsWith('/list')) return response({ items: [changed, protectedItem], removed: [] });
    if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
    throw new Error(url);
  } });
  const tree = render();
  const protectedRow = listRows(tree).find((row) => textOf(row).includes('受保护会话'));
  assert.equal(buttonNamed(protectedRow, '取消归档').props.disabled, false);
  assert.equal(buttonNamed(protectedRow, '彻底删除').props.disabled, true);
  assert.equal(findByClass(protectedRow, 'am-badge').props.title, '日志目录包含独立文件');
  buttonNamed(tree, '彻底删除 (2)').props.onClick(event());
  assert.ok(textOf(findByClass(render(), 'am-modal')).includes('正在核对操作范围'));
  assert.deepEqual(calls[0].body, { action: 'purge', ids: [allowed.id, changed.id] });
  await tick();
  let modal = findByClass(render(), 'am-modal');
  assert.ok(textOf(modal).includes('待处理 2 条'));
  assert.ok(textOf(modal).includes('状态已变化的会话 · 宿主仍占用会话'));
  assert.ok(textOf(modal).includes('受保护会话 · 日志目录包含独立文件'));
  assert.equal(buttonNamed(modal, '彻底删除 1 条').props.disabled, true);
  checkboxOf(modal).props.onChange({ target: { checked: true } });
  modal = findByClass(render(), 'am-modal');
  buttonNamed(modal, '彻底删除 1 条').props.onClick(event());
  await tick();
  assert.deepEqual(calls[1].body, { ids: [allowed.id], confirm: 'PURGE', previewToken: 'exact-purge' });
  assert.deepEqual([...render.state[5]], [changed.id, protectedItem.id]);
  assert.ok(textOf(openResults(render)).includes('跳过 2 条'));
});

test('one-click move uses a host preview before committing and opens Recently Deleted from the result', async () => {
  const calls = [];
  const render = await pageRenderer(pageValues({ 1: [ITEM] }), { fetch: (url, options) => {
    const body = options.body && JSON.parse(options.body);
    calls.push({ url, body });
    if (url.endsWith('/preview')) return response({ targets: [{ id: ITEM.id, bytes: ITEM.sizeBytes }], blocked: [], previewToken: 'exact-move' });
    if (url.endsWith('/hide')) return response({ results: [{ id: ITEM.id, ok: true, action: 'hide' }] });
    if (url.endsWith('/list')) return response({ items: [], removed: [REMOVED] });
    if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
    throw new Error(url);
  } });
  const action = buttonNamed(listRows(render())[0], '移到最近删除');
  action.props.onClick(event());
  action.props.onClick(event());
  assert.equal(calls.length, 1);
  assert.equal(findByClass(render(), 'am-modal'), undefined);
  await tick();
  assert.deepEqual(calls[0].body, { action: 'hide', ids: [ITEM.id] });
  assert.deepEqual(calls[1].body, { ids: [ITEM.id], previewToken: 'exact-move' });
  buttonNamed(openResults(render), '查看最近删除').props.onClick(event());
  assert.equal(render.state[0], 'removed');
});

test('automatic cleanup submits the selected policy with the acknowledged exact expired set', async () => {
  const old = { ...REMOVED, title: '到期的会话' };
  const calls = [];
  const render = await pageRenderer(pageValues({
    0: 'removed', 2: [old], 16: { trashRetentionDays: 0 }, 18: 'retention',
  }), { fetch: (url, options) => {
    const body = options.body && JSON.parse(options.body);
    calls.push({ url, body });
    if (url.endsWith('/preview')) return response({ targets: [{ id: old.id, batch: old.batch, title: old.title, bytes: old.bytes }], blocked: [], previewToken: 'retention-preview' });
    if (url.endsWith('/settings/save')) return response({ settings: { trashRetentionDays: 7 }, swept: { results: [{ id: old.id, batch: old.batch, ok: true, bytes: old.bytes }] } });
    if (url.endsWith('/list')) return response({ items: [], removed: [] });
    if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 7 } });
    throw new Error(url);
  } });
  const option = findAll(render(), (node) => node.props.role === 'option' && textOf(node).startsWith('移入满 7 天'))[0];
  option.props.onClick(event());
  assert.deepEqual(calls[0].body, { action: 'retention', trashRetentionDays: 7 });
  await tick();
  let modal = findByClass(render(), 'am-modal');
  assert.ok(textOf(modal).includes('到期的会话'));
  assert.equal(buttonNamed(modal, '保存设置').props.disabled, true);
  checkboxOf(modal).props.onChange({ target: { checked: true } });
  modal = findByClass(render(), 'am-modal');
  buttonNamed(modal, '保存设置').props.onClick(event());
  await tick();
  assert.deepEqual(calls[1].body, {
    trashRetentionDays: 7, items: [{ id: old.id, batch: old.batch }], previewToken: 'retention-preview',
  });
  assert.equal(render.state[16].trashRetentionDays, 7);
  assert.ok(textOf(render()).includes('已清理 1 条过期会话日志'));
});


test('a loaded session explains the restart path instead of only disabling delete', async () => {
  const loaded = {
    ...ITEM,
    loaded: true,
    capabilities: {
      unarchive: true,
      hide: { code: 'restart-required', reason: '会话仍由当前 DSH 进程加载' },
      purge: { code: 'restart-required', reason: '会话仍由当前 DSH 进程加载' },
    },
  };
  const render = await pageRenderer(pageValues({ 1: [loaded] }), { fetch: (url, options) => {
    if (url.endsWith('/diagnose')) return response({ items: [{ id: loaded.id, state: 'loaded', loaded: true, running: false, activities: [] }] });
    throw new Error(url);
  } });
  const tree = render();
  const row = listRows(tree)[0];
  assert.ok(textOf(row).includes('需重启 DSH'));
  buttonNamed(row, '处理').props.onClick(event());
  await tick();
  const guide = findByClass(render(), 'am-guide-modal');
  assert.ok(textOf(guide).includes('当前 DSH 已加载该会话'));
  assert.ok(textOf(guide).includes('Cmd+Q'));
  assert.equal(buttonNamed(guide, '继续删除'), undefined);
  assert.ok(buttonNamed(guide, '记录，稍后继续'));
});

test('an activity-blocked session still offers the guide', async () => {
  const busy = {
    ...ITEM,
    running: false,
    capabilities: {
      unarchive: true,
      hide: { code: 'occupied', reason: '会话仍有宿主活动' },
      purge: { code: 'occupied', reason: '会话仍有宿主活动' },
    },
  };
  const render = await pageRenderer(pageValues({ 1: [busy] }), { fetch: (url) => {
    if (url.endsWith('/diagnose')) return response({ items: [{ id: busy.id, state: 'activity', loaded: false, running: false, activities: [{ kind: 'job', items: ['同步任务'] }] }] });
    throw new Error(url);
  } });
  const row = listRows(render())[0];
  assert.ok(textOf(row).includes('宿主占用中'));
  buttonNamed(row, '处理').props.onClick(event());
  await tick();
  const guide = findByClass(render(), 'am-guide-modal');
  assert.ok(textOf(guide).includes('同步任务'));
  assert.ok(textOf(guide).includes('等待或结束上方列出的活动任务'));
  assert.equal(textOf(guide).includes('Cmd+Q'), false, 'activity alone does not prescribe a restart');
  assert.equal(buttonNamed(guide, '继续删除'), undefined);
});

test('a loaded unfinished removed session still offers the guide', async () => {
  const entry = {
    ...REMOVED,
    loaded: true,
    capabilities: {
      restore: { code: 'restart-required', reason: '加载中' },
      discard: { code: 'restart-required', reason: '加载中' },
      repair: { code: 'restart-required', reason: '加载中' },
    },
  };
  const render = await pageRenderer(pageValues({ 0: 'removed', 2: [entry] }));
  const row = listRows(render())[0];
  assert.ok(textOf(row).includes('需重启 DSH'));
  assert.notEqual(buttonNamed(row, '处理'), undefined);
});

test('an activity-blocked unfinished removed session still offers the guide', async () => {
  const entry = {
    ...REMOVED,
    capabilities: {
      restore: { code: 'occupied', reason: '会话仍有宿主活动' },
      discard: { code: 'occupied', reason: '会话仍有宿主活动' },
      repair: { code: 'occupied', reason: '会话仍有宿主活动' },
    },
  };
  const render = await pageRenderer(pageValues({ 0: 'removed', 2: [entry] }));
  const row = listRows(render())[0];
  assert.ok(textOf(row).includes('宿主占用中'));
  assert.notEqual(buttonNamed(row, '处理'), undefined);
});

test('an unfinished archived session links to Recently Deleted', async () => {
  const pending = {
    ...ITEM,
    capabilities: {
      unarchive: true,
      hide: { code: 'repair-required', reason: '上次操作尚未完成' },
      purge: { code: 'repair-required', reason: '上次操作尚未完成' },
    },
  };
  const render = await pageRenderer(pageValues({ 1: [pending] }));
  const row = listRows(render())[0];
  assert.notEqual(buttonNamed(row, '查看最近删除'), undefined);
});

test('guide continues to the normal preview only after the lock is free', async () => {
  const loaded = {
    ...ITEM,
    loaded: true,
    capabilities: { unarchive: true, hide: { code: 'restart-required', reason: '加载中' }, purge: { code: 'restart-required', reason: '加载中' } },
  };
  const render = await pageRenderer(pageValues({ 1: [loaded] }), { fetch: (url) => {
    if (url.endsWith('/diagnose')) return response({ items: [{ id: loaded.id, state: 'free', loaded: false, running: false, activities: [] }] });
    if (url.endsWith('/preview')) return response(preview('purge', [loaded]));
    throw new Error(url);
  } });
  buttonNamed(listRows(render())[0], '处理').props.onClick(event());
  await tick();
  let guide = findByClass(render(), 'am-guide-modal');
  const recheck = buttonNamed(guide, '重新检测');
  recheck.props.onClick(event());
  await tick();
  guide = findByClass(render(), 'am-guide-modal');
  assert.ok(textOf(guide).includes('写入锁已释放'));
  buttonNamed(guide, '继续删除').props.onClick(event());
  await tick();
  const modal = findByClass(render(), 'am-modal');
  assert.ok(textOf(modal).includes('彻底删除 1 条'));
});

test('the pending banner rechecks before resuming the normal preview and confirmation', async () => {
  const pending = [{ id: ITEM.id, scope: 'archived', title: ITEM.title, at: Date.now(), lastCode: 'restart-required' }];
  const calls = [];
  let state = 'loaded';
  const render = await pageRenderer(pageValues({ 1: [ITEM], 27: pending }), { fetch: (url, options) => {
    calls.push({ url, body: options.body && JSON.parse(options.body) });
    if (url.endsWith('/diagnose')) return response({ items: [{ id: ITEM.id, state, loaded: state === 'loaded', running: false, activities: [] }] });
    if (url.endsWith('/preview')) return response(preview('purge', [ITEM]));
    throw new Error(url);
  } });
  const tree = render();
  assert.ok(textOf(tree).includes('有 1 个会话待彻底删除'));
  buttonNamed(tree, '重新检测 1 个已归档会话').props.onClick(event());
  await tick();
  let guide = findByClass(render(), 'am-guide-modal');
  assert.ok(textOf(guide).includes('当前 DSH 已加载该会话'));
  assert.equal(calls.some((call) => call.url.endsWith('/preview')), false, 'a pending reminder cannot bypass diagnosis');
  state = 'free';
  buttonNamed(guide, '重新检测').props.onClick(event());
  await tick();
  guide = findByClass(render(), 'am-guide-modal');
  buttonNamed(guide, '继续删除').props.onClick(event());
  await tick();
  const modal = findByClass(render(), 'am-modal');
  assert.ok(textOf(modal).includes('彻底删除 1 条'));
  assert.deepEqual(calls.map((call) => call.url.split('/').pop()), ['diagnose', 'diagnose', 'preview']);
});

test('the pending banner preserves Recently Deleted identity during diagnosis', async () => {
  const entry = { id: REMOVED.id, scope: 'removed', batch: REMOVED.batch, title: REMOVED.title, at: Date.now(), lastCode: 'occupied' };
  const calls = [];
  let state = 'loaded';
  const render = await pageRenderer(pageValues({ 0: 'removed', 2: [REMOVED], 27: [entry] }), { fetch: (url, options) => {
    const body = options.body && JSON.parse(options.body);
    calls.push({ url, body });
    if (url.endsWith('/diagnose')) return response({ items: [{ id: REMOVED.id, state, loaded: state === 'loaded', running: false, activities: [] }] });
    if (url.endsWith('/preview')) return response(preview('discard', [REMOVED]));
    throw new Error(url);
  } });
  buttonNamed(render(), '重新检测 1 个最近删除会话').props.onClick(event());
  await tick();
  assert.equal(calls[0].url, '/archived-manager/diagnose');
  assert.deepEqual(calls[0].body, { items: [{ id: REMOVED.id, batch: REMOVED.batch }] });
  assert.ok(textOf(findByClass(render(), 'am-guide-modal')).includes(REMOVED.title));
  state = 'free';
  buttonNamed(findByClass(render(), 'am-guide-modal'), '重新检测').props.onClick(event());
  await tick();
  buttonNamed(findByClass(render(), 'am-guide-modal'), '继续删除').props.onClick(event());
  await tick();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].body, { action: 'discard', items: [{ id: REMOVED.id, batch: REMOVED.batch }] });
  assert.ok(textOf(findByClass(render(), 'am-modal')).includes('彻底删除 1 条'));
});

test('pending continuation caps each recheck batch at 200 entries', async () => {
  const pending = Array.from({ length: 201 }, (_, index) => ({ id: 'pending-' + index, scope: 'archived', title: '待删 ' + index, at: index }));
  const requests = [];
  const render = await pageRenderer(pageValues({ 27: pending }), { fetch: (url, options) => {
    const body = options.body && JSON.parse(options.body);
    if (url.endsWith('/diagnose')) {
      requests.push(body);
      return response({ items: body.items.map((item) => ({ ...item, state: 'loaded', loaded: true, running: false, activities: [] })) });
    }
    throw new Error(url);
  } });
  const tree = render();
  assert.ok(textOf(tree).includes('每批最多 200 条'));
  buttonNamed(tree, '重新检测本批 200 个已归档会话（剩余 1）').props.onClick(event());
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].items.length, 200);
  assert.equal(requests[0].items.at(-1).id, 'pending-199');
});

test('an incomplete diagnosis never exposes continue deletion', async () => {
  const entries = [ITEM, { ...ITEM, id: 'session-two', title: '第二个会话' }];
  const render = await pageRenderer(pageValues({
    29: { token: 'incomplete', kind: 'purge', entries, diagnosis: [{ id: ITEM.id, state: 'free', loaded: false, running: false, activities: [] }], loading: false, error: null },
  }));
  const guide = findByClass(render(), 'am-guide-modal');
  assert.equal(buttonNamed(guide, '继续删除'), undefined);
  assert.ok(textOf(guide).includes('当前状态无法完整确认'));
});

test('the guide reports combined loaded and external lock conditions', async () => {
  const diagnosis = [{
    id: ITEM.id, state: 'loaded', loaded: true, running: false, activities: [],
    lock: { state: 'busy' }, holder: { name: 'DSH Helper', pid: 4242, self: false },
  }];
  const render = await pageRenderer(pageValues({
    29: { token: 'combined', kind: 'purge', entries: [ITEM], diagnosis, loading: false, error: null },
  }));
  const text = textOf(findByClass(render(), 'am-guide-modal'));
  assert.ok(text.includes('当前 DSH 已加载该会话'));
  assert.ok(text.includes('DSH Helper'));
  assert.ok(text.includes('Cmd+Q'));
  assert.ok(text.includes('不要手动删除 session.lock'));
});

test('status polling sleeps while hidden, coalesces focus and preserves unchanged state', async () => {
  const listeners = new Map(), timers = new Map();
  let requests = 0, finish;
  const events = {
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name) => listeners.delete(name),
  };
  const render = await pageRenderer(pageValues({}), {
    document: { ...events, visibilityState: 'hidden' }, window: events,
    setInterval: (fn, ms) => { timers.set(ms, fn); return ms; },
    clearInterval: (id) => timers.delete(id),
    fetch: (url) => {
      if (url.endsWith('/status')) {
        requests++;
        return new Promise((resolve) => { finish = () => resolve(response({ busy: false, job: null })); });
      }
      if (url.endsWith('/list')) return response({ items: [], removed: [] });
      return response({});
    },
  });
  render();
  const cleanups = render.effects.filter(({ deps }) => !deps.length).map(({ fn }) => fn()).filter(Boolean);
  assert.equal(requests, 0);
  assert.equal(timers.has(5000), false);
  render.document.visibilityState = 'visible';
  listeners.get('visibilitychange')();
  listeners.get('focus')();
  timers.get(5000)();
  assert.equal(requests, 1);
  finish(); await tick();
  const first = render.state[19];
  timers.get(5000)();
  finish(); await tick();
  assert.equal(render.state[19], first);
  render.document.visibilityState = 'hidden';
  listeners.get('visibilitychange')();
  assert.equal(timers.has(5000), false);
  listeners.get('focus')();
  assert.equal(requests, 2);
  for (const cleanup of cleanups) cleanup();
  assert.equal(listeners.size, 0);
});

test('a warning-only pending banner clears when its snapshot becomes unavailable', async () => {
  let readable = true;
  const render = await pageRenderer(pageValues({}), {
    fetch: (url) => {
      if (url.endsWith('/list')) return response({ items: [], removed: [] });
      if (url.endsWith('/pending')) {
        if (!readable) return Promise.reject(new Error('unavailable'));
        return response({ items: [], warning: '请核对待删记录' });
      }
      return response({ settings: { trashRetentionDays: 0 } });
    },
  });
  for (const available of [true, false]) {
    readable = available;
    findByClass(render(), 'am-refresh').props.onClick(event());
    await tick();
    const banner = findByClass(render(), 'am-pending-banner');
    assert.equal(Boolean(banner), available);
    if (available) assert.ok(textOf(banner).includes('请核对待删记录'));
  }
});

test('renders with the DSH 0.3 standard slot props: useTheme takes a selector', async () => {
  const react = makeReact(pageValues({}));
  const client = await loadClient(react, 'zh-CN');
  let component;
  client.apply({
    inject(names, callback) {
      callback({
        slots: {
          inject(name, factory) { factory(); },
          register(spec, rendered) { component = rendered; return () => {}; },
        },
      });
    },
  });
  react.reset();
  const selectors = [];
  // DSH 0.3.x: every Slot component receives a required useTheme(selector, isEqual?)
  // standard prop. A no-argument call throws inside render and leaves the settings
  // pane blank (the regression this test guards).
  const props = {
    useTheme(selector, isEqual) {
      assert.equal(typeof selector, 'function', 'useTheme must be called with a selector');
      selectors.push(selector);
      const snapshot = { active: { colorScheme: 'dark' }, tokens: {} };
      assert.equal(typeof snapshot, 'object');
      return selector(snapshot, isEqual);
    },
  };
  const tree = component(props);
  assert.notEqual(tree, null, 'the page must render a tree, not null');
  assert.equal(selectors.length, 1, 'useTheme is called exactly once per render');
  assert.equal(selectors[0]({ active: { colorScheme: 'dark' }, preference: 'system' }), 'dark', 'the selector reads active.colorScheme');
  assert.equal(findByClass(tree, 'am-page').props['data-am-color-scheme'], 'dark', 'the selected colour scheme labels the page root');
  assert.match(textOf(tree), /会话管理|已归档|搜索|刷新/);
});

// ---------------------------------------------------------------------------
// F3 fixes: retained worktree warnings (AC-01), host Session-list refresh
// (AC-02), update modal/state machine (AC-03/05/06), locale/error coverage
// (AC-07/08/09), stale/notice/disabled/refusal/batch fixes (AC-11/12/14/16/17).
// ---------------------------------------------------------------------------

test('retained worktree checkouts are surfaced in the row, details, confirmation and guide', async () => {
  const checkout = '/tmp/retained-worktree';
  const treeItem = { ...ITEM, worktree: { retained: true, paths: [checkout], cleanup: 'retained' } };
  const render = await pageRenderer(pageValues({ 1: [treeItem] }));
  const row = listRows(render())[0];
  assert.ok(textOf(row).includes('保留 worktree'));
  assert.ok(findAll(row, (node) => node.props && typeof node.props.title === 'string' && node.props.title.includes(checkout)).length >= 1);
  buttonNamed(row, treeItem.title).props.onClick(event());
  const details = findByClass(render(), 'am-info-modal');
  assert.ok(textOf(details).includes('此会话保留了 worktree 检出，本插件不会删除它。'));
  assert.ok(textOf(details).includes(checkout));

  const confirmation = await renderPage(pageValues({ 1: [treeItem], 6: preview('purge', [treeItem]) }));
  const confirmText = textOf(findByClass(confirmation, 'am-modal'));
  assert.ok(confirmText.includes('此会话保留了 worktree 检出，本插件不会删除它。'));
  assert.ok(confirmText.includes(checkout));

  const blocked = { ...treeItem, capabilities: { unarchive: true, hide: { code: 'restart-required', reason: '加载中' }, purge: { code: 'restart-required', reason: '加载中' } } };
  const guideRender = await pageRenderer(pageValues({ 1: [blocked] }), { fetch: (url) => {
    if (url.endsWith('/diagnose')) return response({ items: [{ id: blocked.id, state: 'loaded', loaded: true, running: false, activities: [], worktree: { retained: true, paths: [checkout] } }] });
    return Promise.reject(new Error(url));
  } });
  buttonNamed(listRows(guideRender())[0], '处理').props.onClick(event());
  await tick();
  const guideText = textOf(findByClass(guideRender(), 'am-guide-modal'));
  assert.ok(guideText.includes('此会话保留了 worktree 检出，本插件不会删除它。'));
  assert.ok(guideText.includes(checkout));

  const english = await pageRenderer(pageValues({ 1: [treeItem] }), { locale: 'en', navigator: 'en-US' });
  const englishRow = listRows(english())[0];
  assert.ok(textOf(englishRow).includes('Retained worktree'));
  buttonNamed(englishRow, treeItem.title).props.onClick(event());
  const englishDetails = textOf(findByClass(english(), 'am-info-modal'));
  assert.ok(englishDetails.includes('This session has a retained Git worktree checkout; this plugin never deletes it.'));
  assert.ok(englishDetails.includes(checkout));
});

test('unarchive, restore and repair refresh the DSH Session list best-effort', async () => {
  const baseFetch = (handlers) => (url, options) => {
    for (const [suffix, handler] of handlers) {
      if (url.endsWith(suffix)) return handler(url, options);
    }
    return Promise.reject(new Error(url));
  };
  const quiet = [
    ['/list', () => response({ items: [], removed: [], removedWarnings: [] })],
    ['/settings', () => response({ settings: { trashRetentionDays: 0 } })],
    ['/pending', () => response({ items: [] })],
  ];

  // Unarchive (one-click path) via ctx.sessions.
  const unarchiveRefresh = [];
  const unarchive = await pageRenderer(pageValues({ 1: [ITEM] }), {
    sessions: { refresh() { unarchiveRefresh.push('called'); return Promise.resolve(); } },
    fetch: baseFetch([['/unarchive', () => response({ ok: true, results: [{ id: ITEM.id, ok: true, action: 'unarchive' }] })], ...quiet]),
  });
  buttonNamed(listRows(unarchive())[0], '取消归档').props.onClick(event());
  await tick();
  await tick();
  assert.equal(unarchiveRefresh.length, 1, 'unarchive refreshes the DSH Session list');
  assert.equal(unarchive.state[8].text, '已回到侧栏 1 条');

  // Restore via a context that only exposes ctx.get('sessions').
  const restoreRefresh = [];
  const restore = await pageRenderer(pageValues({ 0: 'removed', 2: [REMOVED] }), {
    get: (name) => name === 'sessions' ? { refresh() { restoreRefresh.push('called'); return Promise.resolve(); } } : undefined,
    fetch: baseFetch([
      ['/preview', () => response({ targets: [{ id: REMOVED.id, batch: REMOVED.batch, title: REMOVED.title, bytes: REMOVED.bytes }], blocked: [], previewToken: 'restore-preview' })],
      ['/restore', () => response({ ok: true, results: [{ id: REMOVED.id, batch: REMOVED.batch, ok: true, action: 'restore', workspaceAttached: true }] })],
      ...quiet,
    ]),
  });
  buttonNamed(listRows(restore())[0], '恢复到侧栏').props.onClick(event());
  await tick();
  await tick();
  assert.equal(restoreRefresh.length, 1, 'restore refreshes the DSH Session list through ctx.get');
  assert.ok(restore.state[8].text.includes('已恢复 1 条会话日志'));

  // Repair of an unfinished removed entry.
  const repairItem = { ...REMOVED, capabilities: { restore: true, discard: true, repair: true } };
  const repairRefresh = [];
  const repair = await pageRenderer(pageValues({ 0: 'removed', 2: [repairItem] }), {
    sessions: { refresh() { repairRefresh.push('called'); return Promise.resolve(); } },
    fetch: baseFetch([
      ['/repair', () => response({ ok: true, results: [{ id: REMOVED.id, batch: REMOVED.batch, ok: true, action: 'repair' }] })],
      ...quiet,
    ]),
  });
  buttonNamed(listRows(repair())[0], '核对并继续').props.onClick(event());
  await tick();
  await tick();
  assert.equal(repairRefresh.length, 1, 'repair refreshes the DSH Session list');

  // A failed refresh must never fail the already-successful file operation.
  const failing = await pageRenderer(pageValues({ 1: [ITEM] }), {
    sessions: { refresh() { return Promise.reject(new Error('offline')); } },
    fetch: baseFetch([['/unarchive', () => response({ ok: true, results: [{ id: ITEM.id, ok: true, action: 'unarchive' }] })], ...quiet]),
  });
  buttonNamed(listRows(failing())[0], '取消归档').props.onClick(event());
  await tick();
  await tick();
  assert.equal(failing.state[8].text, '已回到侧栏 1 条');
  assert.equal(failing.state[4], null);

  // hide/purge do not add a full list pull; the host removed event covers them.
  const hideRefresh = [];
  const hide = await pageRenderer(pageValues({ 1: [ITEM] }), {
    sessions: { refresh() { hideRefresh.push('called'); return Promise.resolve(); } },
    fetch: baseFetch([
      ['/preview', () => response({ targets: [{ id: ITEM.id, bytes: ITEM.sizeBytes }], blocked: [], previewToken: 'hide-preview' })],
      ['/hide', () => response({ ok: true, results: [{ id: ITEM.id, ok: true, action: 'hide' }] })],
      ...quiet,
    ]),
  });
  buttonNamed(listRows(hide())[0], '移到最近删除').props.onClick(event());
  await tick();
  await tick();
  assert.equal(hideRefresh.length, 0);
});

const updateJob = (phase, extra = {}) => ({
  id: 'job-1', phase, busy: false, targetVersion: '0.5.1', previousVersion: '0.5.0',
  previousKind: 'release', targetUrl: 'https://example.test/target.tgz', recoveryUrl: 'https://example.test/prev.tgz',
  installed: true, installedVersion: '0.5.0', installationKnown: true, canRetry: false, canRestore: false, ...extra,
});
const updateSnapshotFor = (job) => ({
  runtimeVersion: '0.5.0', installedVersion: '0.5.0', sourceKind: 'release', busy: false, canUpdate: true,
  release: { id: 17, version: '0.5.1' }, relation: 'newer', job,
});
const updateConfirmFor = (job, step, extra = {}) => ({
  job, confirmation: step === 'confirm' ? { targetVersion: '0.5.1', previousVersion: '0.5.0', previousKind: 'release', warnings: [] } : null,
  token: step === 'confirm' ? 'a'.repeat(48) : null, step, reconnect: false, error: '', ...extra,
});
const keyEvent = (key) => {
  const result = { key, prevented: false, stopped: false, preventDefault() { result.prevented = true; }, stopPropagation() { result.stopped = true; } };
  return result;
};

test('the update confirmation is a modal: focus starts on Cancel, Escape closes it before Settings and background rows are locked', async () => {
  const job = updateJob('prepared');
  const keydown = [];
  const detached = [];
  const windowMock = {
    addEventListener(name, listener) { if (name === 'keydown') keydown.push(listener); },
    removeEventListener(name, listener) { if (name === 'keydown') detached.push(listener); },
  };
  const documentMock = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', activeElement: null };
  const render = await pageRenderer(pageValues({
    1: [ITEM], 19: updateSnapshotFor(job), 31: updateConfirmFor(job, 'confirm'),
  }), {
    window: windowMock, document: documentMock,
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
  });
  let tree = render();
  const dialog = findByClass(tree, 'am-update-modal');
  assert.notEqual(dialog, undefined);
  assert.equal(findByClass(tree, 'am-workbench').props['aria-hidden'], 'true');
  assert.equal(findByClass(tree, 'am-head').props['aria-hidden'], 'true');
  assert.equal(buttonNamed(dialog, '开始更新').props.disabled, false);
  assert.equal(buttonNamed(listRows(tree)[0], '彻底删除').props.disabled, true, 'background row actions are locked');
  assert.equal(buttonNamed(listRows(tree)[0], '取消归档').props.disabled, true);
  const cancel = buttonNamed(dialog, '取消');
  let focused = null;
  cancel.props.ref.current = { isConnected: true, disabled: false, focus() { focused = 'cancel'; } };
  const dialogEffect = render.effects.findLast((entry) => entry.deps[0] === true && entry.deps[1] === false);
  const cleanup = dialogEffect.fn();
  assert.equal(focused, 'cancel', 'initial focus lands on the default-safe Cancel button');
  assert.equal(keydown.length, 1);
  const escape = keyEvent('Escape');
  keydown[0](escape);
  assert.equal(escape.stopped, true, 'Escape must not reach the enclosing DSH Settings modal');
  assert.equal(escape.prevented, true);
  assert.equal(render.state[31], null, 'Escape cancels the prepared update confirmation');
  cleanup();
  assert.equal(detached.length, 1);

  // While a job is actively installing, Escape must not dismiss the modal or
  // bubble to Settings; Close remains an explicit dismiss.
  const installing = updateJob('installing', { busy: true });
  const activeKeydown = [];
  const activeRender = await pageRenderer(pageValues({
    1: [ITEM], 19: updateSnapshotFor(installing), 31: updateConfirmFor(installing, 'progress', { token: null }),
  }), {
    window: { addEventListener(name, listener) { if (name === 'keydown') activeKeydown.push(listener); }, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', activeElement: null },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
  });
  const activeTree = activeRender();
  const activeDialog = findByClass(activeTree, 'am-update-modal');
  const activeEffect = activeRender.effects.findLast((entry) => entry.deps[0] === true && entry.deps[1] === false);
  const stopActive = activeEffect.fn();
  const activeEscape = keyEvent('Escape');
  activeKeydown[0](activeEscape);
  assert.equal(activeEscape.stopped, true);
  assert.notEqual(activeRender.state[31], null, 'an active installation keeps its progress card open on Escape');
  assert.equal(buttonNamed(activeDialog, '关闭').props.disabled, false);
  stopActive();
});

test('a refused update start keeps its confirmation token usable for an immediate retry', async () => {
  const prepared = updateJob('prepared');
  const installing = updateJob('installing', { busy: true });
  const starts = [];
  const render = await pageRenderer(pageValues({
    1: [ITEM], 19: updateSnapshotFor(prepared), 31: updateConfirmFor(prepared, 'confirm'),
  }), {
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', activeElement: null },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    fetch: (url, options) => {
      if (url.endsWith('/update/start')) {
        starts.push(JSON.parse(options.body));
        if (starts.length === 1) return response({ ok: false, code: 'installation-changed', error: '当前安装已变化，请重新检查更新。' }, 409);
        return response({ ok: true, job: installing }, 202);
      }
      return Promise.reject(new Error(url));
    },
  });
  let dialog = findByClass(render(), 'am-update-modal');
  buttonNamed(dialog, '开始更新').props.onClick(event());
  await tick();
  assert.equal(starts.length, 1);
  assert.equal(render.state[31].token, 'a'.repeat(48), 'retryable refusal keeps the confirmation token');
  assert.equal(render.state[31].step, 'confirm');
  assert.ok(render.state[31].error.includes('当前安装已变化'));
  dialog = findByClass(render(), 'am-update-modal');
  assert.ok(textOf(dialog).includes('当前安装已变化'));
  assert.equal(buttonNamed(dialog, '开始更新').props.disabled, false);
  buttonNamed(dialog, '开始更新').props.onClick(event());
  await tick();
  assert.equal(starts.length, 2);
  assert.equal(starts[1].confirmToken, 'a'.repeat(48), 'the retry reuses the same one-time token');
  assert.equal(render.state[31].step, 'progress');
  assert.equal(render.state[31].token, null);
  assert.equal(render.state[31].job.phase, 'installing');
  assert.ok(textOf(findByClass(render(), 'am-update-modal')).includes('正在安装目标版本'));
});

test('a stale error from a lost start response clears once the status poll sees the job running', async () => {
  const prepared = updateJob('prepared');
  const installing = updateJob('installing', { busy: true });
  const render = await pageRenderer(pageValues({
    1: [ITEM], 19: updateSnapshotFor(prepared),
    31: updateConfirmFor(prepared, 'progress', { token: null, error: 'connection lost' }),
  }), {
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', activeElement: null },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    fetch: (url) => {
      if (url.endsWith('/update/status')) return response({ ok: true, runtimeVersion: '0.5.0', installedVersion: '0.5.1', sourceKind: 'release', busy: true, canUpdate: true, job: installing });
      if (url.endsWith('/list')) return response({ items: [ITEM], removed: [], removedWarnings: [] });
      if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
      if (url.endsWith('/pending')) return response({ items: [] });
      return Promise.reject(new Error(url));
    },
  });
  assert.ok(textOf(findByClass(render(), 'am-update-modal')).includes('connection lost'));
  for (const effect of render.effects.filter((entry) => !entry.deps.length)) effect.fn();
  await tick();
  await tick();
  assert.equal(render.state[31].job.phase, 'installing');
  assert.equal(render.state[31].error, '', 'the stale error clears when the poll reports progress');
  const text = textOf(findByClass(render(), 'am-update-modal'));
  assert.ok(text.includes('正在安装目标版本'));
  assert.equal(text.includes('connection lost'), false);
});

test('a stale prepared status response cannot regress an already accepted update job', async () => {
  const installing = updateJob('installing', { busy: true });
  const prepared = updateJob('prepared');
  const render = await pageRenderer(pageValues({
    1: [ITEM], 19: updateSnapshotFor(installing), 31: updateConfirmFor(installing, 'progress', { token: null }),
  }), {
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', activeElement: null },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    fetch: (url) => {
      if (url.endsWith('/update/status')) return response({ ok: true, runtimeVersion: '0.5.0', installedVersion: '0.5.1', sourceKind: 'release', busy: false, canUpdate: true, job: prepared });
      if (url.endsWith('/list')) return response({ items: [ITEM], removed: [], removedWarnings: [] });
      if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
      if (url.endsWith('/pending')) return response({ items: [] });
      return Promise.reject(new Error(url));
    },
  });
  render();
  for (const effect of render.effects.filter((entry) => !entry.deps.length)) effect.fn();
  await tick();
  await tick();
  assert.equal(render.state[31].job.phase, 'installing', 'the progress card keeps the accepted job');
  assert.equal(render.state[19].job.phase, 'installing', 'the version snapshot also keeps the accepted job');
  assert.ok(textOf(findByClass(render(), 'am-update-modal')).includes('正在安装目标版本'));
});

test('terminal update jobs do not reopen a modal on mount, while an active job still resumes', async () => {
  const done = updateJob('installed');
  const terminalRender = await pageRenderer(pageValues({ 1: [ITEM], 19: updateSnapshotFor(done) }));
  terminalRender();
  const resumeEffect = (render) => render.effects.find((entry) => Array.isArray(entry.deps) && entry.deps.length === 2
    && typeof entry.deps[0] === 'string' && typeof entry.deps[1] === 'string');
  resumeEffect(terminalRender).fn();
  assert.equal(findByClass(terminalRender(), 'am-update-modal'), undefined, 'a completed persisted job stays in the version panel');

  const active = updateJob('installing', { busy: true });
  const activeRender = await pageRenderer(pageValues({ 1: [ITEM], 19: updateSnapshotFor(active) }));
  activeRender();
  resumeEffect(activeRender).fn();
  assert.notEqual(findByClass(activeRender(), 'am-update-modal'), undefined, 'an active job still resumes after reload');
});

test('the fast update poll restarts for a retry started inside an already-open settled dialog', async () => {
  const failed = updateJob('failed', { error: 'previous failed', canRetry: true });
  const installing = updateJob('installing', { busy: true, error: null });
  const timers = [];
  let statusCalls = 0;
  const render = await pageRenderer(pageValues({
    1: [ITEM], 19: updateSnapshotFor(failed), 31: updateConfirmFor(failed, 'progress', { token: null }),
  }), {
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', activeElement: null },
    setInterval: () => 1, clearInterval() {},
    setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout() {},
    fetch: (url) => {
      if (url.endsWith('/update/status')) {
        statusCalls += 1;
        return response({ ok: true, runtimeVersion: '0.5.0', installedVersion: '0.5.0', sourceKind: 'release', busy: false, canUpdate: true, job: failed });
      }
      if (url.endsWith('/update/action')) return response({ ok: true, job: installing }, 202);
      return Promise.reject(new Error(url));
    },
  });
  render();
  const pollEffect = render.effects.find((entry) => Array.isArray(entry.deps) && entry.deps[0] === true && entry.deps[1] === 'progress');
  const stopPoll = pollEffect.fn();
  assert.equal(timers.length, 1, 'the open progress card starts a fast poll');
  timers[0]();
  await tick();
  await tick();
  assert.equal(statusCalls, 1);
  assert.equal(timers.length, 1, 'a terminal status retires the fast poll');
  buttonNamed(findByClass(render(), 'am-update-modal'), '重试目标版本').props.onClick(event());
  await tick();
  assert.equal(render.state[31].job.phase, 'installing');
  render();
  const restarted = render.effects.find((entry) => Array.isArray(entry.deps) && entry.deps[0] === true && entry.deps[1] === 'progress'
    && entry.deps[3] === 'installing');
  assert.notEqual(restarted, undefined, 'the poll effect is re-keyed by job phase so retry resumes fast polling');
  restarted.fn();
  assert.equal(timers.length, 2);
  stopPoll();
});

test('every error code declared by the host contract has zh/en copy', async () => {
  const render = await pageRenderer(pageValues({}), { locale: 'zh' });
  const dictionaries = render.dictionaries.archivedManager;
  assert.ok(dictionaries.zh && dictionaries.en);
  for (const [code, entry] of Object.entries(CODES)) {
    assert.ok(Object.prototype.hasOwnProperty.call(dictionaries.zh, entry.i18n), `${code}: ${entry.i18n} missing in zh`);
    assert.ok(Object.prototype.hasOwnProperty.call(dictionaries.en, entry.i18n), `${code}: ${entry.i18n} missing in en`);
  }
  assert.deepEqual(Object.keys(dictionaries.zh).sort(), Object.keys(dictionaries.en).sort(), 'zh/en dictionaries stay key-aligned');
});

test('English UI localizes mapped errors, filters mixed-language update warnings and hides untranslated host details', async () => {
  // Mapped error code with a Chinese host reason: English copy wins.
  const blocked = {
    ...ITEM,
    capabilities: {
      unarchive: true,
      hide: { code: 'protected-content', reason: '日志目录包含独立文件' },
      purge: { code: 'protected-content', reason: '日志目录包含独立文件' },
    },
  };
  const errorRender = await pageRenderer(pageValues({ 1: [blocked] }), { locale: 'en', navigator: 'en-US' });
  buttonNamed(listRows(errorRender())[0], blocked.title).props.onClick(event());
  const details = textOf(findByClass(errorRender(), 'am-info-modal'));
  assert.ok(details.includes('Protected content was found and left untouched'));
  assert.equal(/日志目录包含独立文件|已有未完成操作/.test(details), false);
  const confirmRender = await pageRenderer(pageValues({
    1: [ITEM],
    6: preview('purge', [ITEM], { blocked: [{ id: ITEM.id, code: 'repair-required', reason: '已有未完成操作，请在隔离区处理' }] }),
  }), { locale: 'en', navigator: 'en-US' });
  const confirmText = textOf(findByClass(confirmRender(), 'am-modal'));
  assert.ok(confirmText.includes('An unfinished operation needs review in Recently Deleted'));
  assert.equal(confirmText.includes('已有未完成操作'), false);

  // Update confirmation: known server warnings are replaced by localized copy;
  // an unknown Chinese host warning is omitted in English rather than mixed in.
  const prepared = updateJob('prepared');
  const confirmation = {
    targetVersion: '0.5.1', previousVersion: '0.5.0', previousKind: 'release',
    warnings: [
      '更新过程中请保持 DSH 运行。关闭页面不会取消已经开始的安装。',
      '安装后可能需要重启 DSH。',
      '未知的宿主中文警告',
    ],
  };
  const updateRender = await pageRenderer(pageValues({
    1: [ITEM], 19: updateSnapshotFor(prepared), 31: updateConfirmFor(prepared, 'confirm', { confirmation }),
  }), { locale: 'en', navigator: 'en-US' });
  const updateText = textOf(findByClass(updateRender(), 'am-update-modal'));
  assert.ok(updateText.includes('DSH may need a restart after the installation.'));
  assert.equal(/更新过程中请保持 DSH 运行|安装后可能需要重启 DSH|未知的宿主中文警告/.test(updateText), false);
  assert.equal(updateText.includes('Keep DSH running during the update.'), true, 'the localized body is present once, not duplicated');

  // Unknown host free-text warning: batch identity is kept and Chinese detail
  // is replaced by the localized host-detail notice in English.
  const warningRender = await pageRenderer(pageValues({ 0: 'removed' }), {
    locale: 'en', navigator: 'en-US',
    fetch: (url) => {
      if (url.endsWith('/list')) return response({ items: [], removed: [], removedWarnings: [{ batch: 'unknown-batch', reason: '无法核对，已保留' }] });
      if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
      if (url.endsWith('/pending')) return response({ items: [] });
      return Promise.reject(new Error(url));
    },
  });
  findByClass(warningRender(), 'am-refresh').props.onClick(event());
  await tick();
  buttonNamed(warningRender(), 'View result').props.onClick(event());
  const warningInfo = textOf(findByClass(warningRender(), 'am-info-modal'));
  assert.ok(warningInfo.includes('unknown-batch'));
  assert.ok(warningInfo.includes('Detailed host information is not available in this language; see the system log.'));
  assert.equal(warningInfo.includes('无法核对，已保留'), false);
});

test('dynamic language switching updates ages, dates, sorting locale and label punctuation', async () => {
  const recent = { ...ITEM, lastUsedAt: Date.now() - 3 * 86400000 };
  const render = await pageRenderer(pageValues({ 1: [recent] }), { locale: 'zh', navigator: 'zh-CN' });
  let tree = render();
  assert.ok(textOf(tree).includes('3 天前'));
  buttonNamed(listRows(tree)[0], recent.title).props.onClick(event());
  let info = textOf(findByClass(render(), 'am-info-modal'));
  assert.ok(info.includes('ID：'));
  assert.match(info, /2026\/\d{2}\/\d{2}/);
  render.state[22] = null; // close the details dialog through state, then switch locale
  render.setLocale('en');
  tree = render();
  assert.ok(textOf(tree).includes('3 days ago'));
  assert.equal(textOf(tree).includes('天前'), false);
  buttonNamed(listRows(tree)[0], recent.title).props.onClick(event());
  info = textOf(findByClass(render(), 'am-info-modal'));
  assert.ok(info.includes('ID: '));
  assert.equal(info.includes('ID：'), false);
  assert.match(info, /\d{1,2}\/\d{1,2}\/2026/);
});

test('remote access shows localized loopback guidance instead of raw loopback only', async () => {
  const render = await pageRenderer(pageValues({ 3: 'ready' }), {
    fetch: (url) => {
      if (url.endsWith('/list')) return response({ ok: false, code: 'origin', error: 'loopback only' }, 403);
      if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
      if (url.endsWith('/pending')) return response({ items: [] });
      return Promise.reject(new Error(url));
    },
  });
  findByClass(render(), 'am-refresh').props.onClick(event());
  await tick();
  const tree = render();
  assert.equal(tree.props['aria-busy'], false);
  const area = textOf(findByClass(tree, 'am-list-area'));
  assert.ok(area.includes('刷新失败'));
  assert.ok(area.includes('本插件只接受本机回环地址的请求'));
  assert.equal(area.includes('loopback only'), false);
});

test('a failed silent refresh with an empty snapshot shows a retryable failure card instead of an empty state', async () => {
  let listCalls = 0;
  const render = await pageRenderer(pageValues({ 3: 'ready' }), {
    fetch: (url) => {
      if (url.endsWith('/list')) {
        listCalls += 1;
        if (listCalls === 1) return response({ items: [], removed: [], removedWarnings: [] });
        if (listCalls === 2) return Promise.reject(new Error('connection lost'));
        return response({ items: [ITEM], removed: [], removedWarnings: [] });
      }
      if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
      if (url.endsWith('/pending')) return response({ items: [] });
      return Promise.reject(new Error(url));
    },
  });
  findByClass(render(), 'am-refresh').props.onClick(event());
  await tick();
  findByClass(render(), 'am-refresh').props.onClick(event());
  await tick();
  await tick();
  let tree = render();
  assert.equal(render.state[3], 'stale');
  const area = textOf(findByClass(tree, 'am-list-area'));
  assert.ok(area.includes('刷新失败'));
  assert.ok(area.includes('connection lost'));
  assert.equal(area.includes('暂无已归档会话'), false, 'a stale empty snapshot must not claim there are no sessions');
  const retry = buttonNamed(findByClass(tree, 'am-list-area'), '重试');
  assert.notEqual(retry, undefined);
  retry.props.onClick(event());
  await tick();
  await tick();
  tree = render();
  assert.equal(render.state[3], 'ready');
  assert.equal(listRows(tree).length, 1);
  assert.ok(textOf(findByClass(tree, 'am-summary')).includes('显示 1 / 1'));
});

test('focus retries a stale list instead of staying permanently locked', async () => {
  let listCalls = 0;
  const focusHandlers = [];
  const render = await pageRenderer(pageValues({ 3: 'ready' }), {
    window: { addEventListener(name, listener) { if (name === 'focus') focusHandlers.push(listener); }, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', activeElement: null },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    fetch: (url) => {
      if (url.endsWith('/list')) {
        listCalls += 1;
        if (listCalls === 1) return response({ items: [], removed: [], removedWarnings: [] });
        if (listCalls === 2) return Promise.reject(new Error('connection lost'));
        return response({ items: [ITEM], removed: [], removedWarnings: [] });
      }
      if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
      if (url.endsWith('/pending')) return response({ items: [] });
      return Promise.reject(new Error(url));
    },
  });
  findByClass(render(), 'am-refresh').props.onClick(event());
  await tick();
  findByClass(render(), 'am-refresh').props.onClick(event());
  await tick();
  await tick();
  render();
  assert.equal(render.state[3], 'stale');
  const background = render.effects.find((entry) => Array.isArray(entry.deps) && entry.deps.length === 3 && typeof entry.deps[2] === 'string');
  assert.notEqual(background, undefined);
  background.fn();
  assert.equal(focusHandlers.length, 1);
  focusHandlers[0]();
  await tick();
  await tick();
  const tree = render();
  assert.equal(render.state[3], 'ready', 'focus re-pulls a stale list');
  assert.equal(listRows(tree).length, 1);
});

test('a pruned-selection notice is cleared and no longer masks the next action result', async () => {
  const other = { ...ITEM, id: 'session-cccccccc-cccc-4ccc-8ccc-cccccccccccc', title: '另一个会话' };
  const render = await pageRenderer(pageValues({ 1: [ITEM, other], 5: [ITEM.id, other.id], 10: '测试' }), {
    fetch: (url) => {
      if (url.endsWith('/unarchive')) return response({ ok: true, results: [{ id: ITEM.id, ok: true, action: 'unarchive' }] });
      if (url.endsWith('/list')) return response({ items: [other], removed: [], removedWarnings: [] });
      if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
      if (url.endsWith('/pending')) return response({ items: [] });
      return Promise.reject(new Error(url));
    },
  });
  render();
  const pruneEffect = render.effects.find((entry) => Array.isArray(entry.deps) && entry.deps.length === 5 && entry.deps[0] === '测试');
  pruneEffect.fn();
  assert.ok(render.state[23].includes('已取消选择 1 条'));
  render();
  selectBatchAction(render, '取消归档 (1)');
  buttonNamed(findByClass(render(), 'am-modal'), '取消归档').props.onClick(event());
  await tick();
  await tick();
  const tree = render();
  assert.equal(render.state[23], '', 'the stale selection notice is cleared by the action');
  assert.ok(textOf(findByClass(tree, 'am-summary')).includes('已回到侧栏 1 条'), 'the action result is visible in the status line');
});

test('the retention dropdown is truly disabled when /settings is unavailable', async () => {
  const render = await pageRenderer(pageValues({ 0: 'removed', 2: [REMOVED], 16: { trashRetentionDays: 0, unavailable: true } }));
  const trigger = findAll(render(), (node) => node.type === 'button' && node.props['aria-label'] === '自动清理')[0];
  assert.notEqual(trigger, undefined);
  assert.equal(textOf(trigger).trim(), '自动清理 · 未提供');
  assert.equal(trigger.props.disabled, true);
  assert.equal(trigger.props['aria-disabled'], true);
  trigger.props.onClick(event());
  assert.equal(findByClass(render(), 'am-select-menu'), undefined, 'a disabled control must not open a menu');
});

test('a deterministic 4xx refusal is reported as not performed rather than unconfirmed', async () => {
  const render = await pageRenderer(pageValues({ 1: [ITEM] }), {
    fetch: (url) => {
      if (url.endsWith('/unarchive')) return response({ ok: false, code: 'invalid', error: 'invalid request' }, 409);
      if (url.endsWith('/list')) return response({ items: [ITEM], removed: [], removedWarnings: [] });
      if (url.endsWith('/settings')) return response({ settings: { trashRetentionDays: 0 } });
      if (url.endsWith('/pending')) return response({ items: [] });
      return Promise.reject(new Error(url));
    },
  });
  buttonNamed(listRows(render())[0], '取消归档').props.onClick(event());
  await tick();
  await tick();
  assert.equal(render.state[15].title, '操作未执行');
  assert.equal(render.state[15].failures[0].title, '操作未执行');
  assert.equal(render.state[15].failures[0].reason, '参数无效');
  const summary = textOf(findByClass(render(), 'am-summary'));
  assert.ok(summary.includes('操作未执行'));
  assert.equal(summary.includes('操作结果未确认'), false);
});

test('unreadable-batch warnings keep their batch identity in the empty-trash confirmation', async () => {
  const render = await pageRenderer(pageValues({ 0: 'removed' }), {
    fetch: (url) => {
      if (url.endsWith('/preview')) return response({
        targets: [], blocked: [{ batch: 'legacy-corrupt', code: 'protected-content', reason: '隔离清单无法读取，内容已保留' }], previewToken: 'global-preview',
      });
      return Promise.reject(new Error(url));
    },
  });
  findByClass(render(), 'am-empty-all').props.onClick(event());
  await tick();
  const text = textOf(findByClass(render(), 'am-modal'));
  assert.ok(text.includes('隔离批次 legacy-corrupt'));
  assert.ok(text.includes('隔离清单无法读取，内容已保留'));
  assert.equal(text.includes('操作失败 ·'), false);
});

test('the guide posts pending records in bounded chunks so long titles cannot exceed the route body limit', async () => {
  const entries = Array.from({ length: 60 }, (_, index) => ({
    id: 'session-' + String(index).padStart(8, '0') + '-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    title: '题'.repeat(300),
  }));
  const diagnosis = entries.map((entry) => ({ id: entry.id, state: 'loaded', loaded: true, running: false,
    activities: [{ kind: '活动', items: ['占'.repeat(200)] }] }));
  const requests = [];
  const stored = [];
  const render = await pageRenderer(pageValues({
    0: 'removed',
    29: { token: 'guide-token', kind: 'purge', entries, diagnosis, loading: false, error: null },
  }), {
    fetch: (url, options) => {
      if (url.endsWith('/pending/add')) {
        const body = JSON.parse(options.body);
        requests.push(body);
        stored.push(...body.items.map((item) => ({ id: item.id, scope: item.scope, title: item.title, at: 1 })));
        return response({ items: stored.slice() });
      }
      return Promise.reject(new Error(url));
    },
  });
  const tree = render();
  assert.ok(textOf(findByClass(tree, 'am-guide-modal')).includes('保存需要保留的内容'));
  assert.equal(/1\. 保存需要保留/.test(textOf(findByClass(tree, 'am-guide-modal'))), false, 'guide steps are not double-numbered');
  buttonNamed(findByClass(tree, 'am-guide-modal'), '记录，稍后继续').props.onClick(event());
  for (let i = 0; i < 12; i += 1) await tick();
  assert.ok(requests.length > 1);
  assert.equal(requests.every((body) => Buffer.byteLength(JSON.stringify(body), 'utf8') <= 60 * 1024), true);
  assert.deepEqual(requests.flatMap((body) => body.items.map((item) => item.id)), entries.map((entry) => entry.id));
  assert.equal(render.state[29], null, 'the guide closes after the journal accepts the chunks');
  assert.equal(render.state[27].length, 60, 'the returned pending view is kept');
});

test('the guide records each actual blocker instead of overwriting every reason with restart-required', async () => {
  const entries = [ITEM, { ...ITEM, id: 'session-loaded', title: '已加载会话' },
    { ...ITEM, id: 'session-external', title: '外部占用会话' },
    { ...ITEM, id: 'session-activity-loaded', title: '活动且已加载会话' },
    { ...ITEM, id: 'session-loaded-external', title: '已加载且外部占用会话' }];
  const diagnosis = [
    { id: ITEM.id, state: 'running', loaded: true, running: true, activities: [] },
    { id: 'session-loaded', state: 'loaded', loaded: true, running: false, activities: [] },
    { id: 'session-external', state: 'external', loaded: false, running: false, activities: [], lock: { state: 'busy' }, holder: { name: 'DSH Helper', pid: 4242, self: false } },
    { id: 'session-activity-loaded', state: 'activity', loaded: true, running: false, activities: [{ kind: '定时任务', items: ['同步'] }] },
    { id: 'session-loaded-external', state: 'loaded', loaded: true, running: false, activities: [], lock: { state: 'busy' }, holder: { name: 'DSH Helper', pid: 4243, self: false } },
  ];
  let posted;
  const render = await pageRenderer(pageValues({
    29: { token: 'reason-token', kind: 'purge', entries, diagnosis, loading: false, error: null },
  }), { fetch: (url, options) => {
    if (url.endsWith('/pending/add')) {
      posted = JSON.parse(options.body);
      return response({ items: posted.items });
    }
    throw new Error(url);
  } });
  buttonNamed(findByClass(render(), 'am-guide-modal'), '记录，稍后继续').props.onClick(event());
  await tick();
  assert.equal(posted.items[0].lastCode, 'occupied');
  assert.ok(posted.items[0].lastReason.includes('会话正在运行'));
  assert.equal(posted.items[1].lastCode, 'restart-required');
  assert.equal(posted.items[2].lastCode, 'occupied');
  assert.ok(posted.items[2].lastReason.includes('DSH Helper'));
  assert.equal(posted.items[3].lastCode, 'occupied');
  assert.ok(posted.items[3].lastReason.includes('定时任务'));
  assert.equal(posted.items[4].lastCode, 'occupied');
  assert.ok(posted.items[4].lastReason.includes('DSH Helper'));
});

test('the guide rejects same-length diagnosis responses with missing or reordered identities', async () => {
  const entries = [ITEM, { ...ITEM, id: 'session-other', title: '另一个会话' }];
  for (const diagnosis of [
    [{ id: ITEM.id, state: 'free' }, { id: ITEM.id, state: 'free' }],
    [{ id: 'session-other', state: 'free' }, { id: ITEM.id, state: 'free' }],
  ]) {
    const render = await pageRenderer(pageValues({
      29: { token: 'identity-token', kind: 'purge', entries, diagnosis, loading: false, error: null },
    }));
    const tree = render();
    assert.ok(textOf(findByClass(tree, 'am-guide-modal')).includes('身份或顺序不一致'));
    assert.equal(buttonNamed(findByClass(tree, 'am-guide-modal'), '继续删除', { optional: true }), undefined);
  }
});

test('a stale entry cannot starve later pending batches and only its exact reminder is forgotten', async () => {
  const pending = Array.from({ length: 201 }, (_, index) => ({ id: 'pending-' + index, scope: 'archived', title: '待删 ' + index, at: index }));
  let posted;
  let confirmation;
  const render = await pageRenderer(pageValues({ 27: pending }), {
    window: { confirm: (text) => { confirmation = text; return true; } },
    fetch: (url, options) => {
      const body = options.body && JSON.parse(options.body);
      if (url.endsWith('/diagnose')) {
        return response({ items: body.items.map((item, index) => ({ id: item.id, state: index === 0 ? 'missing' : 'free' })) });
      }
      if (url.endsWith('/pending/forget')) {
        posted = body;
        return response({ items: pending.slice(1) });
      }
      throw new Error(url);
    },
  });
  buttonNamed(render(), '重新检测本批 200 个已归档会话（剩余 1）').props.onClick(event());
  await tick();
  const modal = findByClass(render(), 'am-guide-modal');
  assert.equal(buttonNamed(modal, '继续删除', { optional: true }), undefined);
  assert.equal(buttonNamed(modal, '记录，稍后继续', { optional: true }), undefined);
  buttonNamed(modal, '清除 1 条失效提醒').props.onClick(event());
  await tick();
  assert.ok(confirmation.includes('不会删除文件'));
  assert.deepEqual(posted, { items: [{ id: 'pending-0', scope: 'archived' }] });
  assert.equal(render.state[27].length, 200);
  assert.equal(render.state[29], null);
  assert.ok(buttonNamed(render(), '重新检测 200 个已归档会话'));
});

test('registry install source renders the npm label and localized plugin-page guidance in zh and en', async () => {
  const notice = '当前版本从 npm 安装。请在 DSH 的「插件 → 会话管理」详情页点击「更新」，以保留 npm 安装来源与后续一键更新能力。';
  const baseStatus = {
    ok: true, runtimeVersion: '1.0.1', installedVersion: '1.0.1', sourceKind: 'registry', busy: false,
    canUpdate: false, capabilityReason: notice, job: null, checkedAt: 1793900000000,
  };
  // Latest case (same): label + guidance, no false "unknown source" and no raw CJK omission text.
  for (const [locale, expectedSource, expectedGuide, forbidden] of [
    ['zh', 'npm 安装', '此版本从 npm 安装，请在 DSH 的「插件 → 会话管理」详情页更新', '来源未确认'],
    ['en', 'npm install', 'Installed from npm; use the update action on the DSH plugin page', 'Unknown source'],
  ]) {
    const extras = locale === 'en' ? { locale, navigator: 'en-US' } : { locale };
    const status = { ...baseStatus, relation: 'same', release: { id: 101, version: '1.0.1', htmlUrl: 'https://github.com/chen1pengvincent/dsh-archived-manager-dsh03/releases/tag/v1.0.1' } };
    const render = await pageRenderer(pageValues({ 18: 'version', 19: status }), extras);
    const panel = findByClass(render(), 'am-version-details');
    assert.notEqual(panel, undefined);
    const text = textOf(panel);
    assert.ok(text.includes(expectedSource), text);
    assert.ok(text.includes(expectedGuide), text);
    assert.equal(text.includes(forbidden), false, text);
    assert.equal(text.includes('宿主返回的详细信息未随当前语言提供') || text.includes('Detailed host information is not available'), false, text);
  }

  // Newer release case: update button stays disabled with the exact original class, and clicking it cannot trigger prepare.
  const calls = [];
  const statusNewer = { ...baseStatus, relation: 'newer', release: { id: 102, version: '1.0.2', htmlUrl: 'https://github.com/chen1pengvincent/dsh-archived-manager-dsh03/releases/tag/v1.0.2' } };
  const zhRender = await pageRenderer(pageValues({ 18: 'version', 19: statusNewer }), {
    fetch: (url) => { calls.push(url); return response(statusNewer); },
  });
  const installBtn = buttonNamed(zhRender(), '更新到 v1.0.2');
  assert.notEqual(installBtn, undefined);
  assert.equal(installBtn.props.disabled, true);
  assert.equal(installBtn.props.className, 'am-btn');
  installBtn.props.onClick(event());
  await tick();
  assert.deepEqual(calls, [], 'disabled npm-source update button must never send prepare or status requests');
  assert.ok(textOf(zhRender()).includes('此版本从 npm 安装，请在 DSH 的「插件 → 会话管理」详情页更新'));
});

test('registry source never masks a host-level capabilityIssue when one is present', async () => {
  const issueText = '状态目录迁移尚未完成或需要人工核对，暂不能在线更新插件；请先处理迁移提示并重启 DSH。';
  const status = {
    ok: true, runtimeVersion: '1.0.1', installedVersion: '1.0.1', sourceKind: 'registry', busy: false,
    canUpdate: false, capabilityIssue: issueText, capabilityReason: issueText, relation: 'same',
    release: { id: 101, version: '1.0.1', htmlUrl: 'https://example.test' }, job: null,
  };
  const panel = findByClass((await pageRenderer(pageValues({ 18: 'version', 19: status }), { locale: 'zh' }))(), 'am-version-details');
  const text = textOf(panel);
  assert.ok(text.includes(issueText), text);
  assert.equal(text.includes('此版本从 npm 安装，请在 DSH 的「插件 → 会话管理」详情页更新'), false, text);
});

test('non-registry sources keep the exact pre-existing labels and hostDetail behavior', async () => {
  for (const [kind, zhLabel, enLabel] of [
    ['link', '本地源码', 'Local source'],
    ['release', 'GitHub 发布版', 'GitHub release'],
    ['git', '来源未确认', 'Unknown source'],
    ['unknown', '来源未确认', 'Unknown source'],
  ]) {
    const status = {
      ok: true, runtimeVersion: '1.0.1', installedVersion: '1.0.1', sourceKind: kind, busy: false,
      canUpdate: false, capabilityReason: '宿主返回的中文原因', relation: 'same',
      release: { id: 101, version: '1.0.1', htmlUrl: 'https://example.test' }, job: null,
    };
    const zhPanel = findByClass((await pageRenderer(pageValues({ 18: 'version', 19: status }), { locale: 'zh' }))(), 'am-version-details');
    assert.ok(textOf(zhPanel).includes(zhLabel), `${kind} zh: ${textOf(zhPanel)}`);
    assert.ok(textOf(zhPanel).includes('宿主返回的中文原因'), `${kind} zh capabilityReason must still use hostDetail`);

    const enPanel = findByClass((await pageRenderer(pageValues({ 18: 'version', 19: status }), { locale: 'en', navigator: 'en-US' }))(), 'am-version-details');
    assert.ok(textOf(enPanel).includes(enLabel), `${kind} en: ${textOf(enPanel)}`);
    assert.ok(textOf(enPanel).includes('Detailed host information is not available in this language'), `${kind} en hostDetail omission unchanged`);
  }
});

test('a registry-host refusal from prepare renders localized copy in zh and en rather than generic state text', async () => {
  const hostMsg = '当前版本从 npm 安装。请在 DSH 的「插件 → 会话管理」详情页点击「更新」，以保留 npm 安装来源与后续一键更新能力。';
  for (const [locale, expected, forbidden] of [
    ['zh', '此版本从 npm 安装，请在 DSH 的「插件 → 会话管理」详情页更新', '当前更新状态不允许此操作'],
    ['en', 'Installed from npm; use the update action on the DSH plugin page', 'The update state does not allow this action'],
  ]) {
    const status = {
      ok: true, runtimeVersion: '1.0.1', installedVersion: '1.0.1', sourceKind: 'release', relation: 'newer',
      canUpdate: true, release: { id: 101, version: '1.0.2', htmlUrl: 'https://example.test' }, job: null, busy: false,
    };
    const extras = {
      ...(locale === 'en' ? { locale, navigator: 'en-US' } : { locale }),
      window: { location: { origin: 'http://localhost:3119' } },
      fetch: (url) => {
        if (url.endsWith('/update/prepare')) return response({ error: hostMsg, code: 'registry-host' }, 409);
        if (url.endsWith('/update/status')) return response(status);
        throw new Error('unexpected fetch: ' + url);
      },
    };
    const render = await pageRenderer(pageValues({ 18: 'version', 19: status }), extras);
    const btn = buttonNamed(render(), locale === 'en' ? 'Update to v1.0.2' : '更新到 v1.0.2');
    assert.notEqual(btn, undefined);
    btn.props.onClick(event());
    await tick();
    const warning = findByClass(render(), 'am-warning-text');
    assert.notEqual(warning, undefined);
    const wText = textOf(warning);
    assert.ok(wText.includes(expected), `${locale}: ${wText}`);
    assert.equal(wText.includes(forbidden), false, `${locale}: ${wText}`);
    if (locale === 'en') assert.equal(/[\u4e00-\u9fff]/.test(wText), false, `en warning must not mix CJK: ${wText}`);
  }
});
