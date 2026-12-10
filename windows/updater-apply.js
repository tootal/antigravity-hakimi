'use strict';

/**
 * 把官方 `updater:apply` 从「只广播一个假的 Ready」改成「按需真正下载」。
 *
 * 背景：官方 `updater:apply` 原实现只有一行
 * `broadcastState({ type: Ready })`——没有下载任何文件、消息里也没有 version，
 * 前端拿到不完整状态直接丢弃。这里改为调用 `updater-takeover` 在 updater.js 里
 * 挂的 `globalThis.__hakimiUpdaterBridge.ensureDownload()`：
 *  - 已下载过 → 返回 'ready'，照旧广播 Ready；
 *  - 正在下载 → 返回 'downloading'，靠官方 download-progress 事件刷 UI；
 *  - 尚未下载 → 补一次 checkForUpdates 建立上下文后触发 downloadUpdate，
 *    完成后官方 update-downloaded 事件会广播带 version 的 Ready（按钮自动变成
 *    「重启以更新」）。
 *
 * 当前守卫保留官方 `autoDownload=true`（发现更新后自动进下载中），这个 handler
 * 主要作为兜底：重复触发时复用已落地的安装包，上下文缺失时补检查再下载。
 *
 * 与 macOS 的对应关系：mac 侧 `hakimi-updater.js` 是「检查 → 下载并重打包 →
 * staged ready → 用户点重启才切换」；这里受限于 Windows 的 NSIS 安装器，只能
 * 做到「自动下载 → ready → 点击重启 → 安装 + 重打 + 拉起」，安装动作仍由用户显式触发，
 * 但语义一致：退出时不会自动装上。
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
 * 注入下载兜底逻辑。幂等：已注入返回 changed=false；锚点缺失直接抛错。
 * @param {string} source dist/ipcHandlers.js 内容
 * @returns {{text:string, changed:boolean}}
 */
function injectUpdaterApply(source) {
  if (typeof source !== 'string' || !source) {
    throw new Error('dist/ipcHandlers.js 内容为空，无法注入下载兜底');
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

/** 是否已注入下载兜底。 */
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
