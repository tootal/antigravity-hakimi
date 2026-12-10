'use strict';

/**
 * Windows 版 hakimi 打包器：把上游的 meter / 汉化注入管线跑在 Windows 的 app.asar 上。
 *
 * 与 macOS 的 `payload/dist/hakimi-asar-packer.js` 差异：
 *  - 不注入 Remote SSH（`bootstrapScript.js` / `remoteManager.js`）——Windows 端不用这条通道；
 *  - 不包装 `dist/updater.js`——那是 Squirrel.Mac 的接管，Windows 走 Squirrel.Windows，包装会打断原生更新；
 *  - 不替换图标（`.icns` 属 macOS）；
 *  - 额外注入地区解锁反代（与 `apply-hakimi-win.js` 的端点重定向配套）；
 *  - 校验改用本模块自己的 tag / 文件检查，不用 `inspectDiskModules`（后者要求 updater 已接管）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { builtinAsar, computeAsarHeaderSha256, readAsarHeader, collectUnpackedFiles } = require('../payload/dist/asar-engine');
const installer = require('../payload/dist/modular-installer');
const { TAGS } = installer;
const { PAYLOAD_FILES } = require('../payload/dist/hakimi-asar-packer');
const core = require('./proxy-core.js');
const updaterGuard = require('./updater-guard.js');
const updaterTakeover = require('./updater-takeover.js');
const updaterApply = require('./updater-apply.js');

const PAYLOAD_DIR = path.resolve(__dirname, '..', 'payload', 'dist');

/** 与本模块注入相关的、重打包后允许内容变化的文件 */
const MUTATED_FILES = new Set([
  'dist/utils.js',
  'dist/preload.js',
  'dist/main.js',
  'dist/lsDefaults.js',
  'dist/updater.js',
  'dist/ipcHandlers.js',
  `${core.INJECTED_PROXY}`,
  `${core.INJECTED_CORE}`,
]);

function replaceUniqueRegex(source, regex, replacer, label) {
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  const globalRe = new RegExp(regex.source, flags);
  const matches = source.match(globalRe);
  if (!matches || matches.length !== 1) {
    throw new Error(`锚点必须唯一命中: ${label} (matches=${matches ? matches.length : 0})`);
  }
  return source.replace(regex, replacer);
}

function replaceUniqueExact(source, search, replacement, label) {
  const parts = source.split(search);
  if (parts.length !== 2) {
    throw new Error(`锚点必须唯一命中: ${label} (matches=${parts.length - 1})`);
  }
  return parts[0] + replacement + parts[1];
}

