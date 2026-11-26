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

test('rewriteLoadCodeAssist 把 free-tier 的 currentTier 扶正', () => {
  const payload = {
    currentTier: { id: 'free-tier' },
    allowedTiers: [{ id: 'free-tier' }, { id: 'standard-tier', name: 'Antigravity' }],
  };
  core.rewriteLoadCodeAssist(payload);
  assert.equal(payload.currentTier.id, 'standard-tier');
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

test('非 Windows 平台拒绝打补丁', async () => {
  await assert.rejects(() => winFix.applyPatch({ platform: 'darwin', resourcesPath: os.tmpdir() }), /仅适用于 Windows/);
});

test('--rollback 在没有备份时明确失败', () => {
  const resourcesPath = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-empty-'));
  fs.writeFileSync(path.join(resourcesPath, 'app.asar'), '');
  assert.throws(() => winFix.rollbackPatch({ resourcesPath, platform: 'win32' }), /无法自动回退/);
  fs.rmSync(resourcesPath, { recursive: true, force: true });
});
