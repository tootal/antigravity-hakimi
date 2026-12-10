'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const network = require('../payload/dist/hakimi-network');

test('HTTP proxy input accepts Clash endpoints and rejects unsupported address components', () => {
  assert.deepEqual(network.normalizeProxy(null), { enabled: false, url: '' });
  assert.deepEqual(network.normalizeProxy({ enabled: true, url: ' http://localhost:7897/ ' }), {
    enabled: true, url: 'http://localhost:7897'
  });
  assert.throws(() => network.normalizeProxy({ enabled: true, url: 'localhost:7897' }), /HTTP/);
  for (const url of ['', 'localhost:7897', 'https://localhost:7897', 'socks5://localhost:7897',
    'http://user:pass@localhost:7897', 'http://localhost:7897/path', 'http://localhost:7897?x=1']) {
    assert.throws(() => network.normalizeProxy({ enabled: true, url }), url);
  }
});

test('disabled proxy preserves the external environment exactly', () => {
  const env = { HTTP_PROXY: 'http://external:8000', no_proxy: '.example.com', OTHER: 'keep' };
  const original = { ...env };
  network.applyProxyEnvironment({ enabled: false, url: '' }, env);
  assert.deepEqual(env, original);
});

test('enable, change and disable across inherited restart environments restore original values', () => {
  for (const original of [{ OTHER: 'keep' }, {
    HTTP_PROXY: 'http://external:8000', https_proxy: 'http://external:8001',
    NO_PROXY: '.example.com', no_proxy: 'internal', ALL_PROXY: 'socks5://external:9000'
  }]) {
    const first = { ...original };
    network.applyProxyEnvironment({ enabled: true, url: 'http://127.0.0.1:7897' }, first);
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
      assert.equal(first[key], 'http://127.0.0.1:7897');
    }
    for (const host of ['localhost', '127.0.0.1', '::1']) assert.ok(first.NO_PROXY.split(',').includes(host));
    assert.equal(first.NO_PROXY, first.no_proxy);
    const second = { ...first };
    network.applyProxyEnvironment({ enabled: true, url: 'http://127.0.0.1:8888' }, second);
    assert.equal(second.HTTPS_PROXY, 'http://127.0.0.1:8888');
    const third = { ...second };
    network.applyProxyEnvironment({ enabled: false, url: '' }, third);
    assert.deepEqual(third, original);
  }
});

