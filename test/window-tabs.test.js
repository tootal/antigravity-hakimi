'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');

const ROOT = path.resolve(__dirname, '..');
const asarEngine = require(path.join(ROOT, 'payload', 'dist', 'asar-engine.js'));
const { packHakimiAsar } = require(path.join(ROOT, 'scripts', 'pack-hakimi-asar.js'));
const { cleanUtilsSource, verifyCleanStructure } = require(path.join(ROOT, 'payload', 'dist', 'modular-installer.js'));
const { loadModulesConfig, saveModulesConfig, inspectDiskModules, getModulesConfigPath } = require(
  path.join(ROOT, 'payload', 'dist', 'modules-config.js')
);
const windowTabs = require(path.join(ROOT, 'payload', 'dist', 'hakimi-window-tabs.js'));
const meterMain = require(path.join(ROOT, 'payload', 'dist', 'meter-main.js'));

function withTempStateDir(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-window-tabs-'));
  const prev = process.env.AG_METER_STATE_DIR;
  process.env.AG_METER_STATE_DIR = tmp;
  windowTabs.resetWindowTabsStateForTest();
  const cleanup = () => {
    windowTabs.resetWindowTabsStateForTest();
    if (prev === undefined) delete process.env.AG_METER_STATE_DIR;
    else process.env.AG_METER_STATE_DIR = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  try {
    const res = fn(tmp);
    if (res && typeof res.then === 'function') {
      return res.finally(cleanup);
    }
    cleanup();
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

function makeFakeWindow({
  isBase = false,
  title = 'Antigravity',
  tabbingIdentifier = undefined,
  bounds = { x: 100, y: 100, width: 1200, height: 800 },
  topChrome = 32,
  focused = false,
  minimized = false,
  fullscreen = false,
  visible = true,
} = {}) {
  const emitter = new EventEmitter();
  let curTitle = title;
  let destroyed = false;
  let curFocused = focused;
  let curChrome = topChrome;
  let curFullscreen = fullscreen;
  let curVisible = visible;
  const tabbed = [];
  let toggleCalls = 0;
  let showCalls = 0;
  let showInactiveCalls = 0;
  let focusCalls = 0;
  const setFullScreenCalls = [];
  const win = Object.assign(emitter, {
    _isBase: isBase,
    tabbingIdentifier,
    tabbed,
    getToggleTabBarCalls: () => toggleCalls,
    getShowCalls: () => showCalls,
    getShowInactiveCalls: () => showInactiveCalls,
    getFocusCalls: () => focusCalls,
    getSetFullScreenCalls: () => setFullScreenCalls.slice(),
    getTopChrome: () => curChrome,
    setTopChrome: (v) => { curChrome = v; },
    setFullScreenFlag: (v) => { curFullscreen = Boolean(v); },
    isVisible: () => curVisible,
    isDestroyed: () => destroyed,
    isFocused: () => curFocused,
    isMinimized: () => minimized,
    isFullScreen: () => curFullscreen,
    setFullScreen: (flag) => {
      setFullScreenCalls.push(Boolean(flag));
    },
    getBounds: () => ({ ...bounds }),
    getContentBounds: () => ({
      x: bounds.x,
      y: bounds.y + curChrome,
      width: bounds.width,
      height: bounds.height - curChrome,
    }),
    getTitle: () => curTitle,
    setTitle: (t) => { curTitle = String(t); },
    toggleTabBar: () => {
      toggleCalls += 1;
      curChrome = curChrome >= 50 ? 32 : 68;
    },
    show: () => {
      showCalls += 1;
      curVisible = true;
    },
    showInactive: () => {
      showInactiveCalls += 1;
      curVisible = true;
    },
    focus: () => {
      focusCalls += 1;
      curFocused = true;
      curVisible = true;
      emitter.emit('focus');
    },
    blur: () => { curFocused = false; },
    addTabbedWindow: (child) => {
      tabbed.push(child);
      curChrome = 68;
      child.setTopChrome(68);
      if (curFullscreen) {
        child.setFullScreenFlag(true);
      }
      curFocused = false;
      child.focus();
    },
    destroy: () => {
      destroyed = true;
      emitter.emit('closed');
    },
  });
  return win;
}

function makeFakeElectron(windows = [], { themeSource = 'system', userDataDir = '' } = {}) {
  const app = new EventEmitter();
  app.getPath = (name) => (name === 'userData' ? userDataDir : '');
  const nativeTheme = { themeSource };
  return {
    app,
    nativeTheme,
    BaseWindow: {
      getAllWindows: () => windows.filter((w) => !w.isDestroyed()),
    },
    BrowserWindow: {
      getAllWindows: () => windows.filter((w) => !w.isDestroyed() && !w._isBase),
    },
  };
}

test('formatSshTabTitle puts SSH host first and strips duplicate suffixes / generic app names', () => {
  assert.equal(windowTabs.formatSshTabTitle('Antigravity (SSH: gpu-01)', 'gpu-01'), 'SSH: gpu-01');
  assert.equal(windowTabs.formatSshTabTitle('哈基米 (SSH: gpu-01)', 'gpu-01'), 'SSH: gpu-01');
  assert.equal(
    windowTabs.formatSshTabTitle('Fix login timeout (SSH: gpu-01)', 'gpu-01'),
    'SSH: gpu-01 · Fix login timeout'
  );
  assert.equal(windowTabs.formatSshTabTitle('SSH: gpu-01 · Already', 'gpu-01'), 'SSH: gpu-01 · Already');
  assert.equal(windowTabs.extractSshLabel(' (SSH: prod-box)', {}), 'prod-box');
});

test('modules-config persists and sanitizes windowTabs mode alongside other fields', () => {
  withTempStateDir(() => {
    const initial = loadModulesConfig();
    assert.deepEqual(initial.windowTabs, { mode: 'all', alwaysShowTabBar: true });

    const saved = windowTabs.saveWindowTabsSettings({ mode: 'ssh-only' }, { platform: 'darwin' });
    assert.equal(saved.mode, 'ssh-only');
    assert.equal(saved.alwaysShowTabBar, true);
    assert.deepEqual(loadModulesConfig().windowTabs, { mode: 'ssh-only', alwaysShowTabBar: true });

    // Partial toggle update preserves mode
    const savedBar = windowTabs.saveWindowTabsSettings({ alwaysShowTabBar: false }, { platform: 'darwin' });
    assert.equal(savedBar.mode, 'ssh-only');
    assert.equal(savedBar.alwaysShowTabBar, false);

    // Other saves keep windowTabs intact
    const cfg = loadModulesConfig();
    cfg.modules.chinese.language = 'en';
    saveModulesConfig(cfg);
    assert.deepEqual(loadModulesConfig().windowTabs, { mode: 'ssh-only', alwaysShowTabBar: false });

    // Malformed value sanitizes safely back to default
    const cfgPath = getModulesConfigPath();
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    raw.windowTabs = { mode: 'invalid-mode' };
    fs.writeFileSync(cfgPath, JSON.stringify(raw), 'utf8');
    assert.deepEqual(loadModulesConfig().windowTabs, { mode: 'all', alwaysShowTabBar: true });
  });
});

test('alwaysShowTabBar toggles native tab bar on single window immediately and reconciles on tab close', () => {
  withTempStateDir(() => {
    const wins = [];
    const electron = makeFakeElectron(wins);

    const localWin = makeFakeWindow({
      isBase: true,
      title: '哈基米',
      tabbingIdentifier: windowTabs.TAB_GROUP_ALL,
      topChrome: 32,
      focused: true,
    });
    wins.push(localWin);

    // Default alwaysShowTabBar=true opens tab bar immediately for single local window
    windowTabs.attachWindowToTabGroup(localWin, { platform: 'darwin', electron, options: {} });
    assert.equal(localWin.getToggleTabBarCalls(), 1);
    assert.equal(localWin.getTopChrome(), 68);
    assert.equal(windowTabs.isNativeTabBarVisible(localWin), true);

    // Live toggle OFF hides tab bar immediately without restartRequired
    const offRes = windowTabs.saveWindowTabsSettings({ alwaysShowTabBar: false }, { platform: 'darwin', electron });
    assert.equal(offRes.alwaysShowTabBar, false);
    assert.equal(offRes.restartRequired, false);
    assert.equal(localWin.getToggleTabBarCalls(), 2);
    assert.equal(localWin.getTopChrome(), 32);

    // Live toggle ON shows tab bar immediately again
    const onRes = windowTabs.saveWindowTabsSettings({ alwaysShowTabBar: true }, { platform: 'darwin', electron });
    assert.equal(onRes.alwaysShowTabBar, true);
    assert.equal(localWin.getToggleTabBarCalls(), 3);
    assert.equal(localWin.getTopChrome(), 68);

    // Idempotent when already visible
    assert.equal(windowTabs.setSingleWindowTabBarVisible(localWin, true), false);
    assert.equal(localWin.getToggleTabBarCalls(), 3);

    // With 2 tabs open, toggling alwaysShowTabBar does not call toggleTabBar on multi-tab group
    const sshWin = makeFakeWindow({
      title: 'SSH: box-1',
      tabbingIdentifier: windowTabs.TAB_GROUP_ALL,
      topChrome: 32,
    });
    wins.push(sshWin);
    windowTabs.attachWindowToTabGroup(sshWin, {
      platform: 'darwin',
      electron,
      options: { additionalArguments: ['--agy-backend=ssh'], titleSuffix: ' (SSH: box-1)' },
    });
    const beforeMultiToggle = localWin.getToggleTabBarCalls();
    windowTabs.saveWindowTabsSettings({ alwaysShowTabBar: false }, { platform: 'darwin', electron });
    assert.equal(localWin.getToggleTabBarCalls(), beforeMultiToggle);

    // Turn back on, simulate macOS collapsing tab bar when 2nd tab closes -> reconciled back to visible
    windowTabs.saveWindowTabsSettings({ alwaysShowTabBar: true }, { platform: 'darwin', electron });
    localWin.setTopChrome(32);
    sshWin.destroy();
    assert.equal(localWin.getTopChrome(), 68);
  });
});

test('macOS nativeTheme.themeSource syncs with Antigravity dark/light theme on startup, live switch, inherit, and off reset', () => {
  withTempStateDir((tmp) => {
    const settingsPath = path.join(tmp, 'config.json');
    const storagePath = path.join(tmp, 'app_storage.json');
    const electron = makeFakeElectron([], { themeSource: 'system', userDataDir: tmp });

    // 1. Dark hubSurfaceBackgroundColor (#070708) forces nativeTheme.themeSource = 'dark' before window creation
    fs.writeFileSync(storagePath, JSON.stringify({ hubSurfaceBackgroundColor: '#070708' }), 'utf8');
    const darkOpts = {
      title: 'Antigravity',
      titleBarStyle: 'hidden',
      backgroundColor: '#FAFAFA',
      webPreferences: {},
    };
    windowTabs.applyWindowTabOptions(darkOpts, {
      platform: 'darwin',
      electron,
      settingsPath,
      storagePath,
      options: {},
    });
    assert.equal(electron.nativeTheme.themeSource, 'dark');

    // 2. Live host switch to light updates nativeTheme.themeSource = 'light'
    assert.equal(
      windowTabs.syncNativeThemeFromHost(
        { hostTheme: 'light', color: '#FFFFFF' },
        { platform: 'darwin', electron, settingsPath, storagePath }
      ),
      true
    );
    assert.equal(electron.nativeTheme.themeSource, 'light');

    // 3. Live host switch back to dark updates nativeTheme.themeSource = 'dark'
    windowTabs.syncNativeThemeFromHost(
      { hostTheme: 'dark', color: '#070708' },
      { platform: 'darwin', electron, settingsPath, storagePath }
    );
    assert.equal(electron.nativeTheme.themeSource, 'dark');

    // 4. Explicit THEME_MODE_INHERIT keeps nativeTheme.themeSource = 'system'
    fs.writeFileSync(settingsPath, JSON.stringify({ userSettings: { themeMode: 'THEME_MODE_INHERIT' } }), 'utf8');
    windowTabs.syncNativeThemeFromHost(
      { hostTheme: 'dark', color: '#070708' },
      { platform: 'darwin', electron, settingsPath, storagePath }
    );
    assert.equal(electron.nativeTheme.themeSource, 'system');

    // 5. Explicit dark again, then turning windowTabs off restores 'system'
    fs.writeFileSync(settingsPath, JSON.stringify({ userSettings: { themeMode: 'THEME_MODE_DARK' } }), 'utf8');
    windowTabs.syncNativeThemeFromHost(
      { hostTheme: 'dark' },
      { platform: 'darwin', electron, settingsPath, storagePath }
    );
    assert.equal(electron.nativeTheme.themeSource, 'dark');

    windowTabs.saveWindowTabsSettings({ mode: 'off' }, { platform: 'darwin', electron });
    assert.equal(electron.nativeTheme.themeSource, 'system');
  });
});

test('ssh-only mode keeps local window borderless, tabs SSH windows together, and aligns bounds', () => {
  withTempStateDir(() => {
    windowTabs.saveWindowTabsSettings({ mode: 'ssh-only' }, { platform: 'darwin' });
    const wins = [];
    const electron = makeFakeElectron(wins);

    // 1. Local window stays hidden titlebar (untouched)
    const localOpts = {
      title: '哈基米',
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 12, y: 12 },
      width: 1400,
      height: 900,
      webPreferences: {},
    };
    assert.equal(
      windowTabs.applyWindowTabOptions(localOpts, { platform: 'darwin', electron, options: {} }),
      false
    );
    assert.equal(localOpts.titleBarStyle, 'hidden');
    assert.deepEqual(localOpts.trafficLightPosition, { x: 12, y: 12 });
    assert.equal(localOpts.tabbingIdentifier, undefined);

    const localWin = makeFakeWindow({ isBase: true, title: '哈基米', focused: true });
    wins.push(localWin);
    let localFocusedCalls = 0;
    windowTabs.attachWindowToTabGroup(localWin, {
      platform: 'darwin',
      electron,
      options: {},
      focusLocalWindow: () => { localFocusedCalls += 1; },
    });

    // 2. First SSH window gets native titlebar + SSH tab group + formatted title
    const ssh1Opts = {
      title: 'Antigravity (SSH: gpu-01)',
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 12, y: 12 },
      x: 140,
      y: 140,
      width: 1200,
      height: 800,
      webPreferences: { partition: 'persist:ssh-a', additionalArguments: ['--agy-backend=ssh'] },
    };
    const ssh1CreateOpts = {
      partition: 'persist:ssh-a',
      titleSuffix: ' (SSH: gpu-01)',
      additionalArguments: ['--agy-backend=ssh'],
    };
    assert.equal(
      windowTabs.applyWindowTabOptions(ssh1Opts, {
        platform: 'darwin',
        electron,
        options: ssh1CreateOpts,
        badge: ' (SSH: gpu-01)',
      }),
      true
    );
    assert.equal(ssh1Opts.titleBarStyle, undefined);
    assert.equal(ssh1Opts.trafficLightPosition, undefined);
    assert.equal(ssh1Opts.tabbingIdentifier, windowTabs.TAB_GROUP_SSH);
    assert.equal(ssh1Opts.title, 'SSH: gpu-01');

    const ssh1Win = makeFakeWindow({
      title: ssh1Opts.title,
      tabbingIdentifier: ssh1Opts.tabbingIdentifier,
      bounds: { x: 200, y: 180, width: 1100, height: 760 },
      focused: true,
    });
    wins.push(ssh1Win);
    assert.equal(
      windowTabs.attachWindowToTabGroup(ssh1Win, {
        platform: 'darwin',
        electron,
        options: ssh1CreateOpts,
        badge: ' (SSH: gpu-01)',
      }),
      false // First SSH window is the anchor
    );

    // Wrapped setTitle reformats page-title-updated calls
    ssh1Win.setTitle('Debug GPU OOM (SSH: gpu-01)');
    assert.equal(ssh1Win.getTitle(), 'SSH: gpu-01 · Debug GPU OOM');

    // 3. Second SSH window aligns bounds to ssh1Win and auto-merges into ssh1Win
    const ssh2Opts = {
      title: 'Antigravity (SSH: prod-box)',
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 12, y: 12 },
      x: 240,
      y: 220,
      width: 1400,
      height: 900,
      webPreferences: { partition: 'persist:ssh-b', additionalArguments: ['--agy-backend=ssh'] },
    };
    const ssh2CreateOpts = {
      partition: 'persist:ssh-b',
      titleSuffix: ' (SSH: prod-box)',
      additionalArguments: ['--agy-backend=ssh'],
    };
    assert.equal(
      windowTabs.applyWindowTabOptions(ssh2Opts, {
        platform: 'darwin',
        electron,
        options: ssh2CreateOpts,
        badge: ' (SSH: prod-box)',
      }),
      true
    );
    assert.equal(ssh2Opts.x, 200);
    assert.equal(ssh2Opts.y, 180);
    assert.equal(ssh2Opts.width, 1100);
    assert.equal(ssh2Opts.height, 760);

    const ssh2Win = makeFakeWindow({
      title: ssh2Opts.title,
      tabbingIdentifier: ssh2Opts.tabbingIdentifier,
      bounds: { x: 200, y: 180, width: 1100, height: 760 },
    });
    wins.push(ssh2Win);
    assert.equal(
      windowTabs.attachWindowToTabGroup(ssh2Win, {
        platform: 'darwin',
        electron,
        options: ssh2CreateOpts,
        badge: ' (SSH: prod-box)',
      }),
      true
    );
    assert.deepEqual(ssh1Win.tabbed, [ssh2Win]);

    // Clicking native '+' on SSH tab bar focuses local window to pick next host
    electron.app.emit('new-window-for-tab');
    assert.equal(localFocusedCalls, 1);

    // Switching mode to 'off' while SSH windows are open reports restartRequired=true
    const afterOff = windowTabs.saveWindowTabsSettings({ mode: 'off' }, { platform: 'darwin', electron });
    assert.equal(afterOff.restartRequired, true);
    assert.equal(afterOff.openSshCount, 2);

    // Once SSH windows close, only local window remains -> restartRequired becomes false
    ssh1Win.destroy();
    ssh2Win.destroy();
    const afterClose = windowTabs.getWindowTabsSettings({ platform: 'darwin', electron });
    assert.equal(afterClose.openSshCount, 0);
    assert.equal(afterClose.restartRequired, false);
  });
});

