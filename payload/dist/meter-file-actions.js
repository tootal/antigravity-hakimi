'use strict';

/**
 * Local file-path parsing, macOS Open-With app discovery, Finder reveal,
 * external editor/terminal launch (with #L:C line/column jump), and
 * clipboard file copy for 哈基米.app.
 *
 * Strictly read-only / non-destructive local file interactions:
 * - Never modifies /Applications/Antigravity.app or injects prompts/hooks.
 * - Never spawns via shell (`shell: false` everywhere with explicit argv arrays).
 * - Never exposes raw executable paths to renderer; `appId` is always validated
 *   against server-side discovered apps.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');
const { spawn } = require('child_process');

const FORBIDDEN_PROTOCOL_RE =
  /^(?:https?|javascript|vbscript|data|mailto|tel|cmd|ms-msdt|powershell|file-exec|ftp|sftp|ssh|ws|wss):/i;

const MAC_DEFAULT_OPEN_BLOCKED_EXTS = new Set([
  '.app',
  '.command',
  '.pkg',
  '.mpkg',
  '.workflow',
  '.action',
  '.scpt',
  '.scptd',
  '.applescript',
]);

const STRIPPED_ELECTRON_ENV_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'ELECTRON_OZONE_PLATFORM_HINT',
  'NODE_OPTIONS',
  'DEV_URL',
];

const MAC_APP_CATALOG = [
  {
    id: 'vscode',
    label: 'VS Code',
    icon: 'vscode',
    kind: 'editor',
    re: /^Visual Studio Code\.app$/i,
    cli: 'Contents/Resources/app/bin/code',
    style: 'vscode',
  },
  {
    id: 'vscode-insiders',
    label: 'VS Code Insiders',
    icon: 'vscode',
    kind: 'editor',
    re: /^Visual Studio Code - Insiders\.app$/i,
    cli: 'Contents/Resources/app/bin/code',
    style: 'vscode',
  },
  {
    id: 'cursor',
    label: 'Cursor',
    icon: 'cursor',
    kind: 'editor',
    re: /^Cursor\.app$/i,
    cli: 'Contents/Resources/app/bin/cursor',
    style: 'vscode',
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    icon: 'windsurf',
    kind: 'editor',
    re: /^Windsurf\.app$/i,
    cli: 'Contents/Resources/app/bin/windsurf',
    style: 'vscode',
  },
  {
    id: 'trae',
    label: 'Trae',
    icon: 'editor',
    kind: 'editor',
    re: /^Trae\.app$/i,
    cli: ['Contents/Resources/app/bin/marscode', 'Contents/Resources/app/bin/trae'],
    style: 'vscode',
  },
  {
    id: 'zed',
    label: 'Zed',
    icon: 'zed',
    kind: 'editor',
    re: /^Zed\.app$/i,
    cli: 'Contents/MacOS/cli',
    style: 'zed',
  },
  {
    id: 'sublime',
    label: 'Sublime Text',
    icon: 'sublime',
    kind: 'editor',
    re: /^Sublime Text\.app$/i,
    cli: 'Contents/SharedSupport/bin/subl',
    style: 'sublime',
  },
  {
    id: 'xcode',
    label: 'Xcode',
    icon: 'editor',
    kind: 'editor',
    re: /^Xcode\.app$/i,
    cli: '',
    style: 'mac-app',
  },
  {
    id: 'idea',
    label: 'IntelliJ IDEA',
    icon: 'jetbrains',
    kind: 'editor',
    re: /^IntelliJ IDEA.*\.app$/i,
    cli: 'Contents/MacOS/idea',
    style: 'jetbrains',
  },
  {
    id: 'pycharm',
    label: 'PyCharm',
    icon: 'jetbrains',
    kind: 'editor',
    re: /^PyCharm.*\.app$/i,
    cli: 'Contents/MacOS/pycharm',
    style: 'jetbrains',
  },
  {
    id: 'webstorm',
    label: 'WebStorm',
    icon: 'jetbrains',
    kind: 'editor',
    re: /^WebStorm.*\.app$/i,
    cli: 'Contents/MacOS/webstorm',
    style: 'jetbrains',
  },
  {
    id: 'goland',
    label: 'GoLand',
    icon: 'jetbrains',
    kind: 'editor',
    re: /^GoLand.*\.app$/i,
    cli: 'Contents/MacOS/goland',
    style: 'jetbrains',
  },
  {
    id: 'clion',
    label: 'CLion',
    icon: 'jetbrains',
    kind: 'editor',
    re: /^CLion.*\.app$/i,
    cli: 'Contents/MacOS/clion',
    style: 'jetbrains',
  },
  {
    id: 'rider',
    label: 'Rider',
    icon: 'jetbrains',
    kind: 'editor',
    re: /^Rider.*\.app$/i,
    cli: 'Contents/MacOS/rider',
    style: 'jetbrains',
  },
  {
    id: 'phpstorm',
    label: 'PhpStorm',
    icon: 'jetbrains',
    kind: 'editor',
    re: /^PhpStorm.*\.app$/i,
    cli: 'Contents/MacOS/phpstorm',
    style: 'jetbrains',
  },
  {
    id: 'datagrip',
    label: 'DataGrip',
    icon: 'jetbrains',
    kind: 'editor',
    re: /^DataGrip.*\.app$/i,
    cli: 'Contents/MacOS/datagrip',
    style: 'jetbrains',
  },
  {
    id: 'android-studio',
    label: 'Android Studio',
    icon: 'jetbrains',
    kind: 'editor',
    re: /^Android Studio.*\.app$/i,
    cli: 'Contents/MacOS/studio',
    style: 'jetbrains',
  },
  {
    id: 'iterm',
    label: 'iTerm',
    icon: 'terminal',
    kind: 'terminal',
    re: /^iTerm\.app$/i,
    cli: '',
    style: 'terminal-mac',
  },
  {
    id: 'ghostty',
    label: 'Ghostty',
    icon: 'terminal',
    kind: 'terminal',
    re: /^Ghostty\.app$/i,
    cli: '',
    style: 'terminal-mac',
  },
  {
    id: 'warp',
    label: 'Warp',
    icon: 'terminal',
    kind: 'terminal',
    re: /^Warp\.app$/i,
    cli: '',
    style: 'terminal-mac',
  },
  {
    id: 'wezterm',
    label: 'WezTerm',
    icon: 'terminal',
    kind: 'terminal',
    re: /^WezTerm\.app$/i,
    cli: '',
    style: 'terminal-mac',
  },
  {
    id: 'kitty',
    label: 'Kitty',
    icon: 'terminal',
    kind: 'terminal',
    re: /^kitty\.app$/i,
    cli: '',
    style: 'terminal-mac',
  },
  {
    id: 'alacritty',
    label: 'Alacritty',
    icon: 'terminal',
    kind: 'terminal',
    re: /^Alacritty\.app$/i,
    cli: '',
    style: 'terminal-mac',
  },
];

function cleanGuiEnv(baseEnv = process.env) {
  const out = { ...(baseEnv || {}) };
  for (const key of STRIPPED_ELECTRON_ENV_KEYS) {
    delete out[key];
  }
  return out;
}

function toPositiveInt(val) {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Parse hash anchor formats like:
 * - #L42
 * - #L42-L58
 * - #L42C5 / #L42:5 / #L42C5-L58C10
 * - #42 / #42:5
 */
