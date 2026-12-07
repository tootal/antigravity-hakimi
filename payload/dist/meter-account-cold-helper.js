#!/usr/bin/env node
'use strict';

/**
 * Self-contained detached cold-switch worker & shared macOS Keychain primitives
 * for 哈基米.app multi-account switching.
 *
 * IMPORTANT:
 * - Uses ONLY Node.js built-in modules (`fs`, `os`, `path`, `crypto`, `child_process`)
 *   so it can be extracted from `app.asar` and executed by either standalone `node`
 *   or Electron (`ELECTRON_RUN_AS_NODE=1`) after the desktop app has fully exited.
 * - Never writes plaintext OAuth tokens to disk or logs; secrets move strictly
 *   between macOS Keychain items via `/usr/bin/security` (`security -i` stdin pipe).
 * - Preserves `installation_id`, `antigravity_state.pbtxt`, shared conversation
 *   history (`conversations/`, `brain/`, `conversation_summaries.db`), and Chromium
 *   `Antigravity Safe Storage` / `Partitions/hub-browser-*`.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const ACTIVE_KEYCHAIN_SERVICE = 'gemini';
const ACTIVE_KEYCHAIN_ACCOUNT = 'antigravity';
const VAULT_KEYCHAIN_SERVICE = 'antigravity-hakimi-accounts';
const PROFILES_FILE_NAME = 'account-profiles-v1.json';
const PROFILES_SCHEMA_VERSION = '1.0.0';
const COLD_RESULT_FILE_NAME = 'cold-switch-last-result.json';
const COLD_LOCK_FILE_NAME = 'cold-switch.lock';
const COLD_PAUSED_FILE_NAME = 'cold-paused-supervisors.json';
const COLD_HELPER_FILE_NAME = 'cold-switch-helper.js';
const COLD_LOG_FILE_NAME = 'cold-switch.log';
const SECURITY_BIN = '/usr/bin/security';
const SECURITY_TIMEOUT_MS = 8000;
const GO_KEYRING_B64_PREFIX = 'go-keyring-base64:';
const SAFE_SHELL_TOKEN_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;

const MENDEL_APP_STORAGE_KEYS = [
  'enable-wcv-three-layer-stack',
  'enable-remote-control-hub-browser-stream',
  'enable-agy-hub-cua-macos',
];

const ONBOARDING_APP_STORAGE_KEYS = [
  'agy.onboarding.lastLoginUsername',
  'agy.onboarding.lastLoginIsGcpTos',
];

const LEGACY_ONBOARDING_APP_STORAGE_KEYS = [
  'jetski.onboarding.lastLoginUsername',
  'jetski.onboarding.lastLoginIsGcpTos',
];

const ACCOUNT_SCOPED_APP_STORAGE_KEYS = [
  ...ONBOARDING_APP_STORAGE_KEYS,
  ...MENDEL_APP_STORAGE_KEYS,
];

const RELAUNCH_STRIP_ENV_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'NODE_OPTIONS',
  'ELECTRON_OZONE_PLATFORM_HINT',
  'DEV_URL',
];

function isSupportedPlatform(platform = process.platform) {
  return platform === 'darwin';
}

function getDefaultStateDir(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  const override = env.AG_METER_STATE_DIR || env.HAKIMI_STATE_DIR || env.ANTIGRAVITY_METER_STATE_DIR;
  if (override && String(override).trim()) {
    return path.resolve(String(override).trim());
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'AntigravityContextMeter');
  }
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'), 'AntigravityContextMeter');
  }
  return path.join(homeDir, '.local', 'state', 'AntigravityContextMeter');
}

function getDefaultUserDataDir(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
  }
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Antigravity');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'Antigravity');
}

function getDefaultAgDir(env = process.env, homeDir = os.homedir()) {
  if (env.AG_DIR && String(env.AG_DIR).trim()) {
    return path.resolve(String(env.AG_DIR).trim());
  }
  return path.join(homeDir, '.gemini', 'antigravity');
}

function isOfficialAntigravityBundle(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const resolved = path.resolve(targetPath);
  const candidates = [resolved];
  try {
    candidates.push(fs.realpathSync(resolved));
  } catch {}
  for (const p of candidates) {
    const clean = p.replace(/\/+$/, '');
    if (
      clean === '/Applications/Antigravity.app' ||
      clean === '/Applications/Antigravity.app.orig' ||
      clean.startsWith('/Applications/Antigravity.app/') ||
      clean.startsWith('/Applications/Antigravity.app.orig/')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * POSIX shell escaping matching `alessio/shellescape.Quote` used by `zalando/go_keyring`
 * for `/usr/bin/security -i` stdin commands.
 */
function shellEscapeForSecurity(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Keychain parameter must be a string');
  }
  if (/[\r\n\0]/.test(raw)) {
    throw new Error('Keychain parameter contains illegal control characters');
  }
  if (raw.length === 0) return "''";
  if (SAFE_SHELL_TOKEN_RE.test(raw)) return raw;
  return `'${raw.replace(/'/g, `'"'"'`)}'`;
}

function isSecurityNotFoundError(err) {
  if (!err) return false;
  if (err.status === 44) return true;
  const stderr = Buffer.isBuffer(err.stderr)
    ? err.stderr.toString('utf8')
    : String(err.stderr || err.message || '');
  return /could not be found|errSecItemNotFound/i.test(stderr);
}

function sanitizeSecurityError(err, fallbackMsg) {
  const raw = Buffer.isBuffer(err?.stderr)
    ? err.stderr.toString('utf8').trim()
    : String(err?.message || '').trim();
  if (/User interaction is not allowed/i.test(raw)) {
    return 'macOS 钥匙串当前已锁定，请先解锁登录钥匙串后重试';
  }
  if (/User canceled|denied/i.test(raw)) {
    return '已取消 macOS 钥匙串授权';
  }
  if (/ETIMEDOUT|timed out/i.test(raw)) {
    return '访问 macOS 钥匙串超时，请重试';
  }
  const firstLine = raw.split(/\r?\n/)[0] || '';
  if (firstLine && firstLine.length <= 140 && !firstLine.includes(GO_KEYRING_B64_PREFIX) && !firstLine.includes('-w')) {
    return `${fallbackMsg}: ${firstLine}`;
  }
  return fallbackMsg;
}

function createMacOsKeychainAdapter(execImpl = execFileSync) {
  return {
    /**
     * Metadata-only existence check WITHOUT `-w` so plaintext secrets are never
     * read into stdout or Node memory during status refreshes.
     */
    has(service, account) {
      if (!service || !account) return false;
      try {
        execImpl(
          SECURITY_BIN,
          ['find-generic-password', '-s', String(service), '-a', String(account)],
          {
            encoding: 'utf8',
            stdio: ['ignore', 'ignore', 'pipe'],
            timeout: SECURITY_TIMEOUT_MS,
          }
        );
        return true;
      } catch (err) {
        if (isSecurityNotFoundError(err)) return false;
        throw new Error(sanitizeSecurityError(err, '检查 macOS 钥匙串条目失败'));
      }
    },

    get(service, account) {
      if (!service || !account) return null;
      try {
        const out = execImpl(
          SECURITY_BIN,
          ['find-generic-password', '-s', String(service), '-a', String(account), '-w'],
          {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: SECURITY_TIMEOUT_MS,
          }
        );
        const trimmed = String(out || '').replace(/\r?\n$/, '');
        return trimmed.length > 0 ? trimmed : null;
      } catch (err) {
        if (isSecurityNotFoundError(err)) return null;
        throw new Error(sanitizeSecurityError(err, '读取 macOS 钥匙串失败'));
      }
    },

    set(service, account, value) {
      if (!service || !account || typeof value !== 'string' || value.length === 0) {
        throw new Error('无效的钥匙串写入参数');
      }
      const cmdLine =
        `add-generic-password -U` +
        ` -s ${shellEscapeForSecurity(String(service))}` +
        ` -a ${shellEscapeForSecurity(String(account))}` +
        ` -w ${shellEscapeForSecurity(value)}\n`;
      try {
        execImpl(SECURITY_BIN, ['-i'], {
          input: cmdLine,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: SECURITY_TIMEOUT_MS,
        });
        return true;
      } catch (err) {
        throw new Error(sanitizeSecurityError(err, '写入 macOS 钥匙串失败'));
      }
    },

    delete(service, account) {
      if (!service || !account) return false;
      try {
        execImpl(
          SECURITY_BIN,
          ['delete-generic-password', '-s', String(service), '-a', String(account)],
          {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: SECURITY_TIMEOUT_MS,
          }
        );
        return true;
      } catch (err) {
        if (isSecurityNotFoundError(err)) return false;
        throw new Error(sanitizeSecurityError(err, '删除 macOS 钥匙串条目失败'));
      }
    },
  };
}

function computeTokenFingerprint(rawSecret) {
  if (!rawSecret || typeof rawSecret !== 'string') return null;
  return crypto.createHash('sha256').update(rawSecret, 'utf8').digest('hex').slice(0, 12);
}

function normalizeEmail(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned.length > 160) return '';
  return cleaned;
}

function sanitizeProfileId(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  return s.replace(/[^a-z0-9@._+-]/g, '_').slice(0, 128);
}