test('all mode merges SSH BrowserWindow into local BaseWindow, respects inactive restore, and handles + button', () => {
  withTempStateDir(() => {
    windowTabs.saveWindowTabsSettings({ mode: 'all' }, { platform: 'darwin' });
    const wins = [];
    const electron = makeFakeElectron(wins);

    const localOpts = {
      title: '哈基米',
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 12, y: 12 },
      width: 1400,
      height: 900,
      webPreferences: {},
    };
    assert.equal(
      windowTabs.applyWindowTabOptions(localOpts, { platform: 'darwin', electron, options: {} }),
      true
    );
    assert.equal(localOpts.tabbingIdentifier, windowTabs.TAB_GROUP_ALL);
    assert.equal(localOpts.titleBarStyle, undefined);

    const localWin = makeFakeWindow({
      isBase: true,
      title: '哈基米',
      tabbingIdentifier: localOpts.tabbingIdentifier,
      focused: true,
    });
    wins.push(localWin);
    let newLocalTabCalls = 0;
    windowTabs.attachWindowToTabGroup(localWin, {
      platform: 'darwin',
      electron,
      options: {},
      openNewLocalWindow: () => { newLocalTabCalls += 1; },
    });

    // Restored SSH window with inactive=true merges into local BaseWindow and returns focus to local
    const sshOpts = {
      title: 'Antigravity (SSH: box-1)',
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 12, y: 12 },
      webPreferences: { partition: 'persist:ssh-1', additionalArguments: ['--agy-backend=ssh'] },
    };
    const sshCreateOpts = {
      inactive: true,
      partition: 'persist:ssh-1',
      titleSuffix: ' (SSH: box-1)',
      additionalArguments: ['--agy-backend=ssh'],
    };
    assert.equal(
      windowTabs.applyWindowTabOptions(sshOpts, {
        platform: 'darwin',
        electron,
        options: sshCreateOpts,
        badge: ' (SSH: box-1)',
      }),
      true
    );
    const sshWin = makeFakeWindow({
      title: sshOpts.title,
      tabbingIdentifier: sshOpts.tabbingIdentifier,
    });
    wins.push(sshWin);
    let sshNewWindowCalled = 0;
    assert.equal(
      windowTabs.attachWindowToTabGroup(sshWin, {
        platform: 'darwin',
        electron,
        options: sshCreateOpts,
        badge: ' (SSH: box-1)',
        // Must NOT overwrite local's openNewLocalWindow callback!
        openNewLocalWindow: () => { sshNewWindowCalled += 1; },
      }),
      true
    );
    assert.deepEqual(localWin.tabbed, [sshWin]);
    assert.equal(localWin.isFocused(), true, 'inactive restore should preserve anchor focus');

    // Native '+' button triggers local's openNewLocalWindow (never SSH's closure)
    electron.app.emit('new-window-for-tab');
    assert.equal(newLocalTabCalls, 1);
    assert.equal(sshNewWindowCalled, 0);

    // Switching from 'all' to 'ssh-only' marks restartRequired=true because local BaseWindow is open
    const next = windowTabs.saveWindowTabsSettings({ mode: 'ssh-only' }, { platform: 'darwin', electron });
    assert.equal(next.restartRequired, true);
  });
});

