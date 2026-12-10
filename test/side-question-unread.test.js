'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const { buildRenderer } = require(path.join(ROOT, 'scripts', 'build-renderer.js'));

function createFakeDom() {
  function matchesCompound(el, compound) {
    if (!el || el.nodeType !== 1) return false;
    let rest = compound.trim();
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
        const m = rest.match(/^\[([a-zA-Z0-9_:-]+)(?:([\^*]?=)"([^"]*)")?\]/);
        if (!m) return false;
        const actual = el.getAttribute(m[1]);
        if (!m[2]) {
          if (!el.hasAttribute(m[1])) return false;
        } else if (m[2] === '^=') {
          if (actual == null || !String(actual).startsWith(m[3])) return false;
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

  function matchesDescendant(el, sel) {
    const parts = String(sel || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return false;
    if (!matchesCompound(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    let idx = parts.length - 2;
    while (cur && idx >= 0) {
      if (matchesCompound(cur, parts[idx])) idx--;
      cur = cur.parentElement;
    }
    return idx < 0;
  }

  function matchesList(el, sel) {
    return String(sel || '').split(',').map((s) => s.trim()).filter(Boolean).some((p) => matchesDescendant(el, p));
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
    remove() {
      const p = this.parentElement;
      if (!p) return;
      const idx = p.children.indexOf(this);
      if (idx >= 0) p.children.splice(idx, 1);
      this.parentElement = null;
      this.parentNode = null;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) { c.parentElement = null; c.parentNode = null; }
      this.children = [];
      for (const n of nodes) { if (n) this.appendChild(n); }
    }
    matches(sel) { return matchesList(this, sel); }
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
      const walk = (n) => {
        for (const ch of n.children) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    getElementById(id) {
      const walk = (n) => {
        for (const ch of n.children) {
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

  const docListeners = new Map();
  let hasFocusVal = true;
  const doc = {
    head: new FakeElement('head'),
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    hidden: false,
    hasFocus: () => hasFocusVal,
    setHasFocusForTest: (v) => { hasFocusVal = Boolean(v); },
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => doc.head.getElementById(id) || doc.body.getElementById(id),
    querySelector: (sel) => doc.body.querySelector(sel) || doc.head.querySelector(sel),
    querySelectorAll: (sel) => [...doc.body.querySelectorAll(sel), ...doc.head.querySelectorAll(sel)],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      docListeners.get(type)?.delete(fn);
    },
    dispatchDocEvent: (type, ev = {}) => {
      for (const fn of [...(docListeners.get(type) || [])]) fn({ type, ...ev });
    }
  };
  doc.documentElement.children = [doc.head, doc.body];
  doc.head.parentElement = doc.documentElement;
  doc.body.parentElement = doc.documentElement;

  return { doc, FakeElement };
}

function createFakeHostRuntime(initialState) {
  let currentState = initialState;
  const storeListeners = new Set();
  const dispatched = [];

  const store = {
    getState: () => currentState,
    subscribe: (fn) => {
      storeListeners.add(fn);
      return () => storeListeners.delete(fn);
    },
    dispatch: (action) => {
      dispatched.push(action);
      return action;
    },
    setStateForTest(next) {
      currentState = next;
      for (const fn of [...storeListeners]) fn();
    }
  };

  // Fake TrajectoriesContextProvider (Awb)
  const statesMap = new Map(); // sqId -> { provider, listeners, holds, state }
  const ensureEntry = (sqId, initState = { conversationId: sqId, status: 1, pendingAgentMessages: [] }) => {
    let e = statesMap.get(sqId);
    if (!e) {
      const listeners = new Set();
      e = {
        state: initState,
        listeners,
        holds: 0,
        provider: {
          getState: () => e.state,
          onDidChange: (cb) => {
            listeners.add(cb);
            return { dispose: () => listeners.delete(cb) };
          }
        }
      };
      statesMap.set(sqId, e);
    }
    return e;
  };

  const trajectoriesCtx = {
    getAgentStates: () => statesMap,
    peek: (id) => statesMap.get(id)?.provider,
    subscribe: (id) => {
      const e = ensureEntry(id);
      e.holds++;
      let released = false;
      return {
        agentStateProvider: e.provider,
        unsubscribe: () => {
          if (released) return;
          released = true;
          e.holds = Math.max(0, e.holds - 1);
        }
      };
    },
    emitAgentStateForTest(id, nextState) {
      const e = ensureEntry(id, nextState);
      e.state = { ...e.state, ...nextState };
      for (const cb of [...e.listeners]) cb(e.state);
    },
    getHoldsForTest(id) {
      return statesMap.get(id)?.holds ?? 0;
    },
    getListenerCountForTest(id) {
      return statesMap.get(id)?.listeners.size ?? 0;
    }
  };

  return { store, trajectoriesCtx, dispatched, storeListeners };
}

function mountRendererHarness({ initialState, localStorageInit = {}, pathname = '/c/11111111-1111-1111-1111-111111111111', search = '' } = {}) {
  const rendererPath = path.join(ROOT, 'payload', 'dist', 'meter-renderer.js');
  if (!fs.existsSync(rendererPath)) buildRenderer();
  const code = fs.readFileSync(rendererPath, 'utf8');

  const { doc, FakeElement } = createFakeDom();
  const runtime = createFakeHostRuntime(initialState);

  const rootEl = new FakeElement('div');
  rootEl.id = 'root';
  doc.body.appendChild(rootEl);

  // Build React Fiber chain exposing Redux Provider & TrajectoriesContextProvider
  const reduxFiber = { memoizedProps: { value: { store: runtime.store } }, return: null };
  const trajFiber = { memoizedProps: { value: runtime.trajectoriesCtx }, return: reduxFiber };
  const leafFiber = { memoizedProps: {}, return: trajFiber };
  rootEl['__reactFiber$test'] = leafFiber;

  const winListeners = new Map();
  const lsMap = new Map(Object.entries(localStorageInit));
  const localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => { lsMap.set(k, String(v)); },
    removeItem: (k) => { lsMap.delete(k); }
  };

  const loc = { protocol: 'https:', hostname: '127.0.0.1', pathname, search, href: `https://127.0.0.1${pathname}${search}` };
  const activeTimers = new Set();
  const activeIntervals = new Set();

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    URLSearchParams,
    AbortController,
    document: doc,
    location: loc,
    localStorage,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    setTimeout: (fn, ms) => {
      const id = setTimeout(fn, ms);
      activeTimers.add(id);
      return id;
    },
    clearTimeout: (id) => {
      activeTimers.delete(id);
      clearTimeout(id);
    },
    setInterval: (fn, ms) => {
      const id = setInterval(fn, ms);
      activeIntervals.add(id);
      return id;
    },
    clearInterval: (id) => {
      activeIntervals.delete(id);
      clearInterval(id);
    },
    MutationObserver: class FakeMO {
      constructor(cb) { this.cb = cb; }
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class FakeRO {
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    navigator: { userAgent: 'Macintosh', clipboard: { writeText: async () => {} } },
    contextMeterAPI: {
      getTokenHistory: async () => null,
      syncOverlay: async () => null,
      recordCalls: async () => null,
      getSettings: async () => ({ uiPreferences: {} }),
      saveSettings: async () => ({ ok: true }),
      getModulesStatus: async () => ({ modules: {} }),
      getCliUnlockStatus: async () => ({}),
      getAccountsStatus: async () => ({ accounts: [] }),
      getHakimiUpgradeStatus: async () => ({ status: 'idle' }),
      onHakimiUpgradeChanged: () => () => {},
      getHakimiIconStatus: async () => ({}),
      sleepBlockerSettings: async () => ({ enabled: false }),
      networkSettings: async () => ({ enabled: false }),
      onCodeBlockRunEvent: () => () => {}
    }
  };

  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = (type, fn) => {
    if (!winListeners.has(type)) winListeners.set(type, new Set());
    winListeners.get(type).add(fn);
  };
  sandbox.removeEventListener = (type, fn) => {
    winListeners.get(type)?.delete(fn);
  };
  sandbox.dispatchWindowEvent = (type, ev = {}) => {
    for (const fn of [...(winListeners.get(type) || [])]) fn({ type, ...ev });
  };

  function addSidebarRow(cascadeId, { hasNativeBlueDot = false, hasSpinner = false, timestampText = '2m' } = {}) {
    const row = new FakeElement('div');
    row.setAttribute('data-testid', 'conversation-row-sidebar');
    row.setAttribute('data-cascade-id', cascadeId);

    const link = new FakeElement('a');
    link.setAttribute('href', `/c/${cascadeId}`);
    link.clickedCount = 0;
    link.addEventListener('click', () => { link.clickedCount++; });
    row.appendChild(link);

    const actions = new FakeElement('div');
    actions.className = 'agy-row-actions';
    const archiveBtn = new FakeElement('button');
    archiveBtn.setAttribute('data-testid', 'conversation-archive-button');
    actions.appendChild(archiveBtn);
    row.appendChild(actions);

    const status = new FakeElement('div');
    status.className = 'agy-row-status';
    if (hasNativeBlueDot) {
      const dot = new FakeElement('div');
      dot.setAttribute('data-testid', 'status-unread-dot');
      status.appendChild(dot);
    } else if (hasSpinner) {
      const spin = new FakeElement('span');
      spin.setAttribute('data-testid', 'status-loading-spinner');
      status.appendChild(spin);
    } else {
      const ts = new FakeElement('span');
      ts.setAttribute('data-screenshot-volatile', 'true');
      ts.textContent = timestampText;
      status.appendChild(ts);
    }
    row.appendChild(status);
    doc.body.appendChild(row);
    return { row, link, actions, status };
  }

  function addAuxPanel({ open = false, activeTabId = '', tabIds = [] } = {}) {
    const toggle = new FakeElement('button');
    toggle.setAttribute('data-testid', 'toggle-aux-sidebar');
    doc.body.appendChild(toggle);

    const pane = new FakeElement('div');
    pane.setAttribute('data-aux-pane-open', String(open));
    pane.setAttribute('data-side-panel-open', String(open));

    const strip = new FakeElement('div');
    strip.setAttribute('data-side-panel-strip', 'true');
    if (activeTabId) strip.setAttribute('data-active-tab-id', activeTabId);

    const tabBtns = new Map();
    for (const id of tabIds) {
      const b = new FakeElement('button');
      b.setAttribute('data-tab-id', id);
      b.clickedCount = 0;
      b.addEventListener('click', () => {
        b.clickedCount++;
        strip.setAttribute('data-active-tab-id', id);
      });
      strip.appendChild(b);
      tabBtns.set(id, b);
    }
    pane.appendChild(strip);
    doc.body.appendChild(pane);
    return { toggle, pane, strip, tabBtns };
  }

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'payload/dist/meter-renderer.js' });

  const cleanup = () => {
    try { sandbox.__AGContextMeter?.dispose?.(); } catch {}
    for (const id of activeTimers) clearTimeout(id);
    for (const id of activeIntervals) clearInterval(id);
    activeTimers.clear();
    activeIntervals.clear();
  };

  return {
    sandbox,
    doc,
    loc,
    localStorage,
    lsMap,
    runtime,
    meter: sandbox.__AGContextMeter,
    addSidebarRow,
    addAuxPanel,
    cleanup
  };
}

const PARENT_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const PARENT_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const SQ_1 = '11111111-2222-3333-4444-555555555555';
const SQ_2 = '66666666-7777-8888-9999-000000000000';
const SQ_HIST = '99999999-8888-7777-6666-555555555555';

test('side-question unread: tracks RUNNING -> IDLE completion, renders hollow ring & concentric blue-dot CSS, and skips historical/canceled side questions', () => {
  const initialState = {
    trajectorySummaries: {
      hasLoadedInitialSummaries: false,
      snapshotInFlight: true,
      summaries: {
        [PARENT_A]: { annotations: { sideQuestionCascadeIds: [SQ_HIST], sideQuestionTitles: { [SQ_HIST]: 'Old Q' }, lastUserViewTime: { seconds: 1000 } } },
        [PARENT_B]: { annotations: { lastUserViewTime: { seconds: 1000 } } }
      },
      externalSummaries: {}
    },
    ephemeralFork: { forks: {} },
    sideQuestion: { states: {} },
    sidePanel: { conversationPanes: { [PARENT_A]: { isPaneOpen: true } } },
    sidePanelV2: { conversationPanes: { [PARENT_A]: { activeTabId: `side_question__${SQ_1}`, tabs: [] } } },
    conversation: { convoState: { type: 'active', cascadeId: PARENT_A }, startingConversations: [] }
  };

  const h = mountRendererHarness({ initialState, pathname: `/c/${PARENT_A}` });
  try {
    const rowA = h.addSidebarRow(PARENT_A, { hasNativeBlueDot: false });
    const rowB = h.addSidebarRow(PARENT_B, { hasNativeBlueDot: true });

    // Initial snapshot settles — SQ_HIST should NOT be watched or marked unread
    h.runtime.store.setStateForTest({
      ...initialState,
      trajectorySummaries: { ...initialState.trajectorySummaries, hasLoadedInitialSummaries: true, snapshotInFlight: false }
    });
    assert.deepEqual([...h.meter.getSideQuestionUnreadSnapshotForTest().watchedSqIds], []);
    assert.deepEqual(Object.keys(h.meter.getSideQuestionUnreadSnapshotForTest().unread), []);

    // 1) Start a new side question SQ_1 on PARENT_A, then switch to PARENT_B
    h.runtime.trajectoriesCtx.emitAgentStateForTest(SQ_1, { status: 2, pendingAgentMessages: [] });
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      trajectorySummaries: {
        ...h.runtime.store.getState().trajectorySummaries,
        summaries: {
          ...h.runtime.store.getState().trajectorySummaries.summaries,
          [PARENT_A]: {
            annotations: {
              sideQuestionCascadeIds: [SQ_HIST, SQ_1],
              sideQuestionTitles: { [SQ_HIST]: 'Old Q', [SQ_1]: 'Explain cache' },
              lastUserViewTime: { seconds: 1000 }
            }
          }
        }
      },
      ephemeralFork: { forks: { [SQ_1]: { parentConversationId: PARENT_A, question: 'Explain cache' } } },
      conversation: { convoState: { type: 'active', cascadeId: PARENT_B }, startingConversations: [] }
    });
    h.loc.pathname = `/c/${PARENT_B}`;
    assert.equal(h.runtime.trajectoriesCtx.getHoldsForTest(SQ_1), 1, 'holds stream while RUNNING');

    // 2) Finish SQ_1 while user is on PARENT_B -> releases hold immediately & marks unread
    h.runtime.trajectoriesCtx.emitAgentStateForTest(SQ_1, { status: 1, pendingAgentMessages: [] });
    assert.equal(h.runtime.trajectoriesCtx.getHoldsForTest(SQ_1), 0, 'releases hold immediately on IDLE');

    const snap = h.meter.getSideQuestionUnreadSnapshotForTest();
    assert.equal(snap.unread[PARENT_A]?.length, 1);
    assert.equal(snap.unread[PARENT_A][0].sqId, SQ_1);
    assert.equal(snap.unread[PARENT_A][0].title, 'Explain cache');

    // Verify sidebar row A shows purple hollow ring & hover jump button
    assert.equal(rowA.row.getAttribute('data-hakimi-sq-unread'), 'true');
    assert.ok(rowA.status.querySelector('[data-hakimi-sq-dot="true"]'), 'standalone ring element present');
    const jumpBtn = rowA.actions.querySelector('button[data-hakimi-sq-jump="true"]');
    assert.ok(jumpBtn, 'hover jump button mounted in .agy-row-actions');
    assert.equal(jumpBtn.getAttribute('data-sq-id'), SQ_1);
    // React's original archive button stays at index 0
    assert.equal(rowA.actions.children[0].getAttribute('data-testid'), 'conversation-archive-button');

    // Verify CSS rules for indigo palette (#7c3aed / #a78bfa) + concentric 13px ring on native blue dot
    const styleEl = h.doc.getElementById('ag-side-question-unread-style');
    assert.ok(styleEl && styleEl.textContent.includes('#7c3aed'));
    assert.ok(styleEl.textContent.includes('#a78bfa'));
    assert.ok(styleEl.textContent.includes('[data-testid="status-unread-dot"]::after'));
    assert.ok(styleEl.textContent.includes('width:13px;height:13px'));
    assert.ok(styleEl.textContent.includes(':has([data-testid="status-unread-dot"])>[data-hakimi-sq-dot="true"]{display:none!important;}'));
    assert.ok(styleEl.textContent.includes('order:-1'));

    // 3) Canceled side question (SQ_2: RUNNING -> CANCELING -> IDLE) must NOT trigger unread
    h.runtime.trajectoriesCtx.emitAgentStateForTest(SQ_2, { status: 2, pendingAgentMessages: [] });
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      trajectorySummaries: {
        ...h.runtime.store.getState().trajectorySummaries,
        summaries: {
          ...h.runtime.store.getState().trajectorySummaries.summaries,
          [PARENT_B]: {
            annotations: {
              sideQuestionCascadeIds: [SQ_2],
              sideQuestionTitles: { [SQ_2]: 'Canceled Q' },
              lastUserViewTime: { seconds: 1000 }
            }
          }
        }
      },
      conversation: { convoState: { type: 'active', cascadeId: PARENT_A }, startingConversations: [] }
    });
    h.runtime.trajectoriesCtx.emitAgentStateForTest(SQ_2, { status: 3, pendingAgentMessages: [] });
    h.runtime.trajectoriesCtx.emitAgentStateForTest(SQ_2, { status: 1, pendingAgentMessages: [] });
    assert.equal(h.runtime.trajectoriesCtx.getHoldsForTest(SQ_2), 0);
    assert.equal(h.meter.getSideQuestionUnreadSnapshotForTest().unread[PARENT_B], undefined);
    assert.equal(rowB.row.hasAttribute('data-hakimi-sq-unread'), false);
  } finally {
    h.cleanup();
  }
});

test('strict read clearing: hides active sidebar ring, syncs AuxPane toggle/tab badges, preserves unread on leave without viewing, and clears on tab view', () => {
  const initialState = {
    trajectorySummaries: {
      hasLoadedInitialSummaries: true,
      snapshotInFlight: false,
      summaries: {
        [PARENT_A]: { annotations: { sideQuestionCascadeIds: [SQ_1, SQ_2], sideQuestionTitles: { [SQ_1]: 'Q1', [SQ_2]: 'Q2' }, lastUserViewTime: { seconds: 1000 } } },
        [PARENT_B]: { annotations: { lastUserViewTime: { seconds: 1000 } } }
      },
      externalSummaries: {}
    },
    ephemeralFork: { forks: {} },
    sideQuestion: { states: {} },
    sidePanel: { conversationPanes: { [PARENT_A]: { isPaneOpen: false }, [PARENT_B]: { isPaneOpen: false } } },
    sidePanelV2: { conversationPanes: { [PARENT_A]: { activeTabId: 'overview', tabs: [] } } },
    conversation: { convoState: { type: 'active', cascadeId: PARENT_B }, startingConversations: [] }
  };

  const persisted = JSON.stringify({
    [PARENT_A]: {
      [SQ_1]: { completedAt: Date.now() - 5000, title: 'Q1' },
      [SQ_2]: { completedAt: Date.now() - 1000, title: 'Q2' }
    }
  });

  const h = mountRendererHarness({
    initialState,
    pathname: `/c/${PARENT_B}`,
    localStorageInit: { ag_side_question_unread_v1: persisted }
  });

  try {
    const rowA = h.addSidebarRow(PARENT_A, { hasNativeBlueDot: true });
    const aux = h.addAuxPanel({
      open: false,
      activeTabId: 'overview',
      tabIds: ['overview', `side_question__${SQ_1}`, `side_question__${SQ_2}`]
    });

    h.meter.syncSideQuestionUnreadForTest();
    // On PARENT_B: rowA shows concentric ring attribute + hover jump button (targeting latest SQ_2)
    assert.equal(rowA.row.getAttribute('data-hakimi-sq-unread'), 'true');
    assert.equal(rowA.actions.querySelector('button[data-hakimi-sq-jump="true"]').getAttribute('data-sq-id'), SQ_2);
    assert.equal(aux.toggle.hasAttribute('data-hakimi-sq-aux-toggle'), false);

    // Switch into PARENT_A with AuxPane CLOSED:
    // - sidebar row hides ring (active row)
    // - AuxPane toggle button lights up with purple ring
    // - BOTH unread items remain unread!
    h.loc.pathname = `/c/${PARENT_A}`;
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      conversation: { convoState: { type: 'active', cascadeId: PARENT_A }, startingConversations: [] }
    });
    assert.equal(rowA.row.hasAttribute('data-hakimi-sq-unread'), false, 'active sidebar row hides ring');
    assert.equal(aux.toggle.getAttribute('data-hakimi-sq-aux-toggle'), 'true', 'collapsed AuxPane toggle lights up');
    assert.equal(aux.tabBtns.get(`side_question__${SQ_1}`).getAttribute('data-hakimi-sq-tab-unread'), 'true');
    assert.equal(aux.tabBtns.get(`side_question__${SQ_2}`).getAttribute('data-hakimi-sq-tab-unread'), 'true');
    assert.equal(h.meter.getSideQuestionUnreadSnapshotForTest().unread[PARENT_A].length, 2);

    // Leave PARENT_A back to PARENT_B WITHOUT opening AuxPane (even with Antigravity's leave lastUserViewTime echo!):
    h.loc.pathname = `/c/${PARENT_B}`;
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      trajectorySummaries: {
        ...h.runtime.store.getState().trajectorySummaries,
        summaries: {
          ...h.runtime.store.getState().trajectorySummaries.summaries,
          [PARENT_A]: {
            ...h.runtime.store.getState().trajectorySummaries.summaries[PARENT_A],
            annotations: {
              ...h.runtime.store.getState().trajectorySummaries.summaries[PARENT_A].annotations,
              lastUserViewTime: { seconds: Math.floor(Date.now() / 1000) + 1 }
            }
          }
        }
      },
      conversation: { convoState: { type: 'active', cascadeId: PARENT_B }, startingConversations: [] }
    });
    assert.equal(h.meter.getSideQuestionUnreadSnapshotForTest().unread[PARENT_A].length, 2, 'strict read keeps unread when leaving without viewing');
    assert.equal(rowA.row.getAttribute('data-hakimi-sq-unread'), 'true', 'sidebar ring returns on leave');

    // Click hover jump button on rowA -> dispatches sidePanelV2/setContent + sidePanel/setSidePanelOpen + clicks link & tab
    const jumpBtn = rowA.actions.querySelector('button[data-hakimi-sq-jump="true"]');
    jumpBtn.click();
    assert.equal(rowA.link.clickedCount, 1);
    assert.equal(aux.tabBtns.get(`side_question__${SQ_2}`).clickedCount, 1);
    assert.ok(h.runtime.dispatched.some((a) => a.type === 'sidePanelV2/setContent' && a.payload.tabId === `side_question__${SQ_2}`));
    assert.ok(h.runtime.dispatched.some((a) => a.type === 'sidePanel/setSidePanelOpen' && a.payload.isOpen === true));

    // Simulate window UNFOCUSED while viewing SQ_2 -> must NOT clear yet!
    h.doc.setHasFocusForTest(false);
    h.loc.pathname = `/c/${PARENT_A}`;
    aux.pane.setAttribute('data-aux-pane-open', 'true');
    aux.strip.setAttribute('data-active-tab-id', `side_question__${SQ_2}`);
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      sidePanel: { conversationPanes: { [PARENT_A]: { isPaneOpen: true } } },
      sidePanelV2: { conversationPanes: { [PARENT_A]: { activeTabId: `side_question__${SQ_2}`, tabs: [] } } },
      conversation: { convoState: { type: 'active', cascadeId: PARENT_A }, startingConversations: [] }
    });
    assert.equal(h.meter.getSideQuestionUnreadSnapshotForTest().unread[PARENT_A].length, 2, 'unfocused window does not clear unread');

    // Regain focus -> clears ONLY SQ_2; SQ_1 remains unread on its tab!
    h.doc.setHasFocusForTest(true);
    h.sandbox.dispatchWindowEvent('focus');
    const afterSq2 = h.meter.getSideQuestionUnreadSnapshotForTest().unread[PARENT_A];
    assert.equal(afterSq2.length, 1);
    assert.equal(afterSq2[0].sqId, SQ_1);
    assert.equal(aux.tabBtns.get(`side_question__${SQ_2}`).hasAttribute('data-hakimi-sq-tab-unread'), false);
    assert.equal(aux.tabBtns.get(`side_question__${SQ_1}`).getAttribute('data-hakimi-sq-tab-unread'), 'true');
    assert.equal(aux.toggle.hasAttribute('data-hakimi-sq-aux-toggle'), false, 'toggle badge hidden while AuxPane is open');

    // View SQ_1 tab -> clears last unread and cleans up localStorage
    aux.strip.setAttribute('data-active-tab-id', `side_question__${SQ_1}`);
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      sidePanelV2: { conversationPanes: { [PARENT_A]: { activeTabId: `side_question__${SQ_1}`, tabs: [] } } }
    });
    assert.deepEqual(Object.keys(h.meter.getSideQuestionUnreadSnapshotForTest().unread), []);
    assert.equal(h.lsMap.has('ag_side_question_unread_v1'), false);
  } finally {
    h.cleanup();
  }
});

