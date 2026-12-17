# Browser Panel 多会话技术方案

## 目标与边界

让多个任务各自持有内置浏览器会话，并行导航或执行脚本；Browser Panel 可切换查看会话。切换显示目标不应改变后台操作的目标。保留现有 Panel 的录制、脚本执行、CDP、下载、控制台、截图和浏览器 profile 能力。

本期改造普通会话的 Browser Panel，以「一个会话对应一个网页」为范围。多个 Panel 会话共用现有持久化浏览器 profile，因此登录态共享；Bot 的任务网页、独立登录态、单会话内多标签页不纳入本期 Panel 会话列表。并行是指操作互不串线、后台会话可继续工作，不保证所有网站加载同时完成。

**内存控制是本方案的上线前提。** 多会话不能使隐藏页面无限常驻，导致应用内存持续增长甚至崩溃。每个 Panel 会话都必须纳入与 Bot 共用的页面容量统计，并有独立的闲置回收和恢复流程；资源紧张时应优先回收可安全恢复的隐藏页面。不能安全回收时，容量检查应阻止继续创建页面并给出错误，不能为了降内存强行关闭正在编辑、录制、下载或由用户操作的页面。共享资源管理器负责判断何时需要回收，Panel 和 Bot 各自负责执行自己页面的安全回收。

## 现状

- `src/main/browser/core/browser-service.ts` 仅有一个 `activeSession` 和一个 `parked`；虽然 `BrowserSession` 已有 `id`，入口仍固定使用 `BROWSER_SESSION_ID`。
- `src/preload/browser.ts` 的 `onState` 固定订阅 `browser:state:app-browser`；其他操作也没有传会话标识。
- `src/renderer/src/components/browser/BrowserPanel.tsx` 以一个 `BrowserState` 驱动地址栏、视口和控制台。
- `src/main/browser/record`、`src/main/browser/cdp` 的部分入口通过无参 `getWebContents()` 选取目标，存在切换会话后误操作新可见页面的风险。
- Bot 的 `BotBrowserService` 仍用 Playwright `BrowserContext/Page` 管理页面；其页面由 Electron 承载，通过 `ElectronPageScope` 和 `connectOverCDP` 接入 Playwright。Bot 与 Panel 使用不同的页面归属和持久化 profile；两者已共用 `browserResources` 进行原生页面计数、容量检查和压力回收。

## 为什么不直接使用 BotBrowserService

`BotBrowserService` 的核心对象是它自己持有的 Playwright `BrowserContext/Page`，底层页面虽然也由 Electron 承载，但由 Bot 的 `ElectronPageScope`、窗口和独立 profile 管理。当前 Browser Panel 的核心对象是自己的 Electron `WebContentsView/WebContents`，并直接依赖其视口、导航历史、下载、控制台和录制事件。直接调用 Bot 服务无法接管 Panel 已有的 view，也无法保留 Panel 当前的 profile 与页面状态。

另一条可行路线是**把整个 Panel 迁移到 Bot 的页面体系**，此时可以复用 `BotBrowserService`，但要重接 Panel 的实时嵌入显示、录制、脚本执行、CDP、下载和当前浏览器 profile。Bot 的预览及人工接管窗口也不能原样替代 Panel。那是一次页面归属和交互链路迁移，不只是增加多会话；本方案以保留现有 Panel 功能为前提，因此不选这条路线。

这里的“复用”指使用现有 `browserResources`、通用的 `AsyncKeyedLock` 等底层工具，并参考 Bot 已验证的作用域隔离和页面归属规则，在 Panel 的 Electron 页面生命周期中实现相应逻辑。不会复制 `BotBrowserService`，也不会导出它的 Playwright 页面接口供 Panel 调用。若实施中发现两边有完全一致的纯逻辑，再抽到中立模块供两边调用。

### 可直接复用与需要新增的代码

| 现有模块 | 模块本身是否需要修改 | 在本方案中的用法 |
| --- | --- | --- |
| `browser/core/browser-resources.ts` | 预计不需要 | Panel 按会话调用现有容量检查、页面计数和压力回收接口；Panel 与 Bot 当前已经接入。 |
| `ipc/async-keyed-lock.ts` | 预计不需要 | 在 `BrowserService` 中新建锁实例，按会话 ID 串行变更，并用独立键保护 view 切换。 |
| `browser/cdp/electron-page-scope.ts` | 可能需要扩展 | Panel 与 Bot 当前已经各自使用。现有页面注册和 CDP 传输可用，但需核对目标发现和选择能否按会话固定；若不能，应扩展此模块及调用方。 |
| `browser/core/capture-web-page.ts` | 预计不需要 | 将指定会话的 `WebContents` 传入现有整页截图函数；Panel 与 Bot 当前已经使用。 |
| `browser/core/page-retention.ts` | 预计不需要 | 对每个会话的 `WebContents` 分别调用现有安全回收判断。 |
| `browser/core/browser-profile-session.ts` | 预计不需要 | 创建每个 Panel view 时调用现有函数，共用持久化登录 profile；不接入 Bot 的独立 profile。 |

需要在 Panel 链路中新增或改造：按 ID 存储会话及其 generation、可见 view 的切换、逐会话 park/restore 与关闭；IPC/preload 的 ID 传递及状态订阅；Panel 的会话列表和选择；录制、脚本执行、CDP、截图及下载的固定目标和归属校验。Bot 的 `withScopeLock`、页面归属及关闭顺序只作为规则参考，不复制整段实现。若实施时出现完全相同的纯逻辑，再抽出共用模块。

## 设计

### 1. 会话标识与归属

