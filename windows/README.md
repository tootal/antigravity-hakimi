# Windows 支持：地区解锁 + 用量统计 + 汉化

这是仓库的 Windows 分支实现。**不动 `language_server.exe`、不复制第二份客户端**，直接在 `%LOCALAPPDATA%\Programs\antigravity\resources\app.asar` 上原地打补丁，并保留官方原版备份，可一键回退。

## 一条命令

```powershell
node windows/apply-hakimi-win.js             # 地区解锁 + 用量统计（Context Meter）+ 简体中文
node windows/apply-hakimi-win.js --status    # 只读：看各模块是否已注入、备份在哪
node windows/apply-hakimi-win.js --rollback  # 恢复官方原版 app.asar
node windows/apply-hakimi-win.js --region-only   # 只要地区解锁，不注入 meter / 汉化
node windows/build-standalone-win.js             # 构建独立副本（官方安装保持原版）
```

`npm run win:apply` / `win:status` / `win:rollback` 等价。执行前请**完全退出 Antigravity**（含托盘与残留 `language_server.exe`），脚本会检查 `28888` / `28889` 是否被占用。

## 为什么这么改

官方判定点不在 Electron 前端，而在 Go 语言服务里：

1. `dist/lsDefaults.js` 定义 `LS_API_SERVER_URL` / `LS_CLOUD_CODE_ENDPOINT`，经 `baseLsArgs` 以 `--api_server_url` / `--cloud_code_endpoint` 传给 `resources\bin\language_server.exe`。
2. 登录成功后，语言服务请求 `v1internal:loadCodeAssist`，响应带 `ineligibleTiers[].reasonCode = UNSUPPORTED_LOCATION`（`tierId = free-tier`），`authclient.ValidateAndOnboardAccount` 据此判不合格 → UI 报 `ineligible`。
   - 日志证据：`%APPDATA%\Antigravity\logs\language_server.log` 里的 `failure_kind=ineligible` / `[auth-status] valid=false reason=ineligible`。

因此 Windows 侧做两件事：

- **端点重定向**：把 `dist/lsDefaults.js` 的两个官方端点改成 `http://127.0.0.1:28888`（cloudcode）/ `28889`（generativelanguage）。
- **本地反代改写**：主进程内 `dist/hakimiRegionProxy.js` 转发到真实域名，只对 `loadCodeAssist` 的 JSON 响应做缓冲改写——清空 `ineligibleTiers`。不触碰 `currentTier` / `allowedTiers` / `paidTier` / `cloudaicompanionProject`：这些是服务端按账号实际订阅返回的结果，Pro 账号本来就拿到 `standard-tier` 和 `g1-pro-tier`，改写它们只会凭空扩大违规面。其余流量（含 SSE 流式）原样 pipe，不解压、不缓存。

> 为什么不改二进制：macOS 版是对 arm64 Mach-O 的 `__TEXT` 段 + Go `.gopclntab` 定位 `authclient.ValidateAndOnboardAccount`、把 `b.ne` 改成无条件跳转。这套与架构、文件格式强绑定，Windows 的 `language_server.exe` 是 208MB Go PE，做同等 patch 风险与维护成本都高得多；端点重定向 + 响应改写能达到同样效果，官方升级后重打即可。

## 用量统计与汉化怎么来的

复用上游 macOS 的注入管线（`payload/dist/hakimi-asar-packer.js` 的五步流程），只砍掉 macOS 专属部分：

| 步骤 | Windows | 说明 |
| --- | --- | --- |
| `dist/utils.js` 注入 | ✅ | `createWindow` / `win.loadURL` / `wins[0].focus()` / `showOrCreateWindow` 四个锚点在 Windows 包内唯一命中，装的是 `installContextMeter(win)` |
| `dist/preload.js` 注入 | ✅ | Context Meter API + Markdown 修复 + `zh-CN` 词表与 `i18n-runtime.js` |
| payload 模块拷贝 | ✅ | `meter-main` 等 23 个文件；macOS 专属模块一并拷入，但它们都是惰性 `require`，不会被调用 |
| Remote SSH 注入 | ❌ | Windows 端不用这条通道 |
| `dist/updater.js` 更新接管 | ✅（方式不同） | Windows 是 `electron-updater` + NSIS：关自动更新 + 按需下载 + 接管 `quitAndInstall`，点「重启以更新」也不会掉补丁；不包装 Squirrel |
| `dist/ipcHandlers.js` 按需下载 | ✅ | 把 `updater:apply` 改写成真正触发 `downloadUpdate()`，否则守卫下「发现可用更新」点不动 |
| `dist/main.js` 网络代理入口 | ✅ | 在 `"use strict"` 之后注入 `initializeNetwork()`，让语言服务子进程继承代理环境变量 |
| 图标替换 | ❌ | `.icns` / `sips` / `codesign` 属 macOS |