function sanitizeDisplayLabel(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\0]/g, ' ').trim().slice(0, 64);
}

function sanitizeTierName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\0]/g, ' ').trim().slice(0, 48);
}

function sanitizeIsoTimestamp(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return '';
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : '';
}

function parseStoredTokenMetadata(rawSecret) {
  if (!rawSecret || typeof rawSecret !== 'string') return null;
  try {
    let jsonText = rawSecret;
    if (rawSecret.startsWith(GO_KEYRING_B64_PREFIX)) {
      jsonText = Buffer.from(rawSecret.slice(GO_KEYRING_B64_PREFIX.length), 'base64').toString('utf8');
    }
    if (!jsonText.trim().startsWith('{')) return null;
    const parsed = JSON.parse(jsonText);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractRawEmailHintFromSecret(rawSecret) {
  const parsed = parseStoredTokenMetadata(rawSecret);
  if (!parsed) return '';
  const candidates = [
    parsed.id_token_email,
    parsed.idTokenEmail,
    parsed.email,
    parsed.user_email,
    parsed.userEmail,
    parsed.account,
    parsed.user?.email,
    parsed.metadata?.email,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.trim())) {
      return c.trim();
    }
  }
  return '';
}

function extractEmailHintFromSecret(rawSecret) {
  return normalizeEmail(extractRawEmailHintFromSecret(rawSecret));
}

function extractIsGcpTosHintFromSecret(rawSecret) {
  const parsed = parseStoredTokenMetadata(rawSecret);
  if (!parsed) return 'false';
  const method = String(parsed.auth_method || parsed.authMethod || '').trim().toLowerCase();
  return (method === 'gcp' || method === 'wif') ? 'true' : 'false';
}

function normalizeOnboardingIsGcpTos(raw) {
  if (raw === true || raw === 'true') return 'true';
  if (raw === false || raw === 'false') return 'false';
  return '';
}

function readOnboardingStateFromAppStorage(userDataDir) {
  const dir = userDataDir ? path.resolve(String(userDataDir)) : getDefaultUserDataDir();
  const appStoragePath = path.join(dir, 'app_storage.json');
  const readRes = readJsonFileSafe(appStoragePath, null);
  if (!readRes.ok || !readRes.data || typeof readRes.data !== 'object' || Array.isArray(readRes.data)) {
    return { username: '', isGcpTos: '' };
  }
  const rawUser =
    readRes.data['agy.onboarding.lastLoginUsername'] ??
    readRes.data['jetski.onboarding.lastLoginUsername'] ??
    '';
  const rawGcp =
    readRes.data['agy.onboarding.lastLoginIsGcpTos'] ??
    readRes.data['jetski.onboarding.lastLoginIsGcpTos'];
  return {
    username: typeof rawUser === 'string' ? rawUser.trim() : '',
    isGcpTos: normalizeOnboardingIsGcpTos(rawGcp),
  };
}

function extractTierHintFromSecret(rawSecret) {
  const parsed = parseStoredTokenMetadata(rawSecret);
  if (!parsed) return '';
  const displayName = sanitizeTierName(parsed.tier_display_name || parsed.tierDisplayName || '');
  const userTierId = sanitizeTierName(parsed.user_tier || parsed.userTier || '');
  const lowerId = userTierId.toLowerCase();
  if (/ultra/i.test(displayName) || /ultra/i.test(lowerId)) {
    const multMatch = displayName.match(/ultra[\s(]*(\d+x)\b/i);
    if (multMatch) return `Google AI Ultra ${multMatch[1].toLowerCase()}`;
    if (lowerId === 'g1-ultra-lite-tier' || /ultra[-_ ]?(?:lite|5x)\b/i.test(lowerId)) {
      return 'Google AI Ultra 5x';
    }
    if (lowerId === 'g1-ultra-tier' || /ultra[-_ ]?20x\b/i.test(lowerId)) {
      return 'Google AI Ultra 20x';
    }
    return displayName || 'Google AI Ultra';
  }
  return displayName || userTierId || '';
}

function readJsonFileSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return { ok: false, data: fallback };
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return { ok: false, data: fallback };
    const parsed = JSON.parse(raw);
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, data: fallback };
  }
}

function writeJsonFileAtomic(filePath, data, mode = 0o600) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode });
    fs.renameSync(tmp, filePath);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || '写入文件失败' };
  }
}

function getProfilesPath(options = {}) {
  const stateDir = options.stateDir ? path.resolve(options.stateDir) : getDefaultStateDir();
  return path.join(stateDir, PROFILES_FILE_NAME);
}

function getRuntimeDir(options = {}) {
  const stateDir = options.stateDir ? path.resolve(options.stateDir) : getDefaultStateDir();
  return path.join(stateDir, 'runtime');
}

function getColdResultPath(options = {}) {
  return path.join(getRuntimeDir(options), COLD_RESULT_FILE_NAME);
}

function getColdLockPath(options = {}) {
  return path.join(getRuntimeDir(options), COLD_LOCK_FILE_NAME);
}

function getColdPausedPath(options = {}) {
  return path.join(getRuntimeDir(options), COLD_PAUSED_FILE_NAME);
}

function normalizeRegistryEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = sanitizeProfileId(raw.id || raw.email);
  if (!id) return null;
  const email = normalizeEmail(raw.email || '');
  const onboardingUsername = typeof raw.onboardingUsername === 'string'
    ? raw.onboardingUsername.replace(/[\r\n\0]/g, '').trim().slice(0, 160)
    : '';
  const onboardingIsGcpTos = normalizeOnboardingIsGcpTos(raw.onboardingIsGcpTos);
  return {
    id,
    email,
    label: sanitizeDisplayLabel(raw.label || ''),
    tierName: sanitizeTierName(raw.tierName || ''),
    savedAt: typeof raw.savedAt === 'string' && raw.savedAt ? raw.savedAt : new Date().toISOString(),
    lastUsedAt: typeof raw.lastUsedAt === 'string' && raw.lastUsedAt ? raw.lastUsedAt : '',
    lastSwitchedOutAt: sanitizeIsoTimestamp(raw.lastSwitchedOutAt),
    tokenFingerprint: typeof raw.tokenFingerprint === 'string' ? raw.tokenFingerprint.slice(0, 16) : '',
    ...(onboardingUsername ? { onboardingUsername } : {}),
    ...(onboardingIsGcpTos ? { onboardingIsGcpTos } : {}),
  };
}

function loadProfilesRegistry(options = {}) {
  const filePath = getProfilesPath(options);
  const fallback = { version: PROFILES_SCHEMA_VERSION, updatedAt: '', profiles: [] };
  const res = readJsonFileSafe(filePath, fallback);
  if (!res.ok || !res.data || !Array.isArray(res.data.profiles)) return fallback;
  const seen = new Set();
  const profiles = [];
  for (const item of res.data.profiles) {
    const clean = normalizeRegistryEntry(item);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    profiles.push(clean);
  }
  return {
    version: res.data.version || PROFILES_SCHEMA_VERSION,
    updatedAt: typeof res.data.updatedAt === 'string' ? res.data.updatedAt : '',
    profiles,
  };
}

function saveProfilesRegistry(registry, options = {}) {
  const filePath = getProfilesPath(options);
  const cleanProfiles = [];
  const seen = new Set();
  for (const item of Array.isArray(registry?.profiles) ? registry.profiles : []) {
    const clean = normalizeRegistryEntry(item);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    cleanProfiles.push(clean);
  }
  const payload = {
    version: PROFILES_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    profiles: cleanProfiles,
  };
  return writeJsonFileAtomic(filePath, payload, 0o600);
}

function findMatchingProfile(profiles, { activeFingerprint, currentEmail }) {
  const normEmail = normalizeEmail(currentEmail);
  if (normEmail) {
    const byEmail = profiles.find((p) => p.email === normEmail || (!p.email && p.id === normEmail));
    if (byEmail) return byEmail;
  }
  if (activeFingerprint) {
    const byFp = profiles.find(
      (p) =>
        p.tokenFingerprint &&
        p.tokenFingerprint === activeFingerprint &&
        (!normEmail || !p.email || p.email === normEmail)
    );
    if (byFp) return byFp;
  }
  return null;
}

