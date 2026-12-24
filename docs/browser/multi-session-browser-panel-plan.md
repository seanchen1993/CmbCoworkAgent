# Browser Panel 多会话技术方案

## 当前实施状态

已接入按普通任务 ID 隔离的 Panel 会话、切换显示、逐会话闲置回收、IPC 与 preload 目标参数、录制和回放的精确 CDP target 绑定、任务删除清理，以及相应的 Bot 和 Panel 回归测试。共用基础文件已加入提醒维护者检查 Panel 影响的注释。

托管 Playwright MCP 已改为按任务分别启动客户端，每个客户端连接到只包含该任务页面的 CDP scope；多会话拦截已移除。已补双会话同 URL 的 CDP scope 隔离测试。上线前仍需在 Electron 中完成两个任务同时调用托管 MCP 的端到端验证。

默认 CDP scope 只登记默认会话页面；录制与回放按所属任务连接对应的会话 scope。逐任务托管 MCP 连接按自身会话的忙闲状态退休，页面仍可保持打开。任务删除先标记会话失效，再等待同会话操作完成并释放页面和连接；迟到操作不得重新创建已删除任务的会话。

页面以 `webContents` 的 `destroyed` 事件确认销毁。普通任务的页面销毁后，若没有运行中的调用或会话操作，立即关闭该会话的 CDP 客户端、释放托管 MCP 连接并移除空会话；不等待闲置计时。安全闲置回收只保留 URL、历史和视口等轻量恢复状态，页面与连接仍立即释放。运行中的调用结束后再清理，避免在 MCP 返回结果前断开连接。

为控制公共文件改动，本次未改造设计 URL 导入的通用 IPC、preload 和类型；该入口暂沿用旧的 `app-browser` 默认会话。指定 Panel 会话的设计 URL 导入仍是后续待办，验收前应在 Browser 模块封装目标选择，再以最小调用接入。

## 目标与边界

让多个任务各自持有内置浏览器会话，并行导航或执行脚本；Browser Panel 可切换查看会话。切换显示目标不应改变后台操作的目标。保留现有 Panel 的录制、脚本执行、CDP、下载、控制台、截图和浏览器 profile 能力。

本期改造普通会话的 Browser Panel，以「一个会话对应一个网页」为范围。多个 Panel 会话共用现有持久化浏览器 profile，因此登录态共享；Bot 的任务网页、独立登录态、单会话内多标签页不纳入本期 Panel 会话。并行是指操作互不串线、后台会话可继续工作，不保证所有网站加载同时完成。

**Panel 与 Bot 的功能边界必须保持独立。** 本功能不得改变 Bot 的页面归属、任务 scope、独立 profile、窗口、录制/操作流程或对外行为。Panel 只调用现有的中立基础模块，不调用 `BotBrowserService` 或 `startElectronBotBrowser`，也不把 Panel 页面登记为 Bot 页面。若确需修改两边共用的 `browserResources`、`ElectronPageScope` 或其他基础模块，变更必须保持现有接口和 Bot 语义，并通过 Bot 相关回归测试；优先在 Panel 调用方完成适配。

**内存控制是本方案的上线前提。** 多会话不能使隐藏页面无限常驻，导致应用内存持续增长甚至崩溃。每个 Panel 会话都必须纳入与 Bot 共用的页面容量统计，并有独立的闲置回收和恢复流程；资源紧张时应优先回收可安全恢复的隐藏页面。不能安全回收时，容量检查应阻止继续创建页面并给出错误，不能为了降内存强行关闭正在编辑、录制、下载或由用户操作的页面。共享资源管理器负责判断何时需要回收，Panel 和 Bot 各自负责执行自己页面的安全回收。

## 现状

- `src/main/browser/core/browser-service.ts` 仅有一个 `activeSession` 和一个 `parked`；虽然 `BrowserSession` 已有 `id`，入口仍固定使用 `BROWSER_SESSION_ID`。
- `src/preload/browser.ts` 的 `onState` 固定订阅 `browser:state:app-browser`；其他操作也没有传会话标识。
- `src/renderer/src/components/browser/BrowserPanel.tsx` 以一个 `BrowserState` 驱动地址栏、视口和控制台。
- `src/main/browser/record/common/browser-connection-service.ts` 是录制和回放共用的连接入口：先 `requestPanel`、`prepareTarget`，再用 URL、标题或 `about:blank` 从共享 CDP 连接中查找页面。多个会话打开相同 URL 或标题时会选错目标，必须改为以会话绑定的 CDP target ID 查找。录制器仍为全局单实例；回放使用独立的 Playwright Test 子进程，取得页面后会把 target ID 交给子进程。
- `src/main/browser/record`、`src/main/browser/cdp` 以及 `src/main/ipc/design-url-import.ts` 的部分入口仍通过无参 `getWebContents()` 选取目标，存在切换会话后误操作新可见页面的风险。实施前须清点整个 `src/main` 中的调用点。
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