已知限制：渲染层的「账号切换 / 换图标 / 自动更新」卡片是编译产物里的固定 UI（仓库红线不允许手改 `payload/dist/meter-renderer.js`），Windows 上仍会显示，但点击会失败，忽略即可。

## 打包器要点（`windows/pack-hakimi-win.js`）

- **拿备份当源要建 junction**：官方 unpacked 文件在 `app.asar.unpacked`，而备份叫 `app.asar.bak`；`extractAll` 只认 `<asar>.unpacked`，直接拿备份当源会静默丢掉 377 个 unpacked 文件。打包前会把备份复制成临时 `app.asar` 并 `symlink(..., 'junction')` 到真实 unpacked 目录。
- **校验换成 Windows 版**：上游 `verifyHeaderMetadataPreserved` 会因 `Executable flag mismatch`（Windows 没有 unix 可执行位）直接失败，这里只比对文件集合、`size` 与 `unpacked` 标记。
- **产物保持官方布局**：`unpackDir: '**/chrome-devtools-mcp'` + `skipUnpackedWrite: true`，asar 6.7MB → 8.1MB（不是把 unpacked 塞进包里的 20MB）。
- **原子写入**：先写 `.hakimi-win-<pid>.app.asar` 再覆盖，并留一份 `app.asar.prev-<时间戳>` 兜底。

## 更新接管（点「重启以更新」也不掉补丁）

Windows 的官方更新链路与 macOS 完全不同：`dist/updater.js` 用 `electron-updater` + generic provider（`app-update.yml` 指向 Google 的 manifest 服务），下载的是 **NSIS 安装器**，安装时整目录替换 —— `app.asar` 里的补丁会被直接覆盖，用户会毫无提示地掉回未打补丁状态。

接管分两层。

### 第一层：守卫（不做后台自动更新）

把 `dist/updater.js` 里官方自己的两处赋值改写掉：

```js
// 官方原文
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = app.isPackaged && process.platform !== 'win32';

// 打补丁后
autoUpdater.autoDownload = false;            /* hakimi-updater-guard */
autoUpdater.autoInstallOnAppQuit = false;    /* hakimi-updater-guard */
```

> 必须是**改写赋值本身**，而不是在 `require("electron-updater")` 之后抢先设置一遍。
> 官方 `initAutoUpdater()` 里会显式写回 `autoDownload = true`，抢跑写法会被无声覆盖 —— 2.36.0 上实测过，日志里照样出现 `Downloading update`。

效果：版本检查照常（启动日志仍是 `Checking for update` → `Up to date (2.36.0)`），但不会自动下载，也不会在退出时静默安装。

### 第二层：按需下载（点「发现可用更新」才开始下）

关掉 `autoDownload` 会带来一个副作用：官方状态机本来靠它自动串联「发现新版本 → 下载 → 可重启」。守卫一关，顶栏虽然照样出现「发现可用更新 →」，但点下去**什么都不会发生**，日志里一行都不加，状态永远停在 `available for download`。

两个原因叠在一起：

- `dist/updater.js` 的 `update-available` 只广播 `AvailableForDownload`，真正开始下载是 `autoDownload` 触发的；`applyHostUpdate()` 对 `AvailableForDownload` / `Downloading` 直接 `return true`（注释写「已在下载」），这个假设在守卫下完全落空；
- `dist/ipcHandlers.js` 的 `localOnly('updater:apply', ...)` 只 `broadcastState({ type: UpdateState.Ready })` —— 一个**没有 `version` 字段**的假 Ready，前端 schema 校验不通过直接丢弃，所以点击静默失败。

改法（`windows/updater-apply.js`）：把 `updater:apply` 的 handler 改写成先向 `globalThis.__hakimiUpdaterBridge.ensureDownload()` 要下载，只有返回 `'ready'`（早就下好了）才照旧广播 Ready；下载中的进度靠官方 `download-progress` 刷，下载完靠官方 `update-downloaded` 广播带 `version` 的 `Ready`。桥接由 `updater-takeover.js` 挂上，同时给 `quitAndInstall` 加一道前置：手上没有安装包时只触发下载、**绝不退出应用**。

`ensureDownload()` 还必须守住两个前置，否则点下去会直接弹「更新下载失败」：

- `downloadUpdate()` 依赖 `checkForUpdates()` 建立的 `updateInfoAndProvider`。刚启动就点按钮时它还是空的，直接抛 `Please check update first`。所以上下文为空时先补一次检查，并对这个错误再做一次「补检查 + 重试」。
- 已下载过的包要复用 `pending` 缓存：sha512 命中时 `downloadUpdate()` 约 0.5 秒返回，不会重复拉 165MB，顶栏随即变成「重启以更新」。