/** 注入 dist/utils.js：窗口加载时挂上 Context Meter */
function injectUtils(utilsSource) {
  let utils = installer.cleanUtilsSource(utilsSource);
  if (!installer.verifyCleanStructure(utils)) {
    throw new Error('cleanUtilsSource 后的结构校验失败（dist/utils.js）');
  }

  const hooks = installer.generateMeterUtilsCode();
  utils = replaceUniqueRegex(utils, /function createWindow\([^)]*\)\s*\{/, (m) => m + hooks.storageFallback, 'createWindow');

  // 窗口标签页能力：仅当源 utils 存在 windowOptions 布局时才注入（与上游打包器一致），
  // 锚点不匹配则安全跳过，避免在 Windows 结构不同的窗口构造里硬插上下文变量。
  const hasWindowOptionsLayout =
    utils.includes('const windowOptions = {') && /^ {4}let win;(?=\r?$)/m.test(utils);
  if (hasWindowOptionsLayout) {
    utils = replaceUniqueRegex(
      utils,
      /^ {4}let win;(?=\r?$)/m,
      (m) => `${installer.generateWindowTabsOptionsUtilsCode()}${m}`,
      'createWindow windowOptions'
    );
  }

  utils = replaceUniqueRegex(
    utils,
    installer.WINDOW_LOAD_ANCHOR_RE,
    (m) => `${hooks.windowLoadHook}${hasWindowOptionsLayout ? installer.generateWindowTabsAttachUtilsCode() : ''}${m}`,
    'win.loadURL'
  );
  utils = replaceUniqueExact(utils, '        wins[0].focus();', `        wins[0].focus();${hooks.focusHook}`, 'wins[0].focus');
  utils = replaceUniqueExact(
    utils,
    '        createWindow(`${constants_1.WINDOW_ORIGIN}:${port}/`);',
    `        const _mWin = createWindow(\`\${constants_1.WINDOW_ORIGIN}:\${port}/\`);${hooks.createHook}`,
    'showOrCreateWindow'
  );

  // 电源防休眠补丁：源 utils 存在 SleepBlocker 导出时才挂接。
  if (/\bclass\s+SleepBlocker\b/.test(utils) || utils.includes('exports.SleepBlocker = SleepBlocker;')) {
    utils = replaceUniqueExact(
      utils,
      'exports.SleepBlocker = SleepBlocker;',
      `exports.SleepBlocker = SleepBlocker;${installer.generateSleepBlockerUtilsCode()}`,
      'SleepBlocker'
    );
  }

  if (!installer.validateSyntax(utils, 'dist/utils.js')) {
    throw new Error('注入后的 dist/utils.js 语法校验失败');
  }
  if (!installer.verifyCleanStructure(installer.cleanUtilsSource(utils))) {
    throw new Error('注入后的 dist/utils.js 回环清理校验失败');
  }
  return utils;
}

/** 注入 dist/preload.js：meter API + Markdown 修复 + 简体中文 */
function injectPreload(preloadSource, payloadDir) {
  let preload = installer.cleanPreloadSource(preloadSource);

  const dictContent = fs.readFileSync(path.join(payloadDir, 'i18n', 'zh-CN.json'), 'utf8');
  const parsedDict = JSON.parse(dictContent);
  if (!parsedDict || !parsedDict.exact || Object.keys(parsedDict.exact).length === 0) {
    throw new Error('i18n/zh-CN.json 为空或缺少 exact 词条');
  }
  const runtimeContent = fs.readFileSync(path.join(payloadDir, 'i18n', 'i18n-runtime.js'), 'utf8');

  preload +=
    installer.generateMeterPreloadCode() +
    installer.generateMarkdownPreloadCode() +
    installer.generateChinesePreloadCode(dictContent, runtimeContent);

  if (!installer.validateSyntax(preload, 'dist/preload.js')) {
    throw new Error('注入后的 dist/preload.js 语法校验失败');
  }
  if (!installer.validateSyntax(installer.cleanPreloadSource(preload), 'dist/preload.js cleaned')) {
    throw new Error('注入后的 dist/preload.js 回环清理校验失败');
  }
  return preload;
}

/** 复制 payload 模块到 dist，并做语法校验 */
function copyPayload(workDir, payloadDir) {
  const copied = [];
  for (const rel of PAYLOAD_FILES) {
    const srcFile = path.join(payloadDir, rel);
    if (!fs.existsSync(srcFile)) {
      throw new Error(`缺少 payload 文件: ${srcFile}`);
    }
    const destFile = path.join(workDir, 'dist', rel);
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    const buf = fs.readFileSync(srcFile);
    fs.writeFileSync(destFile, buf);
    copied.push(rel);

    if (rel.endsWith('.js')) {
      const code = buf.toString('utf8');
      const cleanCode = code.startsWith('#!') ? `//${code.slice(2)}` : code;
      if (!installer.validateSyntax(cleanCode, `dist/${rel}`)) {
        throw new Error(`payload 语法校验失败: dist/${rel}`);
      }
    }
  }
  return copied;
}