其中 `async-keyed-lock.ts` 是本方案拟直接调用的通用类；`browser-resources.ts`、`electron-page-scope.ts`、`capture-web-page.ts` 和 `page-retention.ts` 已被 Bot 与 Panel 共同使用。**实施多会话功能时，必须在这五个共享文件的模块入口或关键导出附近加维护注释**，说明 Bot 与内置 Browser Panel 均为调用方、两边各自拥有页面和生命周期，以及修改时需检查两边的行为。`async-keyed-lock.ts` 的注释应在 Panel 真正接入时添加，不提前宣称当前已共用。Bot 专属的 `browser.ts`、`electron-browser-engine.ts`、`browser-page-release.ts` 不作为 Panel 的直接依赖，因此不为 Panel 修改它们。

需要在 Panel 链路中新增或改造：按 ID 存储会话及其 generation、可见 view 的切换、逐会话 park/restore 与关闭；IPC/preload 的 ID 传递及状态订阅；按当前任务自动绑定 Panel 会话；录制、脚本执行、CDP、截图、设计 URL 导入及下载的固定目标和归属校验。共用的 `browser-connection-service.ts` 应从会话记录取得目标身份，不能再靠 URL 或标题匹配页面。Bot 的 `withScopeLock`、页面归属及关闭顺序只作为规则参考，不复制整段实现。若实施时出现完全相同的纯逻辑，再抽出共用模块。

### Bot 多会话机制的复用边界

这里对照的是 `BotBrowserService` 按 `botId`/任务 scope 隔离页面的机制，不是 Bot 的浏览器操作、工具接口或独立 profile。Panel 本期每个普通任务只有一个网页，因此无需移植 Bot 的单 scope 多标签页、群聊代理页面和人工接管模型。

| Bot 多会话能力 | Panel 用法 | 原因 |
| --- | --- | --- |
| `AsyncKeyedLock` | **直接调用类**，在 Panel 服务中创建自己的实例 | Bot 的 `withScopeLock` 使用此通用类按 scope 排队；Panel 可按 `sessionId` 排队，并用单独的键保护 view 挂载。不能共享 Bot 服务的私有锁实例。 |
| `browserResources` | **直接调用现有实例** | Bot 和 Panel 已共用页面计数与容量控制；每个 Panel 会话须分别登记页面和回收候选。 |
| `electronPageTargetId(webContents)`、`ElectronPageScope` | **直接复用现有模块，按需扩展** | Panel 已接入这套 CDP 基础设施；可从指定会话的原生页面取得精确 target ID。需验证生命周期和恢复后的重新取值。 |
| Bot 的 `pages: Map<id, OwnedPage>`、`scopeGeneration` 与操作前后校验 | **移植模式，不复制 Playwright 记录结构** | Panel 应以 `Map<BrowserSessionId, PanelSession>` 保存 `WebContentsView`、generation 和状态；异步任务检查记录仍是原对象。Bot 的 `OwnedPage` 持有 Playwright `Page`，不能直接放入 Panel。 |
| Bot 的 `withScopeLock`、`retiredBots`、`clearPages` | **按 Panel 生命周期移植控制流程** | 先标记关闭，阻止新操作，再通过同一会话锁等待在途操作、取消录制/回放并关闭原生页面。保留失败后可重试的记录；不要直接复制 Bot 的群组归属判断与全局 `browser` 锁顺序。 |
| Bot 的 `savedTabs`、`pageList`、`resolvePage` | **借鉴活页与已回收页合并展示、按 ID 恢复的规则** | Panel 根据当前任务显示存活或 parked 会话，恢复失败时保留记录；Bot 的持久化存储及每 scope 多页选择逻辑不符合本期每会话一页。 |
| Bot 的 `releaseDeliveredPages` | **借鉴复查顺序，继续使用 Panel 的安全回收实现** | 异步只读检查后重新核对页面身份、版本、URL 和忙碌状态，再执行关闭；Panel 当前已用 `canParkWorkbenchPage` 检查原生页面，Bot 的 Playwright `Page` 关闭函数不能直接调用。 |

