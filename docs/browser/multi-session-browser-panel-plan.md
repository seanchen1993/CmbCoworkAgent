# Browser Panel 多会话技术方案

## 目标与边界

让多个任务各自持有内置浏览器会话，并行导航或执行脚本；Browser Panel 可切换查看会话。切换显示目标不应改变后台操作的目标。保留现有 Panel 的录制、脚本执行、CDP、下载、控制台、截图和浏览器 profile 能力。

本期以「一个会话对应一个网页」为范围。多个会话共用现有持久化浏览器 profile，因此登录态共享；独立登录态、单会话内多标签页不在本期。并行是指操作互不串线、后台会话可继续工作，不保证所有网站加载同时完成。

## 现状

- `src/main/browser/core/browser-service.ts` 仅有一个 `activeSession` 和一个 `parked`；虽然 `BrowserSession` 已有 `id`，入口仍固定使用 `BROWSER_SESSION_ID`。
- `src/preload/browser.ts` 的 `onState` 固定订阅 `browser:state:app-browser`；其他操作也没有传会话标识。
- `src/renderer/src/components/browser/BrowserPanel.tsx` 以一个 `BrowserState` 驱动地址栏、视口和控制台。
- `src/main/browser/record`、`src/main/browser/cdp` 的部分入口通过无参 `getWebContents()` 选取目标，存在切换会话后误操作新可见页面的风险。
- Bot 的 `BotBrowserService` 用 Playwright `BrowserContext/Page` 管理页面。它的作用域锁、页面归属、限额、回收顺序值得参考，但不能直接管理 Panel 的 Electron `WebContentsView`。

## 为什么不直接使用 BotBrowserService

`BotBrowserService` 的核心对象是 Playwright `BrowserContext/Page`，创建、导航、事件监听和关闭都调用 Playwright API。当前 Browser Panel 的核心对象是 Electron `WebContentsView/WebContents`，并直接依赖其视口、导航历史、下载、控制台和录制事件。两种页面对象不能互相传入：直接调用 Bot 服务，无法接管 Panel 已有的 view。

另一条可行路线是**把整个 Panel 迁移到 Bot 的 Playwright 浏览器**，此时可以直接使用 `BotBrowserService`，但要重接 Panel 的实时嵌入显示、录制、脚本执行、CDP、下载和当前浏览器 profile。Bot 的预览及人工接管窗口也不能原样替代 Panel。那是一次浏览器后端迁移，不只是增加多会话；本方案以保留现有 Panel 功能为前提，因此不选这条路线。

这里的“复用”指直接使用通用的 `AsyncKeyedLock` 等底层工具，并参考 Bot 已验证的作用域隔离、限额和回收规则，在 Electron 页面生命周期中实现相应逻辑。不会复制 `BotBrowserService`，也不会导出它的 Playwright 页面接口供 Panel 调用。若实施中发现两边有完全一致的纯逻辑，再抽到中立模块供两边调用。

## 设计

### 1. 会话标识与归属

新增稳定的 `BrowserSessionId`。普通任务使用其任务 ID 映射到会话 ID；历史入口继续使用 `app-browser` 作为默认会话。服务端校验会话 ID、调用方归属和会话生命周期，不能只依赖 Panel 传来的 ID。需要先明确任务删除和任务切换事件的来源，再接入关闭回收。

所有会话共用 `getBuiltinBrowserSession()`，但每个会话拥有自己的 `WebContentsView`、导航历史、视口、控制台和恢复快照。会话标识不等于 Electron profile 标识。

### 2. BrowserService

将 `activeSession`、`parked` 改为按 ID 存储的会话记录；另设 `visibleSessionId`，只控制哪一个 view 挂载并显示在 Panel 区域。`attach(sessionId)` 选择可见会话，`hide(sessionId)` 仅隐藏，`closeSession(sessionId)` 才销毁页面并清除状态。导航、历史、缩放、截图、控制台等方法都显式接收 ID，并仅访问对应记录。

参考 Bot 的 `withScopeLock`，直接复用现有 `AsyncKeyedLock` 类：同一会话的变更串行化，不同会话可并行；view 挂载与切换另由一个短时全局锁保护。创建前检查 Panel 专用的活跃页面总数上限，关闭后释放名额；限额先作为 Panel 配置，避免把 Bot 的私有常量硬接过来。闲置页面沿用当前 park/restore 机制，但改为逐会话计时和恢复。浏览器资源压力下可优先回收隐藏且空闲的会话。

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

验收至少覆盖：A/B 会话同时导航且状态不串线；A 的脚本运行时切换到 B；快速切换后的视口和控制台；关闭 A 不影响 B；隐藏与恢复；旧 `app-browser` 调用；资源上限；任务删除和应用退出。

## 预计改动

约 **12–20 个文件、900–1,600 行有效改动**，预计 **4–7 个开发日**。主要工作在 `browser-service.ts`、IPC/preload、Panel，以及录制和 CDP 的目标绑定。该估算以共享登录态、每会话一个网页、录制器全局单实例为前提；实施前应先做一次无参 `getWebContents()` 调用点清点，以修正自动化部分的工作量。
