#!/usr/bin/env node
'use strict';

/**
 * Shared macOS code signing identity manager for 哈基米.app:
 * - Resolves a persistent local code-signing identity so macOS TCC grants
 *   (e.g. Full Disk Access) survive rebuilds, in-app self-updates, and icon swaps.
 * - Can auto-create a per-machine self-signed code-signing certificate in the
 *   user's login keychain on first interactive `build-hakimi.sh` run, using
 *   macOS built-in `/usr/bin/openssl` (zero Homebrew dependency) and user-domain
 *   `security add-trusted-cert -r trustRoot -p codeSign` (no sudo required).
 * - Gracefully falls back to ad-hoc (`-`) when non-interactive or cancelled, while
 *   protecting already-persistent bundles from silently downgrading to ad-hoc.
 * - Strictly enforces official `/Applications/Antigravity.app` read-only guard
 *   and never passes `--options runtime` or `--deep` to the outer Electron bundle.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const asarEngine = require('./asar-engine');

const DEFAULT_CERT_NAME = 'Hakimi Local Codesign';
const DEFAULT_CERT_VALIDITY_DAYS = 3650;
const GOOGLE_TEAM_ID = 'EQHXZ8M8AV';
const GOOGLE_AUTHORITY = 'Developer ID Application: Google LLC (EQHXZ8M8AV)';
const SIGNING_IDENTITY_ENV = 'HAKIMI_CODESIGN_IDENTITY';
const ADHOC_IDENTITY = '-';
const SHA1_HEX_RE = /^[0-9a-fA-F]{40}$/;

function resolveMacTool(preferredPath, fallbackName) {
  try {
    if (preferredPath && fs.existsSync(preferredPath)) return preferredPath;
  } catch {}
  return fallbackName;
}

function getLoginKeychainPath(homeDir = os.homedir()) {
  const dbPath = path.join(homeDir, 'Library', 'Keychains', 'login.keychain-db');
  if (fs.existsSync(dbPath)) return dbPath;
  const legacyPath = path.join(homeDir, 'Library', 'Keychains', 'login.keychain');
  if (fs.existsSync(legacyPath)) return legacyPath;
  return dbPath;
}

function parseFindIdentityOutput(text) {
  const results = [];
  const seen = new Set();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const m = rawLine.match(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"(?:\s+\(([^)]+)\))?/);
    if (!m) continue;
    const hash = m[1].toUpperCase();
    const name = m[2];
    const flag = m[3] ? m[3].trim() : null;
    if (seen.has(hash)) continue;
    seen.add(hash);
    results.push({ hash, name, flag });
  }
  return results;
}

function listCodeSigningIdentities(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'darwin') return [];
  const validOnly = options.validOnly !== false;
  const execImpl = options.execFileSync || execFileSync;
  const securityBin = resolveMacTool('/usr/bin/security', 'security');
  const args = ['find-identity'];
  if (validOnly) args.push('-v');
  args.push('-p', 'codesigning');
  if (options.keychainPath) args.push(options.keychainPath);
  try {
    const out = execImpl(securityBin, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: options.timeoutMs || 10000,
    });
    return parseFindIdentityOutput(out);
  } catch {
    return [];
  }
}

function listValidCodeSigningIdentities(options = {}) {
  return listCodeSigningIdentities({ ...options, validOnly: true });
}

function findMatchingIdentity(identities, query, options = {}) {
  const raw = String(query || '').trim();
  if (!raw || !Array.isArray(identities) || identities.length === 0) return null;
  if (SHA1_HEX_RE.test(raw)) {
    const upper = raw.toUpperCase();
    return identities.find((item) => item.hash === upper) || null;
  }
  const exact = identities.find((item) => item.name === raw);
  if (exact) return exact;
  if (options.allowUniqueSubstring === true) {
    const partial = identities.filter((item) => item.name.includes(raw));
    if (partial.length === 1) return partial[0];
  }
  return null;
}

function parseCodesignDisplayOutput(output) {
  const text = String(output || '');
  const identifierMatch = text.match(/^Identifier=(.+)$/m);
  const signatureMatch = text.match(/^Signature=(.+)$/m);
  const teamMatch = text.match(/^TeamIdentifier=(.+)$/m);
  const cdhashMatch = text.match(/^CDHash=([0-9a-fA-F]+)$/m);
  const drMatch = text.match(/^#?\s*designated\s*=>\s*(.+)$/m);
  const authorities = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^Authority=(.+)$/);
    if (m) authorities.push(m[1].trim());
  }

  const signature = signatureMatch ? signatureMatch[1].trim() : null;
  const isAdhoc = signature === 'adhoc';
  const rawTeam = teamMatch ? teamMatch[1].trim() : null;
  const teamId = rawTeam && rawTeam !== 'not set' ? rawTeam : null;
  const leafAuthority = authorities[0] || null;
  const identifier = identifierMatch ? identifierMatch[1].trim() : null;
  const cdhash = cdhashMatch ? cdhashMatch[1].trim() : null;
  const designatedRequirement = drMatch ? drMatch[1].trim() : null;
  const signed = Boolean(identifier || signature || leafAuthority || cdhash);
  const isOfficialGoogle = Boolean(teamId === GOOGLE_TEAM_ID || leafAuthority === GOOGLE_AUTHORITY);
  const isPersistentCert = Boolean(signed && !isAdhoc && leafAuthority);

  return {
    signed,
    isAdhoc,
    identifier,
    authorities,
    leafAuthority,
    teamId,
    cdhash,
    designatedRequirement,
    isOfficialGoogle,
    isPersistentCert,
  };
}

function inspectAppSignature(appPath, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'darwin' || !appPath || !fs.existsSync(appPath)) {
    return parseCodesignDisplayOutput('');
  }
  const codesignBin = resolveMacTool('/usr/bin/codesign', 'codesign');
  if (typeof options.execFileSync === 'function') {
    try {
      const out = options.execFileSync(codesignBin, ['-dvv', '-r', '-', appPath], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return parseCodesignDisplayOutput(out);
    } catch (err) {
      const combined = `${err?.stdout || ''}\n${err?.stderr || ''}`;
      return parseCodesignDisplayOutput(combined);
    }
  }
  const spawnImpl = options.spawnSync || spawnSync;
  const res = spawnImpl(codesignBin, ['-dvv', '-r', '-', appPath], {
    encoding: 'utf8',
    timeout: options.timeoutMs || 10000,
  });
  const combined = `${res?.stdout || ''}\n${res?.stderr || ''}`;
  return parseCodesignDisplayOutput(combined);
}

function isInteractiveMacSession(options = {}) {
  if (typeof options.isInteractive === 'boolean') return options.isInteractive;
  const env = options.env || process.env;
  if (env.CI || env.GITHUB_ACTIONS || env.NONINTERACTIVE) return false;
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false;
  return true;
}

function detectOpensslPkcs12LegacyFlag(opensslBin, execImpl) {
  try {
    const versionOut = execImpl(opensslBin, ['version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return /^OpenSSL\s+3\./i.test(String(versionOut || '').trim());
  } catch {
    return false;
  }
}

function sanitizeCertCommonName(name) {
  const cleaned = String(name || DEFAULT_CERT_NAME)
    .replace(/[\r\n/=\\]/g, ' ')
    .trim();
  return cleaned || DEFAULT_CERT_NAME;
}

function buildOpensslCertConfig(certName) {
  const cn = sanitizeCertCommonName(certName);
  return [
    '[ req ]',
    'default_bits       = 2048',
    'distinguished_name = dn',
    'prompt             = no',
    'x509_extensions    = codesign_ext',
    '',
    '[ dn ]',
    `CN = ${cn}`,
    '',
    '[ codesign_ext ]',
    'subjectKeyIdentifier   = hash',
    'authorityKeyIdentifier = keyid:always,issuer',
    'basicConstraints       = critical, CA:FALSE',
    'keyUsage               = critical, digitalSignature',
    'extendedKeyUsage       = critical, codeSigning',
    '',
  ].join('\n');
}

function cleanupUnverifiedIdentitiesByName(certName, keychainPath, options = {}) {
  const execImpl = options.execFileSync || execFileSync;
  const securityBin = resolveMacTool('/usr/bin/security', 'security');
  const all = listCodeSigningIdentities({ ...options, validOnly: false, keychainPath });
  const stale = all.filter((item) => item.name === certName && item.flag);
  for (const item of stale) {
    try {
      execImpl(securityBin, ['delete-identity', '-Z', item.hash, '-t', keychainPath], {
        stdio: 'pipe',
      });
    } catch {}
  }
}

function cleanupIdentityByHash(sha1Hash, keychainPath, options = {}) {
  if (!SHA1_HEX_RE.test(String(sha1Hash || ''))) return;
  const execImpl = options.execFileSync || execFileSync;
  const securityBin = resolveMacTool('/usr/bin/security', 'security');
  try {
    execImpl(securityBin, ['delete-identity', '-Z', String(sha1Hash).toUpperCase(), '-t', keychainPath], {
      stdio: 'pipe',
    });
  } catch {}
}

/**
 * Create and trust a per-machine self-signed code signing certificate in the
 * user's login keychain. Only called during interactive `build-hakimi.sh` runs.
 */
