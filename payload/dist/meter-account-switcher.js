'use strict';

/**
 * macOS Keychain Cold Account Switcher Orchestrator for 哈基米.app
 *
 * Security & Isolation Guarantees:
 * - Zero plaintext OAuth tokens on disk: saved credentials live strictly inside macOS
 *   Keychain (`antigravity-hakimi-accounts`); `account-profiles-v1.json` stores only
 *   non-sensitive metadata (`id`, `email`, `label`, `tierName`, timestamps, truncated fingerprint).
 * - Minimal in-memory secret exposure: status refreshes use metadata-only Keychain
 *   existence checks (`security find-generic-password` WITHOUT `-w`) instead of reading
 *   all saved plaintext tokens into memory.
 * - Strict cold switching: switching or preparing a new account runs pre-flight checks
 *   (including blocking if `agy` CLI is running), extracts and spawns the detached
 *   `meter-account-cold-helper.js` worker, and instructs Electron to quit cleanly.
 *   The helper waits until zero target processes survive, performs the atomic Keychain +
 *   account-residue swap (keeping `installation_id` and shared conversation history intact),
 *   and relaunches `哈基米.app` with a clean environment.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { getStateDir, getHakimiAppPath, assertNotOfficialAntigravityApp } = require('./asar-engine');
const coldHelper = require('./meter-account-cold-helper');

const {
  ACTIVE_KEYCHAIN_SERVICE,
  ACTIVE_KEYCHAIN_ACCOUNT,
  VAULT_KEYCHAIN_SERVICE,
  PROFILES_FILE_NAME,
  COLD_HELPER_FILE_NAME,
  COLD_LOG_FILE_NAME,
  MENDEL_APP_STORAGE_KEYS,
  ONBOARDING_APP_STORAGE_KEYS,
  LEGACY_ONBOARDING_APP_STORAGE_KEYS,
  isSupportedPlatform,
  getDefaultUserDataDir,
  isOfficialAntigravityBundle,
  shellEscapeForSecurity,
  createMacOsKeychainAdapter,
  computeTokenFingerprint,
  normalizeEmail,
  sanitizeProfileId,
  sanitizeDisplayLabel,
  sanitizeTierName,
  extractRawEmailHintFromSecret,
  extractEmailHintFromSecret,
  extractIsGcpTosHintFromSecret,
  extractTierHintFromSecret,
  readOnboardingStateFromAppStorage,
  readJsonFileSafe,
  writeJsonFileAtomic,
  getProfilesPath: getHelperProfilesPath,
  getRuntimeDir,
  getColdResultPath,
  loadProfilesRegistry: loadHelperProfilesRegistry,
  saveProfilesRegistry: saveHelperProfilesRegistry,
  findMatchingProfile,
  upsertProfileWithSecret,
  detectRunningAgyCliProcesses,
  recoverStalePausedSupervisors,
  cleanupAccountLocalResidue,
  executeColdAccountJob,
} = coldHelper;

const GO_KEYRING_B64_PREFIX = 'go-keyring-base64:';
const SSH_HOST_ID_RE = /^[a-f0-9]{12}$/;

function resolveStateDir(options = {}) {
  return options.stateDir ? path.resolve(options.stateDir) : getStateDir();
}

function getProfilesPath(options = {}) {
  return getHelperProfilesPath({ stateDir: resolveStateDir(options) });
}

function loadProfilesRegistry(options = {}) {
  return loadHelperProfilesRegistry({ stateDir: resolveStateDir(options) });
}

function saveProfilesRegistry(registry, options = {}) {
  return saveHelperProfilesRegistry(registry, { stateDir: resolveStateDir(options) });
}

function resolveKeychain(options = {}) {
  if (options.keychain && typeof options.keychain.get === 'function') {
    return options.keychain;
  }
  return createMacOsKeychainAdapter(options.execFileSync || execFileSync);
}

function ensureSupported(options = {}) {
  const plat = options.platform || process.platform;
  if (!isSupportedPlatform(plat)) {
    return {
      ok: false,
      supported: false,
      error: '账号快捷切换目前仅支持 macOS 系统钥匙串',
      profiles: [],
    };
  }
  return null;
}

function keychainHas(kc, service, account) {
  if (typeof kc.has === 'function') {
    return Boolean(kc.has(service, account));
  }
  return Boolean(kc.get(service, account));
}

function resolveTargetAppBundlePath(options = {}) {
  if (options.appBundlePath) {
    const p = path.resolve(String(options.appBundlePath));
    if (!options.allowOfficialForTest) {
      assertNotOfficialAntigravityApp(p, '账号冷切换重启目标');
    }
    return p;
  }
  // If running inside packaged 哈基米.app Electron main process:
  // <bundle>/Contents/MacOS/Antigravity -> <bundle>
  const execPath = options.execPath || process.execPath || '';
  if (execPath) {
    const macMatch = path.resolve(execPath).match(/^(.+?\.app)\/Contents\/MacOS\/[^/]+$/);
    if (macMatch && macMatch[1]) {
      const detected = macMatch[1];
      if (!isOfficialAntigravityBundle(detected) || options.allowOfficialForTest) {
        return detected;
      }
    }
  }
  const fallback = getHakimiAppPath();
  if (!options.allowOfficialForTest) {
    assertNotOfficialAntigravityApp(fallback, '账号冷切换重启目标');
  }
  return fallback;
}

function resolveNodeRuntime(options = {}) {
  if (options.nodeBin) {
    return { bin: String(options.nodeBin), envExtra: {} };
  }
  const candidates = ['/opt/homebrew/bin/node', '/usr/local/bin/node'];
  const pathEnv = String(process.env.PATH || '');
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, 'node'));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { bin: candidate, envExtra: {} };
      }
    } catch {}
  }
  // Guaranteed fallback inside Electron: run Electron binary in Node mode
  return {
    bin: options.execPath || process.execPath,
    envExtra: { ELECTRON_RUN_AS_NODE: '1' },
  };
}

function readAndConsumeLastColdResult(options = {}) {
  const stateDir = resolveStateDir(options);
  const resPath = getColdResultPath({ stateDir });
  const readRes = readJsonFileSafe(resPath, null);
  if (!readRes.ok || !readRes.data) return null;
  if (options.consumeLastResult === true) {
    try {
      fs.unlinkSync(resPath);
    } catch {}
  }
  return readRes.data;
}

function getAccountsStatus(options = {}) {
  const unsupported = ensureSupported(options);
  if (unsupported) return unsupported;

  const stateDir = resolveStateDir(options);
  try {
    recoverStalePausedSupervisors({ ...options, stateDir });
  } catch {}
  const kc = resolveKeychain(options);
  const registry = loadProfilesRegistry({ stateDir });

  // 1. Metadata-only active check first (avoids reading plaintext secret when live email matches)
  let hasActiveToken = false;
  try {
    hasActiveToken = keychainHas(kc, ACTIVE_KEYCHAIN_SERVICE, ACTIVE_KEYCHAIN_ACCOUNT);
  } catch (err) {
    return {
      ok: false,
      supported: true,
      error: err.message || '检查当前登录凭据失败',
      profiles: registry.profiles.map((p) => ({ ...p, isActive: false, vaultPresent: null })),
    };
  }

  const liveHintEmail = normalizeEmail(options.currentEmail);
  let hintEmail = liveHintEmail;
  let hintTier = sanitizeTierName(options.currentTierName || '');
  let activeFingerprint = null;
  let keychainLiveMismatch = false;
  let activeProfile = hasActiveToken && hintEmail
    ? findMatchingProfile(registry.profiles, { currentEmail: hintEmail })
    : null;

  // Only read active slot secret once if needed to identify an unmapped/unlabelled active token
  if (hasActiveToken && (!hintEmail || !activeProfile)) {
    try {
      const activeSecret = kc.get(ACTIVE_KEYCHAIN_SERVICE, ACTIVE_KEYCHAIN_ACCOUNT);
      if (!activeSecret) {
        hasActiveToken = false;
      } else {
        activeFingerprint = computeTokenFingerprint(activeSecret);
        const secretEmail = extractEmailHintFromSecret(activeSecret);
        const secretTier = extractTierHintFromSecret(activeSecret);
        const emailMatchesHint = !secretEmail || !liveHintEmail || secretEmail === liveHintEmail;
        if (!emailMatchesHint) {
          keychainLiveMismatch = true;
        }
        hintEmail = secretEmail || liveHintEmail;
        hintTier = emailMatchesHint ? (hintTier || secretTier) : secretTier;
        activeProfile = findMatchingProfile(registry.profiles, {
          activeFingerprint,
          currentEmail: hintEmail,
        });
      }
    } catch (err) {
      return {
        ok: false,
        supported: true,
        error: err.message || '读取当前登录凭据失败',
        profiles: registry.profiles.map((p) => ({ ...p, isActive: false, vaultPresent: null })),
      };
    }
  }

  // Sync upgraded/more-specific live tier display name (e.g. Ultra 5x/20x) onto active saved profile
  const isMeaningfulTier = (v) => Boolean(v && v !== '未知' && v !== '未知套餐');
  const tierSyncEmailMatched = Boolean(
    activeProfile &&
    !keychainLiveMismatch &&
    (!activeProfile.email || !hintEmail || activeProfile.email === hintEmail)
  );
  if (tierSyncEmailMatched && isMeaningfulTier(hintTier) && activeProfile.tierName !== hintTier) {
    const idx = registry.profiles.findIndex((p) => p.id === activeProfile.id);
    if (idx >= 0) {
      registry.profiles[idx] = { ...registry.profiles[idx], tierName: hintTier };
      activeProfile = registry.profiles[idx];
      try {
        saveProfilesRegistry(registry, { stateDir });
      } catch {}
    }
  }

  // 2. Metadata-only Vault existence check (NO `-w` plaintext reads for saved profiles!)
  const profiles = registry.profiles.map((p) => {
    let vaultPresent = false;
    try {
      vaultPresent = keychainHas(kc, VAULT_KEYCHAIN_SERVICE, p.id);
    } catch {
      vaultPresent = false;
    }
    const isActive = Boolean(activeProfile && activeProfile.id === p.id);
    return {
      ...p,
      isActive,
      vaultPresent,
    };
  });

  // 3. Detect running agy CLI processes that share ("gemini", "antigravity")
  const agyProcs = options.detectAgyCliImpl
    ? options.detectAgyCliImpl()
    : detectRunningAgyCliProcesses(options);
  const agyCliPids = Array.isArray(agyProcs) ? agyProcs.map((p) => p.pid) : [];

  const lastColdResult = readAndConsumeLastColdResult({
    stateDir,
    consumeLastResult: options.consumeLastResult === true,
  });

  return {
    ok: true,
    supported: true,
    hasActiveToken,
    activeFingerprint: activeFingerprint || activeProfile?.tokenFingerprint || null,
    activeEmail: hintEmail || activeProfile?.email || null,
    activeTierName: sanitizeTierName(hintTier || activeProfile?.tierName || ''),
    activeProfileId: activeProfile ? activeProfile.id : null,
    currentUnsaved: Boolean(hasActiveToken && !activeProfile),
    keychainLiveMismatch,
    liveSessionEmail: keychainLiveMismatch ? liveHintEmail : null,
    agyCliRunning: agyCliPids.length > 0,
    agyCliPids,
    lastColdResult,
    profiles,
  };
}

function saveCurrentAccount(payload = {}, options = {}) {
  const unsupported = ensureSupported(options);
  if (unsupported) return unsupported;

  const stateDir = resolveStateDir(options);
  try {
    recoverStalePausedSupervisors({ ...options, stateDir });
  } catch {}
  const kc = resolveKeychain(options);
  const registry = loadProfilesRegistry({ stateDir });

  let activeSecret = null;
  try {
    activeSecret = kc.get(ACTIVE_KEYCHAIN_SERVICE, ACTIVE_KEYCHAIN_ACCOUNT);
  } catch (err) {
    return { ok: false, supported: true, error: err.message || '读取当前登录凭据失败' };
  }
  if (!activeSecret) {
    return { ok: false, supported: true, error: '当前未检测到已登录的账号凭据' };
  }

  try {
    const rawEmail = payload.email || payload.currentEmail || options.currentEmail || '';
    const secretEmail = extractEmailHintFromSecret(activeSecret);
    const normMetaEmail = normalizeEmail(rawEmail);
    const normEmail = secretEmail || normMetaEmail;
    const metaMatchesSecret = !secretEmail || !normMetaEmail || secretEmail === normMetaEmail;
    const userDataDir = options.userDataDir
      ? path.resolve(options.userDataDir)
      : getDefaultUserDataDir(process.platform, process.env, options.homeDir || os.homedir());
    const currentOnboarding = readOnboardingStateFromAppStorage(userDataDir);
    const onboardingMatches =
      Boolean(currentOnboarding.username) &&
      (!normEmail || normalizeEmail(currentOnboarding.username) === normEmail);
    const entry = upsertProfileWithSecret(registry, kc, activeSecret, {
      email: metaMatchesSecret ? rawEmail : secretEmail,
      label: payload.label,
      tierName: metaMatchesSecret ? (payload.tierName || payload.currentTierName || options.currentTierName || '') : '',
      ...(onboardingMatches
        ? {
            onboardingUsername: currentOnboarding.username,
            onboardingIsGcpTos: currentOnboarding.isGcpTos,
          }
        : {}),
    });
    const writeRes = saveProfilesRegistry(registry, { stateDir });
    if (!writeRes.ok) {
      return { ok: false, supported: true, error: writeRes.error || '保存账号列表元数据失败' };
    }
    return {
      ok: true,
      supported: true,
      profile: entry,
      status: getAccountsStatus({
        ...options,
        stateDir,
        currentEmail: entry.email,
        currentTierName: entry.tierName,
      }),
    };
  } catch (err) {
    return { ok: false, supported: true, error: err.message || '保存当前账号失败' };
  }
}

function checkAgyCliPreFlight(options = {}) {
  const agyProcs = options.detectAgyCliImpl
    ? options.detectAgyCliImpl()
    : detectRunningAgyCliProcesses(options);
  if (Array.isArray(agyProcs) && agyProcs.length > 0) {
    const pids = agyProcs.map((p) => p.pid);
    return {
      ok: false,
      supported: true,
      code: 'AGY_CLI_RUNNING',
      agyCliRunning: true,
      agyCliPids: pids,
      error: `检测到终端正在运行 agy CLI（PID: ${pids.join(', ')}），请先退出 agy 后再切换账号，避免并发抢写钥匙串`,
    };
  }
  return null;
}

function stageAndSpawnColdHelper(job, options = {}) {
  const stateDir = resolveStateDir(options);
  const runtimeDir = getRuntimeDir({ stateDir });
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });

  const helperSrcPath = path.join(__dirname, 'meter-account-cold-helper.js');
  const stagedHelperPath = path.join(runtimeDir, COLD_HELPER_FILE_NAME);
  const helperCode = fs.readFileSync(helperSrcPath, 'utf8');
  fs.writeFileSync(stagedHelperPath, helperCode, { encoding: 'utf8', mode: 0o700 });

  const jobFilePath = path.join(runtimeDir, `cold-switch-job-${Date.now()}-${process.pid}.json`);
  const writeJob = writeJsonFileAtomic(jobFilePath, job, 0o600);
  if (!writeJob.ok) {
    throw new Error(writeJob.error || '写入冷切换任务清单失败');
  }

  const runtime = resolveNodeRuntime(options);
  const spawnImpl = options.spawnImpl || spawn;
  const logPath = path.join(runtimeDir, COLD_LOG_FILE_NAME);
  let logFd = 'ignore';
  try {
    logFd = fs.openSync(logPath, 'a', 0o600);
  } catch {
    logFd = 'ignore';
  }
  try {
    const child = spawnImpl(runtime.bin, [stagedHelperPath, '--job', jobFilePath], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env, ...runtime.envExtra },
    });
    if (child && typeof child.unref === 'function') {
      child.unref();
    }
    return { ok: true, pid: child?.pid || null, stagedHelperPath, jobFilePath, runtimeBin: runtime.bin };
  } finally {
    if (typeof logFd === 'number') {
      try { fs.closeSync(logFd); } catch {}
    }
  }
}

/**
 * Initiate a strict cold account switch:
 * 1. Pre-flight validates platform, target profile, Vault presence (metadata-only), and no running `agy` CLI.
 * 2. Extracts & spawns detached `cold-switch-helper.js` (contains ZERO secrets in job JSON).
 * 3. Returns `{ ok: true, coldSwitching: true, ... }` so Electron main process immediately quits cleanly
 *    and lets the helper perform zero-survivor swap + clean relaunch.
 */
