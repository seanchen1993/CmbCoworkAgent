# CmbCoworkAgent 内存占用过高问题排查与整改方案

> **排查日期**：2026-12-08  
> **排查基线分支**：`uat-without-mods-new`（Electron `39.8.10`，`electron-vite 5.0.0`）  
> **文档用途**：供相关责任同事按模块落地内存优化；所有数据均基于 Electron 39 实机启动观测、V8 Heap Snapshot、CDP Performance 指标与 `git log --no-merges --follow` 原始提交核实，不收录未触发的理论猜测。

---

## 一、背景与内存总账（为什么 Windows 启动即占 ~900 MB）

在同一份 Electron `39.8.10` 运行时下，实测**空白窗口**与 **CmbCoworkAgent（默认配置：桌宠 OFF、CDP OFF、LSP OFF、Windows 沙箱 OFF）**的内存对比：

| 进程角色 | Electron 39 空白基线 | CmbCoworkAgent（改前，1 会话） | CmbCoworkAgent（已修 Playwright/xlsx 后，1 会话） | 应用自身净增量 |
|---|---:|---:|---:|---:|
| **Main (Browser)** | `142.4 MB` | `~450–469 MB`（启动峰 `520 MB`） | `400.7 MB` | **`+258 ~ +327 MB`** |
| **Main Tab (Renderer)** | `84.6 MB` | `210–227 MB` | `210.0 MB` | **`+125 ~ +143 MB`** |
| **GPU** | `82.3 MB` | `108–109 MB` | `108.4 MB` | **`+26 MB`** |
| **Network Utility** | `45.8 MB` | `45.3 MB` | `45.3 MB` | `0 MB` |
| **合计（macOS 实测）** | **`355.1 MB`** | **`~815–851 MB`** | **`764.3 MB`** | **`+409 ~ +496 MB`** |

- Windows 上因 D3D11/ANGLE GPU 合成与任务管理器 Private Working Set 统计口径，Electron 39 空白 4 进程底噪约 `400–450 MB`，叠加上述 **`+450–500 MB`** 应用自身净增量，直接导致启动即达到 **`~900 MB`**（若老用户本地 `~/.cmbcoworkagent/pet-settings.json` 遗留 `"enabled": true`，桌宠透明窗口会再叠 `+122 MB` 破 1 GB）。

### 本文档范围说明

1. **已完成修复项（不在待办内）**：
   - `src/main/browser/automation/owned-page.ts` 顶层导入 `playwright-core/lib/coreBundle` 已改为首次工具调用懒加载；
   - `src/main/ipc/bot-files.ts`、`src/main/document-attachment-images.ts` 已与 `file-parser` / `xlsx` 解耦；
   - 实测已降低启动期主进程 RSS **`~50 MB`**（稳态 V8 堆 `-33 MB`）。
2. **明确排除项（按要求另行安排，本文不展开）**：
   - Java LSP (`src/main/lsp/index.ts`)
   - 主会话记忆 `MemoryStore` (`src/main/memory/store.ts`)
   - 内置浏览器 `WebContentsView` (`src/main/browser/core/browser-service.ts`)
   - Bot 独立浏览器 (`src/main/bots/browser.ts`)
3. **已核实非问题/无需改动的项（避免误改）**：
   - **`qyang7` 的 `MANAGED_PLAYWRIGHT_MCP_LAZY_LOAD = false`**（`src/main/browser/cdp/browser-playwright-mcp-connector.ts:9`）：该字段仅控制工具在 LLM Prompt 中是 `eager` 还是 `lazy` 可见，**不控制子进程启停**；改回 `true` 无法省内存，且会导致模型识别不到浏览器工具（见模块 6）。
   - **全仓 28 个 `worker_threads` 中已有 11 个具备回收机制**，无需改动：
     - 已有 idle TTL（3 个）：`harness-board/watch-ref-client.ts`、`services/shell-edit-diff-client.ts`、`services/turn-file-client.ts`；
     - 已是一次性用完即退（8 个）：`chat-image-decoder.ts`、`harness-board/knowledge-preview-client.ts`、`legacy-subagent-migration/parser-client.ts`、`subagent-transcript-startup/client.ts`、`db/wal-checkpoint.ts`、`workspace-file-scan/client.ts`、`agent/coordinator-worker-restore-index.ts`、`agent/workflow/run-store.ts`。
   - **Windows `LocalSandbox.prewarmForWorkspaces`**：默认 `mode: "none"` 不触发，开启后也仅做短命探测与建目录，不常驻内存。
   - **常见泄漏项核查通过**：`preload/index.ts`（75 个 `ipcRenderer.on` 对 79 个 `removeListener/off`）、`browser-service.ts` `will-download`（已有 `configuredDownloadSessions` 去重）、`checkpointers`（已迁 `node:sqlite` + LRU 12）、`ipc/agent.ts` 运行态 Map 均有成对清理。

---

## 二、待修复模块总览与责任分工表