test('follow-up on existing side question is captured even on fast switch-away, and dispose cleans up all DOM/listeners', () => {
  const initialState = {
    trajectorySummaries: {
      hasLoadedInitialSummaries: true,
      snapshotInFlight: false,
      summaries: {
        [PARENT_A]: { annotations: { sideQuestionCascadeIds: [SQ_1], sideQuestionTitles: { [SQ_1]: 'Existing SQ' }, lastUserViewTime: { seconds: 1000 } } },
        [PARENT_B]: { annotations: { lastUserViewTime: { seconds: 1000 } } }
      },
      externalSummaries: {}
    },
    ephemeralFork: { forks: {} },
    sideQuestion: { states: {} },
    sidePanel: { conversationPanes: { [PARENT_A]: { isPaneOpen: true } } },
    sidePanelV2: { conversationPanes: { [PARENT_A]: { activeTabId: `side_question__${SQ_1}`, tabs: [] } } },
    conversation: { convoState: { type: 'active', cascadeId: PARENT_A }, startingConversations: [] }
  };

  const h = mountRendererHarness({ initialState, pathname: `/c/${PARENT_A}` });
  try {
    const rowA = h.addSidebarRow(PARENT_A, { hasSpinner: true });
    // Existing SQ_1 is already idle in Awb pool while user views it
    h.runtime.trajectoriesCtx.emitAgentStateForTest(SQ_1, { status: 1, pendingAgentMessages: [] });
    h.meter.syncSideQuestionUnreadForTest();
    assert.equal(h.meter.getSideQuestionUnreadSnapshotForTest().passiveSqId, SQ_1);
    assert.equal(h.runtime.trajectoriesCtx.getHoldsForTest(SQ_1), 0, 'idle passive observer does not hold subscribe ref');

    // User hits Enter and immediately switches to PARENT_B BEFORE RUNNING arrives!
    h.loc.pathname = `/c/${PARENT_B}`;
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      conversation: { convoState: { type: 'active', cascadeId: PARENT_B }, startingConversations: [] }
    });
    // 100ms later RUNNING arrives -> leavingWatch catches it and upgrades to active hold!
    h.runtime.trajectoriesCtx.emitAgentStateForTest(SQ_1, { status: 2, pendingAgentMessages: [] });
    assert.equal(h.runtime.trajectoriesCtx.getHoldsForTest(SQ_1), 1, 'leavingWatch upgrades follow-up to active hold');

    // Finishes -> releases hold and marks PARENT_A unread even while PARENT_A main spinner is running
    h.runtime.trajectoriesCtx.emitAgentStateForTest(SQ_1, { status: 1, pendingAgentMessages: [] });
    assert.equal(h.runtime.trajectoriesCtx.getHoldsForTest(SQ_1), 0);
    assert.equal(rowA.row.getAttribute('data-hakimi-sq-unread'), 'true');
    assert.ok(rowA.status.querySelector('[data-hakimi-sq-dot="true"]'));

    // Dispose cleans everything up cleanly
    h.meter.dispose();
    assert.equal(rowA.row.hasAttribute('data-hakimi-sq-unread'), false);
    assert.equal(rowA.status.querySelector('[data-hakimi-sq-dot="true"]'), null);
    assert.equal(rowA.actions.querySelector('button[data-hakimi-sq-jump="true"]'), null);
    assert.equal(h.doc.getElementById('ag-side-question-unread-style'), null);
    assert.equal(h.runtime.trajectoriesCtx.getListenerCountForTest(SQ_1), 0);
  } finally {
    h.cleanup();
  }
});

