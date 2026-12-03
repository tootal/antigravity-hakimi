'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const asarEngine = require(path.join(ROOT, 'payload', 'dist', 'asar-engine.js'));
const { packHakimiAsar } = require(path.join(ROOT, 'payload', 'dist', 'hakimi-asar-packer.js'));
const { cleanUtilsSource, verifyCleanStructure, TAGS } = require(path.join(ROOT, 'payload', 'dist', 'modular-installer.js'));
const { loadModulesConfig, saveModulesConfig, inspectDiskModules } = require(path.join(ROOT, 'payload', 'dist', 'modules-config.js'));
const powerSave = require(path.join(ROOT, 'payload', 'dist', 'hakimi-power-save.js'));

function withTempStateDir(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-power-save-'));
  const prev = process.env.AG_METER_STATE_DIR;
  process.env.AG_METER_STATE_DIR = tmp;
  powerSave.resetSleepBlockerBindingForTest();
  try {
    return fn(tmp);
  } finally {
    powerSave.resetSleepBlockerBindingForTest();
    if (prev === undefined) delete process.env.AG_METER_STATE_DIR;
    else process.env.AG_METER_STATE_DIR = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function createFakePowerSaveBlocker() {
  let nextId = 0; // Intentionally start at 0 to verify falsy ID handling
  const started = new Map();
  const events = [];
  return {
    events,
    started,
    start(type) {
      const id = nextId++;
      started.set(id, type);
      events.push({ action: 'start', id, type });
      return id;
    },
    stop(id) {
      started.delete(id);
      events.push({ action: 'stop', id });
    },
    isStarted(id) {
      return started.has(id);
    },
  };
}

function createOfficialStyleSleepBlocker(psb) {
  class SleepBlocker {
    constructor() {
      this.currentBlockerId = null;
    }
    static getInstance() {
      if (!SleepBlocker.instance) {
        SleepBlocker.instance = new SleepBlocker();
      }
      return SleepBlocker.instance;
    }
    shouldKeepComputerAwake(keep) {
      if (keep) {
        if (this.currentBlockerId === null) {
          this.currentBlockerId = psb.start('prevent-display-sleep');
        }
      } else if (this.currentBlockerId !== null) {
        psb.stop(this.currentBlockerId);
        this.currentBlockerId = null;
      }
    }
  }
  return SleepBlocker;
}

test('hakimi-power-save defaults to prevent-app-suspension, switches live without gap, and handles blocker ID 0', () => {
  withTempStateDir((stateDir) => {
    const psb = createFakePowerSaveBlocker();
    const SleepBlocker = createOfficialStyleSleepBlocker(psb);

    assert.equal(powerSave.patchSleepBlocker(SleepBlocker, psb), true);

    // Native Keep computer awake starts OFF
    const initial = powerSave.getSleepBlockerSettings();
    assert.deepEqual(initial, {
      keepDisplayAwake: false,
      mode: 'prevent-app-suspension',
      nativeKeepAwakeActive: false,
      activeBlockerType: null,
      patched: true,
    });

    // Native turns ON -> should use prevent-app-suspension (ID 0!)
    SleepBlocker.getInstance().shouldKeepComputerAwake(true);
    assert.equal(SleepBlocker.getInstance().currentBlockerId, 0);
    assert.equal(psb.started.get(0), 'prevent-app-suspension');
    assert.deepEqual(powerSave.getSleepBlockerSettings(), {
      keepDisplayAwake: false,
      mode: 'prevent-app-suspension',
      nativeKeepAwakeActive: true,
      activeBlockerType: 'prevent-app-suspension',
      patched: true,
    });

    // Live toggle ON (keepDisplayAwake: true) -> starts prevent-display-sleep FIRST, then stops ID 0
    const kept = powerSave.saveSleepBlockerSettings({ keepDisplayAwake: true });
    assert.deepEqual(kept, {
      keepDisplayAwake: true,
      mode: 'prevent-display-sleep',
      nativeKeepAwakeActive: true,
      activeBlockerType: 'prevent-display-sleep',
      patched: true,
    });
    assert.equal(SleepBlocker.getInstance().currentBlockerId, 1);
    assert.deepEqual([...psb.started.entries()], [[1, 'prevent-display-sleep']]);
    assert.deepEqual(psb.events.slice(-2), [
      { action: 'start', id: 1, type: 'prevent-display-sleep' },
      { action: 'stop', id: 0 },
    ]);

    // Live toggle back OFF -> switches back to prevent-app-suspension
    const allowed = powerSave.saveSleepBlockerSettings({ keepDisplayAwake: false });
    assert.equal(allowed.keepDisplayAwake, false);
    assert.equal(allowed.activeBlockerType, 'prevent-app-suspension');
    assert.equal(SleepBlocker.getInstance().currentBlockerId, 2);
    assert.deepEqual([...psb.started.entries()], [[2, 'prevent-app-suspension']]);

    // Native turns OFF -> stops active blocker
    SleepBlocker.getInstance().shouldKeepComputerAwake(false);
    assert.equal(SleepBlocker.getInstance().currentBlockerId, null);
    assert.equal(psb.started.size, 0);
    assert.equal(powerSave.getSleepBlockerSettings().nativeKeepAwakeActive, false);

    // Changing setting while native is OFF persists without starting a blocker
    const savedWhileOff = powerSave.saveSleepBlockerSettings({ keepDisplayAwake: true });
    assert.equal(savedWhileOff.keepDisplayAwake, true);
    assert.equal(savedWhileOff.nativeKeepAwakeActive, false);
    assert.equal(psb.started.size, 0);

    // When native later turns ON, saved preference takes effect immediately
    SleepBlocker.getInstance().shouldKeepComputerAwake(true);
    assert.equal(psb.started.get(SleepBlocker.getInstance().currentBlockerId), 'prevent-display-sleep');

    // Other modules.json updates preserve sleepBlocker
    const cfg = loadModulesConfig();
    cfg.modules.chinese.language = 'en';
    saveModulesConfig(cfg);
    assert.equal(loadModulesConfig().sleepBlocker.keepDisplayAwake, true);

    // Malformed sleepBlocker value in modules.json sanitizes safely to default false
    const cfgPath = path.join(stateDir, 'modules.json');
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    raw.sleepBlocker = 'corrupted';
    fs.writeFileSync(cfgPath, JSON.stringify(raw), 'utf8');
    assert.deepEqual(loadModulesConfig().sleepBlocker, { keepDisplayAwake: false });
  });
});

test('patchSleepBlocker reconciles an already-started SleepBlocker singleton immediately', () => {
  withTempStateDir(() => {
    const psb = createFakePowerSaveBlocker();
    const SleepBlocker = createOfficialStyleSleepBlocker(psb);

    // Simulate official blocker started before patch runs
    SleepBlocker.getInstance().shouldKeepComputerAwake(true);
    assert.deepEqual([...psb.started.entries()], [[0, 'prevent-display-sleep']]);

    // Patching reconciles to default prevent-app-suspension
    powerSave.patchSleepBlocker(SleepBlocker, psb);
    assert.deepEqual([...psb.started.entries()], [[1, 'prevent-app-suspension']]);
    assert.equal(powerSave.getSleepBlockerSettings().activeBlockerType, 'prevent-app-suspension');
  });
});

test('packHakimiAsar injects SleepBlocker hook cleanly, round-trips without duplication, and patches runtime SleepBlocker', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sleep-asar-'));
  try {
    const srcTree = path.join(tmp, 'src');
    fs.mkdirSync(path.join(srcTree, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(srcTree, 'node_modules', 'chrome-devtools-mcp', 'build'), { recursive: true });
    fs.writeFileSync(path.join(srcTree, 'package.json'), JSON.stringify({ name: 'antigravity', main: 'dist/main.js' }));
    fs.writeFileSync(path.join(srcTree, 'dist', 'main.js'), '"use strict";\n');
    fs.writeFileSync(path.join(srcTree, 'dist', 'preload.js'), '"use strict";\n');
    fs.writeFileSync(path.join(srcTree, 'node_modules', 'chrome-devtools-mcp', 'build', 'index.js'), 'console.log(1);\n');

    const baseUtils = [
      '"use strict";',
      'const electron_1 = require("electron");',
      'const constants_1 = { WINDOW_ORIGIN: "http://127.0.0.1" };',
      'function createWindow(url, storageManager) {',
      '    const win = { loadURL() {} };',
      '    void win.loadURL(url);',
      '    return win;',
      '}',
      'const showOrCreateWindow = (port) => {',
      '    const wins = [];',
      '    if (wins.length > 0) {',
      '        wins[0].focus();',
      '    } else {',
      '        createWindow(`${constants_1.WINDOW_ORIGIN}:${port}/`);',
      '    }',
      '};',
      'class SleepBlocker {',
      '    constructor() {',
      '        this.currentBlockerId = null;',
      '    }',
      '    static getInstance() {',
      '        if (!SleepBlocker.instance) SleepBlocker.instance = new SleepBlocker();',
      '        return SleepBlocker.instance;',
      '    }',
      '    shouldKeepComputerAwake(keep) {',
      '        if (keep) {',
      '            if (this.currentBlockerId === null) {',
      '                this.currentBlockerId = electron_1.powerSaveBlocker.start(\'prevent-display-sleep\');',
      '            }',
      '        } else if (this.currentBlockerId !== null) {',
      '            electron_1.powerSaveBlocker.stop(this.currentBlockerId);',
      '            this.currentBlockerId = null;',
      '        }',
      '    }',
      '}',
      'exports.SleepBlocker = SleepBlocker;',
      'function setupNodeWrapper(env) {',
      '    return env;',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(srcTree, 'dist', 'utils.js'), baseUtils, 'utf8');

    const srcAsar = path.join(tmp, 'src.asar');
    asarEngine.builtinAsar.createPackageWithOptions(srcTree, srcAsar, { unpackDir: '**/chrome-devtools-mcp' });

    const stateDir = path.join(tmp, 'state');
    const destAsar = path.join(tmp, 'Hakimi.app', 'Contents', 'Resources', 'app.asar');
    const res = packHakimiAsar({ srcAsar, destAsar, stateDir, skipConfig: true });
    assert.equal(res.ok, true);
    assert.equal(res.inspect.sleepBlockerSupported, true);
    assert.equal(res.inspect.sleepBlockerReady, true);

    const packedUtils = asarEngine.builtinAsar.extractFile(destAsar, 'dist/utils.js').toString('utf8');
    assert.ok(packedUtils.includes(TAGS.SLEEP_BLOCKER_START));
    assert.ok(packedUtils.includes(TAGS.SLEEP_BLOCKER_END));
    const cleaned = cleanUtilsSource(packedUtils);
    assert.equal(verifyCleanStructure(cleaned), true);
    assert.equal(cleaned.includes('hakimi-power-save'), false);

    // Repack must not duplicate hook
    fs.cpSync(`${srcAsar}.unpacked`, `${destAsar}.unpacked`, { recursive: true });
    const repackedAsar = path.join(tmp, 'Repacked.app', 'Contents', 'Resources', 'app.asar');
    packHakimiAsar({ srcAsar: destAsar, destAsar: repackedAsar, stateDir, skipConfig: true });
    const repackedUtils = asarEngine.builtinAsar.extractFile(repackedAsar, 'dist/utils.js').toString('utf8');
    assert.equal(repackedUtils.split(TAGS.SLEEP_BLOCKER_START).length - 1, 1);
    assert.equal(inspectDiskModules(repackedAsar).sleepBlockerReady, true);

    // Execute injected dist/utils.js in VM and verify SleepBlocker uses prevent-app-suspension by default
    const psb = createFakePowerSaveBlocker();
    const prevState = process.env.AG_METER_STATE_DIR;
    process.env.AG_METER_STATE_DIR = stateDir;
    powerSave.resetSleepBlockerBindingForTest();
    try {
      const modExports = {};
      vm.runInNewContext(packedUtils, {
        exports: modExports,
        module: { exports: modExports },
        console: { log() {}, warn() {} },
        require(id) {
          if (id === 'electron') return { powerSaveBlocker: psb };
          if (id === './hakimi-power-save') return powerSave;
          throw new Error(`Unexpected require: ${id}`);
        },
      });
      modExports.SleepBlocker.getInstance().shouldKeepComputerAwake(true);
      assert.deepEqual([...psb.started.entries()], [[0, 'prevent-app-suspension']]);
    } finally {
      powerSave.resetSleepBlockerBindingForTest();
      if (prevState === undefined) delete process.env.AG_METER_STATE_DIR;
      else process.env.AG_METER_STATE_DIR = prevState;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('handleSleepBlockerSettings IPC rejects non-local frames and Remote SSH, and updates local config', async () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (id, ...args) {
    if (id === './remote/windowBackends') {
      return { remoteBackendOf: (sender) => (sender.remote ? { kind: 'ssh', hostId: 'test-host' } : null) };
    }
    return originalLoad.call(this, id, ...args);
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sleep-ipc-'));
  const prevState = process.env.AG_METER_STATE_DIR;
  process.env.AG_METER_STATE_DIR = tmp;
  powerSave.resetSleepBlockerBindingForTest();
  try {
    const { handleSleepBlockerSettings } = require(path.join(ROOT, 'payload', 'dist', 'meter-main.js'));
    await assert.rejects(
      handleSleepBlockerSettings({ sender: { getURL: () => 'https://example.com' } }),
      /本机/
    );

    const remoteEv = { sender: { remote: true, getURL: () => 'http://127.0.0.1:1234/' } };
    for (const input of [undefined, { keepDisplayAwake: true }]) {
      const res = await handleSleepBlockerSettings(remoteEv, input);
      assert.equal(res.ok, false);
      assert.match(res.error, /本机/);
    }

    const localEv = { sender: { remote: false, getURL: () => 'http://127.0.0.1:1234/' } };
    const readRes = await handleSleepBlockerSettings(localEv);
    assert.equal(readRes.ok, true);
    assert.equal(readRes.data.keepDisplayAwake, false);
    assert.equal(readRes.data.mode, 'prevent-app-suspension');

    const saveRes = await handleSleepBlockerSettings(localEv, { keepDisplayAwake: true });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.data.keepDisplayAwake, true);
    assert.equal(saveRes.data.mode, 'prevent-display-sleep');
  } finally {
    powerSave.resetSleepBlockerBindingForTest();
    if (prevState === undefined) delete process.env.AG_METER_STATE_DIR;
    else process.env.AG_METER_STATE_DIR = prevState;
    Module._load = originalLoad;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function mountRendererForSettings({ isRemote = false, sleepBlockerImpl = null } = {}) {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.nodeType = 1;
      this.id = '';
      this.className = '';
      this.attributes = new Map();
      this.dataset = {};
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.shadowRoot = null;
      this._listeners = new Map();
      this._textContent = '';
      this.style = {
        _props: new Map(),
        setProperty(k, v) { this._props.set(k, String(v)); },
        getPropertyValue(k) { return this._props.get(k) || ''; },
        removeProperty(k) { this._props.delete(k); },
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
        contains: (c) => String(this.className || '').split(/\s+/).includes(c),
      };
    }
    get textContent() { return this._textContent; }
    set textContent(v) { this._textContent = String(v ?? ''); }
    set innerHTML(html) {
      this.children = [];
      const stripped = String(html || '').replace(/<style\b[\s\S]*?<\/style>/gi, '');
      const tagRe = /<([a-z][a-z0-9-]*)\b([^>]*)>/gi;
      let m;
      while ((m = tagRe.exec(stripped)) !== null) {
        const child = new FakeEl(m[1]);
        const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
        let am;
        while ((am = attrRe.exec(m[2] || '')) !== null) {
          child.setAttribute(am[1], am[2] ?? '');
          if (am[1] === 'hidden') child.hidden = true;
          if (am[1] === 'disabled') child.disabled = true;
        }
        child.parentElement = this;
        child.parentNode = this;
        this.children.push(child);
      }
    }
    attachShadow() {
      this.shadowRoot = new FakeEl('shadow-root');
      return this.shadowRoot;
    }
    getBoundingClientRect() { return { left: 0, top: 0, width: 200, height: 28, right: 200, bottom: 28 }; }
    focus() {}
    blur() {}
    setAttribute(k, v) {
      const val = String(v);
      this.attributes.set(k, val);
      if (k === 'id') this.id = val;
      if (k === 'class') this.className = val;
      if (k === 'hidden') this.hidden = true;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = val;
      }
    }
    getAttribute(k) {
      if (k === 'id' && this.id) return this.id;
      if (k === 'class' && this.className) return this.className;
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    hasAttribute(k) { return this.attributes.has(k) || (k === 'id' && Boolean(this.id)); }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'hidden') this.hidden = false;
    }
    appendChild(child) {
      if (!child) return child;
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
      for (const c of this.children) {
        c.parentElement = null;
        c.parentNode = null;
      }
      this.children = [];
      for (const n of nodes) {
        if (n) this.appendChild(n);
      }
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this._listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
    async click() {
      if (this.disabled) return;
      const arr = this._listeners.get('click') || [];
      for (const fn of arr) {
        await fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
      }
    }
    getElementById(id) {
      for (const c of this.children) {
        if (c.id === id) return c;
        const found = c.getElementById(id);
        if (found) return found;
      }
      return null;
    }
    querySelector() { return null; }
    querySelectorAll(sel) {
      const out = [];
      const attrMatch = String(sel || '').match(/^\[([a-zA-Z0-9_-]+)\]$/);
      const walk = (node) => {
        for (const c of node.children) {
          if (attrMatch && c.hasAttribute(attrMatch[1])) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    closest() { return null; }
  }

  const doc = {
    hidden: false,
    documentElement: new FakeEl('html'),
    head: new FakeEl('head'),
    body: new FakeEl('body'),
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (_ns, tag) => new FakeEl(tag),
    getElementById(id) {
      return this.documentElement.getElementById(id);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };

  const api = {
    getSettings: async () => ({ ok: true, uiPreferences: {} }),
    saveSettings: async () => ({ ok: true }),
    getModulesStatus: async () => ({ ok: true, data: { modules: { chinese: { enabled: true, language: 'zh-CN' } } } }),
    getCliUnlockStatus: async () => ({ ok: true, data: { found: false } }),
    getHakimiUpgradeStatus: async () => ({ ok: true, supported: true, status: 'idle', installed: {} }),
    getHakimiIconStatus: async () => ({ ok: true, supported: false }),
    networkSettings: async () => ({ ok: true, data: { enabled: false, url: '', restartRequired: false } }),
  };
  if (sleepBlockerImpl !== false) {
    api.sleepBlockerSettings = sleepBlockerImpl || (async () => ({
      ok: true,
      data: {
        keepDisplayAwake: false,
        mode: 'prevent-app-suspension',
        nativeKeepAwakeActive: true,
        activeBlockerType: 'prevent-app-suspension',
        patched: true,
      },
    }));
  }

  const sandbox = {
    document: doc,
    AbortController,
    console: { log() {}, warn() {}, error() {} },
    location: { protocol: 'https:', hostname: '127.0.0.1', pathname: '/c/11111111-1111-1111-1111-111111111111', href: 'https://127.0.0.1/c/11111111-1111-1111-1111-111111111111' },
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
    fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
    contextMeterAPI: api,
    __AGContextMeterRemote: isRemote ? { kind: 'ssh', hostId: 'box-1', label: 'box-1' } : null,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const code = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'meter-renderer.js' });
  const host = doc.getElementById('ag-context-meter');
  return { meter: sandbox.__AGContextMeter, shadow: host.shadowRoot };
}

test('settings cards default to compact collapsed rows and expand/collapse independently on header click', async () => {
  const { meter, shadow } = mountRendererForSettings();
  try {
    await new Promise(setImmediate);
    const collapsedState = meter.getSettingsCardsCollapsedStateForTest();
    const expectedCards = [
      'hakimi-upgrade-card',
      'sleep-blocker-card',
      'network-settings-card',
      'client-lang-card',
      'cli-unlock-card',
      'accounts-settings-card',
      'hakimi-icon-card',
      'conv-actions-card',
    ];
    for (const cardId of expectedCards) {
      assert.equal(collapsedState[cardId], true, `${cardId} should start collapsed`);
      assert.equal(shadow.getElementById(cardId).getAttribute('data-collapsed'), 'true');
    }

    // Expand sleep-blocker card by clicking its header toggle button
    const sleepToggle = shadow.getElementById('btn-collapse-sleep-blocker');
    const sleepBody = shadow.getElementById('sleep-blocker-body');
    const sleepCard = shadow.getElementById('sleep-blocker-card');
    assert.equal(sleepToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(sleepBody.hidden, true);

    await sleepToggle.click();
    assert.equal(sleepToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(sleepBody.hidden, false);
    assert.equal(sleepCard.getAttribute('data-collapsed'), 'false');

    // Other cards remain collapsed
    assert.equal(shadow.getElementById('network-settings-body').hidden, true);
    assert.equal(shadow.getElementById('hakimi-upgrade-body').hidden, true);

    // Clicking again collapses it back
    await sleepToggle.click();
    assert.equal(sleepToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(sleepBody.hidden, true);
    assert.equal(sleepCard.getAttribute('data-collapsed'), 'true');
  } finally {
    meter.dispose();
  }
});

test('sleep-blocker card toggles live, syncs trilingual badges, hides on SSH, and degrades cleanly without bridge', async () => {
  let state = {
    keepDisplayAwake: false,
    mode: 'prevent-app-suspension',
    nativeKeepAwakeActive: true,
    activeBlockerType: 'prevent-app-suspension',
    patched: true,
  };
  let calls = 0;

  const local = mountRendererForSettings({
    isRemote: false,
    sleepBlockerImpl: async (input) => {
      calls++;
      if (input && typeof input === 'object') {
        const keep = input.keepDisplayAwake === true;
        state = {
          keepDisplayAwake: keep,
          mode: keep ? 'prevent-display-sleep' : 'prevent-app-suspension',
          nativeKeepAwakeActive: true,
          activeBlockerType: keep ? 'prevent-display-sleep' : 'prevent-app-suspension',
          patched: true,
        };
      }
      return { ok: true, data: { ...state } };
    },
  });
  try {
    await new Promise(setImmediate);
    const card = local.shadow.getElementById('sleep-blocker-card');
    const toggle = local.shadow.getElementById('btn-toggle-keep-display-awake');
    const badge = local.shadow.getElementById('sleep-blocker-badge');
    const note = local.shadow.getElementById('sleep-blocker-status-note');

    assert.equal(card.hidden, false);
    assert.equal(toggle.disabled, false);
    assert.equal(toggle.getAttribute('aria-checked'), 'false');
    assert.equal(badge.textContent, '允许熄屏');
    assert.ok(badge.className.includes('pill-ok'));
    assert.ok(note.textContent.includes('prevent-app-suspension'));

    // Toggle ON -> keeps display awake immediately
    await toggle.click();
    assert.equal(toggle.getAttribute('aria-checked'), 'true');
    assert.equal(badge.textContent, '保持常亮');
    assert.ok(badge.className.includes('pill-warn'));
    assert.ok(note.textContent.includes('prevent-display-sleep'));

    // Language switch updates badge & status text
    await local.meter.setPanelLanguage('zh-TW', { persist: false });
    assert.equal(badge.textContent, '保持常亮');
    assert.ok(note.textContent.includes('目前生效'));
    await local.meter.setPanelLanguage('en', { persist: false });
    assert.equal(badge.textContent, 'Keep display awake');
    assert.ok(note.textContent.includes('prevent-display-sleep'));

    // Toggle back OFF
    await toggle.click();
    assert.equal(toggle.getAttribute('aria-checked'), 'false');
    assert.equal(badge.textContent, 'Allow display sleep');
  } finally {
    local.meter.dispose();
  }

  // Remote SSH hides card and never calls IPC
  let remoteCalls = 0;
  const remote = mountRendererForSettings({
    isRemote: true,
    sleepBlockerImpl: async () => {
      remoteCalls++;
      return { ok: true, data: state };
    },
  });
  try {
    await new Promise(setImmediate);
    assert.equal(remote.shadow.getElementById('sleep-blocker-card').hidden, true);
    assert.equal(remoteCalls, 0);
  } finally {
    remote.meter.dispose();
  }

  // Missing bridge degrades cleanly
  const noBridge = mountRendererForSettings({ isRemote: false, sleepBlockerImpl: false });
  try {
    await new Promise(setImmediate);
    assert.equal(noBridge.shadow.getElementById('btn-toggle-keep-display-awake').disabled, true);
    assert.ok(noBridge.shadow.getElementById('sleep-blocker-badge').textContent.includes('读取失败'));
  } finally {
    noBridge.meter.dispose();
  }
  assert.ok(calls >= 3);
});
