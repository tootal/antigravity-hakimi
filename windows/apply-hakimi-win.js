#!/usr/bin/env node
'use strict';

/**
 * Windows 一键补丁：地区解锁 + Context Meter（Token 统计/额度卡片）+ 简体中文汉化。
 *
 * 与 macOS 侧差异：macOS 构建独立 `哈基米.app` 副本、绝不碰官方包；Windows 官方包没有
 * codesign / ElectronAsarIntegrity 约束，且安装目录 300MB+，因此这里「原地打补丁 + 首次备份 + 一键回退」。
 *
 * 用法：
 *   node windows/apply-hakimi-win.js                  打补丁（地区解锁 + 用量 + 汉化）
 *   node windows/apply-hakimi-win.js --status         查看状态
 *   node windows/apply-hakimi-win.js --rollback       回退到官方原版
 *   node windows/apply-hakimi-win.js --region-only    只打地区解锁（不打 meter / 汉化）
 *   node windows/apply-hakimi-win.js --resources-path "<dir>"   指定 resources 目录
 *   node windows/apply-hakimi-win.js --json           以 JSON 输出
 */

const fs = require('fs');
const path = require('path');
const net = require('net');

const asarEngine = require('../payload/dist/asar-engine.js');
const installer = require('../payload/dist/modular-installer.js');
const { TAGS } = installer;
const core = require('./proxy-core.js');
const packer = require('./pack-hakimi-win.js');
const updaterGuard = require('./updater-guard.js');
const updaterTakeover = require('./updater-takeover.js');
const updaterApply = require('./updater-apply.js');
const deployer = require('./deploy-repatch.js');

const BACKUP_SUFFIX = '.bak';
const ROLLBACK_COPY_PREFIX = 'app.asar.prev-';

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 定位 Antigravity 的 resources 目录。 */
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

function readAsarText(asarPath, relPath) {
  try {
    return asarEngine.builtinAsar.extractFile(asarPath, relPath).toString('utf8');
  } catch {
    return '';
  }
}

/** app.asar 里已有哪些注入（用于判断能否当作干净源） */
function detectInjection(asarPath) {
  const utils = readAsarText(asarPath, 'dist/utils.js');
  const preload = readAsarText(asarPath, 'dist/preload.js');
  const mainJs = readAsarText(asarPath, core.MAIN_REL);
  const lsDefaults = readAsarText(asarPath, core.LS_DEFAULTS_REL);
  const updaterJs = readAsarText(asarPath, 'dist/updater.js');
  const ipcJs = readAsarText(asarPath, 'dist/ipcHandlers.js');
  const files = (() => {
    try {
      return asarEngine.builtinAsar.listPackage(asarPath);
    } catch {
      return [];
    }
  })();

  return {
    meter: utils.includes(TAGS.METER_UTILS_START),
    meterPreload: preload.includes(TAGS.METER_PRELOAD_START),
    chinese: preload.includes(TAGS.CHINESE_START),
    updaterGuard: updaterGuard.isUpdaterGuarded(updaterJs),
    updaterTakeover: updaterTakeover.isUpdaterTakeoverInstalled(updaterJs),
    updaterApply: updaterApply.isUpdaterApplyPatched(ipcJs),
    network: mainJs.includes(TAGS.NETWORK_INIT_START) && files.includes('/dist/hakimi-network.js'),
    region: lsDefaults.includes('127.0.0.1:'),
    regionProxyFile: files.includes(`/${core.INJECTED_PROXY}`),
    legacyProxyFile: files.includes(`/${core.LEGACY_PROXY}`),
  };
}

function isClean(asarPath) {
  const inj = detectInjection(asarPath);
  return (
    !inj.meter &&
    !inj.meterPreload &&
    !inj.chinese &&
    !inj.updaterGuard &&
    !inj.updaterTakeover &&
    !inj.updaterApply &&
    !inj.network &&
    !inj.region &&
    !inj.regionProxyFile &&
    !inj.legacyProxyFile
  );
}

/**
 * 选出「官方原版」作为打包源，并维护 app.asar.bak。
 * 规则：干净且最新的那份当源；脏的那份不动（只在回退时用干净 bak）。
 */
