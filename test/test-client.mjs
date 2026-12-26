// 轻量离线测试：用假 DOM 驱动 client.js 的自动展开引擎与设置行。
// 不依赖 jsdom，不接触真实界面；只验证插件自己的逻辑。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const pluginDir = process.argv[2];
const source = fs.readFileSync(path.join(pluginDir, 'client.js'), 'utf8');

function createHarness({ initialStorage = null } = {}) {
  // ── 假时钟 ────────────────────────────────────────────────────────────
  let now = 1000000;
  let nextId = 1;
  const timers = new Map(); // id -> { at, fn }
  const setTimeoutFake = (fn, ms = 0) => { const id = nextId++; timers.set(id, { at: now + Math.max(0, ms), fn }); return id; };
  const clearTimeoutFake = (id) => { timers.delete(id); };
  function advance(ms) { now += ms; }
  function pump(maxSteps = 100000) {
    let steps = 0;
    for (;;) {
      if (steps++ > maxSteps) throw new Error('pump: too many steps');
      if (timers.size === 0) return;
      let earliestId = null, earliestAt = Infinity;
      for (const [id, t] of timers) { if (t.at < earliestAt) { earliestAt = t.at; earliestId = id; } }
      const t = timers.get(earliestId);
      timers.delete(earliestId);
      now = Math.max(now, t.at);
      t.fn();
    }
  }

  // ── 假 DOM：每个工作区一组按钮（官方行为：全部展开后按钮变成「收起」）────
  let buttons = [];
  let totalClicks = 0;
  let perKeyClicks = new Map();
  /** 造一个工作区：hidden = 未显示的会话数，step = 每点一次多显示几个 */
  function addGroup(key, hidden, { step = 5, stuck = false } = {}) {
    if (hidden <= 0) return;
    const btn = {
      key: 'overflow:' + key,
      attrs: { 'data-row-key': 'overflow:' + key, 'aria-expanded': 'false' },
      disabled: false,
      hidden,
      step,
      stuck,
      textContent: `展开其余 ${hidden} 个会话`,
      getAttribute(name) { return this.attrs[name] ?? null; },
      setAttribute(name, value) { this.attrs[name] = String(value); },
      getClientRects() { return [{}]; },
      click() {
        totalClicks += 1;
        perKeyClicks.set(key, (perKeyClicks.get(key) ?? 0) + 1);
        if (this.stuck) return;
        // 官方语义：水位线 +5；剩余 <= 5 时一次到 Infinity 全展开；
        // 全部展开后按钮保留，aria-expanded 变 true，文案变「收起」。
        const nextHidden = this.hidden - this.step;
        if (nextHidden <= 5) {
          this.hidden = 0;
          this.attrs['aria-expanded'] = 'true';
          this.textContent = '收起';
        } else {
          this.hidden = nextHidden;
          this.textContent = `展开其余 ${nextHidden} 个会话`;
        }
      },
    };
    buttons.push(btn);
    return btn;
  }
  function remount() {
    // 模拟刷新 / 切换工作区：官方组件重建，水位线回到 5。
    buttons = [];
    perKeyClicks = new Map();
  }
  function querySelectorAll(selector) {
    if (!selector.includes('overflow:')) return [];
    return buttons.slice();
  }

  // ── 假 MutationObserver ────────────────────────────────────────────────
  const observers = [];
  class MutationObserverFake {
    constructor(cb) { this.cb = cb; this.active = false; observers.push(this); }
    observe() { this.active = true; }
    disconnect() { this.active = false; }
  }
  function mutate() { for (const o of observers) if (o.active) o.cb([]); }

  // ── 假 localStorage ────────────────────────────────────────────────────
  const storage = new Map();
  if (initialStorage !== null) storage.set('dsh-auto-expand-sessions:v1', initialStorage);
  const localStorageFake = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
  };

  // ── 假 React：够渲染设置行与读快照 ─────────────────────────────────────
  const ReactFake = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children }; },
    useState(init) { const v = typeof init === 'function' ? init() : init; return [v, () => {}]; },
    useEffect() {},
    useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot(); },
  };
  let registeredModule = null;
  const rootAttrs = new Map();
  const windowFake = {
    localStorage: localStorageFake,
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: { load(def) { registeredModule = def; } },
  };
  const documentFake = {
    documentElement: {
      setAttribute(k, v) { rootAttrs.set(k, String(v)); },
      removeAttribute(k) { rootAttrs.delete(k); },
      getAttribute(k) { return rootAttrs.has(k) ? rootAttrs.get(k) : null; },
    },
    head: { children: [], appendChild(el) { this.children.push(el); } },
    createElement(tag) { return { tag, id: '', textContent: '' }; },
    getElementById(id) { return this.head.children.find(c => c.id === id) ?? null; },
    querySelectorAll,
  };
  const consoleFake = { warn() {}, log() {}, error() {} };

  const sandbox = {
    window: windowFake,
    document: documentFake,
    console: consoleFake,
    MutationObserver: MutationObserverFake,
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    Date: { now: () => now },
    Math, JSON, Set, Map, String, Object, Array, Error, Number, Boolean, RegExp,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'client.js' });

  assert.ok(registeredModule, 'module registered');
  assert.equal(registeredModule.id, 'dsh-auto-expand-sessions');

  const React = ReactFake;
  const required = (name) => {
    if (name === 'react') return React;
    throw new Error('unexpected require: ' + name);
  };
  const plugin = registeredModule.factory(required);
  assert.equal(typeof plugin.apply, 'function');

  // ── 挂到假 ctx ─────────────────────────────────────────────────────────
  const registered = [];
  const effects = [];
  const fakeSlots = {
    inject(_slot, cb) { return cb(); },
    register(options, component) { registered.push({ options, component }); return () => {}; },
  };
  const fakeLocale = {
    active: 'zh',
    getSnapshot() { return { active: this.active }; },
    register() { return () => {}; },
    bind() { return (k) => k; },
  };
  const services = { slots: fakeSlots, locale: fakeLocale };
  const ctx = {
    reflect: { get: (name) => services[name] },
    get: (name) => services[name],
    inject(names, cb) { cb(ctx); },
    effect(fn) { effects.push(fn()); },
  };
  plugin.apply(ctx);

  function unmount() { for (const dispose of effects) if (typeof dispose === 'function') dispose(); }

  return {
    addGroup, remount, mutate, pump, advance,
    get clicks() { return totalClicks; },
    clicksFor: (key) => perKeyClicks.get(key) ?? 0,
    /** 仍处于「展开其余 N 个会话」状态的按钮。 */
    get buttons() { return buttons.filter(b => b.attrs['aria-expanded'] === 'false'); },
    /** 全部按钮（含已全部展开后变成「收起」的）。 */
    get allButtons() { return buttons.slice(); },
    storage, rootAttrs, registered, unmount,
    styleText: () => documentFake.getElementById('dsh-auto-expand-sessions-style')?.textContent ?? '',
    api: windowFake.__dshAutoExpandSessions,
    setLocale(lang) { fakeLocale.active = lang; },
  };
}