test('saved settings apply on the next process start, before children inherit the environment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-network-'));
  try {
    const modulePath = path.resolve(__dirname, '../payload/dist/hakimi-network.js');
    const code = `(async () => {
      const assert = require('node:assert/strict');
      const network = require(${JSON.stringify(modulePath)});
      const { loadModulesConfig, saveModulesConfig } = require(${JSON.stringify(path.resolve(__dirname, '../payload/dist/modules-config.js'))});
      const calls = [];
      const electron = {app: {whenReady: () => Promise.resolve()}, session: {defaultSession: {setProxy: async config => calls.push(config)}}};
      network.initializeNetwork(electron);
      network.saveNetworkSettings({enabled: true, url: 'http://127.0.0.1:7897'});
      assert.equal(network.getNetworkSettings().restartRequired, true);
      assert.equal(process.env.HTTP_PROXY, 'http://external:8000');
      network.initializeNetwork(electron);
      await new Promise(setImmediate);
      assert.equal(network.getNetworkSettings().restartRequired, false);
      const child = require('node:child_process').spawnSync(process.execPath, ['-p', 'process.env.HTTPS_PROXY'], {encoding: 'utf8'});
      assert.equal(child.status, 0);
      assert.equal(child.stdout.trim(), 'http://127.0.0.1:7897');
      const cfg = loadModulesConfig();
      cfg.modules.chinese.language = 'en';
      saveModulesConfig(cfg);
      assert.equal(network.getNetworkSettings().enabled, true);
      network.saveNetworkSettings({enabled: false, url: 'http://127.0.0.1:7897'});
      assert.equal(process.env.HTTP_PROXY, 'http://127.0.0.1:7897');
      assert.equal(network.getNetworkSettings().restartRequired, true);
      network.initializeNetwork(electron);
      assert.equal(process.env.HTTP_PROXY, 'http://external:8000');
      assert.equal(process.env.HAKIMI_NETWORK_ORIGINAL_ENV, undefined);
      assert.equal(network.getNetworkSettings().restartRequired, false);
      setImmediate(() => {
        assert.deepEqual(calls, [{mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:7897', proxyBypassRules: '<local>'}]);
      });
    })();`;
    const child = spawnSync(process.execPath, ['-e', code], {
      env: { ...process.env, AG_METER_STATE_DIR: dir, HTTP_PROXY: 'http://external:8000', HAKIMI_NETWORK_ORIGINAL_ENV: '' },
      encoding: 'utf8'
    });
    assert.equal(child.status, 0, child.stderr);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'modules.json'), 'utf8'));
    assert.equal(saved.modules.chinese.language, 'en');
    assert.deepEqual(saved.networkProxy, { enabled: false, url: 'http://127.0.0.1:7897' });
    assert.equal(JSON.stringify(saved).includes('external:8000'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function networkUi(remote = false) {
  const elements = Object.fromEntries([
    'network-settings-card', 'network-enabled', 'network-address', 'network-settings-badge',
    'network-save', 'network-restart', 'network-result'
  ].map(id => [id, {
    value: '', dataset: {}, hidden: false, disabled: true, attrs: { 'aria-checked': 'false' }, listeners: {},
    getAttribute(key) { return this.attrs[key]; },
    setAttribute(key, value) { this.attrs[key] = value; },
    addEventListener(type, callback) { this.listeners[type] = callback; }
  }]));
  let stored = { enabled: false, url: '', restartRequired: false };
  let restarts = 0;
  let reads = 0;
  const context = {
    el: id => elements[id], getRemoteSshMeta: () => remote, t: key => key,
    invokeRestartHostApi: async () => { restarts++; return { ok: true }; },
    window: { contextMeterAPI: { networkSettings: async input => {
      reads++;
      if (input) {
        try { stored = { ...network.normalizeProxy(input), restartRequired: input.enabled }; }
        catch (error) { return { ok: false, error: error.message }; }
      }
      return { ok: true, data: stored };
    } } }
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/settings-panel.js'), 'utf8').split('  // -------------------------------------------------------------')[0];
  vm.runInNewContext(source, context);
  return { elements, restarts: () => restarts, reads: () => reads };
}

test('settings card separates editing, saving and explicit restart', async () => {
  const ui = networkUi();
  await new Promise(setImmediate);
  const e = ui.elements;
  assert.equal(e['network-save'].disabled, true);
  e['network-enabled'].listeners.click();
  assert.equal(e['network-address'].disabled, false);
  e['network-address'].value = 'http://127.0.0.1:7897';
  e['network-address'].listeners.input();
  assert.equal(e['network-settings-badge'].textContent, 'network.unsaved');
  await e['network-save'].listeners.click();
  assert.equal(e['network-settings-badge'].textContent, 'network.pending');
  assert.equal(e['network-restart'].hidden, false);
  assert.equal(ui.restarts(), 0);
  await e['network-restart'].listeners.click();
  assert.equal(ui.restarts(), 1);
});

test('invalid proxy save remains editable and Remote SSH does not read local proxy settings', async () => {
  const ui = networkUi();
  await new Promise(setImmediate);
  const e = ui.elements;
  e['network-enabled'].listeners.click();
  e['network-address'].value = 'socks5://127.0.0.1:7897';
  await e['network-save'].listeners.click();
  assert.equal(e['network-settings-badge'].textContent, 'network.unsaved');
  assert.equal(e['network-restart'].hidden, true);
  assert.match(e['network-result'].textContent, /HTTP/);
  const remote = networkUi(true);
  assert.equal(remote.elements['network-settings-card'].hidden, true);
  assert.equal(remote.reads(), 0);
});

test('proxy settings IPC rejects non-local frames and Remote SSH before accessing local settings', async () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (id, ...args) {
    if (id === './remote/windowBackends') {
      return { remoteBackendOf: sender => sender.remote ? { kind: 'ssh', hostId: 'test-host' } : null };
    }
    return originalLoad.call(this, id, ...args);
  };
  try {
    const { handleNetworkSettings } = require('../payload/dist/meter-main');
    await assert.rejects(handleNetworkSettings({ sender: { getURL: () => 'https://example.com' } }), /本机/);
    const remote = { sender: { remote: true, getURL: () => 'http://127.0.0.1:1234/' } };
    for (const input of [undefined, { enabled: true, url: 'http://localhost:7897' }]) {
      const res = await handleNetworkSettings(remote, input);
      assert.equal(res.ok, false);
      assert.match(res.error, /本机/);
    }
  } finally {
    Module._load = originalLoad;
  }
});

test('initializeNetwork fails open on malformed stored config, bad env snapshot, or setProxy rejection', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-network-corrupt-'));
  try {
    fs.writeFileSync(path.join(dir, 'modules.json'), JSON.stringify({
      schemaVersion: '0.8.3',
      networkProxy: { enabled: true, url: 'not-a-valid-url' },
      modules: { meter: { enabled: true }, chinese: { enabled: true, language: 'zh-CN' } }
    }));
    const modulePath = path.resolve(__dirname, '../payload/dist/hakimi-network.js');
    const code = `(async () => {
      const assert = require('node:assert/strict');
      const network = require(${JSON.stringify(modulePath)});
      let unhandled = false;
      process.on('unhandledRejection', () => { unhandled = true; });
      const electron = {
        app: { whenReady: () => Promise.resolve() },
        session: { defaultSession: { setProxy: () => Promise.reject(new Error('session-boom')) } }
      };
      // Corrupted stored URL + corrupted ORIGINAL_ENV JSON must not throw at startup
      assert.doesNotThrow(() => network.initializeNetwork(electron));
      assert.equal(process.env.HAKIMI_NETWORK_ORIGINAL_ENV, undefined);
      assert.equal(network.getNetworkSettings().restartRequired, true);
      // Saving valid config then re-initializing with rejecting setProxy must not trigger unhandledRejection
      network.saveNetworkSettings({ enabled: true, url: 'http://127.0.0.1:7897' });
      assert.doesNotThrow(() => network.initializeNetwork(electron));
      await network.configureProxySession(null);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled, false);
    })();`;
    const child = spawnSync(process.execPath, ['-e', code], {
      env: { ...process.env, AG_METER_STATE_DIR: dir, HAKIMI_NETWORK_ORIGINAL_ENV: '{broken-json' },
      encoding: 'utf8'
    });
    assert.equal(child.status, 0, child.stderr);

    // Non-object networkProxy in modules.json is cleanly sanitized to defaults
    fs.writeFileSync(path.join(dir, 'modules.json'), JSON.stringify({
      schemaVersion: '0.8.3',
      networkProxy: 'corrupted-string',
      modules: { meter: { enabled: true }, chinese: { enabled: true, language: 'zh-CN' } }
    }));
    const checkSanitize = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const { loadModulesConfig } = require(${JSON.stringify(path.resolve(__dirname, '../payload/dist/modules-config.js'))});
      assert.deepEqual(loadModulesConfig().networkProxy, { enabled: false, url: '' });
    `], { env: { ...process.env, AG_METER_STATE_DIR: dir }, encoding: 'utf8' });
    assert.equal(checkSanitize.status, 0, checkSanitize.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main network startup hook preserves strict mode, strips legacy hook, and fails open on require error', () => {
  const { injectMainNetworkSource, cleanMainNetworkSource } = require('../payload/dist/modular-installer');
  const original = '"use strict";\nglobalThis.ran = true;\n';
  const injected = injectMainNetworkSource(original, './hakimi-network');
  assert.ok(injected.startsWith('"use strict";\n'));
  assert.equal(cleanMainNetworkSource(injected), original);
  assert.equal(injectMainNetworkSource(injected, './hakimi-network'), injected);

  // Legacy untagged hook from earlier builds is stripped without duplicating
  const legacy = '"use strict";\nrequire("./hakimi-network").initializeNetwork();\n' + original;
  assert.equal(cleanMainNetworkSource(legacy), original);
  assert.equal(injectMainNetworkSource(legacy, './hakimi-network'), injected);

  // Startup continues even if hakimi-network throws
  const ctx = {
    console: { warn() {} },
    require() { throw new Error('missing-module'); }
  };
  vm.runInNewContext(injected, ctx);
  assert.equal(ctx.ran, true);
});

test('settings card degrades gracefully when host bridge lacks networkSettings API', async () => {
  const elements = Object.fromEntries([
    'network-settings-card', 'network-enabled', 'network-address', 'network-settings-badge',
    'network-save', 'network-restart', 'network-result'
  ].map(id => [id, {
    value: '', dataset: {}, hidden: false, disabled: true, attrs: { 'aria-checked': 'false' }, listeners: {},
    getAttribute(key) { return this.attrs[key]; },
    setAttribute(key, value) { this.attrs[key] = value; },
    addEventListener(type, callback) { this.listeners[type] = callback; }
  }]));
  const context = {
    el: id => elements[id], getRemoteSshMeta: () => false, t: key => key,
    invokeRestartHostApi: async () => ({ ok: true }),
    window: { contextMeterAPI: {} }
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/settings-panel.js'), 'utf8').split('  // -------------------------------------------------------------')[0];
  assert.doesNotThrow(() => vm.runInNewContext(source, context));
  await new Promise(setImmediate);
  assert.equal(elements['network-settings-badge'].textContent, 'mod.readFail');
  assert.equal(elements['network-result'].textContent, 'msg.noHostBridge');
});

test('window proxy configuration only targets local defaultSession and never overwrites SSH partition sessions', () => {
  const { shouldConfigureWindowProxySession } = require('../payload/dist/meter-main');
  const defaultSession = { setProxy: async () => {} };
  const sshPartitionSession = { setProxy: async () => {} };
  const localWin = { id: 1 };
  const sshWin = { id: 2 };

  // Local window on defaultSession receives proxy configuration
  assert.equal(
    shouldConfigureWindowProxySession(localWin, { session: defaultSession }, {
      defaultSession,
      getRemoteBackendForWindow: () => null
    }),
    true
  );

  // Remote SSH window before registerRemoteWindow runs: getRemoteBackendForWindow is still null,
  // but its isolated partition session differs from defaultSession and must not be overwritten.
  assert.equal(
    shouldConfigureWindowProxySession(sshWin, { session: sshPartitionSession }, {
      defaultSession,
      getRemoteBackendForWindow: () => null
    }),
    false
  );

  // Registered Remote SSH window is always skipped
  assert.equal(
    shouldConfigureWindowProxySession(sshWin, { session: defaultSession }, {
      defaultSession,
      getRemoteBackendForWindow: () => ({ kind: 'ssh', hostId: 'devbox' })
    }),
    false
  );

  // Missing defaultSession fails closed without touching unknown sessions
  assert.equal(
    shouldConfigureWindowProxySession(localWin, { session: sshPartitionSession }, {
      defaultSession: null,
      getRemoteBackendForWindow: () => null
    }),
    false
  );
});

test('configureProxySession never overwrites non-default or Remote SSH partition sessions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-network-ssh-iso-'));
  try {
    const modulePath = path.resolve(__dirname, '../payload/dist/hakimi-network.js');
    const code = `(async () => {
      const assert = require('node:assert/strict');
      const network = require(${JSON.stringify(modulePath)});
      const defaultCalls = [];
      const sshCalls = [];
      const defaultSession = { setProxy: async (cfg) => defaultCalls.push(cfg) };
      const sshSession = { setProxy: async (cfg) => sshCalls.push(cfg) };
      const electron = {
        app: { whenReady: () => Promise.resolve() },
        session: { defaultSession }
      };
      network.saveNetworkSettings({ enabled: true, url: 'http://127.0.0.1:7897' });
      network.initializeNetwork(electron);
      await new Promise(setImmediate);
      assert.equal(defaultCalls.length, 1);

      // Even before registerRemoteWindow runs, an SSH partition session (!== defaultSession) MUST NOT be clobbered
      await network.configureProxySession(sshSession, electron);
      assert.equal(sshCalls.length, 0, 'SSH partition session proxy must stay untouched');

      // Explicit defaultSession call still works
      await network.configureProxySession(defaultSession, electron);
      assert.equal(defaultCalls.length, 2);
    })();`;
    const child = spawnSync(process.execPath, ['-e', code], {
      env: { ...process.env, AG_METER_STATE_DIR: dir },
      encoding: 'utf8'
    });
    assert.equal(child.status, 0, child.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