function startColdSwitchAccount(payload = {}, options = {}) {
  const unsupported = ensureSupported(options);
  if (unsupported) return unsupported;

  const autoManageAgy = Boolean(payload?.autoManageAgy === true || options.autoManageAgy === true);
  if (!autoManageAgy) {
    const agyBlocked = checkAgyCliPreFlight(options);
    if (agyBlocked) return agyBlocked;
  }

  const targetId = sanitizeProfileId(payload.targetId || payload.id);
  if (!targetId) {
    return { ok: false, supported: true, error: '未指定目标账号' };
  }

  const stateDir = resolveStateDir(options);
  try {
    recoverStalePausedSupervisors({ ...options, stateDir });
  } catch {}
  const kc = resolveKeychain(options);
  const registry = loadProfilesRegistry({ stateDir });
  const targetProfile = registry.profiles.find((p) => p.id === targetId);
  if (!targetProfile) {
    return { ok: false, supported: true, error: '未找到目标账号快照' };
  }

  try {
    if (!keychainHas(kc, VAULT_KEYCHAIN_SERVICE, targetId)) {
      return { ok: false, supported: true, error: '钥匙串中未找到目标账号的备份凭据，请重新登录后保存' };
    }
  } catch (err) {
    return { ok: false, supported: true, error: err.message || '检查目标账号钥匙串凭据失败' };
  }

  // Prevent no-op cold restart if already on target email
  const rawCurrentEmail = String(payload.currentEmail || options.currentEmail || '').trim();
  const currentEmail = normalizeEmail(rawCurrentEmail);
  if (currentEmail && (targetProfile.email === currentEmail || (!targetProfile.email && targetProfile.id === currentEmail))) {
    return { ok: false, supported: true, error: '当前已经登录该账号' };
  }

  let appBundlePath;
  try {
    appBundlePath = resolveTargetAppBundlePath(options);
  } catch (err) {
    return { ok: false, supported: true, error: err.message || '无法定位当前应用包路径' };
  }

  const homeDir = options.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const userDataDir = options.userDataDir
    ? path.resolve(options.userDataDir)
    : getDefaultUserDataDir(process.platform, process.env, homeDir);
  const geminiDir = options.geminiDir
    ? path.resolve(options.geminiDir)
    : path.join(homeDir, '.gemini');

  const job = {
    action: 'switch',
    targetId,
    autoManageAgy,
    currentEmail: rawCurrentEmail || currentEmail,
    currentTierName: sanitizeTierName(payload.currentTierName || options.currentTierName || ''),
    appBundlePath,
    stateDir,
    userDataDir,
    geminiDir,
    homeDir,
    parentPid: process.pid,
    createdAt: new Date().toISOString(),
  };

  try {
    const spawned = stageAndSpawnColdHelper(job, { ...options, stateDir });
    return {
      ok: true,
      supported: true,
      coldSwitching: true,
      targetProfile,
      helperPid: spawned.pid,
      appBundlePath,
    };
  } catch (err) {
    return { ok: false, supported: true, error: err.message || '启动冷切换进程失败' };
  }
}

