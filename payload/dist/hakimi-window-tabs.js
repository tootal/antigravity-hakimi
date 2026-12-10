'use strict';

/**
 * macOS Native Window Tabbing Manager for 哈基米.app
 *
 * Uses Electron's native macOS NSWindow tabbing (`tabbingIdentifier` + `addTabbedWindow`)
 * so multiple SSH windows (or local + SSH windows) merge into a single OS window frame
 * while preserving each host's isolated BrowserWindow, Session partition, SOCKS proxy,
 * and security hardening untouched.
 */

const fs = require('fs');
const path = require('path');
const { loadModulesConfig, saveModulesConfig } = require('./modules-config');

const WINDOW_TAB_MODES = ['off', 'ssh-only', 'all'];
const DEFAULT_WINDOW_TABS_MODE = 'all';
const DEFAULT_ALWAYS_SHOW_TAB_BAR = true;
const TAB_GROUP_SSH = 'hakimi-ssh-tabs';
const TAB_GROUP_ALL = 'hakimi-hub-tabs';
const TAB_BAR_CHROME_THRESHOLD_PX = 50;
const FULLSCREEN_SETTLE_DELAY_MS = 120;
const FULLSCREEN_TRANSITION_FALLBACK_MS = 2500;
const FULLSCREEN_MISMATCH_FALLBACK_MS = 1500;
const MAX_DEFERRED_MERGE_RETRIES = 4;

const TITLE_WRAPPED_FLAG = '__hakimiTabTitleWrapped';
const FULLSCREEN_WRAPPED_FLAG = '__hakimiTabFullScreenWrapped';
const SSH_BADGE_RE = /\(SSH:\s*([^)]+)\)\s*$/i;
const GENERIC_APP_TITLES = new Set(['', 'antigravity', '哈基米', 'hakimi']);

let hookPatched = false;
let focusSeq = 0;
let newTabListenerRegistered = false;
let latestOpenNewLocalWindow = null;
let latestFocusLocalWindow = null;
let managedNativeTheme = false;

const trackedWindows = new Set();
const windowMetaMap = new WeakMap();
const lastFocusMap = new WeakMap();
const fullScreenStateMap = new WeakMap();
const windowOptionsMetaMap = new WeakMap();
const pendingMergeWindows = new WeakSet();
const pendingMergeControlMap = new WeakMap();

function normalizeWindowTabsConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawMode = typeof src.mode === 'string' ? src.mode.trim().toLowerCase() : '';
  const mode = WINDOW_TAB_MODES.includes(rawMode) ? rawMode : DEFAULT_WINDOW_TABS_MODE;
  const alwaysShowTabBar = src.alwaysShowTabBar !== false;
  return { mode, alwaysShowTabBar };
}

function readStoredConfigSafe() {
  try {
    return normalizeWindowTabsConfig(loadModulesConfig().windowTabs);
  } catch {
    return { mode: DEFAULT_WINDOW_TABS_MODE, alwaysShowTabBar: DEFAULT_ALWAYS_SHOW_TAB_BAR };
  }
}

function resolveTabGroupId(mode, isSsh) {
  const normalized = normalizeWindowTabsConfig({ mode }).mode;
  if (normalized === 'all') return TAB_GROUP_ALL;
  if (normalized === 'ssh-only') return isSsh ? TAB_GROUP_SSH : null;
  return null;
}

function isSshWindowOptions(options, windowOptions) {
  const optArgs = Array.isArray(options?.additionalArguments) ? options.additionalArguments : [];
  const winArgs = Array.isArray(windowOptions?.webPreferences?.additionalArguments)
    ? windowOptions.webPreferences.additionalArguments
    : [];
  if (optArgs.includes('--agy-backend=ssh') || winArgs.includes('--agy-backend=ssh')) {
    return true;
  }
  const partition = String(options?.partition || windowOptions?.webPreferences?.partition || '');
  return partition.startsWith('persist:ssh-');
}

function extractSshLabel(badge, options) {
  const candidate = String(badge || options?.titleSuffix || '').trim();
  const match = SSH_BADGE_RE.exec(candidate);
  return match ? match[1].trim() : '';
}

function formatSshTabTitle(rawTitle, sshLabel) {
  const host = String(sshLabel || '').trim();
  if (!host) return String(rawTitle || '');
  const prefix = `SSH: ${host}`;
  const raw = String(rawTitle || '').trim();
  if (!raw) return prefix;
  if (raw === prefix || raw.startsWith(`${prefix} · `) || raw.startsWith(`${prefix} - `)) {
    return raw;
  }
  const stripped = raw.replace(SSH_BADGE_RE, '').trim();
  if (!stripped || GENERIC_APP_TITLES.has(stripped.toLowerCase())) {
    return prefix;
  }
  const shortBody = stripped.length > 22 ? `${stripped.slice(0, 22)}…` : stripped;
  return `${prefix} · ${shortBody}`;
}