function ensureLocalSigningCert(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'darwin') {
    return { ok: false, error: '仅 macOS 支持创建代码签名证书' };
  }
  const certName = sanitizeCertCommonName(options.certName || DEFAULT_CERT_NAME);
  const validityDays = Number(options.validityDays) > 0 ? Math.floor(Number(options.validityDays)) : DEFAULT_CERT_VALIDITY_DAYS;
  const execImpl = options.execFileSync || execFileSync;
  const keychainPath = options.keychainPath || getLoginKeychainPath(options.homeDir);

  const existing = findMatchingIdentity(
    listValidCodeSigningIdentities({ ...options, keychainPath: options.searchOnlyTargetKeychain ? keychainPath : undefined }),
    certName
  );
  if (existing) {
    return {
      ok: true,
      created: false,
      identity: existing.hash,
      hash: existing.hash,
      name: existing.name,
      keychainPath,
    };
  }

  if (!isInteractiveMacSession(options)) {
    return {
      ok: false,
      skipped: true,
      error: '当前为非交互/远程终端环境，跳过自动创建本机代码签名证书',
    };
  }

  const opensslBin = options.opensslBin || resolveMacTool('/usr/bin/openssl', 'openssl');
  const securityBin = resolveMacTool('/usr/bin/security', 'security');
  const codesignBin = resolveMacTool('/usr/bin/codesign', 'codesign');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-codesign-cert-'));
  let importedSha1 = null;

  try {
    // Clean any leftover untrusted half-created identity with the same name first
    cleanupUnverifiedIdentitiesByName(certName, keychainPath, options);

    const cfgPath = path.join(tmpDir, 'cert.cnf');
    const keyPath = path.join(tmpDir, 'key.pem');
    const certPath = path.join(tmpDir, 'cert.pem');
    const p12Path = path.join(tmpDir, 'identity.p12');
    const p12Pass = crypto.randomBytes(24).toString('hex');

    fs.writeFileSync(cfgPath, buildOpensslCertConfig(certName), { encoding: 'utf8', mode: 0o600 });

    execImpl(
      opensslBin,
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        String(validityDays),
        '-config',
        cfgPath,
        '-sha256',
      ],
      { stdio: 'pipe' }
    );

    const fpOut = execImpl(opensslBin, ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha1'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const fpMatch = String(fpOut || '').match(/([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){19})/);
    if (fpMatch) {
      importedSha1 = fpMatch[1].replace(/:/g, '').toUpperCase();
    }

    const pkcs12Args = ['pkcs12', '-export'];
    if (detectOpensslPkcs12LegacyFlag(opensslBin, execImpl)) {
      pkcs12Args.push('-legacy');
    }
    pkcs12Args.push('-inkey', keyPath, '-in', certPath, '-out', p12Path, '-passout', `pass:${p12Pass}`);
    execImpl(opensslBin, pkcs12Args, { stdio: 'pipe' });

    execImpl(
      securityBin,
      ['import', p12Path, '-k', keychainPath, '-P', p12Pass, '-T', codesignBin, '-T', securityBin],
      { stdio: 'pipe' }
    );

    if (typeof options.onBeforeTrustPrompt === 'function') {
      options.onBeforeTrustPrompt({ certName, keychainPath });
    }

    // User-domain trust for codeSign policy only (no sudo required; prompts Touch ID / password once)
    try {
      execImpl(
        securityBin,
        ['add-trusted-cert', '-r', 'trustRoot', '-p', 'codeSign', '-k', keychainPath, certPath],
        { stdio: 'pipe' }
      );
    } catch (trustErr) {
      const msg = `${trustErr?.stderr || ''}\n${trustErr?.message || ''}`;
      if (/parameters passed to a function were not valid|errSecParam/i.test(msg)) {
        execImpl(
          securityBin,
          ['add-trusted-cert', '-r', 'trustAsRoot', '-p', 'codeSign', '-k', keychainPath, certPath],
          { stdio: 'pipe' }
        );
      } else {
        throw trustErr;
      }
    }

    const verified =
      findMatchingIdentity(
        listValidCodeSigningIdentities({
          ...options,
          keychainPath: options.searchOnlyTargetKeychain ? keychainPath : undefined,
        }),
        importedSha1 || certName
      ) ||
      findMatchingIdentity(
        listValidCodeSigningIdentities({
          ...options,
          keychainPath: options.searchOnlyTargetKeychain ? keychainPath : undefined,
        }),
        certName
      );

    if (!verified) {
      if (importedSha1) cleanupIdentityByHash(importedSha1, keychainPath, options);
      return {
        ok: false,
        error: '证书已导入但未被 macOS 识别为有效的代码签名身份（可能未批准信任设置）',
      };
    }

    return {
      ok: true,
      created: true,
      identity: verified.hash,
      hash: verified.hash,
      name: verified.name,
      keychainPath,
    };
  } catch (err) {
    if (importedSha1) {
      cleanupIdentityByHash(importedSha1, keychainPath, options);
    } else {
      cleanupUnverifiedIdentitiesByName(certName, keychainPath, options);
    }
    const stderr = err?.stderr ? String(err.stderr).trim() : '';
    return {
      ok: false,
      error: stderr || err?.message || String(err),
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Resolve the macOS signing identity to use for 哈基米.app builds / updates / icon swaps.
 *
 * Priority:
 *   1. forceAdhoc / explicit '-'
 *   2. Explicit requestedIdentity or HAKIMI_CODESIGN_IDENTITY env
 *   3. Existing installed 哈基米.app's persistent non-Google certificate
 *   4. Default local certificate (`Hakimi Local Codesign`) in keychain
 *   5. Auto-create default certificate (only when `allowCreate === true`)
 *   6. Fallback to ad-hoc (`-`)
 */
function resolveSigningIdentity(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const defaultCertName = sanitizeCertCommonName(options.defaultCertName || DEFAULT_CERT_NAME);

  const requestedRaw =
    options.requestedIdentity !== undefined && options.requestedIdentity !== null
      ? String(options.requestedIdentity).trim()
      : '';
  const envRaw =
    env && typeof env[SIGNING_IDENTITY_ENV] === 'string' ? env[SIGNING_IDENTITY_ENV].trim() : '';
  const explicitRaw = requestedRaw || envRaw;

  if (options.forceAdhoc === true || explicitRaw === ADHOC_IDENTITY) {
    return {
      ok: true,
      identity: ADHOC_IDENTITY,
      name: null,
      hash: null,
      isAdhoc: true,
      source: 'explicit-adhoc',
      created: false,
      strict: true,
      warning: null,
    };
  }

  if (platform !== 'darwin') {
    return {
      ok: true,
      identity: ADHOC_IDENTITY,
      name: null,
      hash: null,
      isAdhoc: true,
      source: 'non-darwin',
      created: false,
      strict: false,
      warning: null,
    };
  }

  const validIdentities = Array.isArray(options.validIdentities)
    ? options.validIdentities
    : listValidCodeSigningIdentities(options);

  if (explicitRaw) {
    const match = findMatchingIdentity(validIdentities, explicitRaw, { allowUniqueSubstring: true });
    if (!match) {
      return {
        ok: false,
        identity: null,
        name: null,
        hash: null,
        isAdhoc: false,
        source: 'explicit',
        created: false,
        strict: true,
        error: `钥匙串中未找到有效的代码签名证书「${explicitRaw}」（可用 security find-identity -v -p codesigning 查看）`,
      };
    }
    return {
      ok: true,
      identity: match.hash,
      name: match.name,
      hash: match.hash,
      isAdhoc: false,
      source: 'explicit',
      created: false,
      strict: true,
      warning: null,
    };
  }

  // Inherit persistent non-Google certificate from currently installed 哈基米.app
  const existingAppPath = options.existingAppPath ? path.resolve(String(options.existingAppPath)) : null;
  let existingSig = options.existingSignature || null;
  if (!existingSig && existingAppPath && fs.existsSync(existingAppPath)) {
    existingSig = inspectAppSignature(existingAppPath, options);
  }
  if (existingSig && existingSig.isPersistentCert && !existingSig.isOfficialGoogle) {
    const inherited = findMatchingIdentity(validIdentities, existingSig.leafAuthority, {
      allowUniqueSubstring: false,
    });
    if (inherited) {
      return {
        ok: true,
        identity: inherited.hash,
        name: inherited.name,
        hash: inherited.hash,
        isAdhoc: false,
        source: 'existing-app',
        created: false,
        strict: Boolean(options.requirePersistentIfExisting),
        warning: null,
      };
    }
    if (options.requirePersistentIfExisting === true) {
      return {
        ok: false,
        identity: null,
        name: existingSig.leafAuthority,
        hash: null,
        isAdhoc: false,
        source: 'existing-app-missing',
        created: false,
        strict: true,
        error: `当前 哈基米.app 使用固定证书「${existingSig.leafAuthority}」签名，但本机钥匙串未找到该有效签名身份；已中止操作以避免退回 ad-hoc 导致系统隐私权限失效`,
      };
    }
  }

  // Look up default per-machine certificate
  const defaultMatch = findMatchingIdentity(validIdentities, defaultCertName, {
    allowUniqueSubstring: false,
  });
  if (defaultMatch) {
    return {
      ok: true,
      identity: defaultMatch.hash,
      name: defaultMatch.name,
      hash: defaultMatch.hash,
      isAdhoc: false,
      source: 'default-cert',
      created: false,
      strict: false,
      warning: null,
    };
  }

  // First-run interactive auto-creation (opt-in via allowCreate: true)
  if (options.allowCreate === true) {
    const ensureImpl = options.ensureLocalSigningCert || ensureLocalSigningCert;
    const ensured = ensureImpl({
      ...options,
      certName: defaultCertName,
    });
    if (ensured && ensured.ok && ensured.identity) {
      return {
        ok: true,
        identity: ensured.identity,
        name: ensured.name || defaultCertName,
        hash: ensured.hash || ensured.identity,
        isAdhoc: false,
        source: ensured.created ? 'auto-created' : 'default-cert',
        created: Boolean(ensured.created),
        strict: false,
        warning: null,
      };
    }
    return {
      ok: true,
      identity: ADHOC_IDENTITY,
      name: null,
      hash: null,
      isAdhoc: true,
      source: 'fallback-adhoc',
      created: false,
      strict: false,
      warning: ensured?.error || '未能自动配置持久化签名证书，已回退为临时 ad-hoc 签名',
    };
  }

  return {
    ok: true,
    identity: ADHOC_IDENTITY,
    name: null,
    hash: null,
    isAdhoc: true,
    source: 'default-adhoc',
    created: false,
    strict: false,
    warning: null,
  };
}

function normalizeCodeSignIdentifier(rawIdentifier, fallbackIdentifier = null) {
  const trimmed = String(rawIdentifier || '').trim();
  if (!trimmed) return fallbackIdentifier || null;
  const stripped = trimmed.replace(/-[0-9a-fA-F]{40}$/, '');
  return stripped || fallbackIdentifier || null;
}

function extractCodeSignIdentifier(targetPath, fallbackIdentifier = null, spawnImpl = spawnSync) {
  try {
    // codesign -dv writes metadata (including Identifier=...) to stderr even on exit 0
    const codesignBin = resolveMacTool('/usr/bin/codesign', 'codesign');
    const r = spawnImpl(codesignBin, ['-dv', targetPath], { encoding: 'utf8' });
    const out = `${r?.stdout || ''}\n${r?.stderr || ''}`;
    const m = out.match(/^Identifier=(.+)$/m);
    if (m && m[1]) {
      return normalizeCodeSignIdentifier(m[1], fallbackIdentifier);
    }
  } catch {}
  return fallbackIdentifier || null;
}

function buildCodesignArgs(targetPath, options = {}) {
  const identity = String(options.identity || ADHOC_IDENTITY).trim() || ADHOC_IDENTITY;
  const isAdhoc = identity === ADHOC_IDENTITY;
  const identifier = options.identifier ? String(options.identifier).trim() : '';
  const args = ['--force', '--sign', identity];
  if (identifier) {
    args.push('--identifier', identifier);
  }
  if (!isAdhoc) {
    // Non-Apple / local self-signed certs must disable Apple TSA timestamping for offline reliability
    args.push('--timestamp=none');
  }
  if (options.hardenedRuntime === true) {
    args.push('--options', 'runtime');
  }
  if (options.entitlementsPath) {
    args.push('--entitlements', options.entitlementsPath);
  }
  args.push(targetPath);
  return args;
}

function signAndVerifyTargets(params = {}, options = {}) {
  const execImpl = options.execFileSync || execFileSync;
  const codesignBin = resolveMacTool('/usr/bin/codesign', 'codesign');
  const stageAppPath = params.stageAppPath;
  const entAppPath = params.entAppPath;
  const stageLsPath = params.stageLsPath || null;
  const entLsPath = params.entLsPath || null;
  const lsIdentifier = params.lsIdentifier ? normalizeCodeSignIdentifier(params.lsIdentifier, null) : null;
  const signLs = params.signLs === true && Boolean(stageLsPath);
  const verifyLs = params.verifyLs !== false && Boolean(stageLsPath) && fs.existsSync(stageLsPath);

  if (!options.allowOfficialForTest && stageAppPath) {
    asarEngine.assertNotOfficialAntigravityApp(stageAppPath, '签名应用包');
  }

  const resolved = params.resolvedIdentity || resolveSigningIdentity(options);
  if (!resolved || !resolved.ok || !resolved.identity) {
    throw new Error(resolved?.error || '解析 macOS 代码签名身份失败');
  }

  const runWithIdentity = (identity) => {
    if (signLs) {
      execImpl(
        codesignBin,
        buildCodesignArgs(stageLsPath, {
          identity,
          identifier: lsIdentifier,
          hardenedRuntime: true,
          entitlementsPath: entLsPath,
        }),
        { stdio: 'pipe' }
      );
    }
    // Outer Electron app MUST NOT use --options runtime or --deep so Library Validation
    // allows Google-signed Electron Framework inside the bundle.
    execImpl(
      codesignBin,
      buildCodesignArgs(stageAppPath, {
        identity,
        hardenedRuntime: false,
        entitlementsPath: entAppPath,
      }),
      { stdio: 'pipe' }
    );
    if (typeof options.onStage === 'function') options.onStage('verify');
    if (verifyLs) {
      execImpl(codesignBin, ['--verify', '--strict', stageLsPath], { stdio: 'pipe' });
    }
    execImpl(codesignBin, ['--verify', '--strict', stageAppPath], { stdio: 'pipe' });
  };

  try {
    runWithIdentity(resolved.identity);
    return {
      ok: true,
      identity: resolved.identity,
      name: resolved.name || null,
      hash: resolved.hash || null,
      isAdhoc: resolved.isAdhoc,
      source: resolved.source,
      created: Boolean(resolved.created),
      warning: resolved.warning || null,
    };
  } catch (err) {
    // Only fall back to ad-hoc if signing wasn't strictly required (i.e. neither explicit nor
    // preserving an already-persistent installed bundle) and we were attempting a non-adhoc cert.
    if (!resolved.isAdhoc && !resolved.strict && options.allowFallbackAdhocOnError !== false) {
      runWithIdentity(ADHOC_IDENTITY);
      const detail = (err?.stderr ? String(err.stderr).trim() : '') || err?.message || String(err);
      return {
        ok: true,
        identity: ADHOC_IDENTITY,
        name: null,
        hash: null,
        isAdhoc: true,
        source: 'fallback-adhoc',
        created: false,
        warning: `固定证书签名失败（${detail}），已回退为临时 ad-hoc 签名`,
      };
    }
    throw err;
  }
}

function parseCliArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0] || '';
  const opts = {};
  for (let i = 1; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--json') opts.json = true;
    else if (a === '--adhoc') opts.forceAdhoc = true;
    else if (a === '--allow-create') opts.allowCreate = true;
    else if (a === '--require-persistent-if-existing') opts.requirePersistentIfExisting = true;
    else if (a === '--identity' && args[i + 1]) {
      opts.requestedIdentity = args[i + 1];
      i += 1;
    } else if (a === '--existing-app' && args[i + 1]) {
      opts.existingAppPath = args[i + 1];
      i += 1;
    } else if (a === '--app' && args[i + 1]) {
      opts.appPath = args[i + 1];
      i += 1;
    } else if (a === '--cert-name' && args[i + 1]) {
      opts.defaultCertName = args[i + 1];
      i += 1;
    }
  }
  return { cmd, opts };
}