语义上对齐 macOS 的 `hakimi-updater.js`：后台绝不自动下载，全部由用户显式触发；下完顶栏变成「重启以更新 →」，再点才走第三层的接管重打。

### 第三层：接管（用户主动点更新也不丢）

拦下 `quitAndInstall`：不直接让 NSIS 冲掉 asar，而是先拉起一个后台 PowerShell runner，然后退出应用。runner 负责：

1. 等所有 Antigravity 进程退出；
2. 跑官方安装器（`--updated`，不让它自己 `--force-run`）；
3. 等 `app.asar` 真正落盘稳定（NSIS 的「进程退出」≠「写完」，实测中间会有文件短暂消失的窗口）；
4. 清掉安装器可能自动拉起的实例（否则它加载的是未打补丁的代码，还会占着单实例锁）；
5. 用**新版 `Antigravity.exe` 的 `ELECTRON_RUN_AS_NODE` 模式**跑重打脚本（Electron 自带 Node，用户机器不需要装 Node）；
6. 拉起应用。

重打脚本住在安装目录之外：

```
%LOCALAPPDATA%\AntigravityContextMeter\repatch\
  config.json                 # 安装目录、端口、模块开关
  windows\*.js, update-runner.ps1
  payload\dist\**             # 注入管线，约 1.8MB
```

所以用户视角就是：点「重启以更新」→ 弹确认框（立即重启 / 取消）→ 应用关闭 → 几十秒后带补丁的新版本回来。

几个实现细节（都是实测踩出来的）：

- 用 Electron 当 Node 跑脚本时，Electron 仍会劫持 `fs` 把 `*.asar` 当目录，`openSync('app.asar','r+')` 会抛 ENOENT。重打脚本第一行必须 `process.noAsar = true`。
- `.ps1` 部署时统一补 UTF-8 BOM：系统自带的 PowerShell 5.1 对无 BOM 文件按 ANSI 解析，中文会让引号配对错乱直接 ParserError。
- 独立副本与官方安装共用这一个重打器目录，所以 `quitAndInstall` 会把「当前 exe 所在目录」写进 `pending-update.json`，runner 优先按它走，避免副本更新去重打官方目录。
- 拉起 runner 必须用 `cmd.exe /c start` + **绝对路径**的 `powershell.exe`。直接 `spawn('powershell.exe')` 依赖 PATH，失败只触发没人监听的异步 `error` 事件，表现为「点了卡一下、什么都没发生」。
- 退出应用前同步等 `runner-start.ack`（runner 第一件事写它）：8 秒内没等到就**不退出**，弹「更新未启动」错误框。这一步是为了避免「应用关掉了、更新却没开始」的死状态，代价是先卡一下（正常约 0.3~1 秒）。

日志：`%LOCALAPPDATA%\AntigravityContextMeter\logs\update-runner.log`（runner 流程）、`update-spawn.log`（拉起 runner 的 spawn / ack 结果）。

`--no-updater-guard` 可以同时关掉守卫、按需下载与接管（不推荐，除非你打算手动管版本）。

守卫、按需下载与接管都是幂等的（行内标记识别），重复打补丁不会叠加；官方哪天改了这些写法，注入会直接报错而不是静默放过。

## 网络代理（配置页自定义 HTTP 代理）

设置面板里的「🌐 网络代理」卡片与 macOS 是同一份实现（`payload/dist/hakimi-network.js`），纯 Electron/Node，没有 macOS 专属 API，因此整块能力在 Windows 上原样可用。

配置：勾选开关 + 填 `http://host:port`，保存后**重启应用生效**。

校验规则（`normalizeProxy`）：

- 只接受 `http://` 协议，`socks5://`、`https://` 会被拒；
- 不接受用户名密码（`http://u:p@host:port` 拒绝）；
- 不接受路径、查询串、锚点，`http://host:port/` 会被归一化成 `origin`；
- 开了开关但地址为空会报「请填写代理服务器地址」。

生效方式分两条路：

| 通道 | 做法 |
| --- | --- |
| 子进程（语言服务、agy CLI） | 写 `HTTP_PROXY` / `HTTPS_PROXY` / `http_proxy` / `https_proxy`，`NO_PROXY` / `no_proxy` 在原有值后追加 `localhost,127.0.0.1,::1`，于是 `spawn` 出去的进程天然继承 |
| Electron 自身请求 | `whenReady()` 后对 `session.defaultSession` 调 `setProxy({ mode: 'fixed_servers', proxyRules, proxyBypassRules: '<local>' })`；每个新建 webContents 的 session 在 `bindToWc` 里再配一次 |

为什么必须在入口最早注入：代理靠进程环境变量传给子进程，只能赶在 `spawn` 之前设置，晚一步语言服务就继承不到。所以 `dist/main.js` 的注入点在 `"use strict"` 之后、官方代码之前（与地区解锁的 require 并列），Windows 由 `pack-hakimi-win.js` 的 `injectNetworkInit()` 完成，`verifyPacked` 的 `networkInit` 项检查标记与 `dist/hakimi-network.js` 是否同时存在。