function getElectronModule(override) {
  if (override !== undefined) return override;
  try {
    return require('electron');
  } catch {
    return null;
  }
}

function collectLiveWindows(electronMod) {
  const mod = getElectronModule(electronMod);
  const out = [];
  const seen = new Set();
  const sources = [];
  if (typeof mod?.BaseWindow?.getAllWindows === 'function') {
    sources.push(...mod.BaseWindow.getAllWindows());
  }
  if (typeof mod?.BrowserWindow?.getAllWindows === 'function') {
    sources.push(...mod.BrowserWindow.getAllWindows());
  }
  for (const w of trackedWindows) {
    sources.push(w);
  }
  for (const win of sources) {
    if (!win || typeof win !== 'object' || seen.has(win)) continue;
    seen.add(win);
    if (win.isDestroyed?.()) {
      trackedWindows.delete(win);
      continue;
    }
    out.push(win);
  }
  return out;
}

function findTabGroupAnchor(groupId, excludeWin = null, electronMod) {
  if (!groupId) return null;
  const candidates = collectLiveWindows(electronMod).filter((w) => {
    if (w === excludeWin) return false;
    if (w.tabbingIdentifier !== groupId) return false;
    if (pendingMergeWindows.has(w)) return false;
    if (w.isMinimized?.()) return false;
    return true;
  });
  if (candidates.length === 0) return null;

  const focused = candidates.find((w) => w.isFocused?.());
  if (focused) return focused;

  candidates.sort((a, b) => (lastFocusMap.get(b) || 0) - (lastFocusMap.get(a) || 0));
  return candidates[0];
}

function clearFullScreenTimers(state) {
  if (!state) return;
  if (state.fallbackTimer) {
    clearTimeout(state.fallbackTimer);
    state.fallbackTimer = null;
  }
  if (state.settleTimer) {
    clearTimeout(state.settleTimer);
    state.settleTimer = null;
  }
}

function flushFullScreenWaiters(win) {
  const state = fullScreenStateMap.get(win);
  if (!state || state.waiters.size === 0) return;
  const callbacks = [...state.waiters];
  state.waiters.clear();
  for (const cb of callbacks) {
    try {
      cb();
    } catch {}
  }
}

function isWindowFullScreenTransitioning(win) {
  if (!win || win.isDestroyed?.()) return false;
  const state = fullScreenStateMap.get(win);
  if (!state) return false;
  if (state.pendingTarget !== null || state.settleTimer !== null) {
    return true;
  }
  if (typeof win.isFullScreen === 'function') {
    const curFs = Boolean(win.isFullScreen());
    if (curFs !== state.settledFullScreen) {
      return true;
    }
  }
  return false;
}

function isWindowInFullScreen(win) {
  if (!win || win.isDestroyed?.()) return false;
  if (win.isFullScreen?.()) return true;
  const state = fullScreenStateMap.get(win);
  return Boolean(state && (state.settledFullScreen || state.pendingTarget === 'enter'));
}

function isWindowInOrTransitioningFullScreen(win) {
  if (!win || win.isDestroyed?.()) return false;
  if (win.isFullScreen?.()) return true;
  if (isWindowFullScreenTransitioning(win)) return true;
  const state = fullScreenStateMap.get(win);
  return Boolean(state && state.settledFullScreen);
}

function findTabGroupTransitioningWindow(groupId, excludeWin = null, electronMod) {
  if (!groupId) return null;
  for (const w of collectLiveWindows(electronMod)) {
    if (w === excludeWin) continue;
    if (w.tabbingIdentifier !== groupId) continue;
    if (pendingMergeWindows.has(w)) continue;
    if (isWindowFullScreenTransitioning(w)) return w;
  }
  return null;
}

function markFullScreenTransition(win, target, opts = {}) {
  if (!win || win.isDestroyed?.()) return;
  const state = fullScreenStateMap.get(win) || ensureFullScreenState(win, {
    electron: opts.electron,
    settleMs: opts.settleMs,
    fallbackMs: opts.fallbackMs,
  });
  state.pendingTarget = target === 'leave' ? 'leave' : 'enter';
  if (state.settleTimer) {
    clearTimeout(state.settleTimer);
    state.settleTimer = null;
  }
  if (state.fallbackTimer) {
    clearTimeout(state.fallbackTimer);
    state.fallbackTimer = null;
  }
  const fallbackMs = Number.isFinite(opts.fallbackMs) && opts.fallbackMs >= 0
    ? opts.fallbackMs
    : state.fallbackMs;
  state.fallbackTimer = setTimeout(() => {
    state.fallbackTimer = null;
    if (win.isDestroyed?.()) {
      state.pendingTarget = null;
      flushFullScreenWaiters(win);
      return;
    }
    state.pendingTarget = null;
    state.settledFullScreen = Boolean(win.isFullScreen?.());
    flushFullScreenWaiters(win);
    if (!state.settledFullScreen && readStoredConfigSafe().alwaysShowTabBar) {
      syncSingleWindowTabBars(true, state.electron);
    }
  }, fallbackMs);
  if (typeof state.fallbackTimer.unref === 'function') state.fallbackTimer.unref();
}