/**
 * Initiate a strict cold "Add New Account" flow:
 * 1. Pre-flight validates platform and blocks if `agy` CLI is running.
 * 2. Spawns detached helper to wait for zero-survivor exit, back up the outgoing active
 *    Keychain slot to Vault (without calling server-side AuthLogout), clear only the local
 *    active slot + account-scoped residue, and relaunch cleanly onto the official Google login screen.
 */
function startColdPrepareAddAccount(payload = {}, options = {}) {
  const unsupported = ensureSupported(options);
  if (unsupported) return unsupported;

  const autoManageAgy = Boolean(payload?.autoManageAgy === true || options.autoManageAgy === true);
  if (!autoManageAgy) {
    const agyBlocked = checkAgyCliPreFlight(options);
    if (agyBlocked) return agyBlocked;
  }

  const stateDir = resolveStateDir(options);
  try {
    recoverStalePausedSupervisors({ ...options, stateDir });
  } catch {}
  let appBundlePath;
  try {
    appBundlePath = resolveTargetAppBundlePath(options);
  } catch (err) {
    return { ok: false, supported: true, error: err.message || '无法定位当前应用包路径' };
  }

  const homeDir = options.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const userDataDir = options.userDataDir
    ? path.resolve(options.userDataDir)
    : getDefaultUserDataDir(process.platform, process.env, homeDir);
  const geminiDir = options.geminiDir
    ? path.resolve(options.geminiDir)
    : path.join(homeDir, '.gemini');

  const job = {
    action: 'prepare-add',
    autoManageAgy,
    currentEmail: String(payload.currentEmail || options.currentEmail || '').trim(),
    currentTierName: sanitizeTierName(payload.currentTierName || options.currentTierName || ''),
    appBundlePath,
    stateDir,
    userDataDir,
    geminiDir,
    homeDir,
    parentPid: process.pid,
    createdAt: new Date().toISOString(),
  };

  try {
    const spawned = stageAndSpawnColdHelper(job, { ...options, stateDir });
    return {
      ok: true,
      supported: true,
      coldSwitching: true,
      helperPid: spawned.pid,
      appBundlePath,
    };
  } catch (err) {
    return { ok: false, supported: true, error: err.message || '启动新增账号冷切换进程失败' };
  }
}

