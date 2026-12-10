'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const core = require(path.join(ROOT, 'windows', 'proxy-core.js'));
const winFix = require(path.join(ROOT, 'windows', 'apply-hakimi-win.js'));
const packer = require(path.join(ROOT, 'windows', 'pack-hakimi-win.js'));
const asarEngine = require(path.join(ROOT, 'payload', 'dist', 'asar-engine.js'));

const LS_DEFAULTS_SAMPLE = `"use strict";
exports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';
exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';
`;

test('rewriteLsDefaults 把两个官方端点换成本地反代，且幂等', () => {
  const first = core.rewriteLsDefaults(LS_DEFAULTS_SAMPLE);
  assert.equal(first.changed, true);
  assert.match(first.text, /LS_CLOUD_CODE_ENDPOINT = 'http:\/\/127\.0\.0\.1:28888'/);
  assert.match(first.text, /LS_API_SERVER_URL = 'http:\/\/127\.0\.0\.1:28889'/);
  assert.doesNotMatch(first.text, /googleapis\.com/);

  const second = core.rewriteLsDefaults(first.text);
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);
});

test('rewriteLsDefaults 支持双引号写法与自定义端口', () => {
  const source = 'A = "https://daily-cloudcode-pa.googleapis.com"; B = "https://generativelanguage.googleapis.com";';
  const out = core.rewriteLsDefaults(source, { cloudCode: 41001, apiServer: 41002 });
  assert.match(out.text, /"http:\/\/127\.0\.0\.1:41001"/);
  assert.match(out.text, /"http:\/\/127\.0\.0\.1:41002"/);
  assert.equal(out.changed, true);
});

test('ensureMainRequire 幂等注入，兼容单双引号严格模式', () => {
  const dq = core.ensureMainRequire('"use strict";\nconst a = 1;\n');
  assert.equal(dq.changed, true);
  assert.equal(dq.text.split('\n')[1], 'require("./hakimiRegionProxy");');
  assert.equal(core.ensureMainRequire(dq.text).changed, false);

  const sq = core.ensureMainRequire("'use strict';\nconst a = 1;\n");
  assert.equal(sq.changed, true);
  assert.match(sq.text, /^'use strict';\nrequire\("\.\/hakimiRegionProxy"\);$/m);

  const plain = core.ensureMainRequire('const a = 1;\n');
  assert.equal(plain.changed, true);
  assert.ok(plain.text.startsWith('require("./hakimiRegionProxy");\n'));
});

test('stripLegacyRequires 清掉旧注入，避免与新模块抢端口', () => {
  const legacy = '"use strict";\nrequire("./patchProxy");\nconst boot = 1;\n';
  const stripped = core.stripLegacyRequires(legacy);
  assert.equal(stripped.changed, true);
  assert.equal(stripped.text, '"use strict";\nconst boot = 1;\n');
  assert.equal(core.stripLegacyRequires('"use strict";\nconst boot = 1;\n').changed, false);
  assert.equal(core.stripLegacyRequires('').changed, false);
});

test('rewriteLoadCodeAssist 清掉 ineligibleTiers 并保留其余字段', () => {
  const payload = {
    currentTier: { id: 'standard-tier', name: 'Antigravity' },
    allowedTiers: [{ id: 'standard-tier', isDefault: true }],
    cloudaicompanionProject: 'aicode-consumers',
    ineligibleTiers: [
      {
        reasonCode: 'UNSUPPORTED_LOCATION',
        reasonMessage: 'not available in your location',
        tierId: 'free-tier',
      },
    ],
  };
  const rewritten = core.rewriteLoadCodeAssist(payload);
  assert.ok(rewritten);
  assert.deepEqual(payload.ineligibleTiers, []);
  assert.equal(payload.cloudaicompanionProject, 'aicode-consumers');
  assert.equal(payload.currentTier.id, 'standard-tier');
  assert.match(rewritten.note, /UNSUPPORTED_LOCATION/);
});