| 编号 | 优先级 | 问题模块 | 触发时机 | 实测内存代价 | 责任开发 | 难度 / 工时 | 风险 |
|---|---|---|---|---:|---|---|---|
| **M1** | **P0** | 17 个无 idle 回收的 `worker_threads`（启动即并发拉起 5~6 个独立 Isolate + 运行期累积） | **启动 100% 必触发** + 运行期累积 | **并发启动 `+76–107 MB`（含瞬态峰值更高）；只加 idle TTL 仅退还 `~15–22 MB`，合并为单共享 Worker 启动立省 `~55–80 MB`、全周期防涨 `~100–150 MB`** | `w876249494`、`fluctlux`、`qyang7` | 中等（合并共享 Worker）/ 1~2 天 | 低~中 |
| **M2** | **P0** | `segment` 中文分词词典顶层同步加载 29.5 万词条 | **启动 100% 必触发** | **`~40–50 MB`** | `fluctlux` | 极简 / 10~30 分钟 | 极低 |
| **M3** | **P0** | 生产构建全链路 `minify: false`（main/preload/renderer） | **启动 100% 必触发** | **`~20–25 MB`** | 构建配置（原模板 `Hunter Lovell`）+ `w876249494`（处理 1 处 `eval` Worker） | 简单 / 2~4 小时 | 低~中 |
| **M4** | **P1** | `adoption-index.ts` 启动无条件初始化 `sql.js` WASM | **启动 100% 必触发** | **空库 `6–22 MB`，老用户 `30–100+ MB`** | `rayon177` | 中等 / 1~2 天 | 中 |
| **M5-A** | **P1** | 主进程启动同步 `require` 轻量重依赖 + `bots` 无条件急初始化 | **启动 100% 必触发** | **`~15–20 MB`** | `sean chen`、`fluctlux`、`qyang7`、`happyfire`、`rayon177` | 简单 / 0.5 天 | 低 |
| **M6** | **P1** | `capability-service.ts` stdio MCP 子进程一次性全拉起且永不回收 | 开启 CDP/stdio MCP 后**首轮对话必触发** | **`44.5 MB`（空转）~ `80–120 MB`/个** | `fluctlux` | 简单~中等 / 0.5~1 天 | 低~中 |
| **M5-B** | **P2** | LangChain / LangGraph / DeepAgents 静态导入解耦（90 个文件） | **启动 100% 必触发** | **`~31 MB`** | 基础架构（`Hunter Lovell` 及 Agent 团队） | 较难 / 3~5 天 | 中高 |
| **M7** | **P2** | 附注：桌宠老配置迁移（`pet.ts`）与 `ClaudeCodePanel` 多终端保活 | 条件触发（老用户配置 / 点开终端页签） | 桌宠 **`+122 MB`**；终端 **`+40–80 MB`/个** | `qyang7`、`sean chen` | 简单 / 按需评估 | 低 |

---

## 三、逐模块详细说明与修复方案

### 模块 M1（P0）：17 个独立 `node:worker_threads` 并发无复用且无 idle 回收（启动即并发拉起 5~6 个）

#### 1. 责任开发与原始提交（`--no-merges --follow`）
- **`w876249494`**（主责，16 个无 TTL 常驻 Worker client）：
  - `1119b0b07`（2026-08-25，`perf: 优化模式与会话切换的异步隔离`）
  - `a00b2833f`（2026-08-27，`perf: 完成长会话与后台任务性能治理`）
  - `40267d377`（2026-11-19，`feat(search): 实现跨会话搜索和消息精确定位`）
- **`fluctlux`**（触发点）：
  - `e3f85ed29`（2026-09-20，`feat(harness): 支持特性级工作区与发布单元多路径配置`）——在 `src/main/index.ts:1169` 的 `app.whenReady()` 中无条件调用 `initializeHarnessConfigV2()`，导致 `harness-json-codec` 启动即常驻。
- **`qyang7`**（1 个无 TTL 单例 Worker，且连 `will-quit` 都未注册关闭）：
  - `5645907d6`（2026-09-10，`Optimize browser cookie import`）——`src/main/browser/chrome/browser-profile-import-worker-client.ts`。

#### 2. 问题描述与实测数据
每个 `node:worker_threads` Worker 都会启动独立的 V8 Isolate + libuv 事件循环 + 模块加载图，常驻成本约 `9–29 MB/个`。实测启动后 10 秒内：

**（A）启动 100% 必常驻的 5~6 个 Worker（实测合计 `+98 ~ +107 MB`）**：

| Worker Client 文件 | 实测常驻增量 | 启动触发链路 |
|---|---:|---|
| `src/main/thread-metadata-hydration/client.ts` | **`+29.0 MB`** | 首屏加载会话列表 `threads:list-page` |
| `src/main/thread-message-hydration/client.ts` | **`+26.2 MB`** | 首屏加载当前会话消息 `threads:messages-page` |
| `src/main/skill-plugin-catalog/client.ts` | **`+17.8 MB`** | `App.tsx:911` / `RightPanel.tsx:1012-1041` 挂载即调 `skills:catalog:read`（启动期触发 4 次） |
| `src/main/harness-board/json-codec-client.ts` | **`+12.8 MB`** | `src/main/index.ts:1169` 启动必调 `initializeHarnessConfigV2()`，仅为了读写很小的 JSON 文件 |
| `src/main/hook-catalog/client.ts` | **`+12.6 MB`** | `RightPanel` 挂载即调 `hooks:catalog:read`（启动期触发 2 次） |
| `src/main/workspace-watcher-worker/client.ts` | **`+9.0 MB`/工作区** | 选中绑定了 `workspacePath` 的会话即常驻；`src/main/services/workspace-watcher.ts:64` 允许最多 **`MAX_ACTIVE_WATCHERS = 6`** 个并发常驻（最多 `~54–72 MB`） |

