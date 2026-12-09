'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const sshMod = require(path.join(ROOT, 'payload', 'dist', 'meter-ssh.js'));
const modularInstaller = require(path.join(ROOT, 'payload', 'dist', 'modular-installer.js'));
const asarEngine = require(path.join(ROOT, 'payload', 'dist', 'asar-engine.js'));
const modulesConfig = require(path.join(ROOT, 'payload', 'dist', 'modules-config.js'));
const collector = require(path.join(ROOT, 'payload', 'dist', 'meter-collector.js'));
const { packHakimiAsar } = require(path.join(ROOT, 'scripts', 'pack-hakimi-asar.js'));

function writeElfSectionHeader(buf, offset, { nameOff, type, flags, addr, fileOff, size, entsize = 0 }) {
  buf.writeUInt32LE(nameOff, offset + 0);
  buf.writeUInt32LE(type, offset + 4);
  buf.writeBigUInt64LE(BigInt(flags), offset + 8);
  buf.writeBigUInt64LE(BigInt(addr), offset + 16);
  buf.writeBigUInt64LE(BigInt(fileOff), offset + 24);
  buf.writeBigUInt64LE(BigInt(size), offset + 32);
  buf.writeUInt32LE(0, offset + 40);
  buf.writeUInt32LE(0, offset + 44);
  buf.writeBigUInt64LE(8n, offset + 48);
  buf.writeBigUInt64LE(BigInt(entsize), offset + 56);
}

/**
 * Build a synthetic PIE Linux ELF64 x86-64 binary with:
 * - .text at 0x1000 (Go runtime.text at 0x1080 via .rela.dyn firstmoduledata)
 * - .lrodata (.gopclntab with textStart=0 to exercise PIE relocation path)
 * - .rela.dyn with firstmoduledata.pcHeader -> pclnVA and minpc/text -> 0x1080
 * - ValidateAndOnboardAccount (both allowedTiers BREAK_ONLY + ineligibleTiers HAS_MATCH_BODY)
 */
function buildSyntheticElf64X64Pie() {
  const buf = Buffer.alloc(0x6000, 0);

  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).copy(buf, 0);
  buf.writeUInt16LE(3, 16); // ET_DYN (PIE)
  buf.writeUInt16LE(62, 18); // EM_X86_64
  buf.writeUInt32LE(1, 20);
  buf.writeBigUInt64LE(0x5000n, 40); // e_shoff
  buf.writeUInt16LE(64, 52); // e_ehsize
  buf.writeUInt16LE(64, 58); // e_shentsize
  buf.writeUInt16LE(5, 60); // e_shnum
  buf.writeUInt16LE(4, 62); // e_shstrndx

  const textOff = 0x1000;
  const textVA = 0x1000;
  const goTextOff = 0x1080; // +0x80 offset inside .text
  const goTextVA = 0x1080;

  // fn1: authclient.ValidateAndOnboardAccount @ entryOff 0x100
  const regEntry = 0x100;
  const regStart = goTextOff + regEntry;

  // Loop 1: allowedTiers (BREAK_ONLY) at regStart + 0x20
  const alwTop = regStart + 0x20;
  buf[alwTop] = 0x48; buf[alwTop + 1] = 0xff; buf[alwTop + 2] = 0xc1;
  buf[alwTop + 3] = 0x7e; buf[alwTop + 4] = 0x29;
  const alwExit = alwTop + 0x2e;
  const alwCmp = alwTop + 0x10;
  Buffer.from('4983fa09', 'hex').copy(buf, alwCmp);
  buf[alwCmp + 4] = 0x75; buf[alwCmp + 5] = 0x18;
  Buffer.from('49ba667265652d746965', 'hex').copy(buf, alwCmp + 6);
  Buffer.from('41807b0872', 'hex').copy(buf, alwCmp + 16);
  buf[alwCmp + 21] = 0x75; buf.writeInt8(alwTop - (alwCmp + 23), alwCmp + 22);
  buf[alwCmp + 23] = 0xeb; buf.writeInt8(alwExit - (alwCmp + 25), alwCmp + 24);

  // Loop 2: ineligibleTiers (HAS_MATCH_BODY) at regStart + 0x80
  const inelTop = regStart + 0x80;
  const inelExit = regStart + 0x180;
  buf[inelTop] = 0x48; buf[inelTop + 1] = 0xff; buf[inelTop + 2] = 0xc0;
  buf[inelTop + 3] = 0x0f; buf[inelTop + 4] = 0x8e; buf.writeInt32LE(inelExit - (inelTop + 9), inelTop + 5);
  const inelCmp = regStart + 0x100;
  const inelBranchOff = inelCmp + 4;
  Buffer.from('4983fb09', 'hex').copy(buf, inelCmp);
  buf[inelBranchOff] = 0x0f; buf[inelBranchOff + 1] = 0x85;
  buf.writeInt32LE(inelTop - (inelBranchOff + 6), inelBranchOff + 2);
  Buffer.from('49bb667265652d746965', 'hex').copy(buf, inelBranchOff + 6);
  Buffer.from('4d391a', 'hex').copy(buf, inelBranchOff + 16);
  buf[inelBranchOff + 19] = 0x0f; buf[inelBranchOff + 20] = 0x85;
  buf.writeInt32LE(inelTop - (inelBranchOff + 25), inelBranchOff + 21);
  Buffer.from('41807a0872', 'hex').copy(buf, inelBranchOff + 25);
  buf[inelBranchOff + 30] = 0x0f; buf[inelBranchOff + 31] = 0x85;
  buf.writeInt32LE(inelTop - (inelBranchOff + 36), inelBranchOff + 32);
  buf[inelBranchOff + 36] = 0x4d; buf[inelBranchOff + 37] = 0x85; buf[inelBranchOff + 38] = 0xe4;

  // .lrodata with .gopclntab at 0x2800 (textStart=0 -> forces PIE .rela.dyn lookup)
  const pclnOff = 0x2800;
  const pclnVA = 0x2800;
  const fnNameOff = 0x100;
  const ftOff = 0x500;
  const funcs = [
    { eo: 0x000, name: 'internal/abi.(*RegArgs).Dump' },
    { eo: regEntry, name: 'google3/third_party/jetski/language_server/auth_client/authclient.ValidateAndOnboardAccount' },
  ];
  Buffer.from([0xf1, 0xff, 0xff, 0xff, 0x00, 0x00, 0x01, 0x08]).copy(buf, pclnOff);
  buf.writeBigUInt64LE(BigInt(funcs.length), pclnOff + 8);
  buf.writeBigUInt64LE(0n, pclnOff + 24);
  buf.writeBigUInt64LE(BigInt(fnNameOff), pclnOff + 32);
  buf.writeBigUInt64LE(BigInt(ftOff), pclnOff + 64);

  const fnStart = pclnOff + fnNameOff;
  const ft = pclnOff + ftOff;
  const recBase = (funcs.length + 1) * 8 + 16;
  let nc = 0;
  for (let i = 0; i < funcs.length; i++) {
    const nb = Buffer.from(`${funcs[i].name}\0`, 'utf8');
    nb.copy(buf, fnStart + nc);
    const fo = recBase + i * 8;
    buf.writeUInt32LE(funcs[i].eo, ft + i * 8);
    buf.writeUInt32LE(fo, ft + i * 8 + 4);
    buf.writeUInt32LE(funcs[i].eo, ft + fo);
    buf.writeInt32LE(nc, ft + fo + 4);
    nc += nb.length;
  }
  buf.writeUInt32LE(0x980, ft + funcs.length * 8);

  // .rela.dyn at 0x3800
  const relaOff = 0x3800;
  const moddataVA = 0x9000;
  buf.writeBigUInt64LE(BigInt(moddataVA), relaOff + 0);
  buf.writeBigUInt64LE(8n, relaOff + 8);
  buf.writeBigInt64LE(BigInt(pclnVA), relaOff + 16);
  buf.writeBigUInt64LE(BigInt(moddataVA + 0xa0), relaOff + 24);
  buf.writeBigUInt64LE(8n, relaOff + 32);
  buf.writeBigInt64LE(BigInt(goTextVA), relaOff + 40);
  buf.writeBigUInt64LE(BigInt(moddataVA + 0xb0), relaOff + 48);
  buf.writeBigUInt64LE(8n, relaOff + 56);
  buf.writeBigInt64LE(BigInt(goTextVA), relaOff + 64);

  const shstrOff = 0x4800;
  const shstr = '\0.text\0.lrodata\0.rela.dyn\0.shstrtab\0';
  buf.write(shstr, shstrOff, 'ascii');

  writeElfSectionHeader(buf, 0x5000 + 0 * 64, { nameOff: 0, type: 0, flags: 0, addr: 0, fileOff: 0, size: 0 });
  writeElfSectionHeader(buf, 0x5000 + 1 * 64, { nameOff: 1, type: 1, flags: 6, addr: textVA, fileOff: textOff, size: 0x1000 });
  writeElfSectionHeader(buf, 0x5000 + 2 * 64, { nameOff: 7, type: 1, flags: 2, addr: pclnVA, fileOff: pclnOff, size: 0x1000 });
  writeElfSectionHeader(buf, 0x5000 + 3 * 64, { nameOff: 16, type: 4, flags: 2, addr: relaOff, fileOff: relaOff, size: 72, entsize: 24 });
  writeElfSectionHeader(buf, 0x5000 + 4 * 64, { nameOff: 26, type: 3, flags: 0, addr: 0, fileOff: shstrOff, size: shstr.length });

  return { buf, alwCmp, inelBranchOff };
}

function buildSyntheticElf64Arm64() {
  const buf = Buffer.alloc(0x6000, 0);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).copy(buf, 0);
  buf.writeUInt16LE(2, 16); // ET_EXEC
  buf.writeUInt16LE(183, 18); // EM_AARCH64
  buf.writeUInt32LE(1, 20);
  buf.writeBigUInt64LE(0x5000n, 40);
  buf.writeUInt16LE(64, 52);
  buf.writeUInt16LE(64, 58);
  buf.writeUInt16LE(4, 60);
  buf.writeUInt16LE(3, 62);

  const textOff = 0x1000;
  const textVA = 0x400000;

  const encBCond = (cond, from, to) => {
    const imm19 = ((to - from) / 4) & 0x7ffff;
    return (0x54000000 | (imm19 << 5) | (cond & 0xf)) >>> 0;
  };

  // fn1: ValidateAndOnboardAccount @ entryOff 0x100
  const regEntry = 0x100;
  const regStart = textOff + regEntry;

  // Loop 1: allowedTiers (BREAK_ONLY)
  const alwT = regStart + 0x20;
  const alwP = regStart + 0x30;
  const alwTailEnd = alwP + 0x18;
  buf.writeUInt32LE(encBCond(0xd, alwT + 4, alwTailEnd), alwT + 4);
  buf.writeUInt32LE(0xf100251f, alwP);
  buf.writeUInt32LE(encBCond(1, alwP + 4, alwT), alwP + 4);
  buf.writeUInt32LE(0x528e4cc9, alwP + 8);
  buf.writeUInt32LE(encBCond(1, alwP + 12, alwT), alwP + 12);
  buf.writeUInt32LE(0x7101c91f, alwP + 16);
  buf.writeUInt32LE(encBCond(1, alwP + 20, alwT), alwP + 20);

  // Loop 2: ineligibleTiers (HAS_MATCH_BODY)
  const inelT = regStart + 0x80;
  const inelP = regStart + 0x90;
  const inelTailEnd = inelP + 0x18;
  const inelExit = inelTailEnd + 0x40;
  buf.writeUInt32LE(encBCond(0xd, inelT + 4, inelExit), inelT + 4);
  buf.writeUInt32LE(0xf100251f, inelP);
  const inelBranchOff = inelP + 4;
  buf.writeUInt32LE(encBCond(1, inelBranchOff, inelT), inelBranchOff);
  buf.writeUInt32LE(0x528e4cc9, inelP + 8);
  buf.writeUInt32LE(encBCond(1, inelP + 12, inelT), inelP + 12);
  buf.writeUInt32LE(0x7101c91f, inelP + 16);
  buf.writeUInt32LE(encBCond(1, inelP + 20, inelT), inelP + 20);

  // .gopclntab at 0x2800 (minLC=4, textStart=textVA)
  const pclnOff = 0x2800;
  const fnNameOff = 0x100;
  const ftOff = 0x500;
  const funcs = [
    { eo: 0x000, name: 'internal/abi.(*RegArgs).Dump' },
    { eo: regEntry, name: 'exa.google/authclient.ValidateAndOnboardAccount' },
  ];
  Buffer.from([0xf1, 0xff, 0xff, 0xff, 0x00, 0x00, 0x04, 0x08]).copy(buf, pclnOff);
  buf.writeBigUInt64LE(BigInt(funcs.length), pclnOff + 8);
  buf.writeBigUInt64LE(BigInt(textVA), pclnOff + 24);
  buf.writeBigUInt64LE(BigInt(fnNameOff), pclnOff + 32);
  buf.writeBigUInt64LE(BigInt(ftOff), pclnOff + 64);

  const fnStart = pclnOff + fnNameOff;
  const ft = pclnOff + ftOff;
  const recBase = (funcs.length + 1) * 8 + 16;
  let nc = 0;
  for (let i = 0; i < funcs.length; i++) {
    const nb = Buffer.from(`${funcs[i].name}\0`, 'utf8');
    nb.copy(buf, fnStart + nc);
    const fo = recBase + i * 8;
    buf.writeUInt32LE(funcs[i].eo, ft + i * 8);
    buf.writeUInt32LE(fo, ft + i * 8 + 4);
    buf.writeUInt32LE(funcs[i].eo, ft + fo);
    buf.writeInt32LE(nc, ft + fo + 4);
    nc += nb.length;
  }
  buf.writeUInt32LE(0x880, ft + funcs.length * 8);

  const shstrOff = 0x4800;
  const shstr = '\0.text\0.gopclntab\0.shstrtab\0';
  buf.write(shstr, shstrOff, 'ascii');
  writeElfSectionHeader(buf, 0x5000 + 0 * 64, { nameOff: 0, type: 0, flags: 0, addr: 0, fileOff: 0, size: 0 });
  writeElfSectionHeader(buf, 0x5000 + 1 * 64, { nameOff: 1, type: 1, flags: 6, addr: textVA, fileOff: textOff, size: 0x1000 });
  writeElfSectionHeader(buf, 0x5000 + 2 * 64, { nameOff: 7, type: 1, flags: 2, addr: 0x500000, fileOff: pclnOff, size: 0x1000 });
  writeElfSectionHeader(buf, 0x5000 + 3 * 64, { nameOff: 18, type: 3, flags: 0, addr: 0, fileOff: shstrOff, size: shstr.length });

  return { buf, alwP, inelBranchOff };
}

