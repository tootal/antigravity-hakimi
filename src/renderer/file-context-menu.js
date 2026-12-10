  // =========================================================================
  // 文件路径右键定位与打开菜单（在 Finder 中显示 / 打开方式 > / 复制路径 / 复制文件）
  // 适配对话区 file:// 链接、data-uri 芯片、绝对路径提示以及行内 <code> 文件路径；
  // 零全局 MutationObserver，仅通过事件委托监听 contextmenu，严格排除网页链接、
  // 代码块、媒体与编辑器，Remote SSH 窗口自动禁用。
  // =========================================================================
  const FILE_MENU_ID = 'ag-file-context-menu';
  const FILE_SUBMENU_ID = 'ag-file-open-with-submenu';
  const FILE_TOAST_ID = 'ag-file-action-toast';
  const FILE_MENU_STYLE_ID = 'ag-file-context-menu-style';
  const FILE_MENU_OWNED_ATTR = 'data-hakimi-file-menu';

  const FILE_MENU_EXCLUDED_SEL = [
    '#ag-context-meter',
    '#ag-model-quota-host',
    '#ag-accounts-host',
    `#${FILE_MENU_ID}`,
    `#${FILE_SUBMENU_ID}`,
    `#${FILE_TOAST_ID}`,
    `#${CODE_RUN_MENU_ID}`,
    `[${CODE_RUN_OUT_ATTR}]`,
    '[data-lexical-editor="true"]',
    '[contenteditable="true"]',
    '.monaco-editor',
    '.monaco-diff-editor',
    '.cm-editor',
    '.xterm',
    'input',
    'textarea',
    'img',
    'video',
    'audio',
    'canvas',
    'pre',
    '.code-block'
  ].join(',');

  const FILE_CONVERSATION_SCOPE_SEL = [
    '[data-testid="agent-response"]',
    '[data-testid="user-input-step"]',
    '[data-testid="conversation-view"]',
    '[data-testid="message-list"]',
    '[data-testid="cascade-message"]',
    '[data-testid="overview-panel-host"]',
    'main'
  ].join(',');

  const FILE_EXPLICIT_LINK_SEL = '[data-uri^="file://"], a[href^="file://"], [data-file-path], [data-local-path]';

  const FILE_ABS_PATH_RE = /^(?:file:\/\/|\/(?:Users|Applications|System|Library|Volumes|opt|var|etc|tmp|private|home|mnt|srv|usr)\/|~\/)/i;
  const FILE_KNOWN_BARE_EXT_RE = /^[\p{L}\p{M}\p{N}._-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|jsonc|md|mdx|sh|zsh|bash|py|go|rs|java|kt|swift|c|h|cc|cpp|hpp|css|scss|sass|less|html|htm|xml|svg|yml|yaml|toml|ini|conf|cfg|txt|sql|graphql|proto|plist|icns|png|jpg|jpeg|webp|gif|pdf|csv|tsv|lock|rb|php|lua|dart|gradle|cmake|dockerfile|gitignore|editorconfig)(?:(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?)|(?:#L?\d+(?:(?:C|:)\d+)?(?:-L?\d+(?:(?:C|:)\d+)?)?))?$/iu;
  const FILE_KNOWN_BARE_NAMES = new Set([
    'Makefile', 'Dockerfile', 'LICENSE', 'README', 'CHANGELOG', 'Gemfile', 'Podfile', 'Procfile', 'Brewfile'
  ]);
  const FILE_JS_EXPR_FALSE_POSITIVES = new Set([
    'console.log', 'process.env', 'module.exports', 'import.meta', 'window.location', 'document.body', 'object.keys', 'array.from'
  ]);

  const fcm = {
    bound: false,
    menuEl: null,
    submenuEl: null,
    toastEl: null,
    toastTimer: null,
    subCloseTimer: null,
    appsCache: null,
    appsPromise: null,
    activeTarget: null
  };

  function ensureFileContextMenuStyles() {
    if (typeof document === 'undefined' || !document.head || document.getElementById(FILE_MENU_STYLE_ID)) return;
    const s = document.createElement('style');
    s.id = FILE_MENU_STYLE_ID;
    s.textContent =
      `#${FILE_MENU_ID},#${FILE_SUBMENU_ID}{position:fixed;left:0;top:0;z-index:2147482620;min-width:210px;max-width:276px;padding:4px;border-radius:10px;border:1px solid var(--border,rgba(128,128,128,.28));background:var(--popover,var(--card,#1e1f22));color:var(--foreground,#e6e6e6);box-shadow:0 10px 28px rgba(0,0,0,.32);backdrop-filter:blur(14px);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",sans-serif;font-size:12.5px;line-height:1.35;user-select:none;box-sizing:border-box}` +
      `#${FILE_SUBMENU_ID}{z-index:2147482625;min-width:192px;max-width:248px;max-height:340px;overflow-y:auto}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:5px 9px 6px;border-bottom:1px solid var(--border,rgba(128,128,128,.2));margin-bottom:4px;color:var(--muted-foreground,rgba(160,160,160,.92));font-size:11px}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-loc{flex-shrink:0;padding:1px 5px;border-radius:4px;background:var(--secondary,rgba(128,128,128,.18));font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;color:var(--foreground,inherit)}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-item{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:6px 9px;border:0;border-radius:7px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;box-sizing:border-box;transition:background .1s ease}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-item:hover,[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-item[data-active="true"]{background:var(--secondary,rgba(128,128,128,.2))}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-item:disabled{opacity:.5;cursor:default;background:transparent}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-left{display:flex;align-items:center;gap:8px;min-width:0;flex:1}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-subhint{flex-shrink:0;font-size:10.5px;color:var(--muted-foreground,rgba(160,160,160,.85))}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-icon{width:15px;height:15px;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;color:var(--muted-foreground,currentColor)}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-chev{width:13px;height:13px;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;color:var(--muted-foreground,rgba(160,160,160,.85))}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-sep{height:1px;margin:4px 6px;background:var(--border,rgba(128,128,128,.22))}` +
      `[${FILE_MENU_OWNED_ATTR}="true"] .ag-fm-empty{padding:7px 10px;font-size:11.5px;color:var(--muted-foreground,rgba(160,160,160,.88))}` +
      `#${FILE_TOAST_ID}{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147482630;max-width:min(460px,calc(100vw - 32px));padding:7px 13px;border-radius:9px;border:1px solid var(--border,rgba(128,128,128,.3));background:var(--popover,var(--card,#1e1f22));color:var(--foreground,#e6e6e6);box-shadow:0 8px 24px rgba(0,0,0,.3);backdrop-filter:blur(12px);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",sans-serif;font-size:12px;line-height:1.4;pointer-events:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}` +
      `#${FILE_TOAST_ID}[data-tone="error"]{border-color:rgba(239,68,68,.48);color:#f87171}`;
    document.head.appendChild(s);
  }

  function getFileMenuIconSvg(icon) {
    switch (icon) {
      case 'vscode':
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true"><path d="M17.5 2.5L9 10.6 4.4 7.1 2.5 8.1v7.8l1.9 1L9 13.4l8.5 8.1 4-1.9V4.4l-4-1.9zm0 4.5v10l-5.6-5 5.6-5z" fill="#007ACC"/></svg>';
      case 'cursor':
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true"><path d="M12 2L20.5 7v10L12 22 3.5 17V7L12 2z" stroke="currentColor" stroke-width="1.7" fill="rgba(128,128,128,.14)"/><path d="M9 8.5l7.5 3.5-4.2 1.2L11 17.5 9 8.5z" fill="currentColor"/></svg>';
      case 'windsurf':
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true"><path d="M4 17c3.5-8 8.5-11 16-12-2.5 4.5-4 8-4 12-4-.5-8 0-12 0z" fill="#09B6A2"/></svg>';
      case 'zed':
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true"><path d="M5 6h14L5 18h14" stroke="#3B82F6" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      case 'sublime':
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true"><path d="M18 5L6 9.2v3.6l12-4.2V5zm0 6.2L6 15.4V19l12-4.2v-3.6z" fill="#FF9800"/></svg>';
      case 'jetbrains':
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="3.5" fill="#27282C" stroke="currentColor" stroke-width="1.2"/><line x1="7.5" y1="16.5" x2="14.5" y2="16.5" stroke="#fff" stroke-width="2" stroke-linecap="round"/></svg>';
      case 'terminal':
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7.5 9.5l3 2.5-3 2.5"/><line x1="12.5" y1="14.5" x2="16.5" y2="14.5"/></svg>';
      case 'finder':
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H9l2 2.5h7.5A2.5 2.5 0 0 1 21 9v8.5A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5v-11z"/></svg>';
      case 'open':
      case 'default':
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M10 14L20 4"/><path d="M19 14v4.5A1.5 1.5 0 0 1 17.5 20h-12A1.5 1.5 0 0 1 4 18.5v-12A1.5 1.5 0 0 1 5.5 5H10"/></svg>';
      case 'path':
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.07 0l2.12-2.12a5 5 0 1 0-7.07-7.07L10.5 5.43"/><path d="M14 11a5 5 0 0 0-7.07 0l-2.12 2.12a5 5 0 1 0 7.07 7.07L13.5 18.57"/></svg>';
      case 'copy':
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';
      case 'chevron':
        return '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg>';
      default:
        return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>';
    }
  }

  function parseRendererFilePreview(rawInput) {
    const raw = String(rawInput || '').trim();
    if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return null;
    if (/^(?:https?|javascript|vbscript|data|mailto|tel):/i.test(raw)) return null;

    let text = raw;
    let line = null;
    let column = null;
    const hadFile = /^file:\/\//i.test(text);
    if (hadFile) {
      text = text.replace(/^file:\/\/(?:localhost|127\.0\.0\.1)?/i, '');
    }

    const hashIdx = text.indexOf('#');
    if (hashIdx >= 0) {
      const h = text.slice(hashIdx + 1).trim();
      const hm = h.match(/^L?(\d+)(?:(?:C|:)(\d+))?(?:-L?\d+(?:(?:C|:)\d+)?)?$/i);
      if (hm) {
        const ln = Number(hm[1]);
        const cl = hm[2] ? Number(hm[2]) : null;
        if (Number.isInteger(ln) && ln > 0) line = ln;
        if (Number.isInteger(cl) && cl > 0) column = cl;
      }
      text = text.slice(0, hashIdx);
    }

    const qIdx = text.indexOf('?');
    if (qIdx >= 0) text = text.slice(0, qIdx);

    if (hadFile || /%[0-9a-fA-F]{2}/.test(text)) {
      try { text = decodeURIComponent(text); } catch { text = text.replace(/%20/g, ' '); }
    }

    if (line === null) {
      const cm = text.match(/^(.*?):(\d+)(?::(\d+))?(?:-\d+(?::\d+)?)?$/);
      if (cm && cm[1]) {
        const ln = Number(cm[2]);
        const cl = cm[3] ? Number(cm[3]) : null;
        if (Number.isInteger(ln) && ln > 0) {
          text = cm[1];
          line = ln;
          if (Number.isInteger(cl) && cl > 0) column = cl;
        }
      }
    }

    const clean = text.replace(/\/+$/, '') || text;
    const parts = clean.split('/').filter(Boolean);
    const displayName = parts.length ? parts[parts.length - 1] : clean;
    const isRelative = !hadFile && !clean.startsWith('/') && !clean.startsWith('~/') && clean !== '~';
    return {
      rawUri: raw,
      cleanPath: text,
      displayName: displayName || raw,
      line,
      column,
      isRelative
    };
  }

  function looksLikeAbsoluteLocalPath(raw) {
    const s = String(raw || '').trim();
    if (!s || s.length > 1024 || /[\r\n\x00]/.test(s)) return false;
    if (!FILE_ABS_PATH_RE.test(s)) return false;
    if (!/^file:\/\//i.test(s) && /(?:\s-[A-Za-z-]|\s[|&;><])/.test(s)) return false;
    return true;
  }

  function looksLikeInlineFilePath(raw) {
    const s = String(raw || '').trim();
    if (!s || s.length < 3 || s.length > 520 || /[\r\n\x00]/.test(s)) return false;
    if (/^(?:https?|mailto|tel|javascript|data|ws|wss|ftp):/i.test(s)) return false;
    if (looksLikeAbsoluteLocalPath(s)) return true;
    // Reject obvious CLI flags, commands, or prose containing spaces for relative paths
    if (/\s/.test(s)) return false;
    if (/^[<>|&$!*?`'"();=]/.test(s) || /^--?[A-Za-z]/.test(s)) return false;
    if (FILE_JS_EXPR_FALSE_POSITIVES.has(s.toLowerCase())) return false;

    const preview = parseRendererFilePreview(s);
    if (!preview || !preview.cleanPath) return false;
    const clean = preview.cleanPath;

    // Relative path containing a directory separator, e.g. src/renderer/main.js or ./build-hakimi.sh
    if (clean.includes('/')) {
      if (clean.includes('//') || clean.startsWith('http:') || clean.startsWith('https:')) return false;
      if (!/^[\p{L}\p{M}\p{N}._~/@+-]+$/u.test(clean)) return false;
      const segs = clean.split('/').filter(Boolean);
      if (segs.length < 2) return false;
      const last = segs[segs.length - 1];
      if (!last || last === '.' || last === '..') return false;
      return last.includes('.') || clean.endsWith('/') || FILE_KNOWN_BARE_NAMES.has(last);
    }

    // Bare filename in workspace root (e.g. AGENTS.md, package.json, build-hakimi.sh:12)
    if (FILE_KNOWN_BARE_NAMES.has(clean)) return true;
    return FILE_KNOWN_BARE_EXT_RE.test(s);
  }

  function extractLocalFileTargetFromEvent(target) {
    if (!target || typeof target !== 'object') return null;
    const isRemote = typeof getRemoteSshMeta === 'function' && Boolean(getRemoteSshMeta());
    if (isRemote || typeof window?.contextMeterAPI?.revealLocalFile !== 'function') return null;

    const elNode = target.nodeType === 1 ? target : target.parentElement;
    if (!elNode || typeof elNode.closest !== 'function') return null;
    if (elNode.closest(FILE_MENU_EXCLUDED_SEL)) return null;

    // Respect normal web links (http/https/mailto/tel)
    const anyAnchor = elNode.closest('a[href]');
    if (anyAnchor) {
      const hrefVal = String(anyAnchor.getAttribute('href') || '').trim();
      if (/^(?:https?|mailto|tel|javascript):/i.test(hrefVal)) {
        return null;
      }
    }

    // 1. Explicit file:// links or data-uri / data-file-path attributes
    const explicit = elNode.closest(FILE_EXPLICIT_LINK_SEL);
    if (explicit && !explicit.closest(FILE_MENU_EXCLUDED_SEL)) {
      const rawUri = String(
        explicit.getAttribute('data-uri') ||
        explicit.getAttribute('href') ||
        explicit.getAttribute('data-file-path') ||
        explicit.getAttribute('data-local-path') ||
        ''
      ).trim();
      if (looksLikeAbsoluteLocalPath(rawUri)) {
        const info = parseRendererFilePreview(rawUri);
        if (info) {
          if (info.line === null) {
            const attrLine = Number(explicit.getAttribute('data-line') || explicit.getAttribute('data-start-line') || '');
            if (Number.isInteger(attrLine) && attrLine > 0) info.line = attrLine;
          }
          return { ...info, element: explicit };
        }
      }
    }

    // Remaining heuristics apply inside conversation/main areas only
    if (!elNode.closest(FILE_CONVERSATION_SCOPE_SEL)) return null;

    // 2. File chips / buttons / spans exposing an absolute local path in `title`
    const chip = elNode.closest('button, a, [role="link"], [role="button"], span[title]');
    if (chip && !chip.closest(FILE_MENU_EXCLUDED_SEL)) {
      const titleAttr = String(chip.getAttribute?.('title') || '').trim();
      if (looksLikeAbsoluteLocalPath(titleAttr)) {
        const info = parseRendererFilePreview(titleAttr);
        if (info) return { ...info, element: chip };
      }
      const chipTxt = String(chip.textContent || '').trim();
      if (looksLikeAbsoluteLocalPath(chipTxt)) {
        const info = parseRendererFilePreview(chipTxt);
        if (info) return { ...info, element: chip };
      }
    }

    // 3. Inline <code> containing a file path (strictly outside <pre> / .code-block)
    const codeEl = elNode.closest('code');
    if (codeEl && !codeEl.closest(FILE_MENU_EXCLUDED_SEL)) {
      const codeText = String(codeEl.textContent || '').trim();
      // If user explicitly selected a different span of text, preserve native Copy menu
      let selected = '';
      try { selected = String(window.getSelection?.()?.toString?.() || '').trim(); } catch {}
      if (selected && selected !== codeText) return null;
      if (looksLikeInlineFilePath(codeText)) {
        const info = parseRendererFilePreview(codeText);
        if (info) return { ...info, element: codeEl };
      }
    }

    return null;
  }

  function showFileActionToast(message, tone = 'info') {
    if (typeof document === 'undefined' || !document.body) return;
    const text = String(message || '').trim();
    if (!text) return;
    ensureFileContextMenuStyles();
    if (!fcm.toastEl || !fcm.toastEl.isConnected) {
      fcm.toastEl = document.createElement('div');
      fcm.toastEl.id = FILE_TOAST_ID;
      fcm.toastEl.setAttribute('translate', 'no');
      fcm.toastEl.setAttribute(FILE_MENU_OWNED_ATTR, 'true');
      fcm.toastEl.setAttribute('role', 'status');
      document.body.appendChild(fcm.toastEl);
    }
    fcm.toastEl.setAttribute('data-tone', tone);
    fcm.toastEl.textContent = text;
    fcm.toastEl.hidden = false;
    if (fcm.toastTimer) clearTimeout(fcm.toastTimer);
    fcm.toastTimer = setTimeout(() => {
      fcm.toastTimer = null;
      if (fcm.toastEl) fcm.toastEl.hidden = true;
    }, tone === 'error' ? 3200 : 2200);
  }

  function clearFileSubmenuTimer() {
    if (fcm.subCloseTimer) {
      clearTimeout(fcm.subCloseTimer);
      fcm.subCloseTimer = null;
    }
  }

  function closeFileSubmenu() {
    clearFileSubmenuTimer();
    if (fcm.submenuEl) {
      fcm.submenuEl.hidden = true;
    }
    const trigger = fcm.menuEl?.querySelector?.('[data-action="open-with-trigger"]');
    if (trigger) trigger.removeAttribute('data-active');
  }

  function closeFileContextMenu() {
    closeFileSubmenu();
    if (fcm.menuEl) {
      fcm.menuEl.hidden = true;
    }
    fcm.activeTarget = null;
  }

  function buildFileActionPayload(target, extra = {}) {
    const cascadeId = typeof route === 'function' ? route() : null;
    const workspaceUriHint = typeof readWorkspaceUriHintFromLocation === 'function'
      ? readWorkspaceUriHintFromLocation()
      : '';
    const uri = target?.rawUri || '';
    // Disambiguate inline locations like package.json:12:3 from URI schemes.
    // Keep the original suffix so the main process can still detect literal filenames.
    const bareLocation = target?.isRelative && target.line && /^[a-z][a-z0-9+.-]*:\d/i.test(uri);
    return {
      uri: bareLocation ? `./${uri}` : uri,
      cascadeId: cascadeId || '',
      workspaceUriHint: workspaceUriHint || '',
      line: target?.line ?? null,
      column: target?.column ?? null,
      ...extra
    };
  }

  function loadOpenWithApps() {
    if (Array.isArray(fcm.appsCache)) {
      return Promise.resolve(fcm.appsCache);
    }
    if (fcm.appsPromise) return fcm.appsPromise;
    if (typeof window?.contextMeterAPI?.getFileOpenWithApps !== 'function') {
      return Promise.resolve([]);
    }
    fcm.appsPromise = Promise.resolve(window.contextMeterAPI.getFileOpenWithApps())
      .then((res) => {
        fcm.appsPromise = null;
        if (res && res.ok && Array.isArray(res.apps)) {
          fcm.appsCache = res.apps;
          return res.apps;
        }
        return [];
      })
      .catch(() => {
        fcm.appsPromise = null;
        return [];
      });
    return fcm.appsPromise;
  }

  function formatFileAppLabel(app) {
    if (!app) return '';
    if (app.id === 'default') return t('fileMenu.defaultApp');
    if (app.id === 'finder') return t('fileMenu.finder');
    return app.label || app.id;
  }

  function copyTextToClipboardSafe(text) {
    const value = String(text || '');
    if (!value) return Promise.resolve(false);
    if (navigator?.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return Promise.resolve(navigator.clipboard.writeText(value)).then(() => true).catch(() => false);
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select?.();
      const ok = Boolean(document.execCommand?.('copy'));
      ta.remove?.();
      return Promise.resolve(ok);
    } catch {
      return Promise.resolve(false);
    }
  }

  async function runFileMenuReveal(target) {
    closeFileContextMenu();
    if (!target || typeof window?.contextMeterAPI?.revealLocalFile !== 'function') return;
    try {
      const res = await window.contextMeterAPI.revealLocalFile(buildFileActionPayload(target));
      if (!res || !res.ok) {
        showFileActionToast(res?.error || t('fileMenu.revealFailed'), 'error');
        return;
      }
      if (res.missingTarget) {
        showFileActionToast(t('fileMenu.parentOpened'), 'info');
      }
    } catch (err) {
      showFileActionToast(err?.message || t('fileMenu.revealFailed'), 'error');
    }
  }

  async function runFileMenuOpenWith(target, appId) {
    closeFileContextMenu();
    if (!target || typeof window?.contextMeterAPI?.openFileWithApp !== 'function') return;
    try {
      const res = await window.contextMeterAPI.openFileWithApp(buildFileActionPayload(target, { appId }));
      if (!res || !res.ok) {
        showFileActionToast(res?.error || t('fileMenu.openFailed'), 'error');
        return;
      }
      if (res.missingTarget) {
        showFileActionToast(t('fileMenu.parentOpened'), 'info');
      }
    } catch (err) {
      showFileActionToast(err?.message || t('fileMenu.openFailed'), 'error');
    }
  }

  async function runFileMenuCopyPath(target) {
    closeFileContextMenu();
    if (!target) return;
    let copyVal = target.cleanPath || target.rawUri;
    if (target.isRelative && typeof window?.contextMeterAPI?.resolveLocalFile === 'function') {
      try {
        const res = await window.contextMeterAPI.resolveLocalFile(buildFileActionPayload(target));
        if (res && res.ok && res.targetPath) {
          copyVal = res.targetPath;
        }
      } catch {}
    }
    const ok = await copyTextToClipboardSafe(copyVal);
    showFileActionToast(ok ? t('fileMenu.copiedPath') : t('fileMenu.copyPathFailed'), ok ? 'info' : 'error');
  }

  async function runFileMenuCopyFile(target) {
    closeFileContextMenu();
    if (!target || typeof window?.contextMeterAPI?.copyLocalFile !== 'function') return;
    try {
      const res = await window.contextMeterAPI.copyLocalFile(buildFileActionPayload(target));
      if (!res || !res.ok) {
        showFileActionToast(res?.error || t('fileMenu.copyFileFailed'), 'error');
        return;
      }
      showFileActionToast(t('fileMenu.copiedFile'), 'info');
    } catch (err) {
      showFileActionToast(err?.message || t('fileMenu.copyFileFailed'), 'error');
    }
  }

  function positionMenuWithinViewport(elNode, rawLeft, rawTop) {
    if (!elNode || !elNode.style) return;
    const rect = elNode.getBoundingClientRect ? elNode.getBoundingClientRect() : { width: 224, height: 180 };
    const w = rect.width || 224;
    const h = rect.height || 180;
    const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800;
    const left = Math.max(8, Math.min(rawLeft, vw - w - 8));
    const top = Math.max(8, Math.min(rawTop, vh - h - 8));
    elNode.style.left = `${Math.round(left)}px`;
    elNode.style.top = `${Math.round(top)}px`;
  }

  function renderFileOpenWithSubmenu(apps, target, triggerEl) {
    if (!document.body) return;
    if (!fcm.submenuEl || !fcm.submenuEl.isConnected) {
      fcm.submenuEl = document.createElement('div');
      fcm.submenuEl.id = FILE_SUBMENU_ID;
      fcm.submenuEl.setAttribute('role', 'menu');
      fcm.submenuEl.setAttribute('translate', 'no');
      fcm.submenuEl.setAttribute(FILE_MENU_OWNED_ATTR, 'true');
      fcm.submenuEl.addEventListener?.('mouseenter', clearFileSubmenuTimer);
      fcm.submenuEl.addEventListener?.('mouseleave', () => {
        clearFileSubmenuTimer();
        fcm.subCloseTimer = setTimeout(closeFileSubmenu, 160);
      });
      document.body.appendChild(fcm.submenuEl);
    }

    const sub = fcm.submenuEl;
    sub.innerHTML = '';

    if (apps === null) {
      const loading = document.createElement('div');
      loading.className = 'ag-fm-empty';
      loading.textContent = t('fileMenu.detectingApps');
      sub.appendChild(loading);
    } else if (!Array.isArray(apps) || apps.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ag-fm-empty';
      empty.textContent = t('fileMenu.noApps');
      sub.appendChild(empty);
    } else {
      const editors = apps.filter((a) => a.kind === 'editor');
      const system = apps.filter((a) => a.kind === 'system');
      const terminals = apps.filter((a) => a.kind === 'terminal');
      const groups = [editors, system, terminals].filter((g) => g.length > 0);

      groups.forEach((group, groupIdx) => {
        if (groupIdx > 0) {
          const sep = document.createElement('div');
          sep.className = 'ag-fm-sep';
          sub.appendChild(sep);
        }
        for (const app of group) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ag-fm-item';
          btn.setAttribute('role', 'menuitem');
          btn.setAttribute('data-app-id', app.id);
          if (app.kind === 'terminal') {
            btn.title = t('fileMenu.openInTerminalTip');
          }
          const left = document.createElement('span');
          left.className = 'ag-fm-left';
          const ico = document.createElement('span');
          ico.className = 'ag-fm-icon';
          ico.innerHTML = getFileMenuIconSvg(app.icon);
          const lbl = document.createElement('span');
          lbl.className = 'ag-fm-label';
          lbl.textContent = formatFileAppLabel(app);
          left.appendChild(ico);
          left.appendChild(lbl);
          btn.appendChild(left);

          if (target?.line && app.supportsLineJump) {
            const loc = document.createElement('span');
            loc.className = 'ag-fm-subhint';
            loc.textContent = `:${target.line}`;
            btn.appendChild(loc);
          }

          btn.addEventListener?.('click', (ev) => {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            void runFileMenuOpenWith(target, app.id);
          });
          sub.appendChild(btn);
        }
      });
    }

    sub.hidden = false;
    const menuRect = fcm.menuEl?.getBoundingClientRect ? fcm.menuEl.getBoundingClientRect() : { left: 100, right: 320, top: 100 };
    const trigRect = triggerEl?.getBoundingClientRect ? triggerEl.getBoundingClientRect() : menuRect;
    const subRect = sub.getBoundingClientRect ? sub.getBoundingClientRect() : { width: 204, height: 220 };
    const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280;
    const subW = subRect.width || 204;
    const openLeft = (menuRect.right + 4 + subW > vw - 8) && (menuRect.left - 4 - subW >= 8);
    const desiredLeft = openLeft ? (menuRect.left - subW - 4) : (menuRect.right + 4);
    positionMenuWithinViewport(sub, desiredLeft, trigRect.top - 4);
  }

  function openFileSubmenuForTrigger(target, triggerEl) {
    clearFileSubmenuTimer();
    if (triggerEl) triggerEl.setAttribute('data-active', 'true');
    if (Array.isArray(fcm.appsCache)) {
      renderFileOpenWithSubmenu(fcm.appsCache, target, triggerEl);
      return;
    }
    renderFileOpenWithSubmenu(null, target, triggerEl);
    void loadOpenWithApps().then((apps) => {
      if (fcm.activeTarget === target && fcm.menuEl && !fcm.menuEl.hidden) {
        renderFileOpenWithSubmenu(apps, target, triggerEl);
      }
    });
  }

  function createMenuRow({ action, icon, label, hasChevron = false, onClick }) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ag-fm-item';
    btn.setAttribute('role', 'menuitem');
    btn.setAttribute('data-action', action);

    const left = document.createElement('span');
    left.className = 'ag-fm-left';
    const ico = document.createElement('span');
    ico.className = 'ag-fm-icon';
    ico.innerHTML = getFileMenuIconSvg(icon);
    const lbl = document.createElement('span');
    lbl.className = 'ag-fm-label';
    lbl.textContent = label;
    left.appendChild(ico);
    left.appendChild(lbl);
    btn.appendChild(left);

    if (hasChevron) {
      const chev = document.createElement('span');
      chev.className = 'ag-fm-chev';
      chev.innerHTML = getFileMenuIconSvg('chevron');
      btn.appendChild(chev);
    }
    if (typeof onClick === 'function') {
      btn.addEventListener?.('click', (ev) => {
        ev?.preventDefault?.();
        ev?.stopPropagation?.();
        onClick(ev);
      });
    }
    return btn;
  }

  function showFileContextMenu(target, clientX, clientY) {
    if (typeof document === 'undefined' || !document.body || !target) return;
    if (typeof closeCodeRunMenu === 'function') closeCodeRunMenu();
    closeFileContextMenu();
    ensureFileContextMenuStyles();
    fcm.activeTarget = target;

    // Pre-warm installed apps list in the background while user reads the menu
    void loadOpenWithApps();

    if (!fcm.menuEl || !fcm.menuEl.isConnected) {
      fcm.menuEl = document.createElement('div');
      fcm.menuEl.id = FILE_MENU_ID;
      fcm.menuEl.setAttribute('role', 'menu');
      fcm.menuEl.setAttribute('translate', 'no');
      fcm.menuEl.setAttribute(FILE_MENU_OWNED_ATTR, 'true');
      document.body.appendChild(fcm.menuEl);
    }

    const menu = fcm.menuEl;
    menu.innerHTML = '';

    // Header showing filename + optional line/col badge
    const head = document.createElement('div');
    head.className = 'ag-fm-head';
    head.title = target.cleanPath || target.rawUri;
    const nameSpan = document.createElement('span');
    nameSpan.className = 'ag-fm-name';
    nameSpan.textContent = target.displayName;
    head.appendChild(nameSpan);
    if (target.line) {
      const locSpan = document.createElement('span');
      locSpan.className = 'ag-fm-loc';
      locSpan.textContent = target.column ? `L${target.line}:${target.column}` : `L${target.line}`;
      head.appendChild(locSpan);
    }
    menu.appendChild(head);

    const revealBtn = createMenuRow({
      action: 'reveal',
      icon: 'finder',
      label: t('fileMenu.revealInFinder'),
      onClick: () => { void runFileMenuReveal(target); }
    });
    revealBtn.addEventListener?.('mouseenter', () => closeFileSubmenu());
    menu.appendChild(revealBtn);

    const openWithBtn = createMenuRow({
      action: 'open-with-trigger',
      icon: 'open',
      label: t('fileMenu.openWith'),
      hasChevron: true,
      onClick: () => openFileSubmenuForTrigger(target, openWithBtn)
    });
    openWithBtn.addEventListener?.('mouseenter', () => openFileSubmenuForTrigger(target, openWithBtn));
    openWithBtn.addEventListener?.('mouseleave', () => {
      clearFileSubmenuTimer();
      fcm.subCloseTimer = setTimeout(closeFileSubmenu, 160);
    });
    menu.appendChild(openWithBtn);

    const sep = document.createElement('div');
    sep.className = 'ag-fm-sep';
    menu.appendChild(sep);

    const copyPathBtn = createMenuRow({
      action: 'copy-path',
      icon: 'path',
      label: t('fileMenu.copyPath'),
      onClick: () => { void runFileMenuCopyPath(target); }
    });
    copyPathBtn.addEventListener?.('mouseenter', () => closeFileSubmenu());
    menu.appendChild(copyPathBtn);

    const copyFileBtn = createMenuRow({
      action: 'copy-file',
      icon: 'copy',
      label: t('fileMenu.copyFile'),
      onClick: () => { void runFileMenuCopyFile(target); }
    });
    copyFileBtn.addEventListener?.('mouseenter', () => closeFileSubmenu());
    menu.appendChild(copyFileBtn);

    menu.hidden = false;
    positionMenuWithinViewport(menu, Number(clientX) || 120, Number(clientY) || 120);
  }

  function onFileContextMenuTrigger(e) {
    if (state.disposed) return;
    const hit = extractLocalFileTargetFromEvent(e?.target);
    if (!hit) {
      if (fcm.menuEl && !fcm.menuEl.hidden) closeFileContextMenu();
      return;
    }
    e.preventDefault?.();
    e.stopPropagation?.();
    showFileContextMenu(hit, e.clientX, e.clientY);
  }

  function onFileContextMenuDocEvent(e) {
    if (!fcm.menuEl || fcm.menuEl.hidden) return;
    if (e?.type === 'keydown') {
      if (e.key === 'Escape') {
        e.preventDefault?.();
        closeFileContextMenu();
      }
      return;
    }
    if (e?.type === 'scroll' || e?.type === 'resize' || e?.type === 'blur') {
      closeFileContextMenu();
      return;
    }
    const target = e?.target;
    if (fcm.menuEl.contains?.(target) || fcm.submenuEl?.contains?.(target)) {
      return;
    }
    closeFileContextMenu();
  }

  function initFileContextMenu() {
    if (state.disposed || typeof document === 'undefined' || fcm.bound) return;
    fcm.bound = true;
    document.addEventListener?.('contextmenu', onFileContextMenuTrigger, true);
    document.addEventListener?.('mousedown', onFileContextMenuDocEvent, true);
    document.addEventListener?.('keydown', onFileContextMenuDocEvent, true);
    window.addEventListener?.('scroll', onFileContextMenuDocEvent, true);
    window.addEventListener?.('resize', onFileContextMenuDocEvent);
    window.addEventListener?.('blur', onFileContextMenuDocEvent);
  }

  function disposeFileContextMenu() {
    if (fcm.bound) {
      fcm.bound = false;
      try {
        document.removeEventListener?.('contextmenu', onFileContextMenuTrigger, true);
        document.removeEventListener?.('mousedown', onFileContextMenuDocEvent, true);
        document.removeEventListener?.('keydown', onFileContextMenuDocEvent, true);
        window.removeEventListener?.('scroll', onFileContextMenuDocEvent, true);
        window.removeEventListener?.('resize', onFileContextMenuDocEvent);
        window.removeEventListener?.('blur', onFileContextMenuDocEvent);
      } catch {}
    }
    clearFileSubmenuTimer();
    if (fcm.toastTimer) {
      clearTimeout(fcm.toastTimer);
      fcm.toastTimer = null;
    }
    closeFileContextMenu();
    fcm.appsCache = null;
    fcm.appsPromise = null;
    try { fcm.menuEl?.remove?.(); } catch {}
    try { fcm.submenuEl?.remove?.(); } catch {}
    try { fcm.toastEl?.remove?.(); } catch {}
    try { document.getElementById?.(FILE_MENU_STYLE_ID)?.remove?.(); } catch {}
    fcm.menuEl = null;
    fcm.submenuEl = null;
    fcm.toastEl = null;
  }