function parseHashLineAnchor(rawHash) {
  const h = String(rawHash || '').replace(/^#/, '').trim();
  if (!h) return { line: null, column: null };
  let m = h.match(/^L(\d+)(?:(?:C|:)(\d+))?(?:-L?\d+(?:(?:C|:)\d+)?)?$/i);
  if (m) {
    return { line: toPositiveInt(m[1]), column: toPositiveInt(m[2]) };
  }
  m = h.match(/^(\d+)(?::(\d+))?(?:-\d+(?::\d+)?)?$/);
  if (m) {
    return { line: toPositiveInt(m[1]), column: toPositiveInt(m[2]) };
  }
  return { line: null, column: null };
}

/**
 * Split trailing `:line`, `:line:col`, `:line-endLine`, or `:line:col-endLine:endCol` suffix.
 */
function splitColonLineSuffix(input) {
  const str = String(input || '');
  const m = str.match(/^(.*?):(\d+)(?::(\d+))?(?:-\d+(?::\d+)?)?$/);
  if (!m || !m[1]) {
    return { pathText: str, line: null, column: null };
  }
  return {
    pathText: m[1],
    line: toPositiveInt(m[2]),
    column: toPositiveInt(m[3]),
  };
}

function isRelativeInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (/^file:\/\//i.test(s)) return false;
  if (s === '~' || s.startsWith('~/')) return false;
  if (s.startsWith('/')) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return false;
  return true;
}

/**
 * Parse a `file://` URI, absolute path, `~/...` path, or workspace-relative path
 * into a safe normalized absolute path + optional `{ line, column }` anchor.
 */
function parseFileTarget(rawInput, options = {}) {
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();
  const cwd = typeof options.cwd === 'string' ? options.cwd.trim() : '';
  const fsImpl = options.fs || fs;
  const raw = String(rawInput || '').trim();

  if (!raw || raw.length > 2048 || /[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, reason: 'invalid_input', localPath: '', line: null, column: null };
  }

  if (FORBIDDEN_PROTOCOL_RE.test(raw)) {
    return { ok: false, reason: 'unsupported_protocol', localPath: '', line: null, column: null };
  }

  let candidate = raw;
  let hadFileProtocol = false;
  let hashAnchor = { line: null, column: null };

  if (/^file:\/\//i.test(candidate)) {
    hadFileProtocol = true;
    let parsedUrl;
    try {
      parsedUrl = new URL(candidate);
    } catch {
      return { ok: false, reason: 'invalid_file_uri', localPath: '', line: null, column: null };
    }
    if (parsedUrl.protocol !== 'file:') {
      return { ok: false, reason: 'unsupported_protocol', localPath: '', line: null, column: null };
    }
    const host = (parsedUrl.hostname || '').toLowerCase();
    if (host && host !== 'localhost' && host !== '127.0.0.1') {
      return { ok: false, reason: 'remote_file_host', localPath: '', line: null, column: null };
    }
    hashAnchor = parseHashLineAnchor(parsedUrl.hash);
    const cleanUrl = new URL(parsedUrl.href);
    cleanUrl.hash = '';
    cleanUrl.search = '';
    try {
      candidate = fileURLToPath(cleanUrl);
    } catch {
      try {
        candidate = decodeURIComponent(cleanUrl.pathname || '');
      } catch {
        candidate = (cleanUrl.pathname || '').replace(/%20/g, ' ');
      }
    }
  } else {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
      return { ok: false, reason: 'unsupported_protocol', localPath: '', line: null, column: null };
    }
    const hashIdx = candidate.indexOf('#');
    if (hashIdx >= 0) {
      hashAnchor = parseHashLineAnchor(candidate.slice(hashIdx));
      candidate = candidate.slice(0, hashIdx);
    }
    const queryIdx = candidate.indexOf('?');
    if (queryIdx >= 0) {
      candidate = candidate.slice(0, queryIdx);
    }
    if (/%[0-9a-fA-F]{2}/.test(candidate)) {
      try {
        candidate = decodeURIComponent(candidate);
      } catch {
        candidate = candidate.replace(/%20/g, ' ');
      }
    }
  }

  if (!candidate || /[\x00-\x1f\x7f]/.test(candidate)) {
    return { ok: false, reason: 'invalid_input', localPath: '', line: null, column: null };
  }

  const expandPath = (p) => {
    if (p === '~') return path.resolve(homeDir);
    if (p.startsWith('~/')) return path.resolve(path.join(homeDir, p.slice(2)));
    if (path.isAbsolute(p)) return path.resolve(p);
    if (cwd && path.isAbsolute(cwd)) return path.resolve(cwd, p);
    return '';
  };

  // Preserve literal POSIX filenames that happen to end with `:digits` if they exist on disk.
  const colonSplit = hashAnchor.line === null
    ? splitColonLineSuffix(candidate)
    : { pathText: candidate, line: null, column: null };

  let resolvedPath = '';
  let line = hashAnchor.line;
  let column = hashAnchor.column;

  if (platform !== 'win32' && colonSplit.line !== null) {
    const literalCandidate = expandPath(candidate);
    let literalExists = false;
    if (literalCandidate) {
      try {
        literalExists = Boolean(fsImpl.existsSync(literalCandidate));
      } catch {}
    }
    if (literalExists) {
      resolvedPath = literalCandidate;
    } else {
      resolvedPath = expandPath(colonSplit.pathText);
      line = colonSplit.line;
      column = colonSplit.column;
    }
  } else {
    resolvedPath = expandPath(colonSplit.pathText);
    if (line === null) {
      line = colonSplit.line;
      column = colonSplit.column;
    }
  }

  if (!resolvedPath || !path.isAbsolute(resolvedPath)) {
    return { ok: false, reason: 'not_absolute_path', localPath: '', line: null, column: null };
  }

  if (/[\x00-\x1f\x7f]/.test(resolvedPath)) {
    return { ok: false, reason: 'unsafe_characters', localPath: '', line: null, column: null };
  }

  return {
    ok: true,
    localPath: resolvedPath,
    line,
    column,
    hadFileProtocol,
  };
}