test('single window restoring isFullScreen skips toggleTabBar during transition and restores tab bar after leaving fullscreen', () => {
  withTempStateDir(() => {
    const wins = [];
    const electron = makeFakeElectron(wins);

    const localInitialState = { width: 1400, height: 900, isFullScreen: true, isMaximized: false };
    const localOpts = {
      title: '哈基米',
      fullscreen: true,
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 12, y: 12 },
      width: 1400,
      height: 900,
      webPreferences: {},
    };
    assert.equal(
      windowTabs.applyWindowTabOptions(localOpts, {
        platform: 'darwin',
        electron,
        options: {},
        initialWindowState: localInitialState,
      }),
      true
    );
    // Primary window preserves fullscreen restore flags
    assert.equal(localOpts.fullscreen, true);
    assert.equal(localInitialState.isFullScreen, true);

    // Immediately after BaseWindow({ fullscreen: true }), macOS isFullScreen() is still false mid-animation
    const localWin = makeFakeWindow({
      isBase: true,
      title: '哈基米',
      tabbingIdentifier: localOpts.tabbingIdentifier,
      fullscreen: false,
      topChrome: 32,
      focused: true,
    });
    wins.push(localWin);

    windowTabs.attachWindowToTabGroup(localWin, {
      platform: 'darwin',
      electron,
      options: {},
      windowOptions: localOpts,
      initialWindowState: localInitialState,
      fullScreenSettleMs: 0,
    });

    assert.equal(windowTabs.isWindowFullScreenTransitioning(localWin), true);
    assert.equal(windowTabs.isWindowInOrTransitioningFullScreen(localWin), true);
    assert.equal(localWin.getToggleTabBarCalls(), 0, 'must not call toggleTabBar while entering fullscreen');

    // Manual sync during transition must also skip toggleTabBar
    assert.equal(windowTabs.syncSingleWindowTabBars(true, electron), 0);
    assert.equal(localWin.getToggleTabBarCalls(), 0);

    // Once macOS finishes enter-full-screen, still in fullscreen -> do not toggleTabBar
    localWin.setFullScreenFlag(true);
    localWin.emit('enter-full-screen');
    assert.equal(windowTabs.isWindowFullScreenTransitioning(localWin), false);
    assert.equal(windowTabs.isWindowInOrTransitioningFullScreen(localWin), true);
    assert.equal(localWin.getToggleTabBarCalls(), 0);

    // Leaving fullscreen via setFullScreen(false) stays guarded until leave-full-screen fires
    localWin.setFullScreen(false);
    assert.equal(windowTabs.isWindowFullScreenTransitioning(localWin), true);
    assert.equal(windowTabs.syncSingleWindowTabBars(true, electron), 0);
    assert.equal(localWin.getToggleTabBarCalls(), 0);

    // Once leave-full-screen settles, single-window tab bar is automatically restored
    localWin.setFullScreenFlag(false);
    localWin.emit('leave-full-screen');
    assert.equal(windowTabs.isWindowFullScreenTransitioning(localWin), false);
    assert.equal(localWin.getToggleTabBarCalls(), 1);
    assert.equal(localWin.getTopChrome(), 68);
  });
});

