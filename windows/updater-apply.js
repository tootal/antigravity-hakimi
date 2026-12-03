'use strict';

/**
 * 把官方 `updater:apply` 从「只广播一个假的 Ready」改成「按需真正下载」。
 *
 * 背景：`updater-guard` 关掉 autoDownload 之后，electron-updater 发现新版本只会
 * 广播 `AvailableForDownload`，不会自己下载。而远程 UI 顶栏那个「发现可用更新」
 * 按钮走的正是 `updater:apply`，官方实现只有一行
 * `broadcastState({ type: Ready })`——没有下载任何文件、消息里也没有 version，
 * 前端拿到不完整状态直接丢弃，表现就是「点了没反应」。
 *
 * 改后：调用 `updater-takeover` 在 updater.js 里挂的
 * `globalThis.__hakimiUpdaterBridge.ensureDownload()`：
 *  - 已下载过 → 返回 'ready'，照旧广播 Ready；
 *  - 正在下载 → 返回 'downloading'，靠官方 download-progress 事件刷 UI；
 *  - 触发下载 → 返回 'downloading'，完成后官方 update-downloaded 事件会
 *    广播带 version 的 Ready（按钮自动变成「重启以更新」）。
 *
 * 与 macOS 的对应关系：mac 侧 `hakimi-updater.js` 是「检查 → 下载并重打包 →
 * staged ready → 用户点重启才切换」；这里受限于 Windows 的 NSIS 安装器，只能
 * 做到「用户点击才下载 → ready → 点击重启 → 安装 + 重打 + 拉起」，
 * 但语义一致：后台绝不自动下载，全部动作由用户显式触发。
 */

const MARK = '/* hakimi-updater-apply */';

/** 官方 ipcHandlers.js 里的原始片段（缩进敏感）。 */
const ORIGINAL = `localOnly('updater:apply', async () => {
        (0, updater_1.broadcastState)({ type: types_1.UpdateState.Ready });
    });`;

const REPLACEMENT = `localOnly('updater:apply', async () => {
        ${MARK}
        const _hakimiBridge = globalThis.__hakimiUpdaterBridge;
        if (_hakimiBridge) {
            const _hakimiResult = await _hakimiBridge.ensureDownload();
            if (_hakimiResult === 'ready') {
                (0, updater_1.broadcastState)({ type: types_1.UpdateState.Ready });
            }
            return;
        }
        (0, updater_1.broadcastState)({ type: types_1.UpdateState.Ready });
    });`;

/**
 * 注入按需下载逻辑。幂等：已注入返回 changed=false；锚点缺失直接抛错。
 * @param {string} source dist/ipcHandlers.js 内容
 * @returns {{text:string, changed:boolean}}
 */
function injectUpdaterApply(source) {
  if (typeof source !== 'string' || !source) {
    throw new Error('dist/ipcHandlers.js 内容为空，无法注入按需下载');
  }
  if (isUpdaterApplyPatched(source)) {
    return { text: source, changed: false };
  }

  const parts = source.split(ORIGINAL);
  if (parts.length !== 2) {
    throw new Error(`updater:apply 锚点必须唯一命中 (matches=${parts.length - 1})`);
  }
  return { text: `${parts[0]}${REPLACEMENT}${parts[1]}`, changed: true };
}

/** 是否已注入按需下载。 */
function isUpdaterApplyPatched(source) {
  return (
    typeof source === 'string' && source.includes(MARK) && source.includes('__hakimiUpdaterBridge')
  );
}

module.exports = {
  MARK,
  ORIGINAL,
  REPLACEMENT,
  injectUpdaterApply,
  isUpdaterApplyPatched,
};