function inspectFileTarget(localPath, fsImpl = fs) {
  try {
    const st = fsImpl.statSync(localPath);
    const isDirectory = Boolean(st && typeof st.isDirectory === 'function' && st.isDirectory());
    return {
      exists: true,
      isDirectory,
      targetPath: localPath,
      openedPath: localPath,
      status: isDirectory ? 'directory_opened' : 'file_revealed',
    };
  } catch {}

  const parentDir = path.dirname(localPath);
  if (parentDir && parentDir !== localPath) {
    try {
      const pst = fsImpl.statSync(parentDir);
      if (pst && typeof pst.isDirectory === 'function' && pst.isDirectory()) {
        return {
          exists: false,
          isDirectory: true,
          targetPath: localPath,
          openedPath: parentDir,
          status: 'parent_opened',
        };
      }
    } catch {}
  }

  return {
    exists: false,
    isDirectory: false,
    targetPath: localPath,
    openedPath: '',
    status: 'not_found',
  };
}

function scanMacApplications(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const exists = typeof options.exists === 'function' ? options.exists : fs.existsSync;
  const readdir = typeof options.readdir === 'function' ? options.readdir : fs.readdirSync;
  const dirs = Array.isArray(options.appDirs)
    ? options.appDirs
    : ['/Applications', path.join(homeDir, 'Applications')];

  const found = new Map();
  for (const dir of dirs) {
    if (!dir) continue;
    let hasDir = false;
    try { hasDir = Boolean(exists(dir)); } catch {}
    if (!hasDir) continue;
    let items = [];
    try { items = readdir(dir); } catch { continue; }
    for (const item of items) {
      const name = String(item || '');
      for (const spec of MAC_APP_CATALOG) {
        if (found.has(spec.id) || !spec.re.test(name)) continue;
        const appPath = path.join(dir, name);
        const cliCandidates = Array.isArray(spec.cli)
          ? spec.cli
          : (spec.cli ? [spec.cli] : []);
        let resolvedCli = '';
        for (const relCli of cliCandidates) {
          const fullCli = path.join(appPath, relCli);
          try {
            if (exists(fullCli)) {
              resolvedCli = fullCli;
              break;
            }
          } catch {}
        }
        const hasCli = Boolean(resolvedCli);
        found.set(spec.id, {
          id: spec.id,
          label: spec.label,
          kind: spec.kind,
          icon: spec.icon,
          style: hasCli ? spec.style : (spec.kind === 'terminal' ? 'terminal-mac' : 'mac-app'),
          command: hasCli ? resolvedCli : appPath,
          supportsLineJump: hasCli && (spec.style === 'vscode' || spec.style === 'zed' || spec.style === 'sublime' || spec.style === 'jetbrains'),
        });
      }
    }
  }

  const ordered = MAC_APP_CATALOG.map((c) => found.get(c.id)).filter(Boolean);
  const sysTerminal = options.systemTerminalPath || '/System/Applications/Utilities/Terminal.app';
  let hasSysTerminal = false;
  try { hasSysTerminal = Boolean(exists(sysTerminal)); } catch {}
  if (hasSysTerminal) {
    ordered.push({
      id: 'terminal',
      label: 'Terminal',
      kind: 'terminal',
      icon: 'terminal',
      style: 'terminal-mac',
      command: sysTerminal,
      supportsLineJump: false,
    });
  }
  return ordered;
}

