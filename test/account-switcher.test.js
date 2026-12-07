'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const switcher = require(path.join(ROOT, 'payload', 'dist', 'meter-account-switcher.js'));
const coldHelper = require(path.join(ROOT, 'payload', 'dist', 'meter-account-cold-helper.js'));
const modularInstaller = require(path.join(ROOT, 'payload', 'dist', 'modular-installer.js'));
const { PAYLOAD_FILES } = require(path.join(ROOT, 'scripts', 'pack-hakimi-asar.js'));

function makeMockKeychain(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, v);
  }
  const key = (s, a) => `${s}::${a}`;
  const calls = { has: [], get: [], set: [], delete: [] };
  return {
    store,
    calls,
    has(service, account) {
      calls.has.push([service, account]);
      return store.has(key(service, account));
    },
    get(service, account) {
      calls.get.push([service, account]);
      return store.has(key(service, account)) ? store.get(key(service, account)) : null;
    },
    set(service, account, value) {
      calls.set.push([service, account]);
      store.set(key(service, account), value);
      return true;
    },
    delete(service, account) {
      calls.delete.push([service, account]);
      return store.delete(key(service, account));
    },
  };
}

function encodeGoKeyringSecret(obj) {
  return 'go-keyring-base64:' + Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-cold-acc-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('shellEscapeForSecurity quotes safely and blocks control characters', () => {
  assert.equal(switcher.shellEscapeForSecurity('gemini'), 'gemini');
  assert.equal(switcher.shellEscapeForSecurity('user@example.com'), 'user@example.com');
  assert.equal(switcher.shellEscapeForSecurity(''), "''");
  assert.equal(switcher.shellEscapeForSecurity("a'b c"), "'a'\"'\"'b c'");
  assert.throws(() => switcher.shellEscapeForSecurity('bad\nline'), /illegal control characters/i);
  assert.throws(() => switcher.shellEscapeForSecurity('bad\rline'), /illegal control characters/i);
  assert.throws(() => switcher.shellEscapeForSecurity('bad\0nul'), /illegal control characters/i);
});

test('createMacOsKeychainAdapter uses metadata-only has() without -w and stdin security -i for set()', () => {
  const recorded = [];
  const adapter = switcher.createMacOsKeychainAdapter((bin, args, opts) => {
    recorded.push({ bin, args, input: opts?.input || '' });
    if (args[0] === 'find-generic-password' && !args.includes('-w')) {
      return 'keychain metadata without secret';
    }
    if (args[0] === 'find-generic-password' && args.includes('-w')) {
      return 'go-keyring-base64:e30=\n';
    }
    return '';
  });

  assert.equal(adapter.has('antigravity-hakimi-accounts', 'a@test.com'), true);
  assert.equal(recorded[0].bin, '/usr/bin/security');
  assert.deepEqual(recorded[0].args, ['find-generic-password', '-s', 'antigravity-hakimi-accounts', '-a', 'a@test.com']);
  assert.equal(recorded[0].args.includes('-w'), false);

  const secret = 'go-keyring-base64:TOP_SECRET_REFRESH_TOKEN';
  adapter.set('antigravity-hakimi-accounts', 'a@test.com', secret);
  assert.equal(recorded[1].bin, '/usr/bin/security');
  assert.deepEqual(recorded[1].args, ['-i']);
  assert.equal(recorded[1].args.join(' ').includes('TOP_SECRET'), false);
  assert.ok(recorded[1].input.includes('add-generic-password -U'));
  assert.ok(recorded[1].input.includes(secret));
});

test('getAccountsStatus uses metadata-only has() with zero -w reads when currentEmail matches saved profile', () => {
  withTempDir((tmp) => {
    const secretA = encodeGoKeyringSecret({ id_token_email: 'alice@work.com', refresh_token: 'rt-alice-1' });
    const secretB = encodeGoKeyringSecret({ id_token_email: 'bob@home.com', refresh_token: 'rt-bob-1' });
    const kc = makeMockKeychain({
      'gemini::antigravity': secretA,
      'antigravity-hakimi-accounts::alice@work.com': secretA,
      'antigravity-hakimi-accounts::bob@home.com': secretB,
    });
    switcher.saveProfilesRegistry(
      {
        profiles: [
          { id: 'alice@work.com', email: 'alice@work.com', label: 'Work', tierName: 'Pro', tokenFingerprint: switcher.computeTokenFingerprint(secretA) },
          { id: 'bob@home.com', email: 'bob@home.com', label: 'Personal', tierName: 'Ultra', tokenFingerprint: switcher.computeTokenFingerprint(secretB) },
        ],
      },
      { stateDir: tmp }
    );

    const status = switcher.getAccountsStatus({
      platform: 'darwin',
      stateDir: tmp,
      keychain: kc,
      currentEmail: 'alice@work.com',
      currentTierName: 'Pro',
      detectAgyCliImpl: () => [],
    });

    assert.equal(status.ok, true);
    assert.equal(status.hasActiveToken, true);
    assert.equal(status.activeProfileId, 'alice@work.com');
    assert.equal(status.currentUnsaved, false);
    assert.equal(status.agyCliRunning, false);
    assert.equal(status.profiles.length, 2);
    assert.equal(status.profiles[0].vaultPresent, true);
    assert.equal(status.profiles[1].vaultPresent, true);
    // Crucial privacy guarantee: ZERO `-w` plaintext Keychain reads during normal status refresh!
    assert.equal(kc.calls.get.length, 0);
    assert.ok(kc.calls.has.length >= 3);
  });
});

test('extractEmailHintFromSecret reads id_token_email and extractTierHintFromSecret distinguishes Ultra 5x vs 20x', () => {
  const blobPlain = encodeGoKeyringSecret({
    id_token_email: 'Alice.Work@Example.COM',
    tier_display_name: 'Google AI Ultra',
    token: { refresh_token: 'secret-never-returned' },
  });
  assert.equal(switcher.extractEmailHintFromSecret(blobPlain), 'alice.work@example.com');
  assert.equal(switcher.extractTierHintFromSecret(blobPlain), 'Google AI Ultra');

  const blob5x = encodeGoKeyringSecret({
    id_token_email: 'five@example.com',
    user_tier: 'g1-ultra-lite-tier',
    tier_display_name: 'Google AI Ultra',
  });
  assert.equal(switcher.extractTierHintFromSecret(blob5x), 'Google AI Ultra 5x');

  const blob20x = encodeGoKeyringSecret({
    id_token_email: 'twenty@example.com',
    user_tier: 'g1-ultra-tier',
    tier_display_name: 'Google AI Ultra',
  });
  assert.equal(switcher.extractTierHintFromSecret(blob20x), 'Google AI Ultra 20x');

  const blobEnterprise = encodeGoKeyringSecret({
    id_token_email: 'corp@example.com',
    user_tier: 'gcp-ge-ultra-tier',
    tier_display_name: 'Google AI Ultra',
  });
  assert.equal(switcher.extractTierHintFromSecret(blobEnterprise), 'Google AI Ultra');
});

test('parseUserPlanStatus distinguishes Google AI Ultra 5x vs 20x and keeps enterprise Ultra generic', () => {
  const { parseUserPlanStatus } = require(path.join(ROOT, 'payload', 'dist', 'meter-core.js'));

  const res5x = parseUserPlanStatus({
    userStatus: {
      email: 'five@example.com',
      userTier: {
        id: 'g1-ultra-lite-tier',
        name: 'Google AI Ultra',
        description: 'Google AI Ultra',
        upgradeSubscriptionUri: 'https://antigravity.google/g1-upgrade',
        upgradeSubscriptionText: 'You can upgrade to a higher Google AI Ultra plan to receive the highest rate limits.',
      },
    },
  });
  assert.equal(res5x.tierKey, 'ultra');
  assert.equal(res5x.tierName, 'Google AI Ultra 5x');

  const res20x = parseUserPlanStatus({
    userStatus: {
      email: 'twenty@example.com',
      userTier: {
        id: 'g1-ultra-tier',
        name: 'Google AI Ultra',
        description: 'Google AI Ultra',
        upgradeSubscriptionText: 'You are subscribed to the best Google AI plan.',
      },
    },
  });
  assert.equal(res20x.tierKey, 'ultra');
  assert.equal(res20x.tierName, 'Google AI Ultra 20x');

  const resEnterprise = parseUserPlanStatus({
    userStatus: {
      email: 'corp@example.com',
      userTier: {
        id: 'gcp-ge-ultra-tier',
        name: 'Google AI Ultra',
      },
    },
  });
  assert.equal(resEnterprise.tierKey, 'ultra');
  assert.equal(resEnterprise.tierName, 'Google AI Ultra');

  const resFallbackUpgrade = parseUserPlanStatus({
    userStatus: {
      email: 'fallback@example.com',
      userTier: {
        id: 'g1-ultra-custom',
        name: 'Google AI Ultra',
        upgradeSubscriptionUri: 'https://antigravity.google/g1-upgrade',
        upgradeSubscriptionText: 'You can upgrade to a higher Google AI Ultra plan.',
      },
    },
  });
  assert.equal(resFallbackUpgrade.tierName, 'Google AI Ultra 5x');

  const resExplicitParen = parseUserPlanStatus({
    userStatus: {
      email: 'paren@example.com',
      userTier: {
        id: 'unknown-ultra',
        name: 'Google AI Ultra (5x)',
      },
    },
  });
  assert.equal(resExplicitParen.tierName, 'Google AI Ultra 5x');
});

test('getAccountsStatus auto-updates stored generic Ultra tierName to live 5x/20x without reading -w', () => {
  withTempDir((tmp) => {
    const secret5x = encodeGoKeyringSecret({ id_token_email: 'five@example.com', user_tier: 'g1-ultra-lite-tier' });
    const kc = makeMockKeychain({
      'gemini::antigravity': secret5x,
      'antigravity-hakimi-accounts::five@example.com': secret5x,
    });
    switcher.saveProfilesRegistry(
      {
        profiles: [
          { id: 'five@example.com', email: 'five@example.com', tierName: 'Google AI Ultra', tokenFingerprint: switcher.computeTokenFingerprint(secret5x) },
        ],
      },
      { stateDir: tmp }
    );

    const status = switcher.getAccountsStatus({
      platform: 'darwin',
      stateDir: tmp,
      keychain: kc,
      currentEmail: 'five@example.com',
      currentTierName: 'Google AI Ultra 5x',
      detectAgyCliImpl: () => [],
    });
    assert.equal(status.ok, true);
    assert.equal(status.activeTierName, 'Google AI Ultra 5x');
    assert.equal(status.profiles[0].tierName, 'Google AI Ultra 5x');
    assert.equal(kc.calls.get.length, 0);

    const reloaded = switcher.loadProfilesRegistry({ stateDir: tmp });
    assert.equal(reloaded.profiles[0].tierName, 'Google AI Ultra 5x');
  });
});

test('detectRunningAgyCliProcesses matches agy CLI and agy language_server without false positives', () => {
  const fakePs = [
    '  101 /Applications/哈基米.app/Contents/MacOS/Antigravity',
    '  102 /Applications/哈基米.app/Contents/Resources/bin/language_server --standalone --app_data_dir antigravity',
    '  201 /Users/dev/.local/bin/agy chat --prompt hello',
    '  202 /Users/dev/.local/share/antigravity/language_server --app_data_dir antigravity-cli --port 0',
    '  303 /bin/zsh -c echo agy-notes.txt',
    '  404 agy',
  ].join('\n');

  const hits = coldHelper.detectRunningAgyCliProcesses({
    execFileSync: () => fakePs,
    excludePids: [],
  });
  const pids = hits.map((h) => h.pid).sort((a, b) => a - b);
  assert.deepEqual(pids, [201, 202, 404]);
});

test('cleanupAccountLocalResidue removes only account-bound residue while preserving installation_id and shared chats', () => {
  withTempDir((tmp) => {
    const homeDir = path.join(tmp, 'home');
    const geminiDir = path.join(homeDir, '.gemini');
    const agDir = path.join(geminiDir, 'antigravity');
    const userDataDir = path.join(homeDir, 'Library', 'Application Support', 'Antigravity');

    fs.mkdirSync(path.join(geminiDir, 'cache'), { recursive: true });
    fs.mkdirSync(path.join(agDir, 'conversations'), { recursive: true });
    fs.mkdirSync(path.join(agDir, 'brain'), { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    // Residue files that MUST be removed
    const fallbackTok = path.join(geminiDir, 'jetski-standalone-oauth-token');
    const markerFile = path.join(geminiDir, 'cache', 'antigravity-keyring-unavailable');
    const scopeFile = path.join(userDataDir, 'credential-user-scope');
    fs.writeFileSync(fallbackTok, '{"token":"old"}');
    fs.writeFileSync(markerFile, '1');
    fs.writeFileSync(scopeFile, '0123456789abcdef\n');

    // Files that MUST stay untouched
    const installIdPath = path.join(agDir, 'installation_id');
    const statePbtxtPath = path.join(agDir, 'antigravity_state.pbtxt');
    const convDbPath = path.join(agDir, 'conversation_summaries.db');
    const convPbPath = path.join(agDir, 'conversations', 'shared-1.pb');
    fs.writeFileSync(installIdPath, '11111111-2222-3333-4444-555555555555');
    fs.writeFileSync(statePbtxtPath, 'installation_uuid: "aaaa-bbbb"\n');
    fs.writeFileSync(convDbPath, 'sqlite-placeholder');
    fs.writeFileSync(convPbPath, 'shared-chat-data');

    // app_storage.json: strip ONLY account-bound keys, keep layout/pins/history
    const appStoragePath = path.join(userDataDir, 'app_storage.json');
    fs.writeFileSync(
      appStoragePath,
      JSON.stringify({
        'agy.onboarding.lastLoginUsername': 'alice@work.com',
        'agy.onboarding.lastLoginIsGcpTos': 'false',
        'enable-wcv-three-layer-stack': 'true',
        'enable-remote-control-hub-browser-stream': 'false',
        'enable-agy-hub-cua-macos': 'true',
        pinned_conversations_order: ['c1', 'c2'],
        'jetski.browser.history.persist:hub-browser-deadbeef': ['https://example.com'],
      })
    );

    const res = coldHelper.cleanupAccountLocalResidue({ homeDir, userDataDir, geminiDir });
    assert.equal(res.removedFallbackToken, true);
    assert.equal(res.removedKeyringMarker, true);
    assert.equal(res.removedCredentialScope, true);
    assert.deepEqual(res.clearedAppStorageKeys.sort(), [...coldHelper.ACCOUNT_SCOPED_APP_STORAGE_KEYS].sort());

    assert.equal(fs.existsSync(fallbackTok), false);
    assert.equal(fs.existsSync(markerFile), false);
    assert.equal(fs.existsSync(scopeFile), false);

    // Preserved files remain byte-identical
    assert.equal(fs.readFileSync(installIdPath, 'utf8'), '11111111-2222-3333-4444-555555555555');
    assert.equal(fs.readFileSync(statePbtxtPath, 'utf8'), 'installation_uuid: "aaaa-bbbb"\n');
    assert.equal(fs.readFileSync(convDbPath, 'utf8'), 'sqlite-placeholder');
    assert.equal(fs.readFileSync(convPbPath, 'utf8'), 'shared-chat-data');

    const storageAfter = JSON.parse(fs.readFileSync(appStoragePath, 'utf8'));
    assert.deepEqual(storageAfter, {
      pinned_conversations_order: ['c1', 'c2'],
      'jetski.browser.history.persist:hub-browser-deadbeef': ['https://example.com'],
    });
  });
});

test('startColdSwitchAccount blocks when agy CLI is running and never touches Keychain or spawns helper', () => {
  withTempDir((tmp) => {
    const secretA = encodeGoKeyringSecret({ id_token_email: 'a@test.com', refresh_token: 'rt-a' });
    const secretB = encodeGoKeyringSecret({ id_token_email: 'b@test.com', refresh_token: 'rt-b' });
    const kc = makeMockKeychain({
      'gemini::antigravity': secretA,
      'antigravity-hakimi-accounts::b@test.com': secretB,
    });
    switcher.saveProfilesRegistry(
      { profiles: [{ id: 'b@test.com', email: 'b@test.com', tokenFingerprint: switcher.computeTokenFingerprint(secretB) }] },
      { stateDir: tmp }
    );

    let spawned = false;
    const res = switcher.startColdSwitchAccount(
      { targetId: 'b@test.com', currentEmail: 'a@test.com' },
      {
        platform: 'darwin',
        stateDir: tmp,
        keychain: kc,
        appBundlePath: '/Applications/哈基米.app',
        detectAgyCliImpl: () => [{ pid: 9999, command: '/Users/dev/.local/bin/agy' }],
        spawnImpl: () => {
          spawned = true;
          return { pid: 1234, unref() {} };
        },
      }
    );

    assert.equal(res.ok, false);
    assert.equal(res.code, 'AGY_CLI_RUNNING');
    assert.deepEqual(res.agyCliPids, [9999]);
    assert.equal(spawned, false);
    assert.equal(kc.calls.set.length, 0);
  });
});

test('startColdSwitchAccount stages helper & zero-secret job JSON and spawns detached child', () => {
  withTempDir((tmp) => {
    const secretA = encodeGoKeyringSecret({ id_token_email: 'a@test.com', refresh_token: 'SUPER_SECRET_A' });
    const secretB = encodeGoKeyringSecret({ id_token_email: 'b@test.com', refresh_token: 'SUPER_SECRET_B' });
    const kc = makeMockKeychain({
      'gemini::antigravity': secretA,
      'antigravity-hakimi-accounts::b@test.com': secretB,
    });
    switcher.saveProfilesRegistry(
      { profiles: [{ id: 'b@test.com', email: 'b@test.com', label: 'Backup', tokenFingerprint: switcher.computeTokenFingerprint(secretB) }] },
      { stateDir: tmp }
    );

    let capturedSpawn = null;
    let unrefCalled = false;
    const res = switcher.startColdSwitchAccount(
      { targetId: 'b@test.com', currentEmail: 'a@test.com' },
      {
        platform: 'darwin',
        stateDir: tmp,
        keychain: kc,
        appBundlePath: '/Applications/哈基米.app',
        nodeBin: '/opt/homebrew/bin/node',
        detectAgyCliImpl: () => [],
        spawnImpl: (bin, args, opts) => {
          capturedSpawn = { bin, args, opts };
          return {
            pid: 43210,
            unref() { unrefCalled = true; },
          };
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.coldSwitching, true);
    assert.equal(res.helperPid, 43210);
    assert.equal(unrefCalled, true);
    assert.equal(capturedSpawn.bin, '/opt/homebrew/bin/node');
    assert.equal(capturedSpawn.opts.detached, true);
    assert.equal(capturedSpawn.args[1], '--job');

    const stagedHelper = capturedSpawn.args[0];
    const jobFile = capturedSpawn.args[2];
    assert.ok(fs.existsSync(stagedHelper));
    assert.ok(fs.existsSync(jobFile));

    const jobRaw = fs.readFileSync(jobFile, 'utf8');
    assert.equal(jobRaw.includes('SUPER_SECRET'), false, 'job JSON must never contain OAuth secrets');
    const jobObj = JSON.parse(jobRaw);
    assert.equal(jobObj.action, 'switch');
    assert.equal(jobObj.targetId, 'b@test.com');
  });
});

test('executeColdAccountJob enforces exit barrier, swaps Keychain with auto-backup, cleans residue, and relaunches cleanly', () => {
  withTempDir((tmp) => {
    const homeDir = path.join(tmp, 'home');
    const geminiDir = path.join(homeDir, '.gemini');
    const agDir = path.join(geminiDir, 'antigravity');
    const userDataDir = path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
    const stateDir = path.join(tmp, 'state');

    fs.mkdirSync(path.join(geminiDir, 'cache'), { recursive: true });
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(path.join(agDir, 'installation_id'), 'keep-this-uuid');
    fs.writeFileSync(path.join(userDataDir, 'credential-user-scope'), 'oldscope12345678\n');
    fs.writeFileSync(path.join(geminiDir, 'jetski-standalone-oauth-token'), 'stale-file-token');
    fs.writeFileSync(
      path.join(userDataDir, 'app_storage.json'),
      JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'unsaved@work.com', keepMe: 1 })
    );

    // Create a stale SingletonLock pointing to dead PID 999991
    fs.symlinkSync('macbook-999991', path.join(userDataDir, 'SingletonLock'));

    const secretUnsaved = encodeGoKeyringSecret({ id_token_email: 'unsaved@work.com', refresh_token: 'RT_UNSAVED_SECRET' });
    const secretTarget = encodeGoKeyringSecret({ id_token_email: 'target@home.com', refresh_token: 'RT_TARGET_SECRET' });
    const kc = makeMockKeychain({
      'gemini::antigravity': secretUnsaved,
      'antigravity-hakimi-accounts::target@home.com': secretTarget,
    });
    switcher.saveProfilesRegistry(
      { profiles: [{ id: 'target@home.com', email: 'target@home.com', label: 'Home', tokenFingerprint: switcher.computeTokenFingerprint(secretTarget) }] },
      { stateDir }
    );

    // Simulate 1 living main PID exiting after first poll
    let pollCount = 0;
    const events = [];
    const relaunches = [];

    const res = coldHelper.executeColdAccountJob(
      {
        action: 'switch',
        targetId: 'target@home.com',
        currentEmail: 'unsaved@work.com',
        currentTierName: 'Pro',
        appBundlePath: '/Applications/哈基米.app',
        stateDir,
        userDataDir,
        geminiDir,
        homeDir,
      },
      {
        keychain: kc,
        pollIntervalMs: 10,
        initialGraceMs: 30,
        sleepImpl: () => {},
        findPidsImpl: (mode) => {
          pollCount += 1;
          if (pollCount <= 2) return mode === 'main' ? [5555] : [5555, 5556];
          return [];
        },
        killImpl: (pid, sig) => {
          if (sig === 0 && pid === 999991) {
            const e = new Error('ESRCH');
            e.code = 'ESRCH';
            throw e;
          }
          events.push({ pid, sig });
        },
        detectAgyCliImpl: () => [],
        env: {
          PATH: '/usr/bin:/bin',
          ELECTRON_RUN_AS_NODE: '1',
          ELECTRON_NO_ASAR: '1',
          NODE_OPTIONS: '--inspect',
          DEV_URL: 'http://localhost:3000',
        },
        spawnImpl: (bin, args, opts) => {
          relaunches.push({ bin, args, opts });
          return { pid: 7777, unref() {} };
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.autoSavedPrevious, true);
    assert.equal(res.switchedTo.id, 'target@home.com');
    assert.equal(res.relaunched, true);

    // Active slot now holds target secret; outgoing unsaved account backed up in Vault!
    assert.equal(kc.get('gemini', 'antigravity'), secretTarget);
    assert.equal(kc.get('antigravity-hakimi-accounts', 'unsaved@work.com'), secretUnsaved);

    // Residue cleaned, SingletonLock cleaned, installation_id preserved, onboarding synced to target
    assert.equal(fs.existsSync(path.join(userDataDir, 'credential-user-scope')), false);
    assert.equal(fs.existsSync(path.join(geminiDir, 'jetski-standalone-oauth-token')), false);
    assert.equal(fs.existsSync(path.join(userDataDir, 'SingletonLock')), false);
    assert.equal(fs.readFileSync(path.join(agDir, 'installation_id'), 'utf8'), 'keep-this-uuid');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(userDataDir, 'app_storage.json'), 'utf8')), {
      keepMe: 1,
      'agy.onboarding.lastLoginUsername': 'target@home.com',
      'agy.onboarding.lastLoginIsGcpTos': 'false',
    });

    // Relaunch invoked /usr/bin/open -n with stripped Electron env vars
    assert.equal(relaunches.length, 1);
    assert.equal(relaunches[0].bin, '/usr/bin/open');
    assert.deepEqual(relaunches[0].args, ['-n', '/Applications/哈基米.app']);
    for (const k of coldHelper.RELAUNCH_STRIP_ENV_KEYS) {
      assert.equal(Object.prototype.hasOwnProperty.call(relaunches[0].opts.env, k), false, `env should strip ${k}`);
    }

    // Zero plaintext tokens anywhere on disk under stateDir
    const walk = (d) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          const content = fs.readFileSync(full, 'utf8');
          assert.equal(content.includes('RT_UNSAVED_SECRET'), false);
          assert.equal(content.includes('RT_TARGET_SECRET'), false);
          assert.equal(content.includes('go-keyring-base64:'), false);
        }
      }
    };
    walk(stateDir);
  });
});

