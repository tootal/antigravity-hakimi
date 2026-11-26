# Windows 支持：地区解锁 + 用量统计 + 汉化

这是仓库的 Windows 分支实现。**不动 `language_server.exe`、不复制第二份客户端**，直接在 `%LOCALAPPDATA%\Programs\antigravity\resources\app.asar` 上原地打补丁，并保留官方原版备份，可一键回退。

## 一条命令

```powershell
node windows/apply-hakimi-win.js             # 地区解锁 + 用量统计（Context Meter）+ 简体中文
node windows/apply-hakimi-win.js --status    # 只读：看各模块是否已注入、备份在哪
node windows/apply-hakimi-win.js --rollback  # 恢复官方原版 app.asar
node windows/apply-hakimi-win.js --region-only   # 只要地区解锁，不注入 meter / 汉化
```

`npm run win:apply` / `win:status` / `win:rollback` 等价。执行前请**完全退出 Antigravity**（含托盘与残留 `language_server.exe`），脚本会检查 `28888` / `28889` 是否被占用。

## 为什么这么改

官方判定点不在 Electron 前端，而在 Go 语言服务里：

1. `dist/lsDefaults.js` 定义 `LS_API_SERVER_URL` / `LS_CLOUD_CODE_ENDPOINT`，经 `baseLsArgs` 以 `--api_server_url` / `--cloud_code_endpoint` 传给 `resources\bin\language_server.exe`。
2. 登录成功后，语言服务请求 `v1internal:loadCodeAssist`，响应带 `ineligibleTiers[].reasonCode = UNSUPPORTED_LOCATION`（`tierId = free-tier`），`authclient.ValidateAndOnboardAccount` 据此判不合格 → UI 报 `ineligible`。
   - 日志证据：`%APPDATA%\Antigravity\logs\language_server.log` 里的 `failure_kind=ineligible` / `[auth-status] valid=false reason=ineligible`。

因此 Windows 侧做两件事：

- **端点重定向**：把 `dist/lsDefaults.js` 的两个官方端点改成 `http://127.0.0.1:28888`（cloudcode）/ `28889`（generativelanguage）。
- **本地反代改写**：主进程内 `dist/hakimiRegionProxy.js` 转发到真实域名，只对 `loadCodeAssist` 的 JSON 响应做缓冲改写——清空 `ineligibleTiers`；若 `currentTier` 是 `free-tier`，扶正为 `allowedTiers` 里首个非 `free-tier`（兜底 `standard-tier`）。其余流量（含 SSE 流式）原样 pipe，不解压、不缓存。

> 为什么不改二进制：macOS 版是对 arm64 Mach-O 的 `__TEXT` 段 + Go `.gopclntab` 定位 `authclient.ValidateAndOnboardAccount`、把 `b.ne` 改成无条件跳转。这套与架构、文件格式强绑定，Windows 的 `language_server.exe` 是 208MB Go PE，做同等 patch 风险与维护成本都高得多；端点重定向 + 响应改写能达到同样效果，官方升级后重打即可。

## 用量统计与汉化怎么来的

复用上游 macOS 的注入管线（`payload/dist/hakimi-asar-packer.js` 的五步流程），只砍掉 macOS 专属部分：

| 步骤 | Windows | 说明 |
| --- | --- | --- |
| `dist/utils.js` 注入 | ✅ | `createWindow` / `win.loadURL` / `wins[0].focus()` / `showOrCreateWindow` 四个锚点在 Windows 包内唯一命中，装的是 `installContextMeter(win)` |
| `dist/preload.js` 注入 | ✅ | Context Meter API + Markdown 修复 + `zh-CN` 词表与 `i18n-runtime.js` |
| payload 模块拷贝 | ✅ | `meter-main` 等 23 个文件；macOS 专属模块一并拷入，但它们都是惰性 `require`，不会被调用 |
| Remote SSH 注入 | ❌ | Windows 端不用这条通道 |
| `dist/updater.js` 包装 | ❌ | 那是 Squirrel.Mac 接管；Windows 走 Squirrel.Windows，包装会打断原生更新 |
| 图标替换 | ❌ | `.icns` / `sips` / `codesign` 属 macOS |

已知限制：渲染层的「账号切换 / 换图标 / 自动更新」卡片是编译产物里的固定 UI（仓库红线不允许手改 `payload/dist/meter-renderer.js`），Windows 上仍会显示，但点击会失败，忽略即可。

## 打包器要点（`windows/pack-hakimi-win.js`）

- **拿备份当源要建 junction**：官方 unpacked 文件在 `app.asar.unpacked`，而备份叫 `app.asar.bak`；`extractAll` 只认 `<asar>.unpacked`，直接拿备份当源会静默丢掉 377 个 unpacked 文件。打包前会把备份复制成临时 `app.asar` 并 `symlink(..., 'junction')` 到真实 unpacked 目录。
- **校验换成 Windows 版**：上游 `verifyHeaderMetadataPreserved` 会因 `Executable flag mismatch`（Windows 没有 unix 可执行位）直接失败，这里只比对文件集合、`size` 与 `unpacked` 标记。
- **产物保持官方布局**：`unpackDir: '**/chrome-devtools-mcp'` + `skipUnpackedWrite: true`，asar 6.7MB → 8.1MB（不是把 unpacked 塞进包里的 20MB）。
- **原子写入**：先写 `.hakimi-win-<pid>.app.asar` 再覆盖，并留一份 `app.asar.prev-<时间戳>` 兜底。

## 状态与回退

`--status` 读当前 asar 判断三类注入：

```
安装目录  : C:\Users\<you>\AppData\Local\Programs\antigravity\resources
补丁状态  : 已打补丁
地区解锁  : 已启用
用量统计  : 已启用
界面汉化  : 已启用
备份      : ...\resources\app.asar.bak
app.asar  : 8.07 MB
```

- 备份是**官方原版**；`--rollback` 用它覆盖回 `app.asar`。
- 官方更新会替换 `app.asar`，重跑一次 `win:apply` 即可（脚本会把旧备份归档为 `app.asar.bak.<时间戳>`，并用新原版当源）。
- 若当前 asar 与 bak 都被打过补丁（例如更新后又被旧版本打过），脚本会拒绝执行，并提示用 `--source-asar` 指定一份官方原版。

## 日志

- 反代：`%LOCALAPPDATA%\Antigravity\logs\region-proxy.log`（每次启动打印 `boot` 与两条 `[listen]`，`loadCodeAssist` 记 `rewrite=`）。
- 语言服务：`%APPDATA%\Antigravity\logs\language_server.log`（登录成功后应看到 `CCPA routed this account to AICode`，不再有 `reason=ineligible`）。
- Meter 状态目录：`%LOCALAPPDATA%\AntigravityContextMeter`（首次启动生成 `modules.json`）。

## 开发

```powershell
node --test test/windows-region-fix.test.js   # Windows 模块 14 个用例
```

`npm test` 里的 `test/asar-and-pruning.test.js` 有 5 个用例是 macOS 专属（`/Applications` 守卫、`.icns`、`ps`、bash 脚本、POSIX 可执行位），在 Windows 上本来就失败，与本改动无关。