配置存放：`%LOCALAPPDATA%\AntigravityContextMeter\modules.json` 的 `networkProxy: { enabled, url }`。老配置文件没有该字段时按 `{ enabled: false, url: '' }` 处理，只有保存过一次才会写回。

原始环境快照存在 `HAKIMI_NETWORK_ORIGINAL_ENV`（只随进程环境传递，不落配置），这样 `app.relaunch` 后不会把「用户原本就有的代理」当成自己的写入值再叠一层；关闭开关时会还原成启动时的原值。

失败行为是 fail-open：配置损坏或校验失败时退化为「禁用」，只打一条 `[HakimiNetwork]` 警告，绝不让应用启动失败。

## 独立副本模式（`哈基米.exe` 等价）

macOS 是复制官方包成 `哈基米.app`；Windows 可以用同一思路，把整个安装目录复制一份，只在副本里打补丁：

```powershell
node windows/build-standalone-win.js              # 默认 %LOCALAPPDATA%\Programs\hakimi
node windows/build-standalone-win.js --dest "D:\hakimi" --force
node windows/build-standalone-win.js --status
node windows/build-standalone-win.js --rollback   # 只删带 marker 的副本，防误删
```

流程：

1. `robocopy /MIR` 复制官方安装目录（约 800MB，含 `resources\bin` 的 208MB 语言服务）；
2. 清掉复制过来的补丁残留（`app.asar.prev-*`、`.hakimi-win-*.app.asar`）；
3. 用**官方原版 asar**（优先官方安装的 `app.asar.bak`，没有就用未打补丁的 `app.asar`，都没有就要求 `--clean-asar`）重新打包到副本；
4. 注入更新守卫，写 `.hakimi-standalone.json` 标记（记录构建时间、官方版本、模块状态）。

注意：

- 副本与官方安装共享 userData（`%APPDATA%\Antigravity`），登录态与会话通用 —— 和 macOS 共用 `com.google.antigravity` 的身份是一个道理；
- 两份**不要同时启动**（Electron 单实例锁会挡第二个）；
- 副本里同样能自检：`--status` 会读 asar 判断地区解锁/用量/汉化/网络代理/更新守卫五项；
- 官方升级后，重建副本（`--force`）即可，官方安装不受影响；
- 副本里点应用内更新也会走接管（runner 按 `pending-update.json` 认准副本目录重打），但重建副本（`--force`）仍是更省事的方式。

## 状态与回退

`--status` 读当前 asar 判断三类注入：

```
安装目录  : C:\Users\<you>\AppData\Local\Programs\antigravity\resources
补丁状态  : 已打补丁
地区解锁  : 已启用
用量统计  : 已启用
界面汉化  : 已启用
网络代理  : 已启用
更新守卫  : 已启用
更新接管  : 已启用
按需下载  : 已启用
自恢复    : 已启用
备份      : ...\resources\app.asar.bak
app.asar  : 8.96 MB
```

- 备份是**官方原版**；`--rollback` 用它覆盖回 `app.asar`。
- 官方 NSIS 更新会**整目录替换** resources：`app.asar` 变回官方原版，连 `app.asar.bak` 也会一起消失（2.36.0 实测如此）。走应用内更新时接管会处理；如果你绕过接管手工装了官方包，重跑一次 `win:apply` 即可。
- 若当前 asar 与 bak 都被打过补丁（例如更新后又被旧版本打过），脚本会拒绝执行，并提示用 `--source-asar` 指定一份官方原版。

## 日志

- 反代：`%LOCALAPPDATA%\Antigravity\logs\region-proxy.log`（每次启动打印 `boot` 与两条 `[listen]`，`loadCodeAssist` 记 `rewrite=`）。
- 语言服务：`%APPDATA%\Antigravity\logs\language_server.log`（登录成功后应看到 `CCPA routed this account to AICode`，不再有 `reason=ineligible`）。
- Meter 状态目录：`%LOCALAPPDATA%\AntigravityContextMeter`（首次启动生成 `modules.json`）。
- 更新接管：`%LOCALAPPDATA%\AntigravityContextMeter\logs\update-runner.log`。

## 开发

```powershell
node --test test/windows-region-fix.test.js   # Windows 模块 28 个用例
node windows/deploy-repatch.js                # 只刷新自恢复目录（不重打 asar）
```

`npm test` 里的 `test/asar-and-pruning.test.js` 有 5 个用例是 macOS 专属（`/Applications` 守卫、`.icns`、`ps`、bash 脚本、POSIX 可执行位），在 Windows 上本来就失败，与本改动无关。