test('startup restore with isFullScreen defers SSH addTabbedWindow and buffered focus until enter-full-screen settles', async () => {
  await withTempStateDir(async () => {
    const wins = [];
    const electron = makeFakeElectron(wins);

    // 1. Main local window restores isFullScreen: true (transition still in progress)
    const localInitialState = { width: 1400, height: 900, isFullScreen: true };
    const localOpts = {
      title: '哈基米',
      fullscreen: true,
      titleBarStyle: 'hidden',
      webPreferences: {},
    };
    windowTabs.applyWindowTabOptions(localOpts, {
      platform: 'darwin',
      electron,
      options: {},
      initialWindowState: localInitialState,
    });
    const localWin = makeFakeWindow({
      isBase: true,
      title: '哈基米',
      tabbingIdentifier: localOpts.tabbingIdentifier,
      fullscreen: false,
      focused: true,
    });
    wins.push(localWin);
    windowTabs.attachWindowToTabGroup(localWin, {
      platform: 'darwin',
      electron,
      options: {},
      windowOptions: localOpts,
      initialWindowState: localInitialState,
      fullScreenSettleMs: 30,
    });
    assert.equal(localWin.getToggleTabBarCalls(), 0);

    // 2. Two SSH windows restore immediately (even with saved isFullScreen: true in ssh_windows.json)
    const ssh1InitialState = { width: 1200, height: 800, isFullScreen: true };
    const ssh1Opts = {
      title: 'Antigravity (SSH: box-1)',
      fullscreen: true,
      titleBarStyle: 'hidden',
      webPreferences: { partition: 'persist:ssh-1', additionalArguments: ['--agy-backend=ssh'] },
    };
    const ssh1CreateOpts = {
      partition: 'persist:ssh-1',
      titleSuffix: ' (SSH: box-1)',
      additionalArguments: ['--agy-backend=ssh'],
    };
    windowTabs.applyWindowTabOptions(ssh1Opts, {
      platform: 'darwin',
      electron,
      options: ssh1CreateOpts,
      badge: ' (SSH: box-1)',
      initialWindowState: ssh1InitialState,
    });
    // Joining an existing tab group must clear both windowOptions.fullscreen and initialWindowState.isFullScreen
    assert.equal(ssh1Opts.fullscreen, undefined);
    assert.equal(ssh1InitialState.isFullScreen, false);
    // Deferred show prevents AppKit auto-tabbing race during makeKeyAndOrderFront:
    assert.equal(ssh1Opts.show, false);

    const ssh1Win = makeFakeWindow({
      title: ssh1Opts.title,
      tabbingIdentifier: ssh1Opts.tabbingIdentifier,
      visible: false,
    });
    wins.push(ssh1Win);
    assert.equal(
      windowTabs.attachWindowToTabGroup(ssh1Win, {
        platform: 'darwin',
        electron,
        options: ssh1CreateOpts,
        badge: ' (SSH: box-1)',
        windowOptions: ssh1Opts,
        initialWindowState: ssh1InitialState,
      }),
      false
    );

    // Simulate sshWindowRestore.js calling win.focus() right after restore()
    ssh1Win.focus();
    assert.equal(ssh1Win.getFocusCalls(), 0, 'native focus must be buffered while anchor enters fullscreen');
    assert.equal(ssh1Win.getShowCalls(), 0, 'native show must be buffered while anchor enters fullscreen');
    assert.deepEqual(localWin.tabbed, [], 'must not call addTabbedWindow during fullscreen transition');

    // Second SSH window must still target localWin (never pending ssh1Win)
    const ssh2InitialState = { width: 1200, height: 800, isFullScreen: true };
    const ssh2Opts = {
      title: 'Antigravity (SSH: box-2)',
      fullscreen: true,
      titleBarStyle: 'hidden',
      webPreferences: { partition: 'persist:ssh-2', additionalArguments: ['--agy-backend=ssh'] },
    };
    const ssh2CreateOpts = {
      partition: 'persist:ssh-2',
      titleSuffix: ' (SSH: box-2)',
      additionalArguments: ['--agy-backend=ssh'],
    };
    windowTabs.applyWindowTabOptions(ssh2Opts, {
      platform: 'darwin',
      electron,
      options: ssh2CreateOpts,
      badge: ' (SSH: box-2)',
      initialWindowState: ssh2InitialState,
    });
    assert.equal(ssh2Opts.show, false);
    assert.equal(ssh2InitialState.isFullScreen, false);

    const ssh2Win = makeFakeWindow({
      title: ssh2Opts.title,
      tabbingIdentifier: ssh2Opts.tabbingIdentifier,
      visible: false,
    });
    wins.push(ssh2Win);
    windowTabs.attachWindowToTabGroup(ssh2Win, {
      platform: 'darwin',
      electron,
      options: ssh2CreateOpts,
      badge: ' (SSH: box-2)',
      windowOptions: ssh2Opts,
      initialWindowState: ssh2InitialState,
    });
    assert.deepEqual(localWin.tabbed, []);
    assert.deepEqual(ssh1Win.tabbed, []);

    // 3. Local window emits enter-full-screen; merge waits for the brief settle delay
    localWin.setFullScreenFlag(true);
    localWin.emit('enter-full-screen');
    assert.deepEqual(localWin.tabbed, [], 'still waiting for post-animation settle delay');

    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(localWin.tabbed, [ssh1Win, ssh2Win]);
    assert.equal(ssh1Win.isVisible(), true);
    assert.ok(ssh1Win.getShowCalls() >= 1);
    assert.ok(ssh1Win.getFocusCalls() >= 1);
    assert.equal(ssh2Win.isVisible(), true);
    assert.ok(ssh2Win.getShowCalls() >= 1);
    assert.equal(ssh1Win.isFullScreen(), true);
    assert.equal(windowTabs.isWindowFullScreenTransitioning(ssh1Win), false);
  });
});