function discoverOpenWithApps(options = {}) {
  const platform = options.platform || process.platform;
  const editors = [];
  const terminals = [];
  const seen = new Set();

  const push = (list, item) => {
    if (!item || !item.id || seen.has(item.id)) return;
    seen.add(item.id);
    list.push(item);
  };

  if (platform === 'darwin') {
    for (const item of scanMacApplications(options)) {
      push(item.kind === 'terminal' ? terminals : editors, item);
    }
  }

  const systemItems = [
    {
      id: 'default',
      label: 'Default App',
      kind: 'system',
      icon: 'default',
      style: 'default',
      command: '',
      supportsLineJump: false,
    },
    {
      id: 'finder',
      label: platform === 'darwin' ? 'Finder' : 'File Manager',
      kind: 'system',
      icon: 'finder',
      style: 'finder',
      command: '',
      supportsLineJump: false,
    },
  ];

  return [...editors, ...systemItems, ...terminals];
}

function toPublicAppList(apps) {
  return (Array.isArray(apps) ? apps : []).map((a) => ({
    id: a.id,
    label: a.label,
    kind: a.kind,
    icon: a.icon,
    supportsLineJump: Boolean(a.supportsLineJump),
  }));
}

function revealLocalFile(rawInput, options = {}) {
  const platform = options.platform || process.platform;
  const fsImpl = options.fs || fs;
  const spawnImpl = typeof options.spawnProcess === 'function' ? options.spawnProcess : spawn;
  const electronShell = options.electronShell || null;

  const parsed = parseFileTarget(rawInput, {
    platform,
    homeDir: options.homeDir,
    cwd: options.cwd,
    fs: fsImpl,
  });
  if (!parsed.ok) {
    return {
      ok: false,
      status: 'invalid_path',
      reason: parsed.reason,
      error: '无效的本地文件路径',
      targetPath: '',
      openedPath: '',
    };
  }

  const inspected = inspectFileTarget(parsed.localPath, fsImpl);
  if (inspected.status === 'not_found') {
    return {
      ok: false,
      status: 'not_found',
      reason: 'path_not_found',
      error: '文件或目录不存在',
      targetPath: inspected.targetPath,
      openedPath: '',
    };
  }

  const openPath = inspected.openedPath;
  const revealFile = inspected.status === 'file_revealed';

  if (revealFile && electronShell && typeof electronShell.showItemInFolder === 'function') {
    try {
      electronShell.showItemInFolder(openPath);
      return {
        ok: true,
        status: inspected.status,
        method: 'electron-shell',
        targetPath: inspected.targetPath,
        openedPath: openPath,
        missingTarget: false,
      };
    } catch {}
  }

  try {
    const command = platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
    const args = platform === 'darwin'
      ? (revealFile ? ['-R', openPath] : [openPath])
      : [revealFile ? path.dirname(openPath) : openPath];
    const child = spawnImpl(command, args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
      env: cleanGuiEnv(options.env || process.env),
    });
    child?.on?.('error', () => {});
    child?.unref?.();
    return {
      ok: true,
      status: inspected.status,
      method: 'spawn',
      command,
      args,
      targetPath: inspected.targetPath,
      openedPath: openPath,
      missingTarget: inspected.status === 'parent_opened',
    };
  } catch (err) {
    return {
      ok: false,
      status: 'reveal_failed',
      reason: err?.message || 'spawn_failed',
      error: err?.message || '打开 Finder 失败',
      targetPath: inspected.targetPath,
      openedPath: openPath,
    };
  }
}