function upsertProfileWithSecret(registry, kc, rawSecret, meta = {}) {
  const fp = computeTokenFingerprint(rawSecret);
  const secretEmail = extractEmailHintFromSecret(rawSecret);
  const metaEmail = normalizeEmail(meta.email);
  const email = secretEmail || metaEmail;
  const metaMatchesSecret = !secretEmail || !metaEmail || secretEmail === metaEmail;
  const secretTier = extractTierHintFromSecret(rawSecret);
  const metaTier = sanitizeTierName(meta.tierName || '');
  const tierName = (metaMatchesSecret ? (metaTier || secretTier) : secretTier) || '';
  const existing = findMatchingProfile(registry.profiles, {
    activeFingerprint: fp,
    currentEmail: email,
  });

  const id = existing
    ? existing.id
    : (email ? sanitizeProfileId(email) : sanitizeProfileId(`account-${fp}`));
  if (!id) {
    throw new Error('无法生成有效的账号标识');
  }

  kc.set(VAULT_KEYCHAIN_SERVICE, id, rawSecret);
  if (typeof kc.has === 'function') {
    if (!kc.has(VAULT_KEYCHAIN_SERVICE, id)) {
      throw new Error('回读校验钥匙串备份条目失败');
    }
  } else {
    const verify = kc.get(VAULT_KEYCHAIN_SERVICE, id);
    if (!verify || computeTokenFingerprint(verify) !== fp) {
      throw new Error('回读校验钥匙串备份条目失败');
    }
  }

  const now = new Date().toISOString();
  const rawMetaEmail = metaMatchesSecret && typeof meta.email === 'string' ? meta.email.trim() : '';
  const rawSecretEmail = extractRawEmailHintFromSecret(rawSecret);
  const rawMetaOnboarding =
    typeof meta.onboardingUsername === 'string' &&
    meta.onboardingUsername.trim() &&
    (!email || normalizeEmail(meta.onboardingUsername) === email)
      ? meta.onboardingUsername.trim()
      : '';
  const onboardingUsername =
    rawMetaOnboarding ||
    existing?.onboardingUsername ||
    rawSecretEmail ||
    rawMetaEmail ||
    email ||
    '';
  const onboardingIsGcpTos =
    ((rawMetaOnboarding || metaMatchesSecret) ? normalizeOnboardingIsGcpTos(meta.onboardingIsGcpTos) : '') ||
    existing?.onboardingIsGcpTos ||
    extractIsGcpTosHintFromSecret(rawSecret);
  const nextEntry = normalizeRegistryEntry({
    id,
    email: email || existing?.email || '',
    label: (metaMatchesSecret && meta.label !== undefined) ? meta.label : (existing?.label || ''),
    tierName: tierName || existing?.tierName || '',
    savedAt: existing?.savedAt || now,
    lastUsedAt: now,
    lastSwitchedOutAt: meta.lastSwitchedOutAt !== undefined ? meta.lastSwitchedOutAt : (existing?.lastSwitchedOutAt || ''),
    tokenFingerprint: fp,
    onboardingUsername,
    onboardingIsGcpTos,
  });

  const idx = registry.profiles.findIndex((p) => p.id === id);
  if (idx >= 0) {
    registry.profiles[idx] = nextEntry;
  } else {
    registry.profiles.push(nextEntry);
  }
  return nextEntry;
}

function listPsProcesses(execImpl = execFileSync) {
  const out = execImpl('ps', ['-ax', '-o', 'pid=,command='], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
    env: { ...process.env, LANG: 'en_US.UTF-8', LC_CTYPE: 'UTF-8', LC_TIME: 'C' },
  });
  const rows = [];
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    rows.push({ pid, command: m[2] });
  }
  return rows;
}

/**
 * Detect running `agy` CLI processes (or `agy`-owned `language_server` with
 * `--app_data_dir antigravity-cli`) that share the global ("gemini", "antigravity")
 * macOS Keychain slot.
 */
function detectRunningAgyCliProcesses(options = {}) {
  const execImpl = options.execFileSync || execFileSync;
  const selfPids = new Set([process.pid, ...(Array.isArray(options.excludePids) ? options.excludePids : [])]);
  let rows = [];
  try {
    rows = listPsProcesses(execImpl);
  } catch {
    return [];
  }
  const matched = [];
  for (const row of rows) {
    if (selfPids.has(row.pid)) continue;
    const cmd = row.command.trim();
    if (!cmd) continue;
    const firstToken = cmd.split(/\s+/)[0] || '';
    const base = path.basename(firstToken);
    const isAgyBin = base === 'agy' || /(?:^|\/)agy$/.test(firstToken);
    const isAgyLs =
      /(?:^|\/)language_server(?:\s|$)/.test(firstToken) &&
      /--app_data_dir(?:=|\s+)antigravity-cli(?:\s|$)/.test(cmd);
    if (isAgyBin || isAgyLs) {
      matched.push({ pid: row.pid, command: firstToken });
    }
  }
  return matched;
}

function listPsProcessTree(execImpl = execFileSync) {
  const out = execImpl('ps', ['-ax', '-o', 'pid=,ppid=,command='], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
    env: { ...process.env, LANG: 'en_US.UTF-8', LC_CTYPE: 'UTF-8', LC_TIME: 'C' },
  });
  const rows = [];
  for (const line of String(out || '').split(/\r?\n/)) {
    const m3 = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    if (m3) {
      const pid = Number(m3[1]);
      const ppid = Number(m3[2]);
      if (Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(ppid) && ppid >= 0) {
        rows.push({ pid, ppid, command: m3[3] });
        continue;
      }
    }
    const m2 = line.match(/^\s*(\d+)\s+(.+)$/);
    if (m2) {
      const pid = Number(m2[1]);
      if (Number.isSafeInteger(pid) && pid > 0) {
        rows.push({ pid, ppid: 0, command: m2[2] });
      }
    }
  }
  return rows;
}

const NON_SUPERVISOR_BASENAMES = new Set([
  'launchd',
  'login',
  'sshd',
  'sudo',
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'tcsh',
  'csh',
  'ksh',
  'nu',
  'tmux',
  'herdr',
  'screen',
  'terminal',
  'iterm2',
  'itermserver',
  'ghostty',
  'wezterm',
  'wezterm-gui',
  'warp',
  'alacritty',
  'kitty',
  'code',
  'cursor',
  'trae',
  'windsurf',
  'zed',
  'idea',
  'webstorm',
  'pycharm',
  'goland',
  'studio',
  'xcode',
  'antigravity',
  'electron',
  'claude',
  'codex',
  'gemini',
  'opencode',
  'openclaw',
  'goose',
  'aider',
  'kiro',
  'amp',
  'hermes',
  'vim',
  'nvim',
  'nano',
  'emacs',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'cat',
  'tail',
  'head',
  'less',
  'more',
  'awk',
  'sed',
  'ps',
  'pgrep',
  'pkill',
  'scp',
  'rsync',
]);

const JS_RUNTIME_BASENAMES = new Set(['node', 'bun', 'deno', 'tsx', 'ts-node']);

function normalizeExecBasename(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return '';
  const macExecIdx = cmd.lastIndexOf('.app/Contents/MacOS/');
  if (macExecIdx >= 0) {
    const after = cmd.slice(macExecIdx + '.app/Contents/MacOS/'.length);
    const firstWord = after.split(/\s+/)[0] || '';
    return firstWord.replace(/^-+/, '').toLowerCase();
  }
  const firstToken = cmd.split(/\s+/)[0] || '';
  return path.basename(firstToken).replace(/^-+/, '').toLowerCase();
}

function isKnownDetachedAgySupervisorCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return false;
  const base = normalizeExecBasename(cmd);
  if (
    (JS_RUNTIME_BASENAMES.has(base) || base === 'companion.mjs') &&
    (/(?:^|[\s/])antigravity\/companion\.mjs(?:\s|$)/.test(cmd) || /(?:^|\s)--agy-bin(?:=|\s)/.test(cmd))
  ) {
    return true;
  }
  if (base === 'botmux' && /(?:^|\s)__(?:daemon|worker)(?:\s|$)/.test(cmd)) {
    return true;
  }
  if (
    (base === 'famlr' || JS_RUNTIME_BASENAMES.has(base)) &&
    /(?:^|[\s/])famlr(?:[\s/]|$)/i.test(cmd) &&
    /\bdaemon\s+start\b/.test(cmd)
  ) {
    return true;
  }
  if (
    (base === 'orca' || base === 'electron' || JS_RUNTIME_BASENAMES.has(base)) &&
    /Orca Agents\b/.test(cmd) &&
    /\bdaemon-entry\.js\b/.test(cmd)
  ) {
    return true;
  }
  if (
    (base === 'orca-provider-exec' || JS_RUNTIME_BASENAMES.has(base)) &&
    /(?:^|[\s/])orca-provider-exec(?:\s|$)/.test(cmd) &&
    /\bagy(?:\s|$)/.test(cmd)
  ) {
    return true;
  }
  return false;
}

function isDesktopAntigravityProcessCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return false;
  if (/\.app\/Contents\/(?:MacOS\/Antigravity|Frameworks\/Antigravity Helper|Resources\/bin\/language_server(?:_[a-z0-9_]+)?)\b/.test(cmd)) {
    return !/--app_data_dir(?:=|\s+)antigravity-cli(?:\s|$)/.test(cmd);
  }
  return false;
}