新增稳定的 `BrowserSessionId`。普通会话中的任务使用其任务 ID 映射到 Panel 会话 ID；历史入口继续使用 `app-browser` 作为默认会话。Bot 任务继续由 `BotBrowserService` 管理，不映射到 Panel 会话 ID。服务端校验会话 ID、调用方归属和会话生命周期，不能只依赖 Panel 传来的 ID。需要先明确普通任务删除和任务切换事件的来源，再接入关闭回收。

所有会话共用 `getBuiltinBrowserSession()`，但每个会话拥有自己的 `WebContentsView`、导航历史、视口、控制台和恢复快照。会话标识不等于 Electron profile 标识。

### 2. BrowserService

将 `activeSession`、`parked` 改为按 ID 存储的会话记录；另设 `visibleSessionId`，只控制哪一个 view 挂载并显示在 Panel 区域。`attach(sessionId)` 选择可见会话，`hide(sessionId)` 仅隐藏，`closeSession(sessionId)` 才销毁页面并清除状态。导航、历史、缩放、截图、控制台等方法都显式接收 ID，并仅访问对应记录。

参考 Bot 的 `withScopeLock`，直接复用现有 `AsyncKeyedLock` 类：同一会话的变更串行化，不同会话可并行；view 挂载与切换另由一个短时全局锁保护。创建和销毁页面沿用共享的 `browserResources` 容量检查与 `trackPage` 计数，不另设与 Bot 脱节的 Panel 总量上限。若需要限制单个 Panel 的会话数，再单独定义该产品限制。闲置页面沿用当前 park/restore 机制，但改为逐会话计时和恢复；逐会话注册隐藏页面的回收候选，沿用共享资源管理器的压力回收顺序，并保护录制、脚本、下载及人工操作中的页面。

回收实现必须保证：隐藏会话分别计时，达到闲置条件后释放其 `WebContentsView/WebContents` 并减少共享页面计数；只保存可安全恢复的 URL、导航历史、视口等必要状态，不保存页面表单或凭证内容；恢复前重新检查共享容量，恢复失败时保留可重试的会话状态；切换显示、后台脚本与回收并发时，以会话 ID 和 generation 校验，防止旧回收操作关闭新页面。现有 `browserResources` 的容量和压力阈值作为起点，实施时需核对多会话负载下是否足够；不能将“已登记为回收候选”当作“页面已释放”。

`closeSession` 的顺序为：禁止新操作、取消或等待该会话在途操作、停止该会话脚本及录制、移除 view、销毁 webContents、清理定时器和监听、删除记录、广播关闭状态。应用退出时批量执行同一清理流程。应使用会话 generation 防止旧异步结果回写新建的同 ID 会话。

### 3. IPC、preload 与状态

为 `BrowserAttachOptions` 和所有以网页为目标的 IPC 增加 `sessionId`；状态事件使用 `browser:state:${sessionId}`。旧调用缺省映射 `app-browser`，保持迁移期兼容。`getState(sessionId)` 只返回指定会话；另加轻量的会话列表接口，供 Panel 显示标题、URL、忙碌状态和关闭入口。

下载列表可先维持全局展示，但每条记录增加来源会话 ID。用户操作接口必须使用显式 ID，不能以当前可见会话作为后台调用的隐式目标。

### 4. Panel 与自动化

Panel 顶部增加会话选择和关闭入口。切换时订阅目标状态、重置该 Panel 的视口 revision，并将新的 `viewportId` 交给服务端；状态更新用 ID 和 generation 双重校验，避免旧会话的迟到事件覆盖当前页面。隐藏 Panel 不关闭会话。

录制和脚本执行在启动时固定 `sessionId` 与目标 webContents；运行中切换 Panel 不改变目标。CDP/MCP 的目标选择也显式传会话 ID。若现有录制器只能全局运行一个实例，第一期保留「全局同时一段录制」，但录制目标必须固定；并行浏览和其他会话导航不受影响。关闭正在执行的会话时，先取消相应执行，再销毁页面。

## 落地顺序

1. 建立会话 ID、服务端归属校验及旧 API 默认值；补服务层双会话导航、归属和回收测试。
2. 改造 BrowserService 的会话容器、显示切换、逐会话 park/restore 和资源上限。
3. 贯通 IPC、preload、Panel 会话选择与状态订阅。
4. 将录制、脚本执行、CDP、截图和下载的目标绑定到会话；验证运行中切换。
5. 完成任务删除、窗口卸载和应用退出清理；回归原有单会话流程。

验收至少覆盖：A/B 会话同时导航且状态不串线；A 的脚本运行时切换到 B；快速切换后的视口和控制台；关闭 A 不影响 B；隐藏与恢复；旧 `app-browser` 调用；任务删除和应用退出。内存控制须单独验证：连续创建多个 Panel 会话并混用 Bot 页面时，页面计数与实际存活页面一致；隐藏且安全的会话在闲置或压力触发后真正释放并能恢复；活跃编辑、录制、下载和人工操作页面不会被回收；达到容量限制时拒绝新页面且应用保持可用；快速切换、关闭与回收并发不造成误关或计数泄漏。上线前应在目标平台用长时间多会话场景检查内存趋势，不能仅凭单元测试认定已解决崩溃风险。

## 预计改动

约 **12–20 个文件、900–1,600 行有效改动**，预计 **4–7 个开发日**。主要工作在 `browser-service.ts`、IPC/preload、Panel，以及录制和 CDP 的目标绑定。该估算以 Panel 会话共享登录态、每会话一个网页、录制器全局单实例为前提；实施前应先做一次无参 `getWebContents()` 调用点清点，并核对共享资源管理器的接入点，以修正工作量。
