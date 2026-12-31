# Windows 首次导航阻塞排查

## 已确认的现场事实

2026-12-31 的现场日志记录：页面准备用时 232ms，MCP stdio 握手用时 747ms，随后 CDP 连接建立。`Page.navigate` 在 10 秒后仍未返回，MCP 调用在约 60 秒后超时。该会话中的下一次 `browser_tabs` 调用用时 12ms 即完成，发生在用户暂停会话之前。

约 8 分钟后，新会话发起导航，`coldStart:false`。11ms 后旧 `Page.navigate` 的 Promise 返回，总等待时间 478253ms；新调用用时约 1 秒。未看到连接重建。

这说明底层导航请求没有随着 MCP 超时而结束，不能归因为 MCP 握手缓慢，也不能归因为所有工具不可用。

注意：现有日志中的 `slow command settled` / `outcome:completed` 只表示命令 Promise resolve。CDP 的 `Page.navigate` 也可能通过 resolve 返回 `errorText`。这条日志不能证明旧导航成功提交，更不能证明旧 URL 已执行完成。

## 本机验证

在 macOS / Electron 39.8.10 / Chromium 142.0.7444.265 下，使用生产 `BrowserService`、`ElectronPageScope`、工作台 WebSocket 以及真实 Playwright MCP 子进程执行六组独立进程冷启动测试：

| 驱动层 | 首次 data 导航 | 首次本地 HTTP 导航 |
| --- | --- | --- |
| 原生 `webContents.loadURL` | 通过 | 通过 |
| Playwright + 项目 CDP 桥接 | 通过 | 通过 |
| 真实 stdio Playwright MCP | 通过 | 通过 |

以上结果仅代表本机这些夹具，不能据此排除 Windows 平台问题或完整应用启动时序问题。

并发执行视图同步和 285 条合成 Cookie 导入时，原生导航可被 `importProfileData` 完成后的自动 reload 中断，表现为 `ERR_ABORTED`；CDP / MCP 测试通过。现场 Cookie 导入先于 `Page.navigate` 完成，因此尚无证据把这一独立竞争问题当作现场根因。

## Windows 自动对照

在安装了项目依赖的 Windows 仓库根目录运行：

```powershell
node tests/browser-cold-start-electron.spec.mjs
```

每一组都启动全新的 Electron 进程，使用独立临时 profile、本地静态页面和生产浏览器模块；不读取已有 App / Chrome 数据，不访问外网站点。测试输出六组 PASS / FAIL，以及 `report.json` 路径。失败时会保留各阶段事件及错误。

结果解释：

- 原生 HTTP 也失败：优先调查 Electron 原生导航、Windows 网络初始化；不必先归咎于 MCP。
- 原生通过，CDP 失败：优先调查 debugger 挂载、会话路由及导航提交。
- 原生和 CDP 通过，MCP 失败：检查子进程、Playwright MCP 初始化及工具层行为。
- 六组均通过：现场触发条件来自夹具未覆盖的完整应用启动流程、已有 profile 或外部网络环境，不能称为已修复。

需要检验自动挂载时暂停目标的假设时，可做单变量对照：

```powershell
node tests/browser-cold-start-electron.spec.mjs --no-debugger-wait
```

这个参数只影响测试夹具，将页面会话 `Target.setAutoAttach` 的 `waitForDebuggerOnStart` 改为 false；不会修改产品代码。基线失败而该对照成功才构成支持这一假设的证据。

并发导入场景用于调查自动刷新竞争，可另行运行（允许揭示已有竞争导致的失败）：

```powershell
node tests/browser-cold-start-electron.spec.mjs --race
```

报告同时记录本地服务器是否收到了请求、Document 网络事件、原生页面加载事件、debugger 附着事件及 `Page.navigate.errorText`。这些数据用于区分请求未发出、已收到响应但未提交、或已提交而客户端未完成等待。
