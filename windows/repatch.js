#!/usr/bin/env node
'use strict';

/**
 * 补丁自恢复入口（部署在 `%LOCALAPPDATA%\AntigravityContextMeter\repatch\windows\`）。
 *
 * 存在的理由：官方 NSIS 更新会整目录替换 resources，补丁（还有 app.asar.bak）一起没。
 * 这个脚本由 update-runner.ps1 在安装完成后调用，用**新版 Antigravity.exe 的
 * ELECTRON_RUN_AS_NODE 模式**当 node 运行时（不需要用户机器上有 Node），
 * 以刚装好的官方原版 asar 为源重新打补丁。
 *
 * 子命令：
 *   --check     已打全 → exit 0；需要重打 → exit 1
 *   --repatch   执行重打（幂等；已全开则直接返回）
 *   --version   打印当前 asar 里的应用版本
 *   --status    JSON 输出当前状态
 *
 * 依赖同目录的 apply-hakimi-win.js / pack-hakimi-win.js / updater-guard.js
 * 与上级 payload/dist，因此部署目录结构必须保持：
 *   repatch/windows/*.js  +  repatch/payload/dist/**
 */

// 关键：在 ELECTRON_RUN_AS_NODE 模式下，Electron 仍然会劫持 fs，把 `*.asar` 当目录看。
// 结果就是 `openSync('.../app.asar', 'r+')` 抛 ENOENT（而 existsSync 却是 true）。
// 必须在任何文件操作之前关掉 asar 支持，否则重打永远打不上。
if (process.versions && process.versions.electron) {
  process.noAsar = true;
}

const fs = require('fs');
const path = require('path');

const asarEngine = require('../payload/dist/asar-engine.js');
const winFix = require('./apply-hakimi-win.js');

const BASE_DIR = path.resolve(__dirname, '..');

/** 配置优先取部署目录里的 config.json；直接跑仓库副本时兜底到默认部署位置。 */
function resolveConfigPath() {
  const deployed = path.join(BASE_DIR, 'config.json');
  if (fs.existsSync(deployed)) return deployed;
  const localAppData = process.env.LOCALAPPDATA || '';
  if (localAppData) {
    const fallback = path.join(localAppData, 'AntigravityContextMeter', 'repatch', 'config.json');
    if (fs.existsSync(fallback)) return fallback;
  }
  return deployed;
}

function log(msg) {
  process.stdout.write(`[${new Date().toISOString()}] ${msg}\n`);
}

function readConfig() {
  const configPath = resolveConfigPath();
  if (!fs.existsSync(configPath)) {
    throw new Error(`缺少配置: ${configPath}`);
  }
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

function readVersion(asarPath) {
  try {
    const pkg = asarEngine.builtinAsar.extractFile(asarPath, 'package.json').toString('utf8');
    return JSON.parse(pkg).version || null;
  } catch {
    return null;
  }
}

/** 四项模块是否全开（兼容 applyPatch 的 {status:'patched'} 与 statusPatch 的 {patched:true}）。 */
function isFullyPatched(status) {
  if (!status || !status.ok) return false;
  const patched = status.patched === true || status.status === 'patched' || status.status === 'patched-region-only';
  if (!patched) return false;
  const m = status.modules || {};
  return Boolean(m.meter && m.chinese && m.region && m.updaterGuard);
}

function resolveInstall(opts = {}) {
  const cfg = readConfig();
  const installDir = opts.installDir || cfg.installDir;
  if (!installDir) throw new Error('config.json 缺少 installDir');
  const resourcesPath = path.join(installDir, 'resources');
  const asarPath = path.join(resourcesPath, 'app.asar');
  if (!fs.existsSync(asarPath)) throw new Error(`找不到 ${asarPath}`);
  return { cfg, installDir, resourcesPath, asarPath };
}

async function main(argv) {
  const args = new Set(argv);
  const { cfg, installDir, resourcesPath, asarPath } = resolveInstall();

  if (args.has('--version')) {
    process.stdout.write(`${readVersion(asarPath) || 'unknown'}\n`);
    return 0;
  }

  const status = winFix.statusPatch({ resourcesPath, platform: 'win32' });

  if (args.has('--status')) {
    process.stdout.write(
      JSON.stringify(
        { installDir, version: readVersion(asarPath), fullyPatched: isFullyPatched(status), status },
        null,
        2
      ) + '\n'
    );
    return 0;
  }

  if (args.has('--check')) {
    log(`check: version=${readVersion(asarPath)} fullyPatched=${isFullyPatched(status)}`);
    return isFullyPatched(status) ? 0 : 1;
  }

  // 默认 / --repatch
  if (isFullyPatched(status)) {
    log(`已在最新补丁状态（version=${readVersion(asarPath)}），跳过重打`);
    return 0;
  }

  log(`开始重打: installDir=${installDir} version=${readVersion(asarPath)}`);
  const result = await winFix.applyPatch({
    resourcesPath,
    platform: 'win32',
    skipPortCheck: true,
    updaterGuard: cfg.updaterGuard !== false,
    regionOnly: cfg.regionOnly === true,
    // 自己就住在 repatch 目录里，不要递归部署自己
    deployRepatch: false,
  });
  log(
    `重打完成: modules=${JSON.stringify(result.modules)} sha256=${result.sha256} ` +
      `version=${readVersion(asarPath)}`
  );
  if (!isFullyPatched(result)) {
    throw new Error(`重打后模块不全: ${JSON.stringify(result.modules)}`);
  }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      log(`[x] ${err && err.message}`);
      process.exit(2);
    });
}

module.exports = { readVersion, isFullyPatched, main };
