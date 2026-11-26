#!/usr/bin/env node
'use strict';

/**
 * Windows 地区限制修复 —— app.asar 补丁工具
 *
 * 与 macOS 侧的差异：macOS 构建独立 `哈基米.app` 副本、绝不碰官方包；Windows 官方包
 * 没有 codesign / ElectronAsarIntegrity 约束，且整套安装目录约 300MB+，因此这里采用
 * 「原地打补丁 + 首次备份 + 一键回退」，不复制第二份客户端。
 *
 * 用法：
 *   node windows/apply-region-fix.js                 打补丁
 *   node windows/apply-region-fix.js --status        查看状态
 *   node windows/apply-region-fix.js --rollback      回退到官方原版
 *   node windows/apply-region-fix.js --resources-path "<dir>"   指定 resources 目录
 *   node windows/apply-region-fix.js --json          以 JSON 输出结果
 */

const fs = require('fs');
const path = require('path');
const net = require('net');

const asarEngine = require('../payload/dist/asar-engine.js');
const core = require('./proxy-core.js');

const BACKUP_SUFFIX = '.bak';
const TMP_DIR_NAME = '.hakimi-win-tmp';
const PROXY_SOURCE = path.join(__dirname, 'patchProxy.js');
const CORE_SOURCE = path.join(__dirname, 'proxy-core.js');

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 定位 Antigravity 的 resources 目录。可按平台与注入的路径参数测试。
 * @returns {string|null}
 */
function resolveResourcesPath(opts = {}) {
  const platform = opts.platform || process.platform;
  if (opts.resourcesPath) return path.resolve(opts.resourcesPath);
  if (platform !== 'win32') return null;

  const localAppData = opts.localAppData || process.env.LOCALAPPDATA || '';
  const programFiles = opts.programFiles || process.env.ProgramFiles || 'C:\\Program Files';
  const candidates = [];

  if (localAppData) {
    candidates.push(path.join(localAppData, 'Programs', 'antigravity', 'resources'));
    candidates.push(path.join(localAppData, 'Programs', 'Antigravity', 'resources'));
    candidates.push(path.join(localAppData, 'Antigravity', 'resources'));
  }
  candidates.push(path.join(programFiles, 'Antigravity', 'resources'));

  const exists = opts.exists || ((p) => fs.existsSync(path.join(p, 'app.asar')));
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return candidates[0];
}

function assertWritable(file) {
  try {
    const fd = fs.openSync(file, 'r+');
    fs.closeSync(fd);
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM') {
      throw new Error('app.asar 被占用，请先完全退出 Antigravity（任务管理器里确认无残留 Antigravity 进程）后重试。');
    }
    if (err.code === 'EACCES') {
      throw new Error(`没有写入权限: ${file}`);
    }
    if (err.code === 'ENOENT') {
      throw new Error(`找不到 app.asar: ${file}（Antigravity 是否安装在此路径？可用 --resources-path 指定）`);
    }
    throw err;
  }
}

