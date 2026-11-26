#!/usr/bin/env node
'use strict';

/**
 * 构建独立的 Windows「哈基米」副本。
 *
 * macOS 侧是复制官方包成 `哈基米.app` 再改 asar；Windows 侧同理：把整个安装目录复制到
 * 另一个文件夹，只在副本里打补丁，官方安装保持原版。两份共享 userData（登录态、会话），
 * 所以登录一次两边都能用。
 *
 * 用法：
 *   node windows/build-standalone-win.js                     # 默认装到 %LOCALAPPDATA%\Programs\hakimi
 *   node windows/build-standalone-win.js --dest "D:\hakimi"   # 指定目标目录
 *   node windows/build-standalone-win.js --force              # 目标已存在时覆盖
 *   node windows/build-standalone-win.js --no-updater-guard   # 不注入更新守卫
 *   node windows/build-standalone-win.js --status             # 只读：查看副本状态
 *   node windows/build-standalone-win.js --rollback           # 删除独立副本
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const asarEngine = require('../payload/dist/asar-engine.js');
const apply = require('./apply-hakimi-win.js');

const MARKER_NAME = '.hakimi-standalone.json';

function defaultSourceInstall() {
  const localAppData = process.env.LOCALAPPDATA || '';
  if (!localAppData) throw new Error('无法确定 LOCALAPPDATA，请用 --source 指定官方安装目录');
  return path.join(localAppData, 'Programs', 'antigravity');
}

function defaultDestInstall(opts = {}) {
  const localAppData = opts.localAppData || process.env.LOCALAPPDATA || '';
  return path.join(localAppData, 'Programs', 'hakimi');
}

function assertInstallDir(dir, label) {
  const exe = path.join(dir, 'Antigravity.exe');
  const asar = path.join(dir, 'resources', 'app.asar');
  if (!fs.existsSync(asar)) throw new Error(`${label} 不是有效的 Antigravity 安装目录（缺少 resources\\app.asar）: ${dir}`);
  return { exe, asar };
}

/** 读 asar 内 package.json 的版本号，仅用于打印。 */
function readAsarVersion(asarPath) {
  try {
    const pkg = JSON.parse(asarEngine.builtinAsar.extractFile(asarPath, 'package.json').toString('utf8'));
    return pkg.version || '';
  } catch {
    return '';
  }
}

/** 选择一份官方原版 asar 作为打包源。 */
function resolveCleanAsar(sourceInstall, explicitCleanAsar) {
  if (explicitCleanAsar) {
    const p = path.resolve(explicitCleanAsar);
    if (!fs.existsSync(p)) throw new Error(`找不到 --clean-asar: ${p}`);
    if (!apply.isClean(p)) throw new Error('--clean-asar 指定的 asar 已含注入，不是官方原版');
    return p;
  }
  const asar = path.join(sourceInstall, 'resources', 'app.asar');
  const bak = `${asar}.bak`;
  if (fs.existsSync(bak) && apply.isClean(bak)) return bak;
  if (apply.isClean(asar)) return asar;
  throw new Error(
    '官方安装里的 app.asar 已被打过补丁且没有干净的 app.asar.bak，无法作为独立副本的源。' +
      '请用 --clean-asar 指定一份官方原版 asar（例如从安装包解出来的那份）。'
  );
}

/** robocopy 比 fs.cpSync 快很多；退出码 0-7 都算成功。 */
function copyInstallDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const r = spawnSync(
    'robocopy',
    [src, dest, '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1'],
    { windowsHide: true, encoding: 'utf8' }
  );
  if (r.error) {
    // 非 Windows 或 robocopy 不可用：退回纯 Node 递归复制
    fs.cpSync(src, dest, { recursive: true, force: true });
    return { tool: 'fs.cpSync', code: 0 };
  }
  const code = r.status === null ? 1 : r.status;
  if (code >= 8) {
    throw new Error(`复制安装目录失败 (robocopy exit=${code}): ${(r.stdout || '').trim().slice(-400)}`);
  }
  return { tool: 'robocopy', code };
}

/** 清掉从官方安装带过来的补丁残留，避免副本一上来就是脏状态。 */
function cleanCopiedResources(resourcesPath) {
  const removed = [];
  for (const name of fs.readdirSync(resourcesPath)) {
    const isPrev = name.startsWith('app.asar.prev-') || name.startsWith('.hakimi-win-');
    if (!isPrev) continue;
    try {
      fs.rmSync(path.join(resourcesPath, name), { recursive: true, force: true });
      removed.push(name);
    } catch {}
  }
  return removed;
}