test('settled fullscreen anchor merges new tab cleanly without competing fullscreen or auto-tab double-add', () => {
  withTempStateDir(() => {
    const wins = [];
    const electron = makeFakeElectron(wins);

    const localWin = makeFakeWindow({
      isBase: true,
      title: '哈基米',
      tabbingIdentifier: windowTabs.TAB_GROUP_ALL,
      bounds: { x: 0, y: 0, width: 1728, height: 1117 },
      fullscreen: true,
      focused: true,
    });
    wins.push(localWin);
    windowTabs.attachWindowToTabGroup(localWin, {
      platform: 'darwin',
      electron,
      options: {},
      fullScreenSettleMs: 0,
    });
    assert.equal(windowTabs.isWindowFullScreenTransitioning(localWin), false);

    const sshInitialState = { x: 100, y: 100, width: 1200, height: 800, isFullScreen: true };
    const sshOpts = {
      title: 'Antigravity (SSH: prod)',
      x: 100,
      y: 100,
      width: 1200,
      height: 800,
      fullscreen: true,
      titleBarStyle: 'hidden',
      webPreferences: { partition: 'persist:ssh-prod', additionalArguments: ['--agy-backend=ssh'] },
    };
    const sshCreateOpts = {
      partition: 'persist:ssh-prod',
      titleSuffix: ' (SSH: prod)',
      additionalArguments: ['--agy-backend=ssh'],
    };
    windowTabs.applyWindowTabOptions(sshOpts, {
      platform: 'darwin',
      electron,
      options: sshCreateOpts,
      badge: ' (SSH: prod)',
      initialWindowState: sshInitialState,
    });
    assert.equal(sshOpts.fullscreen, undefined);
    assert.equal(sshInitialState.isFullScreen, false);
    assert.equal(sshOpts.show, false);
    // Must not overwrite normal geometry with fullscreen bounds
    assert.equal(sshOpts.width, 1200);
    assert.equal(sshOpts.height, 800);

    const sshWin = makeFakeWindow({
      title: sshOpts.title,
      tabbingIdentifier: sshOpts.tabbingIdentifier,
      visible: false,
    });
    wins.push(sshWin);
    assert.equal(
      windowTabs.attachWindowToTabGroup(sshWin, {
        platform: 'darwin',
        electron,
        options: sshCreateOpts,
        badge: ' (SSH: prod)',
        windowOptions: sshOpts,
        initialWindowState: sshInitialState,
      }),
      true
    );
    assert.deepEqual(localWin.tabbed, [sshWin]);
    assert.equal(sshWin.getShowCalls(), 1);
    assert.equal(sshWin.isVisible(), true);
  });
});

