  // =========================================================================
  // 聊天区 Shell 代码块一键「▶ 运行」按钮与内嵌流式输出抽屉
  // 适配 Antigravity 2.0 真实 Markdown 代码块结构（div.code-block + Hqc 头部）与标准 <pre>；
  // 单击立即直接执行（无二次确认），Shift+点击 / 右键菜单可在独立终端窗口运行。
  // Remote SSH 窗口自动隐藏，防止把远端 Linux 命令误跑在本机 Mac 上。
  // =========================================================================
  const CODE_RUN_BTN_ATTR = 'data-hakimi-code-run';
  const CODE_RUN_OUT_ATTR = 'data-hakimi-code-output';
  const CODE_RUN_WRAP_ATTR = 'data-hakimi-code-wrap';
  const CODE_RUN_STYLE_ID = 'ag-code-block-runner-style';
  const CODE_RUN_MENU_ID = 'ag-code-block-runner-menu';
  const CODE_RUN_SHELL_LANGS = new Set([
    'bash', 'sh', 'zsh', 'shell', 'shellscript', 'shell-session', 'console', 'terminal'
  ]);
  const CODE_RUN_NON_SHELL_LANGS = new Set([
    'json', 'jsonc', 'json5', 'js', 'jsx', 'javascript', 'ts', 'tsx', 'typescript',
    'py', 'python', 'html', 'htm', 'xml', 'svg', 'css', 'scss', 'sass', 'less',
    'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'md', 'markdown', 'mdx',
    'text', 'txt', 'plain', 'plaintext', 'diff', 'patch', 'sql', 'graphql',
    'go', 'golang', 'rs', 'rust', 'java', 'kt', 'kotlin', 'swift', 'objc', 'objective-c',
    'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'cs', 'csharp', 'rb', 'ruby', 'php', 'perl',
    'lua', 'r', 'dart', 'scala', 'elixir', 'erlang', 'haskell', 'zig', 'proto', 'protobuf',
    'dockerfile', 'docker', 'makefile', 'cmake', 'gradle', 'groovy', 'mermaid', 'csv', 'tsv',
    'powershell', 'ps1', 'pwsh', 'bat', 'cmd', 'dos'
  ]);
  const CODE_RUN_EXCLUDED_SEL = [
    '#ag-context-meter',
    '#ag-model-quota-host',
    '#ag-accounts-host',
    `[${CODE_RUN_OUT_ATTR}]`,
    '.xterm',
    '.terminal',
    '[class*="terminal-card"]',
    '[data-testid*="terminal"]',
    '[data-testid*="command-output"]',
    '.monaco-editor',
    '.monaco-diff-editor',
    '.cm-editor',
    '[contenteditable="true"]',
    '[data-testid="conversation-row-sidebar"]',
    'aside',
    'nav'
  ].join(',');
  const CODE_RUN_PLAY_SVG =
    '<svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor" aria-hidden="true">' +
    '<path d="M4.2 2.8a.6.6 0 0 1 .9-.52l8.1 4.7a.6.6 0 0 1 0 1.04l-8.1 4.7A.6.6 0 0 1 4.2 12.2V2.8z"/></svg>';
  const CODE_RUN_STOP_SVG =
    '<svg viewBox="0 0 16 16" width="10" height="10" fill="currentColor" aria-hidden="true">' +
    '<rect x="3" y="3" width="10" height="10" rx="1.8"/></svg>';

  const cr = {
    observer: null,
    scanTimer: null,
    unsubEvent: null,
    docBound: false,
    menuEl: null,
    menuAnchor: null,
    cwdCache: new Map(), // cascadeId|'' -> { cwd, cwdSource, ts }
    cwdInFlight: new Map(),
    blocks: new WeakMap(), // codeTargetEl -> record
    runs: new Map() // runId -> record
  };

  function ensureCodeBlockRunnerStyles() {
    if (typeof document === 'undefined' || !document.head || document.getElementById(CODE_RUN_STYLE_ID)) return;
    const s = document.createElement('style');
    s.id = CODE_RUN_STYLE_ID;
    s.textContent =
      `@keyframes agCrPulse{0%,100%{opacity:1}50%{opacity:.38}}` +
      `button[${CODE_RUN_BTN_ATTR}="true"]{display:inline-flex;align-items:center;justify-content:center;gap:3.5px;height:20px;padding:0 7px;margin:0;border:1px solid var(--border,rgba(128,128,128,.28));border-radius:5px;background:var(--background,rgba(128,128,128,.1));color:var(--foreground,inherit);font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:11px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap;flex-shrink:0;vertical-align:middle;transition:background .12s ease,border-color .12s ease,color .12s ease}` +
      `button[${CODE_RUN_BTN_ATTR}="true"] > *{pointer-events:none}` +
      `button[${CODE_RUN_BTN_ATTR}="true"]:hover{background:var(--accent,rgba(128,128,128,.2));border-color:var(--border,rgba(128,128,128,.45))}` +
      `button[${CODE_RUN_BTN_ATTR}="true"][data-running="true"]{background:rgba(239,68,68,.14);border-color:rgba(239,68,68,.42);color:#ef4444}` +
      `button[${CODE_RUN_BTN_ATTR}="true"][data-running="true"]:hover{background:rgba(239,68,68,.24)}` +
      `button[${CODE_RUN_BTN_ATTR}="true"][data-floating="true"]{position:absolute;top:8px;right:42px;z-index:6;backdrop-filter:blur(8px)}` +
      `button[${CODE_RUN_BTN_ATTR}="true"][data-floating="bare"]{position:absolute;top:8px;right:8px;z-index:6;backdrop-filter:blur(8px)}` +
      `[${CODE_RUN_OUT_ATTR}="true"]{margin-top:0;border-top:1px solid var(--border,rgba(128,128,128,.24));background:var(--card,rgba(20,22,26,.72));color:var(--foreground,inherit);font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12px;line-height:1.48;border-bottom-left-radius:inherit;border-bottom-right-radius:inherit;overflow:hidden}` +
      `[${CODE_RUN_OUT_ATTR}="true"][data-standalone="true"]{margin-top:6px;border:1px solid var(--border,rgba(128,128,128,.24));border-radius:8px}` +
      `[${CODE_RUN_OUT_ATTR}="true"] .ag-cr-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 10px;background:var(--secondary,rgba(128,128,128,.1));border-bottom:1px solid var(--border,rgba(128,128,128,.18));font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:11.5px;white-space:normal;word-break:normal;user-select:none}` +
      `[${CODE_RUN_OUT_ATTR}="true"][data-collapsed="true"] .ag-cr-bar{border-bottom:0}` +
      `[${CODE_RUN_OUT_ATTR}="true"] .ag-cr-meta{display:flex;align-items:center;gap:7px;min-width:0;flex:1;overflow:hidden}` +
      `[${CODE_RUN_OUT_ATTR}="true"] .ag-cr-dot{width:7px;height:7px;border-radius:999px;flex-shrink:0;background:#9ca3af}` +
      `[${CODE_RUN_OUT_ATTR}="true"][data-state="running"] .ag-cr-dot{background:#f59e0b;animation:agCrPulse 1.1s ease-in-out infinite}` +
      `[${CODE_RUN_OUT_ATTR}="true"][data-state="ok"] .ag-cr-dot{background:#22c55e}` +
      `[${CODE_RUN_OUT_ATTR}="true"][data-state="fail"] .ag-cr-dot{background:#ef4444}` +
      `[${CODE_RUN_OUT_ATTR}="true"][data-state="terminal"] .ag-cr-dot{background:#3b82f6}` +
      `[${CODE_RUN_OUT_ATTR}="true"] .ag-cr-status{font-weight:600;flex-shrink:0}` +
      `[${CODE_RUN_OUT_ATTR}="true"] .ag-cr-cwd{color:var(--muted-foreground,rgba(160,160,160,.9));overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px}` +
      `[${CODE_RUN_OUT_ATTR}="true"] .ag-cr-actions{display:flex;align-items:center;gap:4px;flex-shrink:0}` +
      `[${CODE_RUN_OUT_ATTR}="true"] .ag-cr-act{padding:2px 6px;border:1px solid transparent;border-radius:5px;background:transparent;color:var(--muted-foreground,rgba(160,160,160,.95));font-size:11px;cursor:pointer;line-height:1.3}` +
      `[${CODE_RUN_OUT_ATTR}="true"] .ag-cr-act:hover{background:var(--accent,rgba(128,128,128,.2));color:var(--foreground,inherit)}` +
      `[${CODE_RUN_OUT_ATTR}="true"] .ag-cr-body{margin:0;padding:8px 10px;max-height:280px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:inherit;font-size:11.8px;line-height:1.5;tab-size:2}` +
      `[${CODE_RUN_OUT_ATTR}="true"][data-collapsed="true"] .ag-cr-body{display:none}` +
      `[${CODE_RUN_OUT_ATTR}="true"] .ag-cr-stderr{color:#ef4444}` +
      `[${CODE_RUN_OUT_ATTR}="true"] .ag-cr-note{color:var(--muted-foreground,rgba(160,160,160,.9));font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:11.5px}` +
      `#${CODE_RUN_MENU_ID}{position:fixed;left:0;top:0;z-index:2147482615;min-width:220px;max-width:290px;padding:4px;border-radius:10px;border:1px solid var(--border,rgba(128,128,128,.28));background:var(--popover,var(--card,#1e1f22));color:var(--foreground,#e6e6e6);box-shadow:0 8px 24px rgba(0,0,0,.28);backdrop-filter:blur(12px);user-select:none}` +
      `#${CODE_RUN_MENU_ID} .ag-cr-mitem{display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;padding:7px 9px;border:0;border-radius:7px;background:transparent;color:inherit;text-align:left;cursor:pointer}` +
      `#${CODE_RUN_MENU_ID} .ag-cr-mitem:hover{background:var(--secondary,rgba(128,128,128,.18))}` +
      `#${CODE_RUN_MENU_ID} .ag-cr-mt{font-size:12.5px;font-weight:500;line-height:1.35}` +
      `#${CODE_RUN_MENU_ID} .ag-cr-md{font-size:11px;line-height:1.35;color:var(--muted-foreground,rgba(160,160,160,.88))}`;
    document.head.appendChild(s);
  }

  function formatDisplayCwd(cwd) {
    const raw = String(cwd || '').trim();
    if (!raw) return '';
    return raw.replace(/^\/Users\/[^/]+(?=\/|$)/, '~');
  }

  function formatDurationShort(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1000) return `${Math.round(n)}ms`;
    if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
    const mins = Math.floor(n / 60000);
    const secs = Math.round((n % 60000) / 1000);
    return `${mins}m${secs}s`;
  }

  function readWorkspaceUriHintFromLocation() {
    try {
      const sp = new URLSearchParams(location.search || '');
      return String(sp.get('workspaceUri') || sp.get('workspace') || '').trim();
    } catch {
      return '';
    }
  }

  function normalizeCodeLangToken(raw) {
    if (typeof raw !== 'string') return '';
    const cleaned = raw.trim().toLowerCase().replace(/^language-|^lang-/, '').trim();
    if (!cleaned || cleaned.length > 24) return '';
    return cleaned;
  }

  function extractLangFromClassName(cls) {
    if (typeof cls !== 'string' || !cls) return '';
    const m = cls.match(/(?:^|\s)(?:language|lang)-([a-z0-9_+-]+)(?:\s|$)/i);
    return m ? normalizeCodeLangToken(m[1]) : '';
  }

  /**
   * Read `{ language, code }` directly from React Fiber props when available.
   * Covers Antigravity 2.0's `Hqc` header (`language`, `codeSnippet`) and `Eqc` (`languageId`, `code`),
   * ensuring 100% full snippet accuracy even for virtualized long code blocks.
   */
  function readCodeMetaFromReactFiber(node) {
    if (!node || typeof node !== 'object') return { language: '', code: null };
    let key = null;
    try {
      key = Object.keys(node).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    } catch {}
    if (!key) return { language: '', code: null };
    let fiber = node[key];
    let language = '';
    let code = null;
    for (let depth = 0; fiber && depth < 14; depth += 1, fiber = fiber.return) {
      const p = fiber.memoizedProps;
      if (!p || typeof p !== 'object') continue;
      if (!language) {
        for (const cand of [p.language, p.languageId, p.lang, p.codeLanguage]) {
          const norm = normalizeCodeLangToken(cand);
          if (norm) { language = norm; break; }
        }
      }
      if (!language) {
        const fromCls = extractLangFromClassName(p.className);
        if (fromCls) language = fromCls;
      }
      if (!language && Array.isArray(p.node?.properties?.className)) {
        for (const item of p.node.properties.className) {
          const norm = extractLangFromClassName(String(item || ''));
          if (norm) { language = norm; break; }
        }
      }
      if (code === null) {
        if (typeof p.codeSnippet === 'string') code = p.codeSnippet;
        else if (typeof p.code === 'string') code = p.code;
      }
      if (language && code !== null) break;
    }
    return { language, code };
  }

  function isCopyButtonElement(btn) {
    if (!btn || btn.nodeType !== 1 || btn.tagName !== 'BUTTON') return false;
    if (btn.getAttribute?.(CODE_RUN_BTN_ATTR) === 'true') return false;
    if (btn.closest?.('[data-testid="cascade-system-message-toolbar"]')) return false;
    const aria = String(btn.getAttribute?.('aria-label') || '').trim();
    const title = String(btn.getAttribute?.('title') || '').trim();
    const txt = String(btn.textContent || '').trim();
    const labelRe = /^(?:copy(?:\s+(?:code|command|to\s+clipboard))?|copied!?|复制(?:代码|命令|到剪贴板)?|已复制!?)$/i;
    return labelRe.test(aria) || labelRe.test(title) || labelRe.test(txt);
  }

  function isHostCodeBlockTarget(elNode) {
    if (!elNode || elNode.nodeType !== 1) return false;
    if (elNode.tagName === 'PRE') return true;
    return elNode.classList ? elNode.classList.contains('code-block') : /\bcode-block\b/.test(String(elNode.className || ''));
  }

  function countCodeBlockTargetsInside(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return 0;
    const all = Array.from(container.querySelectorAll('pre, .code-block'));
    let count = 0;
    for (const n of all) {
      if (n.closest?.(`[${CODE_RUN_OUT_ATTR}]`)) continue;
      // Do not double-count nested <pre> inside .code-block or vice versa
      const anc = n.parentElement?.closest?.('pre, .code-block');
      if (anc && container.contains?.(anc)) continue;
      count += 1;
    }
    return count;
  }

  function findCodeBlockWrapper(targetEl) {
    if (!targetEl || !targetEl.parentElement) return targetEl;
    // Check if targetEl itself already wraps header + copy button (e.g. <div class="code-block">card</div>)
    const selfButtons = Array.from(targetEl.querySelectorAll?.('button') || []);
    if (selfButtons.some((b) => isCopyButtonElement(b))) {
      return targetEl;
    }
    let cur = targetEl.parentElement;
    let fallbackWrapper = null;
    for (let depth = 0; cur && depth < 4; depth += 1, cur = cur.parentElement) {
      const tag = cur.tagName;
      if (!tag || tag === 'BODY' || tag === 'HTML' || tag === 'MAIN' || tag === 'SECTION' || tag === 'ARTICLE') break;
      if (cur.matches?.('[data-testid="cascade-system-message-toolbar"]')) break;
      if (cur.querySelector?.('[data-testid="cascade-system-message-toolbar"]')) break;
      if (countCodeBlockTargetsInside(cur) > 1) break;
      const buttons = Array.from(cur.querySelectorAll?.('button') || []);
      const hasCopy = buttons.some((b) => !targetEl.contains?.(b) && isCopyButtonElement(b));
      if (hasCopy) return cur;
      const cls = String(cur.className || '');
      if (/\b(?:code-block|codeblock|not-prose|rounded-xl)\b/i.test(cls) || cur.getAttribute?.('data-language') || cur.getAttribute?.('data-lang')) {
        fallbackWrapper = fallbackWrapper || cur;
      }
    }
    if (fallbackWrapper) return fallbackWrapper;
    return targetEl.parentElement && countCodeBlockTargetsInside(targetEl.parentElement) === 1
      ? targetEl.parentElement
      : targetEl;
  }

  function findCopyButtonInWrapper(wrapperEl, targetEl) {
    if (!wrapperEl || typeof wrapperEl.querySelectorAll !== 'function') return null;
    const buttons = wrapperEl.querySelectorAll('button');
    for (const btn of buttons) {
      if (!btn || btn.closest?.(`[${CODE_RUN_OUT_ATTR}]`)) continue;
      if (targetEl && targetEl !== wrapperEl && targetEl.contains?.(btn)) continue;
      if (isCopyButtonElement(btn)) return btn;
    }
    return null;
  }

  function detectCodeBlockLanguage(targetEl, wrapperEl) {
    const codeEl = targetEl.querySelector?.('code') || null;
    const copyBtn = findCopyButtonInWrapper(wrapperEl, targetEl);

    // 1. Explicit data attributes
    for (const elNode of [codeEl, targetEl, wrapperEl]) {
      if (!elNode || typeof elNode.getAttribute !== 'function') continue;
      for (const attr of ['data-language', 'data-lang', 'data-code-language']) {
        const norm = normalizeCodeLangToken(elNode.getAttribute(attr));
        if (norm) return norm;
      }
    }
    // 2. Class name `language-xxx` / `lang-xxx`
    for (const elNode of [codeEl, targetEl, wrapperEl]) {
      if (!elNode) continue;
      const norm = extractLangFromClassName(String(elNode.className || ''));
      if (norm) return norm;
    }
    // 3. React Fiber props on copyBtn (inside Hqc header), targetEl (Eqc CodeBlock), codeEl, wrapperEl
    for (const elNode of [copyBtn, targetEl, codeEl, wrapperEl]) {
      const meta = readCodeMetaFromReactFiber(elNode);
      if (meta.language) return meta.language;
    }
    // 4. Short header label sibling inside the code-block wrapper (outside targetEl)
    if (wrapperEl && typeof wrapperEl.querySelectorAll === 'function') {
      const candidates = wrapperEl.querySelectorAll('span, div, p, label');
      for (const node of candidates) {
        if (!node) continue;
        if (targetEl && targetEl !== wrapperEl && (targetEl.contains?.(node) || node.contains?.(targetEl))) continue;
        if (node.closest?.(`[${CODE_RUN_OUT_ATTR}]`) || node.closest?.('button') || node.closest?.('pre')) continue;
        if (node.children && node.children.length > 0) continue;
        const norm = normalizeCodeLangToken(node.textContent || '');
        if (!norm) continue;
        if (CODE_RUN_SHELL_LANGS.has(norm) || CODE_RUN_NON_SHELL_LANGS.has(norm)) {
          return norm;
        }
      }
    }
    return '';
  }

  function isShellLanguage(lang) {
    const norm = normalizeCodeLangToken(lang);
    return Boolean(norm && CODE_RUN_SHELL_LANGS.has(norm));
  }

  function extractCodeBlockText(targetEl, wrapperEl) {
    if (!targetEl) return '';
    // 1. Prefer exact snippet from React Fiber (`Hqc.codeSnippet` / `Eqc.code`) so virtualized
    //    or syntax-highlighted multi-div blocks always yield 100% lossless script text
    const copyBtn = findCopyButtonInWrapper(wrapperEl || findCodeBlockWrapper(targetEl), targetEl);
    for (const elNode of [copyBtn, targetEl, wrapperEl]) {
      const meta = readCodeMetaFromReactFiber(elNode);
      if (typeof meta.code === 'string' && meta.code.trim()) {
        return meta.code.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
      }
    }

    // 2. Fallback DOM text extraction (supports both <pre><code> and div.code-block line rows)
    const root = targetEl.querySelector?.('code') || targetEl;
    const isIgnoredNode = (elNode) => {
      if (!elNode || elNode.nodeType !== 1) return false;
      if (elNode.getAttribute?.(CODE_RUN_BTN_ATTR) === 'true' || elNode.getAttribute?.(CODE_RUN_OUT_ATTR) === 'true') {
        return true;
      }
      if (elNode.tagName === 'BUTTON') return true;
      const cls = String(elNode.className || '');
      if (/\b(?:linenumber|line-number|react-syntax-highlighter-line-number|gutter)\b/i.test(cls)) return true;
      if (elNode.getAttribute?.('aria-hidden') === 'true' && /^\s*\d+\s*$/.test(String(elNode.textContent || ''))) {
        return true;
      }
      return false;
    };

    const parts = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        parts.push(node.nodeValue || '');
        return;
      }
      if (node.nodeType !== 1) return;
      if (isIgnoredNode(node)) return;
      const children = node.childNodes || [];
      for (let i = 0; i < children.length; i += 1) {
        walk(children[i]);
      }
      // Preserve line breaks between flex/block line rows inside div.code-block
      if (node !== root && node.tagName === 'DIV' && children.length > 0 && node.nextSibling) {
        const last = parts[parts.length - 1] || '';
        if (!last.endsWith('\n')) parts.push('\n');
      }
    };
    walk(root);
    return parts.join('').replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
  }

  function closeCodeRunMenu() {
    cr.menuAnchor = null;
    if (cr.menuEl) cr.menuEl.hidden = true;
  }

  function ensureCodeRunMenuEl() {
    if (cr.menuEl && cr.menuEl.isConnected !== false) return cr.menuEl;
    const root = document.body || document.documentElement;
    if (!root) return null;
    const elNode = document.getElementById?.(CODE_RUN_MENU_ID) || document.createElement('div');
    elNode.id = CODE_RUN_MENU_ID;
    elNode.setAttribute('role', 'menu');
    elNode.setAttribute('translate', 'no');
    elNode.hidden = true;
    if (!elNode.parentNode) root.appendChild(elNode);
    cr.menuEl = elNode;
    return elNode;
  }

  function placeCodeRunMenu(anchor, box) {
    const r = anchor?.getBoundingClientRect?.();
    if (!r || (!r.width && !r.height)) return;
    const vw = (typeof window !== 'undefined' && window.innerWidth) || 1280;
    const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
    const w = 248;
    const h = 104;
    const left = Math.max(8, Math.min(vw - 8 - w, r.right - w));
    const top = r.bottom + 6 + h <= vh ? r.bottom + 6 : Math.max(8, r.top - h - 6);
    box.style.left = `${Math.round(left)}px`;
    box.style.top = `${Math.round(top)}px`;
  }

  function openCodeRunMenu(record) {
    if (state.disposed || !record || !record.btn) return;
    const menu = ensureCodeRunMenuEl();
    if (!menu) return;
    const items = [
      { mode: 'inline', title: t('codeRun.menuInlineTitle'), desc: t('codeRun.menuInlineDesc') },
      { mode: 'terminal', title: t('codeRun.menuTerminalTitle'), desc: t('codeRun.menuTerminalDesc') }
    ];
    menu.replaceChildren();
    for (const item of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ag-cr-mitem';
      b.setAttribute('role', 'menuitem');
      b.setAttribute('data-run-mode', item.mode);
      b.setAttribute('translate', 'no');
      const mt = document.createElement('span');
      mt.className = 'ag-cr-mt';
      mt.textContent = item.title;
      const md = document.createElement('span');
      md.className = 'ag-cr-md';
      md.textContent = item.desc;
      b.appendChild(mt);
      b.appendChild(md);
      b.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); });
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeCodeRunMenu();
        void executeCodeBlockRecord(record, item.mode);
      });
      menu.appendChild(b);
    }
    cr.menuAnchor = record.btn;
    menu.hidden = false;
    placeCodeRunMenu(record.btn, menu);
  }

  async function prefetchConversationCwd(cascadeId) {
    if (state.disposed || typeof window?.contextMeterAPI?.resolveCodeBlockCwd !== 'function') return null;
    const key = cascadeId || '';
    const cached = cr.cwdCache.get(key);
    if (cached && Date.now() - cached.ts < 15000) return cached;
    if (cr.cwdInFlight.has(key)) return cr.cwdInFlight.get(key);
    const promise = (async () => {
      try {
        const res = await window.contextMeterAPI.resolveCodeBlockCwd({
          cascadeId: cascadeId || null,
          workspaceUriHint: readWorkspaceUriHintFromLocation()
        });
        if (res && res.ok && res.cwd) {
          const val = { cwd: res.cwd, cwdSource: res.cwdSource || 'home', ts: Date.now() };
          cr.cwdCache.set(key, val);
          return val;
        }
      } catch {} finally {
        cr.cwdInFlight.delete(key);
      }
      return null;
    })();
    cr.cwdInFlight.set(key, promise);
    return promise;
  }

  function updateCodeRunButtonVisual(record) {
    if (!record || !record.btn) return;
    const running = record.status === 'running';
    const labelText = running ? t('codeRun.stop') : t('codeRun.run');
    const visualKey = `${running ? '1' : '0'}|${labelText}`;
    if (record.renderedVisualKey !== visualKey) {
      record.renderedVisualKey = visualKey;
      record.btn.setAttribute('data-running', running ? 'true' : 'false');
      record.btn.innerHTML = `${running ? CODE_RUN_STOP_SVG : CODE_RUN_PLAY_SVG}<span>${labelText}</span>`;
    }
    const cachedCwd = cr.cwdCache.get(route() || '')?.cwd || record.cwd || '';
    const cwdHint = cachedCwd ? formatDisplayCwd(cachedCwd) : '';
    const tip = running
      ? t('codeRun.tipStop')
      : (cwdHint ? t('codeRun.tipRunWithCwd', { cwd: cwdHint }) : t('codeRun.tipRun'));
    if (record.renderedTip !== tip) {
      record.renderedTip = tip;
      record.btn.setAttribute('title', tip);
      record.btn.setAttribute('aria-label', tip);
    }
  }

  function ensureOutputDrawer(record) {
    if (record.outEl && record.outEl.isConnected !== false) return record.outEl;
    const out = document.createElement('div');
    out.setAttribute(CODE_RUN_OUT_ATTR, 'true');
    out.setAttribute('translate', 'no');
    out.setAttribute('data-state', 'idle');
    out.setAttribute('data-collapsed', 'false');

    const bar = document.createElement('div');
    bar.className = 'ag-cr-bar';

    const meta = document.createElement('div');
    meta.className = 'ag-cr-meta';
    const dot = document.createElement('span');
    dot.className = 'ag-cr-dot';
    const statusEl = document.createElement('span');
    statusEl.className = 'ag-cr-status';
    const cwdEl = document.createElement('span');
    cwdEl.className = 'ag-cr-cwd';
    meta.appendChild(dot);
    meta.appendChild(statusEl);
    meta.appendChild(cwdEl);

    const actions = document.createElement('div');
    actions.className = 'ag-cr-actions';

    const mkAct = (label, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ag-cr-act';
      b.setAttribute('translate', 'no');
      b.textContent = label;
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick(b);
      });
      return b;
    };

    const btnRerun = mkAct(t('codeRun.rerun'), () => {
      if (record.status === 'running') {
        void stopCodeBlockRecord(record);
      } else {
        void executeCodeBlockRecord(record, 'auto');
      }
    });
    const btnCopyOut = mkAct(t('codeRun.copyOutput'), (b) => {
      const text = record.outputText || '';
      if (!text) return;
      try {
        navigator?.clipboard?.writeText?.(text);
        b.textContent = t('codeRun.copiedOutput');
        setTimeout(() => {
          if (b.isConnected !== false) b.textContent = t('codeRun.copyOutput');
        }, 1200);
      } catch {}
    });
    const btnToggle = mkAct(t('codeRun.collapse'), (b) => {
      const next = out.getAttribute('data-collapsed') !== 'true';
      out.setAttribute('data-collapsed', next ? 'true' : 'false');
      b.textContent = next ? t('codeRun.expand') : t('codeRun.collapse');
    });
    const btnClose = mkAct('✕', () => {
      if (record.status === 'running') void stopCodeBlockRecord(record);
      out.remove();
      record.outEl = null;
      record.bodyEl = null;
      record.statusEl = null;
      record.cwdEl = null;
      record.btnRerun = null;
      record.btnToggle = null;
    });

    actions.appendChild(btnRerun);
    actions.appendChild(btnCopyOut);
    actions.appendChild(btnToggle);
    actions.appendChild(btnClose);

    bar.appendChild(meta);
    bar.appendChild(actions);

    const body = document.createElement('pre');
    body.className = 'ag-cr-body';
    body.setAttribute('translate', 'no');

    out.appendChild(bar);
    out.appendChild(body);

    const anchorWrapper = record.wrapperEl && record.wrapperEl.tagName !== 'PRE' ? record.wrapperEl : null;
    if (anchorWrapper) {
      anchorWrapper.appendChild(out);
    } else {
      out.setAttribute('data-standalone', 'true');
      record.targetEl.parentElement?.insertBefore?.(out, record.targetEl.nextSibling || null);
    }

    record.outEl = out;
    record.bodyEl = body;
    record.statusEl = statusEl;
    record.cwdEl = cwdEl;
    record.btnRerun = btnRerun;
    record.btnToggle = btnToggle;
    return out;
  }

  function setOutputDrawerStatus(record, stateName, statusText, cwd) {
    const out = ensureOutputDrawer(record);
    out.setAttribute('data-state', stateName);
    if (record.statusEl) record.statusEl.textContent = statusText;
    if (record.cwdEl && cwd) {
      record.cwdEl.textContent = formatDisplayCwd(cwd);
      record.cwdEl.setAttribute('title', cwd);
    }
    if (record.btnRerun) {
      record.btnRerun.textContent = stateName === 'running' ? t('codeRun.stop') : t('codeRun.rerun');
    }
  }

  function appendOutputChunk(record, stream, text, isNote = false) {
    if (!text) return;
    ensureOutputDrawer(record);
    const body = record.bodyEl;
    if (!body) return;
    const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 28;
    const span = document.createElement('span');
    if (isNote) span.className = 'ag-cr-note';
    else if (stream === 'stderr') span.className = 'ag-cr-stderr';
    span.textContent = text;
    body.appendChild(span);
    if (!isNote) record.outputText = (record.outputText || '') + text;
    if (atBottom) {
      try { body.scrollTop = body.scrollHeight; } catch {}
    }
  }

  async function stopCodeBlockRecord(record) {
    if (!record || !record.runId) return { ok: true };
    if (typeof window?.contextMeterAPI?.stopCodeBlockRun !== 'function') return { ok: false };
    try {
      return await window.contextMeterAPI.stopCodeBlockRun(record.runId);
    } catch {
      return { ok: false };
    }
  }

  async function executeCodeBlockRecord(record, mode = 'auto') {
    if (state.disposed || !record || !record.targetEl) return { ok: false, error: 'disposed' };
    if (typeof window?.contextMeterAPI?.runCodeBlock !== 'function') {
      return { ok: false, error: 'runCodeBlock API unavailable' };
    }

    if (record.status === 'running' && record.runId) {
      await stopCodeBlockRecord(record);
    }

    const command = extractCodeBlockText(record.targetEl, record.wrapperEl);
    if (!command.trim()) {
      return { ok: false, error: t('codeRun.emptyCommand') };
    }

    const cascadeId = route() || null;
    const out = ensureOutputDrawer(record);
    out.setAttribute('data-collapsed', 'false');
    if (record.btnToggle) record.btnToggle.textContent = t('codeRun.collapse');
    if (record.bodyEl) record.bodyEl.replaceChildren();
    record.outputText = '';
    record.status = 'running';
    updateCodeRunButtonVisual(record);
    setOutputDrawerStatus(record, 'running', t('codeRun.running'), record.cwd || cr.cwdCache.get(cascadeId || '')?.cwd || '');

    try {
      const res = await window.contextMeterAPI.runCodeBlock({
        command,
        cascadeId,
        workspaceUriHint: readWorkspaceUriHintFromLocation(),
        mode
      });
      if (!res || !res.ok) {
        record.status = 'fail';
        record.runId = null;
        updateCodeRunButtonVisual(record);
        setOutputDrawerStatus(record, 'fail', t('codeRun.failedStart'), res?.cwd || record.cwd || '');
        appendOutputChunk(record, 'stderr', String(res?.error || t('msg.unknownErr')));
        return res || { ok: false };
      }

      record.cwd = res.cwd || record.cwd || '';
      if (record.cwd) {
        cr.cwdCache.set(cascadeId || '', { cwd: record.cwd, cwdSource: res.cwdSource || 'home', ts: Date.now() });
      }

      if (res.mode === 'terminal') {
        record.status = 'terminal';
        record.runId = null;
        updateCodeRunButtonVisual(record);
        setOutputDrawerStatus(record, 'terminal', t('codeRun.launchedTerminal'), record.cwd);
        const note = res.autoTerminalReason || t('codeRun.launchedTerminalNote');
        appendOutputChunk(record, 'stdout', note, true);
        return res;
      }

      record.runId = res.runId;
      cr.runs.set(res.runId, record);
      setOutputDrawerStatus(record, 'running', t('codeRun.running'), record.cwd);
      updateCodeRunButtonVisual(record);
      return res;
    } catch (err) {
      record.status = 'fail';
      record.runId = null;
      updateCodeRunButtonVisual(record);
      setOutputDrawerStatus(record, 'fail', t('codeRun.failedStart'), record.cwd || '');
      appendOutputChunk(record, 'stderr', String(err?.message || err || t('msg.unknownErr')));
      return { ok: false, error: err?.message || String(err) };
    }
  }

  function handleCodeBlockRunEvent(evData) {
    if (state.disposed || !evData || !evData.runId) return;
    const record = cr.runs.get(evData.runId);
    if (!record) return;
    if (evData.type === 'chunk') {
      appendOutputChunk(record, evData.stream === 'stderr' ? 'stderr' : 'stdout', evData.text || '');
      return;
    }
    if (evData.type === 'exit') {
      cr.runs.delete(evData.runId);
      if (record.runId === evData.runId) record.runId = null;
      const dur = formatDurationShort(evData.durationMs);
      const durSuffix = dur ? ` · ${dur}` : '';
      if (evData.error) {
        record.status = 'fail';
        setOutputDrawerStatus(record, 'fail', `${t('codeRun.failedStart')}${durSuffix}`, record.cwd);
        appendOutputChunk(record, 'stderr', `\n${evData.error}`);
      } else if (evData.stopped) {
        record.status = 'stopped';
        setOutputDrawerStatus(record, 'stopped', `${t('codeRun.stopped')}${durSuffix}`, record.cwd);
      } else if (evData.timedOut) {
        record.status = 'fail';
        setOutputDrawerStatus(record, 'fail', `${t('codeRun.timedOut')}${durSuffix}`, record.cwd);
      } else if (evData.exitCode === 0) {
        record.status = 'ok';
        setOutputDrawerStatus(record, 'ok', `${t('codeRun.exitOk')}${durSuffix}`, record.cwd);
        if (!record.outputText) {
          appendOutputChunk(record, 'stdout', t('codeRun.noOutput'), true);
        }
      } else {
        record.status = 'fail';
        setOutputDrawerStatus(
          record,
          'fail',
          `${t('codeRun.exitFail', { code: evData.exitCode ?? evData.signal ?? '?' })}${durSuffix}`,
          record.cwd
        );
      }
      updateCodeRunButtonVisual(record);
    }
  }

  function mountRunButtonForCodeBlock(targetEl, wrapperEl) {
    const copyBtn = findCopyButtonInWrapper(wrapperEl, targetEl);

    const existingRecord = cr.blocks.get(targetEl);
    if (existingRecord && existingRecord.btn && existingRecord.btn.isConnected !== false) {
      existingRecord.wrapperEl = wrapperEl;
      updateCodeRunButtonVisual(existingRecord);
      return existingRecord;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute(CODE_RUN_BTN_ATTR, 'true');
    btn.setAttribute('translate', 'no');

    const record = existingRecord || {
      targetEl,
      wrapperEl,
      btn,
      outEl: null,
      bodyEl: null,
      statusEl: null,
      cwdEl: null,
      btnRerun: null,
      btnToggle: null,
      status: 'idle',
      runId: null,
      cwd: '',
      outputText: ''
    };
    record.wrapperEl = wrapperEl;
    record.btn = btn;
    record.renderedVisualKey = '';
    record.renderedTip = '';

    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    btn.addEventListener('mousedown', (e) => e.stopPropagation());
    btn.addEventListener('mouseenter', () => {
      void prefetchConversationCwd(route()).then((info) => {
        if (info && info.cwd && !state.disposed) {
          updateCodeRunButtonVisual(record);
        }
      });
    });
    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openCodeRunMenu(record);
    });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeCodeRunMenu();
      if (record.status === 'running') {
        void stopCodeBlockRecord(record);
      } else {
        void executeCodeBlockRecord(record, e?.shiftKey ? 'terminal' : 'auto');
      }
    });

    const copyIsAbsolute = Boolean(copyBtn && /\babsolute\b/.test(String(copyBtn.className || '')));
    if (copyBtn && copyBtn.parentElement && !copyIsAbsolute) {
      // Mount as the first item in the header right-side action group (before @ / Copy icons)
      const actionGroup = copyBtn.parentElement;
      const firstAction = actionGroup.firstChild || copyBtn;
      actionGroup.insertBefore(btn, firstAction);
    } else if (copyBtn && copyBtn.parentElement && copyIsAbsolute) {
      btn.setAttribute('data-floating', 'true');
      copyBtn.parentElement.insertBefore(btn, copyBtn);
    } else {
      const hostBox = wrapperEl || targetEl;
      if (hostBox && hostBox.style && (!hostBox.style.position || hostBox.style.position === 'static')) {
        hostBox.style.position = 'relative';
      }
      btn.setAttribute('data-floating', 'bare');
      hostBox.insertBefore(btn, hostBox.firstChild || null);
    }

    if (wrapperEl && typeof wrapperEl.setAttribute === 'function') {
      wrapperEl.setAttribute(CODE_RUN_WRAP_ATTR, 'true');
    }
    cr.blocks.set(targetEl, record);
    updateCodeRunButtonVisual(record);
    return record;
  }

  function syncCodeBlockRunButtons() {
    if (state.disposed || typeof document?.querySelectorAll !== 'function') return 0;
    const isRemote = typeof getRemoteSshMeta === 'function' && Boolean(getRemoteSshMeta());
    if (isRemote || typeof window?.contextMeterAPI?.runCodeBlock !== 'function') {
      for (const btn of document.querySelectorAll(`button[${CODE_RUN_BTN_ATTR}="true"]`)) btn.remove?.();
      for (const out of document.querySelectorAll(`[${CODE_RUN_OUT_ATTR}="true"]`)) out.remove?.();
      closeCodeRunMenu();
      return 0;
    }

    ensureCodeBlockRunnerStyles();
    const targets = Array.from(document.querySelectorAll('.code-block, pre'));
    const seenWrappers = new Set();
    let mounted = 0;

    for (const targetEl of targets) {
      if (!targetEl || !isHostCodeBlockTarget(targetEl)) continue;
      if (targetEl.closest?.(CODE_RUN_EXCLUDED_SEL)) continue;
      // Skip nested <pre> inside .code-block or nested .code-block inside another target
      const nestedAnc = targetEl.parentElement?.closest?.('.code-block, pre');
      if (nestedAnc) continue;

      const wrapperEl = findCodeBlockWrapper(targetEl);
      if (wrapperEl && seenWrappers.has(wrapperEl)) continue;

      const lang = detectCodeBlockLanguage(targetEl, wrapperEl);
      if (!isShellLanguage(lang)) {
        const prev = cr.blocks.get(targetEl);
        if (prev?.btn) prev.btn.remove?.();
        continue;
      }
      const cmdText = extractCodeBlockText(targetEl, wrapperEl);
      if (!cmdText.trim()) continue;

      if (wrapperEl) seenWrappers.add(wrapperEl);
      mountRunButtonForCodeBlock(targetEl, wrapperEl);
      mounted += 1;
    }

    return mounted;
  }

  function scheduleCodeBlockRunSync(delay = 80) {
    if (state.disposed || cr.scanTimer) return;
    cr.scanTimer = setTimeout(() => {
      cr.scanTimer = null;
      syncCodeBlockRunButtons();
    }, delay);
  }

  function onCodeRunDocEvent(e) {
    if (e?.type === 'keydown' && e.key !== 'Escape') return;
    if (e?.type === 'keydown' || e?.type === 'scroll') {
      closeCodeRunMenu();
      return;
    }
    if (cr.menuEl && !cr.menuEl.hidden && !cr.menuEl.contains?.(e?.target) && !cr.menuAnchor?.contains?.(e?.target)) {
      closeCodeRunMenu();
    }
  }

  function initCodeBlockRunner() {
    if (state.disposed || typeof document === 'undefined') return;
    if (!cr.docBound) {
      cr.docBound = true;
      document.addEventListener?.('click', onCodeRunDocEvent, true);
      document.addEventListener?.('keydown', onCodeRunDocEvent, true);
      window.addEventListener?.('scroll', onCodeRunDocEvent, true);
    }
    if (!cr.unsubEvent && typeof window?.contextMeterAPI?.onCodeBlockRunEvent === 'function') {
      cr.unsubEvent = window.contextMeterAPI.onCodeBlockRunEvent(handleCodeBlockRunEvent);
    }
    if (!cr.observer && typeof MutationObserver === 'function' && (document.body || document.documentElement)) {
      cr.observer = new MutationObserver((mutations) => {
        if (Array.isArray(mutations) && mutations.length > 0) {
          let hasRelevant = false;
          for (let i = 0; i < mutations.length; i += 1) {
            const target = mutations[i]?.target;
            if (!target || target.nodeType !== 1) {
              hasRelevant = true;
              break;
            }
            if (
              target.closest?.(
                `[${CODE_RUN_BTN_ATTR}],[${CODE_RUN_OUT_ATTR}],#${CODE_RUN_MENU_ID},[data-hakimi-file-menu="true"],#ag-context-meter,#ag-model-quota-host,#ag-accounts-host`
              )
            ) {
              continue;
            }
            hasRelevant = true;
            break;
          }
          if (!hasRelevant) return;
        }
        scheduleCodeBlockRunSync(90);
      });
      cr.observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true
      });
    }
    syncCodeBlockRunButtons();
  }

  function disposeCodeBlockRunner() {
    if (cr.scanTimer) { clearTimeout(cr.scanTimer); cr.scanTimer = null; }
    try { cr.observer?.disconnect?.(); } catch {}
    cr.observer = null;
    try { if (typeof cr.unsubEvent === 'function') cr.unsubEvent(); } catch {}
    cr.unsubEvent = null;
    if (cr.docBound) {
      cr.docBound = false;
      try {
        document.removeEventListener?.('click', onCodeRunDocEvent, true);
        document.removeEventListener?.('keydown', onCodeRunDocEvent, true);
        window.removeEventListener?.('scroll', onCodeRunDocEvent, true);
      } catch {}
    }
    for (const runId of Array.from(cr.runs.keys())) {
      try { void window?.contextMeterAPI?.stopCodeBlockRun?.(runId); } catch {}
    }
    cr.runs.clear();
    cr.cwdCache.clear();
    cr.cwdInFlight.clear();
    closeCodeRunMenu();
    try { cr.menuEl?.remove?.(); } catch {}
    cr.menuEl = null;
    try { document.getElementById?.(CODE_RUN_STYLE_ID)?.remove?.(); } catch {}
    try {
      for (const b of document.querySelectorAll?.(`button[${CODE_RUN_BTN_ATTR}="true"]`) || []) b.remove?.();
      for (const o of document.querySelectorAll?.(`[${CODE_RUN_OUT_ATTR}="true"]`) || []) o.remove?.();
    } catch {}
  }
