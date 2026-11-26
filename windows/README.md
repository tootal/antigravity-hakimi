# Windows 地区解锁（`windows/`）

面向 **Windows 版 Antigravity 桌面客户端（Electron）** 的地区限制修复。只解决登录时出现的

> Sorry, this account is ineligible to use Antigravity

不解决账号被封禁、需要扫码验证、以及后端按真实出口 IP 拒绝的情况。

## 为什么 macOS 的补丁不能直接搬过来

macOS 侧（[`meter-region-unlock.js`](../payload/dist/meter-region-unlock.js)）改的是 `language_server` Mach-O 二进制里 `authclient.ValidateAndOnboardAccount` 的 `"free-tier"` 判定分支。Windows 上同一个函数在 PE/amd64 里，指令特征完全不同，且 200MB 的 Go 二进制每次官方升级都要重新匹配。

这里换了一条不碰二进制的路径：**把语言服务的接口端点重定向到本机反代，在回包里去掉地区不合格标记。**

## 判定链路

```
Antigravity.exe (Electron 主进程)
  └─ spawn language_server.exe --cloud_code_endpoint <E> --api_server_url <A>
       └─ POST https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist
            └─ 响应 ineligibleTiers = [{reasonCode: "UNSUPPORTED_LOCATION", tierId: "free-tier"}]
                 └─ Go: authclient.ValidateAndOnboardAccount → 不合格
                      └─ 渲染层收到 get_auth_status valid=false → 显示 ineligible 遮罩
```

登录（OAuth）本身是成功的，失败发生在拿到 token 之后的这一次 `loadCodeAssist`。所以修的是**客户端与服务端之间的这一次响应**，而不是前端界面。

## 补丁做了什么

1. `dist/lsDefaults.js`：`LS_CLOUD_CODE_ENDPOINT` / `LS_API_SERVER_URL` 改成 `http://127.0.0.1:28888` / `28889`（这两个值正是主进程传给 `language_server.exe` 的 `--cloud_code_endpoint` / `--api_server_url`）。
2. 注入 `dist/hakimiRegionProxy.js` + `dist/hakimiRegionProxyCore.js`：在 Electron 主进程里起两个本地反代，转发到 `daily-cloudcode-pa.googleapis.com` / `generativelanguage.googleapis.com`。
3. 只对 `loadCodeAssist` 缓冲并改写：清空 `ineligibleTiers`，必要时把 `currentTier` 从 `free-tier` 扶正；**其余请求（含 SSE 流式输出）原样透传**，不影响回复速度。
4. `dist/main.js` 首行后插入 `require("./hakimiRegionProxy");`。

未修改：`language_server.exe`、任何提示词、请求载荷、渲染层 `fetch` / `XMLHttpRequest` / `WebSocket`。

## 与 macOS 版的策略差异

| | macOS | Windows |
|---|---|---|
| 官方包 | 只读不改，另建 `哈基米.app` 副本 | 原地打补丁（首次自动备份） |
| 解锁方式 | 二进制 `ValidateAndOnboardAccount` 分支 | 端点重定向 + 响应改写 |
| 完整性 | 需同步 `ElectronAsarIntegrity` + `codesign` | 无签名/完整性约束，无需处理 |
| 回退 | 删掉副本即可 | `--rollback` 用 `app.asar.bak` 还原 |

Windows 不做第二份副本是因为整套安装目录 300MB+（`resources/bin/language_server.exe` 单个就 200MB），复制成本高且没有 macOS 的代码签名收益。

## 用法

先**完全退出** Antigravity（任务管理器里确认没有残留 `Antigravity` 进程），否则 `app.asar` 被占用会直接报错退出。

```powershell
node windows/apply-region-fix.js --status   # 只读：看是否已打补丁、有无备份
node windows/apply-region-fix.js            # 打补丁
node windows/apply-region-fix.js --rollback # 回退到官方原版
```

参数：

- `--resources-path <dir>`：自定义 `resources` 目录（默认依次探测 `%LOCALAPPDATA%\Programs\antigravity\resources`、`%LOCALAPPDATA%\Programs\Antigravity\resources`、`%ProgramFiles%\Antigravity\resources`）。
- `--json`：机器可读输出（与 `scripts/doctor.js` 风格一致）。
- `--skip-port-check`：跳过 28888/28889 的占用检查（不建议）。

打完启动客户端，按正常流程用 Google 账号登录即可。日志在 `%LOCALAPPDATA%\Antigravity\logs\region-proxy.log`。

## 官方更新之后

升级会覆盖 `app.asar`，补丁随之消失，而 `app.asar.bak` 还停在旧版本。脚本已处理：

- 检测到 `app.asar` 比备份新时，把旧备份改名为 `app.asar.bak.<时间戳>` 归档，再从当前版本重建备份，**不会把客户端回写成旧版本**；
- 重新执行一次 `node windows/apply-region-fix.js` 即可。

## 已知限制

- 反代端口固定 28888/28889。被占用时补丁会拒绝执行（运行时表现为又回到 ineligible），需要先释放端口。
- 只覆盖 Electron 桌面客户端；`agy` CLI 与 macOS 侧的余额卡片 / 多账号冷切换 / 图标 / 汉化等模块不在本目录范围内。
- 绕过的是服务条款里的地区限制，账号仍有被限制或停用的风险；后端仍按真实出口 IP 与账号判定，这一步只解除客户端侧拦截。

## 测试

```bash
node --test test/windows-region-fix.test.js
```

覆盖：端点改写幂等性、`main.js` 注入幂等性、`loadCodeAssist` 响应改写（含 `free-tier` 扶正与无需改动返回 `null`）、`resources` 路径探测、注入源码不含任何外发请求拦截钩子，以及在合成 `app.asar` 上跑通 apply → status → rollback 闭环。