test('executeColdAccountJob prepare-add backs up outgoing slot without touching Vault and clears active slot', () => {
  withTempDir((tmp) => {
    const stateDir = path.join(tmp, 'state');
    const homeDir = path.join(tmp, 'home');
    const userDataDir = path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
    const geminiDir = path.join(homeDir, '.gemini');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(geminiDir, { recursive: true });

    const secretA = encodeGoKeyringSecret({ id_token_email: 'a@work.com', refresh_token: 'RT_KEEP_ALIVE' });
    const kc = makeMockKeychain({ 'gemini::antigravity': secretA });
    const relaunches = [];

    const res = coldHelper.executeColdAccountJob(
      {
        action: 'prepare-add',
        currentEmail: 'a@work.com',
        appBundlePath: '/Applications/哈基米.app',
        stateDir,
        userDataDir,
        geminiDir,
        homeDir,
      },
      {
        keychain: kc,
        skipStop: true,
        sleepImpl: () => {},
        detectAgyCliImpl: () => [],
        spawnImpl: (bin, args) => {
          relaunches.push({ bin, args });
          return { pid: 8888, unref() {} };
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.clearedActive, true);
    assert.equal(res.backedUpProfile.id, 'a@work.com');
    assert.equal(kc.get('gemini', 'antigravity'), null);
    assert.equal(kc.get('antigravity-hakimi-accounts', 'a@work.com'), secretA);
    assert.equal(relaunches.length, 1);
  });
});

test('official Antigravity.app bundle is strictly rejected by cold-switch guard', () => {
  withTempDir((tmp) => {
    const res = coldHelper.executeColdAccountJob(
      {
        action: 'prepare-add',
        appBundlePath: '/Applications/Antigravity.app',
        stateDir: tmp,
      },
      { skipStop: true, relaunch: false }
    );
    assert.equal(res.ok, false);
    assert.match(res.error, /禁止|官方/);
  });
});

test('saveCurrentAccount, renameAccount, removeAccount and non-macOS degradation behave cleanly', () => {
  withTempDir((tmp) => {
    const secretA = encodeGoKeyringSecret({ id_token_email: 'a@work.com', refresh_token: 'rt-a-1' });
    const kc = makeMockKeychain({ 'gemini::antigravity': secretA });

    const linuxRes = switcher.getAccountsStatus({ platform: 'linux', stateDir: tmp, keychain: kc });
    assert.equal(linuxRes.ok, false);
    assert.equal(linuxRes.supported, false);

    const saved = switcher.saveCurrentAccount(
      { email: 'a@work.com', label: '主力 Pro', tierName: 'Pro' },
      { platform: 'darwin', stateDir: tmp, keychain: kc, detectAgyCliImpl: () => [] }
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.profile.label, '主力 Pro');

    const renamed = switcher.renameAccount(
      { targetId: 'a@work.com', label: '工作号 Pro' },
      { platform: 'darwin', stateDir: tmp, keychain: kc, detectAgyCliImpl: () => [] }
    );
    assert.equal(renamed.ok, true);
    assert.equal(renamed.profile.label, '工作号 Pro');

    const removed = switcher.removeAccount(
      { targetId: 'a@work.com' },
      { platform: 'darwin', stateDir: tmp, keychain: kc, detectAgyCliImpl: () => [] }
    );
    assert.equal(removed.ok, true);
    assert.equal(kc.get('antigravity-hakimi-accounts', 'a@work.com'), null);
    // Active login slot untouched when removing Vault snapshot
    assert.equal(kc.get('gemini', 'antigravity'), secretA);
  });
});

test('preload bridge and ASAR PAYLOAD_FILES include cold account switcher modules', () => {
  const preloadCode = modularInstaller.generateMeterPreloadCode();
  for (const fn of [
    'getAccountsStatus',
    'saveCurrentAccount',
    'switchAccount',
    'prepareAddAccount',
    'renameAccount',
    'removeAccount',
  ]) {
    assert.ok(preloadCode.includes(`${fn}:`), `preload missing ${fn}`);
  }
  assert.ok(PAYLOAD_FILES.includes('meter-account-cold-helper.js'));
  assert.ok(PAYLOAD_FILES.includes('meter-account-switcher.js'));
});

test('executeColdAccountJob suppresses relaunch when main process fails to exit, but relaunches on post-exit Keychain failure', () => {
  withTempDir((tmp) => {
    const stateDir = path.join(tmp, 'state');
    const relaunchesA = [];
    const resA = coldHelper.executeColdAccountJob(
      {
        action: 'prepare-add',
        appBundlePath: '/Applications/哈基米.app',
        stateDir,
      },
      {
        pollIntervalMs: 5,
        initialGraceMs: 10,
        mainTermMs: 10,
        allTermMs: 10,
        killWaitMs: 10,
        sleepImpl: () => {},
        findPidsImpl: () => [91001],
        killImpl: () => {},
        spawnImpl: (bin, args) => {
          relaunchesA.push({ bin, args });
          return { pid: 1, unref() {} };
        },
      }
    );
    assert.equal(resA.ok, false);
    assert.match(resA.error, /退出超时/);
    assert.equal(relaunchesA.length, 0, 'must not spawn duplicate app while main PID still alive');

    const stateDirB = path.join(tmp, 'state-b');
    const relaunchesB = [];
    const lockedKc = {
      has() { throw new Error('macOS 钥匙串当前已锁定'); },
      get() { throw new Error('macOS 钥匙串当前已锁定'); },
      set() { throw new Error('macOS 钥匙串当前已锁定'); },
      delete() { throw new Error('macOS 钥匙串当前已锁定'); },
    };
    const resB = coldHelper.executeColdAccountJob(
      {
        action: 'prepare-add',
        appBundlePath: '/Applications/哈基米.app',
        stateDir: stateDirB,
      },
      {
        keychain: lockedKc,
        skipStop: true,
        sleepImpl: () => {},
        detectAgyCliImpl: () => [],
        spawnImpl: (bin, args) => {
          relaunchesB.push({ bin, args });
          return { pid: 2, unref() {} };
        },
      }
    );
    assert.equal(resB.ok, false);
    assert.match(resB.error, /钥匙串当前已锁定/);
    assert.equal(resB.relaunched, true);
    assert.equal(relaunchesB.length, 1, 'must relaunch app after post-exit Keychain error so user sees error');
  });
});

test('staged meter-account-cold-helper.js runs standalone outside repo with zero relative dependencies', () => {
  const { spawnSync } = require('child_process');
  withTempDir((tmp) => {
    const copiedHelper = path.join(tmp, 'cold-switch-helper.js');
    fs.copyFileSync(path.join(ROOT, 'payload', 'dist', 'meter-account-cold-helper.js'), copiedHelper);
    const stateDir = path.join(tmp, 'state');
    const jobFile = path.join(tmp, 'job.json');
    fs.writeFileSync(
      jobFile,
      JSON.stringify({
        action: 'noop-test-action',
        stateDir,
        appBundlePath: '',
      })
    );
    const run = spawnSync(process.execPath, [copiedHelper, '--job', jobFile], {
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(run.status, 1);
    assert.equal(fs.existsSync(jobFile), false, 'helper must delete transient job file after reading');
    const resultPath = path.join(stateDir, 'runtime', 'cold-switch-last-result.json');
    assert.ok(fs.existsSync(resultPath));
    const parsed = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /未知的冷切换动作/);
  });
});

test('cold switch captures exact onboarding casing/isGcpTos and restores target onboarding to avoid modal re-prompt', () => {
  withTempDir((tmp) => {
    const homeDir = path.join(tmp, 'home');
    const geminiDir = path.join(homeDir, '.gemini');
    const userDataDir = path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(geminiDir, { recursive: true });

    const appStoragePath = path.join(userDataDir, 'app_storage.json');
    fs.writeFileSync(
      appStoragePath,
      JSON.stringify({
        'agy.onboarding.lastLoginUsername': 'Alice.Work@Corp.COM',
        'agy.onboarding.lastLoginIsGcpTos': 'true',
        'jetski.onboarding.lastLoginUsername': 'stale@legacy.com',
        'enable-wcv-three-layer-stack': 'true',
        keepLayout: 'ok',
      })
    );

    const secretA = encodeGoKeyringSecret({
      id_token_email: 'Alice.Work@Corp.COM',
      auth_method: 'gcp',
      refresh_token: 'rt-a-gcp',
    });
    const secretB = encodeGoKeyringSecret({
      id_token_email: 'Bob.Home@Gmail.com',
      auth_method: 'consumer',
      refresh_token: 'rt-b-consumer',
    });
    const kc = makeMockKeychain({
      'gemini::antigravity': secretA,
      'antigravity-hakimi-accounts::alice.work@corp.com': secretA,
      'antigravity-hakimi-accounts::bob.home@gmail.com': secretB,
    });
    switcher.saveProfilesRegistry(
      {
        profiles: [
          { id: 'alice.work@corp.com', email: 'alice.work@corp.com', tokenFingerprint: switcher.computeTokenFingerprint(secretA) },
          { id: 'bob.home@gmail.com', email: 'bob.home@gmail.com', tokenFingerprint: switcher.computeTokenFingerprint(secretB) },
        ],
      },
      { stateDir }
    );

    // Switch A -> B: captures A's exact casing + isGcpTos='true', sets B's exact casing + isGcpTos='false'
    const res1 = coldHelper.executeColdAccountJob(
      {
        action: 'switch',
        targetId: 'bob.home@gmail.com',
        currentEmail: 'Alice.Work@Corp.COM',
        appBundlePath: '/Applications/哈基米.app',
        stateDir,
        userDataDir,
        geminiDir,
        homeDir,
      },
      { keychain: kc, skipStop: true, relaunch: false, detectAgyCliImpl: () => [] }
    );
    assert.equal(res1.ok, true);
    const storageAfterB = JSON.parse(fs.readFileSync(appStoragePath, 'utf8'));
    assert.deepEqual(storageAfterB, {
      keepLayout: 'ok',
      'agy.onboarding.lastLoginUsername': 'Bob.Home@Gmail.com',
      'agy.onboarding.lastLoginIsGcpTos': 'false',
    });

    // Switch B -> A: restores A's captured exact casing + isGcpTos='true'
    const res2 = coldHelper.executeColdAccountJob(
      {
        action: 'switch',
        targetId: 'alice.work@corp.com',
        currentEmail: 'Bob.Home@Gmail.com',
        appBundlePath: '/Applications/哈基米.app',
        stateDir,
        userDataDir,
        geminiDir,
        homeDir,
      },
      { keychain: kc, skipStop: true, relaunch: false, detectAgyCliImpl: () => [] }
    );
    assert.equal(res2.ok, true);
    const storageAfterA = JSON.parse(fs.readFileSync(appStoragePath, 'utf8'));
    assert.deepEqual(storageAfterA, {
      keepLayout: 'ok',
      'agy.onboarding.lastLoginUsername': 'Alice.Work@Corp.COM',
      'agy.onboarding.lastLoginIsGcpTos': 'true',
    });
  });
});

test('findMatchingProfile refuses fingerprint or id fallback when currentEmail conflicts with profile email', () => {
  const profiles = [
    {
      id: 'solaris1998llc@gmail.com',
      email: 'solaris1998llc@gmail.com',
      label: '主力Ultra',
      tokenFingerprint: 'deadbeef1234',
    },
    {
      id: 'legacy-no-email',
      email: '',
      label: 'Legacy',
      tokenFingerprint: 'cafebabe5678',
    },
    {
      id: 'cherishlv1998@gmail.com',
      email: 'other@gmail.com',
      label: 'MismatchedId',
      tokenFingerprint: '112233445566',
    },
  ];

  assert.equal(
    coldHelper.findMatchingProfile(profiles, {
      activeFingerprint: 'deadbeef1234',
      currentEmail: 'cherishlv1998@gmail.com',
    }),
    null,
    'must not match solaris by fingerprint when currentEmail is cherish'
  );

  assert.equal(
    coldHelper.findMatchingProfile(profiles, {
      activeFingerprint: 'deadbeef1234',
      currentEmail: '',
    })?.id,
    'solaris1998llc@gmail.com',
    'fingerprint fallback still works when currentEmail is unknown'
  );

  assert.equal(
    coldHelper.findMatchingProfile(profiles, {
      activeFingerprint: 'cafebabe5678',
      currentEmail: 'new-email@gmail.com',
    })?.id,
    'legacy-no-email',
    'fingerprint fallback still matches email-less legacy entries'
  );
});

test('getAccountsStatus never pairs mismatched live hint with saved profile or corrupts its tierName', () => {
  withTempDir((tmp) => {
    const secretUltra = encodeGoKeyringSecret({
      id_token_email: 'solaris1998llc@gmail.com',
      user_tier: 'g1-ultra-tier',
      tier_display_name: 'Google AI Ultra',
      refresh_token: 'rt-ultra',
    });
    const secretPro = encodeGoKeyringSecret({
      id_token_email: 'cherishlv1998@gmail.com',
      tier_display_name: 'Google AI Pro',
      refresh_token: 'rt-pro',
    });

    // Case 1: Keychain holds solaris (Ultra 20x) while renderer passes stale cherish (Pro)
    const kc1 = makeMockKeychain({
      'gemini::antigravity': secretUltra,
      'antigravity-hakimi-accounts::solaris1998llc@gmail.com': secretUltra,
    });
    switcher.saveProfilesRegistry(
      {
        profiles: [
          {
            id: 'solaris1998llc@gmail.com',
            email: 'solaris1998llc@gmail.com',
            label: '主力Ultra',
            tierName: 'Google AI Ultra 20x',
            tokenFingerprint: switcher.computeTokenFingerprint(secretUltra),
          },
        ],
      },
      { stateDir: tmp }
    );

    const st1 = switcher.getAccountsStatus({
      platform: 'darwin',
      stateDir: tmp,
      keychain: kc1,
      currentEmail: 'cherishlv1998@gmail.com',
      currentTierName: 'Google AI Pro',
      detectAgyCliImpl: () => [],
    });
    assert.equal(st1.ok, true);
    assert.equal(st1.activeEmail, 'solaris1998llc@gmail.com');
    assert.equal(st1.activeTierName, 'Google AI Ultra 20x');
    assert.equal(st1.activeProfileId, 'solaris1998llc@gmail.com');
    assert.equal(st1.keychainLiveMismatch, true);
    assert.equal(st1.liveSessionEmail, 'cherishlv1998@gmail.com');
    assert.equal(st1.profiles[0].isActive, true);
    assert.equal(st1.profiles[0].tierName, 'Google AI Ultra 20x');
    const reloaded = switcher.loadProfilesRegistry({ stateDir: tmp });
    assert.equal(reloaded.profiles[0].tierName, 'Google AI Ultra 20x', 'must not overwrite Ultra tier with stale Pro hint');

    // Case 2: Already-corrupted fingerprint collision (saved solaris has cherish fp; active is cherish)
    switcher.saveProfilesRegistry(
      {
        profiles: [
          {
            id: 'solaris1998llc@gmail.com',
            email: 'solaris1998llc@gmail.com',
            label: '主力Ultra',
            tierName: 'Google AI Ultra 20x',
            tokenFingerprint: switcher.computeTokenFingerprint(secretPro),
          },
        ],
      },
      { stateDir: tmp }
    );
    const kc2 = makeMockKeychain({
      'gemini::antigravity': secretPro,
      'antigravity-hakimi-accounts::solaris1998llc@gmail.com': secretPro,
    });
    const st2 = switcher.getAccountsStatus({
      platform: 'darwin',
      stateDir: tmp,
      keychain: kc2,
      currentEmail: 'cherishlv1998@gmail.com',
      currentTierName: 'Google AI Pro',
      detectAgyCliImpl: () => [],
    });
    assert.equal(st2.ok, true);
    assert.equal(st2.activeEmail, 'cherishlv1998@gmail.com');
    assert.equal(st2.activeProfileId, null);
    assert.equal(st2.currentUnsaved, true);
    assert.equal(st2.profiles[0].isActive, false);
    assert.equal(st2.profiles[0].tierName, 'Google AI Ultra 20x');
  });
});

test('saveCurrentAccount and executeColdAccountJob trust token id_token_email over stale hint to prevent Vault overwrite', () => {
  withTempDir((tmp) => {
    const stateDir = path.join(tmp, 'state');
    const homeDir = path.join(tmp, 'home');
    const geminiDir = path.join(homeDir, '.gemini');
    const agDir = path.join(geminiDir, 'antigravity');
    const userDataDir = path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    const secretUltra = encodeGoKeyringSecret({
      id_token_email: 'solaris1998llc@gmail.com',
      user_tier: 'g1-ultra-tier',
      tier_display_name: 'Google AI Ultra',
      refresh_token: 'rt-ultra-keep-intact',
    });
    const secretPro = encodeGoKeyringSecret({
      id_token_email: 'cherishlv1998@gmail.com',
      tier_display_name: 'Google AI Pro',
      refresh_token: 'rt-pro-new-login',
    });
    const kc = makeMockKeychain({
      'gemini::antigravity': secretPro,
      'antigravity-hakimi-accounts::solaris1998llc@gmail.com': secretUltra,
    });
    switcher.saveProfilesRegistry(
      {
        profiles: [
          {
            id: 'solaris1998llc@gmail.com',
            email: 'solaris1998llc@gmail.com',
            label: '主力Ultra',
            tierName: 'Google AI Ultra 20x',
            tokenFingerprint: switcher.computeTokenFingerprint(secretUltra),
          },
        ],
      },
      { stateDir }
    );

    // User just signed into cherish (Pro) while renderer hint is still stale solaris (Ultra 20x) and clicks save/update
    const saveRes = switcher.saveCurrentAccount(
      { email: 'solaris1998llc@gmail.com', tierName: 'Google AI Ultra 20x' },
      { platform: 'darwin', stateDir, homeDir, userDataDir, keychain: kc, detectAgyCliImpl: () => [] }
    );
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.profile.id, 'cherishlv1998@gmail.com');
    assert.equal(saveRes.profile.email, 'cherishlv1998@gmail.com');
    assert.equal(saveRes.profile.tierName, 'Google AI Pro');
    // Crucial: solaris Vault entry & metadata remain completely untouched!
    assert.equal(kc.get('antigravity-hakimi-accounts', 'solaris1998llc@gmail.com'), secretUltra);
    assert.equal(kc.get('antigravity-hakimi-accounts', 'cherishlv1998@gmail.com'), secretPro);
    assert.equal(saveRes.status.profiles.length, 2);
    const solarisAfter = saveRes.status.profiles.find((p) => p.id === 'solaris1998llc@gmail.com');
    const cherishAfter = saveRes.status.profiles.find((p) => p.id === 'cherishlv1998@gmail.com');
    assert.equal(solarisAfter.label, '主力Ultra');
    assert.equal(solarisAfter.tierName, 'Google AI Ultra 20x');
    assert.equal(solarisAfter.isActive, false);
    assert.equal(cherishAfter.isActive, true);

    // Also verify cold prepare-add with stale job.currentEmail does not clobber solaris
    const archivePath = path.join(agDir, 'token_usage_archive_v2.json');
    fs.writeFileSync(
      archivePath,
      JSON.stringify({
        version: '2.0.0',
        firstUseDate: '2026-11-01',
        planStatus: { status: 'identified', tierKey: 'pro', tierName: 'Google AI Pro', email: 'cherishlv1998@gmail.com' },
        dailyMapBySource: { desktop: { '2026-11-01': { total: 1234 } }, cli: {}, legacyUnallocated: {} },
      })
    );
    const prepRes = coldHelper.executeColdAccountJob(
      {
        action: 'prepare-add',
        currentEmail: 'solaris1998llc@gmail.com',
        currentTierName: 'Google AI Ultra 20x',
        appBundlePath: '/Applications/哈基米.app',
        stateDir,
        userDataDir,
        geminiDir,
        homeDir,
      },
      { keychain: kc, skipStop: true, relaunch: false, detectAgyCliImpl: () => [] }
    );
    assert.equal(prepRes.ok, true);
    assert.equal(prepRes.backedUpProfile.id, 'cherishlv1998@gmail.com');
    assert.equal(kc.get('antigravity-hakimi-accounts', 'solaris1998llc@gmail.com'), secretUltra);
    assert.equal(prepRes.residueCleaned.clearedArchivePlanStatus, true);
    const archiveAfter = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    assert.equal(archiveAfter.planStatus, null, 'prepare-add must clear stale archive planStatus');
    assert.deepEqual(archiveAfter.dailyMapBySource.desktop['2026-11-01'], { total: 1234 }, 'token history must be preserved');
  });
});

test('meter-collector flags archive fallback and does not resurrect stale archive email when signed out', async () => {
  const collector = require(path.join(ROOT, 'payload', 'dist', 'meter-collector.js'));
  const tmpAg = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-acc-collector-'));
  const emptyCliDir = path.join(tmpAg, 'empty-cli');
  try {
    const archivePath = path.join(tmpAg, 'token_usage_archive_v2.json');
    fs.writeFileSync(
      archivePath,
      JSON.stringify({
        version: '2.0.0',
        firstUseDate: '2026-11-01',
        planStatus: {
          status: 'identified',
          tierKey: 'ultra',
          tierName: 'Google AI Ultra 20x',
          email: 'solaris1998llc@gmail.com',
        },
        dailyMapBySource: { desktop: {}, cli: {}, legacyUnallocated: {} },
      })
    );

    // 1. Offline/booting (userStatus: null): falls back to archiveV2 for display, flagged with isArchiveFallback=true
    const offline = await collector.collectTokenHistoryAsync({ agDir: tmpAg, agCliDir: emptyCliDir, userStatus: null });
    assert.equal(offline.planStatus.email, 'solaris1998llc@gmail.com');
    assert.equal(offline.planStatus.isArchiveFallback, true);

    // 2. Signed-out live RPC (empty userStatus object): must NOT resurrect stale solaris email from archiveV2
    const signedOut = await collector.collectTokenHistoryAsync({ agDir: tmpAg, agCliDir: emptyCliDir, userStatus: { userStatus: {} } });
    assert.equal(signedOut.planStatus.email, null);
    assert.equal(signedOut.planStatus.status, 'unidentified');
    assert.equal(signedOut.planStatus.isArchiveFallback, undefined);

    // 3. New account signed in (same or different tier): updates archiveV2 email cleanly
    const proA = await collector.collectTokenHistoryAsync({
      agDir: tmpAg,
      agCliDir: emptyCliDir,
      userStatus: { userStatus: { email: 'pro-a@gmail.com', userTier: { id: 'pro', name: 'Google AI Pro' } } },
    });
    assert.equal(proA.planStatus.email, 'pro-a@gmail.com');
    assert.equal(proA.planStatus.isArchiveFallback, undefined);

    const proB = await collector.collectTokenHistoryAsync({
      agDir: tmpAg,
      agCliDir: emptyCliDir,
      userStatus: { userStatus: { email: 'pro-b@gmail.com', userTier: { id: 'pro', name: 'Google AI Pro' } } },
    });
    assert.equal(proB.planStatus.email, 'pro-b@gmail.com');
    const savedArch = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    assert.equal(savedArch.planStatus.email, 'pro-b@gmail.com');
  } finally {
    fs.rmSync(tmpAg, { recursive: true, force: true });
  }
});

test('renderer account switcher ignores archive fallback email, refreshes live identity on open, and surfaces mismatch warning', async () => {
  const vm = require('vm');
  const byId = new Map();
  const makeNode = (tag, id = '') => {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const node = {
      nodeType: 1,
      tagName: String(tag || 'DIV').toUpperCase(),
      id,
      hidden: id === 'panel' || id === 'panel-tokens' || id === 'overflow-menu' || id === 'color-picker-popover' || id === 'accounts-popover' || id === 'acc-status',
      disabled: false,
      textContent: '',
      value: '',
      className: '',
      style: {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
        getPropertyValue(k) { return this[k] || ''; },
      },
      children,
      childNodes: children,
      parentElement: null,
      get isConnected() { return true; },
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      dispatch(type, ev = {}) {
        for (const fn of listeners.get(type) || []) fn(ev);
      },
      appendChild(child) {
        child.parentElement = node;
        children.push(child);
        return child;
      },
      replaceChildren(...items) {
        children.length = 0;
        for (const it of items) {
          if (it && typeof it === 'object') {
            it.parentElement = node;
            children.push(it);
          }
        }
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      contains(target) { return target === node || children.includes(target); },
      getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40 }; },
      remove() {},
      attachShadow() {
        let html = '';
        return {
          get innerHTML() { return html; },
          set innerHTML(val) {
            html = String(val || '');
            for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
              if (!byId.has(m[1])) byId.set(m[1], makeNode('DIV', m[1]));
            }
          },
          getElementById(k) { return byId.get(k) || null; },
          querySelector() { return null; },
          querySelectorAll() { return []; },
        };
      },
    };
    return node;
  };

  const body = makeNode('BODY', 'body');
  const fakeDoc = {
    hidden: false,
    body,
    documentElement: body,
    head: makeNode('HEAD', 'head'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    getElementById: (id) => byId.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };

  let historyForceCalls = 0;
  let livePlanStatus = {
    status: 'identified',
    email: 'stale-archive@gmail.com',
    tierName: 'Google AI Ultra 20x',
    isArchiveFallback: true,
  };
  const statusRequests = [];
  let nextAccountsReply = {
    ok: true,
    supported: true,
    hasActiveToken: true,
    activeEmail: 'solaris1998llc@gmail.com',
    activeTierName: 'Google AI Ultra 20x',
    activeProfileId: 'solaris1998llc@gmail.com',
    currentUnsaved: false,
    keychainLiveMismatch: false,
    liveSessionEmail: null,
    profiles: [
      { id: 'solaris1998llc@gmail.com', email: 'solaris1998llc@gmail.com', label: '主力Ultra', tierName: 'Google AI Ultra 20x', isActive: true, vaultPresent: true },
    ],
  };

  const sandbox = {
    location: { protocol: 'https:', hostname: '127.0.0.1', pathname: '/' },
    document: fakeDoc,
    navigator: { platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem: () => {} },
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    AbortController,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    JSON,
    console,
    contextMeterAPI: {
      getSettings: async () => ({ ok: true, uiPreferences: {} }),
      getTokenHistory: async (force) => {
        if (force) historyForceCalls++;
        return {
          ok: true,
          data: {
            updatedAt: '2026-11-27 15:00:00',
            firstUseDate: '2026-11-20',
            summary: { grandTotalTokens: 1000, todayTokens: 1000, monthTokens: 1000, yearTokens: 1000, totalConversations: 1, activeDaysCount: 1 },
            dailyMap: { '2026-11-27': { total: 1000, input: 600, output: 200, cache: 200, steps: 1 } },
            dailyMapBySource: { all: { '2026-11-27': { total: 1000, input: 600, output: 200, cache: 200, steps: 1 } }, desktop: {}, cli: {} },
            planStatus: livePlanStatus,
            rawPlanStatus: livePlanStatus,
            cascadeModelConfigs: [],
            speedRecords: [],
          },
        };
      },
      getAccountsStatus: async (opts) => {
        statusRequests.push(opts);
        return nextAccountsReply;
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const coreSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-core.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');
  vm.runInNewContext(`${coreSrc}\n${rendererSrc}`, sandbox, { filename: 'meter-renderer-accounts-test.js' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const api = sandbox.__AGContextMeter;
  // Archive fallback email must NOT be forwarded as currentEmail
  assert.equal(statusRequests[0].currentEmail, '');

  // Opening popover when current hint is empty/fallback forces a live token-history sync
  livePlanStatus = {
    status: 'identified',
    email: 'cherishlv1998@gmail.com',
    tierName: 'Google AI Pro',
  };
  nextAccountsReply = {
    ok: true,
    supported: true,
    hasActiveToken: true,
    activeEmail: 'solaris1998llc@gmail.com',
    activeTierName: '',
    activeProfileId: 'solaris1998llc@gmail.com',
    currentUnsaved: false,
    keychainLiveMismatch: true,
    liveSessionEmail: 'cherishlv1998@gmail.com',
    profiles: [
      { id: 'solaris1998llc@gmail.com', email: 'solaris1998llc@gmail.com', label: '主力Ultra', tierName: 'Google AI Ultra 20x', isActive: true, vaultPresent: true },
    ],
  };

  api.openAccountsPopoverForTest();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.ok(historyForceCalls >= 1, 'opening popover with fallback/empty hint should force live history sync');
  const snap = api.getAccountsUiSnapshotForTest();
  assert.equal(snap.currentEmailText, 'solaris1998llc@gmail.com');
  assert.equal(snap.statusHidden, false, 'keychain/session mismatch warning should be surfaced');
  assert.match(snap.statusText, /cherishlv1998@gmail\.com/);
  assert.match(snap.statusText, /solaris1998llc@gmail\.com/);
  // Must not leak cherish's Pro tier onto solaris's badge when mismatched
  assert.equal(byId.get('acc-current-tier').hidden, true);

  api.dispose();
});

test('executeColdAccountJob switch aborts with VAULT_IDENTITY_MISMATCH when target Vault snapshot belongs to another account', () => {
  withTempDir((tmp) => {
    const homeDir = path.join(tmp, 'home');
    const geminiDir = path.join(homeDir, '.gemini');
    const userDataDir = path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(geminiDir, { recursive: true });

    const appStoragePath = path.join(userDataDir, 'app_storage.json');
    fs.writeFileSync(
      appStoragePath,
      JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'charlie@gmail.com' })
    );

    const secretCharlie = encodeGoKeyringSecret({
      id_token_email: 'charlie@gmail.com',
      refresh_token: 'rt-charlie-active',
    });
    const secretBobPoisoned = encodeGoKeyringSecret({
      id_token_email: 'bob@gmail.com',
      refresh_token: 'rt-bob-poisoned',
    });
    const secretAliceValid = encodeGoKeyringSecret({
      id_token_email: 'Alice@Gmail.COM',
      refresh_token: 'rt-alice-valid',
    });

    const kc = makeMockKeychain({
      'gemini::antigravity': secretCharlie,
      // Poisoned Vault entry: stored under alice@gmail.com, but embedded token belongs to bob@gmail.com
      'antigravity-hakimi-accounts::alice@gmail.com': secretBobPoisoned,
      // Poisoned Vault entry with empty profile.email relying on targetId email fallback
      'antigravity-hakimi-accounts::dave@gmail.com': secretBobPoisoned,
      // Legitimate Vault entry with different email casing
      'antigravity-hakimi-accounts::alice-ok@gmail.com': secretAliceValid,
    });
    switcher.saveProfilesRegistry(
      {
        profiles: [
          {
            id: 'alice@gmail.com',
            email: 'alice@gmail.com',
            tierName: 'Google AI Ultra 20x',
            tokenFingerprint: coldHelper.computeTokenFingerprint(secretBobPoisoned),
          },
          {
            id: 'dave@gmail.com',
            email: '',
            tierName: 'Pro',
            tokenFingerprint: coldHelper.computeTokenFingerprint(secretBobPoisoned),
          },
          {
            id: 'alice-ok@gmail.com',
            email: 'alice@gmail.com',
            tierName: 'Google AI Ultra 20x',
            tokenFingerprint: coldHelper.computeTokenFingerprint(secretAliceValid),
          },
        ],
      },
      { stateDir }
    );

    const relaunches = [];
    const res = coldHelper.executeColdAccountJob(
      {
        action: 'switch',
        targetId: 'alice@gmail.com',
        currentEmail: 'charlie@gmail.com',
        appBundlePath: '/Applications/哈基米.app',
        stateDir,
        userDataDir,
        geminiDir,
        homeDir,
      },
      {
        keychain: kc,
        skipStop: true,
        sleepImpl: () => {},
        detectAgyCliImpl: () => [],
        spawnImpl: (bin, args) => {
          relaunches.push({ bin, args });
          return { pid: 9001, unref() {} };
        },
      }
    );

    assert.equal(res.ok, false);
    assert.equal(res.code, 'VAULT_IDENTITY_MISMATCH');
    assert.equal(res.targetId, 'alice@gmail.com');
    assert.equal(res.expectedEmail, 'alice@gmail.com');
    assert.equal(res.actualEmail, 'bob@gmail.com');
    assert.match(res.error, /alice@gmail\.com/);
    assert.match(res.error, /bob@gmail\.com/);
    // Active slot, Keychain writes, and app_storage must stay completely untouched
    assert.equal(kc.calls.set.length, 0);
    assert.equal(kc.get('gemini', 'antigravity'), secretCharlie);
    assert.deepEqual(JSON.parse(fs.readFileSync(appStoragePath, 'utf8')), {
      'agy.onboarding.lastLoginUsername': 'charlie@gmail.com',
    });
    assert.equal(res.relaunched, true);
    assert.equal(relaunches.length, 1);

    const lastRes = JSON.parse(fs.readFileSync(coldHelper.getColdResultPath({ stateDir }), 'utf8'));
    assert.equal(lastRes.ok, false);
    assert.equal(lastRes.code, 'VAULT_IDENTITY_MISMATCH');
    assert.equal(lastRes.expectedEmail, 'alice@gmail.com');
    assert.equal(lastRes.actualEmail, 'bob@gmail.com');

    // Also blocks when profile.email is empty and expected email falls back to targetId
    const resIdFallback = coldHelper.executeColdAccountJob(
      {
        action: 'switch',
        targetId: 'dave@gmail.com',
        currentEmail: 'charlie@gmail.com',
        appBundlePath: '/Applications/哈基米.app',
        stateDir,
        userDataDir,
        geminiDir,
        homeDir,
      },
      { keychain: kc, skipStop: true, relaunch: false, detectAgyCliImpl: () => [] }
    );
    assert.equal(resIdFallback.ok, false);
    assert.equal(resIdFallback.code, 'VAULT_IDENTITY_MISMATCH');
    assert.equal(resIdFallback.expectedEmail, 'dave@gmail.com');
    assert.equal(resIdFallback.actualEmail, 'bob@gmail.com');
    assert.equal(kc.calls.set.length, 0);

    // Case-insensitive match proceeds normally
    const resOk = coldHelper.executeColdAccountJob(
      {
        action: 'switch',
        targetId: 'alice-ok@gmail.com',
        currentEmail: 'charlie@gmail.com',
        appBundlePath: '/Applications/哈基米.app',
        stateDir,
        userDataDir,
        geminiDir,
        homeDir,
      },
      { keychain: kc, skipStop: true, relaunch: false, detectAgyCliImpl: () => [] }
    );
    assert.equal(resOk.ok, true);
    assert.equal(kc.get('gemini', 'antigravity'), secretAliceValid);
  });
});

test('Remote SSH switcher unwraps portable tokens, syncs per-host onboarding storage, probes metadata-only Vault, and guards mismatches', () => {
  withTempDir((tmp) => {
    const stateDir = path.join(tmp, 'state');
    const userDataDir = path.join(tmp, 'userData');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    // 1. unwrapStoredTokenJson
    const rawTokenObj = {
      token: {
        access_token: 'ya29.access-a',
        refresh_token: '1//0g-refresh-a',
      },
      id_token_email: 'Alice.Work@Corp.COM',
      auth_method: 'gcp',
    };
    const secretAlice = encodeGoKeyringSecret(rawTokenObj);
    const unwrapped = switcher.unwrapStoredTokenJson(secretAlice);
    assert.equal(unwrapped.ok, true);
    assert.deepEqual(JSON.parse(unwrapped.jsonText), rawTokenObj);
    assert.equal(Buffer.from(unwrapped.tokenJsonB64, 'base64').toString('utf8'), unwrapped.jsonText);

    const rawJsonRes = switcher.unwrapStoredTokenJson(JSON.stringify({ refresh_token: 'rt-raw' }));
    assert.equal(rawJsonRes.ok, true);

    const adcOnlySecret = encodeGoKeyringSecret({ id_token_email: 'adc@corp.com', auth_method: 'adc' });
    const adcRes = switcher.unwrapStoredTokenJson(adcOnlySecret);
    assert.equal(adcRes.ok, false);
    assert.equal(adcRes.code, 'NON_PORTABLE_CREDENTIAL');

    // 2. syncRemoteHostOnboardingStorage
    const hostId = '0123456789ab';
    const hostStoragePath = path.join(userDataDir, `app_storage.ssh-${hostId}.json`);
    fs.writeFileSync(
      hostStoragePath,
      JSON.stringify({
        keepWorkspace: '/home/dev/proj',
        'agy.onboarding.lastLoginUsername': 'old@gmail.com',
        'agy.onboarding.lastLoginIsGcpTos': 'false',
        'jetski.onboarding.lastLoginUsername': 'legacy@gmail.com',
        'jetski.onboarding.lastLoginIsGcpTos': 'false',
        'enable-wcv-three-layer-stack': 'true',
        'enable-remote-control-hub-browser-stream': 'true',
        'enable-agy-hub-cua-macos': 'true',
      })
    );
    const syncRes = switcher.syncRemoteHostOnboardingStorage(
      hostId,
      { username: 'Alice.Work@Corp.COM', isGcpTos: 'true' },
      { userDataDir }
    );
    assert.equal(syncRes.ok, true);
    const syncedData = JSON.parse(fs.readFileSync(hostStoragePath, 'utf8'));
    assert.deepEqual(syncedData, {
      keepWorkspace: '/home/dev/proj',
      'agy.onboarding.lastLoginUsername': 'Alice.Work@Corp.COM',
      'agy.onboarding.lastLoginIsGcpTos': 'true',
    });

    assert.equal(switcher.syncRemoteHostOnboardingStorage('../evil', null, { userDataDir }).ok, false);
    assert.equal(switcher.syncRemoteHostOnboardingStorage('not-12-hex', null, { userDataDir }).ok, false);

    // 3. getRemoteAccountsStatus: ZERO `-w` reads and ZERO local active-slot reads
    const secretBob = encodeGoKeyringSecret({
      token: { refresh_token: 'rt-bob' },
      id_token_email: 'bob@gmail.com',
    });
    const secretPoisoned = encodeGoKeyringSecret({
      token: { refresh_token: 'rt-other' },
      id_token_email: 'intruder@gmail.com',
    });
    const kc = makeMockKeychain({
      'gemini::antigravity': secretBob,
      'antigravity-hakimi-accounts::alice.work@corp.com': secretAlice,
      'antigravity-hakimi-accounts::bob@gmail.com': secretBob,
      'antigravity-hakimi-accounts::poisoned@gmail.com': secretPoisoned,
      'antigravity-hakimi-accounts::adc@corp.com': adcOnlySecret,
    });
    switcher.saveProfilesRegistry(
      {
        profiles: [
          { id: 'alice.work@corp.com', email: 'alice.work@corp.com', label: 'Work GCP', tierName: 'Google AI Pro' },
          { id: 'bob@gmail.com', email: 'bob@gmail.com', label: 'Personal', tierName: 'Google AI Ultra 20x' },
          { id: 'poisoned@gmail.com', email: 'poisoned@gmail.com', label: 'Broken' },
          { id: 'adc@corp.com', email: 'adc@corp.com', label: 'ADC Only' },
        ],
      },
      { stateDir }
    );

    const stSignedIn = switcher.getRemoteAccountsStatus({
      platform: 'darwin',
      stateDir,
      keychain: kc,
      remoteHostId: hostId,
      remoteLabel: 'devbox-sg',
      currentEmail: 'bob@gmail.com',
      currentTierName: 'Google AI Ultra 20x',
      remoteSignedIn: true,
      remoteStatusKnown: true,
    });
    assert.equal(stSignedIn.ok, true);
    assert.equal(stSignedIn.scope, 'ssh');
    assert.equal(stSignedIn.remoteHostId, hostId);
    assert.equal(stSignedIn.remoteLabel, 'devbox-sg');
    assert.equal(stSignedIn.activeEmail, 'bob@gmail.com');
    assert.equal(stSignedIn.activeProfileId, 'bob@gmail.com');
    assert.equal(stSignedIn.currentUnsaved, false);
    assert.equal(kc.calls.get.length, 0, 'getRemoteAccountsStatus must never call -w get()');
    assert.equal(
      kc.calls.has.some(([svc]) => svc === 'gemini'),
      false,
      'getRemoteAccountsStatus must never inspect local active slot'
    );
    assert.equal(stSignedIn.profiles.find((p) => p.id === 'bob@gmail.com').isActive, true);
    assert.equal(stSignedIn.profiles.find((p) => p.id === 'alice.work@corp.com').isActive, false);

    // Remote signed out
    const stSignedOut = switcher.getRemoteAccountsStatus({
      platform: 'darwin',
      stateDir,
      keychain: kc,
      remoteHostId: hostId,
      remoteLabel: 'devbox-sg',
      currentEmail: '',
      remoteSignedIn: false,
      remoteStatusKnown: true,
    });
    assert.equal(stSignedOut.hasActiveToken, false);
    assert.equal(stSignedOut.activeEmail, null);
    assert.equal(stSignedOut.profiles.every((p) => p.isActive === false), true);

    // 4. prepareRemoteSwitchAccountPayload: happy path, same-email block, VAULT_IDENTITY_MISMATCH, NON_PORTABLE_CREDENTIAL
    const prepOk = switcher.prepareRemoteSwitchAccountPayload(
      { targetId: 'alice.work@corp.com', currentEmail: 'bob@gmail.com' },
      { platform: 'darwin', stateDir, keychain: kc }
    );
    assert.equal(prepOk.ok, true);
    assert.equal(prepOk.targetProfile.id, 'alice.work@corp.com');
    assert.deepEqual(JSON.parse(Buffer.from(prepOk.tokenJsonB64, 'base64').toString('utf8')), rawTokenObj);
    assert.deepEqual(prepOk.onboardingTarget, { username: 'Alice.Work@Corp.COM', isGcpTos: 'true' });
    assert.equal(kc.calls.set.length, 0, 'prepareRemoteSwitchAccountPayload must never mutate local Keychain');

    const prepSame = switcher.prepareRemoteSwitchAccountPayload(
      { targetId: 'bob@gmail.com', currentEmail: 'BOB@gmail.com' },
      { platform: 'darwin', stateDir, keychain: kc }
    );
    assert.equal(prepSame.ok, false);
    assert.match(prepSame.error, /已经登录/);

    const prepMismatch = switcher.prepareRemoteSwitchAccountPayload(
      { targetId: 'poisoned@gmail.com', currentEmail: 'bob@gmail.com' },
      { platform: 'darwin', stateDir, keychain: kc }
    );
    assert.equal(prepMismatch.ok, false);
    assert.equal(prepMismatch.code, 'VAULT_IDENTITY_MISMATCH');

    const prepAdc = switcher.prepareRemoteSwitchAccountPayload(
      { targetId: 'adc@corp.com', currentEmail: 'bob@gmail.com' },
      { platform: 'darwin', stateDir, keychain: kc }
    );
    assert.equal(prepAdc.ok, false);
    assert.equal(prepAdc.code, 'NON_PORTABLE_CREDENTIAL');
  });
});

test('meter-main routes SSH accounts status & switch while keeping local Vault mutations blocked on SSH', async () => {
  const meterMain = require(path.join(ROOT, 'payload', 'dist', 'meter-main.js'));
  const meterMainSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-main.js'), 'utf8');
  // Verify all 4 Vault-mutation IPC handlers keep the SSH guard
  assert.ok(meterMainSrc.includes('rejectIfRemoteAccountMutationSender'));

  // 1. probeRemoteAccountIdentity: GetUserStatus signed-in vs GetAuthStatus / HasAuthToken signed-out
  const remoteMeta = { kind: 'ssh', hostId: '0123456789ab', label: 'devbox-sg' };
  const p1 = await meterMain.probeRemoteAccountIdentity(
    {},
    remoteMeta,
    'https://127.0.0.1:22401',
    {},
    {
      getRemoteSession: () => ({ origin: 'https://127.0.0.1:22401', csrfToken: 'tok-1' }),
      createRemoteSessionRequester: () => ({
        call: async (method) => {
          if (method === 'GetUserStatus') {
            return { userStatus: { email: 'alice@gmail.com', userTier: { id: 'pro', name: 'Google AI Pro' } } };
          }
          return {};
        },
      }),
    }
  );
  assert.deepEqual(p1, { known: true, signedIn: true, email: 'alice@gmail.com', tierName: 'Google AI Pro' });

  const p2 = await meterMain.probeRemoteAccountIdentity(
    {},
    remoteMeta,
    'https://127.0.0.1:22401',
    { currentEmail: 'stale-hint@gmail.com' },
    {
      getRemoteSession: () => ({ origin: 'https://127.0.0.1:22401', csrfToken: 'tok-1' }),
      createRemoteSessionRequester: () => ({
        call: async (method) => {
          if (method === 'GetUserStatus') return { userStatus: {} };
          if (method === 'GetAuthStatus') return { isAuthenticated: false };
          return {};
        },
      }),
    }
  );
  assert.deepEqual(p2, { known: true, signedIn: false, email: '', tierName: '' });

  // 2. handleAccountsStatus + handleAccountsSwitch for SSH sender
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ssh-main-'));
  try {
    const stateDir = path.join(tmp, 'state');
    const userDataDir = path.join(tmp, 'userData');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    const secretAlice = encodeGoKeyringSecret({ token: { refresh_token: 'rt-a' }, id_token_email: 'alice@gmail.com' });
    const secretBob = encodeGoKeyringSecret({ token: { refresh_token: 'rt-b' }, id_token_email: 'bob@gmail.com' });
    const kc = makeMockKeychain({
      'antigravity-hakimi-accounts::alice@gmail.com': secretAlice,
      'antigravity-hakimi-accounts::bob@gmail.com': secretBob,
    });
    switcher.saveProfilesRegistry(
      {
        profiles: [
          { id: 'alice@gmail.com', email: 'alice@gmail.com', label: 'Alice' },
          { id: 'bob@gmail.com', email: 'bob@gmail.com', label: 'Bob' },
        ],
      },
      { stateDir }
    );

    const statusRes = await meterMain.handleAccountsStatus(
      { sender: {} },
      { consumeLastResult: true, platform: 'darwin', stateDir, keychain: kc },
      {
        isLocalMainFrameSender: () => new URL('https://127.0.0.1:22401/'),
        getRemoteBackendForSender: () => remoteMeta,
        probeRemoteAccountIdentity: async () => ({ known: true, signedIn: true, email: 'alice@gmail.com', tierName: 'Pro' }),
        readRemoteSwitchResult: () => ({
          ok: true,
          action: 'ssh-switch',
          hostId: remoteMeta.hostId,
          label: 'devbox-sg',
          switchedTo: { id: 'alice@gmail.com', email: 'alice@gmail.com' },
          completedAt: new Date().toISOString(),
        }),
        isRemoteAccountSwitchInFlight: () => false,
      }
    );
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.scope, 'ssh');
    assert.equal(statusRes.activeEmail, 'alice@gmail.com');
    assert.equal(statusRes.lastColdResult.action, 'ssh-switch');

    const invalidated = [];
    let restartInvoked = false;
    let localColdQuitCalled = false;
    const switchRes = await meterMain.handleAccountsSwitch(
      { sender: {} },
      { targetId: 'bob@gmail.com' },
      {
        isLocalMainFrameSender: () => new URL('https://127.0.0.1:22401/'),
        getRemoteBackendForSender: () => remoteMeta,
        probeRemoteAccountIdentity: async () => ({ known: true, signedIn: true, email: 'alice@gmail.com', tierName: 'Pro' }),
        switcherOptions: { platform: 'darwin', stateDir, keychain: kc },
        userDataDir,
        restartDelayMs: 0,
        invalidateRemoteAccountCaches: (hid) => invalidated.push(hid),
        triggerColdQuitAfterHandoff: () => { localColdQuitCalled = true; },
        prepareRemoteHostAccountSwitch: (opts) => ({
          ok: true,
          hostId: opts.hostId,
          hostLabel: 'devbox-sg',
          targetProfile: opts.targetProfile,
          runRestart: async () => {
            restartInvoked = true;
            await opts.onBeforeRestart();
            await opts.onSuccess();
            return { ok: true };
          },
        }),
      }
    );

    assert.equal(switchRes.ok, true);
    assert.equal(switchRes.scope, 'ssh');
    assert.equal(switchRes.remoteSwitching, true);
    assert.equal(switchRes.hostLabel, 'devbox-sg');
    assert.equal(switchRes.targetProfile.id, 'bob@gmail.com');
    assert.equal(restartInvoked, true);
    assert.equal(localColdQuitCalled, false, 'SSH switch must never quit local desktop app');
    assert.deepEqual(invalidated, [remoteMeta.hostId, remoteMeta.hostId]);

    const hostStore = JSON.parse(fs.readFileSync(path.join(userDataDir, `app_storage.ssh-${remoteMeta.hostId}.json`), 'utf8'));
    assert.equal(hostStore['agy.onboarding.lastLoginUsername'], 'bob@gmail.com');
    const updatedReg = switcher.loadProfilesRegistry({ stateDir });
    assert.ok(updatedReg.profiles.find((p) => p.id === 'bob@gmail.com').lastUsedAt);
    assert.equal(updatedReg.profiles.find((p) => p.id === 'bob@gmail.com').lastSwitchedOutAt, '');
    assert.ok(
      updatedReg.profiles.find((p) => p.id === 'alice@gmail.com').lastSwitchedOutAt,
      'outgoing SSH account should record lastSwitchedOutAt on successful switch'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('renderer account switcher supports Remote SSH read-only local Vault selection, signed-out pill, switch flow, and feedback', async () => {
  const vm = require('vm');
  const byId = new Map();
  const makeNode = (tag, id = '') => {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const matchSelector = (n, sel) => {
      if (!sel) return false;
      if (sel.startsWith('#')) return n.id === sel.slice(1);
      if (sel.startsWith('.')) return String(n.className || '').split(/\s+/).includes(sel.slice(1));
      return false;
    };
    const collectAll = (root, sel, acc = []) => {
      for (const ch of root.children) {
        if (matchSelector(ch, sel)) acc.push(ch);
        collectAll(ch, sel, acc);
      }
      return acc;
    };
    const node = {
      nodeType: 1,
      tagName: String(tag || 'DIV').toUpperCase(),
      id,
      hidden: id === 'panel' || id === 'panel-tokens' || id === 'overflow-menu' || id === 'color-picker-popover' || id === 'accounts-popover' || id === 'acc-status' || id === 'acc-host-pill' || id === 'acc-login-pill' || id === 'acc-switch-confirm' || id === 'acc-add-confirm',
      disabled: false,
      textContent: '',
      value: '',
      className: '',
      style: {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
        getPropertyValue(k) { return this[k] || ''; },
      },
      children,
      childNodes: children,
      parentElement: null,
      get isConnected() { return true; },
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      dispatch(type, ev = {}) {
        for (const fn of listeners.get(type) || []) fn(ev);
      },
      appendChild(child) {
        child.parentElement = node;
        children.push(child);
        return child;
      },
      replaceChildren(...items) {
        children.length = 0;
        for (const it of items) {
          if (it && typeof it === 'object') {
            it.parentElement = node;
            children.push(it);
          }
        }
      },
      querySelector(sel) { return collectAll(node, sel)[0] || null; },
      querySelectorAll(sel) { return collectAll(node, sel); },
      closest() { return null; },
      contains(target) { return target === node || children.includes(target); },
      getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40 }; },
      remove() {},
      attachShadow() {
        let html = '';
        return {
          get innerHTML() { return html; },
          set innerHTML(val) {
            html = String(val || '');
            for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
              if (!byId.has(m[1])) byId.set(m[1], makeNode('DIV', m[1]));
            }
          },
          getElementById(k) { return byId.get(k) || null; },
          querySelector() { return null; },
          querySelectorAll() { return []; },
        };
      },
    };
    return node;
  };

  const body = makeNode('BODY', 'body');
  const fakeDoc = {
    hidden: false,
    body,
    documentElement: body,
    head: makeNode('HEAD', 'head'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    getElementById: (id) => byId.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };

  let nextAccountsReply = {
    ok: true,
    supported: true,
    scope: 'ssh',
    remoteHostId: '0123456789ab',
    remoteLabel: 'devbox-sg',
    hasActiveToken: true,
    remoteStatusKnown: true,
    activeEmail: 'alice@gmail.com',
    activeTierName: 'Google AI Pro',
    activeProfileId: 'alice@gmail.com',
    currentUnsaved: false,
    profiles: [
      { id: 'alice@gmail.com', email: 'alice@gmail.com', label: 'Alice', tierName: 'Google AI Pro', isActive: true, vaultPresent: true },
      { id: 'bob@gmail.com', email: 'bob@gmail.com', label: 'Bob Ultra', tierName: 'Google AI Ultra 20x', isActive: false, vaultPresent: true },
    ],
    lastColdResult: {
      ok: true,
      action: 'ssh-switch',
      hostId: '0123456789ab',
      label: 'devbox-sg',
      switchedTo: { id: 'alice@gmail.com', email: 'alice@gmail.com', label: 'Alice' },
      completedAt: new Date().toISOString(),
    },
  };
  const switchCalls = [];

  const sandbox = {
    __AGContextMeterRemote: { kind: 'ssh', hostId: '0123456789ab', label: 'devbox-sg' },
    location: { protocol: 'https:', hostname: '127.0.0.1', pathname: '/' },
    document: fakeDoc,
    navigator: { platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem: () => {} },
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    AbortController,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    JSON,
    console,
    contextMeterAPI: {
      getSettings: async () => ({ ok: true, uiPreferences: {} }),
      getTokenHistory: async () => ({
        ok: true,
        data: {
          updatedAt: '2026-12-01 01:00:00',
          firstUseDate: '2026-11-20',
          summary: { grandTotalTokens: 1000, todayTokens: 1000, monthTokens: 1000, yearTokens: 1000, totalConversations: 1, activeDaysCount: 1 },
          dailyMap: {},
          dailyMapBySource: { all: {}, desktop: {}, cli: {} },
          planStatus: { status: 'identified', email: 'alice@gmail.com', tierName: 'Google AI Pro' },
          rawPlanStatus: { status: 'identified', email: 'alice@gmail.com', tierName: 'Google AI Pro' },
          cascadeModelConfigs: [],
          speedRecords: [],
        },
      }),
      getAccountsStatus: async () => nextAccountsReply,
      switchAccount: async (payload) => {
        switchCalls.push(payload);
        return {
          ok: true,
          supported: true,
          scope: 'ssh',
          remoteSwitching: true,
          hostId: '0123456789ab',
          hostLabel: 'devbox-sg',
          targetProfile: { id: payload.targetId, email: payload.targetId, label: 'Bob Ultra' },
        };
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const coreSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-core.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');
  vm.runInNewContext(`${coreSrc}\n${rendererSrc}`, sandbox, { filename: 'meter-renderer-ssh-accounts-test.js' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const api = sandbox.__AGContextMeter;
  api.openAccountsPopoverForTest();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const snap1 = api.getAccountsUiSnapshotForTest();
  assert.equal(snap1.available, true);
  assert.equal(snap1.isRemote, true);
  assert.equal(snap1.hostLabel, 'devbox-sg');
  assert.equal(snap1.titleText, '远端账号切换');
  assert.equal(snap1.hostPillText, 'devbox-sg');
  assert.equal(snap1.currentEmailText, 'alice@gmail.com');
  assert.equal(snap1.saveBtnHidden, true, 'SSH must hide Save Current button');
  assert.equal(snap1.addBtnHidden, true, 'SSH must hide Add Account button');
  assert.equal(snap1.settingsSaveBtnHidden, true, 'SSH Settings card must hide Save button');
  assert.equal(snap1.settingsAddBtnHidden, true, 'SSH Settings card must hide Add button');
  assert.equal(snap1.settingsAutoAgyHidden, true, 'SSH Settings card must hide autoManageAgy toggle');
  assert.equal(snap1.rowCount, 2);
  assert.equal(snap1.miniActionBtnCount, 0, 'SSH must hide rename and delete buttons on rows');
  assert.equal(snap1.statusHidden, false);
  assert.match(snap1.statusText, /devbox-sg/);
  assert.match(snap1.statusText, /Alice/);

  // Signed-out remote shows SSH login fallback pill when quota card is hidden
  nextAccountsReply = {
    ...nextAccountsReply,
    hasActiveToken: false,
    activeEmail: null,
    activeProfileId: null,
    lastColdResult: null,
    profiles: nextAccountsReply.profiles.map((p) => ({ ...p, isActive: false })),
  };
  await api.refreshAccountsStatusForTest({ silent: true });
  const snapSignedOut = api.getAccountsUiSnapshotForTest();
  assert.equal(snapSignedOut.loginPillVisible, true);
  assert.equal(snapSignedOut.loginPillText, '切换远端账号');
  assert.equal(snapSignedOut.currentEmailText, '远端当前未登录');

  // Clicking row 2 opens SSH switch confirmation, clicking confirm triggers switchAccount -> remoteSwitching status
  const listEl = byId.get('acc-list');
  const bobRow = listEl.children[1];
  bobRow.dispatch('click');
  assert.equal(api.getAccountsUiSnapshotForTest().pendingSwitchId, 'bob@gmail.com');
  assert.match(byId.get('acc-switch-confirm-text').textContent, /devbox-sg/);
  assert.match(byId.get('acc-switch-confirm-text').textContent, /Bob Ultra/);

  byId.get('acc-btn-switch-go').dispatch('click');
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(switchCalls.length, 1);
  assert.equal(switchCalls[0].targetId, 'bob@gmail.com');
  const snapSwitching = api.getAccountsUiSnapshotForTest();
  assert.equal(snapSwitching.busy, true);
  assert.match(snapSwitching.statusText, /devbox-sg/);
  assert.match(snapSwitching.statusText, /Bob Ultra/);

  // Switching panel language updates SSH labels immediately
  await api.setPanelLanguage('en', { persist: false });
  assert.equal(api.getAccountsUiSnapshotForTest().titleText, 'Remote Account Switch');

  api.dispose();
});

test('settings card + 添加新账号 shows inline confirmation inside card and triggers prepareAddAccount with visible feedback', async () => {
  const vm = require('vm');
  const byId = new Map();
  const makeNode = (tag, id = '') => {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const node = {
      nodeType: 1,
      tagName: String(tag || 'DIV').toUpperCase(),
      id,
      hidden:
        id === 'panel' ||
        id === 'panel-tokens' ||
        id === 'overflow-menu' ||
        id === 'color-picker-popover' ||
        id === 'accounts-popover' ||
        id === 'acc-status' ||
        id === 'accounts-settings-add-confirm',
      disabled: false,
      textContent: '',
      value: '',
      className: '',
      style: {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
        getPropertyValue(k) { return this[k] || ''; },
      },
      children,
      childNodes: children,
      parentElement: null,
      get isConnected() { return true; },
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      dispatch(type, ev = {}) {
        for (const fn of listeners.get(type) || []) fn(ev);
      },
      appendChild(child) {
        child.parentElement = node;
        children.push(child);
        return child;
      },
      replaceChildren(...items) {
        children.length = 0;
        for (const it of items) {
          if (it && typeof it === 'object') {
            it.parentElement = node;
            children.push(it);
          }
        }
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      contains(target) { return target === node || children.includes(target); },
      getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40 }; },
      scrollIntoView() {},
      remove() {},
      attachShadow() {
        let html = '';
        return {
          get innerHTML() { return html; },
          set innerHTML(val) {
            html = String(val || '');
            for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
              if (!byId.has(m[1])) byId.set(m[1], makeNode('DIV', m[1]));
            }
          },
          getElementById(k) { return byId.get(k) || null; },
          querySelector() { return null; },
          querySelectorAll() { return []; },
        };
      },
    };
    return node;
  };

  const body = makeNode('BODY', 'body');
  const fakeDoc = {
    hidden: false,
    body,
    documentElement: body,
    head: makeNode('HEAD', 'head'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    getElementById: (id) => byId.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };

  const prepareCalls = [];
  const sandbox = {
    location: { protocol: 'https:', hostname: '127.0.0.1', pathname: '/' },
    document: fakeDoc,
    navigator: { platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem: () => {} },
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    AbortController,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    JSON,
    console,
    contextMeterAPI: {
      getSettings: async () => ({ ok: true, uiPreferences: {} }),
      getTokenHistory: async () => ({
        ok: true,
        data: {
          updatedAt: '2026-12-05 18:00:00',
          firstUseDate: '2026-11-20',
          summary: { grandTotalTokens: 1000, todayTokens: 1000, monthTokens: 1000, yearTokens: 1000, totalConversations: 1, activeDaysCount: 1 },
          dailyMap: {},
          dailyMapBySource: { all: {}, desktop: {}, cli: {} },
          planStatus: { status: 'identified', email: 'haroldkane64.kr@gmail.com', tierName: 'Google AI Ultra 20x' },
          rawPlanStatus: { status: 'identified', email: 'haroldkane64.kr@gmail.com', tierName: 'Google AI Ultra 20x' },
          cascadeModelConfigs: [],
          speedRecords: [],
        },
      }),
      getAccountsStatus: async () => ({
        ok: true,
        supported: true,
        hasActiveToken: true,
        activeEmail: 'haroldkane64.kr@gmail.com',
        activeTierName: 'Google AI Ultra 20x',
        activeProfileId: 'haroldkane64.kr@gmail.com',
        currentUnsaved: false,
        agyCliRunning: false,
        profiles: [
          { id: 'haroldkane64.kr@gmail.com', email: 'haroldkane64.kr@gmail.com', tierName: 'Google AI Ultra 20x', isActive: true, vaultPresent: true },
        ],
      }),
      prepareAddAccount: async (payload) => {
        prepareCalls.push(payload);
        return { ok: true, supported: true, coldSwitching: true };
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const coreSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-core.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');
  vm.runInNewContext(`${coreSrc}\n${rendererSrc}`, sandbox, { filename: 'meter-renderer-settings-add-test.js' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const api = sandbox.__AGContextMeter;
  const addBtn = byId.get('btn-accounts-settings-add');
  const addConfirm = byId.get('accounts-settings-add-confirm');
  const addCancel = byId.get('btn-accounts-settings-add-cancel');
  const addGo = byId.get('btn-accounts-settings-add-go');
  const resultBox = byId.get('accounts-settings-result');
  const resultText = byId.get('accounts-settings-result-text');

  assert.equal(addConfirm.hidden, true, 'inline add confirmation should start hidden');
  assert.equal(addBtn.getAttribute('aria-expanded'), 'false');

  // Click "+ 添加新账号" inside Settings card -> opens inline confirm, NOT hidden behind-panel popover
  addBtn.dispatch('click');
  const snapOpen = api.getAccountsUiSnapshotForTest();
  assert.equal(snapOpen.settingsAddConfirmOpen, true);
  assert.equal(snapOpen.settingsAddConfirmHidden, false);
  assert.equal(snapOpen.popoverOpen, false, 'settings card add should confirm inline rather than opening duplicate popover');
  assert.equal(addBtn.getAttribute('aria-expanded'), 'true');

  // Cancel hides inline confirm
  addCancel.dispatch('click');
  assert.equal(api.getAccountsUiSnapshotForTest().settingsAddConfirmHidden, true);
  assert.equal(addBtn.getAttribute('aria-expanded'), 'false');

  // Open again and confirm -> invokes prepareAddAccount and syncs status banner in Settings card
  addBtn.dispatch('click');
  assert.equal(api.getAccountsUiSnapshotForTest().settingsAddConfirmHidden, false);
  addGo.dispatch('click');
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(prepareCalls.length, 1);
  assert.equal(prepareCalls[0].currentEmail, 'haroldkane64.kr@gmail.com');
  assert.equal(api.getAccountsUiSnapshotForTest().settingsAddConfirmHidden, true);
  assert.equal(resultBox.style.display, 'block');
  assert.match(resultText.textContent, /备份当前账号|重启/);

  api.dispose();
});

test('autoManageAgy freezes detached/direct supervisors zombie-free, cleans CLI oauth file, and always SIGCONTs on completion or error', () => {
  withTempDir((tmp) => {
    const homeDir = path.join(tmp, 'home');
    const geminiDir = path.join(homeDir, '.gemini');
    const agDir = path.join(geminiDir, 'antigravity');
    const agCliDir = path.join(geminiDir, 'antigravity-cli');
    const userDataDir = path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
    const stateDir = path.join(tmp, 'state');

    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(path.join(agCliDir, 'cache'), { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    const cliTokPath = path.join(agCliDir, 'antigravity-oauth-token');
    const appTokPath = path.join(agDir, 'antigravity-oauth-token');
    const cliMarkerPath = path.join(agCliDir, 'cache', 'antigravity-keyring-unavailable');
    fs.writeFileSync(cliTokPath, '{"stale":true}');
    fs.writeFileSync(appTokPath, '{"stale":true}');
    fs.writeFileSync(cliMarkerPath, '1');

    const secretA = encodeGoKeyringSecret({ id_token_email: 'a@work.com', refresh_token: 'RT_A' });
    const secretB = encodeGoKeyringSecret({ id_token_email: 'b@home.com', refresh_token: 'RT_B' });
    const kc = makeMockKeychain({
      'gemini::antigravity': secretA,
      'antigravity-hakimi-accounts::b@home.com': secretB,
    });
    switcher.saveProfilesRegistry(
      { profiles: [{ id: 'b@home.com', email: 'b@home.com', tokenFingerprint: switcher.computeTokenFingerprint(secretB) }] },
      { stateDir }
    );

    let stagedJob = null;
    const preRes = switcher.startColdSwitchAccount(
      { targetId: 'b@home.com', currentEmail: 'a@work.com', autoManageAgy: true },
      {
        platform: 'darwin',
        stateDir,
        homeDir,
        geminiDir,
        userDataDir,
        keychain: kc,
        appBundlePath: '/Applications/哈基米.app',
        detectAgyCliImpl: () => [{ pid: 5001, command: '/usr/local/bin/agy' }],
        spawnImpl: (_bin, args) => {
          stagedJob = JSON.parse(fs.readFileSync(args[2], 'utf8'));
          return { pid: 8888, unref() {} };
        },
      }
    );
    assert.equal(preRes.ok, true);
    assert.equal(stagedJob.autoManageAgy, true);

    const aliveAgy = new Set([5001, 5002]);
    const signals = [];
    const buildTree = () => [
      { pid: 1001, ppid: 1, command: '/Applications/哈基米.app/Contents/MacOS/Antigravity' },
      { pid: 2001, ppid: 1, command: '/opt/botmux/bin/botmux __daemon' },
      { pid: 2002, ppid: 1, command: 'node /opt/famlr/repo/dist/cli/main.js --home /tmp/famlr daemon start --foreground' },
      { pid: 3001, ppid: 900, command: 'node /opt/persona/antigravity/companion.mjs --agy-bin /usr/local/bin/agy' },
      { pid: 4001, ppid: 800, command: '-zsh' },
      { pid: 4002, ppid: 800, command: 'claude -p hello' },
      ...(aliveAgy.has(5001) ? [{ pid: 5001, ppid: 3001, command: '/usr/local/bin/agy acp' }] : []),
      ...(aliveAgy.has(5002) ? [{ pid: 5002, ppid: 4001, command: 'agy --model pro' }] : []),
    ];

    const execRes = coldHelper.executeColdAccountJob(stagedJob, {
      keychain: kc,
      skipStop: true,
      relaunch: false,
      pollIntervalMs: 5,
      sleepImpl: () => {},
      detectAgyCliImpl: () => [...aliveAgy].map((pid) => ({ pid, command: 'agy' })),
      listProcessTreeImpl: buildTree,
      killImpl: (pid, sig) => {
        signals.push(`${pid}:${sig}`);
        if (sig === 'SIGTERM' && aliveAgy.has(pid)) {
          if (pid === 5001) {
            assert.equal(signals.includes('3001:SIGSTOP'), false, 'direct parent must still be awake to reap child');
          }
          aliveAgy.delete(pid);
        }
      },
    });

    assert.equal(execRes.ok, true);
    assert.equal(kc.get('gemini', 'antigravity'), secretB);
    assert.equal(fs.existsSync(cliTokPath), false);
    assert.equal(fs.existsSync(appTokPath), false);
    assert.equal(fs.existsSync(cliMarkerPath), false);
    assert.equal(fs.existsSync(coldHelper.getColdPausedPath({ stateDir })), false);

    const idxDetachedStop = signals.indexOf('2001:SIGSTOP');
    const idxFamlrStop = signals.indexOf('2002:SIGSTOP');
    const idxAgyTerm = signals.indexOf('5001:SIGTERM');
    const idxDirectStop = signals.indexOf('3001:SIGSTOP');
    const idxDirectCont = signals.indexOf('3001:SIGCONT');
    assert.ok(idxDetachedStop >= 0 && idxFamlrStop >= 0);
    assert.ok(idxDetachedStop < idxAgyTerm);
    assert.ok(idxAgyTerm < idxDirectStop);
    assert.ok(idxDirectStop < idxDirectCont);
    assert.ok(signals.includes('2001:SIGCONT') && signals.includes('2002:SIGCONT'));
    for (const untouched of [1001, 4001, 4002]) {
      assert.equal(signals.some((s) => s.startsWith(`${untouched}:`)), false);
    }
    assert.equal(execRes.agyManaged.stoppedAgyCount, 2);
    assert.equal(execRes.agyManaged.resumedSupervisorCount, 3);

    const errSignals = [];
    const failKc = {
      has() { throw new Error('钥匙串锁定模拟故障'); },
      get() { throw new Error('钥匙串锁定模拟故障'); },
      set() { throw new Error('钥匙串锁定模拟故障'); },
      delete() { throw new Error('钥匙串锁定模拟故障'); },
    };
    const failRes = coldHelper.executeColdAccountJob(
      { action: 'prepare-add', autoManageAgy: true, stateDir, homeDir, geminiDir, userDataDir },
      {
        keychain: failKc,
        skipStop: true,
        relaunch: false,
        sleepImpl: () => {},
        detectAgyCliImpl: () => [],
        listProcessTreeImpl: () => [{ pid: 2001, ppid: 1, command: '/opt/botmux/bin/botmux __daemon' }],
        killImpl: (pid, sig) => { errSignals.push(`${pid}:${sig}`); },
      }
    );
    assert.equal(failRes.ok, false);
    assert.deepEqual(errSignals, ['2001:SIGSTOP', '2001:SIGCONT']);

    fs.writeFileSync(
      coldHelper.getColdPausedPath({ stateDir }),
      JSON.stringify({
        version: '1.0.0',
        supervisors: [
          { pid: 2001, commandHead: '/opt/botmux/bin/botmux __daemon' },
          { pid: 2999, commandHead: 'node /opt/persona/antigravity/companion.mjs' },
        ],
      })
    );
    const healSignals = [];
    const healRes = coldHelper.recoverStalePausedSupervisors({
      stateDir,
      listProcessTreeImpl: () => [
        { pid: 2001, ppid: 1, command: '/opt/botmux/bin/botmux __daemon' },
        { pid: 2999, ppid: 1, command: '/usr/bin/vim unrelated-file.txt' },
      ],
      killImpl: (pid, sig) => { healSignals.push(`${pid}:${sig}`); },
    });
    assert.equal(healRes.recovered, true);
    assert.deepEqual(healSignals, ['2001:SIGCONT']);
    assert.equal(fs.existsSync(coldHelper.getColdPausedPath({ stateDir })), false);
  });
});

test('cleanupAccountLocalResidue eagerly removes all CLI/app fallback tokens and keyring markers without short-circuiting', () => {
  withTempDir((tmp) => {
    const homeDir = path.join(tmp, 'home');
    const geminiDir = path.join(homeDir, '.gemini');
    const userDataDir = path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
    const files = [
      path.join(geminiDir, 'jetski-standalone-oauth-token'),
      path.join(geminiDir, 'antigravity', 'antigravity-oauth-token'),
      path.join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
      path.join(geminiDir, 'antigravity-cli', 'jetski-standalone-oauth-token'),
      path.join(geminiDir, 'cache', 'antigravity-keyring-unavailable'),
      path.join(geminiDir, 'antigravity', 'cache', 'antigravity-keyring-unavailable'),
      path.join(geminiDir, 'antigravity-cli', 'cache', 'antigravity-keyring-unavailable'),
    ];
    fs.mkdirSync(userDataDir, { recursive: true });
    for (const f of files) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, 'stale');
    }

    const res = coldHelper.cleanupAccountLocalResidue({ homeDir, geminiDir, userDataDir });
    assert.equal(res.removedFallbackToken, true);
    assert.equal(res.removedAppFallbackToken, true);
    assert.equal(res.removedCliFallbackToken, true);
    assert.equal(res.removedKeyringMarker, true);
    for (const f of files) {
      assert.equal(fs.existsSync(f), false, `expected residue file removed: ${f}`);
    }
  });
});

test('detectAgySupervisorProcesses avoids shells, editors, search tools, and spaced macOS .app IDE bundles', () => {
  const rows = [
    { pid: 101, ppid: 1, command: 'zsh -c "node /opt/persona/antigravity/companion.mjs --agy-bin /usr/local/bin/agy"' },
    { pid: 102, ppid: 1, command: 'vim /opt/persona/antigravity/companion.mjs' },
    { pid: 103, ppid: 1, command: 'rg --agy-bin /usr/local/bin/agy' },
    { pid: 104, ppid: 1, command: 'zsh -c "famlr daemon start"' },
    { pid: 105, ppid: 1, command: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron --type=renderer' },
    { pid: 106, ppid: 1, command: '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) --type=utility' },
    { pid: 107, ppid: 1, command: '/Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm --workspace /tmp' },
    { pid: 201, ppid: 1, command: 'node /opt/persona/antigravity/companion.mjs --agy-bin /usr/local/bin/agy' },
    { pid: 202, ppid: 1, command: '/opt/botmux/bin/botmux __daemon' },
    { pid: 203, ppid: 1, command: 'node /opt/famlr/dist/cli.js daemon start' },
    { pid: 204, ppid: 1, command: '/Applications/Orca Agents.app/Contents/MacOS/Orca Agents /opt/orca/daemon-entry.js' },
    { pid: 301, ppid: 105, command: '/usr/local/bin/agy acp' },
    { pid: 302, ppid: 106, command: '/usr/local/bin/agy acp' },
    { pid: 303, ppid: 107, command: '/usr/local/bin/agy acp' },
  ];

  const found = coldHelper.detectAgySupervisorProcesses(rows, [301, 302, 303]);
  const pids = found.all.map((x) => x.pid).sort((a, b) => a - b);
  assert.deepEqual(pids, [201, 202, 203, 204]);
});

test('quiesceAgyAndSupervisors resumes paused supervisors on mid-quiesce throw, waits for defunct reap, and handles tight respawn loops', () => {
  withTempDir((tmp) => {
    const homeDir = path.join(tmp, 'home');
    const geminiDir = path.join(homeDir, '.gemini');
    const userDataDir = path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(userDataDir, { recursive: true });

    // 1. Mid-quiesce throw after SIGSTOPping detached supervisor must still SIGCONT and clear ledger
    let detectCalls = 0;
    const crashSignals = [];
    const crashRes = coldHelper.executeColdAccountJob(
      { action: 'prepare-add', autoManageAgy: true, stateDir, homeDir, geminiDir, userDataDir },
      {
        keychain: makeMockKeychain({}),
        skipStop: true,
        relaunch: false,
        pollIntervalMs: 5,
        sleepImpl: () => {},
        detectAgyCliImpl: () => {
          detectCalls += 1;
          if (detectCalls === 1) return [{ pid: 5001, command: 'agy' }];
          throw new Error('simulated ps crash mid-quiesce');
        },
        listProcessTreeImpl: () => [
          { pid: 2001, ppid: 1, command: '/opt/botmux/bin/botmux __daemon' },
          { pid: 5001, ppid: 1, command: '/usr/local/bin/agy acp' },
        ],
        killImpl: (pid, sig) => { crashSignals.push(`${pid}:${sig}`); },
      }
    );
    assert.equal(crashRes.ok, false);
    assert.ok(crashSignals.includes('2001:SIGSTOP'));
    assert.ok(crashSignals.includes('2001:SIGCONT'));
    assert.equal(fs.existsSync(coldHelper.getColdPausedPath({ stateDir })), false);

    // 2. Direct parent waits while exiting child is <defunct>, then pauses once reaped
    let phase = 'alive';
    const zombieSignals = [];
    const zRes = coldHelper.quiesceAgyAndSupervisors({
      stateDir,
      pollIntervalMs: 5,
      agyTermMs: 50,
      sleepImpl: () => {
        if (phase === 'defunct') phase = 'reaped';
      },
      detectAgyCliImpl: () => (phase === 'alive' ? [{ pid: 5101, command: 'agy' }] : []),
      listProcessTreeImpl: () => [
        { pid: 3101, ppid: 900, command: 'node /opt/persona/antigravity/companion.mjs' },
        ...(phase === 'alive' ? [{ pid: 5101, ppid: 3101, command: '/usr/local/bin/agy acp' }] : []),
        ...(phase === 'defunct' ? [{ pid: 5101, ppid: 3101, command: '<defunct>' }] : []),
      ],
      killImpl: (pid, sig) => {
        zombieSignals.push(`${pid}:${sig}`);
        if (pid === 5101 && sig === 'SIGTERM') phase = 'defunct';
        if (pid === 3101 && sig === 'SIGSTOP') {
          assert.equal(phase, 'reaped', 'direct parent must not be SIGSTOPped while child is still <defunct>');
        }
      },
    });
    assert.equal(zRes.ok, true);
    assert.ok(zombieSignals.includes('3101:SIGSTOP'));

    // 3. Direct parent that respawns agy immediately is frozen at fallback and post-pause cleanup clears remaining agy
    let parentPaused = false;
    let currentAgyPid = 6001;
    let agyAlive = true;
    const tightSignals = [];
    const tightRes = coldHelper.quiesceAgyAndSupervisors({
      stateDir,
      pollIntervalMs: 5,
      agyTermMs: 15,
      agyKillWaitMs: 15,
      sleepImpl: () => {},
      detectAgyCliImpl: () => (agyAlive ? [{ pid: currentAgyPid, command: 'agy' }] : []),
      listProcessTreeImpl: () => [
        { pid: 3201, ppid: 900, command: 'node /opt/custom/tight-supervisor.js' },
        ...(agyAlive ? [{ pid: currentAgyPid, ppid: 3201, command: '/usr/local/bin/agy acp' }] : []),
      ],
      killImpl: (pid, sig) => {
        tightSignals.push(`${pid}:${sig}`);
        if (pid === 3201 && sig === 'SIGSTOP') {
          parentPaused = true;
        }
        if (pid === currentAgyPid && (sig === 'SIGTERM' || sig === 'SIGKILL')) {
          if (parentPaused) {
            agyAlive = false;
          } else {
            currentAgyPid += 1;
          }
        }
      },
    });
    assert.equal(tightRes.ok, true);
    assert.equal(parentPaused, true);
    assert.equal(agyAlive, false);
    assert.ok(tightSignals.includes('3201:SIGSTOP'));
  });
});

test('renderer settings card and popover autoManageAgy checkboxes stay synced, persist to localStorage, and toggle agy blocking', async () => {
  const vm = require('vm');
  const byId = new Map();
  const makeNode = (tag, id = '') => {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const node = {
      nodeType: 1,
      tagName: String(tag || 'DIV').toUpperCase(),
      id,
      hidden:
        id === 'panel' ||
        id === 'panel-tokens' ||
        id === 'overflow-menu' ||
        id === 'color-picker-popover' ||
        id === 'accounts-popover' ||
        id === 'acc-status' ||
        id === 'acc-agy-warn' ||
        id === 'accounts-settings-add-confirm',
      disabled: false,
      checked: id === 'acc-chk-auto-agy' || id === 'chk-accounts-settings-auto-agy',
      textContent: '',
      value: '',
      className: '',
      style: {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
        getPropertyValue(k) { return this[k] || ''; },
      },
      children,
      childNodes: children,
      parentElement: null,
      get isConnected() { return true; },
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      dispatch(type, ev = {}) {
        for (const fn of listeners.get(type) || []) fn(ev);
      },
      appendChild(child) {
        child.parentElement = node;
        children.push(child);
        return child;
      },
      replaceChildren(...items) {
        children.length = 0;
        for (const it of items) {
          if (it && typeof it === 'object') {
            it.parentElement = node;
            children.push(it);
          }
        }
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      contains(target) { return target === node || children.includes(target); },
      getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40 }; },
      scrollIntoView() {},
      remove() {},
      attachShadow() {
        let html = '';
        return {
          get innerHTML() { return html; },
          set innerHTML(val) {
            html = String(val || '');
            for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
              if (!byId.has(m[1])) byId.set(m[1], makeNode('DIV', m[1]));
            }
          },
          getElementById(k) { return byId.get(k) || null; },
          querySelector() { return null; },
          querySelectorAll() { return []; },
        };
      },
    };
    return node;
  };

  const body = makeNode('BODY', 'body');
  const fakeDoc = {
    hidden: false,
    body,
    documentElement: body,
    head: makeNode('HEAD', 'head'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    getElementById: (id) => byId.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };

  const storageMap = new Map();
  const switchCalls = [];
  const sandbox = {
    location: { protocol: 'https:', hostname: '127.0.0.1', pathname: '/' },
    document: fakeDoc,
    navigator: { platform: 'MacIntel' },
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { storageMap.set(k, String(v)); },
    },
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    AbortController,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    JSON,
    console,
    contextMeterAPI: {
      getSettings: async () => ({ ok: true, uiPreferences: {} }),
      getTokenHistory: async () => ({
        ok: true,
        data: {
          updatedAt: '2026-12-07 10:00:00',
          firstUseDate: '2026-11-20',
          summary: { grandTotalTokens: 1000, todayTokens: 1000, monthTokens: 1000, yearTokens: 1000, totalConversations: 1, activeDaysCount: 1 },
          dailyMap: {},
          dailyMapBySource: { all: {}, desktop: {}, cli: {} },
          planStatus: { status: 'identified', email: 'alice@gmail.com', tierName: 'Google AI Pro' },
          rawPlanStatus: { status: 'identified', email: 'alice@gmail.com', tierName: 'Google AI Pro' },
          cascadeModelConfigs: [],
          speedRecords: [],
        },
      }),
      getAccountsStatus: async () => ({
        ok: true,
        supported: true,
        hasActiveToken: true,
        activeEmail: 'alice@gmail.com',
        activeTierName: 'Google AI Pro',
        activeProfileId: 'alice@gmail.com',
        currentUnsaved: false,
        agyCliRunning: true,
        agyCliPids: [5001],
        profiles: [
          { id: 'alice@gmail.com', email: 'alice@gmail.com', label: 'Alice', isActive: true, vaultPresent: true },
          { id: 'bob@gmail.com', email: 'bob@gmail.com', label: 'Bob', isActive: false, vaultPresent: true },
        ],
      }),
      switchAccount: async (payload) => {
        switchCalls.push(payload);
        return { ok: true, supported: true, coldSwitching: true, targetProfile: { id: payload.targetId, email: payload.targetId, label: 'Bob' } };
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const coreSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-core.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');
  vm.runInNewContext(`${coreSrc}\n${rendererSrc}`, sandbox, { filename: 'meter-renderer-auto-agy-test.js' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const api = sandbox.__AGContextMeter;
  const settingsChk = byId.get('chk-accounts-settings-auto-agy');
  const popoverChk = byId.get('acc-chk-auto-agy');
  const settingsAddBtn = byId.get('btn-accounts-settings-add');
  const summaryEl = byId.get('accounts-settings-summary');

  const snapInit = api.getAccountsUiSnapshotForTest();
  assert.equal(snapInit.autoManageAgy, true);
  assert.equal(snapInit.settingsAutoAgyHidden, false);
  assert.equal(snapInit.settingsAutoAgyChecked, true);
  assert.equal(snapInit.agyWarnVisible, true);
  assert.equal(settingsAddBtn.disabled, false);

  // Uncheck from Settings card -> persists 'false', syncs popover checkbox, and blocks switching/add
  settingsChk.checked = false;
  settingsChk.dispatch('change', { target: settingsChk });
  assert.equal(storageMap.get('ag-acc-auto-manage-agy'), 'false');
  assert.equal(popoverChk.checked, false);
  assert.equal(settingsAddBtn.disabled, true);
  assert.match(summaryEl.textContent, /开启自动接管/);

  // Re-check from Settings card -> persists 'true', syncs popover checkbox, and passes autoManageAgy: true on switch
  settingsChk.checked = true;
  settingsChk.dispatch('change', { target: settingsChk });
  assert.equal(storageMap.get('ag-acc-auto-manage-agy'), 'true');
  assert.equal(popoverChk.checked, true);
  assert.equal(settingsAddBtn.disabled, false);

  // Switch via popover confirmation
  const listEl = byId.get('acc-list');
  listEl.children[1].dispatch('click');
  byId.get('acc-btn-switch-go').dispatch('click');
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(switchCalls.length, 1);
  assert.equal(switchCalls[0].targetId, 'bob@gmail.com');
  assert.equal(switchCalls[0].autoManageAgy, true);

  api.dispose();
});

test('lastSwitchedOutAt records outgoing switch/prepare-add timestamps accurately and never stamps on save or failure', () => {
  withTempDir((tmp) => {
    const homeDir = path.join(tmp, 'home');
    const geminiDir = path.join(homeDir, '.gemini');
    const userDataDir = path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(userDataDir, { recursive: true });

    const secretA = encodeGoKeyringSecret({ id_token_email: 'alice@work.com', refresh_token: 'RT_A' });
    const secretB = encodeGoKeyringSecret({ id_token_email: 'bob@home.com', refresh_token: 'RT_B' });
    const secretU = encodeGoKeyringSecret({ id_token_email: 'unsaved@lab.com', refresh_token: 'RT_U' });
    const kc = makeMockKeychain({
      'gemini::antigravity': secretA,
      'antigravity-hakimi-accounts::bob@home.com': secretB,
    });

    // Invalid timestamp string is sanitized to empty string
    const normalizedBad = coldHelper.normalizeRegistryEntry({
      id: 'bob@home.com',
      email: 'bob@home.com',
      lastSwitchedOutAt: 'not-a-valid-date',
    });
    assert.equal(normalizedBad.lastSwitchedOutAt, '');

    switcher.saveProfilesRegistry(
      {
        profiles: [
          { id: 'bob@home.com', email: 'bob@home.com', label: 'Bob', tokenFingerprint: switcher.computeTokenFingerprint(secretB) },
        ],
      },
      { stateDir }
    );

    // 1. Manual saveCurrentAccount must NOT stamp lastSwitchedOutAt
    const savedA = switcher.saveCurrentAccount(
      { email: 'alice@work.com', label: 'Alice', tierName: 'Pro' },
      { platform: 'darwin', stateDir, homeDir, userDataDir, keychain: kc, detectAgyCliImpl: () => [] }
    );
    assert.equal(savedA.ok, true);
    assert.equal(savedA.profile.lastSwitchedOutAt, '');

    // 2. Failed switch (active slot write fails) must NOT stamp outgoing lastSwitchedOutAt
    const failWriteKc = {
      has: (s, a) => kc.has(s, a),
      get: (s, a) => kc.get(s, a),
      delete: (s, a) => kc.delete(s, a),
      set(s, a, v) {
        if (s === switcher.ACTIVE_KEYCHAIN_SERVICE && a === switcher.ACTIVE_KEYCHAIN_ACCOUNT) {
          throw new Error('simulated keychain write error');
        }
        return kc.set(s, a, v);
      },
    };
    const failedSwitch = coldHelper.executeColdAccountJob(
      {
        action: 'switch',
        targetId: 'bob@home.com',
        currentEmail: 'alice@work.com',
        stateDir,
        homeDir,
        geminiDir,
        userDataDir,
      },
      { keychain: failWriteKc, skipStop: true, relaunch: false, detectAgyCliImpl: () => [] }
    );
    assert.equal(failedSwitch.ok, false);
    assert.equal(
      switcher.loadProfilesRegistry({ stateDir }).profiles.find((p) => p.id === 'alice@work.com').lastSwitchedOutAt,
      ''
    );

    // 3. Successful cold switch alice -> bob stamps lastSwitchedOutAt on alice only
    const sw1 = coldHelper.executeColdAccountJob(
      {
        action: 'switch',
        targetId: 'bob@home.com',
        currentEmail: 'alice@work.com',
        stateDir,
        homeDir,
        geminiDir,
        userDataDir,
      },
      { keychain: kc, skipStop: true, relaunch: false, detectAgyCliImpl: () => [] }
    );
    assert.equal(sw1.ok, true);
    const regAfterSw1 = switcher.loadProfilesRegistry({ stateDir });
    const aliceAfterSw1 = regAfterSw1.profiles.find((p) => p.id === 'alice@work.com');
    const bobAfterSw1 = regAfterSw1.profiles.find((p) => p.id === 'bob@home.com');
    assert.ok(Number.isFinite(Date.parse(aliceAfterSw1.lastSwitchedOutAt)), 'outgoing alice should have valid lastSwitchedOutAt');
    assert.equal(bobAfterSw1.lastSwitchedOutAt, '', 'incoming bob has not been switched out yet');
    assert.equal(sw1.previousProfile.lastSwitchedOutAt, aliceAfterSw1.lastSwitchedOutAt);

    // 4. Rename preserves existing lastSwitchedOutAt
    const renamed = switcher.renameAccount(
      { targetId: 'alice@work.com', label: 'Alice Work' },
      { platform: 'darwin', stateDir, keychain: kc, detectAgyCliImpl: () => [] }
    );
    assert.equal(renamed.ok, true);
    assert.equal(renamed.profile.lastSwitchedOutAt, aliceAfterSw1.lastSwitchedOutAt);

    // 5. Failed prepare-add (delete does not clear active slot) must NOT stamp bob
    const failDelKc = {
      has: (s, a) => (s === switcher.ACTIVE_KEYCHAIN_SERVICE && a === switcher.ACTIVE_KEYCHAIN_ACCOUNT ? true : kc.has(s, a)),
      get: (s, a) => kc.get(s, a),
      set: (s, a, v) => kc.set(s, a, v),
      delete: () => false,
    };
    const failedAdd = coldHelper.executeColdAccountJob(
      {
        action: 'prepare-add',
        currentEmail: 'bob@home.com',
        stateDir,
        homeDir,
        geminiDir,
        userDataDir,
      },
      { keychain: failDelKc, skipStop: true, relaunch: false, detectAgyCliImpl: () => [] }
    );
    assert.equal(failedAdd.ok, false);
    assert.equal(
      switcher.loadProfilesRegistry({ stateDir }).profiles.find((p) => p.id === 'bob@home.com').lastSwitchedOutAt,
      ''
    );

    // 6. Successful prepare-add logs out bob and stamps bob.lastSwitchedOutAt
    const prepAdd = coldHelper.executeColdAccountJob(
      {
        action: 'prepare-add',
        currentEmail: 'bob@home.com',
        stateDir,
        homeDir,
        geminiDir,
        userDataDir,
      },
      { keychain: kc, skipStop: true, relaunch: false, detectAgyCliImpl: () => [] }
    );
    assert.equal(prepAdd.ok, true);
    const bobAfterAdd = switcher.loadProfilesRegistry({ stateDir }).profiles.find((p) => p.id === 'bob@home.com');
    assert.ok(Number.isFinite(Date.parse(bobAfterAdd.lastSwitchedOutAt)), 'prepare-add should stamp outgoing bob.lastSwitchedOutAt');
    assert.equal(prepAdd.backedUpProfile.lastSwitchedOutAt, bobAfterAdd.lastSwitchedOutAt);

    // 7. Switching from unsaved active account to alice auto-saves unsaved and stamps its lastSwitchedOutAt
    kc.set(switcher.ACTIVE_KEYCHAIN_SERVICE, switcher.ACTIVE_KEYCHAIN_ACCOUNT, secretU);
    const sw2 = coldHelper.executeColdAccountJob(
      {
        action: 'switch',
        targetId: 'alice@work.com',
        currentEmail: 'unsaved@lab.com',
        stateDir,
        homeDir,
        geminiDir,
        userDataDir,
      },
      { keychain: kc, skipStop: true, relaunch: false, detectAgyCliImpl: () => [] }
    );
    assert.equal(sw2.ok, true);
    assert.equal(sw2.autoSavedPrevious, true);
    const regAfterSw2 = switcher.loadProfilesRegistry({ stateDir });
    const unsavedAfterSw2 = regAfterSw2.profiles.find((p) => p.id === 'unsaved@lab.com');
    assert.ok(unsavedAfterSw2 && Number.isFinite(Date.parse(unsavedAfterSw2.lastSwitchedOutAt)));
    // alice's prior lastSwitchedOutAt stays intact in registry (UI hides it while isActive === true)
    assert.equal(
      regAfterSw2.profiles.find((p) => p.id === 'alice@work.com').lastSwitchedOutAt,
      aliceAfterSw1.lastSwitchedOutAt
    );

    // 8. Manual update snapshot on currently active alice preserves existing lastSwitchedOutAt
    const updatedA = switcher.saveCurrentAccount(
      { email: 'alice@work.com', tierName: 'Google AI Ultra 20x' },
      { platform: 'darwin', stateDir, homeDir, userDataDir, keychain: kc, detectAgyCliImpl: () => [] }
    );
    assert.equal(updatedA.ok, true);
    assert.equal(updatedA.profile.lastSwitchedOutAt, aliceAfterSw1.lastSwitchedOutAt);

    // 9. touchProfileLastUsed without outgoingEmail leaves other profiles untouched
    const prevUnsavedTs = unsavedAfterSw2.lastSwitchedOutAt;
    assert.equal(switcher.touchProfileLastUsed('bob@home.com', { stateDir }), true);
    assert.equal(
      switcher.loadProfilesRegistry({ stateDir }).profiles.find((p) => p.id === 'unsaved@lab.com').lastSwitchedOutAt,
      prevUnsavedTs
    );
  });
});

test('renderer account switcher renders lastSwitchedOutAt for inactive accounts in popover & settings card across languages', async () => {
  const vm = require('vm');
  const byId = new Map();
  const makeNode = (tag, id = '') => {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const node = {
      nodeType: 1,
      tagName: String(tag || 'DIV').toUpperCase(),
      id,
      hidden:
        id === 'panel' ||
        id === 'panel-tokens' ||
        id === 'overflow-menu' ||
        id === 'color-picker-popover' ||
        id === 'accounts-popover' ||
        id === 'acc-status' ||
        id === 'acc-agy-warn' ||
        id === 'accounts-settings-add-confirm',
      disabled: false,
      checked: false,
      textContent: '',
      title: '',
      value: '',
      className: '',
      style: {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
        getPropertyValue(k) { return this[k] || ''; },
      },
      children,
      childNodes: children,
      parentElement: null,
      get isConnected() { return true; },
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      dispatch(type, ev = {}) {
        for (const fn of listeners.get(type) || []) fn(ev);
      },
      appendChild(child) {
        child.parentElement = node;
        children.push(child);
        return child;
      },
      replaceChildren(...items) {
        children.length = 0;
        for (const it of items) {
          if (it && typeof it === 'object') {
            it.parentElement = node;
            children.push(it);
          }
        }
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      contains(target) { return target === node || children.includes(target); },
      getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40 }; },
      scrollIntoView() {},
      remove() {},
      attachShadow() {
        let html = '';
        return {
          get innerHTML() { return html; },
          set innerHTML(val) {
            html = String(val || '');
            for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
              if (!byId.has(m[1])) byId.set(m[1], makeNode('DIV', m[1]));
            }
          },
          getElementById(k) { return byId.get(k) || null; },
          querySelector() { return null; },
          querySelectorAll() { return []; },
        };
      },
    };
    return node;
  };

  const findByClass = (root, cls) => {
    const out = [];
    const walk = (n) => {
      if (!n) return;
      if (String(n.className || '').split(/\s+/).includes(cls)) out.push(n);
      for (const ch of n.children || []) walk(ch);
    };
    walk(root);
    return out;
  };

  const body = makeNode('BODY', 'body');
  const fakeDoc = {
    hidden: false,
    body,
    documentElement: body,
    head: makeNode('HEAD', 'head'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    getElementById: (id) => byId.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };

  const nowMs = Date.now();
  const twoHoursAgoIso = new Date(nowMs - 2 * 3600 * 1000 - 15 * 60 * 1000).toISOString();
  const prevYearIso = new Date(new Date(nowMs).getFullYear() - 1, 5, 12, 9, 45, 30).toISOString();

  const sandbox = {
    location: { protocol: 'https:', hostname: '127.0.0.1', pathname: '/' },
    document: fakeDoc,
    navigator: { platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem: () => {} },
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    AbortController,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    JSON,
    console,
    contextMeterAPI: {
      getSettings: async () => ({ ok: true, uiPreferences: {} }),
      getTokenHistory: async () => ({
        ok: true,
        data: {
          updatedAt: '2026-12-07 10:00:00',
          firstUseDate: '2026-11-20',
          summary: { grandTotalTokens: 1000, todayTokens: 1000, monthTokens: 1000, yearTokens: 1000, totalConversations: 1, activeDaysCount: 1 },
          dailyMap: {},
          dailyMapBySource: { all: {}, desktop: {}, cli: {} },
          planStatus: { status: 'identified', email: 'active@gmail.com', tierName: 'Google AI Ultra 20x' },
          rawPlanStatus: { status: 'identified', email: 'active@gmail.com', tierName: 'Google AI Ultra 20x' },
          cascadeModelConfigs: [],
          speedRecords: [],
        },
      }),
      getAccountsStatus: async () => ({
        ok: true,
        supported: true,
        hasActiveToken: true,
        activeEmail: 'active@gmail.com',
        activeTierName: 'Google AI Ultra 20x',
        activeProfileId: 'active@gmail.com',
        currentUnsaved: false,
        agyCliRunning: false,
        agyCliPids: [],
        profiles: [
          {
            id: 'active@gmail.com',
            email: 'active@gmail.com',
            label: 'Active',
            tierName: 'Google AI Ultra 20x',
            lastSwitchedOutAt: twoHoursAgoIso,
            isActive: true,
            vaultPresent: true,
          },
          {
            id: 'recent@gmail.com',
            email: 'recent@gmail.com',
            label: 'Recent',
            tierName: 'Google AI Pro',
            lastSwitchedOutAt: twoHoursAgoIso,
            isActive: false,
            vaultPresent: true,
          },
          {
            id: 'older@gmail.com',
            email: 'older@gmail.com',
            label: 'Older',
            tierName: 'Google AI Ultra 5x',
            lastSwitchedOutAt: prevYearIso,
            isActive: false,
            vaultPresent: true,
          },
          {
            id: 'never@gmail.com',
            email: 'never@gmail.com',
            label: 'Never',
            tierName: 'Pro',
            lastSwitchedOutAt: '',
            isActive: false,
            vaultPresent: true,
          },
        ],
      }),
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const coreSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-core.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');
  vm.runInNewContext(`${coreSrc}\n${rendererSrc}`, sandbox, { filename: 'meter-renderer-switched-out-time-test.js' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const api = sandbox.__AGContextMeter;
  const popList = byId.get('acc-list');
  const setList = byId.get('accounts-settings-list');
  assert.equal(popList.children.length, 4);
  assert.equal(setList.children.length, 4);

  // Row 0: active account hides switch-out time even if historical value exists
  assert.equal(findByClass(popList.children[0], 'acc-time').length, 0);
  assert.equal(findByClass(setList.children[0], 'acc-settings-row-time').length, 0);

  // Row 1: recent inactive account renders relative + short date in both popover and settings card
  const popRecentTime = findByClass(popList.children[1], 'acc-time');
  const setRecentTime = findByClass(setList.children[1], 'acc-settings-row-time');
  assert.equal(popRecentTime.length, 1);
  assert.equal(setRecentTime.length, 1);
  assert.match(popRecentTime[0].textContent, /^上次切出 \d{2}-\d{2} \d{2}:\d{2} · 2小时前$/);
  assert.equal(setRecentTime[0].textContent, popRecentTime[0].textContent);
  assert.match(popRecentTime[0].title, /^上次切出时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

  // Row 2: previous-year inactive account includes YYYY-MM-DD without relative suffix
  const popOlderTime = findByClass(popList.children[2], 'acc-time');
  const setOlderTime = findByClass(setList.children[2], 'acc-settings-row-time');
  assert.equal(popOlderTime.length, 1);
  assert.equal(setOlderTime.length, 1);
  const expectedPrevYear = String(new Date(nowMs).getFullYear() - 1);
  assert.equal(popOlderTime[0].textContent, `上次切出 ${expectedPrevYear}-06-12 09:45`);
  assert.equal(setOlderTime[0].textContent, popOlderTime[0].textContent);
  assert.equal(popOlderTime[0].title, `上次切出时间：${expectedPrevYear}-06-12 09:45:30`);

  // Row 3: inactive account with empty lastSwitchedOutAt omits time line cleanly
  assert.equal(findByClass(popList.children[3], 'acc-time').length, 0);
  assert.equal(findByClass(setList.children[3], 'acc-settings-row-time').length, 0);

  // Switching panel language to English updates rendered switch-out time strings
  api.setPanelLanguage('en');
  const popRecentEn = findByClass(popList.children[1], 'acc-time');
  assert.match(popRecentEn[0].textContent, /^Last out \d{2}-\d{2} \d{2}:\d{2} · 2h ago$/);
  assert.match(popRecentEn[0].title, /^Last switched out: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

  api.dispose();
});