function handleFullScreenEvent(win, isNowFullScreen) {
  const state = fullScreenStateMap.get(win);
  if (!state) return;
  clearFullScreenTimers(state);
  state.settledFullScreen = Boolean(isNowFullScreen);
  state.pendingTarget = null;

  const meta = windowMetaMap.get(win);
  if (meta?.tabGroupId) {
    for (const peer of collectLiveWindows(state.electron)) {
      if (peer === win || peer.tabbingIdentifier !== meta.tabGroupId) continue;
      const peerState = fullScreenStateMap.get(peer);
      if (peerState && peerState.pendingTarget === null && !peerState.settleTimer) {
        peerState.settledFullScreen = Boolean(peer.isFullScreen?.());
      }
    }
  }

  const finalize = () => {
    state.settleTimer = null;
    flushFullScreenWaiters(win);
    if (!isNowFullScreen && !win.isDestroyed?.() && readStoredConfigSafe().alwaysShowTabBar) {
      syncSingleWindowTabBars(true, state.electron);
    }
  };
  if (state.settleMs > 0) {
    state.settleTimer = setTimeout(finalize, state.settleMs);
    if (typeof state.settleTimer.unref === 'function') state.settleTimer.unref();
  } else {
    finalize();
  }
}

function ensureFullScreenState(win, opts = {}) {
  let state = fullScreenStateMap.get(win);
  const settleMs = Number.isFinite(opts.settleMs) && opts.settleMs >= 0
    ? opts.settleMs
    : FULLSCREEN_SETTLE_DELAY_MS;
  const fallbackMs = Number.isFinite(opts.fallbackMs) && opts.fallbackMs >= 0
    ? opts.fallbackMs
    : FULLSCREEN_TRANSITION_FALLBACK_MS;

  if (!state) {
    state = {
      settledFullScreen: opts.requestedFullScreen ? false : Boolean(win.isFullScreen?.()),
      pendingTarget: null,
      fallbackTimer: null,
      settleTimer: null,
      listenersAttached: false,
      waiters: new Set(),
      electron: opts.electron,
      settleMs,
      fallbackMs,
    };
    fullScreenStateMap.set(win, state);
  } else {
    if (opts.electron !== undefined) state.electron = opts.electron;
    if (Number.isFinite(opts.settleMs) && opts.settleMs >= 0) state.settleMs = opts.settleMs;
    if (Number.isFinite(opts.fallbackMs) && opts.fallbackMs >= 0) state.fallbackMs = opts.fallbackMs;
  }

  if (!state.listenersAttached && typeof win.on === 'function') {
    state.listenersAttached = true;
    win.on('enter-full-screen', () => handleFullScreenEvent(win, true));
    win.on('leave-full-screen', () => handleFullScreenEvent(win, false));
  }

  if (!win[FULLSCREEN_WRAPPED_FLAG] && typeof win.setFullScreen === 'function') {
    const origSetFullScreen = win.setFullScreen.bind(win);
    win.setFullScreen = (flag) => {
      const nextFlag = Boolean(flag);
      const curFs = Boolean(win.isFullScreen?.());
      const shouldMark = nextFlag
        ? (!state.settledFullScreen || !curFs || state.pendingTarget === 'leave')
        : (state.settledFullScreen || curFs || state.pendingTarget === 'enter');
      if (shouldMark) {
        markFullScreenTransition(win, nextFlag ? 'enter' : 'leave');
      }
      try {
        return origSetFullScreen(flag);
      } catch (err) {
        if (shouldMark) {
          clearFullScreenTimers(state);
          state.pendingTarget = null;
          state.settledFullScreen = Boolean(win.isFullScreen?.());
          flushFullScreenWaiters(win);
        }
        throw err;
      }
    };
    Object.defineProperty(win, FULLSCREEN_WRAPPED_FLAG, {
      value: true,
      enumerable: false,
      configurable: true,
    });
  }

  if (opts.requestedFullScreen) {
    markFullScreenTransition(win, 'enter', { fallbackMs: state.fallbackMs });
  }

  return state;
}

function waitForFullScreenSettled(win, callback) {
  if (typeof callback !== 'function') return () => {};
  if (!win || win.isDestroyed?.() || !isWindowFullScreenTransitioning(win)) {
    callback();
    return () => {};
  }
  const state = ensureFullScreenState(win);
  if (state.pendingTarget === null && state.settleTimer === null && !state.fallbackTimer) {
    const inferredTarget = win.isFullScreen?.() ? 'enter' : 'leave';
    markFullScreenTransition(win, inferredTarget, {
      fallbackMs: Math.min(state.fallbackMs, FULLSCREEN_MISMATCH_FALLBACK_MS),
    });
  }
  state.waiters.add(callback);
  return () => {
    state.waiters.delete(callback);
  };
}

