'use strict';

/**
 * Windows「点应用内更新」接管。
 *
 * 官方 `NsisUpdater.quitAndInstall()` 的行为是：killLanguageServer → spawn
 * `%LOCALAPPDATA%\antigravity-updater\pending\Antigravity-x64.exe --updated --force-run`
 * → NSIS 整目录替换 resources → 顺带把应用重新拉起来（此时 asar 已是官方原样）。
 *
 * 结果就是用户点一次「重启以更新」，地区解锁 / Meter / 汉化全部消失。
 *
 * 这里不改安装器本身（不伪造、不替换更新包），只做两件事：
 *  1. 包一层 `quitAndInstall`：把「要更新了」这件事记录下来，拉起一个 detached 的
 *     PowerShell runner，然后自己退出；
 *  2. runner 负责「等进程退出 → 跑官方安装器 → 等版本落地 → 用新版 exe 的
 *     ELECTRON_RUN_AS_NODE 模式重打补丁 → 拉起应用」。
 *
 * 这样用户视角仍是点一次「重启以更新」，回来后就是带补丁的新版本。
 *
 * 安全兜底：
 *  - 重打器缺失 / 接管出错 → 直接走原生 quitAndInstall，不改变官方语义；
 *  - 安装器不存在 → runner 只负责把应用拉起来，不动 asar。
 */

const TAGS = {
  START: '// --- Antigravity Hakimi Windows Updater Takeover Start ---',
  END: '// --- Antigravity Hakimi Windows Updater Takeover End ---',
};

/** 官方 updater.js 里 `electron-updater` 的引入语句（接管块必须插在它之后）。 */
const ANCHOR = 'const electron_updater_1 = require("electron-updater");';

