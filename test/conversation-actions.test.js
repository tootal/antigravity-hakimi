'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const { buildRenderer } = require(path.join(ROOT, 'scripts', 'build-renderer.js'));
const {
  getPluginSettings,
  savePluginSettings
} = require(path.join(ROOT, 'payload', 'dist', 'meter-collector.js'));

function createDomHarness() {
  function matchesCompoundSelector(el, compound) {
    if (!el || el.nodeType !== 1) return false;
    let rest = compound.trim();
    if (!rest) return false;

    const tagMatch = rest.match(/^([a-zA-Z0-9-]+)/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
      if (rest.startsWith(':not(')) {
        const end = rest.indexOf(')');
        if (end === -1) return false;
        const inner = rest.slice(5, end).trim();
        if (matchesCompoundSelector(el, inner)) return false;
        rest = rest.slice(end + 1);
      } else if (rest[0] === '#') {
        const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
        if (!m || el.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '.') {
        const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!m || !el.classList.contains(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '[') {
        const m = rest.match(/^\[([a-zA-Z0-9_:-]+)(?:(\*?=)"([^"]*)")?\]/);
        if (!m) return false;
        const actual = el.getAttribute(m[1]);
        if (!m[2]) {
          if (!el.hasAttribute(m[1])) return false;
        } else if (m[2] === '*=') {
          if (actual == null || !String(actual).includes(m[3])) return false;
        } else if (actual !== m[3]) {
          return false;
        }
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  function matchesDescendantSelector(el, selector) {
    const parts = String(selector || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return false;
    if (!matchesCompoundSelector(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    let idx = parts.length - 2;
    while (cur && idx >= 0) {
      if (matchesCompoundSelector(cur, parts[idx])) idx--;
      cur = cur.parentElement;
    }
    return idx < 0;
  }

  function matchesSelectorList(el, selector) {
    return String(selector || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .some(part => matchesDescendantSelector(el, part));
  }

  // 解析注入的 <style> 中所有 {display:none!important;} 规则，评估元素是否被纯 CSS 隐藏
  function isHiddenByInjectedStyle(doc, el) {
    const styleEl = doc.getElementById('ag-conv-actions-style');
    if (!styleEl || !styleEl.textContent) return false;
    const ruleRe = /([^{}]+)\{([^}]*)\}/g;
    let m;
    while ((m = ruleRe.exec(styleEl.textContent)) !== null) {
      const sel = m[1].trim();
      const body = m[2].replace(/\s+/g, '').toLowerCase();
      if (body.includes('display:none!important') && matchesSelectorList(el, sel)) {
        return true;
      }
    }
    return false;
  }

  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.nodeType = 1;
      this.id = '';
      this.className = '';
      this.attributes = new Map();
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.hidden = false;
      this.disabled = false;
      this.shadowRoot = null;
      this.rect = { left: 0, top: 0, width: 220, height: 28, right: 220, bottom: 28 };
      this._listeners = new Map();
      this._textContent = '';
      this.style = {
        _props: new Map(),
        setProperty(k, v) { this._props.set(k, String(v)); },
        getPropertyValue(k) { return this._props.get(k) || ''; },
        removeProperty(k) { this._props.delete(k); },
        cssText: ''
      };
      this.classList = {
        add: (...cls) => {
          const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          for (const c of cls) if (c) set.add(c);
          this.className = [...set].join(' ');
        },
        remove: (...cls) => {
          const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          this.className = [...set].join(' ');
        },
        toggle: (c, force) => {
          const has = this.classList.contains(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(c);
          else this.classList.remove(c);
          return next;
        },
        contains: (c) => String(this.className || '').split(/\s+/).includes(c)
      };
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.body || cur === doc.documentElement || cur === doc.head) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get textContent() {
      if (this.children.length) {
        const parts = [];
        if (this._textContent) parts.push(this._textContent);
        for (const c of this.children) parts.push(c.textContent);
        return parts.join('');
      }
      return this._textContent;
    }
    set textContent(v) {
      this._textContent = String(v ?? '');
      this.children = [];
    }
    set innerHTML(html) {
      this.children = [];
      const stripped = String(html || '').replace(/<style\b[\s\S]*?<\/style>/gi, '');
      const tagRe = /<([a-z][a-z0-9-]*)\b([^>]*)>/gi;
      let m;
      while ((m = tagRe.exec(stripped)) !== null) {
        const child = new FakeElement(m[1]);
        const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
        let am;
        while ((am = attrRe.exec(m[2] || '')) !== null) {
          child.setAttribute(am[1], am[2] ?? '');
          if (am[1] === 'hidden') child.hidden = true;
        }
        child.parentElement = this;
        child.parentNode = this;
        this.children.push(child);
      }
    }
    attachShadow() {
      this.shadowRoot = new FakeElement('shadow-root');
      return this.shadowRoot;
    }
    getBoundingClientRect() { return this.rect; }
    focus() {}
    blur() {}
    setAttribute(k, v) {
      const val = String(v);
      this.attributes.set(k, val);
      if (k === 'id') this.id = val;
      if (k === 'class') this.className = val;
      if (k === 'hidden') this.hidden = true;
    }
    getAttribute(k) {
      if (k === 'id' && this.id) return this.id;
      if (k === 'class' && this.className) return this.className;
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    hasAttribute(k) {
      if (k === 'id' && this.id) return true;
      if (k === 'class' && this.className) return true;
      return this.attributes.has(k);
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'hidden') this.hidden = false;
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    appendChild(child) {
      if (!child) return child;
      if (child.parentElement) child.remove();
      child.parentElement = this;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentElement) child.remove();
      const idx = this.children.indexOf(ref);
      child.parentElement = this;
      child.parentNode = this;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    remove() {
      const parent = this.parentElement;
      if (!parent) return;
      const idx = parent.children.indexOf(this);
      if (idx >= 0) parent.children.splice(idx, 1);
      this.parentElement = null;
      this.parentNode = null;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) {
        c.parentElement = null;
        c.parentNode = null;
      }
      this.children = [];
      for (const n of nodes) {
        if (!n) continue;
        if (n.parentElement) n.remove();
        n.parentElement = this;
        n.parentNode = this;
        this.children.push(n);
      }
    }
    matches(sel) { return matchesSelectorList(this, sel); }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    getElementById(id) {
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.id === id) return ch;
          const hit = walk(ch);
          if (hit) return hit;
        }
        return null;
      };
      return walk(this);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    click() {
      const e = { type: 'click', target: this, preventDefault() {}, stopPropagation() {} };
      for (const fn of [...(this._listeners.get('click') || [])]) fn(e);
      return e;
    }
  }

  const doc = {
    head: new FakeElement('head'),
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    hidden: false,
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => doc.head.getElementById(id) || doc.body.getElementById(id),
    querySelector: (sel) => doc.body.querySelector(sel) || doc.head.querySelector(sel),
    querySelectorAll: (sel) => [...doc.body.querySelectorAll(sel), ...doc.head.querySelectorAll(sel)],
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  doc.documentElement.children = [doc.head, doc.body];
  doc.head.parentElement = doc.documentElement;
  doc.body.parentElement = doc.documentElement;

  return { doc, isHiddenByInjectedStyle: (el) => isHiddenByInjectedStyle(doc, el) };
}

function mountRendererWithSidebarDom({
  initialSettings = null,
  localStorageInit = {},
  saveSettingsImpl = null,
  getSettingsImpl = null
} = {}) {
  const rendererPath = path.join(ROOT, 'payload', 'dist', 'meter-renderer.js');
  if (!fs.existsSync(rendererPath)) buildRenderer();
  const code = fs.readFileSync(rendererPath, 'utf8');
  const { doc, isHiddenByInjectedStyle } = createDomHarness();

  const lsMap = new Map(Object.entries(localStorageInit));
  const localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => { lsMap.set(k, String(v)); },
    removeItem: (k) => { lsMap.delete(k); }
  };

  const savedPayloads = [];
  const contextMeterAPI = {
    getSettings: async (opts) => {
      if (typeof getSettingsImpl === 'function') return await getSettingsImpl(opts);
      return initialSettings || { ok: true, uiPreferences: {} };
    },
    saveSettings: async (payload) => {
      savedPayloads.push(payload);
      if (typeof saveSettingsImpl === 'function') return await saveSettingsImpl(payload);
      return { ok: true };
    },
    getTokenHistory: async () => ({ ok: false }),
    getModulesStatus: async () => ({ ok: false }),
    getCliUnlockStatus: async () => ({ ok: false }),
    getHakimiUpgradeStatus: async () => ({ ok: false }),
    getHakimiIconStatus: async () => ({ ok: false }),
    getAccountsStatus: async () => ({ ok: false })
  };

  // 构建贴近真实 Antigravity 2.x 的侧边栏会话行与弹出菜单 DOM
  const nav = doc.createElement('div');
  nav.setAttribute('role', 'navigation');

  const sidebarRow = doc.createElement('div');
  sidebarRow.setAttribute('data-testid', 'conversation-row-sidebar');
  sidebarRow.setAttribute('data-cascade-id', '11111111-1111-1111-1111-111111111111');

  const archiveBtn = doc.createElement('button');
  archiveBtn.setAttribute('data-testid', 'conversation-archive-button');
  archiveBtn.setAttribute('aria-label', 'Archive conversation');

  const pinBtn = doc.createElement('button');
  pinBtn.setAttribute('data-testid', 'conversation-pin-button');
  pinBtn.setAttribute('aria-label', 'Pin conversation');

  const moreBtn = doc.createElement('button');
  moreBtn.setAttribute('data-testid', 'conversation-more-button');
  moreBtn.setAttribute('aria-label', 'More actions');

  sidebarRow.appendChild(archiveBtn);
  sidebarRow.appendChild(pinBtn);
  sidebarRow.appendChild(moreBtn);
  nav.appendChild(sidebarRow);
  doc.body.appendChild(nav);

  // 「⋮」菜单项即使同名 testid 也绝不能被隐藏
  const menu = doc.createElement('div');
  menu.setAttribute('role', 'menu');
  const menuArchiveItem = doc.createElement('button');
  menuArchiveItem.setAttribute('role', 'menuitem');
  menuArchiveItem.setAttribute('data-testid', 'conversation-archive-button');
  const menuPinItem = doc.createElement('button');
  menuPinItem.setAttribute('role', 'menuitem');
  menuPinItem.setAttribute('data-testid', 'conversation-pin-button');
  menu.appendChild(menuArchiveItem);
  menu.appendChild(menuPinItem);
  doc.body.appendChild(menu);

  const sandbox = {
    console,
    Math,
    Date,
    JSON,
    Set,
    Map,
    WeakMap,
    WeakSet,
    Promise,
    URL,
    AbortController,
    document: doc,
    location: {
      protocol: 'https:',
      hostname: '127.0.0.1',
      pathname: '/c/11111111-1111-1111-1111-111111111111',
      href: 'https://127.0.0.1/c/11111111-1111-1111-1111-111111111111'
    },
    localStorage,
    navigator: { platform: 'MacIntel', clipboard: { writeText: async () => {} } },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ backgroundColor: 'rgb(24, 24, 24)', paddingRight: '0px' }),
    fetch: async () => ({ ok: false, status: 500, json: async () => ({}) })
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.contextMeterAPI = contextMeterAPI;
  if (initialSettings) {
    sandbox.__AGContextMeterSettings = initialSettings;
  }

  vm.runInNewContext(code, sandbox, { filename: 'meter-renderer.js' });
  const meter = sandbox.__AGContextMeter;
  const host = doc.getElementById('ag-context-meter');
  const shadow = host.shadowRoot;

  return {
    doc,
    meter,
    shadow,
    localStorage,
    savedPayloads,
    isHiddenByInjectedStyle,
    elements: {
      sidebarRow,
      archiveBtn,
      pinBtn,
      moreBtn,
      menuArchiveItem,
      menuPinItem
    }
  };
}

test('conversation-actions.js uses pure CSS without MutationObserver, getComputedStyle, React Fiber, or test hooks', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'conversation-actions.js'), 'utf8');
  assert.equal(src.includes('MutationObserver'), false, 'must not register a global MutationObserver');
  assert.equal(src.includes('getComputedStyle'), false, 'must not force style recalculation via getComputedStyle');
  assert.equal(src.includes('__reactFiber'), false, 'must not traverse React Fiber');
  assert.equal(src.includes('_textContent'), false, 'must not include test-only _textContent branches in production code');
  assert.equal(src.includes('conversation-archive-button'), true);
  assert.equal(src.includes('conversation-pin-button'), true);
  assert.equal(src.includes('data-hakimi-hide-archive-btn'), true);
  assert.equal(src.includes('data-hakimi-hide-pin-btn'), true);
});

test('pure CSS switches independently toggle archive and pin buttons, sync i18n badges, and clean up on dispose', async () => {
  const ctx = mountRendererWithSidebarDom();
  const { doc, meter, shadow, localStorage, savedPayloads, isHiddenByInjectedStyle, elements } = ctx;
  try {
    const archiveSwitch = shadow.getElementById('btn-toggle-archive-visibility');
    const pinSwitch = shadow.getElementById('btn-toggle-pin-visibility');
    const badge = shadow.getElementById('conv-actions-badge');

    assert.ok(archiveSwitch, 'Archive visibility switch must exist');
    assert.ok(pinSwitch, 'Pin visibility switch must exist');
    assert.deepEqual({ ...meter.getConvActionPrefsForTest() }, { showArchiveButton: true, showPinButton: true });
    assert.equal(doc.documentElement.getAttribute('data-hakimi-hide-archive-btn'), null);
    assert.equal(doc.documentElement.getAttribute('data-hakimi-hide-pin-btn'), null);
    assert.equal(doc.getElementById('ag-conv-actions-style'), null, 'style tag is lazy-injected only when hiding');
    assert.equal(badge.textContent, '全部显示');
    assert.equal(isHiddenByInjectedStyle(elements.archiveBtn), false);
    assert.equal(isHiddenByInjectedStyle(elements.pinBtn), false);

    // 1. 仅关闭归档按钮显示
    archiveSwitch.click();
    assert.deepEqual({ ...meter.getConvActionPrefsForTest() }, { showArchiveButton: false, showPinButton: true });
    assert.equal(archiveSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(pinSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(doc.documentElement.getAttribute('data-hakimi-hide-archive-btn'), 'true');
    assert.equal(doc.documentElement.getAttribute('data-hakimi-hide-pin-btn'), null);
    assert.equal(badge.textContent, '已隐藏归档');

    // 纯 CSS 精确命中侧边栏归档按钮，不影响置顶、更多按钮及菜单项
    assert.equal(isHiddenByInjectedStyle(elements.archiveBtn), true);
    assert.equal(isHiddenByInjectedStyle(elements.pinBtn), false);
    assert.equal(isHiddenByInjectedStyle(elements.moreBtn), false);
    assert.equal(isHiddenByInjectedStyle(elements.menuArchiveItem), false);
    assert.equal(isHiddenByInjectedStyle(elements.menuPinItem), false);

    assert.deepEqual(JSON.parse(localStorage.getItem('ag_conv_action_buttons_v1')), {
      showArchiveButton: false,
      showPinButton: true
    });
    assert.deepEqual(JSON.parse(JSON.stringify(savedPayloads.at(-1))), {
      uiPreferences: { showArchiveButton: false, showPinButton: true }
    });

    // 2. 再关闭置顶按钮显示（后续动态插入的新会话行无需 Observer 也能即时被 CSS 隐藏）
    pinSwitch.click();
    assert.equal(doc.documentElement.getAttribute('data-hakimi-hide-pin-btn'), 'true');
    assert.equal(badge.textContent, '已隐藏 2 项');
    assert.equal(isHiddenByInjectedStyle(elements.pinBtn), true);

    const lateArchiveBtn = doc.createElement('button');
    lateArchiveBtn.setAttribute('data-testid', 'conversation-archive-button');
    elements.sidebarRow.appendChild(lateArchiveBtn);
    assert.equal(isHiddenByInjectedStyle(lateArchiveBtn), true);

    // 3. 切换面板语言为繁中与英文，徽章同步更新
    await meter.setPanelLanguage('zh-TW', { persist: false });
    assert.equal(badge.textContent, '已隱藏 2 項');
    await meter.setPanelLanguage('en', { persist: false });
    assert.equal(badge.textContent, '2 Hidden');

    // 4. 恢复归档按钮显示，仅保留置顶隐藏
    archiveSwitch.click();
    assert.equal(doc.documentElement.getAttribute('data-hakimi-hide-archive-btn'), null);
    assert.equal(doc.documentElement.getAttribute('data-hakimi-hide-pin-btn'), 'true');
    assert.equal(badge.textContent, 'Pin Hidden');
    assert.equal(isHiddenByInjectedStyle(elements.archiveBtn), false);
    assert.equal(isHiddenByInjectedStyle(elements.pinBtn), true);

    // 5. dispose 彻底清理 <html> 属性与注入样式表
    meter.dispose();
    assert.equal(doc.documentElement.getAttribute('data-hakimi-hide-archive-btn'), null);
    assert.equal(doc.documentElement.getAttribute('data-hakimi-hide-pin-btn'), null);
    assert.equal(doc.getElementById('ag-conv-actions-style'), null);
  } finally {
    try { meter.dispose(); } catch {}
  }
});

test('showArchiveButton and showPinButton persist via savePluginSettings / getPluginSettings and hydrate on restart', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-conv-actions-persist-'));
  try {
    const saveRes = savePluginSettings(
      { uiPreferences: { showArchiveButton: false, showPinButton: true } },
      tmpDir
    );
    assert.equal(saveRes.ok, true);

    const loaded = getPluginSettings({ agDir: tmpDir });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.uiPreferences.showArchiveButton, false);
    assert.equal(loaded.uiPreferences.showPinButton, true);

    const ctx = mountRendererWithSidebarDom({
      getSettingsImpl: async () => getPluginSettings({ agDir: tmpDir }),
      saveSettingsImpl: async (payload) => savePluginSettings(payload, tmpDir)
    });
    try {
      await ctx.meter.restoreSettingsForTest();
      assert.deepEqual({ ...ctx.meter.getConvActionPrefsForTest() }, {
        showArchiveButton: false,
        showPinButton: true
      });
      assert.equal(ctx.doc.documentElement.getAttribute('data-hakimi-hide-archive-btn'), 'true');
      assert.equal(ctx.doc.documentElement.getAttribute('data-hakimi-hide-pin-btn'), null);
      assert.equal(ctx.isHiddenByInjectedStyle(ctx.elements.archiveBtn), true);
      assert.equal(ctx.isHiddenByInjectedStyle(ctx.elements.pinBtn), false);
      assert.equal(ctx.shadow.getElementById('btn-toggle-archive-visibility').getAttribute('aria-checked'), 'false');
      assert.equal(ctx.shadow.getElementById('btn-toggle-pin-visibility').getAttribute('aria-checked'), 'true');
    } finally {
      ctx.meter.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