function detectAgySupervisorProcesses(treeRows, agyPids = [], options = {}) {
  const rows = Array.isArray(treeRows) ? treeRows : [];
  const agySet = new Set(Array.isArray(agyPids) ? agyPids : []);
  const excludeSet = new Set([
    process.pid,
    process.ppid,
    ...(Array.isArray(options.excludePids) ? options.excludePids : []),
  ]);
  const byPid = new Map();
  for (const r of rows) {
    if (r && Number.isSafeInteger(r.pid) && r.pid > 0) {
      byPid.set(r.pid, r);
    }
  }

  const candidateMap = new Map();
  const directParentIds = new Set();

  const canPauseRow = (row) => {
    if (!row || !Number.isSafeInteger(row.pid) || row.pid <= 1) return false;
    if (excludeSet.has(row.pid) || agySet.has(row.pid)) return false;
    if (isDesktopAntigravityProcessCommand(row.command)) return false;
    return true;
  };

  for (const row of rows) {
    if (!canPauseRow(row)) continue;
    if (isKnownDetachedAgySupervisorCommand(row.command)) {
      candidateMap.set(row.pid, {
        pid: row.pid,
        ppid: row.ppid || 0,
        command: row.command,
        commandHead: String(row.command || '').trim().slice(0, 80),
      });
    }
  }

  for (const agyPid of agySet) {
    const agyRow = byPid.get(agyPid);
    if (!agyRow || !agyRow.ppid || agyRow.ppid <= 1) continue;
    let parentRow = byPid.get(agyRow.ppid);
    if (parentRow && agySet.has(parentRow.pid) && parentRow.ppid > 1) {
      parentRow = byPid.get(parentRow.ppid);
    }
    if (!canPauseRow(parentRow)) continue;
    const base = normalizeExecBasename(parentRow.command);
    if (NON_SUPERVISOR_BASENAMES.has(base) && !isKnownDetachedAgySupervisorCommand(parentRow.command)) {
      continue;
    }
    directParentIds.add(parentRow.pid);
    if (!candidateMap.has(parentRow.pid)) {
      candidateMap.set(parentRow.pid, {
        pid: parentRow.pid,
        ppid: parentRow.ppid || 0,
        command: parentRow.command,
        commandHead: String(parentRow.command || '').trim().slice(0, 80),
      });
    }
  }

  for (const row of rows) {
    if (!agySet.has(row.pid)) continue;
    if (candidateMap.has(row.ppid)) {
      directParentIds.add(row.ppid);
    }
  }

  const detachedSupervisors = [];
  const directParentSupervisors = [];
  for (const entry of candidateMap.values()) {
    if (directParentIds.has(entry.pid)) directParentSupervisors.push(entry);
    else detachedSupervisors.push(entry);
  }
  return {
    all: [...candidateMap.values()],
    detachedSupervisors,
    directParentSupervisors,
  };
}

function savePausedSupervisorsLedger(stateDir, entries) {
  if (!stateDir || !Array.isArray(entries) || entries.length === 0) return;
  const filePath = getColdPausedPath({ stateDir });
  const clean = entries
    .filter((e) => e && Number.isSafeInteger(e.pid) && e.pid > 1)
    .map((e) => ({
      pid: e.pid,
      commandHead: String(e.commandHead || e.command || '').trim().slice(0, 80),
      pausedAt: new Date().toISOString(),
    }));
  if (clean.length > 0) {
    writeJsonFileAtomic(filePath, { version: '1.0.0', supervisors: clean }, 0o600);
  }
}

function resumePausedSupervisors(entries, options = {}) {
  const killImpl = options.killImpl || process.kill;
  const stateDir = options.stateDir ? path.resolve(options.stateDir) : '';
  const listTree = options.listProcessTreeImpl || (() => {
    try {
      return listPsProcessTree(options.execFileSync || execFileSync);
    } catch {
      return null;
    }
  });
  const liveRows = listTree();
  const byPid = Array.isArray(liveRows)
    ? new Map(liveRows.map((r) => [r.pid, r]))
    : null;

  const resumedPids = [];
  const seen = new Set();
  for (const item of Array.isArray(entries) ? entries : []) {
    const pid = Number(item?.pid || 0);
    if (!Number.isSafeInteger(pid) || pid <= 1 || seen.has(pid)) continue;
    seen.add(pid);
    if (byPid && byPid.size > 0) {
      const live = byPid.get(pid);
      if (!live) continue;
      const expectedHead = String(item?.commandHead || '').trim();
      const liveCmd = String(live.command || '').trim();
      if (expectedHead && liveCmd && !liveCmd.startsWith(expectedHead)) {
        continue;
      }
    }
    if (safeKillPid(pid, 'SIGCONT', killImpl)) {
      resumedPids.push(pid);
    }
  }
  if (stateDir) {
    unlinkIfExists(getColdPausedPath({ stateDir }));
  }
  return resumedPids;
}

function recoverStalePausedSupervisors(options = {}) {
  const stateDir = options.stateDir ? path.resolve(options.stateDir) : getDefaultStateDir();
  const pausedPath = getColdPausedPath({ stateDir });
  if (!fs.existsSync(pausedPath)) return { recovered: false, resumedPids: [] };

  const lockPath = getColdLockPath({ stateDir });
  if (fs.existsSync(lockPath)) {
    const lockRes = readJsonFileSafe(lockPath, null);
    const ownerPid = Number(lockRes?.data?.pid || 0);
    let lockFresh = false;
    try {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs <= 60000 && ownerPid > 0 && isPidAlive(ownerPid, options.killImpl)) {
        lockFresh = true;
      }
    } catch {}
    if (lockFresh) {
      return { recovered: false, activeLock: true, resumedPids: [] };
    }
  }

  const readRes = readJsonFileSafe(pausedPath, null);
  const list = Array.isArray(readRes?.data?.supervisors) ? readRes.data.supervisors : [];
  if (list.length === 0) {
    unlinkIfExists(pausedPath);
    return { recovered: true, resumedPids: [] };
  }
  const resumedPids = resumePausedSupervisors(list, { ...options, stateDir });
  return { recovered: true, resumedPids };
}

function quiesceAgyAndSupervisors(options = {}) {
  const pollIntervalMs = Number.isFinite(options.pollIntervalMs) ? options.pollIntervalMs : 100;
  const agyTermMs = Number.isFinite(options.agyTermMs) ? options.agyTermMs : 2000;
  const agyKillWaitMs = Number.isFinite(options.agyKillWaitMs) ? options.agyKillWaitMs : 1200;
  const killImpl = options.killImpl || process.kill;
  const sleepImpl = options.sleepImpl || sleepMs;
  const execImpl = options.execFileSync || execFileSync;
  const stateDir = options.stateDir ? path.resolve(options.stateDir) : '';
  const excludePids = [
    process.pid,
    process.ppid,
    ...(Array.isArray(options.excludePids) ? options.excludePids : []),
  ];

  const detectAgy = () => (
    options.detectAgyCliImpl
      ? options.detectAgyCliImpl()
      : detectRunningAgyCliProcesses({ ...options, execFileSync: execImpl, excludePids })
  );
  const readTree = () => {
    if (options.listProcessTreeImpl) return options.listProcessTreeImpl();
    try {
      return listPsProcessTree(execImpl);
    } catch {
      return [];
    }
  };

  let agyProcs = detectAgy();
  let treeRows = readTree();
  const discovered = detectAgySupervisorProcesses(
    treeRows,
    agyProcs.map((p) => p.pid),
    { excludePids }
  );

  const pausedMap = new Map();
  const stoppedAgySet = new Set();
  const knownAgyPids = new Set(agyProcs.map((p) => p.pid));

  try {
    if (discovered.all.length > 0 && stateDir) {
      savePausedSupervisorsLedger(stateDir, discovered.all);
    }

    for (const sup of discovered.detachedSupervisors) {
      if (safeKillPid(sup.pid, 'SIGSTOP', killImpl)) {
        pausedMap.set(sup.pid, sup);
      }
    }

    for (const proc of agyProcs) {
      knownAgyPids.add(proc.pid);
      if (safeKillPid(proc.pid, 'SIGTERM', killImpl)) {
        stoppedAgySet.add(proc.pid);
      }
    }

    const pauseReapedDirectParents = (currentAgy, currentTree) => {
      const agyPidSet = new Set(currentAgy.map((p) => p.pid));
      for (const pid of agyPidSet) knownAgyPids.add(pid);
      const byPid = new Map(currentTree.map((r) => [r.pid, r]));
      for (const sup of discovered.directParentSupervisors) {
        if (pausedMap.has(sup.pid)) continue;
        let hasUnreapedAgyChild = false;
        for (const agyPid of knownAgyPids) {
          const row = byPid.get(agyPid);
          if (row && row.ppid === sup.pid) {
            hasUnreapedAgyChild = true;
            break;
          }
        }
        if (!hasUnreapedAgyChild) {
          if (safeKillPid(sup.pid, 'SIGSTOP', killImpl)) {
            pausedMap.set(sup.pid, sup);
          }
        }
      }
    };

    const termSteps = Math.max(1, Math.ceil(agyTermMs / Math.max(10, pollIntervalMs)));
    for (let i = 0; i < termSteps; i++) {
      agyProcs = detectAgy();
      treeRows = readTree();
      pauseReapedDirectParents(agyProcs, treeRows);
      for (const proc of agyProcs) {
        knownAgyPids.add(proc.pid);
        if (!stoppedAgySet.has(proc.pid) && safeKillPid(proc.pid, 'SIGTERM', killImpl)) {
          stoppedAgySet.add(proc.pid);
        }
      }
      const allDirectPaused = discovered.directParentSupervisors.every((s) => pausedMap.has(s.pid));
      if (agyProcs.length === 0 && allDirectPaused) {
        break;
      }
      sleepImpl(pollIntervalMs);
    }

    agyProcs = detectAgy();
    if (agyProcs.length > 0) {
      const killSteps = Math.max(1, Math.ceil(agyKillWaitMs / Math.max(10, pollIntervalMs)));
      for (let i = 0; i < killSteps; i++) {
        agyProcs = detectAgy();
        treeRows = readTree();
        pauseReapedDirectParents(agyProcs, treeRows);
        if (agyProcs.length === 0) break;
        for (const proc of agyProcs) {
          knownAgyPids.add(proc.pid);
          if (safeKillPid(proc.pid, 'SIGKILL', killImpl)) {
            stoppedAgySet.add(proc.pid);
          }
        }
        sleepImpl(pollIntervalMs);
      }
    }

    let newlyPausedDirectCount = 0;
    for (const sup of discovered.directParentSupervisors) {
      if (!pausedMap.has(sup.pid) && safeKillPid(sup.pid, 'SIGSTOP', killImpl)) {
        pausedMap.set(sup.pid, sup);
        newlyPausedDirectCount += 1;
      }
    }

    let remaining = detectAgy();
    if (remaining.length > 0 && newlyPausedDirectCount > 0) {
      const postPauseSteps = Math.max(1, Math.ceil(agyKillWaitMs / Math.max(10, pollIntervalMs)));
      for (let i = 0; i < postPauseSteps; i++) {
        for (const proc of remaining) {
          knownAgyPids.add(proc.pid);
          const sig = i === 0 ? 'SIGTERM' : 'SIGKILL';
          if (safeKillPid(proc.pid, sig, killImpl)) {
            stoppedAgySet.add(proc.pid);
          }
        }
        sleepImpl(pollIntervalMs);
        remaining = detectAgy();
        if (remaining.length === 0) break;
      }
    }

    if (remaining.length > 0) {
      return {
        ok: false,
        remainingAgyPids: remaining.map((p) => p.pid),
        stoppedAgyPids: [...stoppedAgySet],
        pausedSupervisors: [...pausedMap.values()],
        error: `自动停止后台 agy CLI 超时，仍有残留进程 (PID: ${remaining.map((p) => p.pid).join(', ')})，已恢复守护进程并中止切号`,
      };
    }

    return {
      ok: true,
      remainingAgyPids: [],
      stoppedAgyPids: [...stoppedAgySet],
      pausedSupervisors: [...pausedMap.values()],
    };
  } catch (err) {
    return {
      ok: false,
      remainingAgyPids: [],
      stoppedAgyPids: [...stoppedAgySet],
      pausedSupervisors: [...pausedMap.values()],
      error: err?.message || '自动停止后台 agy CLI 过程发生异常，已恢复守护进程并中止切号',
    };
  }
}