function isBlockedDefaultOpenTarget(filePath, isDirectory) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!ext) return false;
  // On macOS, `.app` / `.workflow` / `.scptd` are directories (bundles) that `open` executes.
  if (MAC_DEFAULT_OPEN_BLOCKED_EXTS.has(ext)) return true;
  if (isDirectory) return false;
  return false;
}

function openFileWithApp(rawInput, appId, options = {}) {
  const platform = options.platform || process.platform;
  const fsImpl = options.fs || fs;
  const spawnImpl = typeof options.spawnProcess === 'function' ? options.spawnProcess : spawn;
  const id = String(appId || 'default').trim();

  if (id === 'finder') {
    const res = revealLocalFile(rawInput, options);
    return { ...res, appId: 'finder', label: platform === 'darwin' ? 'Finder' : 'File Manager' };
  }

  const parsed = parseFileTarget(rawInput, {
    platform,
    homeDir: options.homeDir,
    cwd: options.cwd,
    fs: fsImpl,
  });
  if (!parsed.ok) {
    return {
      ok: false,
      status: 'invalid_path',
      reason: parsed.reason,
      error: '无效的本地文件路径',
      targetPath: '',
    };
  }

  const inspected = inspectFileTarget(parsed.localPath, fsImpl);
  if (!inspected.exists) {
    return {
      ok: false,
      status: 'not_found',
      reason: 'path_not_found',
      error: '文件或目录不存在',
      targetPath: inspected.targetPath,
    };
  }

  const filePath = inspected.targetPath;
  const isDir = inspected.isDirectory;
  const targetDir = isDir ? filePath : path.dirname(filePath);
  const targetLine = toPositiveInt(options.line) || parsed.line;
  const targetCol = toPositiveInt(options.column) || parsed.column;
  const spawnEnv = cleanGuiEnv(options.env || process.env);

  if (!id || id === 'default') {
    if (platform === 'darwin' && isBlockedDefaultOpenTarget(filePath, isDir)) {
      return {
        ok: false,
        status: 'blocked_runnable',
        reason: 'blocked_runnable_target',
        error: '该文件类型使用系统默认程序可能直接执行或安装，已拦截；请改用编辑器打开或在 Finder 中显示',
        targetPath: filePath,
      };
    }
    try {
      const command = platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
      const args = [filePath];
      const child = spawnImpl(command, args, {
        detached: true,
        stdio: 'ignore',
        shell: false,
        env: spawnEnv,
      });
      child?.on?.('error', () => {});
      child?.unref?.();
      return {
        ok: true,
        status: 'opened',
        appId: 'default',
        label: 'Default App',
        targetPath: filePath,
        command,
        args,
        line: targetLine,
        column: targetCol,
      };
    } catch (err) {
      return {
        ok: false,
        status: 'open_failed',
        reason: err?.message || 'spawn_failed',
        error: err?.message || '打开文件失败',
        targetPath: filePath,
      };
    }
  }

  const apps = discoverOpenWithApps({
    platform,
    homeDir: options.homeDir,
    exists: options.exists || fsImpl.existsSync,
    readdir: options.readdir || fsImpl.readdirSync,
    appDirs: options.appDirs,
    systemTerminalPath: options.systemTerminalPath,
  });
  const app = apps.find((a) => a.id === id);
  if (!app || !app.command) {
    return {
      ok: false,
      status: 'app_not_found',
      reason: 'app_not_found',
      error: '未在本机检测到所选应用',
      targetPath: filePath,
    };
  }

  let command = app.command;
  let args = [filePath];

  if (app.style === 'vscode') {
    args = isDir
      ? [filePath]
      : (targetLine ? ['-g', `${filePath}:${targetLine}:${targetCol || 1}`] : [filePath]);
  } else if (app.style === 'zed' || app.style === 'sublime') {
    args = isDir
      ? [filePath]
      : [targetLine ? `${filePath}:${targetLine}${targetCol ? `:${targetCol}` : ''}` : filePath];
  } else if (app.style === 'jetbrains') {
    args = isDir
      ? [filePath]
      : [...(targetLine ? ['--line', String(targetLine), ...(targetCol ? ['--column', String(targetCol)] : [])] : []), filePath];
  } else if (app.style === 'mac-app') {
    command = '/usr/bin/open';
    args = ['-a', app.command, filePath];
  } else if (app.style === 'terminal-mac') {
    command = '/usr/bin/open';
    args = ['-a', app.command, targetDir];
  }

  try {
    const child = spawnImpl(command, args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
      env: spawnEnv,
    });
    child?.on?.('error', () => {});
    child?.unref?.();
    return {
      ok: true,
      status: 'opened',
      appId: app.id,
      label: app.label,
      targetPath: filePath,
      command,
      args,
      line: targetLine,
      column: targetCol,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'open_failed',
      reason: err?.message || 'spawn_failed',
      error: err?.message || '启动应用失败',
      targetPath: filePath,
    };
  }
}