function runCli(argv = process.argv) {
  const { cmd, opts } = parseCliArgs(argv);
  if (cmd === 'resolve') {
    const res = resolveSigningIdentity({
      requestedIdentity: opts.requestedIdentity,
      forceAdhoc: opts.forceAdhoc,
      existingAppPath: opts.existingAppPath,
      defaultCertName: opts.defaultCertName,
      allowCreate: opts.allowCreate === true,
      requirePersistentIfExisting: opts.requirePersistentIfExisting === true,
      onBeforeTrustPrompt: ({ certName }) => {
        process.stderr.write(
          `==> [签名] 首次构建：正在为本机创建持久化代码签名证书「${certName}」\n` +
            '    请在弹出的系统授权框中按 Touch ID / 输入密码以信任该证书（仅限代码签名，以后重 patch / 自动更新不再掉系统权限）...\n'
        );
      },
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res)}\n`);
      if (!res.ok) {
        process.stderr.write(`${res.error || '解析签名身份失败'}\n`);
      }
    } else if (res.ok) {
      process.stdout.write(`${res.identity}\n`);
    } else {
      process.stderr.write(`${res.error || '解析签名身份失败'}\n`);
    }
    process.exit(res.ok ? 0 : 1);
  }
  if (cmd === 'inspect') {
    const info = inspectAppSignature(opts.appPath || asarEngine.getHakimiAppPath());
    process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
    process.exit(0);
  }
  process.stderr.write(
    '用法:\n' +
      '  node hakimi-codesign.js resolve [--identity <id>] [--adhoc] [--existing-app <path>] [--allow-create] [--json]\n' +
      '  node hakimi-codesign.js inspect --app <path>\n'
  );
  process.exit(2);
}

if (require.main === module) {
  runCli(process.argv);
}

module.exports = {
  DEFAULT_CERT_NAME,
  DEFAULT_CERT_VALIDITY_DAYS,
  GOOGLE_TEAM_ID,
  GOOGLE_AUTHORITY,
  SIGNING_IDENTITY_ENV,
  ADHOC_IDENTITY,
  getLoginKeychainPath,
  parseFindIdentityOutput,
  listCodeSigningIdentities,
  listValidCodeSigningIdentities,
  findMatchingIdentity,
  parseCodesignDisplayOutput,
  inspectAppSignature,
  isInteractiveMacSession,
  buildOpensslCertConfig,
  ensureLocalSigningCert,
  resolveSigningIdentity,
  normalizeCodeSignIdentifier,
  extractCodeSignIdentifier,
  buildCodesignArgs,
  signAndVerifyTargets,
};