function renameAccount(payload = {}, options = {}) {
  const unsupported = ensureSupported(options);
  if (unsupported) return unsupported;

  const targetId = sanitizeProfileId(payload.targetId || payload.id);
  if (!targetId) return { ok: false, supported: true, error: '未指定目标账号' };

  const stateDir = resolveStateDir(options);
  const registry = loadProfilesRegistry({ stateDir });
  const idx = registry.profiles.findIndex((p) => p.id === targetId);
  if (idx < 0) return { ok: false, supported: true, error: '未找到目标账号' };

  registry.profiles[idx] = {
    ...registry.profiles[idx],
    label: sanitizeDisplayLabel(payload.label || ''),
  };
  const writeRes = saveProfilesRegistry(registry, { stateDir });
  if (!writeRes.ok) {
    return { ok: false, supported: true, error: writeRes.error || '更新备注失败' };
  }
  return {
    ok: true,
    supported: true,
    profile: registry.profiles[idx],
    status: getAccountsStatus({
      ...options,
      stateDir,
      currentEmail: options.currentEmail ?? payload.currentEmail,
      currentTierName: options.currentTierName ?? payload.currentTierName,
    }),
  };
}

function removeAccount(payload = {}, options = {}) {
  const unsupported = ensureSupported(options);
  if (unsupported) return unsupported;

  const targetId = sanitizeProfileId(payload.targetId || payload.id);
  if (!targetId) return { ok: false, supported: true, error: '未指定要删除的账号' };

  const stateDir = resolveStateDir(options);
  try {
    recoverStalePausedSupervisors({ ...options, stateDir });
  } catch {}
  const kc = resolveKeychain(options);
  const registry = loadProfilesRegistry({ stateDir });
  const exists = registry.profiles.some((p) => p.id === targetId);
  if (!exists) {
    return { ok: false, supported: true, error: '未找到该账号快照' };
  }

  try {
    // Only remove from Vault service; never touch active ("gemini", "antigravity") slot
    kc.delete(VAULT_KEYCHAIN_SERVICE, targetId);
  } catch (err) {
    return { ok: false, supported: true, error: err.message || '从钥匙串删除备份凭据失败' };
  }

  registry.profiles = registry.profiles.filter((p) => p.id !== targetId);
  const writeRes = saveProfilesRegistry(registry, { stateDir });
  if (!writeRes.ok) {
    return { ok: false, supported: true, error: writeRes.error || '更新账号列表失败' };
  }

  return {
    ok: true,
    supported: true,
    removedId: targetId,
    status: getAccountsStatus({
      ...options,
      stateDir,
      currentEmail: options.currentEmail ?? payload.currentEmail,
      currentTierName: options.currentTierName ?? payload.currentTierName,
    }),
  };
}