function installPendingMergeGuard(win, initialSuppressedShow = false) {
  if (!win || typeof win !== 'object') return null;
  let ctrl = pendingMergeControlMap.get(win);
  if (ctrl) {
    if (initialSuppressedShow) ctrl.suppressedShow = true;
    return ctrl;
  }
  pendingMergeWindows.add(win);
  ctrl = {
    suppressedShow: Boolean(initialSuppressedShow),
    pendingShow: false,
    pendingFocus: false,
    pendingShowInactive: false,
    cancelWait: null,
    origShow: typeof win.show === 'function' ? win.show : null,
    origFocus: typeof win.focus === 'function' ? win.focus : null,
    origShowInactive: typeof win.showInactive === 'function' ? win.showInactive : null,
    hasOwnShow: Object.prototype.hasOwnProperty.call(win, 'show'),
    hasOwnFocus: Object.prototype.hasOwnProperty.call(win, 'focus'),
    hasOwnShowInactive: Object.prototype.hasOwnProperty.call(win, 'showInactive'),
  };
  if (ctrl.origShow) {
    win.show = () => {
      ctrl.pendingShow = true;
    };
  }
  if (ctrl.origFocus) {
    win.focus = () => {
      ctrl.pendingFocus = true;
    };
  }
  if (ctrl.origShowInactive) {
    win.showInactive = () => {
      ctrl.pendingShowInactive = true;
    };
  }
  pendingMergeControlMap.set(win, ctrl);
  return ctrl;
}

function releasePendingMergeGuard(win) {
  pendingMergeWindows.delete(win);
  const ctrl = pendingMergeControlMap.get(win);
  if (!ctrl) return null;
  pendingMergeControlMap.delete(win);
  if (typeof ctrl.cancelWait === 'function') {
    try { ctrl.cancelWait(); } catch {}
    ctrl.cancelWait = null;
  }
  if (ctrl.origShow) {
    if (ctrl.hasOwnShow) win.show = ctrl.origShow;
    else delete win.show;
  }
  if (ctrl.origFocus) {
    if (ctrl.hasOwnFocus) win.focus = ctrl.origFocus;
    else delete win.focus;
  }
  if (ctrl.origShowInactive) {
    if (ctrl.hasOwnShowInactive) win.showInactive = ctrl.origShowInactive;
    else delete win.showInactive;
  }
  return ctrl;
}

function revealStandaloneWindow(win, intent = {}) {
  if (!win || win.isDestroyed?.()) return;
  if (intent.pendingFocus) {
    try { win.show?.(); } catch {}
    try { win.focus?.(); } catch {}
  } else if (intent.suppressedShow || intent.pendingShow) {
    try { win.show?.(); } catch {}
  } else if (intent.pendingShowInactive) {
    try { win.showInactive?.(); } catch {}
  }
}

function performTabMerge(anchor, win, ctx, intent = {}) {
  if (!win || win.isDestroyed?.()) return false;
  if (!anchor || anchor.isDestroyed?.() || typeof anchor.addTabbedWindow !== 'function') {
    revealStandaloneWindow(win, intent);
    return false;
  }
  try {
    anchor.addTabbedWindow(win);
    if (ctx.options?.inactive === true) {
      if (typeof anchor.focus === 'function' && !anchor.isDestroyed?.()) {
        anchor.focus();
      }
    } else if (intent.pendingFocus) {
      if (typeof win.show === 'function' && !win.isDestroyed?.()) {
        win.show();
      }
      if (typeof win.focus === 'function' && !win.isDestroyed?.()) {
        win.focus();
      }
    } else if (intent.suppressedShow || intent.pendingShow) {
      if (typeof win.show === 'function' && !win.isDestroyed?.()) {
        win.show();
      }
    } else if (intent.pendingShowInactive) {
      if (typeof win.showInactive === 'function' && !win.isDestroyed?.()) {
        win.showInactive();
      }
    }
    const winState = fullScreenStateMap.get(win);
    if (winState && winState.pendingTarget === null && !winState.settleTimer) {
      winState.settledFullScreen = Boolean(win.isFullScreen?.());
    }
    return true;
  } catch {
    revealStandaloneWindow(win, intent);
    return false;
  }
}