test('rewriteLoadCodeAssist 不改写 currentTier（即使服务端给的是 free-tier）', () => {
  const payload = {
    currentTier: { id: 'free-tier' },
    allowedTiers: [{ id: 'free-tier' }, { id: 'standard-tier', name: 'Antigravity' }],
    ineligibleTiers: [{ reasonCode: 'UNSUPPORTED_LOCATION', tierId: 'free-tier' }],
  };
  core.rewriteLoadCodeAssist(payload);
  assert.equal(payload.currentTier.id, 'free-tier');
  assert.deepEqual(payload.allowedTiers, [{ id: 'free-tier' }, { id: 'standard-tier', name: 'Antigravity' }]);
  assert.deepEqual(payload.ineligibleTiers, []);
});

test('rewriteLoadCodeAssist 对无需改动的响应返回 null', () => {
  assert.equal(core.rewriteLoadCodeAssist({ currentTier: { id: 'standard-tier' }, ineligibleTiers: [] }), null);
  assert.equal(core.rewriteLoadCodeAssist(null), null);
  assert.equal(core.rewriteLoadCodeAssist('nope'), null);
});

test('isRewriteTarget 只认 loadCodeAssist，其余请求走透传', () => {
  assert.equal(core.isRewriteTarget('/v1internal:loadCodeAssist'), true);
  assert.equal(core.isRewriteTarget('/v1internal:generateContent'), false);
  assert.equal(core.isRewriteTarget(undefined), false);
});

test('resolveResourcesPath 在 win32 下按候选顺序探测，非 win32 返回 null', () => {
  const localAppData = 'C:\\Users\\demo\\AppData\\Local';
  const onlySecondExists = (p) => p === path.join(localAppData, 'Programs', 'Antigravity', 'resources');
  assert.equal(
    winFix.resolveResourcesPath({ platform: 'win32', localAppData, exists: onlySecondExists }),
    path.join(localAppData, 'Programs', 'Antigravity', 'resources')
  );
  assert.equal(
    winFix.resolveResourcesPath({ platform: 'win32', localAppData, exists: () => false }),
    path.join(localAppData, 'Programs', 'antigravity', 'resources')
  );
  assert.equal(winFix.resolveResourcesPath({ platform: 'darwin' }), null);
  assert.equal(
    winFix.resolveResourcesPath({ platform: 'win32', resourcesPath: 'D:\\x\\resources' }),
    path.resolve('D:\\x\\resources')
  );
});

