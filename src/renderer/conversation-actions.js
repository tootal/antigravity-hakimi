  // =========================================================================
  // 侧边栏会话快捷按钮（归档 / 置顶）显示控制模块
  // - 纯 CSS 方案：在 <html> 切换 data-hakimi-hide-archive-btn /
  //   data-hakimi-hide-pin-btn 属性，精确匹配宿主原生
  //   [data-testid="conversation-archive-button"] 与
  //   [data-testid="conversation-pin-button"]，不扫描宿主 DOM 树。
  // - 开关状态持久化至 uiPreferences（showArchiveButton / showPinButton）与
  //   localStorage，实时生效无需重启。
  // =========================================================================
  const CONV_ACT_STYLE_ID = 'ag-conv-actions-style';
  const CONV_ACT_LOCAL_STORAGE_KEY = 'ag_conv_action_buttons_v1';
  const CONV_ACT_HIDE_ARCHIVE_ATTR = 'data-hakimi-hide-archive-btn';
  const CONV_ACT_HIDE_PIN_ATTR = 'data-hakimi-hide-pin-btn';

  let convActionPrefs = {
    showArchiveButton: true,
    showPinButton: true
  };

  function normalizeConvActionPrefs(raw, fallback = convActionPrefs) {
    const base = {
      showArchiveButton: fallback?.showArchiveButton !== false,
      showPinButton: fallback?.showPinButton !== false
    };
    if (!raw || typeof raw !== 'object') return base;
    return {
      showArchiveButton: typeof raw.showArchiveButton === 'boolean' ? raw.showArchiveButton : base.showArchiveButton,
      showPinButton: typeof raw.showPinButton === 'boolean' ? raw.showPinButton : base.showPinButton
    };
  }

  function getConvActionPrefs() {
    return {
      showArchiveButton: convActionPrefs.showArchiveButton,
      showPinButton: convActionPrefs.showPinButton
    };
  }

  function applyConvActionPrefsState(nextRaw) {
    const next = normalizeConvActionPrefs(nextRaw, convActionPrefs);
    const changed =
      next.showArchiveButton !== convActionPrefs.showArchiveButton ||
      next.showPinButton !== convActionPrefs.showPinButton;
    convActionPrefs = next;
    return changed;
  }

  // 启动时优先从宿主持久化快照恢复，无快照时回退 localStorage
  (() => {
    const bootUi = (typeof window !== 'undefined' && window.__AGContextMeterSettings?.uiPreferences) || null;
    if (bootUi && (typeof bootUi.showArchiveButton === 'boolean' || typeof bootUi.showPinButton === 'boolean')) {
      applyConvActionPrefsState(bootUi);
      return;
    }
    try {
      const saved = localStorage?.getItem(CONV_ACT_LOCAL_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') applyConvActionPrefsState(parsed);
      }
    } catch {}
  })();

  function ensureConvActionsStyle() {
    if (typeof document === 'undefined' || !document.head) return;
    if (document.getElementById?.(CONV_ACT_STYLE_ID)) return;
    const styleEl = document.createElement('style');
    styleEl.id = CONV_ACT_STYLE_ID;
    styleEl.textContent =
      `html[${CONV_ACT_HIDE_ARCHIVE_ATTR}="true"] [data-testid="conversation-archive-button"]:not([role="menuitem"]){display:none!important;}\n` +
      `html[${CONV_ACT_HIDE_PIN_ATTR}="true"] [data-testid="conversation-pin-button"]:not([role="menuitem"]){display:none!important;}`;
    document.head.appendChild(styleEl);
  }

  function syncConversationActionButtons() {
    if (state.disposed || typeof document === 'undefined') {
      return { hideArchive: false, hidePin: false };
    }
    const hideArchive = !convActionPrefs.showArchiveButton;
    const hidePin = !convActionPrefs.showPinButton;
    const rootEl = document.documentElement;

    if (hideArchive || hidePin) {
      ensureConvActionsStyle();
    }
    if (rootEl) {
      if (hideArchive) rootEl.setAttribute(CONV_ACT_HIDE_ARCHIVE_ATTR, 'true');
      else rootEl.removeAttribute(CONV_ACT_HIDE_ARCHIVE_ATTR);
      if (hidePin) rootEl.setAttribute(CONV_ACT_HIDE_PIN_ATTR, 'true');
      else rootEl.removeAttribute(CONV_ACT_HIDE_PIN_ATTR);
    }
    return { hideArchive, hidePin };
  }

  function renderConvActionSettingsUI() {
    const btnArchive = el('btn-toggle-archive-visibility');
    const btnPin = el('btn-toggle-pin-visibility');
    const badge = el('conv-actions-badge');

    if (btnArchive) {
      const shown = Boolean(convActionPrefs.showArchiveButton);
      btnArchive.setAttribute('aria-checked', String(shown));
      btnArchive.setAttribute('data-checked', String(shown));
    }
    if (btnPin) {
      const shown = Boolean(convActionPrefs.showPinButton);
      btnPin.setAttribute('aria-checked', String(shown));
      btnPin.setAttribute('data-checked', String(shown));
    }
    if (badge) {
      const showArchive = Boolean(convActionPrefs.showArchiveButton);
      const showPin = Boolean(convActionPrefs.showPinButton);
      if (showArchive && showPin) {
        badge.textContent = t('settings.convActions.badgeAllShown');
        badge.className = 'key-pill pill-muted';
      } else if (!showArchive && !showPin) {
        badge.textContent = t('settings.convActions.badgeBothHidden');
        badge.className = 'key-pill pill-ok';
      } else if (!showArchive) {
        badge.textContent = t('settings.convActions.badgeArchiveHidden');
        badge.className = 'key-pill pill-ok';
      } else {
        badge.textContent = t('settings.convActions.badgePinHidden');
        badge.className = 'key-pill pill-ok';
      }
    }
  }

  function persistConvActionPrefs(patch = {}) {
    applyConvActionPrefsState(patch);
    userActionSeq++;
    const snapshot = getConvActionPrefs();
    try {
      localStorage?.setItem(CONV_ACT_LOCAL_STORAGE_KEY, JSON.stringify(snapshot));
    } catch {}
    try {
      if (typeof window !== 'undefined' && window.__AGContextMeterSettings && typeof window.__AGContextMeterSettings === 'object') {
        window.__AGContextMeterSettings.uiPreferences = {
          ...(window.__AGContextMeterSettings.uiPreferences || {}),
          ...snapshot
        };
      }
    } catch {}
    if (typeof saveSettingsPayloadBridge === 'function') {
      void saveSettingsPayloadBridge({ uiPreferences: snapshot });
    }
    renderConvActionSettingsUI();
    syncConversationActionButtons();
    return snapshot;
  }

  function setConvActionPrefs(patch = {}) {
    return persistConvActionPrefs(patch);
  }

  function hydrateConvActionPrefs(uiPrefs) {
    if (!uiPrefs || typeof uiPrefs !== 'object') return false;
    if (typeof uiPrefs.showArchiveButton !== 'boolean' && typeof uiPrefs.showPinButton !== 'boolean') {
      return false;
    }
    const changed = applyConvActionPrefsState(uiPrefs);
    try {
      localStorage?.setItem(CONV_ACT_LOCAL_STORAGE_KEY, JSON.stringify(getConvActionPrefs()));
    } catch {}
    renderConvActionSettingsUI();
    if (changed) syncConversationActionButtons();
    return changed;
  }

  function initConversationActions() {
    if (state.disposed) return;

    const btnArchive = el('btn-toggle-archive-visibility');
    const btnPin = el('btn-toggle-pin-visibility');
    if (btnArchive && !btnArchive._hakimiConvActBound) {
      btnArchive._hakimiConvActBound = true;
      btnArchive.addEventListener('click', () => {
        persistConvActionPrefs({ showArchiveButton: !convActionPrefs.showArchiveButton });
      });
    }
    if (btnPin && !btnPin._hakimiConvActBound) {
      btnPin._hakimiConvActBound = true;
      btnPin.addEventListener('click', () => {
        persistConvActionPrefs({ showPinButton: !convActionPrefs.showPinButton });
      });
    }

    renderConvActionSettingsUI();
    syncConversationActionButtons();
  }

  function disposeConversationActions() {
    try {
      document.documentElement?.removeAttribute?.(CONV_ACT_HIDE_ARCHIVE_ATTR);
      document.documentElement?.removeAttribute?.(CONV_ACT_HIDE_PIN_ATTR);
    } catch {}
    try { document.getElementById?.(CONV_ACT_STYLE_ID)?.remove?.(); } catch {}
  }