/**
 * 注入自定义 HTTP 代理初始化（对齐 macOS 的 injectMainNetworkSource）。
 *
 * 代理本身是纯 Electron / Node 实现（进程 env + session.setProxy），没有 macOS 专属 API，
 * 但必须挂在官方入口最前面：language_server 是独立子进程、继承主进程 env，
 * 晚于它启动就来不及了。macOS 侧由 payload/dist/hakimi-asar-packer.js 做同一件事。
 */
function injectNetworkInit(workDir) {
  const mainFile = path.join(workDir, ...core.MAIN_REL.split('/'));
  if (!fs.existsSync(mainFile)) return { changed: false, skipped: true };

  const networkRel = path
    .relative(path.dirname(mainFile), path.join(workDir, 'dist', 'hakimi-network'))
    .split(path.sep)
    .join('/');
  const networkModule = networkRel.startsWith('.') ? networkRel : `./${networkRel}`;

  const source = fs.readFileSync(mainFile, 'utf8');
  const injected = installer.injectMainNetworkSource(source, networkModule);
  if (!installer.validateSyntax(injected, core.MAIN_REL)) {
    throw new Error('注入网络代理初始化后的 dist/main.js 语法校验失败');
  }
  if (injected === source) return { changed: false };
  fs.writeFileSync(mainFile, injected, 'utf8');
  return { changed: true };
}

/** 注入地区解锁反代：dist/main.js require + lsDefaults 端点重定向 + 两个反代模块 */
function injectRegionProxy(workDir, ports) {
  const mainFile = path.join(workDir, ...core.MAIN_REL.split('/'));
  const mainText = fs.readFileSync(mainFile, 'utf8');
  const legacyStrip = core.stripLegacyRequires(mainText);
  const withProxy = core.ensureMainRequire(legacyStrip.text);
  if (legacyStrip.changed || withProxy.changed) {
    fs.writeFileSync(mainFile, withProxy.text, 'utf8');
  }

  const lsFile = path.join(workDir, ...core.LS_DEFAULTS_REL.split('/'));
  const lsText = fs.readFileSync(lsFile, 'utf8');
  const rewritten = core.rewriteLsDefaults(lsText, ports);
  if (rewritten.changed) fs.writeFileSync(lsFile, rewritten.text, 'utf8');

  for (const [src, destRel] of [
    [path.join(__dirname, 'patchProxy.js'), core.INJECTED_PROXY],
    [path.join(__dirname, 'proxy-core.js'), core.INJECTED_CORE],
  ]) {
    const dest = path.join(workDir, ...destRel.split('/'));
    fs.copyFileSync(src, dest);
  }

  return { mainChanged: legacyStrip.changed || withProxy.changed, endpointsChanged: rewritten.changed };
}

/**
 * 注入更新守卫 + 更新接管：
 *  - guard：把官方 autoInstallOnAppQuit 改成 false（退出时不自动安装），保留自动下载；
 *  - takeover：包一层 quitAndInstall，用户主动点「重启以更新」时改走
 *    「安装 → 重打补丁 → 拉起新版」的 runner，而不是让 NSIS 直接冲掉 asar。
 */
function injectUpdater(workDir) {
  const file = path.join(workDir, 'dist', 'updater.js');
  if (!fs.existsSync(file)) return { changed: false, skipped: true };

  let text = fs.readFileSync(file, 'utf8');
  let changed = false;

  const guard = updaterGuard.injectUpdaterGuard(text);
  if (guard.changed) {
    text = guard.text;
    changed = true;
  }

  const takeover = updaterTakeover.injectUpdaterTakeover(text);
  if (takeover.changed) {
    text = takeover.text;
    changed = true;
  }

  if (changed) {
    if (!installer.validateSyntax(text, 'dist/updater.js')) {
      throw new Error('注入更新守卫/接管后的 dist/updater.js 语法校验失败');
    }
    fs.writeFileSync(file, text, 'utf8');
  }

  // 兜底：官方 updater:apply 只广播假的 Ready，这里改成 ensureDownload（复用缓存/补触发下载）。
  let applyChanged = false;
  const ipcFile = path.join(workDir, 'dist', 'ipcHandlers.js');
  if (fs.existsSync(ipcFile)) {
    const ipcText = fs.readFileSync(ipcFile, 'utf8');
    const apply = updaterApply.injectUpdaterApply(ipcText);
    if (apply.changed) {
      if (!installer.validateSyntax(apply.text, 'dist/ipcHandlers.js')) {
        throw new Error('注入下载兜底后的 dist/ipcHandlers.js 语法校验失败');
      }
      fs.writeFileSync(ipcFile, apply.text, 'utf8');
      applyChanged = true;
    }
  }

  return {
    changed: changed || applyChanged,
    skipped: false,
    guard: guard.changed,
    takeover: takeover.changed,
    apply: applyChanged,
  };
}

