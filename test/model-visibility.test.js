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

function createVisibilityDomHarness() {
  const mutationObservers = [];

  function notifyObservers(mutation) {
    for (const obs of mutationObservers) {
      if (!obs.active) continue;
      obs.cb([mutation], obs);
    }
  }

  function matchesSingleSelector(el, sel) {
    if (!el || el.nodeType !== 1) return false;
    let rest = sel.trim();
    if (!rest) return false;

    const tagMatch = rest.match(/^([a-zA-Z0-9-]+)/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
      if (rest[0] === '#') {
        const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
        if (!m || el.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '.') {
        const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!m || !el.classList.contains(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '[') {
        const m = rest.match(/^\[([a-zA-Z0-9_:-]+)(?:="([^"]*)")?\]/);
        if (!m) return false;
        const attrName = m[1];
        const attrVal = m[2];
        if (attrVal === undefined) {
          if (!el.hasAttribute(attrName)) return false;
        } else if (el.getAttribute(attrName) !== attrVal) {
          return false;
        }
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el, selector) {
    return String(selector || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .some(part => matchesSingleSelector(el, part));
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
      this.title = '';
      this.shadowRoot = null;
      this.rect = { left: 0, top: 0, width: 220, height: 28, right: 220, bottom: 28 };
      this._captureListeners = new Map();
      this._bubbleListeners = new Map();
      this._textContent = '';
      this._innerHTML = '';
      this.focused = false;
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
    get nextSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null;
    }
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
      this._innerHTML = String(html || '');
      this.children = [];
      const stripped = this._innerHTML.replace(/<style\b[\s\S]*?<\/style>/gi, '');
      const tagRe = /<([a-z][a-z0-9-]*)\b([^>]*)>/gi;
      let m;
      while ((m = tagRe.exec(stripped)) !== null) {
        const child = new FakeElement(m[1]);
        const attrStr = m[2] || '';
        const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
        let am;
        while ((am = attrRe.exec(attrStr)) !== null) {
          const k = am[1];
          const val = am[2] ?? '';
          child.setAttribute(k, val);
          if (k === 'hidden') child.hidden = true;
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
    focus() { this.focused = true; }
    blur() { this.focused = false; }
    cloneNode() {
      const c = new FakeElement(this.tagName);
      c._textContent = this.textContent;
      return c;
    }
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
      notifyObservers({ type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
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
      notifyObservers({ type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    remove() {
      const parent = this.parentElement;
      if (!parent) return;
      const idx = parent.children.indexOf(this);
      if (idx >= 0) parent.children.splice(idx, 1);
      this.parentElement = null;
      this.parentNode = null;
      notifyObservers({ type: 'childList', target: parent, addedNodes: [], removedNodes: [this] });
    }
    replaceChildren(...nodes) {
      const prev = [...this.children];
      for (const c of prev) { c.parentElement = null; c.parentNode = null; }
      this.children = [];
      for (const n of nodes) if (n) {
        if (n.parentElement) n.remove();
        n.parentElement = this;
        n.parentNode = this;
        this.children.push(n);
      }
      notifyObservers({ type: 'childList', target: this, addedNodes: [...this.children], removedNodes: prev });
    }
    matches(sel) { return matchesSelector(this, sel); }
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
    addEventListener(type, fn, capture = false) {
      const map = capture ? this._captureListeners : this._bubbleListeners;
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    }
    removeEventListener(type, fn, capture = false) {
      const map = capture ? this._captureListeners : this._bubbleListeners;
      map.get(type)?.delete(fn);
    }
    dispatchEvent(rawEvt) {
      const e = rawEvt || { type: 'click' };
      e.target = e.target || this;
      e.defaultPrevented = Boolean(e.defaultPrevented);
      e.propagationStopped = Boolean(e.propagationStopped);
      if (typeof e.preventDefault !== 'function') e.preventDefault = () => { e.defaultPrevented = true; };
      if (typeof e.stopPropagation !== 'function') e.stopPropagation = () => { e.propagationStopped = true; };

      const path = [];
      let cur = this;
      while (cur) {
        path.push(cur);
        cur = cur.parentElement;
      }
      // Capture phase: root -> target parent
      for (let i = path.length - 1; i >= 1; i--) {
        if (e.propagationStopped) break;
        const node = path[i];
        e.currentTarget = node;
        for (const fn of [...(node._captureListeners.get(e.type) || [])]) {
          fn(e);
        }
      }
      // Target phase
      if (!e.propagationStopped) {
        e.currentTarget = this;
        for (const fn of [...(this._captureListeners.get(e.type) || [])]) fn(e);
        for (const fn of [...(this._bubbleListeners.get(e.type) || [])]) fn(e);
      }
      // Bubble phase: target parent -> root
      if (e.bubbles !== false) {
        for (let i = 1; i < path.length; i++) {
          if (e.propagationStopped) break;
          const node = path[i];
          e.currentTarget = node;
          for (const fn of [...(node._bubbleListeners.get(e.type) || [])]) {
            fn(e);
          }
        }
      }
      return e;
    }
    click() {
      return this.dispatchEvent({ type: 'click', bubbles: true });
    }
  }

  const docListeners = new Map();
  const doc = {
    head: new FakeElement('head'),
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    hidden: false,
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => doc.head.getElementById(id) || doc.body.getElementById(id),
    querySelector: (sel) => doc.body.querySelector(sel) || doc.head.querySelector(sel),
    querySelectorAll: (sel) => [...doc.body.querySelectorAll(sel), ...doc.head.querySelectorAll(sel)],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => { docListeners.get(type)?.delete(fn); }
  };
  doc.documentElement.children = [doc.head, doc.body];
  doc.head.parentElement = doc.documentElement;
  doc.body.parentElement = doc.documentElement;

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.active = false;
      mutationObservers.push(this);
    }
    observe() { this.active = true; }
    disconnect() { this.active = false; }
  }

  return { doc, FakeElement, FakeMutationObserver };
}

function attachFullModelSelectorFiber(trigger) {
  const neonMed = { label: 'Gemini 4 Neon (Medium)', value: 'MODEL_NEON_MED', modelId: 'gemini-4-neon-medium', disabled: false };
  const neonHigh = { label: 'Gemini 4 Neon (High)', value: 'MODEL_NEON_HIGH', modelId: 'gemini-4-neon-high', disabled: false };
  const carbonMed = { label: 'Gemini 4 Carbon (Medium)', value: 'MODEL_CARBON_MED', modelId: 'gemini-4-carbon-medium', disabled: false };
  const carbonHigh = { label: 'Gemini 4 Carbon (High)', value: 'MODEL_CARBON_HIGH', modelId: 'gemini-4-carbon-high', disabled: false };
  const argonMed = { label: 'Gemini 4 Argon (Medium)', value: 'MODEL_ARGON_MED', modelId: 'gemini-4-argon-medium', disabled: false };
  const argonHigh = { label: 'Gemini 4 Argon (High)', value: 'MODEL_ARGON_HIGH', modelId: 'gemini-4-argon-high', disabled: false };
  const orch = { label: 'Orchestrator', value: 'MODEL_ORCH', modelId: 'gemini-pro-orchestrator', disabled: false };
  const claudeMed = { label: 'Claude Opus 5.5 (Medium)', value: 'MODEL_CLAUDE_MED', modelId: 'claude-opus-5-5-medium', disabled: false };
  const claudeHigh = { label: 'Claude Opus 5.5 (High)', value: 'MODEL_CLAUDE_HIGH', modelId: 'claude-opus-5-5-high', disabled: false };
  const gptOss = { label: 'GPT-OSS 120B (Medium)', value: 'MODEL_GPT_OSS', modelId: 'gpt-oss-120b-medium', disabled: false };

  const effortIndex = new Map([
    ['gemini-4-neon', new Map([['medium', neonMed], ['high', neonHigh]])],
    ['gemini-4-carbon', new Map([['medium', carbonMed], ['high', carbonHigh]])],
    ['gemini-4-argon', new Map([['medium', argonMed], ['high', argonHigh]])],
    ['claude-opus-5-5', new Map([['medium', claudeMed], ['high', claudeHigh]])]
  ]);
  const groupedModels = {
    'gemini-4-neon': { displayName: 'Gemini 4 Neon' },
    'gemini-4-carbon': { displayName: 'Gemini 4 Carbon' },
    'gemini-4-argon': { displayName: 'Gemini 4 Argon' },
    'claude-opus-5-5': { displayName: 'Claude Opus 5.5' }
  };

  const selectedCalls = [];
  const providerValue = {
    selectedModel: argonMed,
    modelOptions: [neonMed, neonHigh, carbonMed, carbonHigh, argonMed, argonHigh, orch, claudeMed, claudeHigh, gptOss],
    groups: [
      { groupName: 'Gemini', options: [neonMed, carbonMed, argonMed, orch] },
      { groupName: 'Partner', options: [claudeMed, gptOss] }
    ],
    effortIndex,
    userStatus: { cascadeModelConfigData: { groupedModels } },
    setSelectedModel(opt) {
      selectedCalls.push(opt);
      providerValue.selectedModel = opt;
      trigger.textContent = opt.label;
    }
  };
  trigger.__reactFiber$mock = {
    return: {
      return: {
        memoizedProps: { value: providerValue }
      }
    }
  };
  return {
    providerValue,
    selectedCalls,
    options: { neonMed, neonHigh, carbonMed, carbonHigh, argonMed, argonHigh, orch, claudeMed, claudeHigh, gptOss }
  };
}

function buildNativeModelSelectorPanel(doc, { selectedBase = 'Gemini 4 Argon', bestOfN = false } = {}) {
  const panel = doc.createElement('div');
  panel.setAttribute('data-testid', 'model-selector-panel');
  const scrollOuter = doc.createElement('div');
  const scrollBox = doc.createElement('div');
  scrollOuter.appendChild(scrollBox);
  panel.appendChild(scrollOuter);

  const header = doc.createElement('div');
  header.setAttribute('data-testid', 'model-selector-header');
  header.textContent = bestOfN ? 'Best of N Models' : 'Model';
  scrollBox.appendChild(header);

  const nativeClicks = [];
  const nativeHovers = [];

  function makeEffortRow(baseName) {
    const row = doc.createElement('div');
    row.setAttribute('role', bestOfN ? 'menuitemcheckbox' : 'menuitem');
    row.className = 'agy-overlay-item group w-full flex items-center justify-between';
    const contentSpan = doc.createElement('span');
    contentSpan.className = 'flex items-center gap-1.5 min-w-0 flex-1 truncate';
    const baseSpan = doc.createElement('span');
    baseSpan.setAttribute('data-testid', 'model-selector-effort-group');
    baseSpan.setAttribute('data-model-base', baseName);
    baseSpan.textContent = baseName;
    contentSpan.appendChild(baseSpan);
    row.appendChild(contentSpan);

    if (baseName === selectedBase) {
      const checkSpan = doc.createElement('span');
      checkSpan.className = 'ml-auto flex shrink-0 pl-1 can-hover:group-hover:hidden';
      checkSpan.textContent = 'check';
      row.appendChild(checkSpan);
    }
    const chevronSpan = doc.createElement('span');
    chevronSpan.className = 'flex shrink-0 pl-1 opacity-50';
    chevronSpan.textContent = 'chevron_right';
    row.appendChild(chevronSpan);

    row.addEventListener('click', () => nativeClicks.push(baseName));
    row.addEventListener('pointerenter', () => nativeHovers.push(baseName));
    row.addEventListener('mouseover', () => nativeHovers.push(baseName));
    row.addEventListener('mousemove', () => nativeHovers.push(baseName));
    return row;
  }

  function makeOrchestratorRow() {
    const row = doc.createElement('div');
    row.setAttribute('role', 'menuitem');
    row.setAttribute('data-testid', 'model-selector-orchestrator');
    row.setAttribute('data-model-label', 'Orchestrator');
    row.className = 'agy-overlay-item group w-full flex items-center justify-between';
    const contentSpan = doc.createElement('span');
    contentSpan.className = 'flex items-center gap-1.5 min-w-0 flex-1 truncate';
    const lbl = doc.createElement('span');
    lbl.textContent = 'Orchestrator';
    const sub = doc.createElement('span');
    sub.setAttribute('data-testid', 'model-selector-orchestrator-model');
    sub.textContent = 'Gemini 4 Neon High';
    contentSpan.appendChild(lbl);
    contentSpan.appendChild(sub);
    row.appendChild(contentSpan);
    const chevronSpan = doc.createElement('span');
    chevronSpan.className = 'flex shrink-0 pl-1 opacity-50';
    chevronSpan.textContent = 'chevron_right';
    row.appendChild(chevronSpan);

    row.addEventListener('click', () => nativeClicks.push('Orchestrator'));
    row.addEventListener('pointerover', () => nativeHovers.push('Orchestrator'));
    return row;
  }

  function makeItemRow(label) {
    const row = doc.createElement('div');
    row.setAttribute('role', bestOfN ? 'menuitemcheckbox' : 'menuitem');
    row.setAttribute('data-testid', 'model-selector-item');
    row.setAttribute('data-model-label', label);
    row.className = 'agy-overlay-item group w-full flex items-center';
    const contentSpan = doc.createElement('span');
    contentSpan.className = 'flex items-center gap-1.5 min-w-0';
    contentSpan.textContent = label;
    row.appendChild(contentSpan);
    if (label === selectedBase) {
      const checkWrap = doc.createElement('span');
      checkWrap.className = 'ml-auto flex shrink-0 items-center gap-2';
      const checkIcon = doc.createElement('span');
      checkIcon.setAttribute('data-testid', 'menu-item-check');
      checkWrap.appendChild(checkIcon);
      row.appendChild(checkWrap);
    }
    row.addEventListener('click', () => nativeClicks.push(label));
    return row;
  }

  const group1 = doc.createElement('div');
  group1.className = 'flex flex-col gap-px';
  const rowNeon = makeEffortRow('Gemini 4 Neon');
  const rowCarbon = makeEffortRow('Gemini 4 Carbon');
  const rowArgon = makeEffortRow('Gemini 4 Argon');
  const rowOrch = makeOrchestratorRow();
  group1.appendChild(rowNeon);
  group1.appendChild(rowCarbon);
  group1.appendChild(rowArgon);
  group1.appendChild(rowOrch);

  const sep = doc.createElement('div');
  sep.setAttribute('role', 'separator');

  const group2 = doc.createElement('div');
  group2.className = 'flex flex-col gap-px';
  const rowClaude = makeEffortRow('Claude Opus 5.5');
  const rowGpt = makeItemRow('GPT-OSS 120B (Medium)');
  group2.appendChild(rowClaude);
  group2.appendChild(rowGpt);

  // Custom model wrapper (<div class="group relative"><FQ custom-item /><button edit /></div>)
  const customWrap = doc.createElement('div');
  customWrap.className = 'group relative';
  const rowCustom = doc.createElement('div');
  rowCustom.setAttribute('role', 'menuitem');
  rowCustom.setAttribute('data-testid', 'model-selector-custom-item');
  rowCustom.setAttribute('data-model-label', 'My Local Model');
  rowCustom.className = 'agy-overlay-item group w-full flex items-center';
  rowCustom.textContent = 'My Local Model';
  const customEditBtn = doc.createElement('button');
  customEditBtn.textContent = 'edit';
  customWrap.appendChild(rowCustom);
  customWrap.appendChild(customEditBtn);
  const customGroup = doc.createElement('div');
  customGroup.className = 'flex flex-col gap-px';
  customGroup.appendChild(customWrap);

  const sep2 = doc.createElement('div');
  sep2.setAttribute('role', 'separator');

  // Plan-locked section and footer (must never be altered or hidden)
  const lockedGroup = doc.createElement('div');
  lockedGroup.setAttribute('data-testid', 'model-selector-plan-locked-group');
  const lockedItem = doc.createElement('div');
  lockedItem.setAttribute('data-testid', 'model-selector-plan-locked-item');
  lockedItem.setAttribute('data-model-label', 'Locked Model');
  lockedGroup.appendChild(lockedItem);

  const footer = doc.createElement('div');
  const viewUsage = doc.createElement('div');
  viewUsage.setAttribute('data-testid', 'model-selector-view-usage');
  viewUsage.textContent = 'View Usage';
  const planFooter = doc.createElement('div');
  planFooter.setAttribute('data-testid', 'model-selector-plan-footer');
  planFooter.textContent = 'Google AI Pro';
  footer.appendChild(viewUsage);
  footer.appendChild(planFooter);

  scrollBox.appendChild(group1);
  scrollBox.appendChild(sep);
  scrollBox.appendChild(group2);
  scrollBox.appendChild(sep2);
  scrollBox.appendChild(lockedGroup);
  scrollBox.appendChild(customGroup);
  panel.appendChild(footer);

  return {
    panel,
    header,
    group1,
    sep,
    sep2,
    group2,
    customGroup,
    customWrap,
    lockedItem,
    viewUsage,
    planFooter,
    rows: { rowNeon, rowCarbon, rowArgon, rowOrch, rowClaude, rowGpt, rowCustom },
    nativeClicks,
    nativeHovers
  };
}

function bootVisibilityRendererFixture(opts = {}) {
  buildRenderer();
  const { doc, FakeMutationObserver } = createVisibilityDomHarness();
  const trigger = doc.createElement('button');
  trigger.setAttribute('data-testid', 'model-selector-trigger');
  trigger.textContent = opts.initialModel || 'Gemini 4 Argon (Medium)';
  doc.body.appendChild(trigger);

  const localStore = new Map();
  const windowListeners = new Map();
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    WeakSet,
    RegExp,
    Error,
    Promise,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    MutationObserver: FakeMutationObserver,
    document: doc,
    location: { protocol: 'https:', hostname: '127.0.0.1', pathname: '/' },
    navigator: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh)' },
    localStorage: {
      getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
      setItem: (k, v) => { localStore.set(k, String(v)); },
      removeItem: (k) => { localStore.delete(k); }
    },
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(24, 24, 27)' }),
    fetch: async () => ({ ok: false, status: 500, json: async () => ({}) })
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.innerWidth = 1280;
  sandbox.innerHeight = 800;
  sandbox.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  };
  sandbox.removeEventListener = (type, fn) => {
    windowListeners.get(type)?.delete(fn);
  };
  if (opts.bootSettings) {
    sandbox.__AGContextMeterSettings = opts.bootSettings;
  }
  if (opts.contextMeterAPI) {
    sandbox.contextMeterAPI = opts.contextMeterAPI;
  }

  const coreSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-core.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(coreSrc, sandbox, { filename: 'meter-core.js' });
  vm.runInContext(rendererSrc, sandbox, { filename: opts.filename || 'meter-renderer-vis-test.js' });

  return {
    doc,
    trigger,
    sandbox,
    localStore,
    api: sandbox.__AGContextMeter,
    dispatchWindowEvent: (type, e) => {
      for (const fn of [...(windowListeners.get(type) || [])]) fn(e);
    }
  };
}

test('model selector panel supports Show/Hide edit mode, active lock, empty-group hiding, hover/click suppression, and cleanup', () => {
  const { doc, trigger, api } = bootVisibilityRendererFixture();
  attachFullModelSelectorFiber(trigger);

  const ui = buildNativeModelSelectorPanel(doc, { selectedBase: 'Gemini 4 Argon' });
  doc.body.appendChild(ui.panel);

  // Opening panel automatically mounts gear button via MutationObserver before paint
  const gearBtn = ui.header.querySelector('[data-hakimi-vis-el="gear"]');
  const badge = ui.header.querySelector('[data-hakimi-vis-el="badge"]');
  const showAllBtn = ui.header.querySelector('[data-hakimi-vis-el="show-all"]');
  const hiddenCountBtn = ui.header.querySelector('[data-hakimi-vis-el="hidden-count"]');
  assert.ok(gearBtn, 'gear button should be injected into model-selector-header');
  assert.equal(gearBtn.getAttribute('translate'), 'no');
  assert.equal(badge.hidden, true);
  assert.equal(showAllBtn.hidden, true);
  assert.equal(hiddenCountBtn.hidden, true);
  assert.equal(ui.lockedItem.hasAttribute('data-hakimi-model-row'), false, 'plan-locked item must never be altered');
  assert.equal(ui.viewUsage.hasAttribute('data-hakimi-model-row'), false, 'View Usage must never be altered');

  // 1. Click gear -> enters Show/Hide edit mode
  gearBtn.click();
  assert.equal(ui.panel.getAttribute('data-hakimi-edit-mode'), 'true');
  assert.equal(badge.hidden, false);
  assert.equal(showAllBtn.hidden, true, 'Show all stays hidden until >= 1 model is hidden');

  // Active model (Gemini 4 Argon) shows Active tag instead of a toggle switch
  assert.equal(ui.rows.rowArgon.getAttribute('data-hakimi-model-active'), 'true');
  assert.ok(ui.rows.rowArgon.querySelector('[data-hakimi-vis-active="true"]'));
  assert.equal(ui.rows.rowArgon.querySelector('[data-hakimi-vis-toggle="true"]'), null);

  // Non-active rows get toggle switches and mark native trailing icons hidden
  assert.equal(ui.rows.rowNeon.querySelector('[data-hakimi-vis-toggle="true"]').getAttribute('aria-checked'), 'true');
  assert.equal(ui.rows.rowOrch.querySelector('[data-hakimi-vis-toggle="true"]').getAttribute('aria-checked'), 'true');
  assert.equal(ui.rows.rowClaude.querySelector('[data-hakimi-vis-toggle="true"]').getAttribute('aria-checked'), 'true');
  assert.equal(ui.rows.rowGpt.querySelector('[data-hakimi-vis-toggle="true"]').getAttribute('aria-checked'), 'true');
  assert.ok(ui.rows.rowNeon.querySelector('[data-hakimi-native-trailing="true"]'));

  // Hovering in edit mode is stopped in capture phase so native submenu triggers never receive it
  ui.rows.rowNeon.dispatchEvent({ type: 'pointerenter', bubbles: false });
  ui.rows.rowNeon.dispatchEvent({ type: 'mouseover', bubbles: true });
  ui.rows.rowNeon.dispatchEvent({ type: 'mousemove', bubbles: true });
  assert.equal(ui.nativeHovers.length, 0, 'hover events on rows must be suppressed in edit mode');

  // 2. Toggle off Neon, Orchestrator, Claude, GPT-OSS, and Custom model (leaving Argon & Carbon visible)
  ui.rows.rowNeon.querySelector('[data-hakimi-vis-toggle="true"]').click();
  ui.rows.rowOrch.querySelector('[data-hakimi-vis-toggle="true"]').click();
  ui.rows.rowClaude.click(); // clicking row body in edit mode also toggles without selecting
  ui.rows.rowGpt.querySelector('[data-hakimi-vis-toggle="true"]').click();
  ui.rows.rowCustom.querySelector('[data-hakimi-vis-toggle="true"]').click();
  assert.equal(ui.nativeClicks.length, 0, 'clicking rows in edit mode must never trigger native model selection');
  assert.equal(ui.rows.rowNeon.getAttribute('data-hakimi-row-dimmed'), 'true');
  assert.equal(ui.rows.rowNeon.querySelector('[data-hakimi-vis-toggle="true"]').getAttribute('aria-checked'), 'false');
  assert.equal(ui.customWrap.getAttribute('data-hakimi-custom-wrap'), 'true');
  assert.equal(showAllBtn.hidden, false, 'Show all appears once at least 1 model is hidden');

  // Clicking the Active row in edit mode must not hide it and must not trigger native selection
  ui.rows.rowArgon.click();
  assert.equal(ui.nativeClicks.length, 0);
  assert.equal(api.getHiddenModelsForTest().includes('gemini 4 argon'), false);

  // 3. Exit edit mode via Escape -> hides 5 rows, hides empty group2/customGroup + duplicate separator, shows "5 hidden"
  ui.panel.dispatchEvent({ type: 'keydown', key: 'Escape', code: 'Escape', bubbles: true });
  assert.equal(ui.panel.hasAttribute('data-hakimi-edit-mode'), false);
  assert.equal(ui.rows.rowNeon.getAttribute('data-hakimi-model-hidden'), 'true');
  assert.equal(ui.rows.rowOrch.getAttribute('data-hakimi-model-hidden'), 'true');
  assert.equal(ui.rows.rowClaude.getAttribute('data-hakimi-model-hidden'), 'true');
  assert.equal(ui.rows.rowGpt.getAttribute('data-hakimi-model-hidden'), 'true');
  assert.equal(ui.customWrap.getAttribute('data-hakimi-model-hidden'), 'true', 'custom item hides its wrapper including edit button');
  assert.equal(ui.customGroup.getAttribute('data-hakimi-group-hidden'), 'true');
  assert.equal(ui.rows.rowArgon.hasAttribute('data-hakimi-model-hidden'), false);
  assert.equal(ui.rows.rowCarbon.hasAttribute('data-hakimi-model-hidden'), false);
  assert.equal(ui.group2.getAttribute('data-hakimi-group-hidden'), 'true', 'all-hidden group container must collapse');
  assert.equal(ui.sep.hasAttribute('data-hakimi-sep-hidden'), false, 'first separator before locked group remains');
  assert.equal(ui.sep2.getAttribute('data-hakimi-sep-hidden'), 'true', 'consecutive duplicate separator must collapse');
  assert.equal(hiddenCountBtn.hidden, false);
  assert.match(hiddenCountBtn.textContent, /5/);

  // Clicking a visible row in normal mode works natively
  ui.rows.rowCarbon.click();
  assert.deepEqual(ui.nativeClicks, ['Gemini 4 Carbon']);

  // 4. Clicking "4 hidden" chip re-enters edit mode; clicking "Show all" restores everything
  hiddenCountBtn.click();
  assert.equal(ui.panel.getAttribute('data-hakimi-edit-mode'), 'true');
  assert.equal(ui.group2.hasAttribute('data-hakimi-group-hidden'), false);
  showAllBtn.click();
  assert.deepEqual([...api.getHiddenModelsForTest()], []);
  assert.equal(showAllBtn.hidden, true);
  assert.equal(ui.rows.rowNeon.querySelector('[data-hakimi-vis-toggle="true"]').getAttribute('aria-checked'), 'true');

  // 5. Removing (closing) the panel resets edit mode automatically
  ui.panel.remove();
  assert.equal(api.getModelVisibilityStateForTest().editMode, false);

  // 6. Best of N panel is untouched
  const bon = buildNativeModelSelectorPanel(doc, { bestOfN: true });
  doc.body.appendChild(bon.panel);
  assert.equal(bon.header.querySelector('[data-hakimi-vis-el="gear"]'), null, 'Best of N panel must not mount visibility editor');
  bon.panel.remove();

  // 7. Dispose removes injected styles and DOM controls cleanly
  doc.body.appendChild(ui.panel);
  api.dispose();
  assert.equal(doc.getElementById('ag-model-visibility-style'), null);
  assert.equal(ui.header.querySelector('[data-hakimi-vis-el="gear"]'), null);
});

test('modelNext / modelPrev shortcut cycling skips hidden models while direct presets remain usable', () => {
  const { doc, trigger, api, dispatchWindowEvent } = bootVisibilityRendererFixture();
  const mock = attachFullModelSelectorFiber(trigger);

  // Bind next/prev model shortcuts and a direct preset pointing to Claude Opus 5.5 (which we will hide)
  api.setModelShortcutsForTest({
    actions: {
      effortUp: '',
      effortDown: '',
      effortCycle: '',
      modelNext: 'Alt+ArrowRight',
      modelPrev: 'Alt+ArrowLeft'
    },
    presets: [
      { id: 'p_claude', modelKey: 'claude-opus-5-5', modelLabel: 'Claude Opus 5.5', effortKey: 'high', effortLabel: 'High', shortcut: 'Alt+Digit1' }
    ]
  });

  // Hide Carbon, Orchestrator, and Claude Opus 5.5 -> visible cycle: Neon, Argon, GPT-OSS
  api.setHiddenModelsForTest(['Gemini 4 Carbon', 'Orchestrator', 'Claude Opus 5.5']);

  // Starting from Argon (Med) -> modelNext skips Orchestrator & Claude -> lands on GPT-OSS
  let res = api.executeModelSwitchActionForTest('modelNext');
  assert.equal(res.ok, true);
  assert.equal(mock.providerValue.selectedModel.modelId, 'gpt-oss-120b-medium');

  // modelNext wraps to Gemini 4 Neon (skipping Carbon later)
  res = api.executeModelSwitchActionForTest('modelNext');
  assert.equal(res.ok, true);
  assert.equal(mock.providerValue.selectedModel.modelId, 'gemini-4-neon-medium');

  // modelNext skips Carbon -> lands back on Argon
  res = api.executeModelSwitchActionForTest('modelNext');
  assert.equal(res.ok, true);
  assert.equal(mock.providerValue.selectedModel.modelId, 'gemini-4-argon-medium');

  // modelPrev from Argon skips Carbon -> lands on Neon
  res = api.executeModelSwitchActionForTest('modelPrev');
  assert.equal(res.ok, true);
  assert.equal(mock.providerValue.selectedModel.modelId, 'gemini-4-neon-medium');

  // Direct preset shortcut to HIDDEN Claude Opus 5.5 (High) STILL works!
  dispatchWindowEvent('keydown', { key: '¡', code: 'Digit1', altKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(mock.providerValue.selectedModel.modelId, 'claude-opus-5-5-high');

  // While active on hidden Claude Opus 5.5, opening dropdown MUST keep it visible and mark it Active
  const ui = buildNativeModelSelectorPanel(doc, { selectedBase: 'Claude Opus 5.5' });
  doc.body.appendChild(ui.panel);
  assert.equal(ui.rows.rowClaude.hasAttribute('data-hakimi-model-hidden'), false, 'active model must stay visible even if in hidden list');
  api.setModelVisibilityEditModeForTest(true);
  assert.equal(ui.rows.rowClaude.getAttribute('data-hakimi-model-active'), 'true');
  assert.ok(ui.rows.rowClaude.querySelector('[data-hakimi-vis-active="true"]'));
  ui.panel.remove();

  // From hidden Claude Opus 5.5, modelNext steps forward to GPT-OSS; from Claude, modelPrev steps back to Argon
  res = api.executeModelSwitchActionForTest('modelNext');
  assert.equal(res.ok, true);
  assert.equal(mock.providerValue.selectedModel.modelId, 'gpt-oss-120b-medium');

  dispatchWindowEvent('keydown', { key: '¡', code: 'Digit1', altKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(mock.providerValue.selectedModel.modelId, 'claude-opus-5-5-high');
  res = api.executeModelSwitchActionForTest('modelPrev');
  assert.equal(res.ok, true);
  assert.equal(mock.providerValue.selectedModel.modelId, 'gemini-4-argon-medium');

  // When all other models are hidden (only current Argon visible), modelNext refuses to jump to hidden models
  api.setHiddenModelsForTest(['Gemini 4 Neon', 'Gemini 4 Carbon', 'Orchestrator', 'Claude Opus 5.5', 'GPT-OSS 120B (Medium)']);
  res = api.executeModelSwitchActionForTest('modelNext');
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no_models');
  assert.equal(mock.providerValue.selectedModel.modelId, 'gemini-4-argon-medium');

  api.dispose();
});

test('hiddenModels persists globally across random-port restarts and account changes via uiPreferences', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-model-vis-persist-'));
  try {
    const bootFresh = (bootSettings, email) => bootVisibilityRendererFixture({
      bootSettings,
      filename: `meter-renderer-vis-persist-${email}.js`,
      contextMeterAPI: {
        getSettings: async () => getPluginSettings({ agDir: tmpDir, email }),
        saveSettings: async (p) => savePluginSettings(p, { agDir: tmpDir, email })
      }
    });

    // Session 1 (Account A): hide 2 models
    const s1 = bootFresh(getPluginSettings({ agDir: tmpDir, email: 'a@example.com' }), 'a@example.com');
    s1.api.setHiddenModelsForTest(['Gemini 4 Carbon', 'Orchestrator']);
    await new Promise(r => setTimeout(r, 20));
    s1.api.dispose();

    const disk = getPluginSettings({ agDir: tmpDir, email: 'b@example.com' });
    assert.deepEqual(disk.uiPreferences.hiddenModels, ['gemini 4 carbon', 'orchestrator']);

    // Session 2 (Account B, fresh origin, empty localStorage): inherits global hidden list immediately
    const s2 = bootFresh(disk, 'b@example.com');
    const mock2 = attachFullModelSelectorFiber(s2.trigger);
    assert.deepEqual([...s2.api.getHiddenModelsForTest()], ['gemini 4 carbon', 'orchestrator']);

    // Opening dropdown hides Carbon & Orchestrator immediately
    const ui2 = buildNativeModelSelectorPanel(s2.doc, { selectedBase: 'Gemini 4 Argon' });
    s2.doc.body.appendChild(ui2.panel);
    assert.equal(ui2.rows.rowCarbon.getAttribute('data-hakimi-model-hidden'), 'true');
    assert.equal(ui2.rows.rowOrch.getAttribute('data-hakimi-model-hidden'), 'true');
    assert.equal(ui2.rows.rowNeon.hasAttribute('data-hakimi-model-hidden'), false);

    // modelNext from Argon skips Orchestrator and lands on Claude Opus 5.5
    const stepRes = s2.api.executeModelSwitchActionForTest('modelNext');
    assert.equal(stepRes.ok, true);
    assert.equal(mock2.providerValue.selectedModel.modelId, 'claude-opus-5-5-medium');

    // Language switch updates visible header badge text immediately (after initial boot restore settles)
    await s2.api.restoreSettingsForTest();
    await s2.api.setPanelLanguage('en', { persist: false });
    assert.equal(ui2.header.querySelector('[data-hakimi-vis-el="hidden-count"]').textContent, '2 hidden');
    s2.api.setModelVisibilityEditModeForTest(true);
    assert.equal(ui2.header.querySelector('[data-hakimi-vis-el="badge"]').textContent, 'Show / Hide');
    assert.equal(ui2.header.querySelector('[data-hakimi-vis-el="show-all"]').textContent, 'Show all');

    s2.api.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