function isPortFree(port, opts = {}) {
  const probe = opts.probe;
  if (typeof probe === 'function') return Promise.resolve(probe(port));
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

async function assertPortsFree(ports, opts = {}) {
  if (opts.skipPortCheck) return;
  for (const [name, port] of Object.entries(ports)) {
    const free = await isPortFree(port, opts);
    if (!free) {
      throw new Error(`本地端口 ${port}（${name}）已被占用，反代会起不来。请先释放该端口或退出占用它的程序。`);
    }
  }
}

/** 备份 app.asar；若官方更新过（asar 比备份新），把旧备份归档，避免回写成旧版本。 */
function backupAsar(asarPath) {
  const bakPath = asarPath + BACKUP_SUFFIX;
  if (fs.existsSync(bakPath)) {
    const asarMtime = fs.statSync(asarPath).mtimeMs;
    const bakMtime = fs.statSync(bakPath).mtimeMs;
    if (asarMtime > bakMtime + 1000) {
      const archived = `${bakPath}.${stamp()}`;
      fs.renameSync(bakPath, archived);
      return { bakPath, created: true, archived };
    }
    return { bakPath, created: false, archived: null };
  }
  fs.copyFileSync(asarPath, bakPath);
  return { bakPath, created: true, archived: null };
}

/** 读取 asar 内文件文本 */
function readAsarText(asarPath, relPath) {
  try {
    return asarEngine.builtinAsar.extractFile(asarPath, relPath).toString('utf8');
  } catch (err) {
    return null;
  }
}

/** 是否已打过补丁 */
function isPatched(asarPath) {
  const lsDefaults = readAsarText(asarPath, core.LS_DEFAULTS_REL);
  if (!lsDefaults) return false;
  return lsDefaults.includes('127.0.0.1:');
}

/**
 * 打补丁。
 * @param {object} [options]
 * @param {string} [options.resourcesPath]
 * @param {string} [options.platform]
 * @param {boolean} [options.skipPortCheck]
 * @param {{cloudCode:number, apiServer:number}} [options.ports]
 */
async function applyRegionFix(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32' && !options.allowNonWindows) {
    throw new Error('此补丁仅适用于 Windows 版 Antigravity 桌面客户端。');
  }

  const resourcesPath = resolveResourcesPath(options);
  if (!resourcesPath) {
    throw new Error('无法定位 Antigravity resources 目录，请用 --resources-path 指定。');
  }
  const asarPath = path.join(resourcesPath, 'app.asar');
  if (!fs.existsSync(asarPath)) {
    throw new Error(`找不到 ${asarPath}`);
  }

  assertWritable(asarPath);
  const ports = options.ports || core.DEFAULT_PORTS;
  await assertPortsFree(ports, options);

  const backup = backupAsar(asarPath);
  const tmpDir = path.join(resourcesPath, TMP_DIR_NAME);
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });

  try {
    asarEngine.builtinAsar.extractAll(asarPath, tmpDir);

    fs.copyFileSync(PROXY_SOURCE, path.join(tmpDir, ...core.INJECTED_PROXY.split('/')));
    fs.copyFileSync(CORE_SOURCE, path.join(tmpDir, ...core.INJECTED_CORE.split('/')));
    const proxyMoved = true;

    const legacyFile = path.join(tmpDir, ...core.LEGACY_PROXY.split('/'));
    let legacyCleaned = false;
    if (fs.existsSync(legacyFile)) {
      fs.rmSync(legacyFile, { force: true });
      legacyCleaned = true;
    }

    const lsRel = core.LS_DEFAULTS_REL.split('/');
    const lsFile = path.join(tmpDir, ...lsRel);
    const lsText = fs.readFileSync(lsFile, 'utf8');
    const lsRewritten = core.rewriteLsDefaults(lsText, ports);
    if (lsRewritten.changed) {
      fs.writeFileSync(lsFile, lsRewritten.text, 'utf8');
    }
    const endpointsChanged = lsRewritten.changed;

    const mainRel = core.MAIN_REL.split('/');
    const mainFile = path.join(tmpDir, ...mainRel);
    const mainText = fs.readFileSync(mainFile, 'utf8');
    const legacyStrip = core.stripLegacyRequires(mainText);
    const mainRewritten = core.ensureMainRequire(legacyStrip.text);
    if (legacyStrip.changed || mainRewritten.changed) {
      fs.writeFileSync(mainFile, mainRewritten.text, 'utf8');
    }
    const requireChanged = mainRewritten.changed;

    // 保持官方 app.asar.unpacked 布局：原生/子进程用的目录不塞进包里
    asarEngine.builtinAsar.createPackageWithOptions(tmpDir, asarPath, {
      unpackDir: 'node_modules/chrome-devtools-mcp',
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });

    return {
      ok: true,
      status: 'patched',
      resourcesPath,
      asarPath,
      backupPath: backup.bakPath,
      backupCreated: backup.created,
      archivedBackup: backup.archived,
      endpointsChanged,
      requireChanged,
      legacyCleaned,
      proxyInjected: proxyMoved,
      ports,
    };
  } catch (err) {
    try {
      fs.copyFileSync(backup.bakPath, asarPath);
    } catch (restoreErr) {
      /* 保留原始错误 */
    }
    if (fs.existsSync(tmpDir)) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
    throw err;
  }
}

/** 回退：用备份覆盖 app.asar */
function rollbackRegionFix(options = {}) {
  const resourcesPath = resolveResourcesPath(options);
  if (!resourcesPath) throw new Error('无法定位 Antigravity resources 目录，请用 --resources-path 指定。');
  const asarPath = path.join(resourcesPath, 'app.asar');
  const bakPath = asarPath + BACKUP_SUFFIX;
  if (!fs.existsSync(bakPath)) {
    throw new Error(`没有找到 ${bakPath}，无法自动回退。`);
  }
  assertWritable(asarPath);
  fs.copyFileSync(bakPath, asarPath);
  fs.unlinkSync(bakPath);
  const tmpDir = path.join(resourcesPath, TMP_DIR_NAME);
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  return { ok: true, status: 'rolled-back', asarPath, backupPath: bakPath };
}

