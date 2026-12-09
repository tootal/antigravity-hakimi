'use strict';

/**
 * macOS Native Window Tabbing Manager for 哈基米.app
 *
 * Uses Electron's native macOS NSWindow tabbing (`tabbingIdentifier` + `addTabbedWindow`)
 * so multiple SSH windows (or local + SSH windows) merge into a single OS window frame
 * while preserving each host's isolated BrowserWindow, Session partition, SOCKS proxy,
 * and security hardening untouched.
 */

const { loadModulesConfig, saveModulesConfig } = require('./modules-config');

const WINDOW_TAB_MODES = ['off', 'ssh-only', 'all'];
const DEFAULT_WINDOW_TABS_MODE = 'all';
const DEFAULT_ALWAYS_SHOW_TAB_BAR = true;
const TAB_GROUP_SSH = 'hakimi-ssh-tabs';
const TAB_GROUP_ALL = 'hakimi-hub-tabs';
const TAB_BAR_CHROME_THRESHOLD_PX = 50;

const TITLE_WRAPPED_FLAG = '__hakimiTabTitleWrapped';
const SSH_BADGE_RE = /\(SSH:\s*([^)]+)\)\s*$/i;
const GENERIC_APP_TITLES = new Set(['', 'antigravity', '哈基米', 'hakimi']);

let hookPatched = false;
let focusSeq = 0;
let newTabListenerRegistered = false;
let latestOpenNewLocalWindow = null;
let latestFocusLocalWindow = null;

const trackedWindows = new Set();
const windowMetaMap = new WeakMap();
const lastFocusMap = new WeakMap();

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
    if (w.isMinimized?.()) return false;
    return true;
  });
  if (candidates.length === 0) return null;

  const focused = candidates.find((w) => w.isFocused?.());
  if (focused) return focused;

  candidates.sort((a, b) => (lastFocusMap.get(b) || 0) - (lastFocusMap.get(a) || 0));
  return candidates[0];
}

function isSupportedPlatform(platformOverride) {
  return (platformOverride || process.platform) === 'darwin';
}

function isNativeTabBarVisible(win) {
  if (!win || win.isDestroyed?.() || win.isFullScreen?.()) return null;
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
  if (!win || win.isDestroyed?.() || win.isFullScreen?.() || typeof win.toggleTabBar !== 'function') {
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

  if (isSsh) {
    const sshLabel = extractSshLabel(ctx.badge, ctx.options);
    if (sshLabel) {
      windowOptions.title = formatSshTabTitle(windowOptions.title, sshLabel);
    }
  }

  // Align initial geometry to an existing live anchor to avoid a size flash before addTabbedWindow.
  const anchor = findTabGroupAnchor(groupId, null, ctx.electron);
  if (anchor && !anchor.isFullScreen?.()) {
    try {
      const b = anchor.getBounds?.();
      if (b && Number.isFinite(b.width) && b.width > 0 && Number.isFinite(b.height) && b.height > 0) {
        windowOptions.x = b.x;
        windowOptions.y = b.y;
        windowOptions.width = b.width;
        windowOptions.height = b.height;
        delete windowOptions.fullscreen;
      }
    } catch {}
  }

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

  ensureNewWindowForTabHandler(ctx.electron);

  if (isSsh) {
    const sshLabel = extractSshLabel(ctx.badge, ctx.options);
    if (sshLabel) {
      wrapSshTabTitle(win, sshLabel);
    }
  }

  const anchor = findTabGroupAnchor(tabGroupId, win, ctx.electron);
  if (!anchor || typeof anchor.addTabbedWindow !== 'function') {
    if (readStoredConfigSafe().alwaysShowTabBar) {
      setSingleWindowTabBarVisible(win, true);
    }
    return false;
  }

  try {
    anchor.addTabbedWindow(win);
    if (ctx.options?.inactive === true && typeof anchor.focus === 'function' && !anchor.isDestroyed?.()) {
      anchor.focus();
    }
    return true;
  } catch {
    return false;
  }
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
  return getWindowTabsSettings(opts);
}

function resetWindowTabsStateForTest() {
  hookPatched = false;
  focusSeq = 0;
  newTabListenerRegistered = false;
  latestOpenNewLocalWindow = null;
  latestFocusLocalWindow = null;
  trackedWindows.clear();
}

module.exports = {
  WINDOW_TAB_MODES,
  DEFAULT_WINDOW_TABS_MODE,
  DEFAULT_ALWAYS_SHOW_TAB_BAR,
  TAB_GROUP_SSH,
  TAB_GROUP_ALL,
  TAB_BAR_CHROME_THRESHOLD_PX,
  normalizeWindowTabsConfig,
  resolveTabGroupId,
  isSshWindowOptions,
  extractSshLabel,
  formatSshTabTitle,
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