test('handles explicit mark-as-read, archive/delete pruning, subagent rollup, and legacy drawer mode', () => {
  const SUBAGENT_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  const LEGACY_SQ = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const initialState = {
    trajectorySummaries: {
      hasLoadedInitialSummaries: true,
      snapshotInFlight: false,
      summaries: {
        [PARENT_A]: { annotations: { sideQuestionCascadeIds: [SQ_1], markedAsUnread: true, lastUserViewTime: { seconds: 1000 } } },
        [SUBAGENT_ID]: {
          trajectoryMetadata: { parentConversationId: PARENT_A },
          annotations: { sideQuestionCascadeIds: [SQ_2], sideQuestionTitles: { [SQ_2]: 'Subagent SQ' } }
        },
        [PARENT_B]: { annotations: { lastUserViewTime: { seconds: 1000 } } }
      },
      externalSummaries: {}
    },
    ephemeralFork: { forks: {} },
    sideQuestion: {
      states: {
        [PARENT_B]: {
          cascadeId: LEGACY_SQ,
          question: 'Legacy Q',
          minimized: true,
          history: [{ cascadeId: LEGACY_SQ, question: 'Legacy Q' }]
        }
      }
    },
    sidePanel: { conversationPanes: {} },
    sidePanelV2: { conversationPanes: {} },
    conversation: { convoState: { type: 'active', cascadeId: PARENT_B }, startingConversations: [] }
  };

  const h = mountRendererHarness({
    initialState,
    pathname: `/c/${PARENT_B}`,
    localStorageInit: {
      ag_side_question_unread_v1: JSON.stringify({
        [PARENT_A]: {
          [SQ_1]: { completedAt: Date.now() - 2000, title: 'Q1' },
          [SQ_2]: { completedAt: Date.now() - 1000, title: 'Subagent SQ' }
        },
        [PARENT_B]: {
          [LEGACY_SQ]: { completedAt: Date.now() - 1000, title: 'Legacy Q' }
        }
      })
    }
  });

  try {
    h.addSidebarRow(PARENT_A, { hasNativeBlueDot: true });
    h.addSidebarRow(PARENT_B, { hasNativeBlueDot: false });
    h.meter.syncSideQuestionUnreadForTest();

    // Legacy minimized drawer on PARENT_B stays unread until restored!
    assert.equal(h.meter.getSideQuestionUnreadSnapshotForTest().unread[PARENT_B]?.length, 1);
    // Jumping to legacy side question dispatches restoreSideQuestion
    h.meter.jumpSideQuestionUnreadForTest(PARENT_B, LEGACY_SQ);
    assert.ok(h.runtime.dispatched.some((a) => a.type === 'sideQuestion/restoreSideQuestion' && a.payload === PARENT_B));

    // Restoring legacy drawer marks LEGACY_SQ read
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      sideQuestion: {
        states: {
          [PARENT_B]: { ...h.runtime.store.getState().sideQuestion.states[PARENT_B], minimized: false }
        }
      }
    });
    assert.equal(h.meter.getSideQuestionUnreadSnapshotForTest().unread[PARENT_B], undefined);

    // Deleting SQ_2 prunes only SQ_2 (subagent rollup SQ_2 gone, SQ_1 stays)
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      trajectorySummaries: {
        ...h.runtime.store.getState().trajectorySummaries,
        summaries: {
          ...h.runtime.store.getState().trajectorySummaries.summaries,
          [SUBAGENT_ID]: {
            trajectoryMetadata: { parentConversationId: PARENT_A },
            annotations: { sideQuestionCascadeIds: [] }
          }
        }
      }
    });
    assert.deepEqual(
      h.meter.getSideQuestionUnreadSnapshotForTest().unread[PARENT_A].map((x) => x.sqId),
      [SQ_1]
    );

    // Explicit "Mark as read" (markedAsUnread: true -> false) clears PARENT_A
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      trajectorySummaries: {
        ...h.runtime.store.getState().trajectorySummaries,
        summaries: {
          ...h.runtime.store.getState().trajectorySummaries.summaries,
          [PARENT_A]: {
            annotations: { sideQuestionCascadeIds: [SQ_1], markedAsUnread: false, lastUserViewTime: { seconds: 2000 } }
          }
        }
      }
    });
    assert.equal(h.meter.getSideQuestionUnreadSnapshotForTest().unread[PARENT_A], undefined);
  } finally {
    h.cleanup();
  }
});

