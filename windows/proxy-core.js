'use strict';

/**
 * Windows 地区解锁的反代核心逻辑（纯函数，无 I/O）。
 * 被两处复用：
 *  1. `windows/apply-region-fix.js` —— 打补丁时改写 `dist/lsDefaults.js` 的端点、探测端口；
 *  2. 注入到 `app.asar` 的 `dist/hakimiRegionProxy.js` —— 运行时改写 `loadCodeAssist` 响应。
 */

/** 本地反代端口。language_server 通过 --cloud_code_endpoint / --api_server_url 拿到这两个值。 */
const DEFAULT_PORTS = Object.freeze({
  cloudCode: 28888,
  apiServer: 28889,
});

/** 注入到 app.asar 的文件名（相对 resources 目录）。 */
const INJECTED_PROXY = 'dist/hakimiRegionProxy.js';
const INJECTED_CORE = 'dist/hakimiRegionProxyCore.js';

/** 早期临时验证版本注入的模块名；打补丁时清理，避免和新模块抢同一组端口。 */
const LEGACY_PROXY = 'dist/patchProxy.js';

/** 反代日志文件名，落在 %LOCALAPPDATA%\Antigravity\logs 下。 */
const LOG_FILE_NAME = 'region-proxy.log';

const CLOUD_CODE_HOST = 'daily-cloudcode-pa.googleapis.com';
const API_HOST = 'generativelanguage.googleapis.com';

/** 需要改写的 RPC：只有它携带地区资格判定。 */
const REWRITE_RPC = 'loadCodeAssist';

/**
 * 把 `dist/lsDefaults.js` 里的官方端点替换为本地反代。幂等：已是本地端点时 changed 为 false。
 * @param {string} text
 * @param {{cloudCode:number, apiServer:number}} [ports]
 */
function rewriteLsDefaults(text, ports = DEFAULT_PORTS) {
  if (typeof text !== 'string' || !text) {
    return { text: text, changed: false };
  }
  const cloudCodeUrl = `http://127.0.0.1:${ports.cloudCode}`;
  const apiUrl = `http://127.0.0.1:${ports.apiServer}`;
  let out = text;

  for (const quote of ["'", '"']) {
    out = out.split(`${quote}https://${CLOUD_CODE_HOST}${quote}`).join(`${quote}${cloudCodeUrl}${quote}`);
    out = out.split(`${quote}https://${API_HOST}${quote}`).join(`${quote}${apiUrl}${quote}`);
  }

  return { text: out, changed: out !== text };
}

/**
 * 确保 `dist/main.js` 在最早阶段 require 注入的反代模块。
 * @param {string} text
 * @param {string} [entryRel] 相对 dist 的模块名
 */
function ensureMainRequire(text, entryRel = './hakimiRegionProxy') {
  if (typeof text !== 'string' || !text) {
    return { text: text, changed: false };
  }
  if (text.includes(`require("${entryRel}")`) || text.includes(`require('${entryRel}')`)) {
    return { text: text, changed: false };
  }
  const line = `require("${entryRel}");`;
  if (text.includes('"use strict";')) {
    return { text: text.replace('"use strict";', `"use strict";\n${line}`), changed: true };
  }
  if (text.includes("'use strict';")) {
    return { text: text.replace("'use strict';", `'use strict';\n${line}`), changed: true };
  }
  return { text: `${line}\n${text}`, changed: true };
}

/** 是否是需要缓冲并改写的 RPC 响应。 */
function isRewriteTarget(url) {
  return typeof url === 'string' && url.includes(REWRITE_RPC);
}

/**
 * 清掉早期临时方案留下的 `require("./patchProxy")` 调用（两者会抢同一组本地端口）。
 * @param {string} text dist/main.js 内容
 */
function stripLegacyRequires(text) {
  if (typeof text !== 'string' || !text) {
    return { text: text, changed: false };
  }
  const stripped = text
    .replace(/[ \t]*require\(["']\.\/patchProxy["']\);[ \t]*\r?\n?/g, '')
    .replace(/[ \t]*require\(["']\.\/patchProxy["']\)[ \t]*\r?\n?/g, '');
  return { text: stripped, changed: stripped !== text };
}

function tierIdOf(tier) {
  if (!tier || typeof tier !== 'object') return undefined;
  return tier.tierId || tier.tier_id || tier.id;
}

/**
 * 清掉 `ineligibleTiers`（地区不合格就记在这里），必要时把 currentTier 从 free-tier 扶正。
 * 返回 null 表示无需改动。
 * @param {any} payload loadCodeAssist 的 JSON 响应
 */
function rewriteLoadCodeAssist(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const notes = [];

  if (Array.isArray(payload.ineligibleTiers) && payload.ineligibleTiers.length > 0) {
    notes.push(`drop=${JSON.stringify(payload.ineligibleTiers).slice(0, 200)}`);
    payload.ineligibleTiers = [];
  }

  if (tierIdOf(payload.currentTier) === 'free-tier') {
    const allowed = Array.isArray(payload.allowedTiers) ? payload.allowedTiers : [];
    const alt = allowed.find((t) => tierIdOf(t) !== 'free-tier');
    payload.currentTier = alt || { tierId: 'standard-tier', id: 'standard-tier', name: 'Standard' };
    notes.push('current-was-free-tier');
  }

  return notes.length > 0 ? { payload: payload, note: notes.join(' | ') } : null;
}

const LS_DEFAULTS_REL = 'dist/lsDefaults.js';
const MAIN_REL = 'dist/main.js';

module.exports = {
  DEFAULT_PORTS,
  INJECTED_PROXY,
  INJECTED_CORE,
  LEGACY_PROXY,
  LOG_FILE_NAME,
  CLOUD_CODE_HOST,
  API_HOST,
  REWRITE_RPC,
  LS_DEFAULTS_REL,
  MAIN_REL,
  rewriteLsDefaults,
  ensureMainRequire,
  stripLegacyRequires,
  isRewriteTarget,
  rewriteLoadCodeAssist,
  tierIdOf,
};
