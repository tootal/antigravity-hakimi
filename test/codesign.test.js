'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const hakimiCodesign = require(path.join(ROOT, 'payload', 'dist', 'hakimi-codesign.js'));
const { PAYLOAD_FILES } = require(path.join(ROOT, 'scripts', 'pack-hakimi-asar.js'));

const HASH_DEFAULT = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const HASH_CUSTOM = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const HASH_OTHER = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';

test('PAYLOAD_FILES includes hakimi-codesign.js so in-app updater and icon swap can load it from app.asar', () => {
  assert.ok(PAYLOAD_FILES.includes('hakimi-codesign.js'), 'PAYLOAD_FILES must include hakimi-codesign.js');
});

test('parseFindIdentityOutput and findMatchingIdentity handle exact SHA-1, exact name, unique substring, and ambiguity', () => {
  const sample = [
    '  1) aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa "Hakimi Local Codesign"',
    `  2) ${HASH_CUSTOM} "Apple Development: Alice (TEAM1)"`,
    `  3) ${HASH_OTHER} "Apple Development: Bob (TEAM2)"`,
    `  4) ${HASH_DEFAULT} "Hakimi Local Codesign" (CSSMERR_TP_NOT_TRUSTED)`,
    '     3 valid identities found',
  ].join('\n');

  const parsed = hakimiCodesign.parseFindIdentityOutput(sample);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], { hash: HASH_DEFAULT, name: 'Hakimi Local Codesign', flag: null });

  assert.equal(hakimiCodesign.findMatchingIdentity(parsed, HASH_CUSTOM.toLowerCase())?.name, 'Apple Development: Alice (TEAM1)');
  assert.equal(hakimiCodesign.findMatchingIdentity(parsed, 'Hakimi Local Codesign')?.hash, HASH_DEFAULT);
  assert.equal(hakimiCodesign.findMatchingIdentity(parsed, 'Alice', { allowUniqueSubstring: false }), null);
  assert.equal(hakimiCodesign.findMatchingIdentity(parsed, 'Alice', { allowUniqueSubstring: true })?.hash, HASH_CUSTOM);
  // Ambiguous substring matching 2 Apple Development certs must return null
  assert.equal(hakimiCodesign.findMatchingIdentity(parsed, 'Apple Development', { allowUniqueSubstring: true }), null);
});

test('parseCodesignDisplayOutput distinguishes official Google, persistent local cert, ad-hoc, and unsigned', () => {
  const googleOut = [
    'Identifier=com.google.antigravity',
    'Format=app bundle with Mach-O thin (arm64)',
    'Authority=Developer ID Application: Google LLC (EQHXZ8M8AV)',
    'Authority=Developer ID Certification Authority',
    'Authority=Apple Root CA',
    'TeamIdentifier=EQHXZ8M8AV',
    'CDHash=1122334455',
    'designated => identifier "com.google.antigravity" and anchor apple generic and certificate leaf[subject.OU] = EQHXZ8M8AV',
  ].join('\n');
  const g = hakimiCodesign.parseCodesignDisplayOutput(googleOut);
  assert.equal(g.signed, true);
  assert.equal(g.isAdhoc, false);
  assert.equal(g.isOfficialGoogle, true);
  assert.equal(g.isPersistentCert, true);
  assert.equal(g.teamId, 'EQHXZ8M8AV');

  const localOut = [
    'Identifier=com.google.antigravity',
    'Authority=Hakimi Local Codesign',
    'TeamIdentifier=not set',
    'CDHash=abcdef0123456789',
    'designated => identifier "com.google.antigravity" and certificate root = H"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
  ].join('\n');
  const l = hakimiCodesign.parseCodesignDisplayOutput(localOut);
  assert.equal(l.signed, true);
  assert.equal(l.isAdhoc, false);
  assert.equal(l.isOfficialGoogle, false);
  assert.equal(l.isPersistentCert, true);
  assert.equal(l.leafAuthority, 'Hakimi Local Codesign');
  assert.equal(l.teamId, null);

  const adhocOut = [
    'Identifier=com.google.antigravity',
    'Signature=adhoc',
    'TeamIdentifier=not set',
    '# designated => cdhash H"454fdfe6602eeb6d70820793e1d81aa71deabd2b"',
  ].join('\n');
  const a = hakimiCodesign.parseCodesignDisplayOutput(adhocOut);
  assert.equal(a.signed, true);
  assert.equal(a.isAdhoc, true);
  assert.equal(a.isPersistentCert, false);
  assert.equal(a.isOfficialGoogle, false);

  const unsigned = hakimiCodesign.parseCodesignDisplayOutput('code object is not signed at all');
  assert.equal(unsigned.signed, false);
  assert.equal(unsigned.isPersistentCert, false);
});