/**
 * Unwrap a macOS Keychain `go-keyring-base64:` or raw JSON StoredToken into
 * portable UTF-8 JSON for Linux `fileTokenStorage` (`~/.gemini/jetski-standalone-oauth-token`).
 */
function unwrapStoredTokenJson(rawSecret) {
  if (!rawSecret || typeof rawSecret !== 'string') {
    return { ok: false, error: '目标账号凭据为空' };
  }
  let jsonText = rawSecret.trim();
  if (jsonText.startsWith(GO_KEYRING_B64_PREFIX)) {
    const b64 = jsonText.slice(GO_KEYRING_B64_PREFIX.length).trim();
    if (!b64) {
      return { ok: false, error: '目标账号钥匙串凭据内容损坏' };
    }
    try {
      jsonText = Buffer.from(b64, 'base64').toString('utf8').trim();
    } catch {
      return { ok: false, error: '解码目标账号钥匙串凭据失败' };
    }
  }
  if (!jsonText.startsWith('{')) {
    return { ok: false, error: '目标账号凭据不是有效的 JSON 格式' };
  }
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, error: '解析目标账号凭据 JSON 失败' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '目标账号凭据格式无效' };
  }
  const hasPortableOAuth = Boolean(
    (typeof parsed.token?.refresh_token === 'string' && parsed.token.refresh_token.trim()) ||
    (typeof parsed.token?.access_token === 'string' && parsed.token.access_token.trim()) ||
    (typeof parsed.refresh_token === 'string' && parsed.refresh_token.trim()) ||
    (typeof parsed.access_token === 'string' && parsed.access_token.trim())
  );
  if (!hasPortableOAuth) {
    return {
      ok: false,
      code: 'NON_PORTABLE_CREDENTIAL',
      error: '该账号快照缺少可跨机迁移的 OAuth 凭据（例如仅限本机的企业 ADC 凭据），无法同步到 SSH 远端',
    };
  }
  return {
    ok: true,
    jsonText,
    tokenJsonB64: Buffer.from(jsonText, 'utf8').toString('base64'),
    parsed,
  };
}