/** 校验打好的 asar：tag 是否齐全、注入了哪些文件 */
function verifyPacked(asarPath, opts = {}) {
  const expectUpdaterGuard = opts.expectUpdaterGuard !== false;
  const text = (rel) => {
    try {
      return builtinAsar.extractFile(asarPath, rel).toString('utf8');
    } catch {
      return '';
    }
  };
  const utils = text('dist/utils.js');
  const preload = text('dist/preload.js');
  const main = text('dist/main.js');
  const lsDefaults = text('dist/lsDefaults.js');
  const updaterJs = text('dist/updater.js');
  const files = builtinAsar.listPackage(asarPath);

  const checks = {
    meterUtils:
      utils.includes(TAGS.METER_UTILS_START) &&
      utils.includes(TAGS.METER_UTILS_END) &&
      utils.includes('installContextMeter'),
    meterPreload: preload.includes(TAGS.METER_PRELOAD_START) && preload.includes('contextMeterAPI'),
    markdownFix: preload.includes(TAGS.MARKDOWN_PRELOAD_START),
    chinese: preload.includes(TAGS.CHINESE_START) && preload.includes('context-meter:get-chinese-config-sync'),
    updaterGuard: expectUpdaterGuard ? updaterGuard.isUpdaterGuarded(updaterJs) : true,
    updaterTakeover: expectUpdaterGuard ? updaterTakeover.isUpdaterTakeoverInstalled(updaterJs) : true,
    updaterApply: expectUpdaterGuard ? updaterApply.isUpdaterApplyPatched(text('dist/ipcHandlers.js')) : true,
    networkInit:
      main.includes(installer.TAGS.NETWORK_INIT_START) &&
      main.includes('hakimi-network') &&
      files.includes('/dist/hakimi-network.js'),
    regionProxy:
      files.includes(`/${core.INJECTED_PROXY}`) &&
      files.includes(`/${core.INJECTED_CORE}`) &&
      main.includes('require("./hakimiRegionProxy")') &&
      lsDefaults.includes('127.0.0.1:'),
    payloadModules:
      files.includes('/dist/meter-main.js') &&
      files.includes('/dist/meter-renderer.js') &&
      files.includes('/dist/i18n/zh-CN.json') &&
      files.includes('/dist/i18n/i18n-runtime.js'),
  };

  const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
  if (failed.length) {
    throw new Error(`打包校验失败: ${failed.join(', ')}`);
  }
  return checks;
}

/**
 * Windows 版结构校验：Windows 没有 unix 可执行位，`verifyHeaderMetadataPreserved` 会因
 * "Executable flag mismatch" 直接失败，所以这里只比对文件集合、size 与 unpacked 标记。
 */
function collectEntries(headerNode, prefix = '', acc = new Map()) {
  if (!headerNode || typeof headerNode !== 'object') return acc;
  if (headerNode.files) {
    for (const [name, child] of Object.entries(headerNode.files)) {
      collectEntries(child, `${prefix}${prefix ? '/' : ''}${name}`, acc);
    }
    return acc;
  }
  acc.set(prefix, {
    size: headerNode.size,
    unpacked: Boolean(headerNode.unpacked),
  });
  return acc;
}