test('running indicator: renders rotating gapped indigo ring while running, prioritizes unread over running, syncs AuxPane tab & collapsed toggle, and snaps closed on finish', () => {
  const initialState = {
    trajectorySummaries: {
      hasLoadedInitialSummaries: true,
      snapshotInFlight: false,
      summaries: {
        [PARENT_A]: { annotations: { sideQuestionCascadeIds: [], lastUserViewTime: { seconds: 1000 } } },
        [PARENT_B]: { annotations: { lastUserViewTime: { seconds: 1000 } } }
      },
      externalSummaries: {}
    },
    ephemeralFork: { forks: {} },
    sideQuestion: { states: {} },
    sidePanel: { conversationPanes: { [PARENT_A]: { isPaneOpen: false }, [PARENT_B]: { isPaneOpen: false } } },
    sidePanelV2: { conversationPanes: { [PARENT_A]: { activeTabId: 'overview', tabs: [] } } },
    conversation: { convoState: { type: 'active', cascadeId: PARENT_A }, startingConversations: [] }
  };

  const h = mountRendererHarness({ initialState, pathname: `/c/${PARENT_A}` });
  try {
    const rowA = h.addSidebarRow(PARENT_A, { hasNativeBlueDot: false });
    const aux = h.addAuxPanel({
      open: false,
      activeTabId: 'overview',
      tabIds: ['overview', `side_question__${SQ_1}`, `side_question__${SQ_2}`]
    });

    // 1) Start SQ_1 running while on PARENT_A with AuxPane closed
    h.runtime.trajectoriesCtx.emitAgentStateForTest(SQ_1, { status: 2, pendingAgentMessages: [] });
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      trajectorySummaries: {
        ...h.runtime.store.getState().trajectorySummaries,
        summaries: {
          ...h.runtime.store.getState().trajectorySummaries.summaries,
          [PARENT_A]: {
            annotations: {
              sideQuestionCascadeIds: [SQ_1],
              sideQuestionTitles: { [SQ_1]: 'Check perf' },
              lastUserViewTime: { seconds: 1000 }
            }
          }
        }
      },
      ephemeralFork: { forks: { [SQ_1]: { parentConversationId: PARENT_A, question: 'Check perf' } } }
    });

    assert.deepEqual([...h.meter.getSideQuestionUnreadSnapshotForTest().runningSqIds], [SQ_1]);
    assert.equal(rowA.row.getAttribute('data-hakimi-sq-running'), 'true');
    assert.equal(rowA.row.hasAttribute('data-hakimi-sq-unread'), false);
    const dotEl = rowA.status.querySelector('[data-hakimi-sq-dot="true"]');
    assert.ok(dotEl && dotEl.getAttribute('data-sq-mode') === 'running');
    assert.equal(aux.tabBtns.get(`side_question__${SQ_1}`).getAttribute('data-hakimi-sq-tab-running'), 'true');
    assert.equal(aux.toggle.getAttribute('data-hakimi-sq-aux-toggle'), 'running');

    // Verify running CSS rules (rotating gapped ring, concentric around blue dot, suppresses double spinner on native loading)
    const styleText = h.doc.getElementById('ag-side-question-unread-style').textContent;
    assert.ok(styleText.includes('@keyframes agSqSpin'));
    assert.ok(styleText.includes('[data-hakimi-sq-running="true"] .agy-row-status [data-testid="status-unread-dot"]::after'));
    assert.ok(styleText.includes('border-right-color:transparent'));
    assert.ok(styleText.includes('[data-hakimi-sq-running="true"] .agy-row-status:has([data-testid="status-unread-dot"],[data-testid="status-loading-spinner"],[data-testid="status-task-running"],[data-testid="attention-count"])>[data-hakimi-sq-dot="true"]{display:none!important;}'));

    // 2) Switch to PARENT_B and finish SQ_1 -> snaps from running ring to static unread ring
    h.loc.pathname = `/c/${PARENT_B}`;
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      conversation: { convoState: { type: 'active', cascadeId: PARENT_B }, startingConversations: [] }
    });
    h.runtime.trajectoriesCtx.emitAgentStateForTest(SQ_1, { status: 1, pendingAgentMessages: [] });
    assert.deepEqual([...h.meter.getSideQuestionUnreadSnapshotForTest().runningSqIds], []);
    assert.equal(rowA.row.hasAttribute('data-hakimi-sq-running'), false);
    assert.equal(rowA.row.getAttribute('data-hakimi-sq-unread'), 'true');
    assert.equal(rowA.status.querySelector('[data-hakimi-sq-dot="true"]').getAttribute('data-sq-mode'), 'unread');
    assert.equal(aux.tabBtns.get(`side_question__${SQ_1}`).hasAttribute('data-hakimi-sq-tab-running'), false);
    assert.equal(aux.tabBtns.get(`side_question__${SQ_1}`).getAttribute('data-hakimi-sq-tab-unread'), 'true');

    // 3) Start SQ_2 running while SQ_1 is still unread on PARENT_A:
    //    - Sidebar row keeps unread priority (static ring)
    //    - AuxPane tabs show SQ_1 unread (static) and SQ_2 running (spinning) independently
    h.runtime.trajectoriesCtx.emitAgentStateForTest(SQ_2, { status: 2, pendingAgentMessages: [] });
    h.runtime.store.setStateForTest({
      ...h.runtime.store.getState(),
      trajectorySummaries: {
        ...h.runtime.store.getState().trajectorySummaries,
        summaries: {
          ...h.runtime.store.getState().trajectorySummaries.summaries,
          [PARENT_A]: {
            annotations: {
              sideQuestionCascadeIds: [SQ_1, SQ_2],
              sideQuestionTitles: { [SQ_1]: 'Check perf', [SQ_2]: 'Check memory' },
              lastUserViewTime: { seconds: 1000 }
            }
          }
        }
      },
      ephemeralFork: { forks: { [SQ_2]: { parentConversationId: PARENT_A, question: 'Check memory' } } }
    });
    assert.equal(rowA.row.getAttribute('data-hakimi-sq-unread'), 'true', 'unread takes priority over running on sidebar row');
    assert.equal(rowA.row.hasAttribute('data-hakimi-sq-running'), false);
    assert.equal(aux.tabBtns.get(`side_question__${SQ_1}`).getAttribute('data-hakimi-sq-tab-unread'), 'true');
    assert.equal(aux.tabBtns.get(`side_question__${SQ_2}`).getAttribute('data-hakimi-sq-tab-running'), 'true');

    // 4) Dispose clears running attributes cleanly
    h.meter.dispose();
    assert.equal(rowA.row.hasAttribute('data-hakimi-sq-running'), false);
    assert.equal(aux.tabBtns.get(`side_question__${SQ_2}`).hasAttribute('data-hakimi-sq-tab-running'), false);
    assert.equal(aux.toggle.hasAttribute('data-hakimi-sq-aux-toggle'), false);
  } finally {
    h.cleanup();
  }
});
