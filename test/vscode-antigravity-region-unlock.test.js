'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  getVSCodeAgyBinaryPath,
  runVSCodeAntigravityRegionUnlock,
  parseArgs,
} = require('../scripts/vscode-unlock.js');

const SCRIPT_PATH = path.resolve(__dirname, '../scripts/vscode-unlock.js');

function encodeArm64BCond(cond, fromOff, toOff) {
  const imm19 = (toOff - fromOff) / 4;
  return (0x54000000 | ((imm19 & 0x7ffff) << 5) | (cond & 0x0f)) >>> 0;
}

function buildSyntheticAgy(targetPath) {
  const buf = Buffer.alloc(0x4000);
  const textOff = 0x1000;
  const textVA = 0x100000000n;

  buf.writeUInt32LE(0xfeedfacf, 0);
  buf.writeUInt32LE(0x0100000c, 4);
  buf.writeUInt32LE(2, 12);
  buf.writeUInt32LE(1, 16);
  buf.writeUInt32LE(152, 20);
  buf.writeUInt32LE(0x19, 32);
  buf.writeUInt32LE(152, 36);
  buf.write('__TEXT', 40);
  buf.writeUInt32LE(1, 96);
  buf.write('__text', 104);
  buf.write('__TEXT', 120);
  buf.writeBigUInt64LE(textVA, 136);
  buf.writeBigUInt64LE(0x1000n, 144);
  buf.writeUInt32LE(textOff, 152);

  const functions = [
    { entryoff: 0x000, name: 'internal/abi.(*RegArgs).Dump' },
    { entryoff: 0x100, name: 'exa.google/internal/authclient.ValidateAndOnboardAccount' },
    { entryoff: 0x400, name: 'exa.google/internal/pkg.afterFn' },
  ];
  const pclnBase = 0x2000;
  const fnOff = 0x100;
  const pclnOff = 0x400;
  Buffer.from([0xf1, 0xff, 0xff, 0xff, 0x00, 0x00, 0x04, 0x08]).copy(buf, pclnBase);
  buf.writeBigUInt64LE(BigInt(functions.length), pclnBase + 8);
  buf.writeBigUInt64LE(textVA, pclnBase + 24);
  buf.writeBigUInt64LE(BigInt(fnOff), pclnBase + 32);
  buf.writeBigUInt64LE(BigInt(pclnOff), pclnBase + 64);

  const fnname = pclnBase + fnOff;
  const functab = pclnBase + pclnOff;
  const recordBase = (functions.length + 1) * 8 + 16;
  let nameCursor = 0;
  functions.forEach((fn, index) => {
    const name = Buffer.from(`${fn.name}\0`, 'ascii');
    name.copy(buf, fnname + nameCursor);
    const record = recordBase + index * 8;
    buf.writeUInt32LE(fn.entryoff, functab + index * 8);
    buf.writeUInt32LE(record, functab + index * 8 + 4);
    buf.writeUInt32LE(fn.entryoff, functab + record);
    buf.writeInt32LE(nameCursor, functab + record + 4);
    nameCursor += name.length;
  });
  buf.writeUInt32LE(0x500, functab + functions.length * 8);

  const fnStart = textOff + 0x100;
  buf.writeUInt32LE(0x528e4cc9, fnStart + 4);
  const loops = [fnStart + 0x20, fnStart + 0xc0];
  loops.forEach((loop, index) => {
    const cmp = loop + 0x0c;
    const tailEnd = cmp + 0x14;
    buf.writeUInt32LE(encodeArm64BCond(0x0a, loop, tailEnd + (index === 0 ? 0 : 0x20)), loop);
    buf.writeUInt32LE(0xf100251f, cmp);
    buf.writeUInt32LE(encodeArm64BCond(0x01, cmp + 4, loop), cmp + 4);
    buf.writeUInt32LE(encodeArm64BCond(0x01, cmp + 8, loop), cmp + 8);
    buf.writeUInt32LE(0x7101c95f, cmp + 0x0c);
    buf.writeUInt32LE(encodeArm64BCond(0x01, cmp + 0x10, loop), cmp + 0x10);
  });

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, buf);
  return { buf, allowedBranch: loops[0] + 0x10, regionBranch: loops[1] + 0x10 };
}