function scheduleDeferredTabMerge(win, preferredAnchor, tabGroupId, ctx, ctrl, attempt = 0) {
  if (!win || win.isDestroyed?.()) {
    releasePendingMergeGuard(win);
    return;
  }

  const resolveTargetAnchor = () => {
    if (
      preferredAnchor &&
      preferredAnchor !== win &&
      !preferredAnchor.isDestroyed?.() &&
      !preferredAnchor.isMinimized?.() &&
      !pendingMergeWindows.has(preferredAnchor) &&
      preferredAnchor.tabbingIdentifier === tabGroupId
    ) {
      return preferredAnchor;
    }
    return findTabGroupAnchor(tabGroupId, win, ctx.electron);
  };

  const blocker = isWindowFullScreenTransitioning(win)
    ? win
    : (() => {
      const candidate = resolveTargetAnchor();
      if (candidate && isWindowFullScreenTransitioning(candidate)) return candidate;
      return findTabGroupTransitioningWindow(tabGroupId, win, ctx.electron);
    })();

  if (blocker) {
    if (attempt >= MAX_DEFERRED_MERGE_RETRIES) {
      const intent = releasePendingMergeGuard(win) || ctrl || {};
      revealStandaloneWindow(win, intent);
      return;
    }
    ctrl.cancelWait = waitForFullScreenSettled(blocker, () => {
      ctrl.cancelWait = null;
      scheduleDeferredTabMerge(win, preferredAnchor, tabGroupId, ctx, ctrl, attempt + 1);
    });
    return;
  }

  const intent = releasePendingMergeGuard(win) || ctrl || {};
  if (win.isDestroyed?.()) return;

  const targetAnchor = resolveTargetAnchor();
  if (!targetAnchor || typeof targetAnchor.addTabbedWindow !== 'function') {
    revealStandaloneWindow(win, intent);
    if (readStoredConfigSafe().alwaysShowTabBar) {
      setSingleWindowTabBarVisible(win, true);
    }
    return;
  }

  performTabMerge(targetAnchor, win, ctx, intent);
}

function isSupportedPlatform(platformOverride) {
  return (platformOverride || process.platform) === 'darwin';
}

