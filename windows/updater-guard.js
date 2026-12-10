'use strict';

/**
 * Windows 更新守卫（改写赋值，而非抢先覆盖）。
 *
 * Windows 版官方 updater（`dist/updater.js`）是 `electron-updater` + generic provider，
 * 更新包是 NSIS 安装器，会整目录替换安装文件 —— 一旦装上，`app.asar` 里的
 * 地区解锁 / Context Meter / 汉化全部被覆盖，用户会毫无提示地掉回未打补丁状态。
 *
 * 守卫只保留一件事：**关闭「退出应用时自动安装」**（`autoInstallOnAppQuit = false`）。
 * 更新包下载完成后不会随退出自动装上，必须由用户显式点「重启以更新」，走
 * `updater-takeover` 的 runner（安装 → 重打补丁 → 拉起新版）。
 *
 * `autoDownload` 保持官方的 `true`：发现新版本后由官方状态机自动进入下载中。
 * 这里曾经把 `autoDownload` 也压成 `false`（按需下载），但 2.38.0 前端 bundle 的
 * 按钮动作分流没有覆盖 `available for download` 状态——守卫一关自动下载，状态就
 * 长期停在这个被前端漏掉的状态，顶栏按钮点击落空、毫无反应。恢复自动下载后走回
 * 官方已验证的 `available → downloading → downloaded/ready` 链路，安装环节仍由
 * 接管链路兜底重打补丁。
 *
 * 教训（2.36.0 实测）：早期实现是在 `require("electron-updater")` 之后抢先设置
 * 赋值，但官方的 `initAutoUpdater()` 在稍后又把它写回，守卫被覆盖。因此这里改成
 * **直接改写官方那处赋值本身**，无论 `initAutoUpdater()` 何时调用，最终值都是 false。
 *
 * macOS 侧走另一条路（包装 `dist/updater.js` + Squirrel.Mac 验签失败处理），与本模块无关。
 */

/** 行内标记：既能被 isUpdaterGuarded 识别，又不会破坏编译产物的行结构。 */
const MARK = '/* hakimi-updater-guard */';

/** 官方 `autoDownload = <expr>` 赋值（仅用于状态诊断，注入时不再改写）。 */
const AUTO_DOWNLOAD_RE = /(electron_updater_1\.autoUpdater\.autoDownload\s*=\s*)(true|false)(\s*;)/;

/** 官方 `autoInstallOnAppQuit = <多行表达式>;`（唯一一处），整句压成单行 false。 */
const AUTO_INSTALL_RE = /(electron_updater_1\.autoUpdater\.autoInstallOnAppQuit)\s*=\s*[\s\S]*?;/;

/**
 * 注入守卫。幂等：已注入返回 changed=false；锚点缺失时抛错（官方改了写法就需要
 * 重新适配，不能静默放过）。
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

  if (!AUTO_INSTALL_RE.test(source)) {
    throw new Error('未找到 `autoUpdater.autoInstallOnAppQuit = ...` 赋值，官方 updater 写法已变，需重新适配守卫');
  }
  const out = source.replace(AUTO_INSTALL_RE, `$1 = false; ${MARK}`);

  return { text: out, changed: true };
}

/**
 * 是否已注入守卫：既要有标记，也要确认 `autoInstallOnAppQuit = false` 在位，
 * 避免「标记在但赋值没改」的假阳性。
 */
function isUpdaterGuarded(source) {
  if (typeof source !== 'string' || !source.includes(MARK)) return false;
  return /electron_updater_1\.autoUpdater\.autoInstallOnAppQuit\s*=\s*false\s*;/.test(source);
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