function verifyStructure(srcAsar, destAsar, skipFiles = MUTATED_FILES) {
  const src = collectEntries(readAsarHeader(srcAsar).header);
  const dest = collectEntries(readAsarHeader(destAsar).header);
  const missing = [];
  const layout = [];

  for (const [rel, srcNode] of src) {
    if (skipFiles.has(rel)) continue;
    const destNode = dest.get(rel);
    if (!destNode) {
      missing.push(rel);
      continue;
    }
    if (srcNode.size !== destNode.size) layout.push(`size:${rel}`);
    if (srcNode.unpacked !== destNode.unpacked) layout.push(`unpacked:${rel}`);
  }

  if (missing.length) {
    throw new Error(`打包后丢失源文件: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` 等 ${missing.length} 个` : ''}`);
  }
  if (layout.length) {
    throw new Error(`打包后布局不一致: ${layout.slice(0, 5).join(', ')}`);
  }
  return { files: src.size };
}

/**
 * 打 Windows 版补丁。
 * @param {object} opts
 * @param {string} opts.srcAsar  干净的官方 app.asar
 * @param {string} opts.destAsar 输出路径（通常是 resources/app.asar）
 * @param {string} [opts.payloadDistDir]
 * @param {{cloudCode:number, apiServer:number}} [opts.ports]
 */
