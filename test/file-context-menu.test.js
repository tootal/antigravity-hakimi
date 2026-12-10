'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const { buildRenderer } = require(path.join(ROOT, 'scripts', 'build-renderer.js'));
const { PAYLOAD_FILES } = require(path.join(ROOT, 'scripts', 'pack-hakimi-asar.js'));
const fileActions = require(path.join(ROOT, 'payload', 'dist', 'meter-file-actions.js'));
const meterMain = require(path.join(ROOT, 'payload', 'dist', 'meter-main.js'));
const modularInstaller = require(path.join(ROOT, 'payload', 'dist', 'modular-installer.js'));

const ACTIVE_ID = '11111111-2222-3333-4444-555555555555';

function createDomHarness() {
  class TextNode {
    constructor(val) {
      this.nodeType = 3;
      this.nodeValue = String(val ?? '');
      this.parentNode = null;
      this.parentElement = null;
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.childNodes.indexOf(this);
      if (i >= 0) this.parentNode.childNodes.splice(i, 1);
      this.parentNode = this.parentElement = null;
    }
  }

  class El {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.nodeType = 1;
      this.id = '';
      this.className = '';
      this.attributes = new Map();
      this.childNodes = [];
      this.parentElement = null;
      this.parentNode = null;
      this.hidden = false;
      this.disabled = false;
      this.title = '';
      this.style = { setProperty() {}, getPropertyValue: () => '', removeProperty() {} };
      this.rect = { left: 120, top: 180, width: 220, height: 180, right: 340, bottom: 360 };
      this.listeners = new Map();
      this._innerHTML = '';
      this.classList = {
        add: (...c) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...c])].join(' '); },
        remove: (...c) => { this.className = this.className.split(/\s+/).filter((x) => x && !c.includes(x)).join(' '); },
        toggle: (c, f) => { const n = f === undefined ? !this.classList.contains(c) : Boolean(f); n ? this.classList.add(c) : this.classList.remove(c); return n; },
        contains: (c) => this.className.split(/\s+/).includes(c),
      };
    }
    get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
    get firstChild() { return this.childNodes[0] || null; }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement || cur === doc.body) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get textContent() {
      return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
    }
    set textContent(v) {
      this.childNodes.forEach((c) => { c.parentElement = c.parentNode = null; });
      this.childNodes = [];
      const s = String(v ?? '');
      if (s) this.appendChild(new TextNode(s));
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      this._innerHTML = String(v ?? '');
      this.childNodes = [];
      for (const m of this._innerHTML.matchAll(/<([a-zA-Z0-9-]+)([^>]*)>([^<]*)/g)) {
        if (m[1].toLowerCase() === 'style') continue;
        const c = new El(m[1]);
        for (const a of m[2].matchAll(/([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g)) {
          c.setAttribute(a[1], a[2] ?? '');
          if (a[1] === 'hidden') c.hidden = true;
        }
        if (m[3]) c.textContent = m[3];
        c.parentElement = c.parentNode = this;
        this.childNodes.push(c);
      }
    }
    appendChild(child) {
      if (child.parentNode && child.parentNode !== this) child.remove?.();
      child.parentNode = this;
      child.parentElement = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.remove?.();
      child.parentNode = this;
      child.parentElement = this;
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = this.parentElement = null;
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    replaceChildren(...nodes) {
      this.childNodes.forEach((c) => { c.parentElement = c.parentNode = null; });
      this.childNodes = [];
      for (const n of nodes) if (n) this.appendChild(n);
    }
    setAttribute(k, v) {
      const sv = String(v);
      this.attributes.set(k, sv);
      if (k === 'id') this.id = sv;
      if (k === 'class') this.className = sv;
      if (k === 'title') this.title = sv;
    }
    getAttribute(k) {
      if (k === 'id') return this.id || this.attributes.get('id') || null;
      if (k === 'class') return this.className || this.attributes.get('class') || null;
      if (k === 'title') return this.title || this.attributes.get('title') || null;
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'id') this.id = '';
      if (k === 'class') this.className = '';
      if (k === 'title') this.title = '';
    }
    hasAttribute(k) {
      return this.attributes.has(k) || (k === 'id' && Boolean(this.id)) || (k === 'title' && Boolean(this.title));
    }
    getBoundingClientRect() { return { ...this.rect }; }
    attachShadow() {
      const root = new El('shadow-root');
      root.getElementById = (id) => root.querySelector(`#${id}`);
      this.shadowRoot = root;
      return root;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(evt) {
      const e = evt && typeof evt === 'object' ? evt : { type: String(evt) };
      e.target = e.target || this;
      e.currentTarget = this;
      e.preventDefault = e.preventDefault || (() => { e.defaultPrevented = true; });
      e.stopPropagation = e.stopPropagation || (() => { e.propagationStopped = true; });
      for (const fn of [...(this.listeners.get(e.type) || [])]) fn(e);
      return !e.defaultPrevented;
    }
    click() { return this.dispatchEvent({ type: 'click' }); }
    matches(sel) {
      return String(sel || '').split(',').map((s) => s.trim()).filter(Boolean).some((part) => {
        const tokens = part.split(/\s+/).filter(Boolean);
        if (!tokens.length) return false;
        const leaf = tokens[tokens.length - 1];
        if (!matchesSimple(this, leaf)) return false;
        let cur = this.parentElement;
        for (let i = tokens.length - 2; i >= 0; i -= 1) {
          while (cur && !matchesSimple(cur, tokens[i])) cur = cur.parentElement;
          if (!cur) return false;
          cur = cur.parentElement;
        }
        return true;
      });
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            if (c.matches(sel)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  function matchesSimple(el, sel) {
    let rest = sel.trim();
    if (!rest) return false;
    const tagMatch = rest.match(/^([a-zA-Z0-9-]+)/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest) {
      const idM = rest.match(/^#([a-zA-Z0-9_-]+)/);
      if (idM) { if (el.id !== idM[1]) return false; rest = rest.slice(idM[0].length); continue; }
      const clsM = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (clsM) { if (!el.classList.contains(clsM[1])) return false; rest = rest.slice(clsM[0].length); continue; }
      const attrM = rest.match(/^\[([a-zA-Z0-9_-]+)(?:(\^|\*)?="([^"]*)")?\]/);
      if (attrM) {
        const [, k, op, v] = attrM;
        const actual = el.getAttribute(k);
        if (v === undefined) { if (!el.hasAttribute(k)) return false; }
        else if (op === '^') { if (!String(actual || '').startsWith(v)) return false; }
        else if (op === '*') { if (!String(actual || '').includes(v)) return false; }
        else if (actual !== v) return false;
        rest = rest.slice(attrM[0].length);
        continue;
      }
      return false;
    }
    return true;
  }

  const doc = {
    documentElement: new El('html'),
    head: new El('head'),
    body: new El('body'),
    hidden: false,
    listeners: new Map(),
    createElement: (tag) => new El(tag),
    createTextNode: (v) => new TextNode(v),
    getElementById: (id) => doc.body.querySelector(`#${id}`) || doc.head.querySelector(`#${id}`),
    querySelectorAll: (sel) => [...doc.head.querySelectorAll(sel), ...doc.body.querySelectorAll(sel)],
    querySelector: (sel) => doc.querySelectorAll(sel)[0] || null,
    addEventListener(t, fn) {
      if (!this.listeners.has(t)) this.listeners.set(t, new Set());
      this.listeners.get(t).add(fn);
    },
    removeEventListener(t, fn) { this.listeners.get(t)?.delete(fn); },
    dispatch(type, evt = {}) {
      const e = { type, ...evt };
      e.preventDefault = e.preventDefault || (() => { e.defaultPrevented = true; });
      e.stopPropagation = e.stopPropagation || (() => { e.propagationStopped = true; });
      for (const fn of [...(this.listeners.get(type) || [])]) fn(e);
      return e;
    },
  };
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  return { doc, El };
}

function bootRendererForFileMenuTest(options = {}) {
  buildRenderer();
  const coreSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-core.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');
  const { doc, El } = createDomHarness();
  const winListeners = new Map();
  const copiedTexts = [];
  let selectedText = '';

  const calls = { apps: 0, reveal: [], openWith: [], copyFile: [], resolve: [] };
  const defaultApps = options.apps || [
    { id: 'vscode', label: 'VS Code', kind: 'editor', icon: 'vscode', supportsLineJump: true },
    { id: 'cursor', label: 'Cursor', kind: 'editor', icon: 'cursor', supportsLineJump: true },
    { id: 'default', label: 'Default App', kind: 'system', icon: 'default', supportsLineJump: false },
    { id: 'finder', label: 'Finder', kind: 'system', icon: 'finder', supportsLineJump: false },
    { id: 'terminal', label: 'Terminal', kind: 'terminal', icon: 'terminal', supportsLineJump: false },
  ];

  const contextMeterAPI = {
    getTokenHistory: async () => ({ ok: true, data: null }),
    getSettings: async () => ({ ok: true, data: {} }),
    saveSettings: async () => ({ ok: true }),
    syncOverlay: async () => ({ ok: true }),
    recordCalls: async () => ({ ok: true }),
    getAccountsStatus: async () => ({ ok: true, supported: false }),
    getModulesStatus: async () => ({ ok: true }),
    getHakimiUpgradeStatus: async () => ({ ok: true, status: 'idle' }),
    getHakimiIconStatus: async () => ({ ok: true }),
    getFileOpenWithApps: async () => {
      calls.apps += 1;
      return { ok: true, supported: true, apps: defaultApps };
    },
    resolveLocalFile: async (payload) => {
      calls.resolve.push(payload);
      if (typeof options.onResolve === 'function') return options.onResolve(payload);
      return { ok: true, targetPath: `/workspace/project/${String(payload.uri || '').replace(/:\d+.*$/, '')}` };
    },
    revealLocalFile: async (payload) => {
      calls.reveal.push(payload);
      if (typeof options.onReveal === 'function') return options.onReveal(payload);
      return { ok: true, status: 'file_revealed', targetPath: payload.uri, missingTarget: false };
    },
    openFileWithApp: async (payload) => {
      calls.openWith.push(payload);
      if (typeof options.onOpenWith === 'function') return options.onOpenWith(payload);
      return { ok: true, status: 'opened', appId: payload.appId, targetPath: payload.uri };
    },
    copyLocalFile: async (payload) => {
      calls.copyFile.push(payload);
      if (typeof options.onCopyFile === 'function') return options.onCopyFile(payload);
      return { ok: true, status: 'copied', targetPath: payload.uri };
    },
  };

  const timers = new Set();
  const storage = new Map();
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    AbortController,
    URL,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    document: doc,
    location: {
      protocol: 'https:',
      hostname: '127.0.0.1',
      origin: 'https://127.0.0.1:41234',
      pathname: `/c/${ACTIVE_ID}`,
      search: options.search || '',
    },
    navigator: {
      platform: 'MacIntel',
      userAgent: 'Mac OS X',
      clipboard: {
        writeText: async (txt) => { copiedTexts.push(txt); },
      },
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    getSelection: () => ({ toString: () => selectedText }),
    getComputedStyle: () => ({ position: 'static', display: 'block', backgroundColor: 'rgb(30,30,30)' }),
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); timers.add(t); return t; },
    clearTimeout: (t) => { timers.delete(t); clearTimeout(t); },
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); timers.add(t); return t; },
    clearInterval: (t) => { timers.delete(t); clearInterval(t); },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (t) => clearTimeout(t),
    innerWidth: options.innerWidth || 1280,
    innerHeight: options.innerHeight || 800,
    __AGContextMeterRemote: options.remote || null,
    contextMeterAPI,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t).add(fn);
    },
    removeEventListener(t, fn) { winListeners.get(t)?.delete(fn); },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(coreSrc, ctx);
  vm.runInContext(rendererSrc, ctx);

  return {
    doc,
    El,
    sandbox,
    calls,
    copiedTexts,
    setSelection: (s) => { selectedText = String(s || ''); },
    meter: sandbox.__AGContextMeter,
    cleanup() {
      try { sandbox.__AGContextMeter?.dispose?.(); } catch {}
      for (const t of timers) { clearTimeout(t); clearInterval(t); }
      timers.clear();
    },
  };
}

// =========================================================================
// 1. Backend parsing, inspection, macOS app discovery, and actions
// =========================================================================

test('parseFileTarget decodes file:// URIs, extracts #L:C / :line:col anchors, and blocks unsafe protocols', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-file-parse-'));
  try {
    const chineseFile = path.join(tmpDir, '中文 目录', '测试 file.js');
    fs.mkdirSync(path.dirname(chineseFile), { recursive: true });
    fs.writeFileSync(chineseFile, 'hello\n');
    const fileUri = `${pathToFileURL(chineseFile).href}#L42C7-L50C1`;

    const parsedUri = fileActions.parseFileTarget(fileUri, { platform: 'darwin' });
    assert.equal(parsedUri.ok, true);
    assert.equal(parsedUri.localPath, chineseFile);
    assert.equal(parsedUri.line, 42);
    assert.equal(parsedUri.column, 7);

    const parsedColon = fileActions.parseFileTarget(`${chineseFile}:18:3`, { platform: 'darwin' });
    assert.equal(parsedColon.ok, true);
    assert.equal(parsedColon.localPath, chineseFile);
    assert.equal(parsedColon.line, 18);
    assert.equal(parsedColon.column, 3);

    // Literal POSIX filename ending with `:12` should be preserved when it exists on disk
    const literalColonFile = path.join(tmpDir, 'report:12');
    fs.writeFileSync(literalColonFile, 'data\n');
    const parsedLiteral = fileActions.parseFileTarget(literalColonFile, { platform: 'darwin' });
    assert.equal(parsedLiteral.ok, true);
    assert.equal(parsedLiteral.localPath, literalColonFile);
    assert.equal(parsedLiteral.line, null);

    // Relative path with workspace cwd + ~/ expansion
    const parsedRel = fileActions.parseFileTarget('中文 目录/测试 file.js:9', {
      platform: 'darwin',
      cwd: tmpDir,
    });
    assert.equal(parsedRel.ok, true);
    assert.equal(parsedRel.localPath, chineseFile);
    assert.equal(parsedRel.line, 9);

    const parsedHome = fileActions.parseFileTarget('~/notes.md#L5', {
      platform: 'darwin',
      homeDir: tmpDir,
    });
    assert.equal(parsedHome.ok, true);
    assert.equal(parsedHome.localPath, path.join(tmpDir, 'notes.md'));
    assert.equal(parsedHome.line, 5);

    // Reject non-local / dangerous protocols, remote file hosts, and control characters
    for (const bad of [
      'https://example.com/a.js',
      'javascript:alert(1)',
      'file://evil.example.com/etc/passwd',
      '/tmp/bad\nfile.js',
      'relative/without/cwd.js',
    ]) {
      const res = fileActions.parseFileTarget(bad, { platform: 'darwin' });
      assert.equal(res.ok, false, `Expected failure for ${bad}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('revealLocalFile uses Electron shell.showItemInFolder, falls back to parent dir when deleted, and uses open -R without shell', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-file-reveal-'));
  try {
    const filePath = path.join(tmpDir, 'demo.txt');
    fs.writeFileSync(filePath, 'ok');

    // 1. Existing file with Electron shell
    const shown = [];
    const r1 = fileActions.revealLocalFile(pathToFileURL(filePath).href, {
      platform: 'darwin',
      electronShell: { showItemInFolder: (p) => shown.push(p) },
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.method, 'electron-shell');
    assert.equal(r1.missingTarget, false);
    assert.deepEqual(shown, [filePath]);

    // 2. Existing file fallback to spawn /usr/bin/open -R (shell: false)
    const spawned = [];
    const r2 = fileActions.revealLocalFile(filePath, {
      platform: 'darwin',
      spawnProcess: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return { on() {}, unref() {} };
      },
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.method, 'spawn');
    assert.equal(spawned[0].cmd, '/usr/bin/open');
    assert.deepEqual(spawned[0].args, ['-R', filePath]);
    assert.equal(spawned[0].opts.shell, false);

    // 3. Deleted file falls back to opening existing parent directory
    const missingFile = path.join(tmpDir, 'deleted.txt');
    const r3 = fileActions.revealLocalFile(missingFile, {
      platform: 'darwin',
      spawnProcess: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return { on() {}, unref() {} };
      },
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.status, 'parent_opened');
    assert.equal(r3.missingTarget, true);
    assert.equal(r3.openedPath, tmpDir);
    assert.deepEqual(spawned[1].args, [tmpDir]);

    // 4. Completely missing hierarchy returns not_found
    const r4 = fileActions.revealLocalFile(path.join(tmpDir, 'no-such-dir', 'missing.txt'), {
      platform: 'darwin',
    });
    assert.equal(r4.ok, false);
    assert.equal(r4.status, 'not_found');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('discoverOpenWithApps & openFileWithApp detect macOS editors/terminals, pass #L:C flags, and block runnable defaults', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-open-with-'));
  try {
    const mockAppsDir = path.join(tmpDir, 'Applications');
    const mockSysTerm = path.join(tmpDir, 'Terminal.app');
    const targetFile = path.join(tmpDir, 'app.js');
    const runnableCmd = path.join(tmpDir, 'danger.command');
    fs.writeFileSync(targetFile, 'console.log(1);\n');
    fs.writeFileSync(runnableCmd, '#!/bin/sh\necho hi\n');

    // Create mock macOS .app bundles (including Antigravity.app which must NOT be listed)
    const vsCodeCli = path.join(mockAppsDir, 'Visual Studio Code.app', 'Contents/Resources/app/bin/code');
    const zedCli = path.join(mockAppsDir, 'Zed.app', 'Contents/MacOS/cli');
    const ideaCli = path.join(mockAppsDir, 'IntelliJ IDEA CE.app', 'Contents/MacOS/idea');
    const xcodeApp = path.join(mockAppsDir, 'Xcode.app');
    const itermApp = path.join(mockAppsDir, 'iTerm.app');
    const officialAgy = path.join(mockAppsDir, 'Antigravity.app');
    for (const p of [vsCodeCli, zedCli, ideaCli]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, '#!/bin/sh\n');
    }
    for (const d of [xcodeApp, itermApp, officialAgy, mockSysTerm]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const apps = fileActions.discoverOpenWithApps({
      platform: 'darwin',
      appDirs: [mockAppsDir],
      systemTerminalPath: mockSysTerm,
    });
    const ids = apps.map((a) => a.id);
    assert.deepEqual(ids, ['vscode', 'zed', 'xcode', 'idea', 'default', 'finder', 'iterm', 'terminal']);
    assert.equal(ids.includes('antigravity'), false);

    const publicApps = fileActions.toPublicAppList(apps);
    assert.equal(publicApps.every((a) => !('command' in a)), true);

    const calls = [];
    const spawnProcess = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { on() {}, unref() {} };
    };
    const commonOpts = {
      platform: 'darwin',
      appDirs: [mockAppsDir],
      systemTerminalPath: mockSysTerm,
      spawnProcess,
      env: { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect' },
    };

    // VS Code with #L42:8
    const rCode = fileActions.openFileWithApp(`${pathToFileURL(targetFile).href}#L42:8`, 'vscode', commonOpts);
    assert.equal(rCode.ok, true);
    assert.equal(calls[0].cmd, vsCodeCli);
    assert.deepEqual(calls[0].args, ['-g', `${targetFile}:42:8`]);
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(calls[0].opts.env.NODE_OPTIONS, undefined);

    // Zed with :15
    const rZed = fileActions.openFileWithApp(`${targetFile}:15`, 'zed', commonOpts);
    assert.equal(rZed.ok, true);
    assert.equal(calls[1].cmd, zedCli);
    assert.deepEqual(calls[1].args, [`${targetFile}:15`]);

    // JetBrains with line + column
    const rIdea = fileActions.openFileWithApp(targetFile, 'idea', { ...commonOpts, line: 20, column: 4 });
    assert.equal(rIdea.ok, true);
    assert.equal(calls[2].cmd, ideaCli);
    assert.deepEqual(calls[2].args, ['--line', '20', '--column', '4', targetFile]);

    // Xcode (no bundled CLI -> open -a)
    const rXcode = fileActions.openFileWithApp(targetFile, 'xcode', commonOpts);
    assert.equal(rXcode.ok, true);
    assert.equal(calls[3].cmd, '/usr/bin/open');
    assert.deepEqual(calls[3].args, ['-a', xcodeApp, targetFile]);

    // Terminal opens containing parent folder
    const rTerm = fileActions.openFileWithApp(targetFile, 'iterm', commonOpts);
    assert.equal(rTerm.ok, true);
    assert.equal(calls[4].cmd, '/usr/bin/open');
    assert.deepEqual(calls[4].args, ['-a', itermApp, tmpDir]);

    // Default app blocks runnable .command scripts on macOS
    const rBlocked = fileActions.openFileWithApp(runnableCmd, 'default', commonOpts);
    assert.equal(rBlocked.ok, false);
    assert.equal(rBlocked.status, 'blocked_runnable');

    // Unknown appId is rejected
    const rUnknown = fileActions.openFileWithApp(targetFile, 'malicious-bin', commonOpts);
    assert.equal(rUnknown.ok, false);
    assert.equal(rUnknown.status, 'app_not_found');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('copyLocalFileToClipboard passes path safely via environment variable to osascript', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-copy-file-'));
  try {
    const filePath = path.join(tmpDir, 'quote "test".txt');
    fs.writeFileSync(filePath, 'ok');
    let captured = null;
    const res = await fileActions.copyLocalFileToClipboard(filePath, {
      platform: 'darwin',
      spawnProcess: (cmd, args, opts) => {
        captured = { cmd, args, opts };
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        process.nextTick(() => child.emit('close', 0));
        return child;
      },
    });
    assert.equal(res.ok, true);
    assert.equal(captured.cmd, '/usr/bin/osascript');
    assert.equal(captured.opts.shell, false);
    assert.equal(captured.opts.env.HAKIMI_CLIPBOARD_PATH, filePath);
    assert.equal(captured.args[1].includes(filePath), false, 'File path must not be interpolated into AppleScript source');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// 2. Main process IPC handlers, Remote SSH guard, preload & packer checks
// =========================================================================

test('meter-main file handlers enforce local main-frame and reject Remote SSH windows, while resolving relative paths via workspace cwd', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-main-file-'));
  try {
    const subFile = path.join(tmpDir, 'src', 'index.js');
    fs.mkdirSync(path.dirname(subFile), { recursive: true });
    fs.writeFileSync(subFile, 'export {};\n');

    const localEvent = { sender: { id: 10 }, senderFrame: { url: 'https://127.0.0.1:41234/c/1' } };
    const isLocal = () => new URL('https://127.0.0.1:41234/');

    // Reject non-local sender
    await assert.rejects(() => meterMain.handleFileAppsList(localEvent, { isLocalMainFrameSender: () => null }));

    // Reject Remote SSH window cleanly
    const sshApps = await meterMain.handleFileAppsList(localEvent, {
      isLocalMainFrameSender: isLocal,
      getRemoteBackendForSender: () => ({ hostId: 'linux-box' }),
    });
    assert.equal(sshApps.ok, false);
    assert.equal(sshApps.supported, false);

    const sshReveal = await meterMain.handleFileReveal(localEvent, { uri: subFile }, {
      isLocalMainFrameSender: isLocal,
      getRemoteBackendForSender: () => ({ hostId: 'linux-box' }),
    });
    assert.equal(sshReveal.ok, false);
    assert.equal(sshReveal.supported, false);

    // Local relative path triggers conversation workspace cwd resolution
    let rpcCalled = 0;
    const shown = [];
    const revealRes = await meterMain.handleFileReveal(
      localEvent,
      { uri: 'src/index.js:5', cascadeId: ACTIVE_ID },
      {
        isLocalMainFrameSender: isLocal,
        getRemoteBackendForSender: () => null,
        callRpc: async () => {
          rpcCalled += 1;
          return {
            trajectorySummaries: {
              [ACTIVE_ID]: { workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(tmpDir).href }] },
            },
          };
        },
        electronShell: { showItemInFolder: (p) => shown.push(p) },
      }
    );
    assert.equal(revealRes.ok, true);
    assert.equal(rpcCalled, 1);
    assert.deepEqual(shown, [subFile]);

    // Absolute path skips workspace RPC
    const resolveAbs = await meterMain.handleFileResolve(
      localEvent,
      { uri: pathToFileURL(subFile).href, cascadeId: ACTIVE_ID },
      {
        isLocalMainFrameSender: isLocal,
        getRemoteBackendForSender: () => null,
        callRpc: async () => { throw new Error('RPC must not be called for absolute path'); },
      }
    );
    assert.equal(resolveAbs.ok, true);
    assert.equal(resolveAbs.targetPath, subFile);
    assert.equal(resolveAbs.exists, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('preload exposes file action bridge APIs and PAYLOAD_FILES includes meter-file-actions.js', () => {
  const preload = modularInstaller.generateMeterPreloadCode();
  for (const method of [
    'getFileOpenWithApps',
    'resolveLocalFile',
    'revealLocalFile',
    'openFileWithApp',
    'copyLocalFile',
  ]) {
    assert.equal(preload.includes(`${method}:`), true, `Expected preload method ${method}`);
  }
  assert.equal(PAYLOAD_FILES.includes('meter-file-actions.js'), true);
});

// =========================================================================
// 3. Renderer file-context-menu VM DOM tests
// =========================================================================

test('renderer file context menu detects file links & inline paths, ignores web/code-blocks/SSH, and executes actions', async () => {
  const env = bootRendererForFileMenuTest();
  try {
    const { doc, El, meter, calls, copiedTexts } = env;

    // Build mock conversation DOM
    const resp = new El('div');
    resp.setAttribute('data-testid', 'agent-response');
    doc.body.appendChild(resp);

    // 1. Explicit file:// anchor with #L42-L50
    const fileLink = new El('a');
    fileLink.setAttribute('href', 'file:///Users/alice/project/src/app.js#L42-L50');
    fileLink.textContent = 'app.js';
    resp.appendChild(fileLink);

    // 2. Inline <code> relative path
    const inlineRel = new El('code');
    inlineRel.textContent = 'payload/dist/meter-main.js:120';
    resp.appendChild(inlineRel);

    // 3. Non-targets: https link, inline JS expression, fenced code block, image
    const webLink = new El('a');
    webLink.setAttribute('href', 'https://github.com/example/repo');
    webLink.textContent = 'repo';
    resp.appendChild(webLink);

    const inlineJs = new El('code');
    inlineJs.textContent = 'console.log';
    resp.appendChild(inlineJs);

    const inlineCmd = new El('code');
    inlineCmd.textContent = 'npm test';
    resp.appendChild(inlineCmd);

    const pre = new El('pre');
    const preCode = new El('code');
    preCode.textContent = '/Users/alice/project/src/app.js';
    pre.appendChild(preCode);
    resp.appendChild(pre);

    assert.equal(meter.extractFileTargetForTest(webLink), null);
    assert.equal(meter.extractFileTargetForTest(inlineJs), null);
    assert.equal(meter.extractFileTargetForTest(inlineCmd), null);
    assert.equal(meter.extractFileTargetForTest(preCode), null);

    // Right-click file:// link -> opens menu with translate="no"
    const ev = doc.dispatch('contextmenu', { target: fileLink, clientX: 200, clientY: 220 });
    assert.equal(ev.defaultPrevented, true);
    assert.equal(ev.propagationStopped, true);

    const menu = doc.getElementById('ag-file-context-menu');
    assert.ok(menu && !menu.hidden);
    assert.equal(menu.getAttribute('translate'), 'no');
    assert.equal(menu.querySelector('.ag-fm-name').textContent, 'app.js');
    assert.equal(menu.querySelector('.ag-fm-loc').textContent, 'L42');

    // Open submenu via mouseenter on "打开方式"
    const openWithTrigger = menu.querySelector('[data-action="open-with-trigger"]');
    openWithTrigger.dispatchEvent({ type: 'mouseenter' });
    await new Promise((r) => setTimeout(r, 15));

    const submenu = doc.getElementById('ag-file-open-with-submenu');
    assert.ok(submenu && !submenu.hidden);
    assert.equal(submenu.getAttribute('translate'), 'no');
    const vscodeBtn = submenu.querySelector('[data-app-id="vscode"]');
    assert.ok(vscodeBtn, 'Expected VS Code item in Open With submenu');
    vscodeBtn.click();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(calls.openWith.length, 1);
    assert.equal(calls.openWith[0].appId, 'vscode');
    assert.equal(calls.openWith[0].line, 42);
    assert.equal(menu.hidden, true);
    assert.equal(submenu.hidden, true);

    // Right-click inline relative path -> Copy Path resolves to absolute path
    const ev2 = doc.dispatch('contextmenu', { target: inlineRel, clientX: 160, clientY: 180 });
    assert.equal(ev2.defaultPrevented, true);
    const copyPathBtn = doc.getElementById('ag-file-context-menu').querySelector('[data-action="copy-path"]');
    copyPathBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(calls.resolve.length, 1);
    assert.equal(copiedTexts[0], '/workspace/project/payload/dist/meter-main.js');

    // Right-click again -> Reveal in Finder
    doc.dispatch('contextmenu', { target: fileLink, clientX: 160, clientY: 180 });
    doc.getElementById('ag-file-context-menu').querySelector('[data-action="reveal"]').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.reveal.length, 1);
    assert.equal(calls.reveal[0].uri, 'file:///Users/alice/project/src/app.js#L42-L50');

    // Escape closes menu
    doc.dispatch('contextmenu', { target: fileLink, clientX: 160, clientY: 180 });
    assert.equal(doc.getElementById('ag-file-context-menu').hidden, false);
    doc.dispatch('keydown', { key: 'Escape' });
    assert.equal(doc.getElementById('ag-file-context-menu').hidden, true);

    // Dispose cleans up injected DOM and styles
    meter.dispose();
    assert.equal(doc.getElementById('ag-file-context-menu'), null);
    assert.equal(doc.getElementById('ag-file-open-with-submenu'), null);
    assert.equal(doc.getElementById('ag-file-context-menu-style'), null);
  } finally {
    env.cleanup();
  }
});

test('inline workspace filenames resolve through the main process with their line and column', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-inline-'));
  const deps = {
    isLocalMainFrameSender: () => new URL('https://127.0.0.1:41234/'),
    getRemoteBackendForSender: () => null,
    callRpc: async () => ({
      trajectorySummaries: {
        [ACTIVE_ID]: { workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(workspace).href }] },
      },
    }),
  };
  let resolution;
  const env = bootRendererForFileMenuTest({
    onResolve(payload) {
      resolution = meterMain.handleFileResolve({}, payload, deps);
      return resolution;
    },
  });
  try {
    const { doc, El, meter, copiedTexts } = env;
    const main = new El('main');
    const code = new El('code');
    main.appendChild(code);
    doc.body.appendChild(main);

    for (const [text, name, line, column] of [
      ['package.json:12:3', 'package.json', 12, 3],
      ['Makefile:7', 'Makefile', 7, null],
      ['说明.md:2-5', '说明.md', 2, null],
      ['文档/示例.js#L4C2', '文档/示例.js', 4, 2],
    ]) {
      const file = path.join(workspace, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
      code.textContent = text;
      const evt = doc.dispatch('contextmenu', { target: code, clientX: 160, clientY: 180 });
      assert.equal(evt.defaultPrevented, true, text);
      doc.getElementById('ag-file-context-menu').querySelector('[data-action="copy-path"]').click();
      const result = await resolution;
      assert.equal(result.ok, true, `${text}: ${result.reason}`);
      assert.equal(result.targetPath, file);
      assert.equal(result.exists, true);
      assert.equal(result.line, line);
      assert.equal(result.column, column);
      await new Promise(setImmediate);
      assert.equal(copiedTexts.pop(), file);
    }

    for (const text of ['https://example.com/说明.md', 'javascript:12', 'custom:42', '打开 说明.md']) {
      code.textContent = text;
      assert.equal(meter.extractFileTargetForTest(code), null, text);
    }
  } finally {
    env.cleanup();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('renderer file context menu stays disabled in Remote SSH windows', () => {
  const env = bootRendererForFileMenuTest({
    remote: { kind: 'ssh', hostId: 'dev-linux', label: 'dev-linux' },
  });
  try {
    const { doc, El, meter } = env;
    const resp = new El('div');
    resp.setAttribute('data-testid', 'agent-response');
    const fileLink = new El('a');
    fileLink.setAttribute('href', 'file:///home/dev/app.js');
    resp.appendChild(fileLink);
    doc.body.appendChild(resp);

    assert.equal(meter.extractFileTargetForTest(fileLink), null);
    const ev = doc.dispatch('contextmenu', { target: fileLink, clientX: 100, clientY: 100 });
    assert.equal(Boolean(ev.defaultPrevented), false);
    assert.equal(doc.getElementById('ag-file-context-menu'), null);
  } finally {
    env.cleanup();
  }
});