test('runtime setFullScreen and user-initiated fullscreen transitions guard concurrent tab merges', () => {
  withTempStateDir(() => {
    const wins = [];
    const electron = makeFakeElectron(wins);

    const localWin = makeFakeWindow({
      isBase: true,
      title: '哈基米',
      tabbingIdentifier: windowTabs.TAB_GROUP_ALL,
      fullscreen: false,
      focused: true,
    });
    wins.push(localWin);
    windowTabs.attachWindowToTabGroup(localWin, {
      platform: 'darwin',
      electron,
      options: {},
      fullScreenSettleMs: 0,
    });

    // User clicks macOS green button -> NSWindowStyleMaskFullScreen flips before enter-full-screen fires
    localWin.setFullScreenFlag(true);
    assert.equal(windowTabs.isWindowFullScreenTransitioning(localWin), true);

    const ssh1Opts = {
      title: 'Antigravity (SSH: a)',
      webPreferences: { partition: 'persist:ssh-a', additionalArguments: ['--agy-backend=ssh'] },
    };
    const ssh1CreateOpts = { partition: 'persist:ssh-a', titleSuffix: ' (SSH: a)', additionalArguments: ['--agy-backend=ssh'] };
    windowTabs.applyWindowTabOptions(ssh1Opts, { platform: 'darwin', electron, options: ssh1CreateOpts });
    assert.equal(ssh1Opts.show, false);

    const ssh1Win = makeFakeWindow({ title: ssh1Opts.title, tabbingIdentifier: ssh1Opts.tabbingIdentifier, visible: false });
    wins.push(ssh1Win);
    windowTabs.attachWindowToTabGroup(ssh1Win, {
      platform: 'darwin',
      electron,
      options: ssh1CreateOpts,
      windowOptions: ssh1Opts,
    });
    assert.deepEqual(localWin.tabbed, []);

    localWin.emit('enter-full-screen');
    assert.deepEqual(localWin.tabbed, [ssh1Win]);
    assert.equal(ssh1Win.isVisible(), true);

    // Programmatic exit fullscreen on any member of the tab group guards another concurrent tab until leave-full-screen fires
    localWin.setFullScreen(false);
    assert.equal(windowTabs.isWindowFullScreenTransitioning(localWin), true);

    const ssh2Opts = {
      title: 'Antigravity (SSH: b)',
      webPreferences: { partition: 'persist:ssh-b', additionalArguments: ['--agy-backend=ssh'] },
    };
    const ssh2CreateOpts = { partition: 'persist:ssh-b', titleSuffix: ' (SSH: b)', additionalArguments: ['--agy-backend=ssh'] };
    windowTabs.applyWindowTabOptions(ssh2Opts, { platform: 'darwin', electron, options: ssh2CreateOpts });
    assert.equal(ssh2Opts.show, false);
    const ssh2Win = makeFakeWindow({ title: ssh2Opts.title, tabbingIdentifier: ssh2Opts.tabbingIdentifier, visible: false });
    wins.push(ssh2Win);
    windowTabs.attachWindowToTabGroup(ssh2Win, {
      platform: 'darwin',
      electron,
      options: ssh2CreateOpts,
      windowOptions: ssh2Opts,
    });
    assert.deepEqual(localWin.tabbed, [ssh1Win]);
    assert.deepEqual(ssh1Win.tabbed, [], 'must not merge into focused peer while another tab in the group exits fullscreen');

    localWin.setFullScreenFlag(false);
    ssh1Win.setFullScreenFlag(false);
    localWin.emit('leave-full-screen');
    assert.deepEqual(ssh1Win.tabbed, [ssh2Win]);
    assert.equal(ssh2Win.isVisible(), true);
  });
});

test('fallback timeout and closed transitioning anchor never leave deferred windows stuck hidden', async () => {
  await withTempStateDir(async () => {
    const wins = [];
    const electron = makeFakeElectron(wins);

    // Case 1: Anchor requests fullscreen, enter-full-screen never fires -> fallback unblocks merge
    const anchor1Opts = { title: '哈基米', fullscreen: true, webPreferences: {} };
    windowTabs.applyWindowTabOptions(anchor1Opts, { platform: 'darwin', electron, options: {} });
    const anchor1 = makeFakeWindow({
      isBase: true,
      title: '哈基米',
      tabbingIdentifier: anchor1Opts.tabbingIdentifier,
      fullscreen: false,
      focused: true,
    });
    wins.push(anchor1);
    windowTabs.attachWindowToTabGroup(anchor1, {
      platform: 'darwin',
      electron,
      options: {},
      windowOptions: anchor1Opts,
      fullScreenSettleMs: 0,
      fullScreenFallbackMs: 35,
    });

    const child1Opts = {
      title: 'Antigravity (SSH: timeout-box)',
      webPreferences: { partition: 'persist:ssh-t1', additionalArguments: ['--agy-backend=ssh'] },
    };
    const child1CreateOpts = { partition: 'persist:ssh-t1', titleSuffix: ' (SSH: timeout-box)', additionalArguments: ['--agy-backend=ssh'] };
    windowTabs.applyWindowTabOptions(child1Opts, { platform: 'darwin', electron, options: child1CreateOpts });
    const child1 = makeFakeWindow({ title: child1Opts.title, tabbingIdentifier: child1Opts.tabbingIdentifier, visible: false });
    wins.push(child1);
    windowTabs.attachWindowToTabGroup(child1, {
      platform: 'darwin',
      electron,
      options: child1CreateOpts,
      windowOptions: child1Opts,
    });
    assert.deepEqual(anchor1.tabbed, []);

    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(anchor1.tabbed, [child1]);
    assert.equal(child1.isVisible(), true);

    // Clean up case 1 windows before testing case 2
    anchor1.destroy();
    child1.destroy();

    // Case 2: Anchor closes before fullscreen completes -> waiting tabs reveal and merge into first survivor
    const anchor2Opts = { title: '哈基米', fullscreen: true, webPreferences: {} };
    windowTabs.applyWindowTabOptions(anchor2Opts, { platform: 'darwin', electron, options: {} });
    const anchor2 = makeFakeWindow({
      isBase: true,
      title: '哈基米',
      tabbingIdentifier: anchor2Opts.tabbingIdentifier,
      fullscreen: false,
      focused: true,
    });
    wins.push(anchor2);
    windowTabs.attachWindowToTabGroup(anchor2, {
      platform: 'darwin',
      electron,
      options: {},
      windowOptions: anchor2Opts,
      fullScreenSettleMs: 0,
      fullScreenFallbackMs: 5000,
    });

    const s1Opts = { title: 'Antigravity (SSH: s1)', webPreferences: { partition: 'persist:ssh-s1', additionalArguments: ['--agy-backend=ssh'] } };
    const s1CreateOpts = { partition: 'persist:ssh-s1', titleSuffix: ' (SSH: s1)', additionalArguments: ['--agy-backend=ssh'] };
    windowTabs.applyWindowTabOptions(s1Opts, { platform: 'darwin', electron, options: s1CreateOpts });
    const s1 = makeFakeWindow({ title: s1Opts.title, tabbingIdentifier: s1Opts.tabbingIdentifier, visible: false });
    wins.push(s1);
    windowTabs.attachWindowToTabGroup(s1, { platform: 'darwin', electron, options: s1CreateOpts, windowOptions: s1Opts });

    const s2Opts = { title: 'Antigravity (SSH: s2)', webPreferences: { partition: 'persist:ssh-s2', additionalArguments: ['--agy-backend=ssh'] } };
    const s2CreateOpts = { partition: 'persist:ssh-s2', titleSuffix: ' (SSH: s2)', additionalArguments: ['--agy-backend=ssh'] };
    windowTabs.applyWindowTabOptions(s2Opts, { platform: 'darwin', electron, options: s2CreateOpts });
    const s2 = makeFakeWindow({ title: s2Opts.title, tabbingIdentifier: s2Opts.tabbingIdentifier, visible: false });
    wins.push(s2);
    windowTabs.attachWindowToTabGroup(s2, { platform: 'darwin', electron, options: s2CreateOpts, windowOptions: s2Opts });

    anchor2.destroy();
    assert.equal(s1.isVisible(), true);
    assert.deepEqual(s1.tabbed, [s2]);
    assert.equal(s2.isVisible(), true);
  });
});