function chooseSourceAsar(asarPath) {
  const bakPath = asarPath + BACKUP_SUFFIX;
  const hasBak = fs.existsSync(bakPath);
  const asarClean = isClean(asarPath);
  const bakClean = hasBak && isClean(bakPath);

  if (asarClean && bakClean) {
    if (fs.statSync(asarPath).mtimeMs > fs.statSync(bakPath).mtimeMs + 1000) {
      // 官方更新过：把旧备份归档，用新 asar 当源
      const archived = `${bakPath}.${stamp()}`;
      fs.renameSync(bakPath, archived);
      fs.copyFileSync(asarPath, bakPath);
      return { sourceAsar: asarPath, bakPath, archived };
    }
    return { sourceAsar: asarPath, bakPath, archived: null };
  }

  if (bakClean) {
    // 当前 asar 已被打过补丁（例如官方更新后又被旧版本打过），回到干净备份重打
    return { sourceAsar: bakPath, bakPath, archived: null };
  }

  if (asarClean) {
    if (hasBak) {
      const archived = `${bakPath}.${stamp()}`;
      fs.renameSync(bakPath, archived);
      fs.copyFileSync(asarPath, bakPath);
      return { sourceAsar: asarPath, bakPath, archived };
    }
    fs.copyFileSync(asarPath, bakPath);
    return { sourceAsar: asarPath, bakPath, archived: null, backupCreated: true };
  }

  throw new Error(
    '当前 app.asar 和 app.asar.bak 都不是官方原版，无法安全重打。请用 --source-asar 指定一份官方原版 app.asar。'
  );
}

/** 原子写入：先写临时文件再改名，避免中断后留下半个 asar。 */
function writeAsarAtomically(resourcesPath, asarPath, build) {
  const tmpAsar = path.join(resourcesPath, `.hakimi-win-${process.pid}.app.asar`);
  try {
    build(tmpAsar);
    fs.copyFileSync(asarPath, path.join(resourcesPath, `${ROLLBACK_COPY_PREFIX}${stamp()}`));
    fs.copyFileSync(tmpAsar, asarPath);
  } finally {
    if (fs.existsSync(tmpAsar)) {
      try {
        fs.rmSync(tmpAsar, { force: true });
      } catch {}
    }
  }
}

/**
 * 打补丁。
 * @param {object} [options]
 * @param {string} [options.resourcesPath]
 * @param {string} [options.sourceAsar] 指定官方原版 asar
 * @param {string} [options.platform]
 * @param {boolean} [options.regionOnly] 只做地区解锁
 * @param {boolean} [options.skipPortCheck]
 */
async function applyPatch(options = {}) {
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

  let sourceAsar;
  let bakPath;
  let archived = null;
  let backupCreated = false;

  if (options.sourceAsar) {
    sourceAsar = path.resolve(options.sourceAsar);
    if (!fs.existsSync(sourceAsar)) throw new Error(`找不到指定的原版 asar: ${sourceAsar}`);
    if (!isClean(sourceAsar)) throw new Error('--source-asar 指定的文件不是官方原版（已含注入）');
    bakPath = asarPath + BACKUP_SUFFIX;
    if (!fs.existsSync(bakPath) || !isClean(bakPath)) {
      fs.copyFileSync(sourceAsar, bakPath);
      backupCreated = true;
    }
  } else {
    const chosen = chooseSourceAsar(asarPath);
    sourceAsar = chosen.sourceAsar;
    bakPath = chosen.bakPath;
    archived = chosen.archived;
    backupCreated = Boolean(chosen.backupCreated);
  }

  const regionOnly = Boolean(options.regionOnly);

  let packed = null;
  writeAsarAtomically(resourcesPath, asarPath, (tmpAsar) => {
    packed = regionOnly
      ? packer.packRegionOnly({ srcAsar: sourceAsar, destAsar: tmpAsar, ports })
      : packer.packHakimiWinAsar({
          srcAsar: sourceAsar,
          destAsar: tmpAsar,
          ports,
          updaterGuard: options.updaterGuard !== false,
        });
  });

  const inj = detectInjection(asarPath);

  // 部署「补丁自恢复」目录：官方更新后由 update-runner.ps1 调用它重打。
  // 没有 Antigravity.exe 的目录（例如单测用的临时 resources）直接跳过，避免污染。
  let repatch = null;
  if (options.deployRepatch !== false) {
    try {
      const installDir = path.dirname(resourcesPath);
      if (fs.existsSync(path.join(installDir, 'Antigravity.exe'))) {
        repatch = deployer.deployRepatch({
          installDir,
          baseDir: options.repatchBaseDir,
          ports,
          updaterGuard: options.updaterGuard !== false,
          regionOnly,
        });
      } else {
        repatch = { ok: false, skipped: true, reason: '安装目录没有 Antigravity.exe' };
      }
    } catch (err) {
      repatch = { ok: false, error: err.message };
    }
  }

  return {
    ok: true,
    status: 'patched',
    resourcesPath,
    asarPath,
    sourceAsar,
    backupPath: bakPath,
    backupCreated,
    archivedBackup: archived,
    ports,
    modules: {
      meter: inj.meter && inj.meterPreload,
      chinese: inj.chinese,
      network: inj.network,
      region: inj.region && inj.regionProxyFile,
      updaterGuard: inj.updaterGuard,
      updaterTakeover: inj.updaterTakeover,
      updaterApply: inj.updaterApply,
    },
    repatch,
    checks: packed ? packed.checks : undefined,
    sha256: packed ? packed.sha256 : undefined,
  };
}