test('resolveSigningIdentity enforces priority, protects existing persistent bundles, and degrades gracefully on create failure', () => {
  const validIdentities = [
    { hash: HASH_DEFAULT, name: hakimiCodesign.DEFAULT_CERT_NAME, flag: null },
    { hash: HASH_CUSTOM, name: 'My Custom Signer', flag: null },
  ];

  // 1. forceAdhoc / '-' overrides everything
  const adhocRes = hakimiCodesign.resolveSigningIdentity({
    platform: 'darwin',
    forceAdhoc: true,
    validIdentities,
  });
  assert.equal(adhocRes.ok, true);
  assert.equal(adhocRes.identity, '-');
  assert.equal(adhocRes.isAdhoc, true);
  assert.equal(adhocRes.source, 'explicit-adhoc');

  const envAdhoc = hakimiCodesign.resolveSigningIdentity({
    platform: 'darwin',
    env: { HAKIMI_CODESIGN_IDENTITY: '-' },
    validIdentities,
  });
  assert.equal(envAdhoc.ok, true);
  assert.equal(envAdhoc.isAdhoc, true);

  // 2. Explicit identity resolves to SHA-1 hash; missing explicit identity errors hard
  const explicitOk = hakimiCodesign.resolveSigningIdentity({
    platform: 'darwin',
    requestedIdentity: 'My Custom Signer',
    validIdentities,
  });
  assert.equal(explicitOk.ok, true);
  assert.equal(explicitOk.identity, HASH_CUSTOM);
  assert.equal(explicitOk.strict, true);
  assert.equal(explicitOk.source, 'explicit');

  const explicitMissing = hakimiCodesign.resolveSigningIdentity({
    platform: 'darwin',
    requestedIdentity: 'NonExistent Cert',
    validIdentities,
  });
  assert.equal(explicitMissing.ok, false);
  assert.match(explicitMissing.error, /未找到有效的代码签名证书/);

  // 3. Inherit existing persistent non-Google cert from installed 哈基米.app
  const inherited = hakimiCodesign.resolveSigningIdentity({
    platform: 'darwin',
    validIdentities,
    existingSignature: {
      signed: true,
      isAdhoc: false,
      isOfficialGoogle: false,
      isPersistentCert: true,
      leafAuthority: 'My Custom Signer',
    },
    requirePersistentIfExisting: true,
  });
  assert.equal(inherited.ok, true);
  assert.equal(inherited.identity, HASH_CUSTOM);
  assert.equal(inherited.source, 'existing-app');
  assert.equal(inherited.strict, true);

  // 4. Protect existing persistent bundle when its cert is missing from keychain
  const missingExisting = hakimiCodesign.resolveSigningIdentity({
    platform: 'darwin',
    validIdentities: [{ hash: HASH_DEFAULT, name: hakimiCodesign.DEFAULT_CERT_NAME, flag: null }],
    existingSignature: {
      signed: true,
      isAdhoc: false,
      isOfficialGoogle: false,
      isPersistentCert: true,
      leafAuthority: 'Deleted Signer',
    },
    requirePersistentIfExisting: true,
  });
  assert.equal(missingExisting.ok, false);
  assert.equal(missingExisting.source, 'existing-app-missing');
  assert.match(missingExisting.error, /已中止操作以避免退回 ad-hoc/);

  // 5. Never try to inherit official Google certificate
  const skipGoogle = hakimiCodesign.resolveSigningIdentity({
    platform: 'darwin',
    validIdentities,
    existingSignature: {
      signed: true,
      isAdhoc: false,
      isOfficialGoogle: true,
      isPersistentCert: true,
      leafAuthority: hakimiCodesign.GOOGLE_AUTHORITY,
    },
    requirePersistentIfExisting: true,
  });
  assert.equal(skipGoogle.ok, true);
  assert.equal(skipGoogle.identity, HASH_DEFAULT);
  assert.equal(skipGoogle.source, 'default-cert');

  // 6. Auto-create when allowCreate=true and no default cert exists
  const autoCreated = hakimiCodesign.resolveSigningIdentity({
    platform: 'darwin',
    validIdentities: [],
    allowCreate: true,
    ensureLocalSigningCert: () => ({
      ok: true,
      created: true,
      identity: HASH_DEFAULT,
      hash: HASH_DEFAULT,
      name: hakimiCodesign.DEFAULT_CERT_NAME,
    }),
  });
  assert.equal(autoCreated.ok, true);
  assert.equal(autoCreated.identity, HASH_DEFAULT);
  assert.equal(autoCreated.created, true);
  assert.equal(autoCreated.source, 'auto-created');

  // 7. Auto-create cancelled/failed falls back cleanly to ad-hoc with warning
  const fallback = hakimiCodesign.resolveSigningIdentity({
    platform: 'darwin',
    validIdentities: [],
    allowCreate: true,
    ensureLocalSigningCert: () => ({ ok: false, error: 'User canceled' }),
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.identity, '-');
  assert.equal(fallback.isAdhoc, true);
  assert.equal(fallback.source, 'fallback-adhoc');
  assert.match(fallback.warning, /User canceled/);

  // 8. Non-create mode with no cert defaults silently to ad-hoc
  const defaultAdhoc = hakimiCodesign.resolveSigningIdentity({
    platform: 'darwin',
    validIdentities: [],
    allowCreate: false,
  });
  assert.equal(defaultAdhoc.ok, true);
  assert.equal(defaultAdhoc.identity, '-');
  assert.equal(defaultAdhoc.source, 'default-adhoc');
});

test('ensureLocalSigningCert skips in non-interactive sessions, cleans up on trust denial, and retries trustAsRoot on errSecParam', () => {
  // Non-interactive CI / SSH must skip without prompting
  const skipped = hakimiCodesign.ensureLocalSigningCert({
    platform: 'darwin',
    env: { SSH_CONNECTION: '1.2.3.4 1234 5.6.7.8 22' },
    execFileSync: () => '     0 valid identities found\n',
  });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.skipped, true);

  // User cancels trust dialog -> must NOT retry and must delete-identity to avoid keychain clutter
  const callsCancel = [];
  const cancelRes = hakimiCodesign.ensureLocalSigningCert({
    platform: 'darwin',
    isInteractive: true,
    keychainPath: '/tmp/fake-login.keychain-db',
    execFileSync: (bin, args) => {
      callsCancel.push({ bin: path.basename(bin), args });
      if (args[0] === 'find-identity') return '     0 valid identities found\n';
      if (args[0] === 'x509') return 'SHA1 Fingerprint=AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA\n';
      if (args[0] === 'version') return 'LibreSSL 3.3.6\n';
      if (args[0] === 'add-trusted-cert') {
        const e = new Error('User canceled');
        e.stderr = 'SecTrustSettingsSetTrustSettings: User canceled';
        throw e;
      }
      return '';
    },
  });
  assert.equal(cancelRes.ok, false);
  const addTrustCalls = callsCancel.filter((c) => c.args[0] === 'add-trusted-cert');
  assert.equal(addTrustCalls.length, 1, 'Must not re-prompt when user cancels trust dialog');
  const deleteCalls = callsCancel.filter((c) => c.args[0] === 'delete-identity');
  assert.equal(deleteCalls.length, 1, 'Must clean up half-imported untrusted identity');
  assert.ok(deleteCalls[0].args.includes(HASH_DEFAULT));
  assert.ok(deleteCalls[0].args.includes('-t'));

  // errSecParam on trustRoot -> retries trustAsRoot once and succeeds
  const callsParam = [];
  let trustDone = false;
  const okRes = hakimiCodesign.ensureLocalSigningCert({
    platform: 'darwin',
    isInteractive: true,
    keychainPath: '/tmp/fake-login.keychain-db',
    execFileSync: (bin, args) => {
      callsParam.push({ bin: path.basename(bin), args });
      if (args[0] === 'find-identity') {
        return trustDone ? `  1) ${HASH_DEFAULT} "${hakimiCodesign.DEFAULT_CERT_NAME}"\n` : '     0 valid identities found\n';
      }
      if (args[0] === 'x509') return 'SHA1 Fingerprint=AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA\n';
      if (args[0] === 'version') return 'OpenSSL 3.6.5\n';
      if (args[0] === 'add-trusted-cert') {
        if (args.includes('trustRoot')) {
          const e = new Error('errSecParam');
          e.stderr = 'SecTrustSettingsSetTrustSettings: One or more parameters passed to a function were not valid.';
          throw e;
        }
        trustDone = true;
        return '';
      }
      return '';
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.created, true);
  assert.equal(okRes.identity, HASH_DEFAULT);
  const pkcs12Call = callsParam.find((c) => c.args[0] === 'pkcs12');
  assert.ok(pkcs12Call.args.includes('-legacy'), 'OpenSSL 3.x must pass -legacy to pkcs12 -export');
  const trustCalls = callsParam.filter((c) => c.args[0] === 'add-trusted-cert');
  assert.equal(trustCalls.length, 2);
  assert.ok(trustCalls[0].args.includes('trustRoot'));
  assert.ok(trustCalls[1].args.includes('trustAsRoot'));
});

test('buildCodesignArgs and signAndVerifyTargets enforce --timestamp=none, never add --options runtime/--deep to outer app, guard official app, and respect strict vs fallback', () => {
  const lsCertArgs = hakimiCodesign.buildCodesignArgs('/tmp/stage/ls', {
    identity: HASH_DEFAULT,
    identifier: 'language_server',
    hardenedRuntime: true,
    entitlementsPath: '/tmp/ls.ent',
  });
  assert.ok(lsCertArgs.includes('--timestamp=none'));
  assert.ok(lsCertArgs.includes('--identifier') && lsCertArgs[lsCertArgs.indexOf('--identifier') + 1] === 'language_server');
  assert.ok(lsCertArgs.includes('--options') && lsCertArgs.includes('runtime'));
  assert.ok(!lsCertArgs.includes('--deep'));

  const appCertArgs = hakimiCodesign.buildCodesignArgs('/tmp/stage/哈基米.app', {
    identity: HASH_DEFAULT,
    hardenedRuntime: false,
    entitlementsPath: '/tmp/app.ent',
  });
  assert.ok(appCertArgs.includes('--timestamp=none'));
  assert.ok(!appCertArgs.includes('--identifier'), 'Outer app derives identifier from Info.plist');
  assert.ok(!appCertArgs.includes('runtime'), 'Outer app must never enable hardened runtime');
  assert.ok(!appCertArgs.includes('--deep'), 'Outer app must never use --deep');

  const appAdhocArgs = hakimiCodesign.buildCodesignArgs('/tmp/stage/哈基米.app', {
    identity: '-',
    hardenedRuntime: false,
    entitlementsPath: '/tmp/app.ent',
  });
  assert.ok(!appAdhocArgs.includes('--timestamp=none'));

  // Official Antigravity.app must be blocked
  assert.throws(
    () =>
      hakimiCodesign.signAndVerifyTargets({
        stageAppPath: '/Applications/Antigravity.app',
        entAppPath: '/tmp/app.ent',
      }),
    /official Antigravity\.app/
  );

  // Non-strict persistent cert signing error falls back cleanly to ad-hoc, preserving normalized lsIdentifier on both paths
  const callsFallback = [];
  const resFb = hakimiCodesign.signAndVerifyTargets(
    {
      stageAppPath: '/tmp/stage/哈基米.app',
      entAppPath: '/tmp/app.ent',
      stageLsPath: '/tmp/stage/ls',
      entLsPath: '/tmp/ls.ent',
      lsIdentifier: 'language_server-5555494400000000000000000000000000000000',
      signLs: true,
      verifyLs: false,
      resolvedIdentity: {
        ok: true,
        identity: HASH_DEFAULT,
        name: hakimiCodesign.DEFAULT_CERT_NAME,
        hash: HASH_DEFAULT,
        isAdhoc: false,
        source: 'default-cert',
        strict: false,
      },
    },
    {
      execFileSync: (_bin, args) => {
        callsFallback.push(args);
        if (args.includes(HASH_DEFAULT)) {
          throw new Error('errSecInternalComponent');
        }
        return '';
      },
    }
  );
  assert.equal(resFb.ok, true);
  assert.equal(resFb.isAdhoc, true);
  assert.equal(resFb.source, 'fallback-adhoc');
  assert.ok(callsFallback.some((a) => a.includes('--sign') && a.includes('-')));
  const lsCalls = callsFallback.filter((a) => a.includes('/tmp/stage/ls'));
  assert.equal(lsCalls.length, 2, 'Should attempt persistent cert then ad-hoc fallback for language_server');
  for (const args of lsCalls) {
    assert.equal(args[args.indexOf('--identifier') + 1], 'language_server');
  }
  const appSignCalls = callsFallback.filter((a) => a.includes('--force') && a.includes('/tmp/stage/哈基米.app'));
  assert.equal(appSignCalls.length, 1);
  assert.ok(!appSignCalls[0].includes('--identifier'));

  // Strict persistent cert signing error MUST throw and never downgrade to ad-hoc
  const callsStrict = [];
  assert.throws(() => {
    hakimiCodesign.signAndVerifyTargets(
      {
        stageAppPath: '/tmp/stage/哈基米.app',
        entAppPath: '/tmp/app.ent',
        signLs: false,
        verifyLs: false,
        resolvedIdentity: {
          ok: true,
          identity: HASH_CUSTOM,
          name: 'My Custom Signer',
          hash: HASH_CUSTOM,
          isAdhoc: false,
          source: 'existing-app',
          strict: true,
        },
      },
      {
        execFileSync: (_bin, args) => {
          callsStrict.push(args);
          throw new Error('keychain locked');
        },
      }
    );
  }, /keychain locked/);
  assert.equal(
    callsStrict.some((a) => a.includes('-')),
    false,
    'Strict mode must never retry with ad-hoc (-)'
  );
});

test('build-hakimi.sh and set-hakimi-icon.sh pass bash -n and enforce --sign-identity / --adhoc conflict guards', () => {
  const buildShPath = path.join(ROOT, 'build-hakimi.sh');
  const iconShPath = path.join(ROOT, 'set-hakimi-icon.sh');
  execFileSync('bash', ['-n', buildShPath]);
  execFileSync('bash', ['-n', iconShPath]);

  const buildSrc = fs.readFileSync(buildShPath, 'utf8');
  const iconSrc = fs.readFileSync(iconShPath, 'utf8');
  assert.ok(buildSrc.includes('hakimi-codesign.js'));
  assert.ok(buildSrc.includes('--timestamp=none'));
  assert.ok(buildSrc.includes('--allow-create'));
  assert.ok(iconSrc.includes('hakimi-codesign.js'));
  assert.ok(iconSrc.includes('--require-persistent-if-existing'));
  assert.ok(iconSrc.includes('--timestamp=none'));

  const c1 = spawnSync('bash', [buildShPath, '--sign-identity', 'Foo', '--adhoc'], { encoding: 'utf8' });
  assert.equal(c1.status, 2);
  const c2 = spawnSync('bash', [iconShPath, '--restore', '--sign-identity', 'Foo', '--adhoc'], { encoding: 'utf8' });
  assert.equal(c2.status, 2);
});

test('hakimi-codesign CLI resolve prints error to stderr and exits non-zero when explicit identity does not exist', () => {
  const cli = spawnSync(
    process.execPath,
    [path.join(ROOT, 'payload', 'dist', 'hakimi-codesign.js'), 'resolve', '--identity', '__NON_EXISTENT_HAKIMI_CERT__', '--json'],
    { encoding: 'utf8' }
  );
  if (process.platform === 'darwin') {
    assert.equal(cli.status, 1);
    const parsed = JSON.parse(cli.stdout.trim());
    assert.equal(parsed.ok, false);
    assert.ok(cli.stderr.includes('未找到有效的代码签名证书'));
  }
});

