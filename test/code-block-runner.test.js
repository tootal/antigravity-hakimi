'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const { buildRenderer } = require(path.join(ROOT, 'scripts', 'build-renderer.js'));
const { PAYLOAD_FILES } = require(path.join(ROOT, 'scripts', 'pack-hakimi-asar.js'));
const shellRunner = require(path.join(ROOT, 'payload', 'dist', 'meter-shell-runner.js'));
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
      this.style = { setProperty() {}, getPropertyValue: () => '', removeProperty() {} };
      this.rect = { left: 120, top: 200, width: 64, height: 24, right: 184, bottom: 224 };
      this.listeners = new Map();
      this.scrollHeight = 100;
      this.scrollTop = 0;
      this.clientHeight = 100;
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
    get nextSibling() {
      const i = this.parentNode ? this.parentNode.childNodes.indexOf(this) : -1;
      return i >= 0 ? (this.parentNode.childNodes[i + 1] || null) : null;
    }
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
    getBoundingClientRect() { return this.rect; }
    hasAttribute(k) { return this.attributes.has(k); }
    contains(n) { for (let c = n; c; c = c.parentNode) if (c === this) return true; return false; }
    replaceChildren(...nodes) {
      this.childNodes.forEach((c) => { c.parentElement = c.parentNode = null; });
      this.childNodes = [];
      nodes.forEach((n) => n && this.appendChild(n));
    }
    setAttribute(k, v) {
      const s = String(v);
      this.attributes.set(k, s);
      if (k === 'id') this.id = s;
      if (k === 'class') this.className = s;
    }
    getAttribute(k) {
      if (k === 'id' && this.id) return this.id;
      if (k === 'class' && this.className) return this.className;
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    removeAttribute(k) { this.attributes.delete(k); }
    appendChild(c) { return this.insertBefore(c, null); }
    insertBefore(c, ref) {
      if (!c) return c;
      if (c.parentNode) c.remove();
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      c.parentElement = c.parentNode = this;
      if (idx >= 0) this.childNodes.splice(idx, 0, c);
      else this.childNodes.push(c);
      return c;
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.childNodes.indexOf(this);
      if (i >= 0) this.parentNode.childNodes.splice(i, 1);
      this.parentElement = this.parentNode = null;
    }
    addEventListener(t, fn) {
      if (!this.listeners.has(t)) this.listeners.set(t, new Set());
      this.listeners.get(t).add(fn);
    }
    removeEventListener(t, fn) { this.listeners.get(t)?.delete(fn); }
    dispatchEvent(evt = { type: 'click' }) {
      evt.target = evt.target || this;
      evt.preventDefault = evt.preventDefault || (() => { evt.defaultPrevented = true; });
      evt.stopPropagation = evt.stopPropagation || (() => { evt.propagationStopped = true; });
      for (const fn of [...(this.listeners.get(evt.type) || [])]) fn(evt);
      if (!evt.propagationStopped && this.parentElement) this.parentElement.dispatchEvent(evt);
      return evt;
    }
    click(extra = {}) { return this.dispatchEvent({ type: 'click', ...extra }); }
    attachShadow() {
      const sh = new El('shadow-root');
      sh.getElementById = (id) => sh._walk((n) => n.id === id)[0] || null;
      return (this.shadowRoot = sh);
    }
    _walk(pred, out = []) {
      for (const c of this.children) {
        if (pred(c)) out.push(c);
        c._walk(pred, out);
      }
      return out;
    }
    _matchOne(sel) {
      let rem = sel.trim();
      const idM = rem.match(/^#([a-zA-Z0-9_-]+)/);
      if (idM) {
        if (this.id !== idM[1]) return false;
        rem = rem.slice(idM[0].length);
      }
      const tag = rem.match(/^([a-zA-Z0-9_-]+)/);
      if (tag) {
        if (this.tagName !== tag[1].toUpperCase()) return false;
        rem = rem.slice(tag[0].length);
      }
      for (const cm of rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
        if (!this.className.split(/\s+/).includes(cm[1])) return false;
      }
      for (const am of rem.matchAll(/\[([a-zA-Z0-9_-]+)(?:([\^*]?=)"([^"]*)")?\]/g)) {
        const v = this.getAttribute(am[1]);
        if (am[2] === '=' && v !== am[3]) return false;
        if (am[2] === '^=' && (typeof v !== 'string' || !v.startsWith(am[3]))) return false;
        if (am[2] === '*=' && (typeof v !== 'string' || !v.includes(am[3]))) return false;
        if (!am[2] && v === null) return false;
      }
      return true;
    }
    matches(selector) {
      return String(selector || '')
        .split(',')
        .some((part) => {
          const chain = part.trim().split(/\s+/).filter(Boolean);
          if (!chain.length || !this._matchOne(chain[chain.length - 1])) return false;
          let cur = this.parentElement;
          for (let i = chain.length - 2; i >= 0; i -= 1) {
            while (cur && !cur._matchOne(chain[i])) cur = cur.parentElement;
            if (!cur) return false;
            cur = cur.parentElement;
          }
          return true;
        });
    }
    closest(selector) {
      for (let c = this; c; c = c.parentElement) {
        if (c.matches(selector)) return c;
      }
      return null;
    }
    querySelectorAll(selector) { return this._walk((n) => n.matches(selector)); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  const doc = {
    documentElement: new El('html'),
    head: new El('head'),
    body: new El('body'),
    hidden: false,
    listeners: new Map(),
    createElement: (t) => new El(t),
    createTextNode: (v) => new TextNode(v),
    getElementById: (id) => doc.documentElement._walk((n) => n.id === id)[0] || null,
    querySelectorAll: (s) => doc.documentElement.querySelectorAll(s),
    querySelector: (s) => doc.documentElement.querySelector(s),
    addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(fn); },
    removeEventListener(t, fn) { this.listeners.get(t)?.delete(fn); },
    dispatchEvent(e) { for (const fn of [...(this.listeners.get(e.type) || [])]) fn(e); },
  };
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  return { doc, El, TextNode };
}

test('PAYLOAD_FILES and preload bridge expose meter-shell-runner and code-block runner IPC APIs', () => {
  assert.ok(PAYLOAD_FILES.includes('meter-shell-runner.js'), 'PAYLOAD_FILES must include meter-shell-runner.js');
  const preload = modularInstaller.generateMeterPreloadCode();
  for (const sym of [
    'runCodeBlock',
    'stopCodeBlockRun',
    'resolveCodeBlockCwd',
    'onCodeBlockRunEvent',
    'context-meter:code-run',
    'context-meter:code-run-stop',
    'context-meter:code-run-cwd',
    'context-meter:code-run-event',
  ]) {
    assert.ok(preload.includes(sym), `Preload bridge missing ${sym}`);
  }
});

test('resolveConversationCwd resolves workspace URI (including spaces/UTF-8), falls back cleanly to hint and home', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-cwd-test-'));
  try {
    const wsDir = path.join(tmp, '项目 my repo');
    const gitDir = path.join(tmp, 'git-root');
    const hintDir = path.join(tmp, 'hint-dir');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(hintDir, { recursive: true });
    shellRunner.clearCachesForTest();

    // 1. Primary: workspaces[0].workspaceFolderAbsoluteUri
    const r1 = await shellRunner.resolveConversationCwd({
      cascadeId: ACTIVE_ID,
      bypassCache: true,
      homeDir: tmp,
      callRpc: async () => ({
        trajectorySummaries: {
          [ACTIVE_ID]: {
            workspaces: [
              {
                workspaceFolderAbsoluteUri: pathToFileURL(wsDir).href,
                gitRootAbsoluteUri: pathToFileURL(gitDir).href,
              },
            ],
          },
        },
      }),
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.cwd, wsDir);
    assert.equal(r1.cwdSource, 'workspace');

    // 2. Fallback to gitRootAbsoluteUri when workspaceFolderAbsoluteUri does not exist
    const r2 = await shellRunner.resolveConversationCwd({
      cascadeId: ACTIVE_ID,
      bypassCache: true,
      homeDir: tmp,
      callRpc: async () => ({
        trajectorySummaries: {
          [ACTIVE_ID]: {
            workspaces: [
              {
                workspaceFolderAbsoluteUri: pathToFileURL(path.join(tmp, 'missing-dir')).href,
                gitRootAbsoluteUri: pathToFileURL(gitDir).href,
              },
            ],
          },
        },
      }),
    });
    assert.equal(r2.cwd, gitDir);
    assert.equal(r2.cwdSource, 'workspace');

    // 3. Fallback to workspaceUriHint when conversation has no workspaces
    const r3 = await shellRunner.resolveConversationCwd({
      cascadeId: ACTIVE_ID,
      bypassCache: true,
      homeDir: tmp,
      workspaceUriHint: pathToFileURL(hintDir).href,
      callRpc: async () => ({ trajectorySummaries: {} }),
    });
    assert.equal(r3.cwd, hintDir);
    assert.equal(r3.cwdSource, 'hint');

    // 4. Fallback to homeDir when nothing else matches
    const r4 = await shellRunner.resolveConversationCwd({
      cascadeId: null,
      bypassCache: true,
      homeDir: tmp,
    });
    assert.equal(r4.cwd, tmp);
    assert.equal(r4.cwdSource, 'home');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detectHostRestartCommand routes host-restarting build/icon commands to external terminal while keeping safe flags inline', () => {
  assert.equal(shellRunner.detectHostRestartCommand('bash ./build-hakimi.sh').needsExternalTerminal, true);
  assert.equal(shellRunner.detectHostRestartCommand('./build-hakimi.sh --local').needsExternalTerminal, true);
  assert.equal(shellRunner.detectHostRestartCommand('bash ./set-hakimi-icon.sh ~/a.png --restart').needsExternalTerminal, true);
  assert.equal(shellRunner.detectHostRestartCommand('bash ./set-hakimi-icon.sh --restore -r').needsExternalTerminal, true);

  assert.equal(shellRunner.detectHostRestartCommand('bash ./build-hakimi.sh --stage-only').needsExternalTerminal, false);
  assert.equal(shellRunner.detectHostRestartCommand('bash ./build-hakimi.sh --no-restart').needsExternalTerminal, false);
  assert.equal(shellRunner.detectHostRestartCommand('bash ./build-hakimi.sh --cli-only').needsExternalTerminal, false);
  assert.equal(shellRunner.detectHostRestartCommand('# bash ./build-hakimi.sh\necho ok').needsExternalTerminal, false);
  assert.equal(shellRunner.detectHostRestartCommand('npm test && npm run doctor').needsExternalTerminal, false);
});

test('startCodeBlockRun executes relative-path scripts in resolved cwd, streams stdout/stderr without ANSI, and stops cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-run-exec-'));
  try {
    const scriptPath = path.join(tmp, 'hello.sh');
    fs.writeFileSync(
      scriptPath,
      '#!/bin/sh\nprintf "\\033[32mhello-relative\\033[0m:%s\\n" "$(pwd -P)"\nprintf "warn-line\\n" >&2\n',
      { encoding: 'utf8', mode: 0o755 }
    );

    // 1. Run relative path `./hello.sh` inside `tmp`
    const events = [];
    const done = new Promise((resolve) => {
      const res = shellRunner.startCodeBlockRun(
        { command: 'sh ./hello.sh', mode: 'inline' },
        {
          cwd: tmp,
          cwdSource: 'workspace',
          ownerKey: 'win-test-1',
          emit: (ev) => {
            events.push(ev);
            if (ev.type === 'exit') resolve(ev);
          },
        }
      );
      assert.equal(res.ok, true);
      assert.equal(res.mode, 'inline');
      assert.equal(res.cwd, tmp);
    });
    const exitEv = await done;
    assert.equal(exitEv.exitCode, 0);
    const stdoutText = events.filter((e) => e.type === 'chunk' && e.stream === 'stdout').map((e) => e.text).join('');
    const stderrText = events.filter((e) => e.type === 'chunk' && e.stream === 'stderr').map((e) => e.text).join('');
    assert.ok(stdoutText.includes(`hello-relative:${fs.realpathSync(tmp)}`), `Unexpected stdout: ${stdoutText}`);
    assert.ok(!stdoutText.includes('\x1B'), 'ANSI codes must be stripped');
    assert.ok(stderrText.includes('warn-line'));

    // 2. Stop a long-running command cleanly
    let stopRunId = null;
    const stoppedDone = new Promise((resolve) => {
      const res = shellRunner.startCodeBlockRun(
        { command: 'sleep 30', mode: 'inline' },
        {
          cwd: tmp,
          cwdSource: 'workspace',
          ownerKey: 'win-test-1',
          emit: (ev) => {
            if (ev.type === 'exit') resolve(ev);
          },
        }
      );
      stopRunId = res.runId;
    });
    const stopRes = shellRunner.stopCodeBlockRun(stopRunId, { ownerKey: 'win-test-1' });
    assert.equal(stopRes.ok, true);
    const stoppedEv = await stoppedDone;
    assert.equal(stoppedEv.stopped, true);

    // 3. Auto-routed external terminal mode writes 0700 .command script with cd to cwd and invokes `open -a Terminal`
    const spawnCalls = [];
    const termRes = shellRunner.startCodeBlockRun(
      { command: 'bash ./build-hakimi.sh', mode: 'auto' },
      {
        platform: 'darwin',
        cwd: tmp,
        cwdSource: 'workspace',
        tmpDir: tmp,
        spawn: (bin, args, opts) => {
          spawnCalls.push({ bin, args, opts });
          return { unref() {} };
        },
      }
    );
    assert.equal(termRes.ok, true);
    assert.equal(termRes.mode, 'terminal');
    assert.ok(termRes.autoTerminalReason);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].args[0], '-a');
    assert.equal(spawnCalls[0].args[1], 'Terminal');
    const cmdFile = spawnCalls[0].args[2];
    const cmdBody = fs.readFileSync(cmdFile, 'utf8');
    assert.ok(cmdBody.includes(`cd '${tmp}'`));
    assert.ok(cmdBody.includes('bash ./build-hakimi.sh'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('meter-main IPC handlers enforce local window guard, block Remote SSH windows, and wire workspace cwd', async () => {
  const localEvent = { sender: { id: 42, getURL: () => 'https://127.0.0.1:51234/c/' + ACTIVE_ID } };
  const badOriginEvent = { sender: { id: 43, getURL: () => 'https://example.com/' } };

  await assert.rejects(
    () => meterMain.handleCodeBlockRun(badOriginEvent, { command: 'echo hi' }),
    /仅允许本机主聊天窗口/
  );

  // Remote SSH windows must be rejected so remote Linux commands never execute locally on macOS
  const sshDenied = await meterMain.handleCodeBlockRun(
    localEvent,
    { command: 'echo hi' },
    {
      isLocalMainFrameSender: () => new URL('https://127.0.0.1:51234/'),
      getRemoteBackendForSender: () => ({ hostId: 'linux-box' }),
    }
  );
  assert.equal(sshDenied.ok, false);
  assert.equal(sshDenied.supported, false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ipc-run-'));
  try {
    const emitted = [];
    const done = new Promise((resolve) => {
      void meterMain
        .handleCodeBlockRun(
          localEvent,
          { command: 'printf "ipc-ok\\n"', cascadeId: ACTIVE_ID, mode: 'inline' },
          {
            isLocalMainFrameSender: () => new URL('https://127.0.0.1:51234/'),
            getRemoteBackendForSender: () => null,
            callRpc: async () => ({
              trajectorySummaries: {
                [ACTIVE_ID]: {
                  workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(tmp).href }],
                },
              },
            }),
            emit: (ev) => {
              emitted.push(ev);
              if (ev.type === 'exit') resolve(ev);
            },
          }
        )
        .then((res) => {
          assert.equal(res.ok, true);
          assert.equal(res.cwd, tmp);
        });
    });
    const ev = await done;
    assert.equal(ev.exitCode, 0);
    assert.ok(emitted.some((e) => e.type === 'chunk' && e.text.includes('ipc-ok')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('renderer mounts Run buttons only on Shell code blocks, executes immediately on click without confirmation, streams output, hides on SSH, and cleans up on dispose', async () => {
  buildRenderer();
  const coreCode = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-core.js'), 'utf8');
  const rendererCode = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');

  const runCalls = [];
  const stopCalls = [];
  let eventListener = null;

  const { doc, El, TextNode } = createDomHarness();

  // Helper to build a code block card matching host Markdown layout
  const addCodeCard = ({ langClass = '', headerLang = '', fiberLang = '', code = '', withCopy = true, parent = doc.body, lineNumbers = false }) => {
    const card = new El('div');
    card.className = 'code-block rounded-lg border';
    if (headerLang || withCopy) {
      const header = new El('div');
      header.className = 'flex items-center justify-between px-3 py-1';
      if (headerLang) {
        const langSpan = new El('span');
        langSpan.textContent = headerLang;
        header.appendChild(langSpan);
      }
      if (withCopy) {
        const copyBtn = new El('button');
        copyBtn.setAttribute('aria-label', 'Copy code');
        copyBtn.textContent = 'Copy';
        header.appendChild(copyBtn);
      }
      card.appendChild(header);
    }
    const pre = new El('pre');
    const codeEl = new El('code');
    if (langClass) codeEl.className = langClass;
    if (fiberLang) {
      codeEl.__reactFiber$test = { memoizedProps: { language: fiberLang }, return: null };
    }
    if (lineNumbers) {
      const ln = new El('span');
      ln.className = 'linenumber';
      ln.textContent = '1 ';
      codeEl.appendChild(ln);
    }
    codeEl.appendChild(new TextNode(code));
    pre.appendChild(codeEl);
    card.appendChild(pre);
    parent.appendChild(card);
    return { card, pre, codeEl };
  };

  // Helper to build exact Antigravity 2.0 Hqc + Eqc (div.code-block) card structure
  const addHostDivCodeBlock = ({ language = 'bash', codeSnippet = '', translatedCopy = false, parent = doc.body }) => {
    const outer = new El('div');
    outer.setAttribute('dir', 'ltr');
    outer.className = 'relative whitespace-pre-wrap word-break-all my-2 rounded-xl bg-muted border';

    const header = new El('div');
    header.className = 'min-h-7 relative box-border flex flex-row items-center justify-between rounded-t border-b border-border px-2 py-0.5';
    const langDiv = new El('div');
    langDiv.className = 'font-sans text-base text-muted-foreground';
    langDiv.textContent = language;
    const actionGroup = new El('div');
    actionGroup.className = 'flex flex-row items-center gap-2 justify-end';
    const mentionBtn = new El('button');
    mentionBtn.setAttribute('aria-label', 'At mention code block');
    const copyBtn = new El('button');
    copyBtn.setAttribute('aria-label', translatedCopy ? '复制代码' : 'Copy code');
    // Attach React Fiber matching Hqc props on copyBtn
    copyBtn.__reactFiber$test = {
      memoizedProps: {},
      return: {
        memoizedProps: { language, codeSnippet },
        return: null,
      },
    };
    actionGroup.appendChild(mentionBtn);
    actionGroup.appendChild(copyBtn);
    header.appendChild(langDiv);
    header.appendChild(actionGroup);

    const bodyWrap = new El('div');
    bodyWrap.className = 'p-3';
    const codeBlockDiv = new El('div');
    codeBlockDiv.setAttribute('dir', 'ltr');
    codeBlockDiv.className = 'code-block w-full text-sm cursor-text';
    codeBlockDiv.__reactFiber$test = {
      memoizedProps: { languageId: language, code: codeSnippet },
      return: null,
    };
    const rows = new El('div');
    rows.className = 'flex flex-col w-full';
    const row1 = new El('div');
    row1.textContent = codeSnippet.split('\n')[0] || '';
    rows.appendChild(row1);
    codeBlockDiv.appendChild(rows);
    bodyWrap.appendChild(codeBlockDiv);

    outer.appendChild(header);
    outer.appendChild(bodyWrap);
    parent.appendChild(outer);
    return { outer, header, actionGroup, copyBtn, codeBlockDiv };
  };

  // 0. Exact Antigravity 2.0 div.code-block + Hqc card (multiline snippet read via Fiber even if virtualized)
  const hostBashCard = addHostDivCodeBlock({
    language: 'bash',
    codeSnippet: 'pwd\ngit status -s',
    translatedCopy: true,
  });
  const hostJsonCard = addHostDivCodeBlock({
    language: 'json',
    codeSnippet: '{"a": 1}',
    translatedCopy: true,
  });

  // 1. Valid bash block (class language-bash + line number gutter that must be ignored)
  const bashBlock = addCodeCard({
    langClass: 'language-bash',
    code: 'bash ./build-hakimi.sh --stage-only',
    lineNumbers: true,
  });
  // 2. Valid zsh block detected only via React Fiber
  const fiberZshBlock = addCodeCard({
    fiberLang: 'zsh',
    code: 'npm run doctor',
  });
  // 3. Valid sh block detected only via header label
  const headerShBlock = addCodeCard({
    headerLang: 'sh',
    code: 'git status -s',
  });
  // 4. Non-shell JSON block (must NOT mount)
  const jsonBlock = addCodeCard({
    langClass: 'language-json',
    headerLang: 'json',
    code: '{"hello": true}',
  });
  // 5. Plain unlabeled <pre> block (must NOT mount)
  const plainBlock = addCodeCard({
    code: 'just some plain text output',
  });
  // 6. Terminal card containing a <pre> (must NOT mount)
  const termCard = new El('div');
  termCard.className = 'group/terminal-card';
  doc.body.appendChild(termCard);
  const termBlock = addCodeCard({
    langClass: 'language-bash',
    code: 'echo inside-terminal-card',
    parent: termCard,
  });

  // 7. Message wrapper with a bare bash <pre> (no header copy) + bottom message toolbar Copy button:
  //    Run button must NOT hijack the bottom message toolbar Copy button!
  const msgBox = new El('div');
  const barePre = new El('pre');
  const bareCode = new El('code');
  bareCode.className = 'language-bash';
  bareCode.appendChild(new TextNode('pwd'));
  barePre.appendChild(bareCode);
  const msgToolbar = new El('div');
  msgToolbar.setAttribute('data-testid', 'cascade-system-message-toolbar');
  const msgCopyBtn = new El('button');
  msgCopyBtn.setAttribute('aria-label', 'Copy');
  msgToolbar.appendChild(msgCopyBtn);
  msgBox.appendChild(barePre);
  msgBox.appendChild(msgToolbar);
  doc.body.appendChild(msgBox);

  const ctx = vm.createContext({
    console,
    Math,
    Date,
    JSON,
    Map,
    Set,
    WeakMap,
    Promise,
    URL,
    URLSearchParams,
    setTimeout: (fn) => { return { fn }; },
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame() {},
    document: doc,
    location: { protocol: 'https:', hostname: '127.0.0.1', pathname: `/c/${ACTIVE_ID}`, search: '' },
    navigator: { clipboard: { writeText() {} } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    window: null,
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.innerWidth = 1280;
  ctx.innerHeight = 800;
  ctx.addEventListener = () => {};
  ctx.removeEventListener = () => {};
  ctx.contextMeterAPI = {
    getSettings: async () => ({}),
    saveSettings: async () => ({ ok: true }),
    getTokenHistory: async () => ({ ok: true, data: null }),
    getModulesStatus: async () => ({ ok: true }),
    getCliUnlockStatus: async () => ({ ok: true }),
    resolveCodeBlockCwd: async () => ({ ok: true, cwd: '/Users/dev/antigravity-hakimi', cwdSource: 'workspace' }),
    runCodeBlock: async (payload) => {
      runCalls.push(payload);
      if (payload.mode === 'terminal') {
        return { ok: true, runId: 'term-1', mode: 'terminal', cwd: '/Users/dev/antigravity-hakimi', cwdSource: 'workspace' };
      }
      return { ok: true, runId: 'run-1', mode: 'inline', cwd: '/Users/dev/antigravity-hakimi', cwdSource: 'workspace' };
    },
    stopCodeBlockRun: async (id) => {
      stopCalls.push(id);
      return { ok: true };
    },
    onCodeBlockRunEvent: (cb) => {
      eventListener = cb;
      return () => { eventListener = null; };
    },
  };

  vm.runInContext(coreCode, ctx);
  vm.runInContext(rendererCode, ctx);

  const api = ctx.__AGContextMeter;
  assert.ok(api, 'meter runtime must initialize');
  const mountedCount = api.syncCodeBlockRunButtonsForTest();
  assert.equal(mountedCount, 5, 'Host div.code-block bash + bash/zsh/sh/bare <pre> blocks should get Run buttons');
  const hostBashBtn = hostBashCard.actionGroup.querySelector('button[data-hakimi-code-run="true"]');
  assert.ok(hostBashBtn, 'Host Antigravity div.code-block bash card must mount Run button in actionGroup');
  // Idempotent sync check: re-running sync must NOT rewrite btn.innerHTML (prevents 90ms MutationObserver click-drop loop)
  const initialFirstChild = hostBashBtn.firstChild;
  api.syncCodeBlockRunButtonsForTest();
  assert.equal(
    hostBashBtn.firstChild,
    initialFirstChild,
    'Re-syncing unchanged Run button must not replace child nodes via innerHTML'
  );
  assert.equal(
    hostJsonCard.outer.querySelector('button[data-hakimi-code-run="true"]'),
    null,
    'Host Antigravity div.code-block json card must NOT mount Run button'
  );
  // Virtualized multiline host div.code-block must read complete codeSnippet from Fiber
  assert.equal(api.extractCodeBlockTextForTest(hostBashCard.codeBlockDiv), 'pwd\ngit status -s');
  assert.equal(
    msgToolbar.querySelector('button[data-hakimi-code-run="true"]'),
    null,
    'Must never hijack message-level cascade-system-message-toolbar Copy button'
  );

  const bashRunBtn = bashBlock.card.querySelector('button[data-hakimi-code-run="true"]');
  assert.ok(bashRunBtn, 'bash block must have Run button');
  assert.equal(bashRunBtn.getAttribute('translate'), 'no');
  assert.ok(fiberZshBlock.card.querySelector('button[data-hakimi-code-run="true"]'), 'fiber zsh block must have Run button');
  assert.ok(headerShBlock.card.querySelector('button[data-hakimi-code-run="true"]'), 'header sh block must have Run button');
  assert.equal(jsonBlock.card.querySelector('button[data-hakimi-code-run="true"]'), null, 'JSON block must not get Run button');
  assert.equal(plainBlock.card.querySelector('button[data-hakimi-code-run="true"]'), null, 'Plain block must not get Run button');
  assert.equal(termBlock.card.querySelector('button[data-hakimi-code-run="true"]'), null, 'Terminal card must not get Run button');

  // Verify line number gutter was stripped from command text
  assert.equal(api.extractCodeBlockTextForTest(bashBlock.pre), 'bash ./build-hakimi.sh --stage-only');

  // Click Run -> executes IMMEDIATELY (no confirmation modal), sends command + cascadeId
  bashRunBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0].command, 'bash ./build-hakimi.sh --stage-only');
  assert.equal(runCalls[0].cascadeId, ACTIVE_ID);
  assert.equal(runCalls[0].mode, 'auto');
  assert.equal(bashRunBtn.getAttribute('data-running'), 'true');

  // Stream stdout/stderr and exit event into drawer
  assert.equal(typeof eventListener, 'function');
  eventListener({ runId: 'run-1', type: 'chunk', stream: 'stdout', text: 'stage ok\n' });
  eventListener({ runId: 'run-1', type: 'exit', exitCode: 0, durationMs: 320 });
  assert.equal(bashRunBtn.getAttribute('data-running'), 'false');
  const drawer = bashBlock.card.querySelector('[data-hakimi-code-output="true"]');
  assert.ok(drawer, 'Output drawer must be mounted inside code block card');
  assert.equal(drawer.getAttribute('data-state'), 'ok');
  assert.ok(drawer.textContent.includes('stage ok'));
  assert.ok(drawer.textContent.includes('~/antigravity-hakimi'));

  // Shift+click -> launches in external terminal mode
  const zshBtn = fiberZshBlock.card.querySelector('button[data-hakimi-code-run="true"]');
  zshBtn.click({ shiftKey: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(runCalls.length, 2);
  assert.equal(runCalls[1].mode, 'terminal');
  const termDrawer = fiberZshBlock.card.querySelector('[data-hakimi-code-output="true"]');
  assert.equal(termDrawer?.getAttribute('data-state'), 'terminal');

  // Dispose cleans up all injected buttons, drawers, and styles
  api.dispose();
  assert.equal(doc.querySelectorAll('button[data-hakimi-code-run="true"]').length, 0);
  assert.equal(doc.querySelectorAll('[data-hakimi-code-output="true"]').length, 0);
  assert.equal(doc.getElementById('ag-code-block-runner-style'), null);
});