/** 回退：用备份覆盖 app.asar */
function rollbackPatch(options = {}) {
  const resourcesPath = resolveResourcesPath(options);
  if (!resourcesPath) throw new Error('无法定位 Antigravity resources 目录，请用 --resources-path 指定。');
  const asarPath = path.join(resourcesPath, 'app.asar');
  const bakPath = asarPath + BACKUP_SUFFIX;
  if (!fs.existsSync(bakPath)) throw new Error(`没有找到 ${bakPath}，无法自动回退。`);
  assertWritable(asarPath);
  fs.copyFileSync(bakPath, asarPath);
  return { ok: true, status: 'rolled-back', asarPath, backupPath: bakPath };
}

function statusPatch(options = {}) {
  const resourcesPath = resolveResourcesPath(options);
  if (!resourcesPath) return { ok: false, status: 'not-found', resourcesPath: null };
  const asarPath = path.join(resourcesPath, 'app.asar');
  if (!fs.existsSync(asarPath)) return { ok: false, status: 'not-installed', resourcesPath, asarPath };

  const bakPath = asarPath + BACKUP_SUFFIX;
  const inj = detectInjection(asarPath);
  const any =
    inj.meter ||
    inj.meterPreload ||
    inj.chinese ||
    inj.network ||
    inj.region ||
    inj.regionProxyFile ||
    inj.legacyProxyFile ||
    inj.updaterTakeover;

  return {
    ok: true,
    status: any ? 'patched' : 'vanilla',
    resourcesPath,
    asarPath,
    patched: any,
    backupPath: fs.existsSync(bakPath) ? bakPath : null,
    modules: {
      meter: inj.meter && inj.meterPreload,
      chinese: inj.chinese,
      network: inj.network,
      region: inj.region && inj.regionProxyFile,
      updaterGuard: inj.updaterGuard,
      updaterTakeover: inj.updaterTakeover,
      updaterApply: inj.updaterApply,
    },
    repatchDeployed: (() => {
      try {
        return deployer.isDeployed(options.repatchBaseDir);
      } catch {
        return false;
      }
    })(),
    legacyInjection: inj.legacyProxyFile,
    asarSize: fs.statSync(asarPath).size,
  };
}

function parseArgs(argv) {
  const out = {
    mode: 'apply',
    json: false,
    resourcesPath: null,
    sourceAsar: null,
    skipPortCheck: false,
    regionOnly: false,
    updaterGuard: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--rollback') out.mode = 'rollback';
    else if (arg === '--status') out.mode = 'status';
    else if (arg === '--json') out.json = true;
    else if (arg === '--skip-port-check') out.skipPortCheck = true;
    else if (arg === '--region-only') out.regionOnly = true;
    else if (arg === '--no-updater-guard') out.updaterGuard = false;
    else if (arg === '--resources-path') out.resourcesPath = argv[++i];
    else if (arg.startsWith('--resources-path=')) out.resourcesPath = arg.split('=').slice(1).join('=');
    else if (arg === '--source-asar') out.sourceAsar = argv[++i];
    else if (arg === '-h' || arg === '--help') out.mode = 'help';
    else throw new Error(`未知参数: ${arg}`);
  }
  return out;
}