// ── 测试 1：首次加载自动把 84 条全部展开 ─────────────────────────────────
{
  const h = createHarness();
  h.addGroup('demo-workspace', 84);
  h.addGroup('默认工作区', 2);
  h.mutate();
  h.pump();
  assert.equal(h.buttons.length, 0, '不再有「展开其余」按钮（全部展开）');
  assert.equal(h.allButtons.length, 2, '官方按钮仍在，只是变成「收起」');
  assert.ok(h.allButtons.every(b => b.textContent === '收起'));
  assert.equal(h.clicksFor('demo-workspace'), 16, '84 条：每次 +5，最后剩余 <=5 时一次到底 → 16 次');
  assert.equal(h.clicksFor('默认工作区'), 1, '2 条：一次点开');
  assert.equal(h.api.getSnapshot().enabled, true);
  assert.equal(h.api.getSnapshot().expanding, false);
  assert.equal(h.api.getSnapshot().clicks, 17, '两组合计 16 + 1 = 17 次');
  console.log('PASS 1 初次加载：84 条 → 16 次自动点开，全部显示');
}

// ── 测试 1b：「收起」按钮被 CSS 隐藏，且总开关标记正确 ─────────────────────
{
  const h = createHarness();
  const css = h.styleText();
  assert.ok(css.includes('html[data-dsh-ae-enabled="true"]'), 'CSS 以根标记为总开关');
  assert.ok(css.includes('button[data-row-key^="overflow:"][aria-expanded="true"]'), 'CSS 命中已展开的官方按钮');
  assert.ok(css.includes('display:none!important'), '隐藏规则带 !important');
  assert.equal(h.rootAttrs.get('data-dsh-ae-enabled'), 'true', '开启时根标记为 true');
  h.api.setEnabled(false);
  assert.equal(h.rootAttrs.has('data-dsh-ae-enabled'), false, '关闭时移除根标记，收起按钮恢复可见');
  h.api.setEnabled(true);
  assert.equal(h.rootAttrs.get('data-dsh-ae-enabled'), 'true');
  console.log('PASS 1b 开启时隐藏「收起」按钮，关闭时恢复');
}