/**
 * Sync target account onboarding identity & clear cached Mendel flags inside
 * `~/Library/Application Support/Antigravity/app_storage.ssh-<hostId>.json`
 * so switching accounts on an SSH host never re-prompts the onboarding modal.
 */
function syncRemoteHostOnboardingStorage(hostId, onboardingTarget = null, options = {}) {
  const cleanHostId = String(hostId || '').trim();
  if (!SSH_HOST_ID_RE.test(cleanHostId)) {
    return { ok: false, skipped: true, reason: 'invalid_host_id' };
  }
  const homeDir = options.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const userDataDir = options.userDataDir
    ? path.resolve(options.userDataDir)
    : getDefaultUserDataDir(process.platform, process.env, homeDir);
  const hostStoragePath = path.join(userDataDir, `app_storage.ssh-${cleanHostId}.json`);

  const readRes = readJsonFileSafe(hostStoragePath, {});
  const data =
    readRes.ok && readRes.data && typeof readRes.data === 'object' && !Array.isArray(readRes.data)
      ? { ...readRes.data }
      : {};

  let dirty = !fs.existsSync(hostStoragePath);
  const clearedKeys = [];
  for (const key of [...MENDEL_APP_STORAGE_KEYS, ...LEGACY_ONBOARDING_APP_STORAGE_KEYS]) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      delete data[key];
      clearedKeys.push(key);
      dirty = true;
    }
  }

  const targetUsername = typeof onboardingTarget?.username === 'string' ? onboardingTarget.username.trim() : '';
  const rawGcp = onboardingTarget?.isGcpTos;
  const targetIsGcpTos = (rawGcp === true || rawGcp === 'true') ? 'true' : 'false';
  let appliedOnboardingTarget = null;

  if (targetUsername) {
    if (data['agy.onboarding.lastLoginUsername'] !== targetUsername) {
      data['agy.onboarding.lastLoginUsername'] = targetUsername;
      dirty = true;
    }
    if (data['agy.onboarding.lastLoginIsGcpTos'] !== targetIsGcpTos) {
      data['agy.onboarding.lastLoginIsGcpTos'] = targetIsGcpTos;
      dirty = true;
    }
    appliedOnboardingTarget = { username: targetUsername, isGcpTos: targetIsGcpTos };
  } else {
    for (const key of ONBOARDING_APP_STORAGE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(data, key)) {
        delete data[key];
        clearedKeys.push(key);
        dirty = true;
      }
    }
  }

  if (dirty) {
    const writeRes = writeJsonFileAtomic(hostStoragePath, data, 0o600);
    if (!writeRes.ok) {
      return { ok: false, error: writeRes.error || '更新 SSH 主机存储失败', hostStoragePath };
    }
  }
  return { ok: true, hostStoragePath, clearedKeys, appliedOnboardingTarget };
}