function runProcessAsync(spawnImpl, command, args, spawnOpts = {}, timeoutMs = 6000) {
  return new Promise((resolvePromise) => {
    let settled = false;
    let stderr = '';
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(res);
    };
    let child;
    try {
      child = spawnImpl(command, args, {
        ...spawnOpts,
        shell: false,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (error) {
      finish({ status: -1, error, stderr: '' });
      return;
    }
    const timer = setTimeout(() => {
      try { child?.kill?.(); } catch {}
      finish({ status: -1, error: new Error('操作超时'), stderr });
    }, timeoutMs);
    timer.unref?.();
    child?.stderr?.on?.('data', (chunk) => {
      if (stderr.length < 2048) stderr += String(chunk);
    });
    child?.on?.('error', (error) => finish({ status: -1, error, stderr }));
    child?.on?.('close', (code) => finish({ status: code ?? 0, error: null, stderr }));
  });
}

async function copyLocalFileToClipboard(rawInput, options = {}) {
  const platform = options.platform || process.platform;
  const fsImpl = options.fs || fs;
  const spawnImpl = typeof options.spawnProcess === 'function' ? options.spawnProcess : spawn;

  const parsed = parseFileTarget(rawInput, {
    platform,
    homeDir: options.homeDir,
    cwd: options.cwd,
    fs: fsImpl,
  });
  if (!parsed.ok) {
    return { ok: false, status: 'invalid_path', reason: parsed.reason, error: '无效的本地文件路径', targetPath: '' };
  }

  const inspected = inspectFileTarget(parsed.localPath, fsImpl);
  if (!inspected.exists) {
    return { ok: false, status: 'not_found', reason: 'path_not_found', error: '文件或目录不存在', targetPath: inspected.targetPath };
  }

  if (platform !== 'darwin') {
    return { ok: false, status: 'unsupported', reason: 'unsupported_platform', error: '当前平台不支持复制文件对象', targetPath: inspected.targetPath };
  }

  const env = {
    ...cleanGuiEnv(options.env || process.env),
    HAKIMI_CLIPBOARD_PATH: inspected.targetPath,
  };
  const res = await runProcessAsync(
    spawnImpl,
    '/usr/bin/osascript',
    ['-e', 'set the clipboard to (POSIX file (system attribute "HAKIMI_CLIPBOARD_PATH"))'],
    { env },
    options.timeoutMs || 6000
  );
  if (res.error || res.status !== 0) {
    return {
      ok: false,
      status: 'copy_failed',
      reason: res.stderr?.trim() || res.error?.message || 'osascript_failed',
      error: res.stderr?.trim() || res.error?.message || '复制文件失败',
      targetPath: inspected.targetPath,
    };
  }
  return { ok: true, status: 'copied', targetPath: inspected.targetPath };
}

module.exports = {
  MAC_APP_CATALOG,
  MAC_DEFAULT_OPEN_BLOCKED_EXTS,
  cleanGuiEnv,
  parseHashLineAnchor,
  splitColonLineSuffix,
  isRelativeInput,
  parseFileTarget,
  inspectFileTarget,
  scanMacApplications,
  discoverOpenWithApps,
  toPublicAppList,
  revealLocalFile,
  openFileWithApp,
  copyLocalFileToClipboard,
};