Bot 的 `BotBrowserService`、`startElectronBotBrowser`、profile 目录和 `viewOwner`/`inAudience` 不应作为 Panel 多会话的直接依赖：它们管理 Bot 自有页面、独立 profile 或群聊代理权限。若未来出现真正一致的纯会话逻辑，再抽成中立模块；本期先复用上述通用模块与可验证的并发规则。

实施时不要为了 Panel 的会话 ID 修改 Bot 的 scope 生成、页面 Map 或删除入口。Panel 新建自己的会话容器、锁实例和清理入口；共享页面容量仍按两边真实存活的原生页面统一计数，但回收回调只关闭各自拥有的页面。对共享模块的改动须分别验证 Panel 和 Bot 的创建、容量拒绝、回收及关闭路径。

## 设计

### 1. 会话标识与归属

新增稳定的 `BrowserSessionId`。普通会话中的任务使用其任务 ID 映射到 Panel 会话 ID；历史入口继续使用 `app-browser` 作为默认会话。Bot 任务继续由 `BotBrowserService` 管理，不映射到 Panel 会话 ID。服务端校验会话 ID、调用方归属和会话生命周期，不能只依赖 Panel 传来的 ID。需要先明确普通任务删除和任务切换事件的来源，再接入关闭回收。每次创建或恢复页面都记录新的 generation 与 CDP target ID；异步操作同时核对二者，防止旧页面的操作落到同 ID 的新页面。

所有会话共用 `getBuiltinBrowserSession()`，但每个会话拥有自己的 `WebContentsView`、导航历史、视口、控制台和恢复快照。会话标识不等于 Electron profile 标识。

### 2. BrowserService

将 `activeSession`、`parked` 改为按 ID 存储的会话记录；另设 `visibleSessionId`，只控制哪一个 view 挂载并显示在 Panel 区域。`attach(sessionId)` 选择可见会话，`hide(sessionId)` 仅隐藏，`closeSession(sessionId)` 才销毁页面并清除状态。导航、历史、缩放、截图、控制台等方法都显式接收 ID，并仅访问对应记录。

参考 Bot 的 `withScopeLock`，直接复用现有 `AsyncKeyedLock` 类：同一会话的变更串行化，不同会话可并行；view 挂载与切换另由一个短时全局锁保护。创建和销毁页面沿用共享的 `browserResources` 容量检查与 `trackPage` 计数，不另设与 Bot 脱节的 Panel 总量上限。若需要限制单个 Panel 的会话数，再单独定义该产品限制。闲置页面沿用当前 park/restore 机制，但改为逐会话计时和恢复；逐会话注册隐藏页面的回收候选，沿用共享资源管理器的压力回收顺序，并保护录制、脚本、下载及人工操作中的页面。

回收实现必须保证：隐藏会话分别计时，达到闲置条件后释放其 `WebContentsView/WebContents` 并减少共享页面计数；只保存可安全恢复的 URL、导航历史、视口等必要状态，不保存页面表单或凭证内容；恢复前重新检查共享容量，恢复失败时保留可重试的会话状态；切换显示、后台脚本与回收并发时，以会话 ID 和 generation 校验，防止旧回收操作关闭新页面。现有 `browserResources` 的容量和压力阈值作为起点，实施时需核对多会话负载下是否足够；不能将“已登记为回收候选”当作“页面已释放”。

`closeSession` 的顺序为：禁止新操作、取消或等待该会话在途操作、停止该会话脚本及录制、移除 view、销毁 webContents、清理定时器和监听、删除记录、广播关闭状态。应用退出时批量执行同一清理流程。应使用会话 generation 防止旧异步结果回写新建的同 ID 会话。

### 3. IPC、preload 与状态

为 `BrowserAttachOptions` 和所有以网页为目标的 IPC 增加 `sessionId`；状态事件使用 `browser:state:${sessionId}`。旧调用缺省映射 `app-browser`，保持迁移期兼容。`getState(sessionId)` 只返回指定会话；会话列表接口仅供内部状态管理，不在 Panel 顶部展示选择或关闭入口。