**（B）使用期间按需拉起后永不退出的另外 11 个 Worker（每次触发永久 `+10~30 MB`，全部只在 `will-quit` 才释放）**：
- `w876249494`（10 个）：
  1. `src/main/checkpointer/runtime-projection-client.ts`
  2. `src/main/file-attachment-parser/client.ts`
  3. `src/main/harness-board/adapter-detail-client.ts`
  4. `src/main/harness-board/catalog-client.ts`
  5. `src/main/harness-board/enterprise-projection-client.ts`
  6. `src/main/memory-catalog/client.ts`
  7. `src/main/services/dashboard-es-client.ts`
  8. `src/main/workspace-file-preview/client.ts`
  9. `src/main/ipc/thread-search.ts`
  10. `src/main/thread-search/durable-message-search-client.ts`
- `qyang7`（1 个，内部加载 `sql.js`）：
  11. `src/main/browser/chrome/browser-profile-import-worker-client.ts`（`getBrowserProfileImportWorkerClient()` 单例常驻，无 idle 退出且未接入 `will-quit` 清理）

#### 3. 关键实测避坑：为什么「只加 idle TTL」启动期只能省 ~15–22 MB，省不到 100 MB！

在 Electron `39.8.10` 中实测了三种场景（隔离启动 + 直接对 6 个真实打包 Worker 做对照）：

| 实测方案 | 启动期 6 个 Worker 净增 RSS | 全部 `terminate()` 后残留 RSS | 相对现状实际省下的 OS RSS |
|---|---:|---:|---:|
| **现状：6 个并发拉起 + 永不退出** | 空跑 **`+75.9 MB`**（带真实启动负载 **`+95 ~ +107 MB`**） | `+75.9 ~ +107 MB` | `0 MB`（基线） |
| **仅加 `idleMs = 60s`（仍并发拉起 6 个再逐个 terminate）** | **`+75.9 ~ +107 MB`**（启动瞬间 0 改善） | 空跑残留 **`+68.3 MB`**（仅退还 `7.6 MB`）；真实应用 `410.0 → 388.4 MB`（**仅退还 `~16–22 MB`**） | **启动期省 `0 MB`，空闲后仅省 `~15–22 MB`** |
| **限制并发高水位：合并为 1 个共享 Worker（或串行单 Isolate 复用）** | 串行单 Isolate 峰值 **`+30.0 MB`**（单共享 Worker 约 **`+20–25 MB`**） | `+20–27 MB` | **启动即立省 `~55–80 MB`，并阻断后续另外 11 个按需 Worker 叠高（全周期 `~100–150 MB`）** |

- **根因**：所有 `node:worker_threads` 共享同一个 Electron 主进程的 C++ 堆分配器（PartitionAlloc / malloc）。一旦启动瞬间**同时**起 6 个（算上 `workspace-file-scan` 等瞬态 Worker 甚至同时 7~11 个）独立 V8 Isolate，就会把主进程的分配器高水位直接拉高 `~76–107 MB`；即便 60 秒后把它们全 `terminate()`，C++ 分配器仍会保留 `~60–70 MB` 空闲页在进程缓存里不立即归还操作系统，导致任务管理器里看到的 RSS 只掉 `~15–22 MB`！
- **结论**：**「只加 idle TTL」只能防止使用期继续从 6 个涨到 17 个，救不了刚启动的 900 MB；真正能把启动内存砍掉 `~55–80 MB` 的核心动作是「消灭并发多 Isolate，合并成 1 个共享后台 Worker」**。

#### 4. 正确解决方案
1. **核心改造（决定启动能不能省下 `~55–80 MB`）：将只读/编解码类 Worker 合并为 1 个共享后台 Worker（Shared IO/Catalog Worker）**
   - 把启动必触发的 4 个读/水合 Worker（`thread-metadata-hydration`、`thread-message-hydration`、`skill-plugin-catalog`、`hook-catalog`）以及按需的 10 个只读/解析 Worker（`runtime-projection`、`file-attachment-parser`、`harness-board/*`、`memory-catalog`、`dashboard-es`、`workspace-file-preview`、`thread-search`、`durable-message-search`），合并路由到 **1 个共享 `worker_threads`（或上限为 1~2 的复用池）** 内，按消息 `kind/channel` 分发处理器。
   - **收益**：启动期并发 V8 Isolate 从 **6~11 个降到 1 个**，主进程分配器高水位直接少撑 `~55–80 MB`，且后续打开搜索/预览/看板/附件时全部复用同一个 Isolate，不再继续叠加 `+100 MB`。
   - 为该共享 Worker 同样配上 `idleMs = 60_000` 空闲回收（空闲时释放堆内存供主进程复用，并避免长驻泄漏）。
2. **`harness-json-codec` 取消小 JSON 走 Worker（启动零拉起）**：
   - 对 `< 64 KB` 的 JSON 读写直接在主线程执行 `JSON.parse` / `JSON.stringify`（启动时的 `harness-deployUnitId-mapping.v2.json` / `harness-board-features.v2.json` 通常仅几 KB），大 JSON 才路由到上述共享 Worker。
3. **`workspace-watcher` 收紧常驻上限**：
   - `src/main/services/workspace-watcher.ts:64` 将 `MAX_ACTIVE_WATCHERS` 从 `6` 下调至 `1~2`（或把多个工作区的 `fs.watch` 复用在 **1 个**共享 `workspace-watcher` Worker 线程内，单线程天然可以持多个 `fs.watch` 句柄，完全不需要 1 个工作区开 1 个 V8 Isolate！）。