test('non-darwin platforms safely no-op and report supported=false', () => {
  withTempStateDir(() => {
    const opts = { titleBarStyle: 'hidden', trafficLightPosition: { x: 12, y: 12 }, webPreferences: {} };
    assert.equal(
      windowTabs.applyWindowTabOptions(opts, {
        platform: 'linux',
        options: { additionalArguments: ['--agy-backend=ssh'] },
      }),
      false
    );
    assert.equal(opts.titleBarStyle, 'hidden');
    const st = windowTabs.getWindowTabsSettings({ platform: 'linux' });
    assert.equal(st.supported, false);
    assert.equal(st.restartRequired, false);
  });
});

test('meter-main handleWindowTabsSettings enforces local main-frame guard and blocks SSH remote senders', async () => {
  const prev = process.env.AG_METER_STATE_DIR;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-tabs-ipc-'));
  process.env.AG_METER_STATE_DIR = tmp;
  windowTabs.resetWindowTabsStateForTest();
  try {
    await assert.rejects(
      () => meterMain.handleWindowTabsSettings({ sender: { getURL: () => 'https://example.com/' } }),
      /仅允许本机主聊天窗口/
    );

    const localEvent = {
      sender: {
        id: 777001,
        getURL: () => 'https://127.0.0.1:45678/',
        getType: () => 'window',
      },
    };
    const resGet = await meterMain.handleWindowTabsSettings(localEvent);
    assert.equal(resGet.ok, true);
    assert.equal(resGet.data.mode, 'all');

    const resSet = await meterMain.handleWindowTabsSettings(localEvent, { mode: 'ssh-only' });
    assert.equal(resSet.ok, true);
    assert.equal(resSet.data.mode, 'ssh-only');
  } finally {
    windowTabs.resetWindowTabsStateForTest();
    if (prev === undefined) delete process.env.AG_METER_STATE_DIR;
    else process.env.AG_METER_STATE_DIR = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('packHakimiAsar injects window-tabs hooks into dist/utils.js, packs payload, and round-trips cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-tabs-asar-'));
  try {
    const srcDir = path.join(tmp, 'src');
    fs.mkdirSync(path.join(srcDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'package.json'), JSON.stringify({ name: 'antigravity', main: 'dist/main.js' }));
    fs.writeFileSync(path.join(srcDir, 'dist', 'main.js'), '"use strict";\nconsole.log("ok");\n');
    fs.writeFileSync(path.join(srcDir, 'dist', 'preload.js'), '"use strict";\nconst electron_1 = require("electron");\n');
    const mockUtils = [
      '"use strict";',
      'const electron_1 = require("electron");',
      'const constants_1 = { WINDOW_ORIGIN: "https://127.0.0.1" };',
      'function getLocalHubWindows() { return []; }',
      'function getLastFocusedLocalHubWindow() { return undefined; }',
      'function resolveCurrentHubUrl(u) { return u; }',
      'function loadHubWindowUrl(win, u) { return win.loadURL(u); }',
      'function createWindow(url, storageManager, options) {',
      '    const badge = options?.titleSuffix ?? "";',
      '    const windowOptions = {',
      '        title: "Antigravity" + badge,',
      '        titleBarStyle: "hidden",',
      '        trafficLightPosition: { x: 12, y: 12 },',
      '        webPreferences: {},',
      '    };',
      '    let win;',
      '    win = new electron_1.BrowserWindow(windowOptions);',
      '    void loadHubWindowUrl(win, url);',
      '    return win;',
      '}',
      'const showOrCreateWindow = (port) => {',
      '    const wins = getLocalHubWindows();',
      '    if (wins.length > 0) {',
      '        wins[0].focus();',
      '    } else {',
      '        createWindow(`${constants_1.WINDOW_ORIGIN}:${port}/`);',
      '    }',
      '};',
      'function setupNodeWrapper(env) { return env; }',
      'exports.createWindow = createWindow;',
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(srcDir, 'dist', 'utils.js'), mockUtils);

    const srcAsar = path.join(tmp, 'src.asar');
    const destAsar = path.join(tmp, 'dest.asar');
    await asarEngine.builtinAsar.createPackageWithOptions(srcDir, srcAsar, {});

    const res = packHakimiAsar({
      srcAsar,
      destAsar,
      skipConfig: true,
    });
    assert.equal(res.inspect.windowTabsSupported, true);
    assert.equal(res.inspect.windowTabsReady, true);

    const packedUtils = asarEngine.builtinAsar.extractFile(destAsar, 'dist/utils.js').toString('utf8');
    assert.ok(packedUtils.includes('hakimi-window-tabs'));
    assert.ok(packedUtils.includes('applyWindowTabOptions'));
    assert.ok(packedUtils.includes('attachWindowToTabGroup'));
    assert.ok(packedUtils.includes('initialWindowState'));
    assert.ok(packedUtils.includes('windowOptions'));

    const cleaned = cleanUtilsSource(packedUtils);
    assert.equal(cleaned.includes('hakimi-window-tabs'), false);
    assert.equal(verifyCleanStructure(cleaned), true);

    // Repack idempotently
    const repackedAsar = path.join(tmp, 'repacked.asar');
    packHakimiAsar({ srcAsar: destAsar, destAsar: repackedAsar, skipConfig: true });
    assert.equal(inspectDiskModules(repackedAsar).windowTabsReady, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function mountRendererForWindowTabs({ isRemote = false, windowTabsImpl = null, restartHostImpl = null } = {}) {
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
    hasAttribute(k) {
      return this.attributes.has(k);
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'hidden') this.hidden = false;
    }
    appendChild(child) {
      if (!child || typeof child !== 'object') return child;
      child.parentElement = this;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes) {
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      }
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this._listeners.get(type);
      if (!arr) return;
      this._listeners.set(type, arr.filter((x) => x !== fn));
    }
    async click() {
      if (this.disabled) return;
      const arr = this._listeners.get('click') || [];
      for (const fn of arr) {
        await fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
      }
    }
    getElementById(id) {
      if (this.id === id) return this;
      for (const c of this.children) {
        const hit = c.getElementById(id);
        if (hit) return hit;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (sel === '[data-i18n]' && c.attributes.has('data-i18n')) out.push(c);
          else if (sel === '[data-i18n-aria]' && c.attributes.has('data-i18n-aria')) out.push(c);
          else if (sel === '[data-i18n-title]' && c.attributes.has('data-i18n-title')) out.push(c);
          else if (sel === '[data-i18n-placeholder]' && c.attributes.has('data-i18n-placeholder')) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      if (sel.startsWith('#')) return this.getElementById(sel.slice(1));
      return this.querySelectorAll(sel)[0] || null;
    }
    contains(other) {
      if (other === this) return true;
      return this.children.some((c) => c.contains(other));
    }
  }

  const doc = {
    documentElement: new FakeEl('html'),
    head: new FakeEl('head'),
    body: new FakeEl('body'),
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (_ns, tag) => new FakeEl(tag),
    getElementById(id) { return this.documentElement.getElementById(id); },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const storage = new Map();
  const api = {
    getSettings: async () => ({ ok: true, uiPreferences: {} }),
    saveSettings: async () => ({ ok: true }),
    getModulesStatus: async () => ({ ok: true, data: { modules: { chinese: { enabled: true, language: 'zh-CN' } } } }),
    getCliUnlockStatus: async () => ({ ok: true, data: { found: false } }),
    getHakimiUpgradeStatus: async () => ({ ok: true, supported: true, status: 'idle', installed: {} }),
    getHakimiIconStatus: async () => ({ ok: true, supported: false }),
    networkSettings: async () => ({ ok: true, data: { enabled: false, url: '', restartRequired: false } }),
    sleepBlockerSettings: async () => ({ ok: true, data: { keepDisplayAwake: false, mode: 'prevent-app-suspension', patched: true } }),
    windowTabsSettings: windowTabsImpl || (async () => ({
      ok: true,
      data: { mode: 'all', alwaysShowTabBar: true, supported: true, patched: true, restartRequired: false },
    })),
    restartHost: restartHostImpl || (async () => ({ ok: true, supported: true })),
  };

  const sandbox = {
    document: doc,
    AbortController,
    console: { log() {}, warn() {}, error() {} },
    location: { protocol: 'https:', hostname: '127.0.0.1', pathname: '/c/11111111-1111-1111-1111-111111111111', href: 'https://127.0.0.1/c/11111111-1111-1111-1111-111111111111' },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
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

test('renderer window-tabs card renders macOS modes, saves selection, shows restart button when pending, and hides on SSH/non-macOS', async () => {
  let state = { mode: 'all', alwaysShowTabBar: true, supported: true, patched: true, restartRequired: false };
  let restartCalls = 0;

  const local = mountRendererForWindowTabs({
    isRemote: false,
    windowTabsImpl: async (input) => {
      if (input && typeof input === 'object') {
        const nextMode = input.mode !== undefined ? input.mode : state.mode;
        const nextAlways = input.alwaysShowTabBar !== undefined ? input.alwaysShowTabBar : state.alwaysShowTabBar;
        state = {
          mode: nextMode,
          alwaysShowTabBar: nextAlways,
          supported: true,
          patched: true,
          restartRequired: nextMode !== 'all',
        };
      }
      return { ok: true, data: { ...state } };
    },
    restartHostImpl: async () => {
      restartCalls += 1;
      return { ok: true, supported: true };
    },
  });
  try {
    await local.meter.refreshWindowTabsForTest();
    const card = local.shadow.getElementById('window-tabs-card');
    const badge = local.shadow.getElementById('window-tabs-badge');
    const btnSsh = local.shadow.getElementById('btn-window-tabs-ssh-only');
    const btnAll = local.shadow.getElementById('btn-window-tabs-all');
    const btnOff = local.shadow.getElementById('btn-window-tabs-off');
    const btnRestart = local.shadow.getElementById('btn-window-tabs-restart');
    const alwaysRow = local.shadow.getElementById('window-tabs-always-bar-row');
    const alwaysToggle = local.shadow.getElementById('btn-toggle-always-show-tab-bar');

    assert.equal(card.hidden, false);
    assert.equal(card.getAttribute('data-collapsed'), 'true');
    assert.equal(btnAll.getAttribute('aria-pressed'), 'true');
    assert.equal(badge.textContent, '全部合并');
    assert.equal(btnRestart.hidden, true);
    assert.equal(alwaysRow.hidden, false);
    assert.equal(alwaysToggle.getAttribute('aria-checked'), 'true');

    // Toggle alwaysShowTabBar live without requiring restart
    await alwaysToggle.click();
    assert.equal(state.alwaysShowTabBar, false);
    assert.equal(alwaysToggle.getAttribute('aria-checked'), 'false');
    assert.equal(btnRestart.hidden, true);

    await btnSsh.click();
    assert.equal(state.mode, 'ssh-only');
    assert.equal(btnSsh.getAttribute('aria-pressed'), 'true');
    assert.equal(badge.textContent, '待重启生效');
    assert.equal(btnRestart.hidden, false);

    // Turning mode off hides the alwaysShowTabBar row
    await btnOff.click();
    assert.equal(state.mode, 'off');
    assert.equal(alwaysRow.hidden, true);

    await local.meter.setPanelLanguage('en', { persist: false });
    assert.equal(badge.textContent, 'Restart required');

    await btnRestart.click();
    assert.equal(restartCalls, 1);
  } finally {
    local.meter.dispose();
  }

  // Hidden on Remote SSH window
  const remote = mountRendererForWindowTabs({ isRemote: true });
  try {
    await remote.meter.refreshWindowTabsForTest();
    assert.equal(remote.shadow.getElementById('window-tabs-card').hidden, true);
  } finally {
    remote.meter.dispose();
  }

  // Hidden on non-macOS (supported: false)
  const nonMac = mountRendererForWindowTabs({
    isRemote: false,
    windowTabsImpl: async () => ({ ok: true, data: { mode: 'all', supported: false, patched: true, restartRequired: false } }),
  });
  try {
    await nonMac.meter.refreshWindowTabsForTest();
    assert.equal(nonMac.shadow.getElementById('window-tabs-card').hidden, true);
  } finally {
    nonMac.meter.dispose();
  }
});