test('ELF64 x86-64 PIE adaptive region unlock patches cleanly and preserves allowedTiers', () => {
  const { buf, alwCmp, inelBranchOff } = buildSyntheticElf64X64Pie();
  const origAllowedBytes = Buffer.from(buf.subarray(alwCmp, alwCmp + 25));

  const reg0 = sshMod.analyzeElfRegionUnlock(buf);
  assert.equal(reg0.ok, true);
  assert.equal(reg0.arch, 'x86-64');
  assert.equal(reg0.goTextSource, 'rela_firstmoduledata');
  assert.equal(reg0.status, 'unpatched');
  assert.equal(reg0.branchOffset, inelBranchOff);
  assert.equal(reg0.allowedTiersCount, 1);

  const patched = sshMod.patchElfBuffer(buf);
  assert.equal(patched.ok, true);
  assert.equal(patched.modified, true);
  assert.equal(patched.buffer[inelBranchOff], 0x90);
  assert.equal(patched.buffer[inelBranchOff + 1], 0xe9);
  assert.deepEqual(patched.buffer.subarray(alwCmp, alwCmp + 25), origAllowedBytes);

  const reg1 = sshMod.analyzeElfRegionUnlock(patched.buffer);
  assert.equal(reg1.ok, true);
  assert.equal(reg1.status, 'patched');

  const again = sshMod.patchElfBuffer(patched.buffer);
  assert.equal(again.ok, true);
  assert.equal(again.modified, false);
});

test('ELF64 arm64 adaptive region unlock patches cleanly and preserves allowedTiers', () => {
  const { buf, alwP, inelBranchOff } = buildSyntheticElf64Arm64();
  const origAllowedWord = buf.readUInt32LE(alwP + 4);

  const patched = sshMod.patchElfBuffer(buf);
  assert.equal(patched.ok, true);
  assert.equal(patched.modified, true);
  assert.equal(patched.buffer.readUInt32LE(alwP + 4), origAllowedWord);
  assert.equal(((patched.buffer.readUInt32LE(inelBranchOff) & 0xfc000000) >>> 0), 0x14000000);
  assert.equal(sshMod.analyzeElfRegionUnlock(patched.buffer).status, 'patched');

  const again = sshMod.patchElfBuffer(patched.buffer);
  assert.equal(again.ok, true);
  assert.equal(again.modified, false);
});

test('embedded Python3 remote patcher matches Node ELF64 region engine on both x86-64 PIE and arm64', (t) => {
  const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (pyCheck.status !== 0) {
    t.skip('python3 not available in test environment');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ssh-py-'));
  try {
    const pyPath = path.join(tmp, 'patcher.py');
    fs.writeFileSync(pyPath, sshMod.getRemotePythonPatcherSource(), 'utf8');

    for (const [label, fixture] of [
      ['x64', buildSyntheticElf64X64Pie()],
      ['arm64', buildSyntheticElf64Arm64()],
    ]) {
      const binPath = path.join(tmp, `ls_${label}`);
      fs.writeFileSync(binPath, fixture.buf);

      // 1. Analyze only
      const r0 = spawnSync('python3', [pyPath, '--analyze', binPath], { encoding: 'utf8' });
      assert.equal(r0.status, 0, `${label} analyze failed: ${r0.stderr}`);
      const j0 = JSON.parse(r0.stdout);
      assert.equal(j0.ok, true);
      assert.equal(j0.region.status, 'unpatched');

      // 2. Patch region unlock
      const r1 = spawnSync('python3', [pyPath, binPath], { encoding: 'utf8' });
      assert.equal(r1.status, 0, `${label} region patch failed: ${r1.stderr}`);
      const j1 = JSON.parse(r1.stdout);
      assert.equal(j1.ok, true);
      assert.equal(j1.changed, true);

      // 3. Re-verify with Node analyzer
      const patchedBuf = fs.readFileSync(binPath);
      assert.equal(sshMod.analyzeElfRegionUnlock(patchedBuf).status, 'patched');

      // 4. Idempotent re-run
      const r2 = spawnSync('python3', [pyPath, binPath], { encoding: 'utf8' });
      assert.equal(r2.status, 0, `${label} idempotent run failed: ${r2.stderr}`);
      const j2 = JSON.parse(r2.stdout);
      assert.equal(j2.ok, true);
      assert.equal(j2.changed, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('decorateBootstrapScript produces valid POSIX sh syntax and packHakimiAsar injects SSH hooks cleanly', () => {
  const sampleScript = [
    '#!/bin/sh',
    'agy_main() { agy_run; }',
    'agy_run() { agy_check_paths; agy_prepare; }',
    'agy_check_paths() { :; }',
    'agy_prepare() { :; }',
    'agy_main; exit $?',
    '',
  ].join('\n');

  const decorated = sshMod.decorateBootstrapScript(sampleScript);
  assert.ok(decorated.includes('hakimi_patch_bin()'));
  assert.ok(decorated.includes('hakimi_maybe_replace_unpatched()'));
  assert.ok(decorated.indexOf('hakimi_patch_bin()') < decorated.lastIndexOf('agy_main; exit $?'));
  // Idempotent
  assert.equal(sshMod.decorateBootstrapScript(decorated), decorated);

  // Verify POSIX /bin/sh -n syntax check
  const shCheck = spawnSync('/bin/sh', ['-n'], { input: decorated, encoding: 'utf8' });
  assert.equal(shCheck.status, 0, `POSIX sh -n failed: ${shCheck.stderr}`);

  // Verify ASAR packing with dist/remote/* files and round-trip cleaning
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ssh-asar-'));
  try {
    const srcDir = path.join(tmp, 'src');
    fs.mkdirSync(path.join(srcDir, 'dist', 'remote'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'package.json'), JSON.stringify({ name: 'antigravity', main: 'dist/main.js' }));
    fs.writeFileSync(path.join(srcDir, 'dist', 'main.js'), '"use strict";\n');
    fs.writeFileSync(
      path.join(srcDir, 'dist', 'utils.js'),
      [
        'function setupNodeWrapper(env) { return env; }',
        'function createWindow(url, storageManager) {',
        '    const win = { loadURL() {} };',
        '    void win.loadURL(url);',
        '    return win;',
        '}',
        'function showOrCreateWindow(port) {',
        '    const wins = [];',
        '    if (wins.length) {',
        '        wins[0].focus();',
        '        return;',
        '    }',
        '        createWindow(`${constants_1.WINDOW_ORIGIN}:${port}/`);',
        '}',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(path.join(srcDir, 'dist', 'preload.js'), 'const electron_1 = {};\n', 'utf8');
    fs.writeFileSync(
      path.join(srcDir, 'dist', 'remote', 'bootstrapScript.js'),
      'const SCRIPT_BODY = "\\nagy_main; exit $?\\n";\nfunction buildBootstrapScript() {\n    const header = "#!/bin/sh\\n";\n    return header + SCRIPT_BODY;\n}\nmodule.exports = { buildBootstrapScript };\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(srcDir, 'dist', 'remote', 'remoteManager.js'),
      'class RemoteManager {\n    onConnected(entry, sshSession) {\n        entry.session = sshSession;\n    }\n    disposeHost(entry) {\n        entry.disposed = true;\n    }\n}\nmodule.exports = { RemoteManager };\n',
      'utf8'
    );

    const srcAsar = path.join(tmp, 'src.asar');
    const destAsar = path.join(tmp, 'dest.asar');
    asarEngine.builtinAsar.createPackageWithOptions(srcDir, srcAsar, {});

    const res = packHakimiAsar({ srcAsar, destAsar, skipConfig: true });
    assert.equal(res.ok, true);
    assert.equal(res.inspect.sshSupported, true);
    assert.equal(res.inspect.sshReady, true);

    const bootInjected = asarEngine.builtinAsar.extractFile(destAsar, 'dist/remote/bootstrapScript.js').toString('utf8');
    assert.ok(bootInjected.includes(modularInstaller.TAGS.SSH_BOOTSTRAP_START));
    assert.equal(
      modularInstaller.cleanSshBootstrapSource(bootInjected),
      fs.readFileSync(path.join(srcDir, 'dist', 'remote', 'bootstrapScript.js'), 'utf8')
    );

    const mgrInjected = asarEngine.builtinAsar.extractFile(destAsar, 'dist/remote/remoteManager.js').toString('utf8');
    assert.ok(mgrInjected.includes(modularInstaller.TAGS.SSH_MANAGER_START));
    assert.equal(
      modularInstaller.cleanRemoteManagerSource(mgrInjected),
      fs.readFileSync(path.join(srcDir, 'dist', 'remote', 'remoteManager.js'), 'utf8')
    );

    const disk = modulesConfig.inspectDiskModules(destAsar);
    assert.equal(disk.sshReady, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 2 SSH session registry, session-routed requester, and remote collector work cleanly in isolation', async () => {
  const entry = { hostId: 'ssh:devbox-sg', label: 'devbox-sg' };
  const sshSession = {
    url: 'https://127.0.0.1:22401/',
    socksPort: 54321,
    discovery: { pid: 51995, httpsPort: 22401, httpPort: 10429, lsVersion: '2.34.0', csrfToken: 'tok-remote-123' },
  };
  const rec = sshMod.recordRemoteSession(entry, sshSession);
  assert.equal(rec.origin, 'https://127.0.0.1:22401');
  assert.equal(rec.csrfToken, 'tok-remote-123');
  assert.equal(sshMod.getRemoteSession('ssh:devbox-sg').csrfToken, 'tok-remote-123');

  const fetchCalls = [];
  const fakeSender = {
    session: {
      fetch: async (url, init) => {
        fetchCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        const method = url.split('/').pop();
        if (method === 'GetCascadeTrajectory') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              numTotalSteps: 1,
              numTotalGeneratorMetadata: 1,
              trajectory: {
                metadata: { workspaceUris: ['file:///home/dev/project'] },
                steps: [
                  {
                    type: 'CORTEX_STEP_TYPE_USER_INPUT',
                    userInput: {
                      items: [{ text: 'hello remote ssh' }],
                      media: [{ uri: 'file:///home/dev/project/screenshot.png', mimeType: 'image/png' }],
                    },
                  },
                ],
              },
            }),
          };
        }
        if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              generatorMetadata: [
                {
                  chatModel: {
                    model: 'MODEL_PLACEHOLDER_M37',
                    usage: {
                      inputTokens: 12000,
                      cacheReadTokens: 8000,
                      outputTokens: 500,
                    },
                    timeToFirstToken: '0.5s',
                    streamingDuration: '5.0s',
                  },
                },
              ],
            }),
          };
        }
        if (method === 'GetUserStatus') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              userStatus: {
                email: 'remote-cn@example.com',
                userTier: { id: 'free-tier', name: 'Free' },
                cascadeModelConfigData: {
                  clientModelConfigs: [
                    { label: 'Gemini Remote', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M37' } },
                  ],
                },
              },
            }),
          };
        }
        if (method === 'GetAvailableModels') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              models: [{ model: 'MODEL_PLACEHOLDER_M37', maxTokens: 1048576 }],
            }),
          };
        }
        return { ok: false, status: 404, text: async () => 'not found' };
      },
    },
  };

  const requester = sshMod.createRemoteSessionRequester(fakeSender, rec, 'https://127.0.0.1:22401');
  const convId = '11111111-2222-3333-4444-555555555555';
  const genMeta = await requester.call('GetCascadeTrajectoryGeneratorMetadata', {
    cascadeId: convId,
    generatorMetadataOffset: 0,
    includeMessages: false,
  });
  assert.equal(Array.isArray(genMeta.generatorMetadata), true);
  assert.equal(genMeta.generatorMetadata[0].chatModel.usage.cacheReadTokens, 8000);
  assert.equal(collector.collect, undefined, 'heavy full-trajectory collect() should be removed');

  const tmpAg = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ssh-hist-'));
  try {
    const hist = await collector.collectTokenHistoryAsync({
      agDir: tmpAg,
      force: true,
      remoteUserStatusOptions: {
        remoteHostId: 'ssh:devbox-sg',
        requestFn: requester.call,
      },
    });
    assert.equal(hist.rawPlanStatus.email, 'remote-cn@example.com');
    assert.equal(hist.cascadeModelConfigs.length, 1);
    assert.equal(hist.cascadeModelConfigs[0].maxTokens, 1048576);
  } finally {
    fs.rmSync(tmpAg, { recursive: true, force: true });
  }

  assert.ok(fetchCalls.length >= 3);
  assert.ok(fetchCalls.every((c) => c.headers['x-codeium-csrf-token'] === 'tok-remote-123'));
  assert.equal(sshMod.forgetRemoteSession('ssh:devbox-sg'), true);
  assert.equal(sshMod.getRemoteSession('ssh:devbox-sg'), null);
});