4. **`browser-profile-import-worker-client.ts` 改为一次性用完即退**，并补接 `will-quit` 清理（避免其内部 `sql.js` WASM 永远滞留）。
5. **备选彻底释放 OS 内存方案（若连最后 20~30 MB 也要 100% 退还 OS）**：
   - 将共享后台 Worker 改为 Electron **`utilityProcess.fork()`**（对标 ZCode Local Host）：独立 OS 进程在空闲退出时，操作系统会 100% 立即回收全部物理页（零分配器残留），但 IPC 协议改造量略大于共享 `worker_threads`，可作为第二阶段选项。

#### 5. 解决方案参考来源
- **同仓现成模板**：
  - `src/main/services/shell-edit-diff-client.ts`（`L5, L20-L32, L42, L64-L90`）：已实现 `SMALL_BYTES = 32 * 1024` 小负载直通主线程 + `idleMs = 60_000` 空闲回收。
  - `src/main/services/turn-file-client.ts`：已实现请求空闲后定时回收 Worker。
- **ZCode 参考实现**：
  - ZCode 仓库 `packages/desktop/src/main/desktopHostProcess.ts` & `packages/desktop/src/host/index.ts`：ZCode 不为每个功能各起一个 `worker_threads`，而是把所有本地服务收口在 **1 个** `utilityProcess`（Local Host）内共享运行时；
  - ZCode 仓库 `packages/desktop/src/host/database-startup/tasksStorageWorker.ts:32-34`、`storageScanWorkerClient.ts:31-38`、`zcodeDataSizeWorkerClient.ts:19-29`：ZCode 全仓桌面端仅有 3 个 `worker_threads`，全部为一次性短命任务，不并发常驻。

---

### 模块 M2（P0）：`segment` 中文分词词典在模块顶层同步加载 29.5 万词条

#### 1. 责任开发与原始提交
- **`fluctlux`**（`aimtohit@qq.com`）：
  - `36c3c2642`（2026-04-06，`feat: 优化 tool search策略`）——`src/main/agent/tools/tool-search/search-strategy.ts:5-12`。

#### 2. 问题描述与实测数据
- **精确位置**：`src/main/agent/tools/tool-search/search-strategy.ts:5-12`：
  ```ts
  const require = createRequire(import.meta.url)
  const Segment = require("segment") as ...
  const segmenter = new Segment()
  segmenter.useDefault()
  ```
- **触发链路**：`src/main/index.ts → ipc/agent.ts → agent/runtime.ts → tool-search/search-strategy.ts`。只要应用启动，文件被 import 时就会立刻同步加载 4 张总计约 29.5 万条中文词典对象，直接把 V8 `new_space` 撑大到 `56 MB`。
- **Electron 39 实测代价**：
  - `ab_segment.cjs` A/B 实测：启动 `POST_REQ` RSS **`+50.3 MB`**（`267.2 → 216.9 MB`）、阻塞启动 **`+446 ms`**；稳态 T+8s `heapTotal` **`+40.1 MB`**、`heapUsed` **`+14.6 MB`**。
  - `measure_requires_electron.cjs` post-GC 实测：峰值 RSS **`+48.7 MB`**，GC 后稳态 RSS **`+38.7 MB`**。

#### 3. 解决方案
- **方案 A（零风险、推荐先上，5 行代码）**：将 `Segment` 实例化和 `useDefault()` 改为函数内懒加载（`let segmenter: ... | null = null; function getSegmenter() { ... }`），仅在 `tokenizeBase()` 真正遇到中文字符（命中 `chineseRegex`）且触发 tool search 时初始化。启动内存立刻 `-40~50 MB`，分词结果 100% 不变。
- **方案 B（彻底根治，零词典内存）**：用 Node/V8 内置的 **`new Intl.Segmenter("zh-CN", { granularity: "word" })`**（懒缓存单例）替代第三方 `segment` 包，彻底移除 `package.json` 中的 `segment` 依赖。即便后续触发 tool search 也是 `0 MB` 词典内存（落地前需跑完 `tool-search` 相关单测验证召回用例）。

#### 4. 解决方案参考来源
- **ZCode 参考实现**：
  - ZCode 仓库 `packages/ui/src/components/ai-elements/message.tsx:904-919`：使用懒初始化的 `Intl.Segmenter(undefined, { granularity: "word" })`，零第三方词典依赖。

---

### 模块 M3（P0）：生产构建完全未压缩（`electron-vite 5.0` 默认 `minify: false`）+ 单体巨包

#### 1. 责任开发与原始提交
- **构建配置遗留**：`electron.vite.config.ts` 初始提交来自 `Hunter Lovell`（`65c424b2a`，2026-01-13），未显式声明 `build.minify`；`package.json:95,102` 的 `dist:win` 直接跑 `electron-vite build && electron-builder --win`。
- **开启主进程 minify 前必须处理的代码坑**：`w876249494`（`1119b0b07`，2026-08-25）在 `src/main/agent/coordinator-worker-restore-index.ts:459` 使用了 `fn.toString()` + `eval: true` 构造 Worker。

