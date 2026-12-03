'use strict';

/**
 * 部署「补丁自恢复」目录。
 *
 * 官方更新会把 resources 整个换掉，任何放在 asar 里的钩子都会一起消失。所以重打器
 * 必须住在**安装目录之外**：`%LOCALAPPDATA%\AntigravityContextMeter\repatch\`。
 *
 * 该目录里放的是自包含的一套：
 *   repatch/windows/{repatch.js, apply-hakimi-win.js, pack-hakimi-win.js,
 *                    updater-guard.js, updater-takeover.js, proxy-core.js,
 *                    patchProxy.js, update-runner.ps1}
 *   repatch/payload/dist/**            （注入管线的全部 payload，约 1.8MB）
 *   repatch/config.json                （安装目录、端口、模块开关）
 *
 * 运行时不需要用户机器上有 Node：update-runner.ps1 会用**新版 Antigravity.exe 的
 * ELECTRON_RUN_AS_NODE 模式**来跑 repatch.js（Electron 自带 Node runtime）。
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const WINDOWS_DIR = path.join(REPO_ROOT, 'windows');
const PAYLOAD_DIR = path.join(REPO_ROOT, 'payload', 'dist');

/** 需要跟着部署走的 windows 侧文件。 */
const WINDOWS_FILES = [
  'repatch.js',
  'apply-hakimi-win.js',
  'pack-hakimi-win.js',
  'updater-guard.js',
  'updater-takeover.js',
  'updater-apply.js',
  'proxy-core.js',
  'patchProxy.js',
  'deploy-repatch.js',
  'update-runner.ps1',
];

function defaultBaseDir(env = process.env) {
  const localAppData = env.LOCALAPPDATA || '';
  if (!localAppData) throw new Error('缺少 LOCALAPPDATA，无法定位部署目录');
  return path.join(localAppData, 'AntigravityContextMeter', 'repatch');
}

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) writeFileWithBom(from, to);
  }
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * PowerShell 5.1（系统自带 powershell.exe）按 ANSI 解析无 BOM 的 .ps1，
 * 脚本里的中文会让引号配对错乱直接报 ParserError。所以部署 .ps1 时统一补 UTF-8 BOM。
 */
function writeFileWithBom(from, to) {
  const buf = fs.readFileSync(from);
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const needsBom = from.toLowerCase().endsWith('.ps1') && !hasBom;
  fs.writeFileSync(to, needsBom ? Buffer.concat([UTF8_BOM, buf]) : buf);
}

/**
 * 部署（或刷新）repatch 目录。
 * @param {object} opts
 * @param {string} opts.installDir   Antigravity 安装目录（含 Antigravity.exe）
 * @param {string} [opts.baseDir]    repatch 目录，默认 %LOCALAPPDATA%\AntigravityContextMeter\repatch
 * @param {object} [opts.ports]
 * @param {boolean} [opts.updaterGuard]
 * @param {boolean} [opts.regionOnly]
 * @returns {{ok:true, baseDir:string, files:number, configPath:string}}
 */
function deployRepatch(opts = {}) {
  const installDir = opts.installDir || path.dirname(path.dirname(path.resolve(opts.resourcesPath || '')));
  if (!installDir || !fs.existsSync(installDir)) {
    throw new Error(`安装目录不存在: ${installDir}`);
  }
  const baseDir = opts.baseDir || defaultBaseDir();

  // 只保留 windows/ 与 payload/，避免把上次的残留脚本留着
  fs.rmSync(baseDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(baseDir, 'windows'), { recursive: true });

  let files = 0;
  for (const name of WINDOWS_FILES) {
    const src = path.join(WINDOWS_DIR, name);
    if (!fs.existsSync(src)) throw new Error(`缺少部署文件: ${src}`);
    writeFileWithBom(src, path.join(baseDir, 'windows', name));
    files++;
  }

  copyTree(PAYLOAD_DIR, path.join(baseDir, 'payload', 'dist'));

  const config = {
    installDir,
    ports: opts.ports || { cloudCode: 28888, apiServer: 28889 },
    updaterGuard: opts.updaterGuard !== false,
    regionOnly: opts.regionOnly === true,
    deployedAt: new Date().toISOString(),
  };
  const configPath = path.join(baseDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

  return { ok: true, baseDir, files, configPath };
}

/** 是否已部署（runner 所需的最小文件集合存在）。 */
function isDeployed(baseDir = defaultBaseDir()) {
  return (
    fs.existsSync(path.join(baseDir, 'config.json')) &&
    fs.existsSync(path.join(baseDir, 'windows', 'repatch.js')) &&
    fs.existsSync(path.join(baseDir, 'windows', 'update-runner.ps1')) &&
    fs.existsSync(path.join(baseDir, 'payload', 'dist', 'asar-engine.js'))
  );
}

module.exports = {
  WINDOWS_FILES,
  defaultBaseDir,
  deployRepatch,
  isDeployed,
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  const argOf = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : null;
  };
  const baseDir = argOf('--base-dir') || defaultBaseDir();
  let installDir = argOf('--install-dir');
  if (!installDir) {
    try {
      installDir = JSON.parse(fs.readFileSync(path.join(baseDir, 'config.json'), 'utf8')).installDir;
    } catch {}
  }
  if (!installDir) {
    console.error('用法: node windows/deploy-repatch.js --install-dir "<Antigravity 安装目录>" [--base-dir "<repatch 目录>"]');
    process.exit(2);
  }
  try {
    const res = deployRepatch({ installDir, baseDir });
    console.log(JSON.stringify(res, null, 2));
  } catch (err) {
    console.error(`[x] ${err.message}`);
    process.exit(1);
  }
}
