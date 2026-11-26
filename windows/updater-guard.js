'use strict';

/**
 * Windows 原生更新接管（check-only 模式）。
 *
 * Windows 版官方 updater（`dist/updater.js`）是 `electron-updater` + generic provider，
 * 更新包是 NSIS 安装器，会整目录替换安装文件 —— 一旦装上，`app.asar` 里的
 * 地区解锁 / Context Meter / 汉化全部被覆盖，用户会突然掉回未打补丁状态。
 *
 * 所以这里不接管下载源，只关掉「自动下载 + 退出时自动安装」：
 *  - 仍保留版本检查与「有新版本」提示（状态卡片能看到版本号）；
 *  - 不再自动下载，因此不会进入 Ready 态，`quitAndInstall` 永远不会被真正触发。
 *
 * macOS 侧走的是另一条路（包装 `dist/updater.js` + Squirrel.Mac 验签失败处理），
 * 与本模块无关。
 */

const TAGS = {
  START: '// --- Antigravity Hakimi Windows Updater Guard Start ---',
  END: '// --- Antigravity Hakimi Windows Updater Guard End ---',
};

/** 官方 updater.js 里 `electron-updater` 的引入语句（编译产物，写法固定）。 */
const ANCHOR = 'const electron_updater_1 = require("electron-updater");';

const GUARD_BODY = `
try {
    const _hakimiUpdater = electron_updater_1.autoUpdater;
    _hakimiUpdater.autoDownload = false;
    _hakimiUpdater.autoInstallOnAppQuit = false;
    console.log('[Hakimi] Windows updater guard: 已关闭自动下载/自动安装（安装会覆盖 asar 补丁）');
}
catch (_hakimiErr) {
    console.warn('[Hakimi] Windows updater guard failed:', _hakimiErr && _hakimiErr.message);
}
`;

/**
 * 在 `dist/updater.js` 里注入守卫。幂等：已注入则 changed=false。
 * @param {string} source
 * @returns {{text:string, changed:boolean}}
 */
function injectUpdaterGuard(source) {
  if (typeof source !== 'string' || !source) {
    throw new Error('dist/updater.js 内容为空，无法注入更新守卫');
  }
  if (source.includes(TAGS.START)) {
    return { text: source, changed: false };
  }

  const parts = source.split(ANCHOR);
  if (parts.length !== 2) {
    throw new Error(`更新守卫锚点必须唯一命中: ${ANCHOR} (matches=${parts.length - 1})`);
  }

  const block = `\n${TAGS.START}${GUARD_BODY}${TAGS.END}\n`;
  return { text: `${parts[0]}${ANCHOR}${block}${parts[1]}`, changed: true };
}

/**
 * 从 `dist/updater.js` 内容里清掉守卫（用于幂等重打 / 检查）。
 * @param {string} source
 */
function cleanUpdaterGuard(source) {
  if (typeof source !== 'string' || !source.includes(TAGS.START)) {
    return { text: source, changed: false };
  }
  const start = source.indexOf(TAGS.START);
  const end = source.indexOf(TAGS.END);
  if (end < start) return { text: source, changed: false };
  const stripped = source.slice(0, start) + source.slice(end + TAGS.END.length);
  return { text: stripped.replace(/\r?\n\r?\n\r?\n/g, '\n\n'), changed: true };
}

/** 是否已注入守卫。 */
function isUpdaterGuarded(source) {
  return typeof source === 'string' && source.includes(TAGS.START) && source.includes(TAGS.END);
}

module.exports = {
  TAGS,
  ANCHOR,
  injectUpdaterGuard,
  cleanUpdaterGuard,
  isUpdaterGuarded,
};