#### 2. 问题描述与实测数据
- **根本原因**：`electron-vite 5.0.0`（`node_modules/electron-vite/dist/chunks/lib-q6ns0vZr.js` 第 `300`、`407`、`536` 行）显式覆盖了 Vite 默认配置，将 **main、preload、renderer 三端全部硬编码为 `minify: false`**。
- **实测产物与 V8 内存开销**：
  - `out/main/application.js`：**`10.71 MB`（268,763 行）**，含 111,418 个中文字符，V8 强制以 UTF-16 (`TwoByteString`) 常驻 `large_object_space` **`21.80 MB` + `1.12 MB` 行号表**。经 `esbuild` 压缩后降至 **`7.16 MB`**（UTF-16 源码字符串直接减少 `7.1 MB`，叠加行号表与所有 worker chunk 共省 **`~10–15 MB`**）。
  - `out/renderer/assets/index-D-JR2lZg.js`：**`7.29 MB`（188,990 行）**，含 37,151 个中文字符，Renderer Heap Snapshot 实证 `ExternalStringData` 占 **`14.62 MB` + `0.72 MB` 行号表**（占渲染进程 31 MB JS 堆近一半）。经 `esbuild` 压缩后降至 **`3.47 MB`**，Electron 39 实机 A/B 实测 Main Tab Working Set **`193.3 MB → 182.8 MB`（精准立省 `-10.5 MB`）**。
  - 同时减小安装包体积和源码明文暴露风险。

#### 3. 解决方案与必避之坑
1. **Renderer & Preload 端先开压缩（零风险）**：
   - 在 `electron.vite.config.ts` 的 `renderer.build` 中增加 `minify: "esbuild"`（仅生产构建生效），`preload.build` 中增加 `minify: true`。
2. **Main 端开压缩前先修 1 处 `fn.toString()` + `eval: true` 坑**：
   - **必改点**：`src/main/agent/coordinator-worker-restore-index.ts:459` 使用了 ``new Worker(`(${coordinatorWorkerRestoreIndexWorkerMain.toString()})()`, { eval: true })``。一旦开启 esbuild 压缩，若函数内部引用了外层被重命名/提取的辅助函数或常量，`toString()` 在独立 Worker 作用域执行会报 `ReferenceError`。
   - 改法：将其改为与其他 Worker 一致的 `?nodeWorker` 独立文件入口（注：另外 3 处 `eval: true` 在 `run-store.ts:577,1028` 与 `json-codec-client.ts:96` 均使用纯字符串常量，不受 minify 影响）。
   - 随后在 `electron.vite.config.ts` 的 `main.build` 增加 `minify: "esbuild"`，并配置 `esbuild: { keepNames: true, legalComments: "none" }`（保留函数名便于日志栈排查，剔除版权注释）。
3. **长期补充（Renderer 首屏瘦身）**：
   - 目前即使压缩后 `index-*.js` 仍有 `3.47 MB`，内含首屏非必需的 `lowlight`/`highlight.js`、`remark`/`rehype`、图表与重型弹窗组件，可逐步参照 ZCode 改为 `React.lazy()` 拆出首屏。

#### 4. 解决方案参考来源
- **ZCode 参考实现**：
  - ZCode 仓库 `packages/desktop/tsup.config.ts:162-188`：`resolveDesktopTsupBundleSecurityOptions()` 与 `applyDesktopTsupEsbuildSecurityOptions()`（生产强制 `minify: true`, `keepNames: true`, `legalComments: "none"`, `sourcemap: false`）。
  - ZCode 仓库 `packages/desktop/scripts/run-production-build.mjs:44-68`：构建脚本强制注入 `NODE_ENV: "production"`。
  - ZCode 仓库 `packages/desktop/vite.config.ts:254-270`：使用原生 Vite 默认 `minify: "esbuild"`；并在 `packages/ui/src/previewPaneOfficeContent.tsx`、`previewPanePdfContent.tsx`、`ArtifactChart.tsx`、`AppUsagePanel.tsx` 中将重组件全部 `React.lazy()` 拆分。

---

### 模块 M4（P1）：`adoption-index.ts` 启动无条件初始化 `sql.js` WASM

#### 1. 责任开发与原始提交
- **`rayon177`**（`396880776@qq.com`）：
  - `277355466`（2026-04-20，`feat: 新增代码生成采纳率埋点 (L1/L2/L3)`）
  - `f33711280`（2026-04-20，`refactor: 采纳率 sqlite 索引加三层大小护栏`）

#### 2. 问题描述与实测数据
- **触发链路**：`src/main/index.ts:1206` 在 `app.whenReady()` 无条件执行 `await initializeAdoptionTracker()` → `src/main/services/adoption-index.ts:999` 执行 `await initSqlJs()`，将整个 `~/.cmbcoworkagent/adoption-index.sqlite` 读入内存 WASM 线性堆。
- **实测与放大效应**：
  - 0 字节空库时，主进程 V8 Heap Snapshot 实测预留 **`22.2 MB`**（`21.13 MB JSArrayBufferData + 1.07 MB Managed<wasm::NativeModule>`），实际立即常驻 RSS **`+6.0 MB`**；
  - `src/main/services/adoption-tracker.ts:197-198` 对两张表设了 `50 MB + 50 MB = 100 MB` 上限。在真实 Windows 用户长期使用后，随着 `adoption-index.sqlite` 累积到 20~50 MB，启动 `readFileSync` + WASM 堆 + 落盘 `db.export()` 全库导出拷贝会同时占用 **DB 体积的 2~3 倍常驻内存（常见 `+30~100+ MB`）**。