function findRunningTargetPids(targetAppPath, mode = 'all', options = {}) {
  if (!targetAppPath) return [];
  const execImpl = options.execFileSync || execFileSync;
  const resolvedApp = path.resolve(String(targetAppPath));
  const prefixes = new Set([resolvedApp.replace(/\/+$/, '') + '/']);
  const execs = new Set([path.join(resolvedApp, 'Contents', 'MacOS', 'Antigravity')]);
  try {
    const realApp = fs.realpathSync(resolvedApp);
    prefixes.add(realApp.replace(/\/+$/, '') + '/');
    execs.add(path.join(realApp, 'Contents', 'MacOS', 'Antigravity'));
  } catch {}
  try {
    const realExec = fs.realpathSync(path.join(resolvedApp, 'Contents', 'MacOS', 'Antigravity'));
    execs.add(realExec);
  } catch {}

  const selfPids = new Set([process.pid, ...(Array.isArray(options.excludePids) ? options.excludePids : [])]);
  let rows = [];
  try {
    rows = listPsProcesses(execImpl);
  } catch {
    return [];
  }

  const pids = [];
  for (const row of rows) {
    if (selfPids.has(row.pid)) continue;
    const cmd = row.command;
    let isMain = false;
    for (const ex of execs) {
      if (cmd === ex || cmd.startsWith(ex + ' ')) {
        isMain = true;
        break;
      }
    }
    let isUnderApp = false;
    for (const pref of prefixes) {
      if (cmd.startsWith(pref)) {
        isUnderApp = true;
        break;
      }
    }
    if (mode === 'main' ? isMain : (isMain || isUnderApp)) {
      pids.push(row.pid);
    }
  }
  return pids;
}