function parseColorLuminance(rawColor) {
  if (typeof rawColor !== 'string') return null;
  const s = rawColor.trim();
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  if (hexMatch) {
    const h = hexMatch[1].length === 3
      ? hexMatch[1].split('').map((c) => c + c).join('')
      : hexMatch[1];
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(s);
  if (rgbMatch) {
    return (0.299 * Number(rgbMatch[1]) + 0.587 * Number(rgbMatch[2]) + 0.114 * Number(rgbMatch[3])) / 255;
  }
  return null;
}

function readHostThemeModeFromDisk(settingsPathOverride) {
  try {
    let settingsPath = settingsPathOverride;
    if (!settingsPath) {
      try {
        const pathsMod = require('./paths');
        if (typeof pathsMod?.getSettingsPbPath === 'function') {
          settingsPath = pathsMod.getSettingsPbPath();
        }
      } catch {}
    }
    if (!settingsPath || !fs.existsSync(settingsPath)) return '';
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    return typeof parsed?.userSettings?.themeMode === 'string'
      ? parsed.userSettings.themeMode.trim().toUpperCase()
      : '';
  } catch {
    return '';
  }
}

function readStoredSurfaceColorFromDisk(electronMod, storagePathOverride) {
  try {
    let storagePath = storagePathOverride;
    if (!storagePath) {
      const mod = getElectronModule(electronMod);
      const userData = typeof mod?.app?.getPath === 'function' ? mod.app.getPath('userData') : '';
      if (userData) storagePath = path.join(userData, 'app_storage.json');
    }
    if (!storagePath || !fs.existsSync(storagePath)) return '';
    const parsed = JSON.parse(fs.readFileSync(storagePath, 'utf8'));
    return typeof parsed?.hubSurfaceBackgroundColor === 'string'
      ? parsed.hubSurfaceBackgroundColor.trim()
      : '';
  } catch {
    return '';
  }
}

function resolveNativeThemeSource({ hostTheme, color, backgroundColor, settingsPath, storagePath, electron } = {}) {
  const themeMode = readHostThemeModeFromDisk(settingsPath);
  if (themeMode.includes('INHERIT')) {
    return 'system';
  }
  if (hostTheme === 'dark' || hostTheme === 'light') {
    return hostTheme;
  }
  const colorLum = parseColorLuminance(color);
  if (colorLum !== null) {
    return colorLum > 0.55 ? 'light' : 'dark';
  }
  const storedSurfaceLum = parseColorLuminance(readStoredSurfaceColorFromDisk(electron, storagePath));
  if (storedSurfaceLum !== null) {
    return storedSurfaceLum > 0.55 ? 'light' : 'dark';
  }
  const bgLum = parseColorLuminance(backgroundColor);
  if (bgLum !== null) {
    return bgLum > 0.55 ? 'light' : 'dark';
  }
  if (themeMode.includes('LIGHT')) return 'light';
  if (themeMode.includes('DARK')) return 'dark';
  return 'dark';
}

function applyNativeThemeSource(nextSource, electronMod) {
  if (nextSource !== 'dark' && nextSource !== 'light' && nextSource !== 'system') return false;
  const mod = getElectronModule(electronMod);
  const nt = mod?.nativeTheme;
  if (!nt || typeof nt !== 'object') return false;
  try {
    if (nt.themeSource !== nextSource) {
      nt.themeSource = nextSource;
    }
    managedNativeTheme = nextSource !== 'system';
    return true;
  } catch {
    return false;
  }
}

function syncNativeThemeFromHost(options = {}, ctx = {}) {
  if (!isSupportedPlatform(ctx.platform)) return false;
  const { mode } = readStoredConfigSafe();
  if (mode === 'off') return false;
  const nextSource = resolveNativeThemeSource({
    hostTheme: options?.hostTheme,
    color: options?.color,
    backgroundColor: options?.backgroundColor,
    settingsPath: ctx.settingsPath,
    storagePath: ctx.storagePath,
    electron: ctx.electron,
  });
  return applyNativeThemeSource(nextSource, ctx.electron);
}

function isNativeTabBarVisible(win) {
  if (!win || win.isDestroyed?.() || isWindowInOrTransitioningFullScreen(win)) return null;
  const bounds = win.getBounds?.();
  const contentBounds = win.getContentBounds?.();
  if (
    !bounds ||
    !contentBounds ||
    !Number.isFinite(bounds.height) ||
    !Number.isFinite(contentBounds.height)
  ) {
    return null;
  }
  return (bounds.height - contentBounds.height) >= TAB_BAR_CHROME_THRESHOLD_PX;
}

function setSingleWindowTabBarVisible(win, visible) {
  if (
    !win ||
    win.isDestroyed?.() ||
    pendingMergeWindows.has(win) ||
    isWindowInOrTransitioningFullScreen(win) ||
    typeof win.toggleTabBar !== 'function'
  ) {
    return false;
  }
  const current = isNativeTabBarVisible(win);
  if (current === null || current === Boolean(visible)) {
    return false;
  }
  try {
    win.toggleTabBar();
    return true;
  } catch {
    return false;
  }
}

function syncSingleWindowTabBars(alwaysShowTabBar, electronMod) {
  const byGroup = new Map();
  for (const win of collectLiveWindows(electronMod)) {
    const groupId = typeof win.tabbingIdentifier === 'string' && win.tabbingIdentifier ? win.tabbingIdentifier : null;
    if (!groupId) continue;
    if (!byGroup.has(groupId)) byGroup.set(groupId, []);
    byGroup.get(groupId).push(win);
  }
  let toggled = 0;
  for (const members of byGroup.values()) {
    if (members.length === 1 && setSingleWindowTabBarVisible(members[0], alwaysShowTabBar)) {
      toggled += 1;
    }
  }
  return toggled;
}

function applyWindowTabOptions(windowOptions, ctx = {}) {
  hookPatched = true;
  if (!isSupportedPlatform(ctx.platform)) return false;
  if (!windowOptions || typeof windowOptions !== 'object') return false;

  const isSsh = isSshWindowOptions(ctx.options, windowOptions);
  const { mode } = readStoredConfigSafe();
  const groupId = resolveTabGroupId(mode, isSsh);
  if (!groupId) return false;

  // Electron on macOS disables native NSWindow tabbing unless titleBarStyle is default.
  delete windowOptions.titleBarStyle;
  delete windowOptions.trafficLightPosition;
  windowOptions.tabbingIdentifier = groupId;

  // Match macOS native titlebar & tab bar appearance to Antigravity's dark/light theme before window creation.
  applyNativeThemeSource(
    resolveNativeThemeSource({
      backgroundColor: windowOptions.backgroundColor,
      settingsPath: ctx.settingsPath,
      storagePath: ctx.storagePath,
      electron: ctx.electron,
    }),
    ctx.electron
  );

  if (isSsh) {
    const sshLabel = extractSshLabel(ctx.badge, ctx.options);
    if (sshLabel) {
      windowOptions.title = formatSshTabTitle(windowOptions.title, sshLabel);
    }
  }

  const anchor = findTabGroupAnchor(groupId, null, ctx.electron);
  let suppressedShow = false;
  let requestedFullScreen = Boolean(windowOptions.fullscreen || ctx.initialWindowState?.isFullScreen);

  if (anchor) {
    // A window joining an existing tab group must never independently enter its own
    // macOS full-screen space (which collides with AppKit NSWindowStackController).
    delete windowOptions.fullscreen;
    if (ctx.initialWindowState && typeof ctx.initialWindowState === 'object') {
      ctx.initialWindowState.isFullScreen = false;
    }
    requestedFullScreen = false;

    const anchorTransitioning =
      isWindowFullScreenTransitioning(anchor) ||
      Boolean(findTabGroupTransitioningWindow(groupId, null, ctx.electron));
    const anchorInFullScreen = isWindowInFullScreen(anchor);

    if (anchorTransitioning || anchorInFullScreen) {
      // Defer showing until attachWindowToTabGroup merges after any full-screen transition
      // settles, avoiding AppKit automatic-tabbing races during makeKeyAndOrderFront:.
      if (windowOptions.show !== false) {
        windowOptions.show = false;
        suppressedShow = true;
      }
    } else {
      // Align initial geometry to an existing live desktop anchor to avoid a size flash before addTabbedWindow.
      try {
        const b = anchor.getBounds?.();
        if (b && Number.isFinite(b.width) && b.width > 0 && Number.isFinite(b.height) && b.height > 0) {
          windowOptions.x = b.x;
          windowOptions.y = b.y;
          windowOptions.width = b.width;
          windowOptions.height = b.height;
        }
      } catch {}
    }
  }

  windowOptionsMetaMap.set(windowOptions, {
    requestedFullScreen,
    suppressedShow,
  });

  return true;
}

function ensureNewWindowForTabHandler(electronMod) {
  if (newTabListenerRegistered) return;
  const mod = getElectronModule(electronMod);
  const app = mod?.app;
  if (!app || typeof app.on !== 'function') return;
  newTabListenerRegistered = true;

  app.on('new-window-for-tab', () => {
    try {
      const { mode } = readStoredConfigSafe();
      if (mode === 'all' && typeof latestOpenNewLocalWindow === 'function') {
        latestOpenNewLocalWindow();
        return;
      }
      if (typeof latestFocusLocalWindow === 'function') {
        latestFocusLocalWindow();
      }
    } catch {}
  });
}

function wrapSshTabTitle(win, sshLabel) {
  if (!win || !sshLabel || win[TITLE_WRAPPED_FLAG] || typeof win.setTitle !== 'function') {
    return;
  }
  const origSetTitle = win.setTitle.bind(win);
  win.setTitle = (nextTitle) => origSetTitle(formatSshTabTitle(nextTitle, sshLabel));
  Object.defineProperty(win, TITLE_WRAPPED_FLAG, {
    value: true,
    enumerable: false,
    configurable: true,
  });
  try {
    if (typeof win.getTitle === 'function') {
      origSetTitle(formatSshTabTitle(win.getTitle(), sshLabel));
    }
  } catch {}
}

function attachWindowToTabGroup(win, ctx = {}) {
  hookPatched = true;
  if (!isSupportedPlatform(ctx.platform)) return false;
  if (!win || typeof win !== 'object' || win.isDestroyed?.()) return false;

  const isSsh = isSshWindowOptions(ctx.options);
  const tabGroupId =
    typeof win.tabbingIdentifier === 'string' && win.tabbingIdentifier ? win.tabbingIdentifier : null;
  const optMeta = ctx.windowOptions && typeof ctx.windowOptions === 'object'
    ? windowOptionsMetaMap.get(ctx.windowOptions)
    : null;
  const requestedFullScreen = Boolean(
    ctx.requestedFullScreen ||
    optMeta?.requestedFullScreen ||
    ctx.windowOptions?.fullscreen ||
    ctx.initialWindowState?.isFullScreen
  );
  const suppressedShow = Boolean(ctx.suppressedShow || optMeta?.suppressedShow);

  trackedWindows.add(win);
  windowMetaMap.set(win, { isSsh, tabGroupId });
  lastFocusMap.set(win, ++focusSeq);

  if (typeof win.on === 'function') {
    win.on('focus', () => {
      lastFocusMap.set(win, ++focusSeq);
    });
  }
  if (typeof win.once === 'function') {
    win.once('closed', () => {
      trackedWindows.delete(win);
      releasePendingMergeGuard(win);
      const fsState = fullScreenStateMap.get(win);
      if (fsState) {
        clearFullScreenTimers(fsState);
        fsState.pendingTarget = null;
        flushFullScreenWaiters(win);
      }
      if (tabGroupId && readStoredConfigSafe().alwaysShowTabBar) {
        const reconcile = () => {
          if (readStoredConfigSafe().alwaysShowTabBar) {
            syncSingleWindowTabBars(true, ctx.electron);
          }
        };
        reconcile();
        const timer = setTimeout(reconcile, 80);
        if (typeof timer.unref === 'function') timer.unref();
      }
    });
  }

  if (!isSsh && typeof ctx.openNewLocalWindow === 'function') {
    latestOpenNewLocalWindow = ctx.openNewLocalWindow;
  }
  if (typeof ctx.focusLocalWindow === 'function') {
    latestFocusLocalWindow = ctx.focusLocalWindow;
  }

  if (!tabGroupId) return false;

  ensureFullScreenState(win, {
    requestedFullScreen,
    electron: ctx.electron,
    settleMs: ctx.fullScreenSettleMs,
    fallbackMs: ctx.fullScreenFallbackMs,
  });
  ensureNewWindowForTabHandler(ctx.electron);

  if (isSsh) {
    const sshLabel = extractSshLabel(ctx.badge, ctx.options);
    if (sshLabel) {
      wrapSshTabTitle(win, sshLabel);
    }
  }

  const anchor = findTabGroupAnchor(tabGroupId, win, ctx.electron);
  if (!anchor || typeof anchor.addTabbedWindow !== 'function') {
    if (suppressedShow) {
      revealStandaloneWindow(win, { suppressedShow: true });
    }
    if (readStoredConfigSafe().alwaysShowTabBar) {
      setSingleWindowTabBarVisible(win, true);
    }
    return false;
  }

  if (
    isWindowFullScreenTransitioning(anchor) ||
    isWindowFullScreenTransitioning(win) ||
    Boolean(findTabGroupTransitioningWindow(tabGroupId, win, ctx.electron))
  ) {
    const ctrl = installPendingMergeGuard(win, suppressedShow);
    scheduleDeferredTabMerge(win, anchor, tabGroupId, ctx, ctrl, 0);
    return false;
  }

  return performTabMerge(anchor, win, ctx, { suppressedShow });
}

function computeRuntimeTabStatus(desiredMode, opts = {}) {
  const live = collectLiveWindows(opts.electron);
  let openSshCount = 0;
  let tabbedWindowCount = 0;
  let restartRequired = false;

  for (const win of live) {
    const meta = windowMetaMap.get(win);
    if (!meta) continue;
    if (meta.isSsh) openSshCount += 1;
    if (meta.tabGroupId) tabbedWindowCount += 1;
    const expectedGroupId = resolveTabGroupId(desiredMode, meta.isSsh);
    if (meta.tabGroupId !== expectedGroupId) {
      restartRequired = true;
    }
  }

  return { openSshCount, tabbedWindowCount, restartRequired };
}

function getWindowTabsSettings(opts = {}) {
  const supported = isSupportedPlatform(opts.platform);
  const stored = readStoredConfigSafe();
  const runtime = supported
    ? computeRuntimeTabStatus(stored.mode, opts)
    : { openSshCount: 0, tabbedWindowCount: 0, restartRequired: false };
  return {
    mode: stored.mode,
    alwaysShowTabBar: stored.alwaysShowTabBar,
    supported,
    patched: hookPatched,
    restartRequired: runtime.restartRequired,
    openSshCount: runtime.openSshCount,
    tabbedWindowCount: runtime.tabbedWindowCount,
  };
}

function saveWindowTabsSettings(input, opts = {}) {
  const cfg = loadModulesConfig();
  const prev = normalizeWindowTabsConfig(cfg.windowTabs);
  const patch = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const next = normalizeWindowTabsConfig({
    mode: patch.mode !== undefined ? patch.mode : prev.mode,
    alwaysShowTabBar: patch.alwaysShowTabBar !== undefined ? patch.alwaysShowTabBar : prev.alwaysShowTabBar,
  });
  cfg.windowTabs = next;
  saveModulesConfig(cfg);
  if (isSupportedPlatform(opts.platform) && patch.alwaysShowTabBar !== undefined) {
    syncSingleWindowTabBars(next.alwaysShowTabBar, opts.electron);
  }
  if (isSupportedPlatform(opts.platform) && next.mode === 'off' && managedNativeTheme) {
    applyNativeThemeSource('system', opts.electron);
  }
  return getWindowTabsSettings(opts);
}

function resetWindowTabsStateForTest() {
  for (const win of trackedWindows) {
    releasePendingMergeGuard(win);
    const fsState = fullScreenStateMap.get(win);
    if (fsState) {
      clearFullScreenTimers(fsState);
      fsState.waiters.clear();
    }
  }
  hookPatched = false;
  focusSeq = 0;
  newTabListenerRegistered = false;
  latestOpenNewLocalWindow = null;
  latestFocusLocalWindow = null;
  managedNativeTheme = false;
  trackedWindows.clear();
}

module.exports = {
  WINDOW_TAB_MODES,
  DEFAULT_WINDOW_TABS_MODE,
  DEFAULT_ALWAYS_SHOW_TAB_BAR,
  TAB_GROUP_SSH,
  TAB_GROUP_ALL,
  TAB_BAR_CHROME_THRESHOLD_PX,
  FULLSCREEN_SETTLE_DELAY_MS,
  FULLSCREEN_TRANSITION_FALLBACK_MS,
  normalizeWindowTabsConfig,
  resolveTabGroupId,
  isSshWindowOptions,
  extractSshLabel,
  formatSshTabTitle,
  parseColorLuminance,
  resolveNativeThemeSource,
  syncNativeThemeFromHost,
  isWindowFullScreenTransitioning,
  isWindowInFullScreen,
  isWindowInOrTransitioningFullScreen,
  isNativeTabBarVisible,
  setSingleWindowTabBarVisible,
  syncSingleWindowTabBars,
  findTabGroupAnchor,
  applyWindowTabOptions,
  attachWindowToTabGroup,
  getWindowTabsSettings,
  saveWindowTabsSettings,
  resetWindowTabsStateForTest,
};