下载列表可先维持全局展示，但每条记录增加来源会话 ID。用户操作接口必须使用显式 ID，不能以当前可见会话作为后台调用的隐式目标。

### 4. Panel 与自动化

Panel 不展示会话选择或关闭入口，随当前任务自动切换。任务切换时订阅目标状态、重置该 Panel 的视口 revision，并将新的 `viewportId` 交给服务端；状态更新用 ID 和 generation 双重校验，避免旧会话的迟到事件覆盖当前页面。隐藏 Panel 不关闭会话。

录制和脚本执行在启动时固定 `sessionId`、generation、目标 webContents 与 CDP target ID；运行中切换 Panel 不改变目标。共用的 `connectInAppBrowser` 不再从 URL、标题或空白页推断目标；它应通过指定会话取得页面身份，并在建立 Playwright 连接后按 target ID 定位和再次校验。CDP/MCP 的目标选择也显式传会话 ID。两个会话打开相同 URL、标题或 `about:blank` 时仍须准确选中各自页面。

托管 Playwright MCP 按任务使用独立客户端和 CDP scope，连接内只暴露该任务页面，标签选择状态因此不会跨任务共享。任务调用仍须携带会话 ID；缺失 ID 的历史入口继续使用默认会话。录制与回放另按 target ID 精确绑定。

第一期保留「全局同时一段录制」和「全局同时一次回放」，但两者各自记录所属会话。现有回放由 Playwright Test 子进程执行，取消时终止子进程；关闭所属会话须先取消并等待回放退出，再销毁页面。录制器目前持有共享 CDP 连接及页面；关闭所属会话须先停止录制，切换其他会话不应中断它。共享连接断开或重建时，应使旧 target ID 失效并重新校验会话页面，不允许回退到 URL 或标题匹配。并行浏览和其他会话导航不受单实例录制与回放限制。

## 落地顺序

1. 清点 `src/main` 中无参 `getWebContents()`、Panel 请求及 CDP 目标选择调用点；明确任务删除事件和会话归属。建立会话 ID、服务端归属校验及旧 API 默认值；补服务层双会话导航、归属和回收测试。
2. 改造 BrowserService 的会话容器、显示切换、逐会话 park/restore 和资源上限。
3. 贯通 IPC、preload、Panel 按任务绑定与状态订阅。
4. 将共用浏览器连接服务、录制、Playwright Test 回放、CDP/MCP、设计 URL 导入、截图和下载的目标绑定到会话及页面 generation；验证运行中切换和目标页面重建。
5. 完成任务删除、窗口卸载和应用退出清理；回归原有单会话流程。

每一步涉及共享模块时，先保持 Bot 现有测试通过，再验证 Panel 的新行为；不得将 Bot 测试改成适应 Panel 的会话模型。合并前运行 Bot 浏览器的多 scope 隔离、页面归属、删除清理、容量与回收测试，以及 Panel 的单会话回归和新增多会话测试。

验收至少覆盖：A/B 会话同时导航且状态不串线；A/B 打开相同 URL、相同标题或 `about:blank` 时录制与回放仍选中正确页面；A 的录制或回放运行时切换到 B，A 的目标保持不变；关闭 A 时先终止其回放或录制且不影响 B；共享 CDP 连接重建、目标页面恢复后旧操作不能误用新页面；快速切换后的视口和控制台；隐藏与恢复；旧 `app-browser` 调用；设计 URL 导入的指定会话归属；任务删除和应用退出。内存控制须单独验证：连续创建多个 Panel 会话并混用 Bot 页面时，页面计数与实际存活页面一致；隐藏且安全的会话在闲置或压力触发后真正释放并能恢复；活跃编辑、录制、回放、下载和人工操作页面不会被回收；达到容量限制时拒绝新页面且应用保持可用；快速切换、关闭与回收并发不造成误关或计数泄漏。上线前应在目标平台用长时间多会话场景检查内存趋势，不能仅凭单元测试认定已解决崩溃风险。

## 预计改动

原估算约 **12–20 个文件、900–1,600 行有效改动**、**4–7 个开发日**。合并后的录制与回放新增共用连接服务、Playwright Test 子进程及设计 URL 导入调用点，原估算不能直接作为排期依据。完成第 1 步的调用点清点及 target ID 方案验证后，再按实际改动面重新估算。Panel 会话共享登录态、每会话一个网页、录制器全局单实例仍是估算前提。