- 同仓主库 `src/main/db/index.ts`、Checkpointer `src/main/checkpointer/sqljs-saver.ts`、Bot 库 `src/main/bots/local-service.ts` 均已迁移到 Node 原生 `node:sqlite`，唯独 `adoption-index.ts` 仍遗留 `sql.js`。

#### 3. 解决方案
1. **迁移到同仓现成的 `NativeSqliteAdapter`（`node:sqlite`）**：
   - 将 `src/main/services/adoption-index.ts:22,999` 的 `initSqlJs()` 替换为 `openNativeSqliteDatabase(getAdoptionIndexPath(), "AdoptionIndex")`（来自 `src/main/db/native-sqlite-adapter.ts:475`）。
   - 该适配器已兼容 `sql.js` 风格的 `exec` / `run` / `prepare` 接口，无需重写业务 SQL。
2. **移除整库 `db.export()` 原子覆写逻辑**：
   - 改由原生 SQLite WAL 模式直接落盘与 `PRAGMA wal_checkpoint(PASSIVE)` 管理持久化，消除 `db.export()` 带来的整库内存复制峰值和 `primaryTemp` 写放大。
3. **验收回归**：运行 `npm run test:adoption` 与 `npm run test:hooks`，并在真实含 20 MB `adoption-index.sqlite` 的隔离目录验证启动 RSS 不再随 DB 大小线性暴涨。

#### 4. 解决方案参考来源
- **同仓现成迁移范本**：
  - `src/main/db/native-sqlite-adapter.ts:101-157,475`（`NativeSqliteAdapter` 与 `openNativeSqliteDatabase`）
  - `src/main/db/index.ts:441`（主库迁移范本）
  - `src/main/checkpointer/sqljs-saver.ts:1,566`（Checkpointer 迁移范本）
- **ZCode 参考实现**：
  - ZCode 全仓 **0 处 `sql.js`**，全部存储（`apps/zcode-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts`、`packages/desktop/src/main/chromeCookieManager.ts` 等）均统一使用 Node 内置 `node:sqlite` (`DatabaseSync`)。

---

### 模块 M5（P1 / P2）：主进程启动期同步静态 `require` 重依赖 + `bots` 急初始化

> `out/main/application.js` 将全仓 17 MB TS 源码打成单一入口，顶层静态 `require` 了 31 个外部 npm 包，哪怕用户启动后什么面板都不点也会同步加载进主进程。按改造性价比分为 **5-A（P1 快赢）** 和 **5-B（P2 中长期拆解）**。

#### 5-A（P1，低成本快赢，实测合计可省 `~15–20 MB`）

| 子项 | 文件位置 | 实测 Electron 稳态 RSS | 责任开发 & 原始提交 | 解决方案 |
|---|---|---:|---|---|
| **① `@langchain/mcp-adapters` + `@modelcontextprotocol/sdk`** | `src/main/mcp/capability-service.ts:4`<br>`src/main/ipc/mcp.ts:2` | **`+7.0 MB`**（73 ms） | `sean chen`（`a1d16b7ed`，2026-03-01）<br>`fluctlux`（`a5df6f67e`，2026-04-01） | 删去顶层静态 import，改为在 `capability-service.ts:rebuild()` 与 `ipc/mcp.ts` 真正建连/测试时 `await import("@langchain/mcp-adapters")`。 |
| **② `mammoth`（Word 解析）** | `src/main/ipc/requirements.ts:5` | **`+3.6 MB`**（70 ms） | `qyang7`（`85b85d59b`，2026-08-28） | 仅需求模式导入 Word 时使用；改为在对应 IPC handler 内 `await import("mammoth")`。 |
| **③ `css-tree` + `parse5`（HTML/CSS AST）** | `src/main/services/design/capture-assets.ts:4-5`<br>`document-index.ts:4-5`、`patch-applier.ts:1-2` 等 | **`+3.8 MB`**（55 ms） | `happyfire`（`1cbb3fdc2` / `27a8d1f4d`，2026-10-25 / 10-31） | 将 `registerDesignHandlers()` 拆为薄注册壳，首次触发 Design 相关 IPC 时再动态 `import("../services/design/...")`（参照本仓已做的 `direct-edit` 9.6 MB TS 编译器懒加载方式）。 |
| **④ 378 KB Playwright 录制脚本** | `src/main/browser/record/common/playwright-codegen/index.ts` | **`+1.2 MB`**（4 ms） | `qyang7`（`de09c25e9`，2026-08-06） | 将 `require("./generated/injectedScriptSource.js")` 与 `pollingRecorderSource.js` 移入首次开始录制函数内按需加载。 |
| **⑤ `bots.ts` 启动无条件初始化 `LocalBotHost`** | `src/main/ipc/bots.ts:110` | 减少 1 份启动期 SQLite 连接 + `BotStore`/`BotMemoryMaintainer` 常驻对象 | `rayon177`（`da14017a3`，2026-11-10） | 在 `registerBotHandlers()` 启动检查前先 `existsSync(join(dataRoot, "bots", "control.sqlite"))`；若文件不存在（用户从未创建 Bot），直接跳过 `hostFor(LOCAL_BOT_HOST_ID)` 急初始化，等首次 Bot IPC 时再创建。 |