function packHakimiWinAsar(opts = {}) {
  const srcAsar = path.resolve(String(opts.srcAsar || ''));
  const destAsar = path.resolve(String(opts.destAsar || ''));
  const payloadDir = opts.payloadDistDir ? path.resolve(String(opts.payloadDistDir)) : PAYLOAD_DIR;
  const ports = opts.ports || core.DEFAULT_PORTS;

  if (!fs.existsSync(srcAsar)) throw new Error(`源 app.asar 不存在: ${srcAsar}`);
  const staged = stageSourceAsar(srcAsar);
  const realSrc = staged.asar;

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-asar-'));
  try {
    builtinAsar.extractAll(realSrc, workDir);

    const utilsPath = path.join(workDir, 'dist', 'utils.js');
    if (!fs.existsSync(utilsPath)) throw new Error('源 app.asar 缺少 dist/utils.js');
    fs.writeFileSync(utilsPath, injectUtils(fs.readFileSync(utilsPath, 'utf8')), 'utf8');

    const preloadPath = path.join(workDir, 'dist', 'preload.js');
    if (!fs.existsSync(preloadPath)) throw new Error('源 app.asar 缺少 dist/preload.js');
    fs.writeFileSync(preloadPath, injectPreload(fs.readFileSync(preloadPath, 'utf8'), payloadDir), 'utf8');

    // 先复制 payload，再注入反代：injectRegionProxy 只改 main.js / lsDefaults.js 并额外写两个文件
    const copied = copyPayload(workDir, payloadDir);
    // 网络代理初始化要挂在入口最前面，早于语言服务子进程启动
    const network = injectNetworkInit(workDir);
    const updater = opts.updaterGuard === false
      ? { changed: false, skipped: true }
      : injectUpdater(workDir);
    const region = injectRegionProxy(workDir, ports);

    // 解包标记以源 asar header 为准：官方版本可能在根目录新增 unpacked 文件
    // （如 2.39.0 的 icon.ico），硬编码 glob 会漏掉，重打包后布局校验不通过。
    const srcUnpacked = collectUnpackedFiles(realSrc);
    builtinAsar.createPackageWithOptions(workDir, destAsar, {
      unpackDir: '**/chrome-devtools-mcp',
      unpack: (rel) => srcUnpacked.has(rel),
      skipUnpackedWrite: true,
    });

    verifyStructure(realSrc, destAsar, MUTATED_FILES);
    const checks = verifyPacked(destAsar, { expectUpdaterGuard: opts.updaterGuard !== false });
    const sha256 = computeAsarHeaderSha256(destAsar);

    return {
      ok: true,
      status: 'patched',
      destAsar,
      sha256,
      checks,
      endpointsChanged: region.endpointsChanged,
      networkInit: !network.skipped,
      updaterGuarded: opts.updaterGuard !== false && !updater.skipped,
      payloadFiles: copied.length,
      ports,
    };
  } finally {
    if (staged.cleanup) staged.cleanup();
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * 官方 asar 的 unpacked 文件放在 `app.asar.unpacked`，而备份叫 `app.asar.bak`，
 * `extractAll` 只认 `<asar>.unpacked`，直接拿备份当源会静默丢掉 377 个 unpacked 文件。
 * 这里给备份建一个临时同名副本 + 指向真实 unpacked 目录的 junction。
 */
function stageSourceAsar(srcAsar) {
  if (fs.existsSync(`${srcAsar}.unpacked`)) return { asar: srcAsar, cleanup: null };
  const siblingUnpacked = path.join(path.dirname(srcAsar), 'app.asar.unpacked');
  if (!fs.existsSync(siblingUnpacked)) return { asar: srcAsar, cleanup: null };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-src-'));
  const staged = path.join(dir, 'app.asar');
  fs.copyFileSync(srcAsar, staged);
  fs.symlinkSync(siblingUnpacked, `${staged}.unpacked`, 'junction');
  return {
    asar: staged,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    },
  };
}

/** 只打地区解锁（不注入 meter / 汉化）。
 * @param {{srcAsar:string, destAsar:string, ports?:object}} opts
 */
function packRegionOnly(opts = {}) {
  const srcAsar = path.resolve(String(opts.srcAsar || ''));
  const destAsar = path.resolve(String(opts.destAsar || ''));
  const ports = opts.ports || core.DEFAULT_PORTS;
  if (!fs.existsSync(srcAsar)) throw new Error(`源 app.asar 不存在: ${srcAsar}`);
  const staged = stageSourceAsar(srcAsar);
  const realSrc = staged.asar;

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-region-'));
  try {
    builtinAsar.extractAll(realSrc, workDir);
    const region = injectRegionProxy(workDir, ports);
    const srcUnpacked = collectUnpackedFiles(realSrc);
    builtinAsar.createPackageWithOptions(workDir, destAsar, {
      unpackDir: '**/chrome-devtools-mcp',
      unpack: (rel) => srcUnpacked.has(rel),
      skipUnpackedWrite: true,
    });

    const skip = new Set([core.MAIN_REL, core.LS_DEFAULTS_REL, `${core.INJECTED_PROXY}`, `${core.INJECTED_CORE}`]);
    verifyStructure(realSrc, destAsar, skip);

    const files = builtinAsar.listPackage(destAsar);
    const main = builtinAsar.extractFile(destAsar, core.MAIN_REL).toString('utf8');
    const lsDefaults = builtinAsar.extractFile(destAsar, core.LS_DEFAULTS_REL).toString('utf8');
    const checks = {
      regionProxy:
        files.includes(`/${core.INJECTED_PROXY}`) &&
        files.includes(`/${core.INJECTED_CORE}`) &&
        main.includes('require("./hakimiRegionProxy")') &&
        lsDefaults.includes('127.0.0.1:'),
    };
    if (!checks.regionProxy) throw new Error('打包校验失败: regionProxy');

    return {
      ok: true,
      status: 'patched-region-only',
      destAsar,
      sha256: computeAsarHeaderSha256(destAsar),
      checks,
      endpointsChanged: region.endpointsChanged,
      ports,
    };
  } finally {
    if (staged.cleanup) staged.cleanup();
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {}
  }
}

module.exports = {
  PAYLOAD_DIR,
  MUTATED_FILES,
  injectUtils,
  injectPreload,
  copyPayload,
  injectUpdater,
  injectRegionProxy,
  verifyStructure,
  verifyPacked,
  packRegionOnly,
  packHakimiWinAsar,
};
