'use strict';

/**
 * Windows 原生更新守卫（改写赋值，而非抢先覆盖）。
 *
 * Windows 版官方 updater（`dist/updater.js`）是 `electron-updater` + generic provider，
 * 更新包是 NSIS 安装器，会整目录替换安装文件 —— 一旦装上，`app.asar` 里的
 * 地区解锁 / Context Meter / 汉化全部被覆盖，用户会毫无提示地掉回未打补丁状态。
 *
 * 教训（2.36.0 实测）：早期实现是在 `require("electron-updater")` 之后抢先设置
 * `autoDownload = false`，但官方的 `initAutoUpdater()` 在稍后又显式写了
 * `autoDownload = true`，守卫被覆盖，日志里仍然出现 `Downloading update`。
 *
 * 因此这里改成**直接改写官方那两处赋值本身**：
 *   autoUpdater.autoDownload = true;            → false
 *   autoUpdater.autoInstallOnAppQuit = <expr>;  → false
 * 这样无论 `initAutoUpdater()` 何时调用，最终值都是 false。
 *
 * 保留的行为：
 *  - 版本检查照常（能看到「有新版本 x.y.z」）；
 *  - 不自动下载 → 不会进入 Ready 态，用户没有「重启以更新」可点；
 *  - 用户若执意升级，走 `node windows/apply-hakimi-win.js` 重打，或重建独立副本。
 *
 * macOS 侧走另一条路（包装 `dist/updater.js` + Squirrel.Mac 验签失败处理），与本模块无关。
 */

/** 行内标记：既能被 isUpdaterGuarded 识别，又不会破坏编译产物的行结构。 */
const MARK = '/* hakimi-updater-guard */';

/** 官方 `autoDownload = true` 赋值（唯一一处）。 */
const AUTO_DOWNLOAD_RE = /(electron_updater_1\.autoUpdater\.autoDownload\s*=\s*)true(\s*;)/;

/** 官方 `autoInstallOnAppQuit = <多行表达式>;`（唯一一处），整句压成单行 false。 */
const AUTO_INSTALL_RE = /(electron_updater_1\.autoUpdater\.autoInstallOnAppQuit)\s*=\s*[\s\S]*?;/;

/**
 * 注入守卫。幂等：已注入则 changed=false。
 * 锚点缺失时抛错（官方改了写法就需要重新适配，不能静默放过）。
 * @param {string} source dist/updater.js 内容
 * @returns {{text:string, changed:boolean}}
 */
function injectUpdaterGuard(source) {
  if (typeof source !== 'string' || !source) {
    throw new Error('dist/updater.js 内容为空，无法注入更新守卫');
  }
  if (isUpdaterGuarded(source)) {
    return { text: source, changed: false };
  }

  if (!AUTO_DOWNLOAD_RE.test(source)) {
    throw new Error('未找到 `autoUpdater.autoDownload = true` 赋值，官方 updater 写法已变，需重新适配守卫');
  }
  let out = source.replace(AUTO_DOWNLOAD_RE, `$1false$2 ${MARK}`);

  if (!AUTO_INSTALL_RE.test(out)) {
    throw new Error('未找到 `autoUpdater.autoInstallOnAppQuit = ...` 赋值，官方 updater 写法已变，需重新适配守卫');
  }
  out = out.replace(AUTO_INSTALL_RE, `$1 = false; ${MARK}`);

  return { text: out, changed: true };
}

/**
 * 是否已注入守卫：既要有标记，也要确认 `autoDownload = true` 已不复存在，
 * 避免「标记在但赋值没改」的假阳性。
 */
function isUpdaterGuarded(source) {
  if (typeof source !== 'string' || !source.includes(MARK)) return false;
  return !AUTO_DOWNLOAD_RE.test(source);
}

/** 从源码里读出两个开关的当前值，供 --status / 诊断使用。 */
function readGuardState(source) {
  if (typeof source !== 'string' || !source) return { found: false };
  const downloadFalse = /electron_updater_1\.autoUpdater\.autoDownload\s*=\s*false\s*;/.test(source);
  const installFalse = /electron_updater_1\.autoUpdater\.autoInstallOnAppQuit\s*=\s*false\s*;/.test(source);
  return {
    found: true,
    marked: source.includes(MARK),
    autoDownloadOff: downloadFalse,
    autoInstallOnAppQuitOff: installFalse,
    guarded: isUpdaterGuarded(source),
  };
}

module.exports = {
  MARK,
  AUTO_DOWNLOAD_RE,
  AUTO_INSTALL_RE,
  injectUpdaterGuard,
  isUpdaterGuarded,
  readGuardState,
};