function formatResult(mode, result) {
  if (mode === 'status') {
    if (!result.ok) return `[x] 未找到可用的 Antigravity 安装（status=${result.status}）`;
    const mods = result.modules || {};
    const on = (v) => (v ? '已启用' : '未启用');
    return [
      `安装目录  : ${result.resourcesPath}`,
      `补丁状态  : ${result.patched ? '已打补丁' : '官方原版'}`,
      `地区解锁  : ${on(mods.region)}`,
      `用量统计  : ${on(mods.meter)}`,
      `界面汉化  : ${on(mods.chinese)}`,
      `网络代理  : ${on(mods.network)}`,
      `更新守卫  : ${on(mods.updaterGuard)}`,
      `更新接管  : ${on(mods.updaterTakeover)}`,
      `下载兜底  : ${on(mods.updaterApply)}`,
      `自恢复    : ${on(result.repatchDeployed)}`,
      result.legacyInjection ? '遗留注入  : 检测到旧版 dist/patchProxy.js，建议重跑一次补丁清理' : null,
      `备份      : ${result.backupPath || '无'}`,
      `app.asar  : ${(result.asarSize / 1024 / 1024).toFixed(2)} MB`,
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (mode === 'rollback') {
    return '[✓] 已还原官方原版 app.asar，可以启动 Antigravity 了';
  }
  const lines = [];
  if (result.archivedBackup) lines.push(`[i] 检测到官方更新，旧备份已归档: ${path.basename(result.archivedBackup)}`);
  if (result.backupCreated) lines.push('[i] 已备份官方原版 app.asar -> app.asar.bak');
  lines.push(`[✓] 打包源: ${path.basename(result.sourceAsar)}`);
  if (result.modules?.region) lines.push(`[✓] 地区解锁：dist/lsDefaults.js 已指向本地反代（端口 ${result.ports.cloudCode}/${result.ports.apiServer}）`);
  if (result.modules?.meter) lines.push('[✓] 用量统计：Context Meter 已注入（dist/meter-main.js 等 20+ 模块）');
  if (result.modules?.chinese) lines.push('[✓] 界面汉化：简体中文词表已注入 preload');
  if (result.modules?.network) lines.push('[✓] 网络代理：配置页的自定义 HTTP 代理会在入口最早生效（供语言服务继承）');
  if (result.modules?.updaterGuard) lines.push('[✓] 更新守卫：保留版本检查与自动下载，仅关闭退出时自动安装（安装仍需手动点「重启以更新」）');
  if (result.modules?.updaterTakeover) lines.push('[✓] 更新接管：点「重启以更新」时自动「安装 → 重打补丁 → 拉起新版」，不会再掉补丁');
  if (result.modules?.updaterApply) lines.push('[✓] 下载兜底：已下载时复用缓存直接就绪，未下载时补触发下载，下载完自动变成「重启以更新」');
  if (result.repatch && result.repatch.ok) {
    lines.push(`[✓] 自恢复已部署: ${result.repatch.baseDir}`);
  } else if (result.repatch && result.repatch.error) {
    lines.push(`[!] 自恢复部署失败（更新后会掉补丁，需手动重跑）: ${result.repatch.error}`);
  }
  lines.push('[✓] 补丁完成，启动 Antigravity 即可（首次启动稍慢，meter 要初始化状态目录）');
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
    console.log('用法: node windows/apply-hakimi-win.js [--status|--rollback] [--region-only] [--no-updater-guard] [--json] [--resources-path <dir>] [--skip-port-check]');
    process.exit(0);
  }

  const options = {
    resourcesPath: parsed.resourcesPath,
    sourceAsar: parsed.sourceAsar,
    skipPortCheck: parsed.skipPortCheck,
    regionOnly: parsed.regionOnly,
    updaterGuard: parsed.updaterGuard,
  };

  (async () => {
    try {
      const result =
        parsed.mode === 'status'
          ? statusPatch(options)
          : parsed.mode === 'rollback'
            ? rollbackPatch(options)
            : await applyPatch(options);

      if (parsed.json) console.log(JSON.stringify(result, null, 2));
      else console.log(formatResult(parsed.mode, result));
      process.exit(result.ok ? 0 : 1);
    } catch (err) {
      if (parsed.json) console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
      else console.error(`[x] ${err.message}`);
      process.exit(1);
    }
  })();
}

module.exports = {
  resolveResourcesPath,
  isPortFree,
  detectInjection,
  isClean,
  chooseSourceAsar,
  applyPatch,
  rollbackPatch,
  statusPatch,
  parseArgs,
  formatResult,
};