function statusRegionFix(options = {}) {
  const resourcesPath = resolveResourcesPath(options);
  if (!resourcesPath) {
    return { ok: false, status: 'not-found', resourcesPath: null };
  }
  const asarPath = path.join(resourcesPath, 'app.asar');
  if (!fs.existsSync(asarPath)) {
    return { ok: false, status: 'not-installed', resourcesPath, asarPath };
  }
  const bakPath = asarPath + BACKUP_SUFFIX;
  return {
    ok: true,
    status: isPatched(asarPath) ? 'patched' : 'vanilla',
    resourcesPath,
    asarPath,
    patched: isPatched(asarPath),
    backupPath: fs.existsSync(bakPath) ? bakPath : null,
  };
}

function parseArgs(argv) {
  const out = { mode: 'apply', json: false, resourcesPath: null, skipPortCheck: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--rollback') out.mode = 'rollback';
    else if (arg === '--status') out.mode = 'status';
    else if (arg === '--json') out.json = true;
    else if (arg === '--skip-port-check') out.skipPortCheck = true;
    else if (arg === '--resources-path') out.resourcesPath = argv[++i];
    else if (arg.startsWith('--resources-path=')) out.resourcesPath = arg.split('=').slice(1).join('=');
    else if (arg === '-h' || arg === '--help') out.mode = 'help';
    else throw new Error(`未知参数: ${arg}`);
  }
  return out;
}

function formatResult(mode, result) {
  if (mode === 'status') {
    if (!result.ok) return `[x] 未找到可用的 Antigravity 安装（status=${result.status}）`;
    return [
      `resources : ${result.resourcesPath}`,
      `补丁状态  : ${result.patched ? '已打补丁' : '官方原版'}`,
      `备份      : ${result.backupPath || '无'}`,
    ].join('\n');
  }
  if (mode === 'rollback') {
    return `[✓] 已还原官方原版 app.asar，可以启动 Antigravity 了`;
  }
  const lines = [];
  if (result.archivedBackup) lines.push(`[i] 检测到官方更新，旧备份已归档: ${path.basename(result.archivedBackup)}`);
  if (result.backupCreated) lines.push('[i] 已备份原始 app.asar -> app.asar.bak');
  if (result.proxyInjected) lines.push('[✓] 已注入 dist/hakimiRegionProxy.js + dist/hakimiRegionProxyCore.js');
  if (result.legacyCleaned) lines.push('[i] 已清理旧的 dist/patchProxy.js 注入（避免端口冲突）');
  lines.push(result.endpointsChanged ? '[✓] dist/lsDefaults.js 端点已指向本地反代' : '[i] dist/lsDefaults.js 已是本地端点，跳过');
  lines.push(result.requireChanged ? '[✓] dist/main.js 已加载反代模块' : '[i] dist/main.js 已包含反代模块，跳过');
  lines.push(`[✓] 补丁完成（端口 ${result.ports.cloudCode}/${result.ports.apiServer}），启动 Antigravity 即可`);
  lines.push('[i] 反代日志: %LOCALAPPDATA%\\Antigravity\\logs\\region-proxy.log');
  return lines.join('\n');
}

if (require.main === module) {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  if (parsed.mode === 'help') {
    console.log('用法: node windows/apply-region-fix.js [--status|--rollback] [--json] [--resources-path <dir>] [--skip-port-check]');
    process.exit(0);
  }

  const options = { resourcesPath: parsed.resourcesPath, skipPortCheck: parsed.skipPortCheck };

  (async () => {
    try {
      const result =
        parsed.mode === 'status'
          ? statusRegionFix(options)
          : parsed.mode === 'rollback'
            ? rollbackRegionFix(options)
            : await applyRegionFix(options);

      if (parsed.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatResult(parsed.mode, result));
      }
      process.exit(result.ok ? 0 : 1);
    } catch (err) {
      if (parsed.json) {
        console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
      } else {
        console.error(`[x] ${err.message}`);
      }
      process.exit(1);
    }
  })();
}

module.exports = {
  resolveResourcesPath,
  backupAsar,
  isPatched,
  isPortFree,
  applyRegionFix,
  rollbackRegionFix,
  statusRegionFix,
  parseArgs,
  formatResult,
};