// ── 测试 2：刷新/重挂后再次自动展开 ──────────────────────────────────────
{
  const h = createHarness();
  h.addGroup('demo-workspace', 84);
  h.pump();
  assert.equal(h.buttons.length, 0);
  const before = h.clicks;
  h.remount();
  h.addGroup('demo-workspace', 84); // 官方重建，水位线回到 5
  h.mutate();
  h.pump();
  assert.equal(h.buttons.length, 0, '重挂后再次全部展开');
  assert.equal(h.clicks - before, 16, '重挂后再点 16 次');
  console.log('PASS 2 刷新/重挂后再次自动全部展开');
}

// ── 测试 3：运行中新会话导致按钮重现，自动继续展开 ───────────────────────
{
  const h = createHarness();
  h.addGroup('demo-workspace', 20);
  h.pump();
  assert.equal(h.buttons.length, 0);
  const before = h.clicks;
  h.addGroup('demo-workspace', 7); // 新建会话把折叠推回来
  h.mutate();
  h.pump();
  assert.equal(h.buttons.length, 0);
  assert.ok(h.clicks > before);
  console.log('PASS 3 新会话导致折叠重现时自动继续展开');
}

// ── 测试 4：关闭开关 → 不再点击；重新开启 → 立即展开 ─────────────────────
{
  const h = createHarness();
  h.pump();
  assert.equal(h.api.getSnapshot().enabled, true, '默认开启');
  h.api.setEnabled(false);
  assert.equal(JSON.parse(h.storage.get('dsh-auto-expand-sessions:v1')).enabled, false, '关闭写入 localStorage');
  h.addGroup('demo-workspace', 30);
  h.mutate();
  h.pump();
  assert.equal(h.buttons.length, 1, '关闭时保持官方折叠，不点');
  assert.equal(h.clicks, 0);
  h.api.setEnabled(true);
  h.pump();
  assert.equal(h.buttons.length, 0, '重新开启后自动展开');
  assert.ok(h.clicks > 0);
  console.log('PASS 4 开关可逆：关闭不点、开启立即展开');
}

// ── 测试 5：持久化关闭状态在下次加载生效 ─────────────────────────────────
{
  const h = createHarness({ initialStorage: JSON.stringify({ enabled: false }) });
  h.addGroup('demo-workspace', 30);
  h.mutate();
  h.pump();
  assert.equal(h.buttons.length, 1);
  assert.equal(h.clicks, 0);
  assert.equal(h.api.getSnapshot().enabled, false);
  assert.equal(h.rootAttrs.has('data-dsh-ae-enabled'), false);
  console.log('PASS 5 关闭状态持久化');
}

// ── 测试 6：按钮点了没反应 → 有限重试后放弃，不空转 ─────────────────────
{
  const h = createHarness();
  h.addGroup('stuck', 30, { stuck: true });
  h.mutate();
  h.pump();
  const clicksAfterBurst = h.clicks;
  assert.ok(clicksAfterBurst > 0 && clicksAfterBurst <= 13, `stuck 按钮最多重试 13 次，实际 ${clicksAfterBurst}`);
  // 放弃后继续跑时钟，不再有点击。
  h.advance(10000);
  h.mutate();
  h.pump();
  assert.equal(h.clicks, clicksAfterBurst, '放弃后不再空转点击');
  console.log(`PASS 6 卡住时有限重试（${clicksAfterBurst} 次）后放弃，不无限点击`);
}

// ── 测试 7：设置行注册与文案、开关交互 ──────────────────────────────────
{
  const h = createHarness();
  assert.equal(h.registered.length, 1, '设置行已注册');
  const { options, component } = h.registered[0];
  assert.equal(options.name, 'settings.general.item');
  assert.equal(options.id, 'dsh-auto-expand-sessions');
  let tree = component();
  assert.equal(tree.type, 'div');
  const [textBox, control] = tree.children;
  const title = textBox.children[0].children[0];
  assert.equal(title, '历史会话自动全部展开');
  assert.equal(control.type, 'button');
  assert.equal(control.props.role, 'switch');
  assert.equal(control.props['aria-checked'], true);
  assert.equal(control.props['aria-label'], '历史会话自动全部展开');
  control.props.onClick();
  assert.equal(h.api.getSnapshot().enabled, false);
  tree = component();
  assert.equal(tree.children[1].props['aria-checked'], false);
  // 英文
  h.setLocale('en');
  tree = component();
  assert.equal(tree.children[0].children[0].children[0], 'Always expand all session history');
  console.log('PASS 7 设置行注册、中文/英文文案与开关交互');
}

// ── 测试 8：卸载时停掉观察器、定时器与根标记 ─────────────────────────────
{
  const h = createHarness();
  h.addGroup('demo-workspace', 20);
  h.unmount();
  h.pump();
  assert.equal(h.clicks, 0, '卸载后不再自动点击');
  assert.equal(h.rootAttrs.has('data-dsh-ae-enabled'), false, '卸载后移除根标记');
  console.log('PASS 8 卸载清理');
}

console.log('\nALL PASS');
