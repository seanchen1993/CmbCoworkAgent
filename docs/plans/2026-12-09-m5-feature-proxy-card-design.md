# M5（二期首阶段）：特性代理卡直连原生项目模式 + 全量卡点 UI 直通技术设计

- **基线分支**：`codex/merge-uat-into-bot-beta`（在已实现待提交的 V2.1 基础上整合并作为 **二期 M5** 整体验收）
- **关联产品文档**：[2026-12-01-task-board-product-design.md](file:///Users/sixinjian/CmbCoworkAgent/docs/plans/2026-12-01-task-board-product-design.md)（第 5 章、第 8 章 M5）与 [2026-12-08-task-board-v2-1-ux-design.md](file:///Users/sixinjian/CmbCoworkAgent/docs/plans/2026-12-08-task-board-v2-1-ux-design.md)

---

## 1. 核心设计原则与红线

1. **零改动项目模式核心执行引擎**：严禁修改 `src/main/harness-board/` 的阶段执行、多会话串联、`session_context_inject`、`ManagedRun` 状态机及 `src/main/agent/tool-orchestrator.ts` / `user-input-tool.ts` / `bots/memory.ts`；仅复用其现有公开服务函数与组件。
2. **特性卡彻底无 Bot 执行子会话（零二传）**：`featureSlug != null` 的任务卡定位为**项目模式 Feature 的代理控制卡**，永不创建或启动 Bot 执行子会话，不支持定时计划，删除/取消/完成卡片绝不修改或删除项目模式 Feature 及原生会话。
3. **全量人类决策卡点 UI 直通（绝不让 Bot 代做人类决策）**：原生项目会话的 `request_user_input`、`human_gate`、`biz_retry`、`approval` / `git_commit` 全部直通「待我介入」收件箱与特性卡抽屉由用户本人显式处理（招乎端沿用交互卡片），不为 Bot 开放代答/代决策工具。
4. **仅在项目模式 Bot 下启用 Prompt 约束**：项目主对话与项目招乎群直接开放 `bot_feature_update`（原子关联/创建唯一活跃特性卡，结果回写项目主对话），仅在 `task.spaceId != null` 下增加“不自行做 Feature 编码、不派普通任务卡代编 Feature”的 Prompt 约束；**不硬禁任何写文件/Shell 工具**，不影响非项目模式 Bot 与非 Feature 常规任务。
5. **新建原生会话对齐项目模式 `slashSkill`**：无论通过托管（`manage`）还是单开原生会话（`session`），均读取当前阶段 `nextAction.slashSkill` 并自动注入对应的 `<skill-use>` 块（无配置时优雅退化为纯消息）。

---

## 2. 后端架构改造（M5-A）

### 2.1 Shared / IPC / Preload 契约扩展
- `src/shared/bots/work.ts`：
  - `BotBoardStartWorkInput`（兼容原有 `BotBoardWorkOperation`）：新增可选 `featureStart?: { mode: "manage" | "session"; modelSelection?: ManagedRunModelSelection; message?: string }`。
  - `BotBoardCommentInput`（兼容原有 comment 参数）：新增可选 `targetThreadId?: string`（`"__new__"` 表示新建当前阶段原生会话，否则指向指定原生会话或由宿主自动选择）。
  - 新增 `BotBoardControlFeatureInput`：`{ workId, operationId, expectedVersion, action: "manage" | "session" | "stop" | "interrupt", modelSelection?, threadId?, message? }`。
  - `BotWorkFeatureAttention`：保持 `human_gate | biz_retry | approval | question | failed` 统一投影；`BotBoardPendingApproval` 支持来自原生项目会话的审批项（`source?: "work" | "feature_session"`）。
  - `BotBoardWorkOperation` 相关 IPC 在 `src/main/ipc/bots.ts` 与 `src/preload/bots.ts` 增加 `bots:board:controlFeature` / `board.controlFeature`。

### 2.2 特性卡直连原生引擎（零 Bot 子会话）
- **禁止为特性卡入队 Bot 子会话**：
  - `work-board-lifecycle.ts` 与 `host.ts`：当 `work.featureSlug` 存在时：
    - `startWork`：仅将 `todo → in_progress`（绝不 `store.enqueue` Bot 子会话任务）；宿主直接检测该 Feature 当前是否已有活跃 `ManagedRun` 或运行中原生会话，有则挂载同步，无则按 `featureStart`（默认 `{ mode: "manage", modelSelection: "default" }`）直连启动原生托管或带阶段 `slashSkill` 的单会话。
    - `commentBoardWork` / `rejectWorkReview`：将状态同步至 `in_progress`（绝不 `store.enqueue` Bot 子会话任务），宿主直连目标原生项目会话——托管运行中锁定 `steerFeatureTurn(managedRun.currentThreadId)`；否则按 `targetThreadId`（或自动选活跃/待处理/最新原生会话，无会话或 `"__new__"` 时新建带阶段 `slashSkill` 的原生会话）执行 `steerFeatureTurn` 或 `prepareManagedAgentRun` + `startPreparedManagedAgentRun`。
    - `controlFeatureWork`：支持看板/抽屉直接触发 `manage`（含选模型）、`session`、`stop`（`stopManagedRun`）、`interrupt`（打断原生会话）。
    - `saveBoardWorkWakeup`：若 `work.featureSlug` 存在，拒绝并提示「特性卡暂不支持定时计划」。
    - `dispatchFeatureCompletion`：Feature 全部阶段完成时，对处于 `in_progress` 且未停止派发的关联特性卡直接 CAS 转入 `in_review`（写入 `reviewInfo` 总结并按 `syncToGroup` 通知招乎），不再唤醒 Bot 子会话。
- **`action: "session"` 自动带入当前阶段 `slashSkill`**：
  - 封装共享工具 `prepareBotFeatureSessionMessage(projectId, featureId, message)`：调用 `inspectHarnessManagedFeatureStatus(projectId, featureId)` 读取当前阶段 `nextAction?.slashSkill`，解析绑定插件/本地可用 Skill 并通过 `formatSkillUseBlock` 拼入 `modelMessage`（若未配置或未匹配到 Skill 则回退纯 `message`，不阻塞会话创建）。

### 2.3 项目主对话 / 项目招乎群直连 `bot_feature_update`
- `src/main/bots/work-tools.ts`：
  - `canUpdateFeature` 开放给项目空间主对话（`canReadFeatures && Boolean(task.spaceId && !task.workId)`），支持可选 `modelSelection?: "default" | "ultra" | "idle-ultra"`；
  - `bot_work_create` 若传入 `featureSlug`，明确拒绝并提示主对话直接调用 `bot_feature_update` 操控特性（不再创建中转子会话）。
- `src/main/bots/feature-command.ts` & `src/main/bots/feature-service.ts`：
  - 主对话调用 `bot_feature_update` 时，宿主原子查找该 `(projectId, slug)` 的活跃特性卡；若不存在则自动在当前项目创建 1 张特性卡（状态 `in_progress`，`threadInitialized = false`）；若为 `todo` 则 CAS 转为 `in_progress`，随后以 `ownerId = workFeatureOwnerId(work.id)` 直接执行原生操作。
  - `executionOwner` 与 `notice()` 同时支持「项目主对话发起的 `task`」与「桌面看板直连发起（无 Bot task，通过 `space.mainThreadId` 回写主对话与招乎）」，确保原生阶段结果、托管终态与卡点通知稳定回写至项目主对话与项目招乎通道（遵循 `work.syncToGroup`）。
- `src/main/bots/prompt.ts`：
  - **仅当 `Boolean(task.spaceId)` 时**追加简洁明确的项目模式规则：
    - 推进本项目 Feature 必须直接调用 `bot_feature_list` / `bot_feature_read` / `bot_feature_update`，严禁自行编码/写 PRD 或通过 `bot_work_create` 派发普通任务卡代替 Feature 编码；
    - 遇到 `request_user_input`、`human_gate`、`biz_retry`、`approval` / `git_commit` 等人类决策卡点时，严禁代替用户决策，简明提示用户在任务看板「待我介入」/ 特性卡抽屉或招乎卡片中处理。

### 2.4 全量卡点 UI 直通后端支持
- **原生会话 `request_user_input` 直通**：
  - `host.pendingBoardQuestion(workId)`：若为特性卡，扫描该 Feature 原生会话（优先 `managedRun.currentThreadId`，次选最近有待答问题的原生会话），直接通过 `getPendingUserInputForThread(threadId)` 读取并返回标准 `PendingBoardQuestion`（`taskId` 标记为原生会话 `feature-thread:<threadId>`）。
  - `host.answerBoardQuestion(workId, taskId, response)`：若为特性卡，校验 `threadId` 确属该 `(projectId, slug)`，直接调用 `submitUserInputResponse(response)` 回写原生会话并刷新看板快照。
- **原生会话 `approval` / `git_commit` 直通**：
  - `work-approvals.ts` 与 `host.boardPendingApproval` / `boardDecideApproval`：若为特性卡，扫描该 Feature 原生会话在 `approvalDecisionBroker` 中的待审批队列（优先 `managedRun.currentThreadId`），复用 `projectBoardPendingApproval` 返回结构（含 `gitCommit` 详情供 `<AgentGitCommitDialog />` 原位挂载）；决策时校验归属并直接调用 `approvalDecisionBroker.resolve`（`git_commit` 依然禁止普通 `"approve"`，仅走提交确认弹窗）。
- **`human_gate` 与 `biz_retry`**：
  - 已通过 `buildFeatureSnapshotSync` 投影至 `work.featureSnapshot.attentions`（带 `notificationId`、`threadId`、`detail`），前端直连 `window.api.appNotifications.decide`。

---

## 3. 前端极简交互与全量 UI 直通（M5-B）

1. **特性卡抽屉顶部与行动区（`TaskDetailContent.tsx` + `TaskFeatureSection.tsx`）**：
   - 顶部「💬 完整对话」对特性卡改为 **「💬 当前项目会话」**（点击直达当前活跃/最新原生项目会话，无原生会话时提示「启动后可查看」）；
   - 「待办」特性卡主按钮为 **「开始托管」**（默认 `default` 模型），旁附极简下拉可选模型（默认模型 / Pro / 闲时模型）或「单开当前阶段会话」；
   - 「进行中」特性卡：托管运行中主按钮为 **「停止托管」**；单原生会话运行中主按钮为 **「停止本轮」**；空闲时提供 **「继续托管」** / **「标记完成」**；
   - 特性卡隐藏「定时计划」区块：当项目配置了招乎通道时第 3 Tab 标题显示 **「同步设置」**（仅保留「同步进展到招乎」开关）；当项目未配置招乎通道时隐藏第 3 Tab。
2. **极简多会话列表 + 底部 1 行目标选择器**：
   - 在 `概览` Tab 的「关联特性」区块内，以极简单行紧凑列表展示该 Feature 的原生会话（默认最多显示 3 条，超出提供「展开其余 N 条会话」），每行显示 `[标题] · 状态`，点整行查看该原生会话，hover 露出轻图标「设为发送目标」；
   - 底部粘性输入栏上方新增极简 1 行目标条：**`发往：[ <会话名> · 状态 ▾ ]`**（下拉可选任意已有原生会话或 `＋ 新建当前阶段会话`；托管运行中自动锁定当前托管会话并注明「托管中 · 仅可纠偏当前会话」）。
3. **全量人类决策卡点 UI 直通（收件箱 `TaskAttentionInbox.tsx` + 抽屉 `TaskDetailContent.tsx`）**：
   - 统一聚焦行动卡优先级：`request_user_input`（原位问答表单）→ `approval` / `git_commit`（原位批准/拒绝 或 弹出 `<AgentGitCommitDialog />`）→ `human_gate`（原位通过门禁/驳回）→ `biz_retry`（原位复用 `<BizRetryDecisionCard />`：继续/带说明继续/新开会话重试/停止）→ `failed` / `in_review`；
   - 收件箱左侧列表胶囊补充 `待重试`（`biz_retry`）、`待回答`（含特性原生会话）、`待审批`（含特性原生会话）、`待门禁`（`human_gate`），任意一项处理完成后自动推进到下一条待处理项。

---

## 4. 验收清单（M5 = V2.1 + 特性代理卡直连）

1. 红线文件零修改：`src/main/harness-board/` 核心执行文件、`src/main/bots/memory.ts`、`src/main/agent/tools/user-input-tool.ts`、`src/main/agent/tool-orchestrator.ts`、`BOT_COMMUNICATION_BLOCKED_TOOLS`。
2. 特性卡点「开始」直接启动原生托管，项目模式立即可见新原生会话且完整走 `session_context_inject` + 阶段 `slashSkill`，不产生任何 Bot 子会话。
3. 特性卡发评论/纠偏精准命中目标原生会话，多会话可极简切换，托管中锁定纠偏当前托管会话；新建单会话同样自动带入当前阶段 `slashSkill`。
4. 原生会话产生的 `request_user_input`、`human_gate`、`biz_retry`、`approval` / `git_commit` 均可在「待我介入」收件箱与特性卡抽屉原位闭环，Bot 绝不代做人类决策。
5. 项目主对话 / 招乎群直接调用 `bot_feature_update` 推进特性（自动复用/建特性卡、回写主对话），且仅在项目模式 Bot 启用不自行编码的 Prompt 约束。
6. `git diff --check -- src/`、`npm run typecheck:node`、`npm run typecheck:web`（本次改动文件 0 错）与 Vitest 全量回归 100% 通过。