/**
 * Build Remote SSH account switcher status using ONLY metadata-only local Vault
 * existence probes (`security find-generic-password` WITHOUT `-w`) paired with
 * the live remote host's active account identity.
 */
function getRemoteAccountsStatus(options = {}) {
  const unsupported = ensureSupported(options);
  if (unsupported) return unsupported;

  const stateDir = resolveStateDir(options);
  try {
    recoverStalePausedSupervisors({ ...options, stateDir });
  } catch {}
  const kc = resolveKeychain(options);
  const registry = loadProfilesRegistry({ stateDir });

  const remoteHostId = String(options.remoteHostId || '').trim();
  const remoteLabel = String(options.remoteLabel || remoteHostId || 'SSH').trim();
  const remoteEmail = normalizeEmail(options.currentEmail || '');
  const remoteTier = sanitizeTierName(options.currentTierName || '');
  const remoteStatusKnown = options.remoteStatusKnown !== false;
  const hasActiveToken = Boolean(options.remoteSignedIn === true || remoteEmail);

  let activeProfile = hasActiveToken && remoteEmail
    ? findMatchingProfile(registry.profiles, { currentEmail: remoteEmail })
    : null;

  const isMeaningfulTier = (v) => Boolean(v && v !== '未知' && v !== '未知套餐');
  if (
    activeProfile &&
    remoteEmail &&
    (!activeProfile.email || activeProfile.email === remoteEmail) &&
    isMeaningfulTier(remoteTier) &&
    activeProfile.tierName !== remoteTier
  ) {
    const idx = registry.profiles.findIndex((p) => p.id === activeProfile.id);
    if (idx >= 0) {
      registry.profiles[idx] = { ...registry.profiles[idx], tierName: remoteTier };
      activeProfile = registry.profiles[idx];
      try {
        saveProfilesRegistry(registry, { stateDir });
      } catch {}
    }
  }

  // Metadata-only Vault existence check (ZERO `-w` plaintext reads!)
  const profiles = registry.profiles.map((p) => {
    let vaultPresent = false;
    try {
      vaultPresent = keychainHas(kc, VAULT_KEYCHAIN_SERVICE, p.id);
    } catch {
      vaultPresent = false;
    }
    const isActive = Boolean(activeProfile && activeProfile.id === p.id);
    return {
      ...p,
      isActive,
      vaultPresent,
    };
  });

  return {
    ok: true,
    supported: true,
    scope: 'ssh',
    remoteHostId,
    remoteLabel,
    hasActiveToken,
    remoteStatusKnown,
    remoteSwitchInFlight: Boolean(options.remoteSwitchInFlight),
    activeFingerprint: activeProfile?.tokenFingerprint || null,
    activeEmail: remoteEmail || null,
    activeTierName: sanitizeTierName(remoteTier || activeProfile?.tierName || ''),
    activeProfileId: activeProfile ? activeProfile.id : null,
    currentUnsaved: Boolean(hasActiveToken && !activeProfile),
    keychainLiveMismatch: false,
    liveSessionEmail: null,
    agyCliRunning: false,
    agyCliPids: [],
    lastColdResult: options.lastColdResult || null,
    profiles,
  };
}

/**
 * Validate & extract a locally saved macOS Keychain Vault snapshot for one-shot
 * SSH push to a remote Linux host. Never touches local active slot ("gemini", "antigravity").
 */