function sleepMs(ms) {
  if (ms <= 0) return;
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function safeKillPid(pid, signal, killImpl = process.kill) {
  try {
    killImpl(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Zero-survivor exit barrier matching scripts/lib/target-app-lifecycle.sh:
 * 1. Wait briefly for graceful `app.quit()` initiated by Electron main process
 * 2. SIGTERM main process(es) -> wait
 * 3. SIGTERM remaining helper / language_server / sidecar processes -> wait
 * 4. SIGKILL any stubborn survivors -> wait until zero processes remain
 */
function stopTargetAppProcesses(targetAppPath, options = {}) {
  const pollIntervalMs = Number.isFinite(options.pollIntervalMs) ? options.pollIntervalMs : 100;
  const initialGraceMs = Number.isFinite(options.initialGraceMs) ? options.initialGraceMs : 2000;
  const mainTermMs = Number.isFinite(options.mainTermMs) ? options.mainTermMs : 2500;
  const allTermMs = Number.isFinite(options.allTermMs) ? options.allTermMs : 1500;
  const killWaitMs = Number.isFinite(options.killWaitMs) ? options.killWaitMs : 2500;
  const killImpl = options.killImpl || process.kill;
  const sleepImpl = options.sleepImpl || sleepMs;
  const findPids = options.findPidsImpl || ((m) => findRunningTargetPids(targetAppPath, m, options));

  const waitUntilZero = (budgetMs) => {
    const steps = Math.max(1, Math.ceil(budgetMs / Math.max(10, pollIntervalMs)));
    for (let i = 0; i < steps; i++) {
      const rem = findPids('all');
      if (rem.length === 0) return [];
      sleepImpl(pollIntervalMs);
    }
    return findPids('all');
  };

  let rem = findPids('all');
  if (rem.length === 0) return { ok: true, remaining: [] };

  rem = waitUntilZero(initialGraceMs);
  if (rem.length === 0) return { ok: true, remaining: [] };

  const mainPids = findPids('main');
  if (mainPids.length > 0) {
    for (const pid of mainPids) safeKillPid(pid, 'SIGTERM', killImpl);
    rem = waitUntilZero(mainTermMs);
    if (rem.length === 0) return { ok: true, remaining: [] };
  }

  for (const pid of rem) safeKillPid(pid, 'SIGTERM', killImpl);
  rem = waitUntilZero(allTermMs);
  if (rem.length === 0) return { ok: true, remaining: [] };

  const killSteps = Math.max(1, Math.ceil(killWaitMs / Math.max(10, pollIntervalMs)));
  for (let i = 0; i < killSteps; i++) {
    rem = findPids('all');
    if (rem.length === 0) return { ok: true, remaining: [] };
    for (const pid of rem) safeKillPid(pid, 'SIGKILL', killImpl);
    sleepImpl(pollIntervalMs);
  }

  rem = findPids('all');
  if (rem.length > 0) {
    return {
      ok: false,
      remaining: rem,
      error: `等待旧进程退出超时，仍有残留进程 (PID: ${rem.join(', ')})，请手动退出应用后重试`,
    };
  }
  return { ok: true, remaining: [] };
}

function cleanupStaleSingletonLockDir(userDataDir, killImpl = process.kill) {
  const dir = userDataDir ? path.resolve(String(userDataDir)) : getDefaultUserDataDir();
  const lockPath = path.join(dir, 'SingletonLock');
  let st;
  try {
    st = fs.lstatSync(lockPath);
  } catch {
    return { cleaned: false, reason: 'no_lock', dir };
  }
  if (!st || !st.isSymbolicLink()) {
    return { cleaned: false, reason: 'no_lock', dir };
  }
  let target = '';
  try {
    target = fs.readlinkSync(lockPath);
  } catch {
    return { cleaned: false, reason: 'unreadable_lock', dir };
  }
  const match = String(target).match(/-(\d+)$/);
  if (!match) return { cleaned: false, reason: 'unrecognized_target', dir };
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { cleaned: false, reason: 'unrecognized_target', dir };
  }
  try {
    killImpl(pid, 0);
    return { cleaned: false, reason: 'owner_alive', pid, dir };
  } catch (err) {
    if (!err || err.code !== 'ESRCH') {
      return { cleaned: false, reason: 'owner_alive', pid, dir };
    }
  }
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try {
      fs.unlinkSync(path.join(dir, name));
    } catch {}
  }
  return { cleaned: true, pid, dir };
}

function unlinkIfExists(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch {}
  return false;
}

/**
 * Clean strictly account-bound local residue after all processes have exited:
 * 1. `~/.gemini/jetski-standalone-oauth-token` and `~/.gemini/cache/antigravity-keyring-unavailable`
 *    (prevents `compositeTokenStorage` from cross-account merge-healing).
 * 2. `~/Library/Application Support/Antigravity/credential-user-scope`
 *    (exact mirror of `authstore.ClearSavedScope()` so plugin Keychain scope rebuilds for the new user).
 * 3. Account-specific keys inside `~/Library/Application Support/Antigravity/app_storage.json`
 *    (`agy.onboarding.lastLoginUsername`, `agy.onboarding.lastLoginIsGcpTos`, and cached Mendel flags),
 *    preserving window layout, pinned conversations, and shared history.
 *
 * Intentionally preserves:
 * - `installation_id` & `antigravity_state.pbtxt`
 * - Shared conversation history (`conversations/`, `brain/`, `conversation_summaries.db`)
 * - Chromium `Antigravity Safe Storage` and `Partitions/hub-browser-*`
 */
function cleanupAccountLocalResidue(options = {}) {
  const homeDir = options.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const userDataDir = options.userDataDir
    ? path.resolve(options.userDataDir)
    : getDefaultUserDataDir(process.platform, process.env, homeDir);
  const geminiRoot = options.geminiDir
    ? path.resolve(options.geminiDir)
    : path.join(homeDir, '.gemini');

  const removedFallbackToken = unlinkIfExists(path.join(geminiRoot, 'jetski-standalone-oauth-token'));
  const removedAppFallbackToken = unlinkIfExists(path.join(geminiRoot, 'antigravity', 'antigravity-oauth-token'));
  const removedCliOauthToken = unlinkIfExists(path.join(geminiRoot, 'antigravity-cli', 'antigravity-oauth-token'));
  const removedCliStandaloneToken = unlinkIfExists(path.join(geminiRoot, 'antigravity-cli', 'jetski-standalone-oauth-token'));
  const removedCliFallbackToken = removedCliOauthToken || removedCliStandaloneToken;
  const removedRootKeyringMarker = unlinkIfExists(path.join(geminiRoot, 'cache', 'antigravity-keyring-unavailable'));
  const removedAppKeyringMarker = unlinkIfExists(path.join(geminiRoot, 'antigravity', 'cache', 'antigravity-keyring-unavailable'));
  const removedCliKeyringMarker = unlinkIfExists(path.join(geminiRoot, 'antigravity-cli', 'cache', 'antigravity-keyring-unavailable'));
  const removedKeyringMarker = removedRootKeyringMarker || removedAppKeyringMarker || removedCliKeyringMarker;
  const removedCredentialScope = unlinkIfExists(path.join(userDataDir, 'credential-user-scope'));

  const appStoragePath = path.join(userDataDir, 'app_storage.json');
  const clearedAppStorageKeys = [];
  let appliedOnboardingTarget = null;
  const onboardingTarget = options.onboardingTarget && typeof options.onboardingTarget === 'object'
    ? options.onboardingTarget
    : null;
  const targetUsername = typeof onboardingTarget?.username === 'string' ? onboardingTarget.username.trim() : '';
  const targetIsGcpTos = normalizeOnboardingIsGcpTos(onboardingTarget?.isGcpTos);

  if (fs.existsSync(appStoragePath)) {
    const readRes = readJsonFileSafe(appStoragePath, null);
    if (readRes.ok && readRes.data && typeof readRes.data === 'object' && !Array.isArray(readRes.data)) {
      let dirty = false;
      for (const key of [...MENDEL_APP_STORAGE_KEYS, ...LEGACY_ONBOARDING_APP_STORAGE_KEYS]) {
        if (Object.prototype.hasOwnProperty.call(readRes.data, key)) {
          delete readRes.data[key];
          clearedAppStorageKeys.push(key);
          dirty = true;
        }
      }
      if (targetUsername) {
        const nextGcpTos = targetIsGcpTos || 'false';
        if (readRes.data['agy.onboarding.lastLoginUsername'] !== targetUsername) {
          readRes.data['agy.onboarding.lastLoginUsername'] = targetUsername;
          dirty = true;
        }
        if (readRes.data['agy.onboarding.lastLoginIsGcpTos'] !== nextGcpTos) {
          readRes.data['agy.onboarding.lastLoginIsGcpTos'] = nextGcpTos;
          dirty = true;
        }
        appliedOnboardingTarget = { username: targetUsername, isGcpTos: nextGcpTos };
      } else {
        for (const key of ONBOARDING_APP_STORAGE_KEYS) {
          if (Object.prototype.hasOwnProperty.call(readRes.data, key)) {
            delete readRes.data[key];
            clearedAppStorageKeys.push(key);
            dirty = true;
          }
        }
      }
      if (dirty) {
        writeJsonFileAtomic(appStoragePath, readRes.data, 0o600);
      }
    }
  }

  const agDir = options.agDir
    ? path.resolve(options.agDir)
    : (options.geminiDir ? path.join(geminiRoot, 'antigravity') : getDefaultAgDir(process.env, homeDir));
  const archiveV2Path = path.join(agDir, 'token_usage_archive_v2.json');
  let clearedArchivePlanStatus = false;
  if (fs.existsSync(archiveV2Path)) {
    const archRes = readJsonFileSafe(archiveV2Path, null);
    if (archRes.ok && archRes.data && typeof archRes.data === 'object' && !Array.isArray(archRes.data) && archRes.data.planStatus) {
      archRes.data.planStatus = null;
      if (writeJsonFileAtomic(archiveV2Path, archRes.data, 0o600).ok) {
        clearedArchivePlanStatus = true;
      }
    }
  }

  return {
    removedFallbackToken,
    removedAppFallbackToken,
    removedCliFallbackToken,
    removedKeyringMarker,
    removedCredentialScope,
    clearedAppStorageKeys,
    appliedOnboardingTarget,
    clearedArchivePlanStatus,
  };
}

function buildCleanRelaunchEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of RELAUNCH_STRIP_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

function relaunchTargetApp(targetAppPath, options = {}) {
  if (!targetAppPath) return { ok: false, error: '未指定要重新启动的应用路径' };
  const spawnImpl = options.spawnImpl || spawn;
  const cleanEnv = buildCleanRelaunchEnv(options.env || process.env);
  try {
    const child = spawnImpl('/usr/bin/open', ['-n', targetAppPath], {
      detached: true,
      stdio: 'ignore',
      env: cleanEnv,
    });
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || '重新启动应用失败' };
  }
}

function isPidAlive(pid, killImpl = process.kill) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    killImpl(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code !== 'ESRCH');
  }
}

function acquireColdLock(options = {}) {
  const lockPath = getColdLockPath(options);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, time: new Date().toISOString() }));
    fs.closeSync(fd);
    return { ok: true, lockPath };
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const existing = readJsonFileSafe(lockPath, null);
      const stale = (() => {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > 60000) return true;
        } catch {
          return true;
        }
        const ownerPid = Number(existing?.data?.pid || 0);
        if (ownerPid > 0 && !isPidAlive(ownerPid, options.killImpl)) return true;
        return false;
      })();
      if (stale) {
        unlinkIfExists(lockPath);
        try {
          const fd = fs.openSync(lockPath, 'wx', 0o600);
          fs.writeSync(fd, JSON.stringify({ pid: process.pid, time: new Date().toISOString() }));
          fs.closeSync(fd);
          return { ok: true, lockPath };
        } catch {}
      }
      return { ok: false, error: '已有账号冷切换任务正在执行，请稍候' };
    }
    return { ok: false, error: err?.message || '获取冷切换互斥锁失败' };
  }
}

function releaseColdLock(options = {}) {
  unlinkIfExists(getColdLockPath(options));
}