test('VSCode adapter selects the extension-managed binary and does not fall back to another agy', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-vscode-missing-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const expected = path.join(homeDir, '.gemini', 'bin', 'agy');
    assert.equal(getVSCodeAgyBinaryPath({ homeDir, platform: 'darwin' }), expected);
    assert.equal(
      getVSCodeAgyBinaryPath({ homeDir, platform: 'win32' }),
      path.join(homeDir, '.gemini', 'bin', 'agy.exe')
    );

    const result = runVSCodeAntigravityRegionUnlock({ homeDir, platform: 'darwin' });
    assert.equal(result.found, false);
    assert.deepEqual(result.candidatePaths, [expected]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('VSCode adapter analyzes, patches, backs up and idempotently rechecks the default backend', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-vscode-unlock-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const stateDir = path.join(tmp, 'state');
    const binaryPath = getVSCodeAgyBinaryPath({ homeDir, platform: 'darwin' });
    const { buf, allowedBranch, regionBranch } = buildSyntheticAgy(binaryPath);

    const pre = runVSCodeAntigravityRegionUnlock({ homeDir, platform: 'darwin' });
    assert.equal(pre.status, 'unpatched');
    assert.equal(pre.regionUnlock.branchOffset, regionBranch);

    const applied = runVSCodeAntigravityRegionUnlock({
      action: 'apply',
      homeDir,
      platform: 'darwin',
      stateDir,
      skipCodesign: true,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.changed, true);
    assert.equal(applied.targetPath, fs.realpathSync(binaryPath));
    assert.ok(fs.existsSync(applied.backupPath));

    const patched = fs.readFileSync(binaryPath);
    assert.equal(patched.readUInt32LE(allowedBranch), buf.readUInt32LE(allowedBranch));
    assert.equal((patched.readUInt32LE(regionBranch) & 0xfc000000) >>> 0, 0x14000000);

    const post = runVSCodeAntigravityRegionUnlock({ homeDir, platform: 'darwin' });
    assert.equal(post.status, 'patched');

    const repeated = runVSCodeAntigravityRegionUnlock({
      action: 'apply',
      homeDir,
      platform: 'darwin',
      stateDir,
      skipCodesign: true,
    });
    assert.equal(repeated.ok, true);
    assert.equal(repeated.changed, false);
    assert.equal(repeated.alreadyPatched, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('VSCode adapter expands ~ and patches through a custom symlink path containing spaces', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-vscode-custom-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const actualPath = path.join(homeDir, 'custom backend', 'agy real');
    const linkPath = path.join(homeDir, 'linked agy');
    buildSyntheticAgy(actualPath);
    fs.symlinkSync(actualPath, linkPath);

    const options = { binaryPath: '~/linked agy', homeDir, platform: 'darwin' };
    const pre = runVSCodeAntigravityRegionUnlock(options);
    assert.equal(pre.status, 'unpatched');
    assert.equal(pre.binaryPath, linkPath);
    assert.equal(pre.realPath, fs.realpathSync(actualPath));
    assert.equal(fs.existsSync(getVSCodeAgyBinaryPath({ homeDir, platform: 'darwin' })), false);

    const applied = runVSCodeAntigravityRegionUnlock({
      ...options,
      action: 'apply',
      stateDir: path.join(tmp, 'state'),
      skipCodesign: true,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.changed, true);
    assert.equal(applied.targetPath, fs.realpathSync(actualPath));
    assert.equal(runVSCodeAntigravityRegionUnlock(options).status, 'patched');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('VSCode adapter reports UNSUPPORTED_PLATFORM on win32 and UNSUPPORTED_CLI_BINARY for shell wrappers', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-vscode-guard-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const winRes = runVSCodeAntigravityRegionUnlock({ action: 'analyze', homeDir, platform: 'win32' });
    assert.equal(winRes.ok, false);
    assert.equal(winRes.code, 'UNSUPPORTED_PLATFORM');

    const winApply = runVSCodeAntigravityRegionUnlock({ action: 'apply', homeDir, platform: 'win32' });
    assert.equal(winApply.ok, false);
    assert.equal(winApply.code, 'UNSUPPORTED_PLATFORM');

    const wrapper = getVSCodeAgyBinaryPath({ homeDir, platform: 'darwin' });
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.writeFileSync(wrapper, '#!/bin/sh\necho hi\n', { mode: 0o755 });

    const analyzeWrap = runVSCodeAntigravityRegionUnlock({ action: 'analyze', homeDir, platform: 'darwin' });
    assert.equal(analyzeWrap.found, true);
    assert.equal(analyzeWrap.status, 'unsupported');
    assert.ok(analyzeWrap.reason);

    const applyWrap = runVSCodeAntigravityRegionUnlock({ action: 'apply', homeDir, platform: 'darwin' });
    assert.equal(applyWrap.ok, false);
    assert.equal(applyWrap.code, 'UNSUPPORTED_CLI_BINARY');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('VSCode adapter preserves official Antigravity.app protection and CLI exit codes/reasons', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-vscode-cli-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const officialPath = path.join(tmp, 'Antigravity.app', 'Contents', 'Resources', 'bin', 'agy');
    const { buf } = buildSyntheticAgy(officialPath);

    const officialAnalyze = runVSCodeAntigravityRegionUnlock({
      action: 'analyze',
      binaryPath: officialPath,
      homeDir,
      platform: 'darwin',
    });
    assert.equal(officialAnalyze.isOfficialProtected, true);
    assert.equal(officialAnalyze.status, 'unsupported');

    const officialApply = runVSCodeAntigravityRegionUnlock({
      action: 'apply',
      binaryPath: officialPath,
      homeDir,
      platform: 'darwin',
    });
    assert.equal(officialApply.ok, false);
    assert.equal(officialApply.code, 'OFFICIAL_APP_FORBIDDEN');
    assert.deepEqual(fs.readFileSync(officialPath), buf);

    assert.deepEqual(parseArgs(['--apply', '--analyze', '--json']), {
      action: 'analyze',
      binaryPath: null,
      json: true,
      help: false,
    });
    assert.throws(() => parseArgs(['--binary', '--analyze']));
    assert.throws(() => parseArgs(['--bogus']));

    const cliOfficial = spawnSync(process.execPath, [SCRIPT_PATH, '--apply', '--analyze', '--binary', officialPath], {
      env: { ...process.env, HOME: homeDir },
      encoding: 'utf8',
    });
    assert.equal(cliOfficial.status, 1);
    assert.match(cliOfficial.stdout, /\[unsupported\]/);
    assert.match(cliOfficial.stdout, /Antigravity\.app/);

    const validPath = getVSCodeAgyBinaryPath({ homeDir, platform: 'darwin' });
    buildSyntheticAgy(validPath);
    const cliOk = spawnSync(process.execPath, [SCRIPT_PATH, '--apply', '--analyze'], {
      env: { ...process.env, HOME: homeDir },
      encoding: 'utf8',
    });
    assert.equal(cliOk.status, 0, cliOk.stderr + cliOk.stdout);
    assert.match(cliOk.stdout, /\[unpatched\]/);

    const cliHelp = spawnSync(process.execPath, [SCRIPT_PATH, '--apply', '--help'], { encoding: 'utf8' });
    assert.equal(cliHelp.status, 0);
    const cliBadArg = spawnSync(process.execPath, [SCRIPT_PATH, '--unknown'], { encoding: 'utf8' });
    assert.equal(cliBadArg.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