function prepareRemoteSwitchAccountPayload(payload = {}, options = {}) {
  const unsupported = ensureSupported(options);
  if (unsupported) return unsupported;

  const targetId = sanitizeProfileId(payload.targetId || payload.id);
  if (!targetId) {
    return { ok: false, supported: true, error: '未指定目标账号' };
  }

  const stateDir = resolveStateDir(options);
  try {
    recoverStalePausedSupervisors({ ...options, stateDir });
  } catch {}
  const kc = resolveKeychain(options);
  const registry = loadProfilesRegistry({ stateDir });
  const targetProfile = registry.profiles.find((p) => p.id === targetId);
  if (!targetProfile) {
    return { ok: false, supported: true, error: '未在本机已保存账号列表中找到目标快照' };
  }

  let targetSecret = null;
  try {
    targetSecret = kc.get(VAULT_KEYCHAIN_SERVICE, targetId);
  } catch (err) {
    return { ok: false, supported: true, error: err.message || '读取本机钥匙串目标凭据失败' };
  }
  if (!targetSecret) {
    return { ok: false, supported: true, error: '本机钥匙串中未找到目标账号的备份凭据，请先在本地桌面窗口重新保存' };
  }

  const unwrapped = unwrapStoredTokenJson(targetSecret);
  if (!unwrapped.ok) {
    return {
      ok: false,
      supported: true,
      ...(unwrapped.code ? { code: unwrapped.code } : {}),
      error: unwrapped.error,
    };
  }

  const targetSecretEmail = extractEmailHintFromSecret(targetSecret);
  const expectedTargetEmail =
    normalizeEmail(targetProfile.email) || (targetId.includes('@') ? normalizeEmail(targetId) : '');
  if (targetSecretEmail && expectedTargetEmail && targetSecretEmail !== expectedTargetEmail) {
    return {
      ok: false,
      supported: true,
      code: 'VAULT_IDENTITY_MISMATCH',
      targetId,
      expectedEmail: expectedTargetEmail,
      actualEmail: targetSecretEmail,
      error: `目标账号快照 (${expectedTargetEmail}) 对应的钥匙串凭据实际属于 ${targetSecretEmail}，已中止切换以防串号。请在本地窗口删除该异常快照后重新保存`,
    };
  }

  const effectiveTargetEmail = targetSecretEmail || expectedTargetEmail;
  const currentRemoteEmail = normalizeEmail(payload.currentEmail || options.currentEmail || '');
  if (currentRemoteEmail && effectiveTargetEmail && currentRemoteEmail === effectiveTargetEmail) {
    return { ok: false, supported: true, error: '当前远端主机已经登录该账号' };
  }

  const targetOnboardingUsername =
    targetProfile.onboardingUsername ||
    extractRawEmailHintFromSecret(targetSecret) ||
    targetProfile.email ||
    '';
  const targetOnboardingIsGcpTos =
    targetProfile.onboardingIsGcpTos || extractIsGcpTosHintFromSecret(targetSecret);

  return {
    ok: true,
    supported: true,
    targetProfile,
    tokenJsonB64: unwrapped.tokenJsonB64,
    tokenFingerprint: computeTokenFingerprint(targetSecret),
    onboardingTarget: targetOnboardingUsername
      ? { username: targetOnboardingUsername, isGcpTos: targetOnboardingIsGcpTos }
      : null,
  };
}

function touchProfileLastUsed(targetId, options = {}) {
  const cleanId = sanitizeProfileId(targetId);
  if (!cleanId) return false;
  const stateDir = resolveStateDir(options);
  const registry = loadProfilesRegistry({ stateDir });
  const idx = registry.profiles.findIndex((p) => p.id === cleanId);
  if (idx < 0) return false;
  const now = new Date().toISOString();
  registry.profiles[idx] = {
    ...registry.profiles[idx],
    lastUsedAt: now,
  };
  const outgoingEmail = normalizeEmail(options.outgoingEmail || '');
  if (outgoingEmail) {
    const prev = findMatchingProfile(registry.profiles, { currentEmail: outgoingEmail });
    if (prev && prev.id !== cleanId) {
      const prevIdx = registry.profiles.findIndex((p) => p.id === prev.id);
      if (prevIdx >= 0) {
        registry.profiles[prevIdx] = {
          ...registry.profiles[prevIdx],
          lastUsedAt: now,
          lastSwitchedOutAt: now,
        };
      }
    }
  }
  return Boolean(saveProfilesRegistry(registry, { stateDir }).ok);
}

module.exports = {
  ACTIVE_KEYCHAIN_SERVICE,
  ACTIVE_KEYCHAIN_ACCOUNT,
  VAULT_KEYCHAIN_SERVICE,
  PROFILES_FILE_NAME,
  isSupportedPlatform,
  shellEscapeForSecurity,
  createMacOsKeychainAdapter,
  computeTokenFingerprint,
  extractEmailHintFromSecret,
  extractTierHintFromSecret,
  unwrapStoredTokenJson,
  syncRemoteHostOnboardingStorage,
  getProfilesPath,
  loadProfilesRegistry,
  saveProfilesRegistry,
  detectRunningAgyCliProcesses,
  cleanupAccountLocalResidue,
  resolveTargetAppBundlePath,
  resolveNodeRuntime,
  getAccountsStatus,
  getRemoteAccountsStatus,
  prepareRemoteSwitchAccountPayload,
  touchProfileLastUsed,
  saveCurrentAccount,
  startColdSwitchAccount,
  startColdPrepareAddAccount,
  executeColdAccountJob,
  renameAccount,
  removeAccount,
};