function appendColdLog(stateDir, msg) {
  try {
    const logPath = path.join(getRuntimeDir({ stateDir }), COLD_LOG_FILE_NAME);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

/**
 * Execute a cold account job AFTER all target app processes have exited.
 * Always writes a non-sensitive result JSON and (when `relaunch !== false`)
 * relaunches the target app even if an error occurred after shutdown.
 */
function executeColdAccountJob(job, options = {}) {
  const action = String(job?.action || '');
  const stateDir = job?.stateDir ? path.resolve(job.stateDir) : getDefaultStateDir();
  const homeDir = job?.homeDir ? path.resolve(job.homeDir) : os.homedir();
  const userDataDir = job?.userDataDir
    ? path.resolve(job.userDataDir)
    : getDefaultUserDataDir(process.platform, process.env, homeDir);
  const geminiDir = job?.geminiDir
    ? path.resolve(job.geminiDir)
    : path.join(homeDir, '.gemini');
  const appBundlePath = job?.appBundlePath ? path.resolve(job.appBundlePath) : '';
  const shouldRelaunch = options.relaunch !== false && Boolean(appBundlePath);

  if (appBundlePath && !options.allowOfficialForTest && isOfficialAntigravityBundle(appBundlePath)) {
    return { ok: false, error: '安全拦截：禁止对官方原版 Antigravity.app 执行进程关闭或冷切重启' };
  }

  const kc = options.keychain || createMacOsKeychainAdapter(options.execFileSync || execFileSync);
  const commonOpts = { ...options, stateDir, userDataDir, geminiDir, homeDir };
  const autoManageAgy = Boolean(job?.autoManageAgy === true || options.autoManageAgy === true);
  let pausedSupervisorsToResume = [];
  let stoppedAgyPidsRecorded = [];

  try {
    recoverStalePausedSupervisors(commonOpts);
  } catch {}

  const finalize = (result, { suppressRelaunch = false } = {}) => {
    let resumedSupervisorPids = [];
    if (pausedSupervisorsToResume.length > 0) {
      resumedSupervisorPids = resumePausedSupervisors(pausedSupervisorsToResume, commonOpts);
      pausedSupervisorsToResume = [];
      appendColdLog(stateDir, `resumed supervisors: ${resumedSupervisorPids.join(', ') || 'none'}`);
    } else if (autoManageAgy && fs.existsSync(getColdPausedPath({ stateDir }))) {
      const ledgerRes = readJsonFileSafe(getColdPausedPath({ stateDir }), null);
      const ledgerEntries = Array.isArray(ledgerRes?.data?.supervisors) ? ledgerRes.data.supervisors : [];
      if (ledgerEntries.length > 0) {
        resumedSupervisorPids = resumePausedSupervisors(ledgerEntries, commonOpts);
        appendColdLog(stateDir, `resumed supervisors from ledger: ${resumedSupervisorPids.join(', ') || 'none'}`);
      } else {
        unlinkIfExists(getColdPausedPath({ stateDir }));
      }
    }
    const agyManaged = autoManageAgy
      ? {
          autoManageAgy: true,
          stoppedAgyPids: stoppedAgyPidsRecorded,
          stoppedAgyCount: stoppedAgyPidsRecorded.length,
          resumedSupervisorPids,
          resumedSupervisorCount: resumedSupervisorPids.length,
        }
      : undefined;
    const record = {
      ...result,
      ...(agyManaged ? { agyManaged } : {}),
      action,
      completedAt: new Date().toISOString(),
    };
    writeJsonFileAtomic(getColdResultPath({ stateDir }), record, 0o600);
    releaseColdLock({ stateDir });
    if (shouldRelaunch && !suppressRelaunch) {
      if (options.sleepImpl) options.sleepImpl(300);
      else sleepMs(300);
      const relaunchRes = relaunchTargetApp(appBundlePath, options);
      appendColdLog(stateDir, `relaunch ${appBundlePath}: ok=${relaunchRes.ok}`);
      record.relaunched = relaunchRes.ok;
      if (!relaunchRes.ok && !record.error) {
        record.error = relaunchRes.error;
      }
    }
    return record;
  };

  const lockRes = acquireColdLock({ stateDir, killImpl: options.killImpl });
  if (!lockRes.ok) {
    return { ok: false, action, error: lockRes.error };
  }

  appendColdLog(stateDir, `start cold job action=${action} target=${job?.targetId || '-'} autoManageAgy=${autoManageAgy}`);

  try {
    if (action !== 'switch' && action !== 'prepare-add') {
      return finalize({ ok: false, error: `未知的冷切换动作: ${action}` });
    }

    // 1. Wait for target app + language_server + sidecars zero-survivor exit barrier
    if (appBundlePath && options.skipStop !== true) {
      const stopRes = stopTargetAppProcesses(appBundlePath, commonOpts);
      if (!stopRes.ok) {
        appendColdLog(stateDir, `stop failed: ${stopRes.error}`);
        const mainAlive = options.findPidsImpl
          ? options.findPidsImpl('main').length > 0
          : findRunningTargetPids(appBundlePath, 'main', commonOpts).length > 0;
        return finalize({ ok: false, error: stopRes.error }, { suppressRelaunch: mainAlive });
      }
      cleanupStaleSingletonLockDir(userDataDir, options.killImpl || process.kill);
    }

    // 2. Quiesce running agy CLI + supervisors when autoManageAgy is enabled; otherwise enforce strict pre-flight check
    if (autoManageAgy) {
      const quiesceRes = quiesceAgyAndSupervisors({
        ...commonOpts,
        excludePids: [
          ...(Array.isArray(options.excludePids) ? options.excludePids : []),
          ...(Number.isSafeInteger(job?.parentPid) && job.parentPid > 0 ? [job.parentPid] : []),
        ],
      });
      pausedSupervisorsToResume = Array.isArray(quiesceRes.pausedSupervisors) ? quiesceRes.pausedSupervisors : [];
      stoppedAgyPidsRecorded = Array.isArray(quiesceRes.stoppedAgyPids) ? quiesceRes.stoppedAgyPids : [];
      appendColdLog(
        stateDir,
        `quiesce agy: ok=${quiesceRes.ok} stoppedAgy=[${stoppedAgyPidsRecorded.join(',')}] pausedSup=[${pausedSupervisorsToResume.map((s) => s.pid).join(',')}]`
      );
      if (!quiesceRes.ok) {
        return finalize({
          ok: false,
          code: 'AGY_CLI_RUNNING',
          agyCliPids: quiesceRes.remainingAgyPids || [],
          error: quiesceRes.error,
        });
      }
    } else {
      const agyProcs = options.detectAgyCliImpl
        ? options.detectAgyCliImpl()
        : detectRunningAgyCliProcesses(commonOpts);
      if (Array.isArray(agyProcs) && agyProcs.length > 0) {
        const pids = agyProcs.map((p) => p.pid).join(', ');
        const errMsg = `检测到终端正在运行 agy CLI（PID: ${pids}），已中止账号切换以避免钥匙串并发覆盖`;
        appendColdLog(stateDir, errMsg);
        return finalize({ ok: false, code: 'AGY_CLI_RUNNING', agyCliPids: agyProcs.map((p) => p.pid), error: errMsg });
      }
    }

    const registry = loadProfilesRegistry({ stateDir });
    const outgoingOnboarding = readOnboardingStateFromAppStorage(userDataDir);

    if (action === 'switch') {
      const targetId = sanitizeProfileId(job.targetId);
      if (!targetId) {
        return finalize({ ok: false, error: '未指定目标账号' });
      }
      const targetProfile = registry.profiles.find((p) => p.id === targetId);
      if (!targetProfile) {
        return finalize({ ok: false, error: '未找到目标账号快照' });
      }

      const targetSecret = kc.get(VAULT_KEYCHAIN_SERVICE, targetId);
      if (!targetSecret) {
        return finalize({ ok: false, error: '钥匙串中未找到目标账号的备份凭据，请重新登录后保存' });
      }
      const targetSecretEmail = extractEmailHintFromSecret(targetSecret);
      const expectedTargetEmail =
        normalizeEmail(targetProfile.email) || (targetId.includes('@') ? normalizeEmail(targetId) : '');
      if (targetSecretEmail && expectedTargetEmail && targetSecretEmail !== expectedTargetEmail) {
        appendColdLog(
          stateDir,
          `switch aborted: vault mismatch target=${targetId} expected=${expectedTargetEmail} actual=${targetSecretEmail}`
        );
        return finalize({
          ok: false,
          code: 'VAULT_IDENTITY_MISMATCH',
          targetId,
          expectedEmail: expectedTargetEmail,
          actualEmail: targetSecretEmail,
          error: `目标账号快照 (${expectedTargetEmail}) 对应的钥匙串凭据实际属于 ${targetSecretEmail}，已中止切换以防串号。请删除该异常快照后重新登录并保存`,
        });
      }
      const targetFp = computeTokenFingerprint(targetSecret);

      // Backup current active slot first so refreshed tokens are never lost
      const activeSecret = kc.get(ACTIVE_KEYCHAIN_SERVICE, ACTIVE_KEYCHAIN_ACCOUNT);
      let autoSavedPrevious = false;
      let previousProfile = null;
      if (activeSecret) {
        const activeFp = computeTokenFingerprint(activeSecret);
        if (activeFp !== targetFp) {
          const secretEmail = extractEmailHintFromSecret(activeSecret);
          const jobEmail = normalizeEmail(job.currentEmail);
          const hintEmail = secretEmail || jobEmail;
          const jobMatchesSecret = !secretEmail || !jobEmail || secretEmail === jobEmail;
          const matchedPrev = findMatchingProfile(registry.profiles, {
            activeFingerprint: activeFp,
            currentEmail: hintEmail,
          });
          const outgoingMatchesStorage =
            Boolean(outgoingOnboarding.username) &&
            (!hintEmail || normalizeEmail(outgoingOnboarding.username) === hintEmail);
          const outgoingMeta = outgoingMatchesStorage
            ? {
                onboardingUsername: outgoingOnboarding.username,
                onboardingIsGcpTos: outgoingOnboarding.isGcpTos,
              }
            : {};
          if (matchedPrev && matchedPrev.id !== targetId) {
            previousProfile = upsertProfileWithSecret(registry, kc, activeSecret, {
              email: (jobMatchesSecret && job.currentEmail) ? job.currentEmail : (hintEmail || matchedPrev.email),
              tierName: (jobMatchesSecret && job.currentTierName) ? job.currentTierName : matchedPrev.tierName,
              label: matchedPrev.label,
              ...outgoingMeta,
            });
          } else if (!matchedPrev) {
            previousProfile = upsertProfileWithSecret(registry, kc, activeSecret, {
              email: (jobMatchesSecret && job.currentEmail) ? job.currentEmail : hintEmail,
              tierName: jobMatchesSecret ? (job.currentTierName || '') : '',
              ...outgoingMeta,
            });
            autoSavedPrevious = true;
          }
          const preSave = saveProfilesRegistry(registry, { stateDir });
          if (!preSave.ok) {
            return finalize({ ok: false, error: preSave.error || '回写原账号元数据失败，已中止切换' });
          }
        }
      }

      // Overwrite active Keychain slot atomically via stdin `security -i`
      kc.set(ACTIVE_KEYCHAIN_SERVICE, ACTIVE_KEYCHAIN_ACCOUNT, targetSecret);
      const verifyActive = kc.get(ACTIVE_KEYCHAIN_SERVICE, ACTIVE_KEYCHAIN_ACCOUNT);
      if (!verifyActive || computeTokenFingerprint(verifyActive) !== targetFp) {
        return finalize({ ok: false, error: '写入目标账号钥匙串凭据校验失败' });
      }

      // Restore target account's accepted onboarding identity so Antigravity does not
      // re-prompt the "One last thing before getting started..." modal on every switch.
      const targetOnboardingUsername =
        targetProfile.onboardingUsername ||
        extractRawEmailHintFromSecret(targetSecret) ||
        targetProfile.email ||
        '';
      const targetOnboardingIsGcpTos =
        targetProfile.onboardingIsGcpTos || extractIsGcpTosHintFromSecret(targetSecret);

      // Clean account-scoped local residues (preserving installation_id & shared conversations)
      const residueCleaned = cleanupAccountLocalResidue({
        homeDir,
        userDataDir,
        geminiDir,
        onboardingTarget: targetOnboardingUsername
          ? { username: targetOnboardingUsername, isGcpTos: targetOnboardingIsGcpTos }
          : null,
      });

      // Update outgoing switch-out timestamp & target metadata timestamps after swap succeeds
      const now = new Date().toISOString();
      if (previousProfile && previousProfile.id && previousProfile.id !== targetId) {
        const prevIdx = registry.profiles.findIndex((p) => p.id === previousProfile.id);
        if (prevIdx >= 0) {
          registry.profiles[prevIdx] = {
            ...registry.profiles[prevIdx],
            lastUsedAt: now,
            lastSwitchedOutAt: now,
          };
          previousProfile = registry.profiles[prevIdx];
        }
      }
      const idx = registry.profiles.findIndex((p) => p.id === targetId);
      if (idx >= 0) {
        registry.profiles[idx] = {
          ...registry.profiles[idx],
          lastUsedAt: now,
          tokenFingerprint: targetFp,
          ...(targetOnboardingUsername ? { onboardingUsername: targetOnboardingUsername } : {}),
          ...(targetOnboardingIsGcpTos ? { onboardingIsGcpTos: targetOnboardingIsGcpTos } : {}),
        };
      }
      saveProfilesRegistry(registry, { stateDir });
      const switchedTo = registry.profiles.find((p) => p.id === targetId) || targetProfile;

      appendColdLog(stateDir, `switch success -> ${switchedTo.id}`);
      return finalize({
        ok: true,
        switchedTo,
        previousProfile,
        autoSavedPrevious,
        residueCleaned,
      });
    }

    if (action === 'prepare-add') {
      const activeSecret = kc.get(ACTIVE_KEYCHAIN_SERVICE, ACTIVE_KEYCHAIN_ACCOUNT);
      let backedUpProfile = null;
      if (activeSecret) {
        const secretEmail = extractEmailHintFromSecret(activeSecret);
        const jobEmail = normalizeEmail(job.currentEmail);
        const hintEmail = secretEmail || jobEmail;
        const jobMatchesSecret = !secretEmail || !jobEmail || secretEmail === jobEmail;
        const outgoingMatchesStorage =
          Boolean(outgoingOnboarding.username) &&
          (!hintEmail || normalizeEmail(outgoingOnboarding.username) === hintEmail);
        backedUpProfile = upsertProfileWithSecret(registry, kc, activeSecret, {
          email: (jobMatchesSecret && job.currentEmail) ? job.currentEmail : hintEmail,
          tierName: jobMatchesSecret ? (job.currentTierName || '') : '',
          ...(outgoingMatchesStorage
            ? {
                onboardingUsername: outgoingOnboarding.username,
                onboardingIsGcpTos: outgoingOnboarding.isGcpTos,
              }
            : {}),
        });
        const preSave = saveProfilesRegistry(registry, { stateDir });
        if (!preSave.ok) {
          return finalize({ ok: false, error: preSave.error || '备份当前账号元数据失败，已中止清除操作' });
        }
      }

      // Clear local active Keychain slot ONLY (do not call server-side AuthLogout)
      kc.delete(ACTIVE_KEYCHAIN_SERVICE, ACTIVE_KEYCHAIN_ACCOUNT);
      const stillPresent = typeof kc.has === 'function'
        ? kc.has(ACTIVE_KEYCHAIN_SERVICE, ACTIVE_KEYCHAIN_ACCOUNT)
        : Boolean(kc.get(ACTIVE_KEYCHAIN_SERVICE, ACTIVE_KEYCHAIN_ACCOUNT));
      if (stillPresent) {
        return finalize({ ok: false, error: '清除当前活动钥匙串条目失败，请重试' });
      }

      if (backedUpProfile && backedUpProfile.id) {
        const now = new Date().toISOString();
        const idx = registry.profiles.findIndex((p) => p.id === backedUpProfile.id);
        if (idx >= 0) {
          registry.profiles[idx] = {
            ...registry.profiles[idx],
            lastUsedAt: now,
            lastSwitchedOutAt: now,
          };
          backedUpProfile = registry.profiles[idx];
          saveProfilesRegistry(registry, { stateDir });
        }
      }

      const residueCleaned = cleanupAccountLocalResidue({ homeDir, userDataDir, geminiDir });
      appendColdLog(stateDir, `prepare-add success (backedUp=${backedUpProfile?.id || 'none'})`);
      return finalize({
        ok: true,
        backedUpProfile,
        clearedActive: true,
        residueCleaned,
      });
    }

    return finalize({ ok: false, error: `未知的冷切换动作: ${action}` });
  } catch (err) {
    const errMsg = err?.message || '冷切换账号过程发生异常';
    appendColdLog(stateDir, `error: ${errMsg}`);
    return finalize({ ok: false, error: errMsg });
  } finally {
    if (pausedSupervisorsToResume.length > 0) {
      try {
        resumePausedSupervisors(pausedSupervisorsToResume, commonOpts);
      } catch {}
      pausedSupervisorsToResume = [];
    }
  }
}

function runCli(argv = process.argv.slice(2)) {
  const jobIdx = argv.indexOf('--job');
  const jobPath = jobIdx >= 0 ? argv[jobIdx + 1] : '';
  if (!jobPath || !fs.existsSync(jobPath)) {
    process.exitCode = 1;
    return;
  }
  const readRes = readJsonFileSafe(jobPath, null);
  unlinkIfExists(jobPath);
  if (!readRes.ok || !readRes.data) {
    process.exitCode = 1;
    return;
  }
  const res = executeColdAccountJob(readRes.data);
  if (!res.ok) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  runCli();
}

module.exports = {
  ACTIVE_KEYCHAIN_SERVICE,
  ACTIVE_KEYCHAIN_ACCOUNT,
  VAULT_KEYCHAIN_SERVICE,
  PROFILES_FILE_NAME,
  PROFILES_SCHEMA_VERSION,
  COLD_RESULT_FILE_NAME,
  COLD_LOCK_FILE_NAME,
  COLD_PAUSED_FILE_NAME,
  COLD_HELPER_FILE_NAME,
  COLD_LOG_FILE_NAME,
  MENDEL_APP_STORAGE_KEYS,
  ONBOARDING_APP_STORAGE_KEYS,
  LEGACY_ONBOARDING_APP_STORAGE_KEYS,
  ACCOUNT_SCOPED_APP_STORAGE_KEYS,
  RELAUNCH_STRIP_ENV_KEYS,
  isSupportedPlatform,
  getDefaultStateDir,
  getDefaultUserDataDir,
  getDefaultAgDir,
  isOfficialAntigravityBundle,
  shellEscapeForSecurity,
  isSecurityNotFoundError,
  sanitizeSecurityError,
  createMacOsKeychainAdapter,
  computeTokenFingerprint,
  normalizeEmail,
  sanitizeProfileId,
  sanitizeDisplayLabel,
  sanitizeTierName,
  parseStoredTokenMetadata,
  extractRawEmailHintFromSecret,
  extractEmailHintFromSecret,
  extractIsGcpTosHintFromSecret,
  extractTierHintFromSecret,
  readOnboardingStateFromAppStorage,
  readJsonFileSafe,
  writeJsonFileAtomic,
  getProfilesPath,
  getRuntimeDir,
  getColdResultPath,
  getColdLockPath,
  getColdPausedPath,
  normalizeRegistryEntry,
  loadProfilesRegistry,
  saveProfilesRegistry,
  findMatchingProfile,
  upsertProfileWithSecret,
  listPsProcesses,
  listPsProcessTree,
  detectRunningAgyCliProcesses,
  isKnownDetachedAgySupervisorCommand,
  detectAgySupervisorProcesses,
  resumePausedSupervisors,
  recoverStalePausedSupervisors,
  quiesceAgyAndSupervisors,
  findRunningTargetPids,
  stopTargetAppProcesses,
  cleanupStaleSingletonLockDir,
  cleanupAccountLocalResidue,
  buildCleanRelaunchEnv,
  relaunchTargetApp,
  acquireColdLock,
  releaseColdLock,
  executeColdAccountJob,
};