const TAKEOVER_BODY = `
${TAGS.START}
try {
    if (process.platform === 'win32') {
        (function () {
            const _hakimiPath = require('path');
            const _hakimiFs = require('fs');
            const _hakimiCp = require('child_process');
            const _hakimiApp = require('electron').app;
            const _hakimiBase = _hakimiPath.join(process.env.LOCALAPPDATA || '', 'AntigravityContextMeter');
            const _hakimiPs1 = _hakimiPath.join(_hakimiBase, 'repatch', 'windows', 'update-runner.ps1');
            const _hakimiUpdater = electron_updater_1.autoUpdater;
            const _hakimiOrigQuit = _hakimiUpdater.quitAndInstall.bind(_hakimiUpdater);

            const _hakimiAckPath = _hakimiPath.join(_hakimiBase, 'runner-start.ack');
            const _hakimiSpawnLogPath = _hakimiPath.join(_hakimiBase, 'logs', 'update-spawn.log');
            const _hakimiSpawnLog = function (_hakimiText) {
                try {
                    _hakimiFs.mkdirSync(_hakimiPath.join(_hakimiBase, 'logs'), { recursive: true });
                    _hakimiFs.appendFileSync(
                        _hakimiSpawnLogPath,
                        '[' + new Date().toISOString() + '] ' + _hakimiText + String.fromCharCode(10),
                        'utf8'
                    );
                } catch (_hakimiSpawnLogErr) {}
            };
            const _hakimiSleepSync = function (_hakimiMs) {
                try {
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, _hakimiMs);
                } catch (_hakimiSleepErr) {
                    const _hakimiEnd = Date.now() + _hakimiMs;
                    while (Date.now() < _hakimiEnd) { /* busy wait */ }
                }
            };

            // 按需下载：guard 关掉了 autoDownload，所以「发现可用更新」之后
            // 必须由用户点击显式触发 downloadUpdate()，否则状态永远停在
            // AvailableForDownload，顶栏按钮点了也不会有任何反应。
            let _hakimiDownloadPromise = null;

            // electron-updater 的 downloadUpdate() 依赖 checkForUpdates() 建立的
            // updateInfoAndProvider 上下文；刚启动就点按钮时上下文还没建立，会直接抛
            // "Please check update first"。这里补一次检查再下载。
            const _hakimiCheckOnce = function () {
                return _hakimiUpdater.checkForUpdates().then(function (_hakimiCheck) {
                    const _hakimiInfo = _hakimiCheck && _hakimiCheck.updateInfo;
                    const _hakimiCur = String(_hakimiApp.getVersion() || '');
                    if (!_hakimiInfo || !_hakimiInfo.version || _hakimiInfo.version === _hakimiCur) {
                        const _hakimiNoUpdate = new Error('NO_UPDATE_AVAILABLE');
                        _hakimiNoUpdate.code = 'HAKIMI_NO_UPDATE';
                        throw _hakimiNoUpdate;
                    }
                });
            };

            const _hakimiEnsureDownload = function () {
                try {
                    if (_hakimiUpdater.installerPath || _hakimiUpdater.downloadedUpdateHelper) {
                        return Promise.resolve('ready');
                    }
                    if (_hakimiDownloadPromise) {
                        return Promise.resolve('downloading');
                    }
                    const _hakimiPrepared = _hakimiUpdater.updateInfoAndProvider
                        ? Promise.resolve()
                        : _hakimiCheckOnce();
                    _hakimiDownloadPromise = _hakimiPrepared
                        .then(function () {
                            console.log('[Hakimi] 用户触发下载更新包');
                            return _hakimiUpdater.downloadUpdate();
                        })
                        .catch(function (_hakimiRetryErr) {
                            // 上下文在检查与下载之间失效时（后台检查会重置），补查一次重试。
                            const _hakimiMsg = String((_hakimiRetryErr && _hakimiRetryErr.message) || '');
                            if (/please check update first/i.test(_hakimiMsg)) {
                                return _hakimiCheckOnce().then(function () {
                                    console.log('[Hakimi] 补检查完成，重试下载更新包');
                                    return _hakimiUpdater.downloadUpdate();
                                });
                            }
                            throw _hakimiRetryErr;
                        })
                        .then(function () {
                            console.log('[Hakimi] 更新包下载完成，等待用户点「重启以更新」');
                            return 'downloaded';
                        })
                        .catch(function (_hakimiDlErr) {
                            if (_hakimiDlErr && _hakimiDlErr.code === 'HAKIMI_NO_UPDATE') {
                                console.log('[Hakimi] 检查更新：当前已是最新版本');
                                return 'none';
                            }
                            const _hakimiErrMsg = (_hakimiDlErr && _hakimiDlErr.message) || String(_hakimiDlErr);
                            console.warn('[Hakimi] 更新包下载失败:', _hakimiErrMsg);
                            try {
                                const _hakimiDialog = require('electron').dialog;
                                if (_hakimiDialog && _hakimiDialog.showMessageBox) {
                                    Promise.resolve(
                                        _hakimiDialog.showMessageBox({
                                            type: 'error',
                                            title: '更新下载失败',
                                            message: 'Antigravity 更新包下载失败，请稍后重试。',
                                            detail: _hakimiErrMsg,
                                        })
                                    ).catch(function () {});
                                }
                            } catch (_hakimiDialogErr) {}
                            return 'error';
                        })
                        .then(function (_hakimiDlState) {
                            _hakimiDownloadPromise = null;
                            return _hakimiDlState;
                        });
                    return Promise.resolve('downloading');
                } catch (_hakimiEnsureErr) {
                    console.warn('[Hakimi] ensureDownload 异常:', _hakimiEnsureErr && _hakimiEnsureErr.message);
                    return Promise.resolve('error');
                }
            };
            globalThis.__hakimiUpdaterBridge = { ensureDownload: _hakimiEnsureDownload };

            _hakimiUpdater.quitAndInstall = function (isSilent, isForceRunAfter) {
                try {
                    if (!_hakimiUpdater.installerPath && !_hakimiUpdater.downloadedUpdateHelper) {
                        // 还没有下载好的安装包：只触发下载，绝不退出应用。
                        console.log('[Hakimi] 尚无已下载的更新包，转为触发下载');
                        void _hakimiEnsureDownload();
                        return;
                    }
                    if (!_hakimiFs.existsSync(_hakimiPs1)) {
                        console.warn('[Hakimi] 未找到重打器，按原生逻辑更新（补丁会丢失）');
                        return _hakimiOrigQuit(isSilent, isForceRunAfter);
                    }
                    // 和 macOS 一样，点「重启以更新」先给一个明确的确认提示：
                    // 官方 quitAndInstall 会先关语言服务（实测卡 2~3 秒），没有提示会像「点了没反应」。
                    let _hakimiTargetVersion = '';
                    try {
                        const _hakimiInfo =
                            _hakimiUpdater.updateInfoAndProvider && _hakimiUpdater.updateInfoAndProvider.updateInfo;
                        if (_hakimiInfo && _hakimiInfo.version) {
                            _hakimiTargetVersion = String(_hakimiInfo.version);
                        }
                    } catch (_hakimiInfoErr) {}
                    try {
                        const _hakimiAskDlg = require('electron').dialog;
                        if (_hakimiAskDlg && _hakimiAskDlg.showMessageBoxSync) {
                            const _hakimiChoice = _hakimiAskDlg.showMessageBoxSync({
                                type: 'question',
                                buttons: ['立即重启并更新', '取消'],
                                defaultId: 0,
                                cancelId: 1,
                                noLink: true,
                                title: '重启以更新',
                                message:
                                    '即将重启 Antigravity' +
                                    (_hakimiTargetVersion ? ' 并安装 ' + _hakimiTargetVersion : '') +
                                    '。',
                                detail:
                                    '安装完成后会自动重打补丁并重新拉起应用，大约需要 1 分钟；期间应用会关闭。',
                            });
                            if (_hakimiChoice !== 0) {
                                console.log('[Hakimi] 用户取消了重启更新');
                                return;
                            }
                        }
                    } catch (_hakimiAskErr) {
                        console.warn('[Hakimi] 更新确认弹窗失败，继续执行:', _hakimiAskErr && _hakimiAskErr.message);
                    }
                    _hakimiFs.mkdirSync(_hakimiPath.join(_hakimiBase, 'logs'), { recursive: true });
                    _hakimiFs.writeFileSync(
                        _hakimiPath.join(_hakimiBase, 'pending-update.json'),
                        JSON.stringify(
                            {
                                at: Date.now(),
                                fromVersion: _hakimiApp.getVersion(),
                                // 独立副本与官方安装共用同一个重打器目录，所以必须把
                                // 「当前这个 exe 所在的安装目录」显式传下去。
                                installDir: _hakimiPath.dirname(_hakimiApp.getPath('exe')),
                            },
                            null,
                            2
                        )
                    );
                    try { _hakimiFs.unlinkSync(_hakimiAckPath); } catch (_hakimiAckCleanErr) {}
                    const _hakimiSystemRoot = process.env.SystemRoot || 'C:' + String.fromCharCode(92) + 'Windows';
                    const _hakimiPwsh = _hakimiPath.join(
                        _hakimiSystemRoot,
                        'System32',
                        'WindowsPowerShell',
                        'v1.0',
                        'powershell.exe'
                    );
                    // 用 cmd start + 绝对路径：直接 spawn('powershell.exe') 在 Electron 主进程里
                    // 依赖 PATH，启动失败只会触发异步 error 事件（没人监听时静默），实测会留下
                    // 「应用卡一下、什么都没发生」的死状态。
                    const child = _hakimiCp.spawn(
                        _hakimiPath.join(_hakimiSystemRoot, 'System32', 'cmd.exe'),
                        [
                            '/c',
                            'start',
                            '""',
                            '/min',
                            _hakimiPwsh,
                            '-NoProfile',
                            '-ExecutionPolicy',
                            'Bypass',
                            '-WindowStyle',
                            'Hidden',
                            '-File',
                            _hakimiPs1,
                        ],
                        { detached: true, stdio: 'ignore', windowsHide: true, cwd: _hakimiBase }
                    );
                    child.on('error', function (_hakimiSpawnErr) {
                        _hakimiSpawnLog('spawn error: ' + ((_hakimiSpawnErr && _hakimiSpawnErr.message) || String(_hakimiSpawnErr)));
                    });
                    child.on('exit', function (_hakimiSpawnCode) {
                        _hakimiSpawnLog('cmd exit code=' + _hakimiSpawnCode);
                    });
                    child.unref();
                    _hakimiSpawnLog('spawned cmd pid=' + child.pid);

                    // 同步等 runner 的 ack：确认它真的跑起来了再退出应用。
                    const _hakimiDeadline = Date.now() + 8000;
                    let _hakimiAcked = false;
                    while (Date.now() < _hakimiDeadline) {
                        if (_hakimiFs.existsSync(_hakimiAckPath)) {
                            _hakimiAcked = true;
                            break;
                        }
                        _hakimiSleepSync(120);
                    }
                    if (!_hakimiAcked) {
                        _hakimiSpawnLog('runner ack timeout');
                        console.warn('[Hakimi] 更新执行器未在 8 秒内启动，已取消退出应用');
                        try {
                            const _hakimiDlg = require('electron').dialog;
                            if (_hakimiDlg && _hakimiDlg.showErrorBox) {
                                _hakimiDlg.showErrorBox(
                                    '更新未启动',
                                    '后台更新执行器没有响应，应用保持运行。请稍后重试「重启以更新」，或手动运行 AntigravityContextMeter 下的 repatch\\\\windows\\\\update-runner.ps1。'
                                );
                            }
                        } catch (_hakimiDlgErr) {}
                        return;
                    }
                    _hakimiSpawnLog('runner acked');
                    console.log('[Hakimi] 已接管 quitAndInstall：安装完成后会自动重打补丁并拉起应用');
                    setTimeout(function () { _hakimiApp.exit(0); }, 300);
                    return;
                } catch (_hakimiErr) {
                    console.warn('[Hakimi] 更新接管失败，回退原生更新:', _hakimiErr && _hakimiErr.message);
                }
                return _hakimiOrigQuit(isSilent, isForceRunAfter);
            };
        })();
    }
}
catch (_hakimiTakeoverErr) {
    console.warn('[Hakimi] updater takeover init failed:', _hakimiTakeoverErr && _hakimiTakeoverErr.message);
}
${TAGS.END}
`;

/**
 * 在 `dist/updater.js` 里注入接管块。幂等：已注入则 changed=false。
 * @param {string} source
 * @returns {{text:string, changed:boolean}}
 */
function injectUpdaterTakeover(source) {
  if (typeof source !== 'string' || !source) {
    throw new Error('dist/updater.js 内容为空，无法注入更新接管');
  }
  if (isUpdaterTakeoverInstalled(source)) {
    return { text: source, changed: false };
  }

  const parts = source.split(ANCHOR);
  if (parts.length !== 2) {
    throw new Error(`更新接管锚点必须唯一命中: ${ANCHOR} (matches=${parts.length - 1})`);
  }
  return { text: `${parts[0]}${ANCHOR}${TAKEOVER_BODY}${parts[1]}`, changed: true };
}

/** 是否已注入接管块。 */
function isUpdaterTakeoverInstalled(source) {
  return (
    typeof source === 'string' &&
    source.includes(TAGS.START) &&
    source.includes(TAGS.END) &&
    source.includes('_hakimiUpdater.quitAndInstall')
  );
}

module.exports = {
  TAGS,
  ANCHOR,
  TAKEOVER_BODY,
  injectUpdaterTakeover,
  isUpdaterTakeoverInstalled,
};
