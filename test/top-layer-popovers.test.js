'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const { buildRenderer } = require(path.join(ROOT, 'scripts', 'build-renderer.js'));

function createRendererHarness({ supportPopover = true, supportMoveBefore = true, deferTimers = false, extraApi = null } = {}) {
  buildRenderer();
  const coreSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-core.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');

  const topLayer = [];
  const docListeners = new Map();
  const mutationCallbacks = [];
  const pendingTimers = [];
  let moveBeforeCalls = 0;

  class FakeElement {
    constructor(tag = 'div') {
      this.tagName = String(tag).toUpperCase();
      this.id = '';
      this.className = '';
      this.hidden = false;
      this.disabled = false;
      this._textContent = '';
      this._innerHTML = '';
      this.value = '';
      this.parentElement = null;
      this.children = [];
      this.attributes = new Map();
      this._listeners = new Map();
      this.rect = { left: 0, top: 0, width: 960, height: 40, right: 960, bottom: 40 };
      this.offsetLeft = 0;
      this.offsetWidth = 60;
      this.offsetHeight = 320;
      this.style = {
        _props: new Map(),
        zIndex: '',
        opacity: '',
        setProperty(k, v) { this._props.set(k, String(v)); },
        getPropertyValue(k) { return this._props.get(k) || ''; },
        removeProperty(k) { this._props.delete(k); },
      };
      this.classList = {
        add: (...names) => {
          const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          names.forEach((n) => set.add(n));
          this.className = Array.from(set).join(' ');
        },
        remove: (...names) => {
          const rm = new Set(names);
          this.className = String(this.className || '').split(/\s+/).filter((c) => c && !rm.has(c)).join(' ');
        },
        toggle: (name, force) => {
          const has = this.classList.contains(name);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(name);
          else this.classList.remove(name);
          return next;
        },
        contains: (name) => String(this.className || '').split(/\s+/).includes(name),
      };
      if (supportPopover) {
        this.showPopover = () => {
          if (!this.hasAttribute('popover')) {
            throw new Error('NotSupportedError: element does not have popover attribute');
          }
          if (!this.isConnected) {
            throw new Error('InvalidStateError: popover element is not connected');
          }
          if (!topLayer.includes(this)) topLayer.push(this);
        };
        this.hidePopover = () => {
          const idx = topLayer.indexOf(this);
          if (idx >= 0) topLayer.splice(idx, 1);
        };
      }
      if (supportMoveBefore) {
        this.moveBefore = (child, ref) => {
          moveBeforeCalls += 1;
          if (!child.isConnected) throw new Error('HierarchyRequestError');
          if (child.parentElement) {
            const oldIdx = child.parentElement.children.indexOf(child);
            if (oldIdx >= 0) child.parentElement.children.splice(oldIdx, 1);
          }
          child.parentElement = this;
          const idx = ref ? this.children.indexOf(ref) : -1;
          if (idx === -1) this.children.push(child);
          else this.children.splice(idx, 0, child);
          return child;
        };
      }
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === body) return true;
        if (cur.host) cur = cur.host;
        else cur = cur.parentElement;
      }
      return false;
    }

    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._textContent; }
    set textContent(v) { this._textContent = String(v ?? ''); this.children = []; }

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
          if (k === 'id') child.id = val;
          else if (k === 'class') child.className = val;
          else if (k === 'hidden') child.hidden = true;
          child.attributes.set(k, val);
        }
        child.parentElement = this;
        this.children.push(child);
      }
    }

    attachShadow() {
      const sr = new FakeElement('shadow-root');
      sr.host = this;
      this.shadowRoot = sr;
      return sr;
    }

    _clearPopoversOnDisconnect() {
      if (!supportPopover) return;
      const walk = (node) => {
        if (!node) return;
        const idx = topLayer.indexOf(node);
        if (idx >= 0) topLayer.splice(idx, 1);
        if (node.shadowRoot) walk(node.shadowRoot);
        for (const c of node.children || []) walk(c);
      };
      walk(this);
    }

    appendChild(c) {
      if (c.parentElement) c.remove();
      c.parentElement = this;
      this.children.push(c);
      return c;
    }

    replaceChildren(...nodes) {
      this.children = [];
      for (const n of nodes) if (n) this.appendChild(n);
    }

    insertBefore(c, ref) {
      if (!ref) return this.appendChild(c);
      if (c.parentElement) c.remove();
      const idx = this.children.indexOf(ref);
      c.parentElement = this;
      if (idx === -1) this.children.push(c);
      else this.children.splice(idx, 0, c);
      return c;
    }

    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
      this._clearPopoversOnDisconnect();
    }

    contains(target) {
      if (target === this) return true;
      return this.children.some((c) => c.contains(target));
    }

    matches(sel) {
      if (sel === ':popover-open') return supportPopover && topLayer.includes(this);
      return false;
    }

    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    hasAttribute(k) { return this.attributes.has(k); }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
    }
    removeAttribute(k) { this.attributes.delete(k); }
    getBoundingClientRect() { return { ...this.rect }; }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener() {}
    focus() {}

    async click() {
      if (this.disabled) return;
      for (const fn of this._listeners.get('click') || []) await fn();
    }

    getElementById(id) {
      for (const c of this.children) {
        if (c.id === id) return c;
        const nested = c.getElementById(id);
        if (nested) return nested;
      }
      return null;
    }

    querySelector(sel) {
      if (sel === ':scope > div.shrink-0') return this.children.find((c) => c.classList.contains('shrink-0')) || null;
      if (sel === '[class*="@container/titlebar"]') {
        if (this.className.includes('@container/titlebar')) return this;
        for (const c of this.children) {
          const r = c.querySelector(sel);
          if (r) return r;
        }
      }
      return null;
    }

    querySelectorAll(sel) {
      if (sel === '[data-testid="model-selector-trigger"]') {
        const res = [];
        const walk = (n) => {
          if (n.getAttribute('data-testid') === 'model-selector-trigger') res.push(n);
          for (const c of n.children || []) walk(c);
        };
        walk(this);
        return res;
      }
      return [];
    }

    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel === 'div.relative.z-0' && cur.tagName === 'DIV' && cur.classList.contains('relative') && cur.classList.contains('z-0')) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    }
  }

  const body = new FakeElement('body');
  const paneWrap = new FakeElement('div');
  paneWrap.className = 'relative z-0 flex-1 flex flex-col';
  const titlebar = new FakeElement('div');
  titlebar.className = 'flex w-full @container/titlebar';
  const titleLeft = new FakeElement('div');
  titleLeft.rect = { left: 16, top: 0, width: 180, height: 40, right: 196, bottom: 40 };
  const rightGroup = new FakeElement('div');
  rightGroup.className = 'flex items-center shrink-0';
  rightGroup.setAttribute('data-testid', 'pane-titlebar-toolbar');
  const nativeBtnWrap = new FakeElement('div');
  nativeBtnWrap.className = 'flex items-center gap-1';
  nativeBtnWrap.rect = { left: 780, top: 0, width: 100, height: 40, right: 880, bottom: 40 };
  rightGroup.appendChild(nativeBtnWrap);
  titlebar.appendChild(titleLeft);
  titlebar.appendChild(rightGroup);
  paneWrap.appendChild(titlebar);
  body.appendChild(paneWrap);

  const doc = {
    body,
    documentElement: body,
    head: new FakeElement('head'),
    hidden: false,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createDocumentFragment: () => new FakeElement('fragment'),
    getElementById: (id) => body.getElementById(id),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };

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
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    setTimeout: (fn) => {
      if (deferTimers) {
        pendingTimers.push(fn);
        return pendingTimers.length;
      }
      fn();
      return 1;
    },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(); return 0; },
    cancelAnimationFrame: () => {},
    location: { protocol: 'https:', hostname: '127.0.0.1', pathname: '/' },
    navigator: { platform: 'MacIntel', clipboard: { writeText: async () => {} } },
    document: doc,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    MutationObserver: class {
      constructor(cb) { mutationCallbacks.push(cb); }
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => ({ backgroundColor: 'rgb(24, 24, 24)', color: 'rgb(236, 236, 239)', paddingRight: '8px' }),
    contextMeterAPI: {
      getSettings: async () => ({}),
      saveSettings: async () => ({ ok: true }),
      getTokenHistory: async () => ({ summary: {}, dailyMap: {}, speedRecords: [] }),
      ...(extraApi || {}),
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.innerWidth = 1280;
  sandbox.innerHeight = 800;

  vm.runInNewContext(coreSrc, sandbox);
  vm.runInNewContext(rendererSrc, sandbox);

  const host = body.getElementById('ag-context-meter');
  const shadow = host.shadowRoot;
  return {
    sandbox,
    api: sandbox.__AGContextMeter,
    body,
    paneWrap,
    titlebar,
    rightGroup,
    host,
    shadow,
    topLayer,
    docListeners,
    FakeElement,
    getMoveBeforeCalls: () => moveBeforeCalls,
    flushTimers: () => { while (pendingTimers.length) pendingTimers.shift()(); },
    triggerMutation: () => { for (const cb of mutationCallbacks) cb([]); },
  };
}

test('template.html and styles.css mark topbar overlays as manual top-layer popovers with UA resets', () => {
  const templateHtml = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'template.html'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'styles.css'), 'utf8');

  const expectedIds = [
    'context-tooltip',
    'topbar-action-tooltip',
    'overflow-menu',
    'panel',
    'panel-tokens',
    'color-picker-popover',
    'heat-pop',
  ];
  for (const id of expectedIds) {
    const tagMatch = templateHtml.match(new RegExp(`<[^>]*\\bid="${id}"[^>]*>`));
    assert.ok(tagMatch, `expected element #${id} in template.html`);
    assert.match(tagMatch[0], /\bpopover="manual"/, `#${id} must declare popover="manual"`);
  }

  assert.match(stylesCss, /\[popover\]\{[\s\S]*inset:auto;[\s\S]*margin:0;/, 'styles.css must normalize [popover] UA inset/margin');
  assert.match(stylesCss, /\[popover\]::backdrop\{[\s\S]*pointer-events:none/, 'styles.css must keep [popover]::backdrop non-blocking');
  assert.match(stylesCss, /@supports selector\(:popover-open\)/, 'styles.css must hide closed popovers when :popover-open is supported');
  assert.match(stylesCss, /@starting-style\{[\s\S]*\.ag-panel\[popover\]:popover-open/, 'styles.css must keep @starting-style top-level for panel entrance');
  assert.match(stylesCss, /@starting-style\{[\s\S]*\.heat-popover\[popover\]:popover-open/, 'styles.css must keep @starting-style for heatmap popover fade-in');
});

test('usage and context panels promote to native Top Layer above split-pane sashes and stack sub-popovers above panels', async () => {
  const h = createRendererHarness({ supportPopover: true, supportMoveBefore: true });
  const panelTokens = h.shadow.getElementById('panel-tokens');
  const panelContext = h.shadow.getElementById('panel');
  const colorPicker = h.shadow.getElementById('color-picker-popover');

  assert.equal(h.topLayer.length, 0, 'no popovers should be in Top Layer on boot');

  // 1. Open usage panel (#panel-tokens): promoted to Top Layer without mutating host z-0 ancestor
  await h.shadow.getElementById('badge-tokens').click();
  assert.equal(panelTokens.hidden, false);
  assert.deepEqual(h.topLayer, [panelTokens], '#panel-tokens must enter Top Layer');
  assert.equal(h.paneWrap.style.zIndex, '', 'Top Layer panel must not need to mutate div.relative.z-0 zIndex');

  // 2. Open color picker from within usage panel: stacks above #panel-tokens in Top Layer
  h.api.openColorPicker('tokenAccent', null, 'Accent');
  assert.equal(colorPicker.hidden, false);
  assert.deepEqual(h.topLayer, [panelTokens, colorPicker], '#color-picker-popover must stack above #panel-tokens in Top Layer');

  // 3. Closing color picker keeps #panel-tokens in Top Layer
  h.api.closeColorPicker(true);
  assert.equal(colorPicker.hidden, true);
  assert.deepEqual(h.topLayer, [panelTokens]);

  // 4. Switching to context/settings panel swaps Top Layer cleanly
  await h.shadow.getElementById('badge').click();
  assert.equal(panelTokens.hidden, true);
  assert.equal(panelContext.hidden, false);
  assert.deepEqual(h.topLayer, [panelContext], '#panel must replace #panel-tokens in Top Layer');

  // 5. Clicking outside closes panel and clears Top Layer
  for (const fn of h.docListeners.get('click') || []) {
    fn({ composedPath: () => [h.body] });
  }
  assert.equal(panelContext.hidden, true);
  assert.deepEqual(h.topLayer, [], 'outside click must remove overlays from Top Layer');

  // 6. Dispose clears any remaining open Top Layer popovers
  await h.shadow.getElementById('badge-tokens').click();
  assert.deepEqual(h.topLayer, [panelTokens]);
  h.api.dispose();
  assert.deepEqual(h.topLayer, [], 'dispose() must demote open Top Layer popovers');
});

test('host reparenting preserves open Top Layer overlays via moveBefore or fallback re-promotion', async () => {
  // Case A: moveBefore supported while host stays connected -> atomic move keeps popovers open without disconnect
  const hMove = createRendererHarness({ supportPopover: true, supportMoveBefore: true });
  const pTokensA = hMove.shadow.getElementById('panel-tokens');
  await hMove.shadow.getElementById('badge-tokens').click();
  assert.deepEqual(hMove.topLayer, [pTokensA]);

  const prevMoveCalls = hMove.getMoveBeforeCalls();
  // Insert a new titlebar ahead of the old one while keeping the old titlebar (and host) connected
  const newTitlebar = new hMove.FakeElement('div');
  newTitlebar.className = 'flex w-full @container/titlebar';
  const newLeft = new hMove.FakeElement('div');
  const newRight = new hMove.FakeElement('div');
  newRight.className = 'flex items-center shrink-0';
  const nativeBtns = new hMove.FakeElement('div');
  newRight.appendChild(nativeBtns);
  newTitlebar.appendChild(newLeft);
  newTitlebar.appendChild(newRight);
  hMove.paneWrap.insertBefore(newTitlebar, hMove.titlebar);

  hMove.triggerMutation();
  assert.ok(hMove.getMoveBeforeCalls() > prevMoveCalls, 'should use moveBefore when host is connected and moveBefore is available');
  assert.equal(hMove.host.parentElement, newRight);
  assert.deepEqual(hMove.topLayer, [pTokensA], 'atomic moveBefore must keep #panel-tokens in Top Layer');
  hMove.api.dispose();

  // Case B: moveBefore unavailable (or host detached by React titlebar replacement) -> re-promotes in order
  const hFallback = createRendererHarness({ supportPopover: true, supportMoveBefore: false });
  const pTokensB = hFallback.shadow.getElementById('panel-tokens');
  const pickerB = hFallback.shadow.getElementById('color-picker-popover');
  await hFallback.shadow.getElementById('badge-tokens').click();
  hFallback.api.openColorPicker('tokenAccent', null, 'Accent');
  assert.deepEqual(hFallback.topLayer, [pTokensB, pickerB]);

  const fbTitlebar = new hFallback.FakeElement('div');
  fbTitlebar.className = 'flex w-full @container/titlebar';
  const fbLeft = new hFallback.FakeElement('div');
  const fbRight = new hFallback.FakeElement('div');
  fbRight.className = 'flex items-center shrink-0';
  fbRight.appendChild(new hFallback.FakeElement('div'));
  fbTitlebar.appendChild(fbLeft);
  fbTitlebar.appendChild(fbRight);
  hFallback.paneWrap.replaceChildren(fbTitlebar);

  hFallback.triggerMutation();
  assert.equal(hFallback.host.parentElement, fbRight);
  assert.deepEqual(
    hFallback.topLayer,
    [pTokensB, pickerB],
    'fallback reparenting must re-promote open overlays in exact stacking order'
  );
  hFallback.api.dispose();

  // Case C: synchronous ancestor reparenting (host stays connected inside titlebar, but Chromium evicts popovers)
  const hAncestor = createRendererHarness({ supportPopover: true, supportMoveBefore: true, deferTimers: true });
  const pTokensC = hAncestor.shadow.getElementById('panel-tokens');
  const pickerC = hAncestor.shadow.getElementById('color-picker-popover');
  pickerC.animate = () => {};
  await hAncestor.shadow.getElementById('badge-tokens').click();
  hAncestor.api.openColorPicker('tokenAccent', null, 'Accent');
  assert.deepEqual(hAncestor.topLayer, [pTokensC, pickerC]);

  const wrapper = new hAncestor.FakeElement('div');
  hAncestor.body.appendChild(wrapper);
  wrapper.appendChild(hAncestor.paneWrap);
  assert.equal(hAncestor.host.isConnected, true);
  assert.equal(hAncestor.titlebar.contains(hAncestor.host), true);
  assert.deepEqual(hAncestor.topLayer, [], 'ancestor insertBefore/appendChild evicts open popovers from Top Layer');

  hAncestor.triggerMutation();
  assert.deepEqual(
    hAncestor.topLayer,
    [pTokensC, pickerC],
    'MutationObserver must detect evicted popovers and re-promote them in stacking order'
  );

  // Closing color picker (data-closing="true") must not be re-promoted on subsequent ancestor move
  hAncestor.api.closeColorPicker(false);
  assert.equal(pickerC.getAttribute('data-closing'), 'true');
  const wrapper2 = new hAncestor.FakeElement('div');
  hAncestor.body.appendChild(wrapper2);
  wrapper2.appendChild(wrapper);
  hAncestor.triggerMutation();
  assert.deepEqual(hAncestor.topLayer, [pTokensC], 'closing color picker must not be re-promoted into Top Layer');
  hAncestor.flushTimers();
  hAncestor.api.dispose();
});

test('switching panels immediately demotes heatmap tooltip and color picker without dangling popovers', async () => {
  const h = createRendererHarness({ supportPopover: true, supportMoveBefore: true, deferTimers: true });
  const panelTokens = h.shadow.getElementById('panel-tokens');
  const panelContext = h.shadow.getElementById('panel');
  const colorPicker = h.shadow.getElementById('color-picker-popover');
  const heatPop = h.shadow.getElementById('heat-pop');
  colorPicker.animate = () => {};

  await h.shadow.getElementById('badge-tokens').click();
  h.api.openColorPicker('tokenAccent', null, 'Accent');
  heatPop.showPopover();
  heatPop.style.opacity = '1';
  assert.deepEqual(h.topLayer, [panelTokens, colorPicker, heatPop]);

  // Switching to #panel must immediately demote both #heat-pop and #color-picker-popover
  await h.shadow.getElementById('badge').click();
  assert.equal(panelTokens.hidden, true);
  assert.equal(panelContext.hidden, false);
  assert.equal(colorPicker.hidden, true);
  assert.equal(heatPop.style.opacity, '0');
  assert.deepEqual(h.topLayer, [panelContext], 'switching to #panel must leave only #panel in Top Layer');

  // Closing #panel while color picker is open must immediately demote both
  h.api.openColorPicker('panelBg', null, 'Background');
  assert.deepEqual(h.topLayer, [panelContext, colorPicker]);
  await h.shadow.getElementById('badge').click();
  assert.equal(panelContext.hidden, true);
  assert.equal(colorPicker.hidden, true);
  assert.deepEqual(h.topLayer, [], 'closing #panel must immediately demote #color-picker-popover too');
  h.api.dispose();
});

test('fallback stacking elevation raises div.relative.z-0 above high-z split sashes when Popover API is unavailable', async () => {
  const h = createRendererHarness({ supportPopover: false, supportMoveBefore: false });
  const panelTokens = h.shadow.getElementById('panel-tokens');

  await h.shadow.getElementById('badge-tokens').click();
  assert.equal(panelTokens.hidden, false);
  assert.equal(
    h.paneWrap.style.zIndex,
    '2147483000',
    'fallback elevation must exceed z-40/z-50 split-pane sashes'
  );

  await h.shadow.getElementById('badge-tokens').click();
  assert.equal(panelTokens.hidden, true);
  assert.equal(h.paneWrap.style.zIndex, '', 'closing panel must restore ancestor zIndex');
  h.api.dispose();
});

test('accounts-popover and model-shortcuts-popover promote to native Top Layer above open #panel', async () => {
  const accountSwitcherSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'account-switcher.js'), 'utf8');
  const modelQuotaSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'model-quota.js'), 'utf8');

  assert.match(accountSwitcherSrc, /id="accounts-popover"[^>]*\bpopover="manual"/, '#accounts-popover must declare popover="manual"');
  assert.match(accountSwitcherSrc, /\[popover\]\{[\s\S]*inset:auto;[\s\S]*margin:0;[\s\S]*padding:0;/, 'account-switcher must normalize [popover] UA styles');
  assert.match(modelQuotaSrc, /id="model-shortcuts-popover"[^>]*\bpopover="manual"/, '#model-shortcuts-popover must declare popover="manual"');
  assert.match(modelQuotaSrc, /\[popover\]\{[\s\S]*inset:auto;[\s\S]*margin:0;[\s\S]*padding:0;/, 'model-quota must normalize [popover] UA styles');

  const h = createRendererHarness({
    supportPopover: true,
    supportMoveBefore: true,
    extraApi: {
      getAccountsStatus: async () => ({
        ok: true,
        supported: true,
        hasActiveToken: true,
        activeEmail: 'user@example.com',
        activeTierName: 'Google AI Ultra 20x',
        activeProfileId: 'user@example.com',
        currentUnsaved: false,
        agyCliRunning: false,
        profiles: [
          { id: 'user@example.com', email: 'user@example.com', tierName: 'Google AI Ultra 20x', isActive: true, vaultPresent: true },
        ],
      }),
    },
  });
  await new Promise((r) => setImmediate(r));

  const panelContext = h.shadow.getElementById('panel');
  await h.shadow.getElementById('badge').click();
  assert.deepEqual(h.topLayer, [panelContext], '#panel should be in Top Layer');

  // Opening #accounts-popover while #panel is open stacks it ABOVE #panel in Top Layer
  h.api.openAccountsPopoverForTest();
  const accountsHost = h.body.getElementById('ag-accounts-host');
  const accountsPopover = accountsHost.shadowRoot.getElementById('accounts-popover');
  assert.equal(accountsPopover.hidden, false);
  assert.deepEqual(h.topLayer, [panelContext, accountsPopover], '#accounts-popover must stack above #panel in Top Layer');

  // Clicking inside accountsHost must not close #panel behind it
  for (const fn of h.docListeners.get('click') || []) {
    fn({ composedPath: () => [accountsPopover, accountsHost, h.body] });
  }
  assert.equal(panelContext.hidden, false, 'clicking inside accountsHost must keep #panel open');

  // Opening shortcuts popover closes accounts popover and stacks #model-shortcuts-popover above #panel
  const trigger = new h.FakeElement('button');
  trigger.setAttribute('data-testid', 'model-selector-trigger');
  trigger.textContent = 'Gemini 4 Neon (High)';
  h.body.appendChild(trigger);
  h.api.renderModelQuotaForTest(true);
  const quotaHost = h.body.getElementById('ag-model-quota-host');
  assert.ok(quotaHost, '#ag-model-quota-host should be mounted');
  const shortcutsBtn = quotaHost.shadowRoot.getElementById('model-quota-shortcuts-btn');
  await shortcutsBtn.click();
  const shortcutsHost = h.body.getElementById('ag-model-shortcuts-host');
  const shortcutsPopover = shortcutsHost.shadowRoot.getElementById('model-shortcuts-popover');
  assert.equal(accountsPopover.hidden, true);
  assert.equal(shortcutsPopover.hidden, false);
  assert.deepEqual(h.topLayer, [panelContext, shortcutsPopover], '#model-shortcuts-popover must stack above #panel in Top Layer');

  // Clicking inside shortcutsHost must not close #panel behind it
  for (const fn of h.docListeners.get('click') || []) {
    fn({ composedPath: () => [shortcutsPopover, shortcutsHost, h.body] });
  }
  assert.equal(panelContext.hidden, false, 'clicking inside shortcutsHost must keep #panel open');

  // Dispose demotes all open popovers cleanly
  h.api.dispose();
  assert.deepEqual(h.topLayer, [], 'dispose() must demote accounts and shortcuts popovers from Top Layer');
});