#### 5-B（P2，中长期架构拆解，实测可省 `~31 MB`）

- **现状与责任归属**：
  - `@langchain/core` + `langchain` + `@langchain/langgraph` + `deepagents` + `@langchain/openai` 被 **90 个 `src/main/agent/**` 文件**直接静态 import（基础架构源自 `Hunter Lovell` `65c424b2a`，后续由整个 Agent 团队扩展）。
  - Electron 39 post-GC 实测：**`+31.0 MB` 稳态 RSS / `+28.1 MB` heapTotal（357 ms）**，在用户尚未发送任何一条消息前就被全部加载。
- **解决方案**：
  - 将 `src/main/ipc/agent.ts` 拆分为「轻量 IPC 注册与运行态查询壳」与「重型执行体（`agent/runtime.ts` + `deepagents`/`@langchain/*`）」两层，仅在用户发送首条消息/触发后台 run 时动态 `import()` 执行体；同时清除非 Agent 模块对 `@langchain/core/messages` 的静态跨层引用（例如 `graph-transcript-boundary.ts`）。
  - 改动面较大（3~5 天），建议待 P0/P1 全部落地后再结合实测决定是否推进。

#### 解决方案参考来源
- **同仓现成范本**：`src/main/services/design/direct-edit.ts`（已成功将 9.6 MB TypeScript 编译器拆成独立懒加载 chunk `out/main/direct-edit-*.js`，启动不加载）以及 `src/main/browser/automation/owned-page.ts`（已完成的 `playwright-core/lib/coreBundle` 懒加载）。
- **ZCode 参考实现**：
  - ZCode 仓库 `packages/desktop/src/main/browserView/playwrightInjectedScriptSource.ts:37-66`：不在模块顶层加载 Playwright，而是在执行命令时才懒读取单个注入脚本字符串并缓存。
  - ZCode 仓库 `docs/desktop/startup-critical-path.md`：严格隔离启动临界路径，Main 进程只负责窗口与轻量调度，不把 Agent 运行时塞进 Main 顶层依赖图。

---

### 模块 M6（P1，运行期）：`capability-service.ts` stdio MCP 子进程一次性全拉起且永不回收

#### 1. 责任开发与原始提交
- **`fluctlux`**（`aimtohit@qq.com`）：
  - `a5df6f67e`（2026-04-01，`feat: 支持 code_exec 能力,支持调用 MCP 工具`）——创建 `src/main/mcp/capability-service.ts`
  - `74790437d`（2026-04-15，`feat(mcp):新增支持 stdio 模式的 server`）——接入 stdio MCP server 托管建连

> **重要澄清**：`src/main/browser/cdp/browser-playwright-mcp-connector.ts:9` 中 `qyang7` 设置的 `MANAGED_PLAYWRIGHT_MCP_LAZY_LOAD = false` **不是**此问题的原因——该字段在 `capability-service.ts:124` 仅映射为 `visibility: "eager" | "lazy"`（是否写入 LLM prompt），不控制子进程启停。**请勿将 `MANAGED_PLAYWRIGHT_MCP_LAZY_LOAD` 改回 `true`**，否则零内存收益且会破坏内置浏览器工具发现。

#### 2. 问题描述与实测数据
- **精确位置**：`src/main/mcp/capability-service.ts:224-400`
- **触发条件**：启动阶段**不触发**；但只要用户启用了内置浏览器 CDP（自动注册 `"In-app-browser"` stdio MCP）或配置了任意外部 stdio MCP Server，**在发送第一条普通聊天消息时**（`src/main/agent/runtime.ts:6216,6229 → capabilityService.listTools()`）100% 必触发：
  1. `rebuild()`（`L386-L400`）将全部已启用 MCP 源塞进同一个 `MultiServerMCPClient` 并调用 `initializeConnections()`，**一次性拉起所有 stdio 子进程**（即便用户只是普通聊天、全程未调任何浏览器/MCP 工具）；
  2. `ManagedMcpCapabilityService` **没有任何空闲断连（idle close）逻辑**，只在配置变更或退出整个软件（`closeRuntime()`）时才 `client.close()`。
- **实测代价**：
  - 实测内置 `@playwright/mcp`（`ELECTRON_RUN_AS_NODE=1 cli.js`）空转子进程即占 **`44.5 MB` RSS**，连上 CDP 跑起来后占 **`80–120 MB`**；用户每额外启用 1 个 stdio MCP Server 再叠 **`40–100 MB`**，全部常驻至软件退出。

#### 3. 解决方案（分两阶段，兼顾有状态 MCP 边界）
1. **阶段一（低风险、0.5 天）：工具清单缓存与连接解耦 + 空闲断连**
   - 将 `CapabilityCache` 拆分为「工具元数据缓存（`fingerprint` / `tools` / `aliasMaps`）」与「活跃底层 `client` 连接」两部分；
   - 增加 `inFlightInvocations` 计数与 `lastUsedAt`：当无在途 `invoke()` 且无活跃 Agent run 持续超过空闲窗口（如 `5–10 分钟`）时，关闭底层 `client` 释放全部 stdio 子进程，但**保留 `tools` / `aliasMaps` 缓存**；
   - 后续普通对话 `listTools()` 直接命中缓存，**不再重启子进程**；仅当真正调用 `invoke()` 且底层 `client === null` 时才按需重连。
   - **有状态边界保护**：`@playwright/mcp` 是无状态 CDP 桥接（页面与 Cookie 都在 Electron 宿主 `BrowserService` 里），闲置杀掉重连 100% 安全；对第三方用户自配的有状态 stdio MCP，必须满足「无活跃对话 run + 空闲满窗口」才回收（避免对话中途杀掉丢失进程内会话）。