function readMarker(destInstall) {
  const marker = path.join(destInstall, MARKER_NAME);
  if (!fs.existsSync(marker)) return null;
  try {
    return JSON.parse(fs.readFileSync(marker, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 构建独立副本。
 * @param {object} [opts]
 * @param {string} [opts.source] 官方安装目录
 * @param {string} [opts.dest] 目标目录
 * @param {boolean} [opts.force]
 * @param {boolean} [opts.updaterGuard]
 * @param {string} [opts.cleanAsar]
 */
async function buildStandalone(opts = {}) {
  const sourceInstall = path.resolve(String(opts.source || defaultSourceInstall()));
  const destInstall = path.resolve(String(opts.dest || defaultDestInstall(opts)));
  const source = assertInstallDir(sourceInstall, '--source');

  if (!fs.existsSync(source.exe)) throw new Error(`官方安装缺少 Antigravity.exe: ${sourceInstall}`);
  if (sourceInstall === destInstall) throw new Error('目标目录不能与官方安装目录相同');

  if (fs.existsSync(destInstall)) {
    if (!opts.force) {
      throw new Error(`目标目录已存在: ${destInstall}（加 --force 覆盖，或 --dest 换一个目录）`);
    }
    fs.rmSync(destInstall, { recursive: true, force: true });
  }

  const cleanAsar = resolveCleanAsar(sourceInstall, opts.cleanAsar);
  const sourceVersion = readAsarVersion(cleanAsar);
  const copy = copyInstallDir(sourceInstall, destInstall);

  const destResources = path.join(destInstall, 'resources');
  const removed = cleanCopiedResources(destResources);

  // 用干净原版覆盖副本的备份位，applyPatch 会以它为源重新打包
  const destBak = path.join(destResources, 'app.asar.bak');
  fs.copyFileSync(cleanAsar, destBak);

  const applied = await apply.applyPatch({
    resourcesPath: destResources,
    platform: opts.platform || 'win32',
    skipPortCheck: true,
    updaterGuard: opts.updaterGuard !== false,
    allowNonWindows: Boolean(opts.allowNonWindows),
  });

  const marker = {
    builtAt: new Date().toISOString(),
    sourceInstall,
    destInstall,
    officialVersion: sourceVersion,
    updaterGuard: applied.modules.updaterGuard,
    modules: applied.modules,
    sha256: applied.sha256,
    copyTool: copy.tool,
  };
  fs.writeFileSync(path.join(destInstall, MARKER_NAME), `${JSON.stringify(marker, null, 2)}\n`, 'utf8');

  // applyPatch 会留一份 app.asar.prev-* 兜底副本；独立副本已经整体可重建，不必占这份空间
  const removedAfterApply = cleanCopiedResources(destResources);

  const sizeBytes = dirSize(destInstall);
  return {
    ok: true,
    status: 'built',
    destInstall,
    exePath: path.join(destInstall, 'Antigravity.exe'),
    officialVersion: sourceVersion,
    modules: applied.modules,
    sha256: applied.sha256,
    removedJunk: [...removed, ...removedAfterApply],
    sizeMB: Number((sizeBytes / 1024 / 1024).toFixed(1)),
  };
}

function dirSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(p);
    else if (entry.isFile()) {
      try {
        total += fs.statSync(p).size;
      } catch {}
    }
  }
  return total;
}

/** 删除独立副本（只认带 marker 的目录，防误删）。 */
function rollbackStandalone(opts = {}) {
  const destInstall = path.resolve(String(opts.dest || defaultDestInstall(opts)));
  if (!fs.existsSync(destInstall)) return { ok: true, status: 'absent', destInstall };
  const marker = readMarker(destInstall);
  if (!marker && !opts.force) {
    throw new Error(`${destInstall} 不是本工具构建的独立副本（缺少 ${MARKER_NAME}），拒绝删除。确认无误可加 --force。`);
  }
  fs.rmSync(destInstall, { recursive: true, force: true });
  return { ok: true, status: 'removed', destInstall };
}

function statusStandalone(opts = {}) {
  const destInstall = path.resolve(String(opts.dest || defaultDestInstall(opts)));
  if (!fs.existsSync(destInstall)) return { ok: true, status: 'absent', destInstall };
  const marker = readMarker(destInstall);
  const asar = path.join(destInstall, 'resources', 'app.asar');
  const inj = fs.existsSync(asar) ? apply.detectInjection(asar) : null;
  return {
    ok: true,
    status: marker ? 'built' : 'unknown',
    destInstall,
    exePath: path.join(destInstall, 'Antigravity.exe'),
    officialVersion: marker?.officialVersion || null,
    builtAt: marker?.builtAt || null,
    modules: {
      region: Boolean(inj?.region && inj?.regionProxyFile),
      meter: Boolean(inj?.meter && inj?.meterPreload),
      chinese: Boolean(inj?.chinese),
      updaterGuard: Boolean(inj?.updaterGuard),
    },
  };
}

function parseArgs(argv) {
  const out = { mode: 'build', json: false, source: null, dest: null, force: false, updaterGuard: true, cleanAsar: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--status') out.mode = 'status';
    else if (arg === '--rollback') out.mode = 'rollback';
    else if (arg === '--json') out.json = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--no-updater-guard') out.updaterGuard = false;
    else if (arg === '--source') out.source = argv[++i];
    else if (arg.startsWith('--source=')) out.source = arg.split('=').slice(1).join('=');
    else if (arg === '--dest') out.dest = argv[++i];
    else if (arg.startsWith('--dest=')) out.dest = arg.split('=').slice(1).join('=');
    else if (arg === '--clean-asar') out.cleanAsar = argv[++i];
    else if (arg === '-h' || arg === '--help') out.mode = 'help';
    else throw new Error(`未知参数: ${arg}`);
  }
  return out;
}

function formatResult(mode, result) {
  if (mode === 'status') {
    if (result.status === 'absent') return '[i] 还没有构建独立副本';
    const on = (v) => (v ? '已启用' : '未启用');
    return [
      `独立副本  : ${result.destInstall}`,
      `启动方式  : ${result.exePath}`,
      `官方版本  : ${result.officialVersion || '未知'}`,
      `构建时间  : ${result.builtAt || '未知'}`,
      `地区解锁  : ${on(result.modules.region)}`,
      `用量统计  : ${on(result.modules.meter)}`,
      `界面汉化  : ${on(result.modules.chinese)}`,
      `更新接管  : ${on(result.modules.updaterGuard)}`,
    ].join('\n');
  }
  if (mode === 'rollback') {
    return result.status === 'absent' ? '[i] 没有可删除的独立副本' : `[✓] 已删除独立副本: ${result.destInstall}`;
  }
  const lines = [
    `[✓] 独立副本已构建: ${result.destInstall}`,
    `[✓] 启动: ${result.exePath}`,
    `[i] 基于官方版本 ${result.officialVersion || '未知'}，体积 ${result.sizeMB} MB`,
  ];
  if (result.modules.region) lines.push('[✓] 已内置地区解锁');
  if (result.modules.meter) lines.push('[✓] 已内置用量统计');
  if (result.modules.chinese) lines.push('[✓] 已内置界面汉化');
  if (result.modules.updaterGuard) lines.push('[✓] 已内置更新接管（只检查版本，不自动安装）');
  if (result.removedJunk.length) lines.push(`[i] 已清理复制过来的补丁残留: ${result.removedJunk.join(', ')}`);
  lines.push('[i] 与官方安装共享 userData，登录态/会话通用；两份不要同时启动（Electron 单实例锁）');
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
    console.log(
      '用法: node windows/build-standalone-win.js [--status|--rollback] [--dest <dir>] [--source <dir>] [--clean-asar <file>] [--force] [--no-updater-guard] [--json]'
    );
    process.exit(0);
  }

  const options = {
    source: parsed.source,
    dest: parsed.dest,
    force: parsed.force,
    updaterGuard: parsed.updaterGuard,
    cleanAsar: parsed.cleanAsar,
  };

  (async () => {
    try {
      const result =
        parsed.mode === 'status'
          ? statusStandalone(options)
          : parsed.mode === 'rollback'
            ? rollbackStandalone(options)
            : await buildStandalone(options);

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
  defaultSourceInstall,
  defaultDestInstall,
  resolveCleanAsar,
  copyInstallDir,
  cleanCopiedResources,
  buildStandalone,
  rollbackStandalone,
  statusStandalone,
  parseArgs,
  formatResult,
  MARKER_NAME,
};