test('decorateBootstrapScript injects one-shot remote account swap hook, passes POSIX sh execution with 0600 atomicity, and blocks running remote agy CLI', () => {
  const sampleBootstrap = [
    '#!/bin/sh',
    'set -eu',
    'agy_root="${TEST_AGY_ROOT}"',
    'agy_bindir="${agy_root}/bin"',
    'agy_bin="${agy_bindir}/language_server"',
    'agy_datadir="${agy_root}/data"',
    'agy_daemon="${agy_root}/daemon"',
    'agy_disc="${agy_root}/disc"',
    'agy_serverpath=""',
    'agy_rep_pid=""',
    'agy_attach_only=0',
    'agy_fail() { printf "%s:%s\\n" "$1" "$2" >&2; exit 42; }',
    'agy_read_disc() { return 1; }',
    'agy_is_ls_pid() { return 1; }',
    'agy_install() { :; }',
    'agy_stop() { touch "${TEST_AGY_ROOT}/stopped.flag"; }',
    'agy_start() {',
    '  printf "FORCE=%s|SCRUB=%s\\n" "${AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-}" "${hakimi_tok_b64:-}" > "${TEST_AGY_ROOT}/started.env"',
    '}',
    'agy_check_paths() { :; }',
    'agy_prepare() { :; }',
    'agy_run() { agy_check_paths; agy_stop; agy_start; }',
    'agy_main() { agy_run; }',
    'agy_main; exit $?',
    '',
  ].join('\n');

  const secretObj = {
    token: {
      access_token: 'ya29.super-secret-access-token',
      refresh_token: '1//0g-super-secret-refresh-token',
      token_type: 'Bearer',
    },
    id_token_email: 'remote-target@gmail.com',
  };
  const secretJson = JSON.stringify(secretObj);
  const secretB64 = Buffer.from(secretJson, 'utf8').toString('base64');

  // 1. Missing agy_start() anchor throws instead of silently skipping swap
  const badStaged = sshMod.stagePendingRemoteAccountSwap({
    hostId: 'aaaa1111bbbb',
    label: 'devbox-bad',
    tokenJsonB64: secretB64,
    tokenFingerprint: 'deadbeef0001',
    targetId: 'remote-target@gmail.com',
    targetEmail: 'remote-target@gmail.com',
  });
  assert.throws(
    () => sshMod.decorateBootstrapScript('#!/bin/sh\nagy_main; exit $?\n', {
      displace: { kind: 'replace', server: { version: '2.36.0', pid: 10 }, hakimiSwapId: badStaged.swapId },
    }),
    /agy_start/
  );

  // 2. Stage & decorate once: strictly one-shot consumption
  const staged = sshMod.stagePendingRemoteAccountSwap({
    hostId: '0123456789ab',
    label: 'devbox-sg',
    tokenJsonB64: secretB64,
    tokenFingerprint: 'cafe1234beef',
    targetId: 'remote-target@gmail.com',
    targetEmail: 'remote-target@gmail.com',
  });
  const decorated = sshMod.decorateBootstrapScript(sampleBootstrap, {
    displace: { kind: 'replace', server: { version: '2.36.0', pid: 12345 }, hakimiSwapId: staged.swapId },
  });
  assert.ok(decorated.includes('hakimi_write_remote_token()'));
  assert.ok(decorated.includes('hakimi_orig_agy_start() {'));
  assert.ok(decorated.includes('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1'));
  const shSyntax = spawnSync('/bin/sh', ['-n'], { input: decorated, encoding: 'utf8' });
  assert.equal(shSyntax.status, 0, `swap hook POSIX sh -n failed: ${shSyntax.stderr}`);

  // Second call with same swapId must NOT inject token (already consumed)
  const secondDecorated = sshMod.decorateBootstrapScript(sampleBootstrap, {
    displace: { kind: 'replace', server: { version: '2.36.0', pid: 12345 }, hakimiSwapId: staged.swapId },
  });
  assert.equal(secondDecorated.includes('hakimi_write_remote_token()'), false);
  assert.equal(secondDecorated.includes(secretB64), false);

  // 3. Real /bin/sh execution — happy path
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ssh-swap-sh-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const xdgDir = path.join(tmp, 'xdg');
    const agyRoot = path.join(tmp, 'agy-root');
    const procRoot = path.join(tmp, 'proc');
    fs.mkdirSync(path.join(homeDir, '.gemini', 'cache'), { recursive: true });
    fs.mkdirSync(path.join(xdgDir, 'Antigravity'), { recursive: true });
    fs.mkdirSync(path.join(agyRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(procRoot, '1001'), { recursive: true });
    // Unrelated normal process in fake /proc
    fs.writeFileSync(path.join(procRoot, '1001', 'cmdline'), '/bin/bash\0-l\0');
    // Pre-existing remote residue that must be cleared on swap
    const scopePath = path.join(xdgDir, 'Antigravity', 'credential-user-scope');
    const keyringFlagPath = path.join(homeDir, '.gemini', 'cache', 'antigravity-keyring-unavailable');
    fs.writeFileSync(scopePath, 'old-scope');
    fs.writeFileSync(keyringFlagPath, '1');

    const runOk = spawnSync('/bin/sh', [], {
      input: decorated,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: homeDir,
        XDG_CONFIG_HOME: xdgDir,
        TEST_AGY_ROOT: agyRoot,
        HAKIMI_TEST_PROC_ROOT: procRoot,
      },
    });
    assert.equal(runOk.status, 0, `swap script failed: stderr=${runOk.stderr}`);
    assert.equal(runOk.stdout, '', 'bootstrap swap hook must NEVER write to stdout');

    const tokPath = path.join(homeDir, '.gemini', 'jetski-standalone-oauth-token');
    assert.equal(fs.existsSync(tokPath), true);
    assert.equal(fs.readFileSync(tokPath, 'utf8'), secretJson);
    assert.equal(fs.statSync(tokPath).mode & 0o777, 0o600, 'remote token file must be 0600');
    assert.equal(fs.existsSync(scopePath), false, 'credential-user-scope should be removed');
    assert.equal(fs.existsSync(keyringFlagPath), false, 'antigravity-keyring-unavailable should be removed');
    assert.equal(fs.readFileSync(path.join(agyRoot, 'started.env'), 'utf8').trim(), 'FORCE=1|SCRUB=');

    const logText = fs.readFileSync(path.join(agyRoot, 'data', 'hakimi-patch.log'), 'utf8');
    assert.ok(logText.includes('cafe1234beef'), 'patch log should record non-sensitive fingerprint');
    assert.equal(logText.includes('super-secret-refresh-token'), false, 'patch log must never leak token');
    assert.equal(logText.includes(secretB64), false, 'patch log must never leak base64 payload');

    // 4. Real /bin/sh execution — remote agy CLI running blocks BEFORE agy_stop & preserves old token
    const prevTokenContent = '{"existing":"keep-intact"}';
    fs.writeFileSync(tokPath, prevTokenContent, { mode: 0o600 });
    fs.rmSync(path.join(agyRoot, 'stopped.flag'), { force: true });
    fs.rmSync(path.join(agyRoot, 'started.env'), { force: true });
    fs.mkdirSync(path.join(procRoot, '4242'), { recursive: true });
    fs.writeFileSync(
      path.join(procRoot, '4242', 'cmdline'),
      '/home/dev/.antigravity/language_server\0--app_data_dir\0antigravity-cli\0'
    );

    const staged2 = sshMod.stagePendingRemoteAccountSwap({
      hostId: '0123456789ab',
      label: 'devbox-sg',
      tokenJsonB64: secretB64,
      tokenFingerprint: 'cafe1234beef',
      targetId: 'remote-target@gmail.com',
      targetEmail: 'remote-target@gmail.com',
    });
    const decorated2 = sshMod.decorateBootstrapScript(sampleBootstrap, {
      displace: { kind: 'replace', server: { version: '2.36.0', pid: 12345 }, hakimiSwapId: staged2.swapId },
    });
    const runBlocked = spawnSync('/bin/sh', [], {
      input: decorated2,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: homeDir,
        XDG_CONFIG_HOME: xdgDir,
        TEST_AGY_ROOT: agyRoot,
        HAKIMI_TEST_PROC_ROOT: procRoot,
      },
    });
    assert.notEqual(runBlocked.status, 0);
    assert.equal(runBlocked.stdout, '', 'blocked hook must still emit zero stdout');
    assert.match(runBlocked.stderr, /HAKIMI_REMOTE_AGY_CLI_RUNNING:4242/);
    assert.equal(fs.existsSync(path.join(agyRoot, 'stopped.flag')), false, 'must fail before agy_stop');
    assert.equal(fs.existsSync(path.join(agyRoot, 'started.env')), false, 'must not start new LS');
    assert.equal(fs.readFileSync(tokPath, 'utf8'), prevTokenContent, 'existing remote token must stay untouched');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('prepareRemoteHostAccountSwitch orchestrates restart, concurrency guard, agy CLI reattach, and same-PID detection', async () => {
  const hostId = 'abcd1234ef56';
  const tokenJsonB64 = Buffer.from(
    JSON.stringify({ token: { refresh_token: 'rt-ssh-orch' }, id_token_email: 'bob@gmail.com' }),
    'utf8'
  ).toString('base64');

  const events = [];
  const fakeWin = { isDestroyed: () => false, once() {} };
  const entry = {
    hostId,
    label: 'devbox-sg',
    configFile: '/Users/dev/.ssh/config',
    disposed: false,
    connection: { dispose: () => { events.push('dispose-old'); return Promise.resolve(); } },
    session: {
      url: 'https://127.0.0.1:22401/',
      discovery: { pid: 51995, lsVersion: '2.36.0', csrfToken: 'tok-old' },
    },
  };

  let connectOnceImpl = null;
  const mockManager = {
    hosts: new Map([[hostId, entry]]),
    watchedParents: new Set(),
    closingWindows: new Set(),
    trackDisposal() { events.push('track-disposal'); },
    showPage(_e, state) { events.push(`showPage:${state.state}`); },
    afterConnect() { events.push('afterConnect'); },
    reconnect: async (hid, label, cfg, win) => {
      events.push(`reconnect:${hid}:${label}:${Boolean(win)}:${cfg}`);
    },
    connectOnce: async (e, attachOnly, promptParents, displace) => {
      events.push(`connectOnce:${attachOnly}:${displace?.kind}:${displace?.server?.pid}`);
      return await connectOnceImpl(e, attachOnly, promptParents, displace);
    },
  };

  sshMod.recordRemoteSession(entry, entry.session, mockManager);
  assert.equal(sshMod.getRemoteManagerForHost(hostId), mockManager);
  assert.equal(sshMod.getRemoteEntryForHost(hostId), entry);

  // 1. Happy path + concurrent in-flight lock
  const targetProfile = { id: 'bob@gmail.com', email: 'bob@gmail.com', label: 'Bob Pro' };
  const prep1 = sshMod.prepareRemoteHostAccountSwitch({
    hostId,
    win: fakeWin,
    targetProfile,
    tokenJsonB64,
    tokenFingerprint: 'f1f2f3f4',
    onBeforeRestart: () => events.push('onBeforeRestart'),
    onSuccess: () => events.push('onSuccess'),
  });
  assert.equal(prep1.ok, true);
  assert.equal(sshMod.isRemoteAccountSwitchInFlight(hostId), true);

  // Concurrent request must be rejected while first switch is in flight
  const concurrent = sshMod.prepareRemoteHostAccountSwitch({
    hostId,
    win: fakeWin,
    targetProfile,
    tokenJsonB64,
    tokenFingerprint: 'f1f2f3f4',
  });
  assert.equal(concurrent.ok, false);
  assert.match(concurrent.error, /正在切换/);

  connectOnceImpl = async (e, _attach, _parents, displace) => {
    assert.ok(displace?.hakimiSwapId);
    // Simulate SshConnection calling buildBootstrapScript -> decorateBootstrapScript
    const out = sshMod.decorateBootstrapScript('#!/bin/sh\nagy_start() { :; }\nagy_main; exit $?\n', { displace });
    assert.ok(out.includes('hakimi_write_remote_token()'));
    const nextSession = {
      url: 'https://127.0.0.1:22402/',
      discovery: { pid: 61001, lsVersion: '2.36.0', csrfToken: 'tok-new' },
    };
    e.session = nextSession;
    e.connection = { dispose: () => Promise.resolve() };
    return nextSession;
  };

  const res1 = await prep1.runRestart();
  assert.equal(res1.ok, true);
  assert.equal(res1.newPid, 61001);
  assert.equal(sshMod.isRemoteAccountSwitchInFlight(hostId), false);
  assert.deepEqual(events, [
    'onBeforeRestart',
    'dispose-old',
    'track-disposal',
    'showPage:restarting',
    'connectOnce:false:replace:51995',
    'onSuccess',
    'afterConnect',
  ]);

  const recordedOk = sshMod.readRemoteSwitchResult(hostId, { consume: true });
  assert.equal(recordedOk.ok, true);
  assert.equal(recordedOk.action, 'ssh-switch');
  assert.equal(recordedOk.switchedTo.email, 'bob@gmail.com');
  assert.equal(sshMod.readRemoteSwitchResult(hostId), null, 'consumed switch result should be cleared');

  // 2. Failure path: HAKIMI_REMOTE_AGY_CLI_RUNNING -> cancels swap & auto-reattaches untouched LS
  events.length = 0;
  const prep2 = sshMod.prepareRemoteHostAccountSwitch({
    hostId,
    win: fakeWin,
    targetProfile,
    tokenJsonB64,
    tokenFingerprint: 'f1f2f3f4',
  });
  assert.equal(prep2.ok, true);
  connectOnceImpl = async () => {
    throw new Error('INSTALL_FAILED: HAKIMI_REMOTE_AGY_CLI_RUNNING:4242');
  };
  const res2 = await prep2.runRestart();
  assert.equal(res2.ok, false);
  assert.equal(res2.code, 'REMOTE_AGY_CLI_RUNNING');
  assert.match(res2.error, /4242/);
  assert.ok(events.some((ev) => ev.startsWith(`reconnect:${hostId}:devbox-sg:true:`)));
  assert.equal(sshMod.isRemoteAccountSwitchInFlight(hostId), false);
  const recordedBlocked = sshMod.readRemoteSwitchResult(hostId, { consume: true });
  assert.equal(recordedBlocked.ok, false);
  assert.equal(recordedBlocked.code, 'REMOTE_AGY_CLI_RUNNING');

  // 3. Failure path: same PID returned (old server not replaced)
  entry.session = {
    url: 'https://127.0.0.1:22402/',
    discovery: { pid: 61001, lsVersion: '2.36.0', csrfToken: 'tok-new' },
  };
  entry.connection = { dispose: () => Promise.resolve() };
  const prep3 = sshMod.prepareRemoteHostAccountSwitch({
    hostId,
    win: fakeWin,
    targetProfile,
    tokenJsonB64,
    tokenFingerprint: 'f1f2f3f4',
  });
  assert.equal(prep3.ok, true);
  connectOnceImpl = async (e, _attach, _parents, displace) => {
    sshMod.decorateBootstrapScript('#!/bin/sh\nagy_start() { :; }\nagy_main; exit $?\n', { displace });
    const samePidSession = {
      url: 'https://127.0.0.1:22402/',
      discovery: { pid: 61001, lsVersion: '2.36.0', csrfToken: 'tok-new' },
    };
    e.session = samePidSession;
    return samePidSession;
  };
  const res3 = await prep3.runRestart();
  assert.equal(res3.ok, false);
  assert.equal(res3.code, 'REMOTE_SERVER_NOT_REPLACED');
  assert.equal(sshMod.readRemoteSwitchResult(hostId, { consume: true }).code, 'REMOTE_SERVER_NOT_REPLACED');

  sshMod.forgetRemoteSession(hostId);
});

test('meter-collector isolates SSH remote planStatus from local archive and invalidates remote cache on switch', async () => {
  const tmpAg = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ssh-iso-'));
  const emptyCliDir = path.join(tmpAg, 'empty-cli');
  const hostId = 'fedcba987654';
  try {
    fs.writeFileSync(
      path.join(tmpAg, 'token_usage_archive_v2.json'),
      JSON.stringify({
        version: '2.0.0',
        firstUseDate: '2026-11-01',
        planStatus: {
          status: 'identified',
          tierKey: 'ultra',
          tierName: 'Google AI Ultra 20x',
          email: 'local-owner@gmail.com',
        },
        dailyMapBySource: { desktop: {}, cli: {}, legacyUnallocated: {} },
      })
    );

    // 1. Remote signed out -> MUST NOT leak local-owner@gmail.com
    const signedOutHist = await collector.collectTokenHistoryAsync({
      agDir: tmpAg,
      agCliDir: emptyCliDir,
      force: true,
      remoteUserStatusOptions: {
        remoteHostId: hostId,
        requestFn: async (method) => {
          if (method === 'GetUserStatus') return { userStatus: {} };
          return {};
        },
      },
    });
    assert.equal(signedOutHist.planStatus.email, null);
    assert.equal(signedOutHist.planStatus.status, 'unidentified');

    // 2. Remote signed in as remote-a -> cached -> invalidated -> fresh fetch sees remote-b
    let activeRemoteEmail = 'remote-a@gmail.com';
    let rpcCount = 0;
    const reqFn = async (method) => {
      if (method === 'GetUserStatus') {
        rpcCount++;
        return {
          userStatus: {
            email: activeRemoteEmail,
            userTier: { id: 'pro', name: 'Google AI Pro' },
          },
        };
      }
      return {};
    };

    const h1 = await collector.collectTokenHistoryAsync({
      agDir: tmpAg,
      agCliDir: emptyCliDir,
      force: true,
      remoteUserStatusOptions: { remoteHostId: hostId, requestFn: reqFn },
    });
    assert.equal(h1.planStatus.email, 'remote-a@gmail.com');
    assert.equal(rpcCount, 1);

    activeRemoteEmail = 'remote-b@gmail.com';
    collector.invalidateRemoteAccountCaches(hostId);

    const h2 = await collector.collectTokenHistoryAsync({
      agDir: tmpAg,
      agCliDir: emptyCliDir,
      force: true,
      remoteUserStatusOptions: { remoteHostId: hostId, requestFn: reqFn },
    });
    assert.equal(h2.planStatus.email, 'remote-b@gmail.com');
    assert.equal(rpcCount, 2);
  } finally {
    collector.invalidateRemoteAccountCaches(hostId);
    fs.rmSync(tmpAg, { recursive: true, force: true });
  }
});

test('ELF64 arm64 + embedded Python3 remote patcher support extracted checkFreeTierEligibility with early return-nil allowedTiers', (t) => {
  const buf = Buffer.alloc(0x7000, 0);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).copy(buf, 0);
  buf.writeUInt16LE(2, 16); // ET_EXEC
  buf.writeUInt16LE(183, 18); // EM_AARCH64
  buf.writeUInt32LE(1, 20);
  buf.writeBigUInt64LE(0x6000n, 40);
  buf.writeUInt16LE(64, 52);
  buf.writeUInt16LE(64, 58);
  buf.writeUInt16LE(4, 60);
  buf.writeUInt16LE(3, 62);

  const textOff = 0x1000;
  const textVA = 0x400000;
  const encBCond = (cond, from, to) => (0x54000000 | ((((to - from) / 4) & 0x7ffff) << 5) | (cond & 0xf)) >>> 0;

  // ValidateAndOnboardAccount thin stub @ 0x100
  buf.writeUInt32LE(0x94000080, textOff + 0x100);
  buf.writeUInt32LE(0xd65f03c0, textOff + 0x104);

  // checkFreeTierEligibility @ 0x300
  const chkStart = textOff + 0x300;
  const alwT = chkStart + 0x20;
  const alwP = chkStart + 0x30;
  const alwTailEnd = alwP + 0x18;
  buf.writeUInt32LE(encBCond(0xd, alwT + 4, alwTailEnd + 0x10), alwT + 4);
  buf.writeUInt32LE(0xf100251f, alwP);
  buf.writeUInt32LE(encBCond(1, alwP + 4, alwT), alwP + 4);
  buf.writeUInt32LE(0x528e4cc9, alwP + 8);
  buf.writeUInt32LE(encBCond(1, alwP + 12, alwT), alwP + 12);
  buf.writeUInt32LE(0x7101c8ff, alwP + 16);
  buf.writeUInt32LE(encBCond(1, alwP + 20, alwT), alwP + 20);
  // Early return nil epilogue
  buf.writeUInt32LE(0xaa1f03e0, alwTailEnd);
  buf.writeUInt32LE(0xf85f83fd, alwTailEnd + 4);
  buf.writeUInt32LE(0xf84b07fe, alwTailEnd + 8);
  buf.writeUInt32LE(0xd65f03c0, alwTailEnd + 12);

  const inelT = chkStart + 0x90;
  const inelP = chkStart + 0xa0;
  const inelTailEnd = inelP + 0x18;
  const inelBranchOff = inelP + 4;
  buf.writeUInt32LE(encBCond(0xd, inelT + 4, inelTailEnd + 0x30), inelT + 4);
  buf.writeUInt32LE(0xf100249f, inelP);
  buf.writeUInt32LE(encBCond(1, inelBranchOff, inelT), inelBranchOff);
  buf.writeUInt32LE(0x528e4cc9, inelP + 8);
  buf.writeUInt32LE(encBCond(1, inelP + 12, inelT), inelP + 12);
  buf.writeUInt32LE(0x7101c87f, inelP + 16);
  buf.writeUInt32LE(encBCond(1, inelP + 20, inelT), inelP + 20);

  const pclnOff = 0x3000;
  const fnNameOff = 0x100;
  const ftOff = 0x500;
  const funcs = [
    { eo: 0x000, name: 'internal/abi.(*RegArgs).Dump' },
    { eo: 0x100, name: 'exa.google/authclient.ValidateAndOnboardAccount' },
    { eo: 0x300, name: 'exa.google/authclient.checkFreeTierEligibility' },
  ];
  Buffer.from([0xf1, 0xff, 0xff, 0xff, 0x00, 0x00, 0x04, 0x08]).copy(buf, pclnOff);
  buf.writeBigUInt64LE(BigInt(funcs.length), pclnOff + 8);
  buf.writeBigUInt64LE(BigInt(textVA), pclnOff + 24);
  buf.writeBigUInt64LE(BigInt(fnNameOff), pclnOff + 32);
  buf.writeBigUInt64LE(BigInt(ftOff), pclnOff + 64);

  const fnStart = pclnOff + fnNameOff;
  const ft = pclnOff + ftOff;
  const recBase = (funcs.length + 1) * 8 + 16;
  let nc = 0;
  for (let i = 0; i < funcs.length; i++) {
    const nb = Buffer.from(`${funcs[i].name}\0`, 'utf8');
    nb.copy(buf, fnStart + nc);
    const fo = recBase + i * 8;
    buf.writeUInt32LE(funcs[i].eo, ft + i * 8);
    buf.writeUInt32LE(fo, ft + i * 8 + 4);
    buf.writeUInt32LE(funcs[i].eo, ft + fo);
    buf.writeInt32LE(nc, ft + fo + 4);
    nc += nb.length;
  }
  buf.writeUInt32LE(0x880, ft + funcs.length * 8);

  const shstrOff = 0x5800;
  const shstr = '\0.text\0.gopclntab\0.shstrtab\0';
  buf.write(shstr, shstrOff, 'ascii');
  writeElfSectionHeader(buf, 0x6000 + 0 * 64, { nameOff: 0, type: 0, flags: 0, addr: 0, fileOff: 0, size: 0 });
  writeElfSectionHeader(buf, 0x6000 + 1 * 64, { nameOff: 1, type: 1, flags: 6, addr: textVA, fileOff: textOff, size: 0x1000 });
  writeElfSectionHeader(buf, 0x6000 + 2 * 64, { nameOff: 7, type: 1, flags: 2, addr: 0x500000, fileOff: pclnOff, size: 0x1000 });
  writeElfSectionHeader(buf, 0x6000 + 3 * 64, { nameOff: 18, type: 3, flags: 0, addr: 0, fileOff: shstrOff, size: shstr.length });

  const origAllowed = buf.readUInt32LE(alwP + 4);
  const pre = sshMod.analyzeElfRegionUnlock(buf);
  assert.equal(pre.ok, true, pre.error);
  assert.match(pre.fnName, /authclient\.checkFreeTierEligibility$/);
  assert.equal(pre.allowedTiersCount, 1);
  assert.equal(pre.branchOffset, inelBranchOff);

  const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (pyCheck.status !== 0) {
    t.skip('python3 not available in test environment');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ssh-extracted-'));
  try {
    const pyPath = path.join(tmp, 'patcher.py');
    const binPath = path.join(tmp, 'ls_arm64');
    fs.writeFileSync(pyPath, sshMod.getRemotePythonPatcherSource(), 'utf8');
    fs.writeFileSync(binPath, buf);

    const r1 = spawnSync('python3', [pyPath, binPath], { encoding: 'utf8' });
    assert.equal(r1.status, 0, r1.stderr + r1.stdout);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.ok, true);
    assert.equal(j1.changed, true);

    const patchedBuf = fs.readFileSync(binPath);
    assert.equal(patchedBuf.readUInt32LE(alwP + 4), origAllowed);
    assert.equal(sshMod.analyzeElfRegionUnlock(patchedBuf).status, 'patched');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('decorateBootstrapScript supports macOS (Darwin) target: priority live desktop hub attach, lspPort normalization, replace/swap protection, and headless Mach-O fallback', (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS Darwin shell execution test requires macOS host');
    return;
  }

  const fakeFullBootstrap = [
    '#!/bin/sh',
    'set -u',
    'agy_marker="TESTMARK0123456789abcdef"',
    'agy_version="2.38.0"',
    'agy_appdir="antigravity"',
    'agy_wsid="agy-hub-ssh"',
    'agy_rootname=".antigravity-hub-server"',
    'agy_discname="ls_test.json"',
    'agy_serverpath=""',
    'agy_rep_pid="${TEST_REP_PID:-}"',
    'agy_rep_ver="${TEST_REP_VER:-}"',
    'agy_attach_only="${TEST_ATTACH_ONLY:-0}"',
    'agy_tok="tok-new-1234"',
    'agy_url_x64="https://example.com/x64"',
    'agy_url_arm64="https://example.com/arm64"',
    'agy_binchk=1',
    'agy_hb=5',
    'agy_tick=1',
    'agy_host="test-mac"',
    'agy_json=""',
    'agy_dpid=""',
    'agy_dver=""',
    'agy_dtok=""',
    'agy_uiboot=""',
    'agy_tokvia="none"',
    'agy_hage=""',
    'agy_emit() { printf "%s %s %s\\n" "$agy_marker" "$1" "$2"; }',
    'agy_safe() { agy_s=$1; }',
    'agy_fail() { printf "%s ERROR code=%s %s\\n" "$agy_marker" "$1" "$2"; exit 42; }',
    'agy_jnum() { agy_v=; agy_k="\\"$2\\""; case $1 in *"$agy_k"*) ;; *) return 1 ;; esac; agy_v=${1#*"$agy_k"}; agy_v=${agy_v#"${agy_v%%[!: ]*}"}; agy_v=${agy_v%%[!0-9]*}; [ -n "$agy_v" ]; }',
    'agy_jstr() { agy_v=; agy_k="\\"$2\\""; case $1 in *"$agy_k"*) ;; *) return 1 ;; esac; agy_v=${1#*"$agy_k"}; agy_v=${agy_v#"${agy_v%%[!: ]*}"}; case $agy_v in \'"\'*) ;; *) agy_v=; return 1 ;; esac; agy_v=${agy_v#?}; agy_v=${agy_v%%\'"\'*}; return 0; }',
    'agy_probe() { agy_fail UNSUPPORTED_HOST "linux-only-orig"; }',
    'agy_paths() { agy_root="$HOME/$agy_rootname"; agy_bindir="$agy_root/bin/$agy_version-$agy_arch"; agy_bin="$agy_bindir/language_server"; agy_datadir="$agy_root/data"; agy_log="$agy_datadir/ls-$agy_version.log"; agy_daemon="$HOME/.gemini/$agy_appdir/daemon"; agy_disc="$agy_daemon/$agy_discname"; }',
    'agy_check_paths() { :; }',
    'agy_prepare() { :; }',
    'agy_read_disc() { agy_json=; agy_dpid=; agy_dver=; agy_dtok=; [ -f "$agy_disc" ] || return 1; agy_j=$(tr -d "\\r\\n" <"$agy_disc"); agy_jnum "$agy_j" pid || return 1; agy_dpid=$agy_v; agy_jstr "$agy_j" lsVersion || return 1; agy_dver=$agy_v; agy_jstr "$agy_j" csrfToken || agy_v=; agy_dtok=$agy_v; agy_json=$agy_j; return 0; }',
    'agy_read_disc_settled() { agy_read_disc; }',
    'agy_is_ls_pid() { return 1; }',
    'agy_holder() { agy_pg=; agy_h=; }',
    'agy_record_age() { agy_hage=; }',
    'agy_record_host() { :; }',
    'agy_spawn_keeper() { touch "$HOME/keeper_spawned"; }',
    'agy_mark_log() { :; }',
    'agy_token_via() { agy_tokvia=argv; }',
    'agy_attached() { agy_emit STATUS orig_attached; }',
    'agy_stop() { touch "$HOME/stopped_$1"; }',
    'agy_start() { printf "STARTED|bin=%s|mode=%s|prefer=%s|tokvia=%s\\n" "$agy_bin" "${hakimi_darwin_mode:-}" "${hakimi_darwin_prefer_hub:-}" "$agy_tokvia" > "$HOME/started.txt"; agy_token_via; printf "TOKVIA=%s\\n" "$agy_tokvia" >> "$HOME/started.txt"; agy_json="{\\"pid\\":$$,\\"httpsPort\\":54443,\\"httpPort\\":54444,\\"lspPort\\":0,\\"lsVersion\\":\\"2.38.0\\",\\"csrfToken\\":\\"tok-new-1234\\"}"; agy_dpid=$$; agy_uiboot=1; }',
    'agy_attach_or_start() { agy_start; }',
    'agy_stream() { return 2; }',
    'agy_run() {',
    '  agy_emit STATUS checking',
    '  agy_probe',
    '  agy_paths',
    '  agy_check_paths',
    '  if [ -z "$agy_rep_pid" ] && agy_read_disc && agy_is_ls_pid "$agy_dpid"; then',
    '    agy_attached',
    '  else',
    '    mkdir -p "$agy_root/bin" "$agy_datadir"',
    '    agy_attach_or_start',
    '  fi',
    '  agy_emit FEATURES "${agy_uiboot:+ui-bootstrap}"',
    '  agy_emit READY "$agy_json"',
    '  printf "MODE=%s|HUB=%s\\n" "${hakimi_darwin_mode:-}" "${hakimi_darwin_hub_disc:-}" > "$HOME/result.txt"',
    '}',
    'agy_main() { agy_run; }',
    'agy_main; exit $?',
    '',
  ].join('\n');

  const decorated = sshMod.decorateBootstrapScript(fakeFullBootstrap);
  assert.ok(decorated.includes('hakimi_darwin_read_hub_disc()'));
  assert.ok(decorated.includes('hakimi_orig_agy_probe() {'));
  assert.equal(sshMod.decorateBootstrapScript(decorated), decorated, 'Darwin decoration must be idempotent');

  const shSyntax = spawnSync('/bin/sh', ['-n'], { input: decorated, encoding: 'utf8' });
  assert.equal(shSyntax.status, 0, `Darwin decorated script sh -n failed: ${shSyntax.stderr}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-darwin-ssh-'));
  let fakeHubProc = null;
  try {
    const homeDir = path.join(tmp, 'home');
    const daemonDir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });

    // Create a fake Mach-O 64-bit LE executable carrying ANTIGRAVITY_SERVER_CSRF_TOKEN marker
    const fakeLsBin = path.join(tmp, 'language_server');
    const machoHeader = Buffer.from([0xcf, 0xfa, 0xed, 0xfe]);
    const markerPayload = Buffer.from('\0ANTIGRAVITY_SERVER_CSRF_TOKEN\0', 'utf8');
    fs.writeFileSync(fakeLsBin, Buffer.concat([machoHeader, markerPayload]));
    fs.chmodSync(fakeLsBin, 0o755);

    // Also create a fake non-Mach-O ELF file to verify Mach-O validation rejects it
    const fakeElfBin = path.join(tmp, 'not_macho');
    fs.writeFileSync(fakeElfBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]));
    fs.chmodSync(fakeElfBin, 0o755);

    // Spawn a harmless background sleep process via symlinked argv0 containing "language_server"
    const binDir = path.join(tmp, 'fake-app');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeRunner = path.join(binDir, 'language_server');
    fs.writeFileSync(fakeRunner, '#!/bin/sh\nsleep 30\n');
    fs.chmodSync(fakeRunner, 0o755);

    const { spawn } = require('child_process');
    fakeHubProc = spawn(
      fakeRunner,
      ['--standalone', '--subclient_type', 'hub', '--app_data_dir', 'antigravity'],
      { stdio: 'ignore' }
    );
    const livePid = fakeHubProc.pid;

    // Stale dead hub + stale reused PID (current test process PID does not have language_server args)
    fs.writeFileSync(
      path.join(daemonDir, 'hub_50001.json'),
      JSON.stringify({ pid: 999999, httpsPort: 50000, httpPort: 50001, lsVersion: '2.34.0', csrfToken: 'stale-dead' })
    );
    fs.writeFileSync(
      path.join(daemonDir, 'hub_50002.json'),
      JSON.stringify({ pid: process.pid, httpsPort: 50003, httpPort: 50002, lsVersion: '2.35.0', csrfToken: 'stale-reused' })
    );
    // Live desktop hub WITHOUT lspPort (exact shape of real macOS desktop hub_*.json)
    const liveHubPath = path.join(daemonDir, 'hub_52488.json');
    fs.writeFileSync(
      liveHubPath,
      JSON.stringify({ pid: livePid, httpsPort: 52487, httpPort: 52488, lsVersion: '2.38.0', csrfToken: 'live-hub-tok' })
    );

    // 1. Priority attach to live desktop hub
    const rAttach = spawnSync('/bin/sh', ['-s'], {
      input: decorated,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: homeDir,
        HAKIMI_TEST_SKIP_HEALTHZ: '1',
        HAKIMI_DARWIN_LS_CANDIDATES: `${fakeElfBin}:${fakeLsBin}`,
      },
    });
    assert.equal(rAttach.status, 0, `Darwin desktop attach failed: stderr=${rAttach.stderr} stdout=${rAttach.stdout}`);
    assert.match(rAttach.stdout, /TESTMARK0123456789abcdef STATUS attached/);
    assert.match(rAttach.stdout, /TESTMARK0123456789abcdef FEATURES ui-bootstrap/);
    const readyLine = rAttach.stdout.split('\n').find((l) => l.includes(' READY '));
    assert.ok(readyLine, 'should emit READY line');
    const readyJson = JSON.parse(readyLine.split(' READY ')[1]);
    assert.equal(readyJson.pid, livePid);
    assert.equal(readyJson.httpsPort, 52487);
    assert.equal(readyJson.httpPort, 52488);
    assert.equal(readyJson.lspPort, 0, 'missing lspPort from desktop hub_*.json must be normalized to 0');
    assert.equal(readyJson.lsVersion, '2.38.0');
    assert.equal(fs.existsSync(path.join(homeDir, 'keeper_spawned')), false, 'must not spawn Linux /proc keeper on Darwin');
    assert.match(fs.readFileSync(path.join(homeDir, 'result.txt'), 'utf8'), /MODE=desktop\|HUB=.*hub_52488\.json/);

    // 2. Replace protection: must NEVER kill live macOS desktop hub when agy_rep_pid matches it
    const rReplace = spawnSync('/bin/sh', ['-s'], {
      input: decorated,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: homeDir,
        HAKIMI_TEST_SKIP_HEALTHZ: '1',
        HAKIMI_DARWIN_LS_CANDIDATES: fakeLsBin,
        TEST_REP_PID: String(livePid),
        TEST_REP_VER: '2.38.0',
      },
    });
    assert.equal(rReplace.status, 42, 'replacing live macOS desktop hub must fail safely');
    assert.match(rReplace.stdout, /ERROR code=LS_START_FAILED .*cannot remotely replace running macOS desktop app server/);
    assert.equal(fs.existsSync(path.join(homeDir, `stopped_${livePid}`)), false, 'desktop hub must NEVER be stopped');

    // 3. Swap protection: remote account swap must refuse while live macOS desktop hub is running
    const secretB64 = Buffer.from(JSON.stringify({ token: { refresh_token: 'rt-darwin-guard' } }), 'utf8').toString('base64');
    const swapStaged = sshMod.stagePendingRemoteAccountSwap({
      hostId: 'darwin-host-1',
      label: 'company-mac',
      tokenJsonB64: secretB64,
      tokenFingerprint: 'aabbccdd1122',
    });
    const decoratedSwap = sshMod.decorateBootstrapScript(fakeFullBootstrap, {
      displace: { kind: 'replace', server: { version: '2.38.0', pid: livePid }, hakimiSwapId: swapStaged.swapId },
    });
    const rSwapBlocked = spawnSync('/bin/sh', ['-s'], {
      input: decoratedSwap,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: homeDir,
        HAKIMI_TEST_SKIP_HEALTHZ: '1',
        HAKIMI_DARWIN_LS_CANDIDATES: fakeLsBin,
        TEST_REP_PID: String(livePid),
        TEST_REP_VER: '2.38.0',
      },
    });
    assert.equal(rSwapBlocked.status, 42);
    assert.match(rSwapBlocked.stdout, new RegExp(`HAKIMI_REMOTE_DARWIN_DESKTOP_NO_SWAP:${livePid}`));
    assert.equal(fs.existsSync(path.join(homeDir, `stopped_${livePid}`)), false);

    const parsedErr = sshMod.parseRemoteAccountSwitchError(
      new Error(`UNKNOWN: HAKIMI_REMOTE_DARWIN_DESKTOP_NO_SWAP:${livePid}`)
    );
    assert.equal(parsedErr.code, 'REMOTE_DARWIN_DESKTOP_NO_SWAP');
    assert.equal(parsedErr.recoverableReattach, true);
    assert.match(parsedErr.message, /桌面版 哈基米\.app/);

    // 4. Headless Mach-O fallback when no live desktop hub is running
    fakeHubProc.kill('SIGKILL');
    fakeHubProc = null;
    fs.rmSync(liveHubPath, { force: true });

    const rFallback = spawnSync('/bin/sh', ['-s'], {
      input: decorated,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: homeDir,
        HAKIMI_TEST_SKIP_HEALTHZ: '1',
        HAKIMI_DARWIN_LS_CANDIDATES: `${fakeElfBin}:${fakeLsBin}`,
      },
    });
    assert.equal(rFallback.status, 0, `Darwin headless fallback failed: stderr=${rFallback.stderr} stdout=${rFallback.stdout}`);
    const startedTxt = fs.readFileSync(path.join(homeDir, 'started.txt'), 'utf8');
    assert.match(startedTxt, new RegExp(`STARTED\\|bin=${fakeLsBin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\|mode=ssh\\|prefer=0`));
    assert.match(startedTxt, /TOKVIA=env/);
  } finally {
    if (fakeHubProc) {
      try { fakeHubProc.kill('SIGKILL'); } catch {}
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('remote Python3 read-only transcript aggregator handles TZ conversion, dedup, skip dirs, symlink loops, and CLI source', (t) => {
  const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (pyCheck.status !== 0) {
    t.skip('python3 not available in test environment');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-remote-py-agg-'));
  try {
    const agDir = path.join(tmp, '.gemini', 'antigravity');
    const cliDir = path.join(tmp, '.gemini', 'antigravity-cli');
    fs.mkdirSync(path.join(agDir, 'conversations'), { recursive: true });
    fs.mkdirSync(path.join(agDir, 'brain', 'conv-1', '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(agDir, 'brain', 'conv-2', 'steps'), { recursive: true });
    fs.mkdirSync(path.join(cliDir, 'brain', 'cli-1'), { recursive: true });

    fs.writeFileSync(path.join(agDir, 'installation_id'), 'remote-install-uuid-001\n', 'utf8');
    fs.writeFileSync(path.join(agDir, 'conversations', 'conv-1.db'), 'db-data');
    fs.writeFileSync(path.join(agDir, 'conversations', 'conv-1.db-wal'), 'wal-ignore');
    fs.writeFileSync(path.join(agDir, 'conversations', 'conv-1.db-shm'), 'shm-ignore');

    // Symlink cycle inside brain/ must not loop infinitely
    fs.symlinkSync(path.join(agDir, 'brain'), path.join(agDir, 'brain', 'self-loop'));

    // conv-1 transcript: UTC 2026-12-08T17:30:00Z -> 2026-12-09 under UTC+8 (+480 min)
    const conv1Lines = [
      JSON.stringify({ type: 'user', created_at: '2026-12-08T17:29:00Z', text: 'hello' }),
      'not-valid-json{',
      JSON.stringify({
        callId: 'dup-call-1',
        created_at: '2026-12-08T17:30:00Z',
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_tokens: 8800,
      }),
      // Duplicate callId must be ignored
      JSON.stringify({
        callId: 'dup-call-1',
        created_at: '2026-12-08T17:30:05Z',
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_tokens: 8800,
      }),
      // Nested chatModel.usage format on 2026-12-07 UTC+8
      JSON.stringify({
        created_at: '2026-12-07T04:00:00Z',
        step_index: 5,
        chatModel: {
          usage: {
            responseId: 'resp-nested-1',
            inputTokens: 500,
            outputTokens: 100,
            cacheReadTokens: 400,
          },
        },
      }),
    ].join('\n');
    fs.writeFileSync(path.join(agDir, 'brain', 'conv-1', '.system_generated', 'logs', 'transcript.jsonl'), conv1Lines, 'utf8');

    // File inside skipped `steps/` dir must be ignored
    fs.writeFileSync(
      path.join(agDir, 'brain', 'conv-2', 'steps', 'transcript.jsonl'),
      JSON.stringify({ created_at: '2026-12-09T01:00:00Z', input_tokens: 999999, output_tokens: 1, cache_read_tokens: 0 }),
      'utf8'
    );

    // Remote CLI transcript
    fs.writeFileSync(
      path.join(cliDir, 'brain', 'cli-1', 'transcript.jsonl'),
      JSON.stringify({ created_at: '2026-12-08T18:00:00Z', input_tokens: 300, output_tokens: 50, cache_read_tokens: 150 }),
      'utf8'
    );

    const run = spawnSync('python3', ['-W', 'error::DeprecationWarning', '-', '--tz-offset-min', '480', '--home', tmp], {
      input: sshMod.getRemoteTokenUsagePythonSource(),
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, `remote aggregator python failed: ${run.stderr}`);

    // Parser must tolerate noisy banner lines before the sentinel
    const parsed = sshMod.parseRemoteTokenUsageOutput(`Welcome banner\n${run.stdout}`);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.installationId, 'remote-install-uuid-001');
    assert.equal(parsed.data.desktop.conversationsCount, 1);
    assert.equal(parsed.data.desktop.transcriptsCount, 1);
    assert.deepEqual(parsed.data.desktop.dailyMap['2026-12-09'], {
      total: 10000,
      input: 1000,
      output: 200,
      cache: 8800,
      steps: 1,
    });
    assert.deepEqual(parsed.data.desktop.dailyMap['2026-12-07'], {
      total: 1000,
      input: 500,
      output: 100,
      cache: 400,
      steps: 1,
    });
    assert.equal(parsed.data.cli.transcriptsCount, 1);
    assert.deepEqual(parsed.data.cli.dailyMap['2026-12-09'], {
      total: 500,
      input: 300,
      output: 50,
      cache: 150,
      steps: 1,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildRemoteTokenSyncSshArgs guards option injection and syncRemoteHostTokenUsage handles caching, coalescing, and errors', async () => {
  const { EventEmitter } = require('events');
  sshMod.resetRemoteTokenSyncStateForTest();

  // 1. Option injection / whitespace targets / relative configFile rejected
  assert.equal(sshMod.buildRemoteTokenSyncSshArgs({ destination: '-oProxyCommand=id' }).ok, false);
  assert.equal(sshMod.buildRemoteTokenSyncSshArgs({ destination: 'ssh://-oProxyCommand=id' }).ok, false);
  assert.equal(sshMod.buildRemoteTokenSyncSshArgs({ destination: 'bad host' }).ok, false);
  assert.equal(sshMod.buildRemoteTokenSyncSshArgs({ destination: '' }).ok, false);
  assert.equal(sshMod.buildRemoteTokenSyncSshArgs({ destination: 'devbox-sg', configFile: 'relative/.ssh/config' }).ok, false);

  // Destination parsing: port split, IPv6 brackets stripped, ssh:// URL, and official toSshTarget delegation
  const builtPort = sshMod.buildRemoteTokenSyncSshArgs({ destination: 'alice@devbox.internal:2222' }, { tzOffsetMin: 480 });
  assert.equal(builtPort.ok, true);
  assert.equal(builtPort.target, 'alice@devbox.internal');
  assert.equal(builtPort.port, 2222);
  assert.equal(builtPort.args[builtPort.args.indexOf('-p') + 1], '2222');
  assert.equal(builtPort.args[builtPort.args.indexOf('--') + 1], 'alice@devbox.internal');

  const builtIpv6 = sshMod.buildRemoteTokenSyncSshArgs({ destination: 'bob@[::1]:2200' }, { tzOffsetMin: 480 });
  assert.equal(builtIpv6.ok, true);
  assert.equal(builtIpv6.target, 'bob@::1');
  assert.equal(builtIpv6.port, 2200);
  assert.equal(builtIpv6.args[builtIpv6.args.indexOf('-p') + 1], '2200');
  assert.equal(builtIpv6.args[builtIpv6.args.indexOf('--') + 1], 'bob@::1');

  const builtUrl = sshMod.buildRemoteTokenSyncSshArgs({ destination: 'ssh://carol@[2001:db8::1]:2222/' }, { tzOffsetMin: 480 });
  assert.equal(builtUrl.ok, true);
  assert.equal(builtUrl.target, 'carol@2001:db8::1');
  assert.equal(builtUrl.port, 2222);

  const builtOfficial = sshMod.buildRemoteTokenSyncSshArgs(
    { destination: 'raw-entry-dest', label: 'Human Label (Not Host)' },
    {
      tzOffsetMin: 480,
      sshDestination: {
        toSshTarget(dest) {
          assert.equal(dest, 'raw-entry-dest');
          return { options: ['-p', '2202'], destination: 'official@host.example' };
        },
      },
    }
  );
  assert.equal(builtOfficial.ok, true);
  assert.equal(builtOfficial.target, 'official@host.example');
  assert.equal(builtOfficial.port, 2202);
  assert.equal(builtOfficial.args[builtOfficial.args.indexOf('-p') + 1], '2202');
  assert.equal(builtOfficial.args[builtOfficial.args.indexOf('--') + 1], 'official@host.example');

  const built = sshMod.buildRemoteTokenSyncSshArgs(
    { destination: 'devbox-sg', label: 'My Friendly Label', configFile: '/Users/dev/.ssh/config' },
    { tzOffsetMin: 480 }
  );
  assert.equal(built.ok, true);
  assert.ok(built.args.includes('BatchMode=yes'));
  assert.ok(built.args.includes('ClearAllForwardings=yes'));
  assert.ok(built.args.includes('ForwardAgent=no'));
  assert.ok(built.args.includes('ForwardX11=no'));
  assert.ok(built.args.includes('ForwardX11Trusted=no'));
  assert.ok(built.args.includes('RemoteCommand=none'));
  assert.ok(built.args.includes('ControlMaster=no'));
  assert.ok(built.args.includes('ControlPersist=no'));
  assert.equal(built.args[built.args.indexOf('-F') + 1], '/Users/dev/.ssh/config');
  assert.equal(built.args[built.args.indexOf('--') + 1], 'devbox-sg');
  assert.match(built.args[built.args.length - 1], /\/opt\/homebrew\/bin\/python3/);
  assert.match(built.args[built.args.length - 1], /\/usr\/local\/bin\/python3/);
  assert.match(built.args[built.args.length - 1], /<\/dev\/null/);

  // 2. Mocked spawn: loginShellEnv + connection env + ANTIGRAVITY_SSH_BIN, coalescing, TTL, backoff, detail, and disconnect/reconnect race safety
  const hostId = 'ssh-sync-host-1';
  const entry = {
    hostId,
    destination: 'alice@devbox-sg:2222',
    label: 'Friendly SG Box',
    configFile: '/Users/dev/.ssh/config',
    connection: {
      opts: {
        env: {
          SSH_AUTH_SOCK: '/tmp/1password-agent.sock',
          ANTIGRAVITY_SSH_BIN: '/opt/homebrew/bin/ssh',
          SSH_ASKPASS: '/bin/ask-conn',
        },
      },
    },
  };
  const mockManager = {
    inputs: {
      loginShellEnv: async () => ({
        PATH: '/opt/homebrew/bin:/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/shell-agent.sock',
      }),
    },
  };
  const sshSession = {
    url: 'https://127.0.0.1:22499/',
    discovery: { pid: 9991, lsVersion: '2.38.0', csrfToken: 'tok-sync' },
  };
  const recorded = sshMod.recordRemoteSession(entry, sshSession, mockManager);
  assert.equal(recorded.destination, 'alice@devbox-sg:2222');

  let spawnCount = 0;
  let lastSpawnBin = null;
  let lastSpawnArgs = null;
  let lastSpawnOpts = null;
  let nextMockBehavior = 'ok';
  let heldChild = null;
  let heldChildKills = [];
  const mockSpawn = (bin, args, spawnOpts) => {
    spawnCount++;
    lastSpawnBin = bin;
    lastSpawnArgs = args;
    lastSpawnOpts = spawnOpts;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    const kills = [];
    child.kill = (sig) => { kills.push(sig); };
    child.stdin.end = () => {
      if (nextMockBehavior === 'hold') {
        heldChild = child;
        heldChildKills = kills;
        return;
      }
      setTimeout(() => {
        if (nextMockBehavior === 'ok') {
          const payload = {
            ok: true,
            schemaVersion: '1.0.0',
            hostname: 'devbox-sg',
            installationId: 'remote-inst-1',
            desktop: { conversationsCount: 3, transcriptsCount: 3, dailyMap: { '2026-12-09': { total: 50000, input: 10000, output: 5000, cache: 35000, steps: 4 } } },
            cli: { dirExists: false, conversationsCount: 0, transcriptsCount: 0, dailyMap: {} },
          };
          child.stdout.emit('data', Buffer.from(`HAKIMI_REMOTE_TOKEN_JSON:${JSON.stringify(payload)}\n`));
          child.emit('close', 0);
        } else if (nextMockBehavior === 'auth') {
          child.stderr.emit('data', Buffer.from('Host key verification failed.\n'));
          child.emit('close', 255);
        } else if (nextMockBehavior === 'py127') {
          child.emit('close', 127);
        }
      }, 15);
    };
    return child;
  };

  try {
    const baseNow = 1796800000000;
    const [r1, r2] = await Promise.all([
      sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: baseNow }),
      sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: baseNow }),
    ]);
    assert.equal(spawnCount, 1, 'concurrent syncs for the same host must coalesce even across async loginShellEnv');
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(lastSpawnBin, '/opt/homebrew/bin/ssh', 'ANTIGRAVITY_SSH_BIN must be respected');
    assert.equal(lastSpawnArgs[lastSpawnArgs.indexOf('-p') + 1], '2222');
    assert.equal(lastSpawnArgs[lastSpawnArgs.indexOf('--') + 1], 'alice@devbox-sg');
    assert.equal(lastSpawnOpts.env.PATH, '/opt/homebrew/bin:/usr/bin:/bin', 'loginShellEnv PATH must be merged');
    assert.equal(lastSpawnOpts.env.SSH_AUTH_SOCK, '/tmp/1password-agent.sock', 'connection env overrides loginShellEnv');
    assert.equal(lastSpawnOpts.env.SSH_ASKPASS, undefined, 'SSH_ASKPASS must be stripped');
    assert.equal(lastSpawnOpts.env.SSH_ASKPASS_REQUIRE, 'never');

    // Within TTL -> skipped without spawning
    const rFresh = await sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: baseNow + 5000 });
    assert.equal(rFresh.ok, true);
    assert.equal(rFresh.skipped, true);
    assert.equal(spawnCount, 1);

    // Forced after 20s -> triggers fresh sync
    nextMockBehavior = 'py127';
    const rPy = await sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: baseNow + 20000, force: true });
    assert.equal(rPy.ok, false);
    assert.equal(rPy.code, 'PYTHON3_MISSING');
    assert.equal(spawnCount, 2);

    // Auth failure preserves sanitized stderr detail and applies backoff on non-forced retries
    nextMockBehavior = 'auth';
    const rAuth = await sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: baseNow + 40000, force: true });
    assert.equal(rAuth.ok, false);
    assert.equal(rAuth.code, 'AUTH_REQUIRED');
    assert.match(rAuth.detail || '', /Host key verification failed/);
    assert.equal(spawnCount, 3);

    const rBackoff = await sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: baseNow + 100000, force: false });
    assert.equal(rBackoff.ok, false);
    assert.equal(rBackoff.skipped, true);
    assert.equal(rBackoff.code, 'AUTH_REQUIRED');
    assert.match(rBackoff.detail || '', /Host key verification failed/);
    assert.equal(spawnCount, 3, 'non-forced sync inside failure backoff must not re-spawn ssh');

    // Reconnecting clears failure backoff immediately
    sshMod.recordRemoteSession(entry, sshSession, mockManager);
    nextMockBehavior = 'ok';
    const rAfterReconnect = await sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: baseNow + 100001, force: false });
    assert.equal(rAfterReconnect.ok, true);
    assert.equal(spawnCount, 4);

    // Disconnect race: in-flight SSH child is killed and late exit must NOT pollute session state
    nextMockBehavior = 'hold';
    const heldPromise = sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: baseNow + 120000, force: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(heldChild, 'expected in-flight ssh child');
    assert.equal(sshMod.getRemoteTokenSyncState(hostId)?.inFlight, true);
    sshMod.forgetRemoteSession(hostId);
    assert.ok(heldChildKills.includes('SIGTERM'), 'forgetRemoteSession must terminate in-flight ssh child');
    // Simulate late error close after session already reconnected
    sshMod.recordRemoteSession(entry, sshSession, mockManager);
    heldChild.stderr.emit('data', Buffer.from('Permission denied (publickey).\n'));
    heldChild.emit('close', 255);
    const heldRes = await heldPromise;
    assert.equal(heldRes.ok, false);
    assert.equal(heldRes.cancelled, true);
    assert.equal(heldRes.code, 'SESSION_CHANGED');
    assert.equal(sshMod.getRemoteTokenSyncState(hostId), null, 'stale child exit must not pollute new session sync state');
  } finally {
    sshMod.forgetRemoteSession(hostId);
    sshMod.resetRemoteTokenSyncStateForTest();
  }
});

test('meter-collector persists remote SSH token usage without double-counting, deduplicates installationId, and isolates local quota cycles', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ssh-tok-agg-'));
  const agDir = path.join(tmp, 'ag');
  const cliDir = path.join(tmp, 'cli');
  const convDir = path.join(agDir, 'brain', 'local-conv-1', '.system_generated', 'logs');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(cliDir, { recursive: true });

  try {
    fs.writeFileSync(path.join(agDir, 'installation_id'), 'local-mac-install-id', 'utf8');
    const todayKey = collector.formatLocalDateKey(new Date());
    const localIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(convDir, 'transcript.jsonl'),
      JSON.stringify({
        callId: 'local-call-1',
        created_at: localIso,
        model: 'gemini-4-neon',
        input_tokens: 1000,
        output_tokens: 500,
        cache_read_tokens: 500,
      }) + '\n',
      'utf8'
    );

    // 1. Upsert remote host A + alias A2 with same installationId (A2 newer -> dedup) + localhost same installationId (skipped)
    const upA1 = collector.upsertRemoteHostTokenUsage({
      hostId: 'host-a-old',
      label: 'devbox-old-alias',
      installationId: 'remote-devbox-id',
      syncedAt: '2026-12-08T10:00:00.000Z',
      desktop: { conversationsCount: 2, transcriptsCount: 2, dailyMap: { [todayKey]: { total: 5000, input: 1000, output: 1000, cache: 3000, steps: 2 } } },
    }, agDir);
    assert.equal(upA1.ok, true);

    const upA2 = collector.upsertRemoteHostTokenUsage({
      hostId: 'host-a-new',
      label: 'devbox-sg',
      hostname: 'devbox-sg.internal',
      installationId: 'remote-devbox-id',
      syncedAt: '2026-12-09T08:00:00.000Z',
      desktop: { conversationsCount: 10, transcriptsCount: 10, earliestDate: '2026-11-20', dailyMap: { [todayKey]: { total: 100000, input: 20000, output: 10000, cache: 70000, steps: 20 } } },
      cli: { conversationsCount: 0, transcriptsCount: 2, dailyMap: { [todayKey]: { total: 5000, input: 2000, output: 1000, cache: 2000, steps: 3 } } },
    }, agDir);
    assert.equal(upA2.ok, true);

    const upSelf = collector.upsertRemoteHostTokenUsage({
      hostId: 'host-self',
      label: 'localhost',
      installationId: 'local-mac-install-id',
      syncedAt: '2026-12-09T08:05:00.000Z',
      desktop: { conversationsCount: 99, transcriptsCount: 99, dailyMap: { [todayKey]: { total: 888888, input: 888888, output: 0, cache: 0, steps: 9 } } },
    }, agDir);
    assert.equal(upSelf.ok, true);

    // 2. First collection merges local (2,000) + remote deduped (105,000) = 107,000
    const h1 = await collector.collectTokenHistoryAsync({ agDir, agCliDir: cliDir, force: true, userStatus: null });
    assert.equal(h1.summary.grandTotalTokens, 107000);
    assert.equal(h1.summary.todayTokens, 107000);
    assert.equal(h1.summary.totalConversations, 13); // 1 local + 12 remote (10 desktop + 2 cli)
    assert.equal(h1.firstUseDate, '2026-11-20');
    assert.equal(h1.dailyMapBySource.desktop[todayKey].total, 2000);
    assert.equal(h1.dailyMapBySource.ssh[todayKey].total, 105000);
    assert.deepEqual(h1.dailyMapBySource.legacyUnallocated, {});
    assert.equal(h1.sources.ssh.hostsCount, 1, 'self-host must be skipped and same installationId aliases deduplicated');
    assert.equal(h1.sources.ssh.hosts[0].label, 'devbox-sg');

    // 3. Second collection must NOT double-count SSH via v1 archive legacyUnallocated
    const v1Saved = JSON.parse(fs.readFileSync(path.join(agDir, 'token_usage_archive_v1.json'), 'utf8'));
    assert.equal(v1Saved.dailyMap[todayKey].total, 2000, 'v1 archive must remain local-only');
    assert.equal(v1Saved.maxConversations, 1, 'v1 maxConversations must remain local-only');

    const h2 = await collector.collectTokenHistoryAsync({ agDir, agCliDir: cliDir, force: true, userStatus: null });
    assert.equal(h2.summary.grandTotalTokens, 107000, 'repeated scan must never double-count remote SSH tokens');
    assert.equal(h2.summary.totalConversations, 13, 'repeated scan must never double-count remote SSH conversations');
    assert.deepEqual(h2.dailyMapBySource.legacyUnallocated, {});

    // 4. Pricing ledger stays strictly local (zero remote calls written from remote_token_usage_v1.json)
    const ledger = collector.loadPricingLedger(agDir);
    assert.deepEqual(Object.keys(ledger.calls), ['local-call-1']);

    // 5. Corrupted remote_token_usage_v1.json without backup must NOT be overwritten
    const corruptDir = path.join(tmp, 'corrupt-ag');
    fs.mkdirSync(corruptDir, { recursive: true });
    const corruptPath = path.join(corruptDir, 'remote_token_usage_v1.json');
    fs.writeFileSync(corruptPath, '{corrupted json', 'utf8');
    const corruptLoaded = collector.loadRemoteTokenUsageStore(corruptDir);
    assert.equal(corruptLoaded.__corrupted, true);
    const corruptUp = collector.upsertRemoteHostTokenUsage({
      hostId: 'host-corrupt',
      label: 'devbox',
      desktop: { dailyMap: { [todayKey]: { total: 100, input: 100, output: 0, cache: 0, steps: 1 } } },
    }, corruptDir);
    assert.equal(corruptUp.ok, false);
    assert.equal(corruptUp.code, 'STORE_CORRUPTED');
    assert.equal(fs.readFileSync(corruptPath, 'utf8'), '{corrupted json', 'corrupted file must remain intact');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('meter-main handleTokenHistory syncs remote SSH tokens and renderer switches SSH source tab cleanly', async () => {
  const vm = require('vm');
  const meterMain = require(path.join(ROOT, 'payload', 'dist', 'meter-main.js'));
  const meterCore = require(path.join(ROOT, 'payload', 'dist', 'meter-core.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ssh-main-ui-'));
  const agDir = path.join(tmp, 'ag');
  const cliDir = path.join(tmp, 'cli');
  const localLogDir = path.join(agDir, 'brain', 'local-1', '.system_generated', 'logs');
  fs.mkdirSync(localLogDir, { recursive: true });
  fs.mkdirSync(cliDir, { recursive: true });

  try {
    const todayKey = collector.formatLocalDateKey(new Date());
    fs.writeFileSync(
      path.join(localLogDir, 'transcript.jsonl'),
      JSON.stringify({
        callId: 'local-main-1',
        created_at: new Date().toISOString(),
        input_tokens: 2000,
        output_tokens: 1000,
        cache_read_tokens: 7000,
      }) + '\n',
      'utf8'
    );

    collector.resetRemoteTokenSyncCollectorStateForTest();
    let releaseDeferredSync = null;
    const deferredSyncPromise = new Promise((resolve) => {
      releaseDeferredSync = resolve;
    });
    let syncInvocationCount = 0;

    const commonDeps = {
      isLocalMainFrameSender: () => new URL('https://127.0.0.1:22401/'),
      getRemoteBackendForSender: () => ({ kind: 'ssh', hostId: 'ssh-devbox', label: 'devbox-sg' }),
      getRemoteSession: () => ({ hostId: 'ssh-devbox', destination: 'devbox-sg', label: 'devbox-sg', origin: 'https://127.0.0.1:22401', csrfToken: 'tok-ssh' }),
      createRemoteSessionRequester: () => ({
        call: async (method) => {
          if (method === 'GetUserStatus') {
            return {
              userStatus: {
                email: 'dev@example.com',
                userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
                cascadeModelConfigData: {
                  clientModelConfigs: [{ label: 'Gemini 4', modelOrAlias: { model: 'MODEL_GEMINI_4' }, maxTokens: 1000000 }],
                },
              },
            };
          }
          return {};
        },
      }),
      syncRemoteHostTokenUsage: async () => {
        syncInvocationCount++;
        return deferredSyncPromise;
      },
      getRemoteTokenSyncState: () => null,
      collectorOptions: { agDir, agCliDir: cliDir },
    };

    // Stale-while-revalidate: handleTokenHistory must return IMMEDIATELY without awaiting slow SSH sync
    const firstRes = await meterMain.handleTokenHistory({ sender: { id: 1 } }, true, commonDeps);
    assert.equal(firstRes.ok, true);
    assert.equal(syncInvocationCount, 1, 'background SSH sync must have been triggered');
    assert.equal(firstRes.data.remoteTokenSync.syncing, true, 'immediate response must report background syncing');
    assert.equal(firstRes.data.cascadeModelConfigs.length, 1, 'remote cascadeModelConfigs must not be blocked by slow SSH');
    assert.equal(firstRes.data.planStatus.email, 'dev@example.com', 'remote planStatus must not be blocked by slow SSH');
    assert.equal(firstRes.data.summary.grandTotalTokens, 10000, 'before SSH sync settles, local tokens return immediately');

    // Now resolve the slow background SSH sync and wait for persistence
    releaseDeferredSync({
      ok: true,
      hostId: 'ssh-devbox',
      label: 'devbox-sg',
      syncedAt: new Date().toISOString(),
      data: {
        hostname: 'devbox-sg',
        installationId: 'remote-uuid-sg',
        desktop: {
          conversationsCount: 15,
          transcriptsCount: 15,
          earliestDate: '2026-11-18',
          dailyMap: { [todayKey]: { total: 500000, input: 100000, output: 50000, cache: 350000, steps: 25 } },
        },
        cli: { dirExists: false, conversationsCount: 0, transcriptsCount: 0, dailyMap: {} },
      },
    });
    await collector.waitForRemoteTokenSyncsForTest();

    // Next non-forced read returns freshly persisted SSH totals without re-blocking
    const res = await meterMain.handleTokenHistory(
      { sender: { id: 1 } },
      false,
      {
        ...commonDeps,
        syncRemoteHostTokenUsage: async () => ({ ok: true, skipped: true, reason: 'fresh', hostId: 'ssh-devbox', label: 'devbox-sg' }),
      }
    );
    await collector.waitForRemoteTokenSyncsForTest();

    assert.equal(res.ok, true);
    assert.equal(res.data.summary.grandTotalTokens, 510000);
    assert.equal(res.data.dailyMapBySource.desktop[todayKey].total, 10000);
    assert.equal(res.data.dailyMapBySource.ssh[todayKey].total, 500000);
    assert.equal(res.data.remoteTokenSync.ok, true);
    assert.equal(res.data.remoteTokenSync.syncing, false);
    assert.equal(res.data.sources.ssh.hostsCount, 1);

    // normalizeTokenHistoryPayload isolates sources cleanly
    const normSsh = meterCore.normalizeTokenHistoryPayload(res.data, { source: 'ssh', todayStr: todayKey });
    assert.equal(normSsh.summary.grandTotalTokens, 500000);
    assert.equal(normSsh.summary.totalConversations, 15);
    const normEmptySsh = meterCore.normalizeTokenHistoryPayload(
      { dailyMap: { [todayKey]: { total: 10000 } }, dailyMapBySource: { all: { [todayKey]: { total: 10000 } }, desktop: { [todayKey]: { total: 10000 } }, cli: {} } },
      { source: 'ssh', todayStr: todayKey }
    );
    assert.equal(normEmptySsh.summary.grandTotalTokens, 0, 'missing ssh source map must not fall back to all');

    // Renderer VM check: SSH tab visibility, title switch, status badge, and source tab filtering
    const byId = new Map();
    const makeNode = (tag, id = '') => {
      const attrs = new Map();
      const children = [];
      const node = {
        nodeType: 1,
        tagName: String(tag || 'DIV').toUpperCase(),
        id,
        hidden: id === 'panel' || id === 'panel-tokens' || id === 'overflow-menu' || id === 'color-picker-popover' || id === 'src-tab-ssh' || id === 'ssh-token-sync-status',
        disabled: false,
        textContent: '',
        title: '',
        value: '',
        className: '',
        style: { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; }, getPropertyValue(k) { return this[k] || ''; } },
        children,
        childNodes: children,
        parentElement: null,
        get isConnected() { return true; },
        classList: {
          add(c) { const s = new Set(String(node.className || '').split(/\s+/).filter(Boolean)); s.add(c); node.className = [...s].join(' '); },
          remove(c) { node.className = String(node.className || '').split(/\s+/).filter((x) => x && x !== c).join(' '); },
          toggle(c, f) { if (f) this.add(c); else this.remove(c); },
          contains(c) { return String(node.className || '').split(/\s+/).includes(c); },
        },
        getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        removeAttribute(k) { attrs.delete(k); },
        hasAttribute(k) { return attrs.has(k); },
        addEventListener() {},
        removeEventListener() {},
        appendChild(ch) { ch.parentElement = node; children.push(ch); return ch; },
        replaceChildren(...items) { children.length = 0; for (const it of items) if (it && typeof it === 'object') children.push(it); },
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
    const sandbox = {
      location: { protocol: 'https:', hostname: '127.0.0.1', pathname: '/' },
      document: {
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
      },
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
      Date, Math, Map, Set, Array, Object, String, Number, Boolean, RegExp, Promise, JSON, console,
      contextMeterAPI: {
        getSettings: async () => ({ ok: true, uiPreferences: {} }),
        getTokenHistory: async () => res,
      },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;

    const coreSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-core.js'), 'utf8');
    const rendererSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');
    vm.runInNewContext(`${coreSrc}\n${rendererSrc}`, sandbox, { filename: 'ssh-token-ui-test.js' });
    await new Promise((r) => setImmediate(r));

    const api = sandbox.__AGContextMeter;
    assert.equal(byId.get('src-tab-ssh').hidden, false, 'SSH source tab should appear when synced SSH hosts exist');
    assert.equal(byId.get('panel-tokens-title').textContent, '已记录用量');
    assert.equal(byId.get('ssh-token-sync-status').hidden, false);
    assert.match(byId.get('ssh-token-sync-text').textContent, /devbox-sg/);
    assert.equal(byId.get('t-total-val').textContent, '510.0K');

    api.switchTokenSourceForTest('ssh');
    assert.equal(byId.get('t-total-val').textContent, '500.0K');
    assert.match(byId.get('t-today-sub').textContent, /15/);

    api.switchTokenSourceForTest('desktop');
    assert.equal(byId.get('t-total-val').textContent, '10.0K');

    // CSS guards: [hidden] overrides and ellipsis on #ssh-token-sync-text
    const cssSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'styles.css'), 'utf8');
    assert.match(cssSrc, /\.ssh-token-sync-status\[hidden\]\{display:none!important\}/);
    assert.match(cssSrc, /\.switch-pill-btn\[hidden\]\{display:none!important\}/);
    assert.match(cssSrc, /#ssh-token-sync-text\{[^}]*text-overflow:ellipsis/);

    // Panel language switch must preserve rawPayload and keep #ssh-token-sync-status visible
    await api.setPanelLanguage('en', { persist: false });
    assert.equal(byId.get('ssh-token-sync-status').hidden, false, 'language switch must not hide #ssh-token-sync-status');
    assert.match(byId.get('ssh-token-sync-text').textContent, /Synced/);
    assert.equal(byId.get('panel-tokens-title').textContent, 'Recorded Usage');
    await api.setPanelLanguage('zh-CN', { persist: false });
    assert.equal(byId.get('ssh-token-sync-status').hidden, false);

    // Warning state when SSH sync fails with AUTH_REQUIRED + diagnostic stderr tooltip
    api.setTokenHistoryForTest({
      ...res.data,
      remoteTokenSync: {
        ok: false,
        syncing: false,
        hostId: 'ssh-devbox',
        label: 'devbox-sg',
        code: 'AUTH_REQUIRED',
        error: 'BatchMode 认证失败',
        detail: 'Host key verification failed.',
      },
    });
    assert.equal(byId.get('ssh-token-sync-status').hidden, false);
    assert.equal(byId.get('ssh-token-sync-status').classList.contains('is-warn'), true);
    assert.match(byId.get('ssh-token-sync-text').textContent, /免密/);
    assert.match(byId.get('ssh-token-sync-status').title, /Host key verification failed/);

    api.dispose();
    collector.resetRemoteTokenSyncCollectorStateForTest();

    // Warm-cache (<60s, no options.agDir override): skipped TTL/backoff sync must NEVER falsely report syncing: true
    const prevAgDirEnv = process.env.AG_DIR;
    const prevAgCliDirEnv = process.env.AG_CLI_DIR;
    try {
      process.env.AG_DIR = agDir;
      process.env.AG_CLI_DIR = cliDir;
      collector.invalidateLocalAccountCaches();
      collector.invalidateRemoteAccountCaches('ssh-warm-host');

      const warmAuthErr = {
        ok: false,
        skipped: true,
        hostId: 'ssh-warm-host',
        label: 'warm-box',
        code: 'AUTH_REQUIRED',
        error: 'SSH 远端用量同步需免密密钥或已复用连接（BatchMode 认证失败）',
        detail: 'Permission denied (publickey).',
      };
      const warmAuthState = {
        hostId: 'ssh-warm-host',
        label: 'warm-box',
        inFlight: false,
        lastSuccessAt: 0,
        syncedAt: null,
        lastErrorAt: Date.now(),
        lastErrorCode: 'AUTH_REQUIRED',
        lastError: warmAuthErr.error,
        lastErrorDetail: warmAuthErr.detail,
      };
      const warmDeps = {
        ...commonDeps,
        getRemoteBackendForSender: () => ({ kind: 'ssh', hostId: 'ssh-warm-host', label: 'warm-box' }),
        getRemoteSession: () => ({ hostId: 'ssh-warm-host', label: 'warm-box', origin: 'https://127.0.0.1:22443', csrfToken: 'tok-warm' }),
        syncRemoteHostTokenUsage: async () => warmAuthErr,
        getRemoteTokenSyncState: () => warmAuthState,
        collectorOptions: {},
      };

      // Prime both local cachedTokenHistory and remoteHostUserStatusCache
      const warmPrime = await meterMain.handleTokenHistory({ sender: { id: 1 } }, false, warmDeps);
      assert.equal(warmPrime.ok, true);
      assert.equal(warmPrime.data.remoteTokenSync.syncing, false, 'skipped backoff sync must not report syncing on cold prime');
      assert.equal(warmPrime.data.remoteTokenSync.ok, false);
      assert.equal(warmPrime.data.remoteTokenSync.code, 'AUTH_REQUIRED');

      // Second call hits both 60s memory caches synchronously; must still surface AUTH_REQUIRED rather than syncing: true
      const warmHit = await meterMain.handleTokenHistory({ sender: { id: 1 } }, false, warmDeps);
      assert.equal(warmHit.ok, true);
      assert.equal(warmHit.data.remoteTokenSync.syncing, false, 'warm-cache call must not race into false syncing: true');
      assert.equal(warmHit.data.remoteTokenSync.ok, false);
      assert.equal(warmHit.data.remoteTokenSync.code, 'AUTH_REQUIRED');
      assert.equal(warmHit.data.remoteTokenSync.detail, 'Permission denied (publickey).');
    } finally {
      if (prevAgDirEnv === undefined) delete process.env.AG_DIR;
      else process.env.AG_DIR = prevAgDirEnv;
      if (prevAgCliDirEnv === undefined) delete process.env.AG_CLI_DIR;
      else process.env.AG_CLI_DIR = prevAgCliDirEnv;
      collector.invalidateLocalAccountCaches();
      collector.invalidateRemoteAccountCaches('ssh-warm-host');
      collector.resetRemoteTokenSyncCollectorStateForTest();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('handleSessionMetadata routes local and SSH polling via main-process sessionInfo and renderer polls without localStorage CSRF', async () => {
  const vm = require('vm');
  const meterMain = require(path.join(ROOT, 'payload', 'dist', 'meter-main.js'));
  const validCascadeId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const allowLocal = () => new URL('https://127.0.0.1:44444/');
  const denyFrame = () => null;

  // 1. Non-local frame rejected
  await assert.rejects(
    () => meterMain.handleSessionMetadata({ sender: { id: 1 } }, { cascadeId: validCascadeId }, { isLocalMainFrameSender: denyFrame }),
    /仅允许本机主聊天窗口/
  );

  // 2. Invalid cascadeId rejected
  const badIdRes = await meterMain.handleSessionMetadata(
    { sender: { id: 1 } },
    { cascadeId: 'not-a-uuid' },
    { isLocalMainFrameSender: allowLocal, getRemoteBackendForSender: () => null }
  );
  assert.equal(badIdRes.ok, false);
  assert.equal(badIdRes.code, 'INVALID_CASCADE_ID');

  // 3. SSH remote without ready csrfToken returns REMOTE_SESSION_NOT_READY
  const notReadyRes = await meterMain.handleSessionMetadata(
    { sender: { id: 2 } },
    { cascadeId: validCascadeId },
    {
      isLocalMainFrameSender: allowLocal,
      getRemoteBackendForSender: () => ({ kind: 'ssh', hostId: 'ssh-box-1', label: 'box-1' }),
      getRemoteSession: () => null,
    }
  );
  assert.equal(notReadyRes.ok, false);
  assert.equal(notReadyRes.code, 'REMOTE_SESSION_NOT_READY');

  // 4. SSH remote routes via createRemoteSessionRequester using authoritative main-process sessionInfo
  let sshRpcCall = null;
  const sshOkRes = await meterMain.handleSessionMetadata(
    { sender: { id: 2 } },
    { cascadeId: validCascadeId, generatorMetadataOffset: 4.9 },
    {
      isLocalMainFrameSender: allowLocal,
      getRemoteBackendForSender: () => ({ kind: 'ssh', hostId: 'ssh-box-1', label: 'box-1' }),
      getRemoteSession: () => ({ hostId: 'ssh-box-1', origin: 'https://127.0.0.1:22443', csrfToken: 'ssh-csrf-authoritative' }),
      createRemoteSessionRequester: (_sender, sess, origin) => ({
        call: async (method, body) => {
          sshRpcCall = { sess, origin, method, body };
          return { generatorMetadata: [{ stepIndices: [1] }] };
        },
      }),
    }
  );
  assert.equal(sshOkRes.ok, true);
  assert.equal(sshOkRes.scope, 'ssh');
  assert.equal(sshOkRes.hostId, 'ssh-box-1');
  assert.equal(sshRpcCall.method, 'GetCascadeTrajectoryGeneratorMetadata');
  assert.equal(sshRpcCall.sess.csrfToken, 'ssh-csrf-authoritative');
  assert.deepEqual(sshRpcCall.body, {
    cascadeId: validCascadeId,
    generatorMetadataOffset: 4,
    includeMessages: false,
  });

  // 5. Local window routes via local-api connect()
  let localRpcCall = null;
  const localOkRes = await meterMain.handleSessionMetadata(
    { sender: { id: 3 } },
    { cascadeId: validCascadeId, generatorMetadataOffset: -5 },
    {
      isLocalMainFrameSender: allowLocal,
      getRemoteBackendForSender: () => null,
      connectLocalApi: async () => ({
        call: async (method, body) => {
          localRpcCall = { method, body };
          return { generatorMetadata: [] };
        },
      }),
    }
  );
  assert.equal(localOkRes.ok, true);
  assert.equal(localOkRes.scope, 'local');
  assert.deepEqual(localRpcCall.body, {
    cascadeId: validCascadeId,
    generatorMetadataOffset: 0,
    includeMessages: false,
  });

  // 6. Renderer VM on SSH window with empty localStorage CSRF + no __APP_CONFIG__ polls via getSessionMetadata & records ssh calls
  const byId = new Map();
  const makeNode = (tag, id = '') => {
    const attrs = new Map();
    const children = [];
    const node = {
      nodeType: 1,
      tagName: String(tag || 'DIV').toUpperCase(),
      id,
      hidden: id === 'panel' || id === 'panel-tokens' || id === 'overflow-menu' || id === 'color-picker-popover',
      disabled: false,
      textContent: '',
      title: '',
      value: '',
      className: '',
      style: { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; }, getPropertyValue(k) { return this[k] || ''; } },
      children,
      childNodes: children,
      parentElement: null,
      get isConnected() { return true; },
      classList: {
        add(c) { const s = new Set(String(node.className || '').split(/\s+/).filter(Boolean)); s.add(c); node.className = [...s].join(' '); },
        remove(c) { node.className = String(node.className || '').split(/\s+/).filter((x) => x && x !== c).join(' '); },
        toggle(c, f) { if (f) this.add(c); else this.remove(c); },
        contains(c) { return String(node.className || '').split(/\s+/).includes(c); },
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      addEventListener() {},
      removeEventListener() {},
      appendChild(ch) { ch.parentElement = node; children.push(ch); return ch; },
      replaceChildren(...items) { children.length = 0; for (const it of items) if (it && typeof it === 'object') children.push(it); },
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

  let ipcMetaCalls = 0;
  let fetchCalled = false;
  const recordedCalls = [];
  const intervals = [];
  const body = makeNode('BODY', 'body');
  const sandbox = {
    location: { protocol: 'https:', hostname: '127.0.0.1', pathname: `/c/${validCascadeId}` },
    __AGContextMeterRemote: { kind: 'ssh', hostId: 'ssh-box-1', label: 'box-1' },
    document: {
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
    },
    navigator: { platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem: () => {} },
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
    setInterval(fn) { intervals.push(fn); return intervals.length; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    AbortController,
    Date, Math, Map, Set, Array, Object, String, Number, Boolean, RegExp, Promise, JSON, console,
    fetch: async () => {
      fetchCalled = true;
      throw new Error('renderer fetch must not be called when IPC getSessionMetadata succeeds');
    },
    contextMeterAPI: {
      getSettings: async () => ({ ok: true, uiPreferences: {} }),
      getTokenHistory: async () => ({ ok: true, data: { dailyMap: {}, dailyMapBySource: { all: {}, desktop: {}, cli: {}, ssh: {} }, summary: {} } }),
      getSessionMetadata: async (req) => {
        ipcMetaCalls++;
        assert.equal(req.cascadeId, validCascadeId);
        return {
          ok: true,
          scope: 'ssh',
          hostId: 'ssh-box-1',
          data: {
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  model: 'gemini-4-neon-high',
                  usage: {
                    inputTokens: '12000',
                    outputTokens: '3000',
                    cacheReadTokens: '48000',
                    responseOutputTokens: '3000',
                  },
                  chatStartMetadata: {
                    contextWindowMetadata: {
                      estimatedTokensUsed: 60000,
                      maxContextTokens: 512000,
                    },
                  },
                },
              },
            ],
          },
        };
      },
      recordCalls: async (calls) => {
        recordedCalls.push(...calls);
        return { ok: true, changed: true };
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const coreSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-core.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');
  vm.runInNewContext(`${coreSrc}\n${rendererSrc}`, sandbox, { filename: 'ssh-poll-ipc-test.js' });
  // Trigger main poll tick
  for (const fn of intervals) fn();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.ok(ipcMetaCalls >= 1, 'requestPoll should invoke contextMeterAPI.getSessionMetadata');
  assert.equal(fetchCalled, false, 'renderer fetch should not be needed when IPC getSessionMetadata succeeds');
  assert.equal(recordedCalls.length, 1, 'finalized SSH call should be sent to recordCalls');
  assert.equal(recordedCalls[0].source, 'ssh');
  assert.equal(recordedCalls[0].inputTokens, 12000);
  assert.equal(recordedCalls[0].outputTokens, 3000);
  assert.equal(recordedCalls[0].cacheReadTokens, 48000);
  assert.ok(recordedCalls[0].timestamp > 0, 'SSH call without metadata timestamp should still receive a fallback timestamp');

  sandbox.__AGContextMeter.dispose();
});

test('markRemoteHostTokenDirty bypasses 180s TTL with 15s debounce and live SSH calls overlay immediately without double-counting', async () => {
  const { EventEmitter } = require('events');
  sshMod.resetRemoteTokenSyncStateForTest();

  // Part A: markRemoteHostTokenDirty + 15s debounce
  const hostId = 'ssh-dirty-host';
  sshMod.recordRemoteSession(
    { hostId, destination: 'dev@dirty-box', label: 'dirty-box' },
    { url: 'https://127.0.0.1:22498/', discovery: { pid: 8881, lsVersion: '2.38.0', csrfToken: 'tok-dirty' } }
  );

  let spawns = 0;
  let holdNext = false;
  let heldClose = null;
  const mockSpawn = () => {
    spawns++;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.kill = () => {};
    const finish = () => {
      const payload = {
        ok: true,
        schemaVersion: '1.0.0',
        hostname: 'dirty-box',
        installationId: 'dirty-inst-1',
        desktop: { conversationsCount: 1, transcriptsCount: 1, dailyMap: { '2026-12-09': { total: 10000, input: 8000, output: 2000, cache: 0, steps: 1 } } },
        cli: { dirExists: false, conversationsCount: 0, transcriptsCount: 0, dailyMap: {} },
      };
      child.stdout.emit('data', Buffer.from(`HAKIMI_REMOTE_TOKEN_JSON:${JSON.stringify(payload)}\n`));
      child.emit('close', 0);
    };
    child.stdin.end = () => {
      if (holdNext) {
        holdNext = false;
        heldClose = finish;
        return;
      }
      setTimeout(finish, 5);
    };
    return child;
  };

  try {
    const t0 = 1796900000000;
    const r0 = await sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: t0 });
    assert.equal(r0.ok, true);
    assert.equal(spawns, 1);

    // Without dirty: skipped as fresh within 180s
    const rFresh = await sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: t0 + 30000 });
    assert.equal(rFresh.skipped, true);
    assert.equal(rFresh.reason, 'fresh');
    assert.equal(spawns, 1);

    // Mark dirty at t0 + 5s -> at t0 + 10s still inside 15s debounce
    sshMod.markRemoteHostTokenDirty(hostId, t0 + 5000);
    const rCool = await sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: t0 + 10000 });
    assert.equal(rCool.skipped, true);
    assert.equal(rCool.reason, 'dirty_cooldown');
    assert.equal(spawns, 1);

    // At t0 + 16s (>= 15s since last success): bypasses 180s TTL and runs sync!
    const rDirtySync = await sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: t0 + 16000 });
    assert.equal(rDirtySync.ok, true);
    assert.notEqual(rDirtySync.skipped, true);
    assert.equal(spawns, 2);

    // Subsequent call after dirty cleared -> skipped as fresh again
    const rAfterClear = await sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: t0 + 35000 });
    assert.equal(rAfterClear.skipped, true);
    assert.equal(rAfterClear.reason, 'fresh');
    assert.equal(spawns, 2);

    // Dirty marked WHILE an in-flight sync is running must be retained after that sync finishes
    sshMod.markRemoteHostTokenDirty(hostId, t0 + 40000);
    holdNext = true;
    const inFlightP = sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: t0 + 45000 });
    await new Promise((r) => setTimeout(r, 15));
    // New turn arrives at t0 + 46s while t0 + 45s sync is in flight
    sshMod.markRemoteHostTokenDirty(hostId, t0 + 46000);
    assert.equal(typeof heldClose, 'function');
    heldClose();
    await inFlightP;
    assert.equal(spawns, 3);
    // At t0 + 61s (>= 15s after t0 + 45s), retained dirty triggers next sync without waiting 180s
    const rRetained = await sshMod.syncRemoteHostTokenUsage(hostId, { spawn: mockSpawn, now: t0 + 61000 });
    assert.equal(rRetained.ok, true);
    assert.notEqual(rRetained.skipped, true);
    assert.equal(spawns, 4);
  } finally {
    sshMod.forgetRemoteSession(hostId);
    sshMod.resetRemoteTokenSyncStateForTest();
  }

  // Part B: aggregateRemoteTokenUsage & collectTokenHistoryAsync live SSH overlay + zero double-count + unsynced fallback + self-host guard
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ssh-live-overlay-'));
  try {
    const agDir = path.join(tmp, 'ag');
    const cliDir = path.join(tmp, 'cli');
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(agDir, 'installation_id'), 'local-inst-self\n', 'utf8');

    const todayKey = collector.formatLocalDateKey(new Date());
    const tSync = Date.now() - 30_000;
    const tNewCall = Date.now() - 5_000;
    const tOldCall = tSync - 60_000;

    // Persist synced host-a + self-host into remote_token_usage_v1.json
    collector.upsertRemoteHostTokenUsage({
      hostId: 'ssh-box-a',
      label: 'Box A',
      hostname: 'box-a',
      installationId: 'remote-inst-a',
      syncedAt: new Date(tSync).toISOString(),
      desktop: { conversationsCount: 2, transcriptsCount: 2, dailyMap: { [todayKey]: { total: 100000, input: 20000, output: 10000, cache: 70000, steps: 2 } } },
      cli: { conversationsCount: 0, transcriptsCount: 0, dailyMap: {} },
    }, agDir);
    collector.upsertRemoteHostTokenUsage({
      hostId: 'ssh-self',
      label: 'Self Mac',
      hostname: 'self-mac',
      installationId: 'local-inst-self',
      syncedAt: new Date(tSync).toISOString(),
      desktop: { conversationsCount: 1, transcriptsCount: 1, dailyMap: { [todayKey]: { total: 999999, input: 999999, output: 0, cache: 0, steps: 1 } } },
      cli: { conversationsCount: 0, transcriptsCount: 0, dailyMap: {} },
    }, agDir);

    // Record 4 live SSH calls into pricing_ledger_v1.json:
    // 1. Old call on ssh-box-a (<= tSync): already included in transcript sync -> MUST NOT double count
    // 2. New call on ssh-box-a (> tSync): post-reply call before next sync -> MUST overlay (+15,000)
    // 3. Call on unsynced host ssh-no-key (e.g. AUTH_REQUIRED / PYTHON3_MISSING) -> MUST show via liveFallback (+25,000)
    // 4. New call on self-host ssh-self -> MUST be skipped to avoid double-counting localhost
    collector.recordModelCalls([
      { callId: 'live_old_a', remoteHostId: 'ssh-box-a', remoteLabel: 'Box A', cascadeId: 'c-old', source: 'ssh', status: 'final', inputTokens: 4000, outputTokens: 1000, cacheReadTokens: 0, timestamp: tOldCall },
      { callId: 'live_new_a', remoteHostId: 'ssh-box-a', remoteLabel: 'Box A', cascadeId: 'c-new', source: 'ssh', status: 'final', inputTokens: 10000, outputTokens: 5000, cacheReadTokens: 0, timestamp: tNewCall },
      { callId: 'live_unsynced', remoteHostId: 'ssh-no-key', remoteLabel: 'Password Box', cascadeId: 'c-nokey', source: 'ssh', status: 'final', inputTokens: 15000, outputTokens: 5000, cacheReadTokens: 5000, timestamp: tNewCall },
      { callId: 'live_self', remoteHostId: 'ssh-self', remoteLabel: 'Self Mac', cascadeId: 'c-self', source: 'ssh', status: 'final', inputTokens: 50000, outputTokens: 10000, cacheReadTokens: 0, timestamp: tNewCall },
      // Streaming call must not be overlaid before finalizing
      { callId: 'live_streaming', remoteHostId: 'ssh-no-key', remoteLabel: 'Password Box', cascadeId: 'c-stream', source: 'ssh', status: 'streaming', inputTokens: 8888, outputTokens: 1111, cacheReadTokens: 0, timestamp: tNewCall },
    ], { agDir });

    const beforeSyncRes = await collector.collectTokenHistoryAsync({ agDir, agCliDir: cliDir, force: true, userStatus: null });
    // Box A = 100,000 (synced) + 15,000 (live overlay) = 115,000; Password Box = 25,000 (liveFallback); Self = 0 -> Total SSH = 140,000
    assert.equal(beforeSyncRes.dailyMapBySource.ssh[todayKey].total, 140000);
    assert.equal(beforeSyncRes.summary.grandTotalTokens, 140000);
    const fallbackHost = beforeSyncRes.sources.ssh.hosts.find((h) => h.hostId === 'ssh-no-key');
    assert.ok(fallbackHost, 'unsynced SSH host should appear via live fallback');
    assert.equal(fallbackHost.liveFallback, true);
    assert.equal(fallbackHost.totalTokens, 25000);
    assert.equal(beforeSyncRes.sources.ssh.hosts.some((h) => h.hostId === 'ssh-self'), false, 'self-host must never appear in SSH hosts');

    // Local v2 archive must NOT be polluted by live SSH calls
    const v2Path = path.join(agDir, 'token_usage_archive_v2.json');
    if (fs.existsSync(v2Path)) {
      const v2 = JSON.parse(fs.readFileSync(v2Path, 'utf8'));
      assert.equal(v2.dailyMapBySource?.desktop?.[todayKey]?.total || 0, 0);
    }

    // Once Box A completes a fresh transcript sync after tNewCall (now containing the 15,000 tokens -> 115,000), live overlay drops with zero double-count!
    collector.upsertRemoteHostTokenUsage({
      hostId: 'ssh-box-a',
      label: 'Box A',
      hostname: 'box-a',
      installationId: 'remote-inst-a',
      syncedAt: new Date(tNewCall + 5_000).toISOString(),
      desktop: { conversationsCount: 3, transcriptsCount: 3, dailyMap: { [todayKey]: { total: 115000, input: 30000, output: 15000, cache: 70000, steps: 3 } } },
      cli: { conversationsCount: 0, transcriptsCount: 0, dailyMap: {} },
    }, agDir);

    const afterSyncRes = await collector.collectTokenHistoryAsync({ agDir, agCliDir: cliDir, force: true, userStatus: null });
    assert.equal(afterSyncRes.dailyMapBySource.ssh[todayKey].total, 140000, 'synced Box A (115k) + unsynced Password Box (25k) must NOT double-count live_new_a');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