test('注入的反代源码不含任何外发请求拦截钩子（遵守仓库红线）', () => {
  const proxy = fs.readFileSync(path.join(ROOT, 'windows', 'patchProxy.js'), 'utf8');
  const injected = fs.readFileSync(path.join(ROOT, 'windows', 'proxy-core.js'), 'utf8');
  for (const pattern of [/XMLHttpRequest/, /WebSocket/, /__JETSKI/, /\bfetch\s*\(/, /globalThis\.fetch/]) {
    assert.doesNotMatch(proxy, pattern, `patchProxy.js 不应包含 ${pattern}`);
    assert.doesNotMatch(injected, pattern, `proxy-core.js 不应包含 ${pattern}`);
  }
});

test('apply/status/rollback 在合成 asar 上闭环（region-only）', async () => {
  const resourcesPath = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-'));

  // 官方原版：只有 lsDefaults + main，没有旧注入
  const cleanDir = path.join(resourcesPath, 'clean');
  fs.mkdirSync(path.join(cleanDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(cleanDir, 'dist', 'lsDefaults.js'), LS_DEFAULTS_SAMPLE, 'utf8');
  fs.writeFileSync(path.join(cleanDir, 'dist', 'main.js'), '"use strict";\nconst boot = 1;\n', 'utf8');
  fs.writeFileSync(path.join(cleanDir, 'package.json'), '{"name":"antigravity"}\n', 'utf8');

  // 早期临时方案打过的 asar：带 require("./patchProxy")
  const dirtyDir = path.join(resourcesPath, 'dirty');
  fs.mkdirSync(path.join(dirtyDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dirtyDir, 'dist', 'lsDefaults.js'), LS_DEFAULTS_SAMPLE, 'utf8');
  fs.writeFileSync(path.join(dirtyDir, 'dist', 'main.js'), '"use strict";\nrequire("./patchProxy");\nconst boot = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dirtyDir, 'dist', 'patchProxy.js'), '/* legacy injection */\n', 'utf8');
  fs.writeFileSync(path.join(dirtyDir, 'package.json'), '{"name":"antigravity"}\n', 'utf8');

  const asarPath = path.join(resourcesPath, 'app.asar');
  asarEngine.builtinAsar.createPackageWithOptions(cleanDir, `${asarPath}.bak`);
  asarEngine.builtinAsar.createPackageWithOptions(dirtyDir, asarPath);
  assert.equal(winFix.isClean(`${asarPath}.bak`), true);
  assert.equal(winFix.isClean(asarPath), false);

  const applied = await winFix.applyPatch({ resourcesPath, platform: 'win32', skipPortCheck: true, regionOnly: true });
  assert.equal(applied.ok, true);
  assert.equal(applied.modules.region, true);
  assert.equal(applied.sourceAsar, `${asarPath}.bak`);
  assert.ok(fs.existsSync(applied.backupPath));

  const files = asarEngine.builtinAsar.listPackage(asarPath);
  assert.ok(files.includes('/dist/hakimiRegionProxy.js'));
  assert.ok(files.includes('/dist/hakimiRegionProxyCore.js'));
  assert.ok(!files.includes('/dist/patchProxy.js'));

  const mainText = asarEngine.builtinAsar.extractFile(asarPath, 'dist/main.js').toString('utf8');
  assert.match(mainText, /require\("\.\/hakimiRegionProxy"\)/);
  assert.doesNotMatch(mainText, /patchProxy/);
  const lsText = asarEngine.builtinAsar.extractFile(asarPath, 'dist/lsDefaults.js').toString('utf8');
  assert.match(lsText, /127\.0\.0\.1:28888/);

  const status = winFix.statusPatch({ resourcesPath, platform: 'win32' });
  assert.equal(status.patched, true);
  assert.equal(status.modules.region, true);
  assert.equal(status.modules.meter, false);

  const rolled = winFix.rollbackPatch({ resourcesPath, platform: 'win32' });
  assert.equal(rolled.status, 'rolled-back');
  assert.equal(winFix.statusPatch({ resourcesPath, platform: 'win32' }).patched, false);

  fs.rmSync(resourcesPath, { recursive: true, force: true });
});

test('打包器在源 asar 缺少 dist/utils.js 时给出明确报错（防止选错源）', () => {
  const resourcesPath = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-bad-'));
  const srcDir = path.join(resourcesPath, 'src');
  fs.mkdirSync(path.join(srcDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'dist', 'main.js'), '"use strict";\n', 'utf8');
  const asarPath = path.join(resourcesPath, 'app.asar');
  asarEngine.builtinAsar.createPackageWithOptions(srcDir, asarPath);

  assert.throws(
    () => packer.packHakimiWinAsar({ srcAsar: asarPath, destAsar: path.join(resourcesPath, 'out.asar') }),
    /缺少 dist\/utils\.js/
  );
  fs.rmSync(resourcesPath, { recursive: true, force: true });
});

test('重打包保留源 asar 根目录 unpacked 文件标记（2.39.0 icon.ico 回归）', () => {
  const resourcesPath = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-unpacked-'));
  const srcDir = path.join(resourcesPath, 'src');
  fs.mkdirSync(path.join(srcDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'dist', 'lsDefaults.js'), LS_DEFAULTS_SAMPLE, 'utf8');
  fs.writeFileSync(path.join(srcDir, 'dist', 'main.js'), '"use strict";\nconst boot = 1;\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'package.json'), '{"name":"antigravity"}\n', 'utf8');
  const iconBuf = Buffer.from('fake-icon-binary'.repeat(120));
  fs.writeFileSync(path.join(srcDir, 'icon.ico'), iconBuf);

  const srcAsar = path.join(resourcesPath, 'app.asar');
  asarEngine.builtinAsar.createPackageWithOptions(srcDir, srcAsar, {
    unpack: (rel) => rel === 'icon.ico',
  });
  assert.equal(asarEngine.readAsarHeader(srcAsar).header.files['icon.ico'].unpacked, true);

  const destAsar = path.join(resourcesPath, 'out.asar');
  packer.packRegionOnly({ srcAsar, destAsar });

  const destNode = asarEngine.readAsarHeader(destAsar).header.files['icon.ico'];
  assert.equal(destNode.unpacked, true);
  assert.equal(Number(destNode.size), iconBuf.length);

  fs.rmSync(resourcesPath, { recursive: true, force: true });
});

test('非 Windows 平台拒绝打补丁', async () => {
  await assert.rejects(() => winFix.applyPatch({ platform: 'darwin', resourcesPath: os.tmpdir() }), /仅适用于 Windows/);
});

test('--rollback 在没有备份时明确失败', () => {
  const resourcesPath = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-empty-'));
  fs.writeFileSync(path.join(resourcesPath, 'app.asar'), '');
  assert.throws(() => winFix.rollbackPatch({ resourcesPath, platform: 'win32' }), /无法自动回退/);
  fs.rmSync(resourcesPath, { recursive: true, force: true });
});

const updaterGuard = require(path.join(ROOT, 'windows', 'updater-guard.js'));
const standalone = require(path.join(ROOT, 'windows', 'build-standalone-win.js'));

const UPDATER_SAMPLE = `const electron_updater_1 = require("electron-updater");
function initAutoUpdater(isHeadless, settingsService) {
    electron_updater_1.autoUpdater.channel = \`latest-\${process.arch}-win\`;
    electron_updater_1.autoUpdater.autoDownload = true;
    electron_updater_1.autoUpdater.autoInstallOnAppQuit =
        electron_1.app.isPackaged && process.platform !== 'win32';
    electron_updater_1.autoUpdater.on('checking-for-update', () => {});
}
`;

test('更新守卫只关闭退出自动安装，保留官方自动下载（而不是抢先覆盖）', () => {
  const first = updaterGuard.injectUpdaterGuard(UPDATER_SAMPLE);
  assert.equal(first.changed, true);
  assert.equal(updaterGuard.isUpdaterGuarded(first.text), true);
  assert.match(first.text, /autoInstallOnAppQuit = false;/);
  // autoDownload 保持官方 true：发现更新后自动进入下载中，走官方前端链路
  assert.match(first.text, /autoDownload = true;/);
  assert.doesNotMatch(first.text, /autoDownload\s*=\s*false/);

  const state = updaterGuard.readGuardState(first.text);
  assert.equal(state.marked, true);
  assert.equal(state.autoDownloadOff, false);
  assert.equal(state.autoInstallOnAppQuitOff, true);

  // 幂等
  assert.equal(updaterGuard.injectUpdaterGuard(first.text).changed, false);
});

test('更新守卫在官方写法变化时明确报错，而不是静默放过', () => {
  assert.throws(
    () => updaterGuard.injectUpdaterGuard('const x = 1;\n'),
    /未找到 `autoUpdater\.autoInstallOnAppQuit/
  );
  assert.throws(
    () =>
      updaterGuard.injectUpdaterGuard(
        'electron_updater_1.autoUpdater.autoDownload = true;\nconst y = 2;\n'
      ),
    /未找到 `autoUpdater\.autoInstallOnAppQuit/
  );
});

test('isUpdaterGuarded 不会被「有标记但没改赋值」骗过', () => {
  const fake = `electron_updater_1.autoUpdater.autoInstallOnAppQuit = true; ${updaterGuard.MARK}\n`;
  assert.equal(fake.includes(updaterGuard.MARK), true);
  assert.equal(updaterGuard.isUpdaterGuarded(fake), false);
});

test('更新守卫不碰请求层（遵守仓库红线）', () => {
  const text = fs.readFileSync(path.join(ROOT, 'windows', 'updater-guard.js'), 'utf8');
  const injectStart = text.indexOf('function injectUpdaterGuard');
  const modStart = text.indexOf('module.exports');
  const body = text.slice(injectStart, modStart);
  for (const pattern of [/XMLHttpRequest/, /WebSocket/, /\bfetch\s*\(/]) {
    assert.doesNotMatch(body, pattern);
  }
});

test('独立副本构建器：参数解析与目标目录默认值', () => {
  const parsed = standalone.parseArgs(['--dest', 'D:\\hakimi', '--force', '--no-updater-guard', '--json']);
  assert.equal(parsed.mode, 'build');
  assert.equal(parsed.dest, 'D:\\hakimi');
  assert.equal(parsed.force, true);
  assert.equal(parsed.updaterGuard, false);
  assert.equal(parsed.json, true);

  assert.equal(standalone.parseArgs(['--status']).mode, 'status');
  assert.equal(standalone.parseArgs(['--rollback']).mode, 'rollback');
  assert.throws(() => standalone.parseArgs(['--nope']), /未知参数/);

  assert.equal(
    standalone.defaultDestInstall({ localAppData: 'C:\\Users\\x\\AppData\\Local' }),
    path.join('C:\\Users\\x\\AppData\\Local', 'Programs', 'hakimi')
  );
});

test('独立副本构建器拒绝拿已打补丁的 asar 当源', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-standalone-'));
  const resources = path.join(dir, 'resources');
  fs.mkdirSync(resources, { recursive: true });

  const cleanDir = path.join(dir, 'clean');
  fs.mkdirSync(path.join(cleanDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(cleanDir, 'dist', 'lsDefaults.js'), LS_DEFAULTS_SAMPLE, 'utf8');
  fs.writeFileSync(path.join(cleanDir, 'dist', 'updater.js'), 'const x = 1;\n', 'utf8');
  fs.writeFileSync(path.join(cleanDir, 'package.json'), '{"name":"antigravity"}\n', 'utf8');

  const asarPath = path.join(resources, 'app.asar');
  asarEngine.builtinAsar.createPackageWithOptions(cleanDir, asarPath);
  assert.equal(winFix.isClean(asarPath), true);
  assert.equal(standalone.resolveCleanAsar(dir), asarPath);

  // 把 asar 改成注入态、且没有干净 bak：必须报错而不是拿脏源继续
  fs.writeFileSync(
    path.join(cleanDir, 'dist', 'updater.js'),
    updaterGuard.injectUpdaterGuard(UPDATER_SAMPLE).text,
    'utf8'
  );
  fs.rmSync(asarPath, { force: true });
  asarEngine.builtinAsar.createPackageWithOptions(cleanDir, asarPath);
  assert.equal(winFix.isClean(asarPath), false);
  assert.throws(() => standalone.resolveCleanAsar(dir), /无法作为独立副本的源/);

  fs.rmSync(dir, { recursive: true, force: true });
});

const updaterTakeover = require(path.join(ROOT, 'windows', 'updater-takeover.js'));
const deployer = require(path.join(ROOT, 'windows', 'deploy-repatch.js'));

test('更新接管：包 quitAndInstall 且与守卫共存，幂等', () => {
  const guarded = updaterGuard.injectUpdaterGuard(UPDATER_SAMPLE).text;
  const first = updaterTakeover.injectUpdaterTakeover(guarded);
  assert.equal(first.changed, true);
  assert.equal(updaterTakeover.isUpdaterTakeoverInstalled(first.text), true);
  assert.match(first.text, /_hakimiUpdater\.quitAndInstall = function/);
  assert.match(first.text, /pending-update\.json/);
  // 守卫不能被接管注入破坏
  assert.equal(updaterGuard.isUpdaterGuarded(first.text), true);
  // 语法必须仍然有效
  assert.doesNotThrow(() => new Function(first.text));
  // 幂等
  assert.equal(updaterTakeover.injectUpdaterTakeover(first.text).changed, false);
});

test('更新接管锚点缺失时明确报错', () => {
  assert.throws(
    () => updaterTakeover.injectUpdaterTakeover('const a = 1;\n'),
    /更新接管锚点必须唯一命中/
  );
});

test('更新接管不碰请求层（遵守仓库红线）', () => {
  const text = fs.readFileSync(path.join(ROOT, 'windows', 'updater-takeover.js'), 'utf8');
  const body = text.slice(text.indexOf('const TAKEOVER_BODY'), text.indexOf('function injectUpdaterTakeover'));
  for (const pattern of [/XMLHttpRequest/, /WebSocket/, /\bfetch\s*\(/]) {
    assert.doesNotMatch(body, pattern);
  }
});

const updaterApply = require(path.join(ROOT, 'windows', 'updater-apply.js'));

test('下载兜底：把 updater:apply 改成触发 ensureDownload，幂等', () => {
  const sample = `'use strict';\nconst boot = 1;\n    ${updaterApply.ORIGINAL}\nconst tail = 2;\n`;
  const first = updaterApply.injectUpdaterApply(sample);
  assert.equal(first.changed, true);
  assert.equal(updaterApply.isUpdaterApplyPatched(first.text), true);
  assert.match(first.text, /__hakimiUpdaterBridge/);
  assert.match(first.text, /ensureDownload\(\)/);
  assert.match(first.text, /const tail = 2;/);
  assert.doesNotThrow(() => new Function(first.text));
  assert.equal(updaterApply.injectUpdaterApply(first.text).changed, false);
});

test('下载兜底：原锚点不存在时明确报错，而不是静默放过', () => {
  assert.throws(
    () => updaterApply.injectUpdaterApply("localOnly('updater:apply', async () => {});"),
    /updater:apply 锚点必须唯一命中/
  );
});

test('下载兜底没有绕过下载动作（不伪造 installerPath）', () => {
  const text = fs.readFileSync(path.join(ROOT, 'windows', 'updater-apply.js'), 'utf8');
  assert.doesNotMatch(text, /installerPath\s*=/);
  assert.doesNotMatch(text, /downloadedUpdateHelper\s*=/);
});

test('自恢复部署：文件齐全、config 正确、isDeployed 可用', () => {
  const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-install-'));
  fs.writeFileSync(path.join(installDir, 'Antigravity.exe'), '', 'utf8');
  const baseDir = path.join(installDir, 'repatch');

  const res = deployer.deployRepatch({
    installDir,
    baseDir,
    ports: { cloudCode: 28888, apiServer: 28889 },
  });

  assert.equal(res.ok, true);
  assert.equal(deployer.isDeployed(baseDir), true);
  for (const name of deployer.WINDOWS_FILES) {
    assert.equal(fs.existsSync(path.join(baseDir, 'windows', name)), true, `缺少 ${name}`);
  }
  assert.equal(fs.existsSync(path.join(baseDir, 'payload', 'dist', 'asar-engine.js')), true);

  const cfg = JSON.parse(fs.readFileSync(res.configPath, 'utf8'));
  assert.equal(cfg.installDir, installDir);
  assert.equal(cfg.ports.cloudCode, 28888);
  assert.equal(cfg.updaterGuard, true);

  fs.rmSync(installDir, { recursive: true, force: true });
});

test('自恢复部署要求安装目录真实存在', () => {
  assert.throws(
    () => deployer.deployRepatch({ installDir: path.join(os.tmpdir(), 'no-such-dir-hakimi'), baseDir: path.join(os.tmpdir(), 'x') }),
    /安装目录不存在/
  );
});