2. **阶段二（彻底按需，1 天）**：
   - 将单一共享 `MultiServerMCPClient` 拆成按 `providerKey` 管理的连接池，并将 tool schema 按 `fingerprint` 持久化到本地缓存文件（如 `~/.cmbcoworkagent/mcp-tool-cache.json`），做到**首次普通聊天也不拉起任何未调用过的 stdio MCP 子进程**，按需单拉单收。

#### 4. 解决方案参考来源
- **ZCode 参考实现**：
  - ZCode 仓库 `docs/session-idle-deactivation.md:155,227`：明确规定“MCP server 连接本身不是永久 pin；已就绪且无任务时允许冷回收关闭，后续按需重建”。
  - ZCode 仓库 `docs/analysis/memory-leak-audit-2026-09-03.md:147`：“MCP per-session lease 归零 30s 关闭”。

---

### 模块 M7（P2，附注 / 条件触发关注项）

以下两项默认启动不触发，但在特定场景下会显著拉高内存，建议顺手补防线：

1. **桌面宠物老用户配置遗留（`src/main/pet.ts`，`qyang7`，`44893fe07` / `d25fa4a53`）**：
   - **现状**：新装默认 `DEFAULT_PET_SETTINGS.enabled = false`（不触发）；但老用户本地 `~/.cmbcoworkagent/pet-settings.json` 若仍为 `enabled: true`，启动会永久多一个透明 `BrowserWindow` 渲染进程 + GPU 合成层（实测固定 **`+122 MB`**）。
   - **建议**：在设置页宠物开关旁标注内存开销提示，并评估是否对长期未交互的老用户做一次默认关闭引导（独立透明窗口在 Electron 下物理保底 ~100 MB，无法通过小修降下来）。
2. **`ClaudeCodePanel` 多终端永久保活（`src/renderer/src/components/customize/ClaudeCodePanel.tsx:137,285` + `App.tsx:396-398`，`sean chen`，`43729fc63`）**：
   - **现状**：已做 `React.lazy()`，启动不加载；但首次点开后永久保持挂载（切走只隐藏），每个终端持 `scrollback: 5000` + `WebglAddon`（GPU/WebGL 上下文）+ `pty-host` 子进程，每多开 1 个终端 `+40–80 MB`。
   - **建议**：增加同时打开终端数量上限（如 6~8 个），并对隐藏状态下的非活跃终端考虑暂停/降级 `WebglAddon` 上下文释放显存。

---

## 四、统一验收标准与排查方法（防误判）

> **重要提醒**：不要用独立 `node -e "require(...)"` 的 RSS 当最终收益依据（Node 独立进程与 Electron 主进程的 V8 堆复用、页表和共享库口径不同，容易高估）。所有优化前后对比必须以 **打包后真实 Electron 39（`out/main/index.js` + `out/renderer/index.html`）** 为准。

### 1. 推荐验收指标（全部在隔离临时 `CMB_COWORK_AGENT_HOME` + `userData` 下连测 3 次取中位数）
- **基线 1（空库冷启 T+10s 稳态）**：记录 `app.getAppMetrics()` 各进程 Working Set 之和、主进程 `process.memoryUsage()`（`rss` / `heapTotal` / `heapUsed` / `external`）以及存活 `worker_threads` 数量。
- **基线 2（1 个绑定工作区会话 + 10 MB 模拟 `adoption-index.sqlite`，冷启 T+10s 与 T+90s 空闲稳态）**：
  - M1 生效验收：启动期并发 `worker_threads` 峰值从 **6~11 个降至 1~2 个**（共享后台 Worker 合并后），冷启 T+10s 主进程 RSS 直接下降 **`~55–80 MB`**，且使用搜索/预览/看板后不再持续递增；
  - M2 生效验收：冷启 RSS 下降 `~40–50 MB`，主进程启动耗时缩短 `~200–450 ms`；
  - M3 生效验收：Main Tab Working Set 下降 `~10 MB`，主进程 RSS 下降 `~10–15 MB`；
  - M4 生效验收：10~30 MB `adoption-index.sqlite` 场景下主进程 `external` 不再飙升 20~90 MB，V8 Heap Snapshot 中无 `sql.js` WASM 模块常驻。
- **整体目标**：P0 + P1 全部落地后，Windows 默认启动总内存从 **`~900 MB`** 降至 **`~520–600 MB`**（接近 Electron 39 空白壳 `~410–450 MB` 的物理底噪）。

### 2. 长效观测建议（参考 ZCode 内存诊断日志）
- 参考 ZCode 仓库 `docs/monitoring/memory-diagnostics-log.md`：
  - 在主进程与渲染进程各加一条低频（每 60s 采样、变化 >5%~10% 或 5 分钟心跳才写盘）的本地诊断日志，只记录数字与容器计数（`rssKb`、`heapUsedKb`、`externalKb`、各角色 `app.getAppMetrics()` workingSet、存活 `worker_threads` 数、活跃 MCP 子进程数、活跃 `workspace-watcher` 数），便于后续 Windows 用户反馈高内存时 1 分钟定责，不再盲猜。
