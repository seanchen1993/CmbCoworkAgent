# 通用任务看板与项目 Bot 架构设计文档（v5 · 协作空间底座与 IM 融合定稿）

- **编写日期**：2026-11-30（v5 同步更新：2026-12-01）
- **关联产品文档**：[2026-12-01-task-board-product-design.md](file:///Users/sixinjian/CmbCoworkAgent/docs/plans/2026-12-01-task-board-product-design.md)（纯产品视角 PRD，作为产品体验与业务规则唯一准绳）
- **文档状态**：**技术架构定稿版 v5（在 v4 基础上升级底层隔离模型为「协作空间（Space）」：明确 `botId` 为 Bot 模板、`(botId + space)` 为空间内唯一 Bot 实体、任务卡同时记录归属空间 `space_id` 与来源实体 `(entity_type, entity_id)` 以预留产品模式扩展；完成与 `codex/merge-uat-into-bot-beta` `f904a988b` 的融合架构裁决——废弃 `project_ids_json` / `BotContextProject` / 多群 Feature 跟进，保留全部 IM 渠道与 Bot 基础能力，确立私聊只读查看项目 vs 协作空间内操作的权限矩阵与“群聊绑 `(space, bot)`、私聊绑 `botId` 模板复用”的分层 IM 绑定模型；开发阶段对 M1–M4 新增实体与前缀不做历史兼容与旧表迁移）**
  - **章节覆盖**：第 1 章（总览与工程铁律）、第 2 章（作用域四元组契约、项目级记忆隔离与渠道解耦）、第 3 章（通用任务 6 状态模型、`board_epoch` 防冲突、本机审批角标与多源真相映射）、第 4 章（任务与项目模式 Feature 融合与直接切割规则）、第 5 章（双入口复用任务看板与二级 Bot 页面信息架构）、第 6 章（定时唤醒与 Bot 自主跟进）、第 7 章（持久化人工交互与浏览器回归）、第 8 章（招乎私聊/群聊协同与通知边界）、第 9 章（存量回填迁移与 SOP 演进）、第 10 章（4 阶段独立验收路线、架构总账、二期规划与总验收清单）
- **历史基线与承接说明**：
  - 本设计文档替代并升级历史归档文档 [2026-11-20 项目 Bot 事项跟进需求文档](archive/2026-11-20-project-bot-requirements.md)（原 11-20 一期实施草案已移除）的顶层架构骨架（将原“对话为主、看板后置、排除 Feature、二元状态”升级为“双入口复用任务看板为主、Bot 页面退为二级、通用任务模型、6 状态机、项目作用域解耦、支持 Feature 融合”）。
  - 同时完整继承 11-20 文档中已沉淀的企业内网安全红线、防重、本地恢复与 GMT+8 时间规范。
  - 状态机与并发防冲突设计参考了“BoundStep + Epoch 代次锁”等业界实践以及本仓库 [Bots 与 Grok 对比测试记录](../cmbdevclaw-bots-grok-comparison-tests.md) 的实践经验。

---

## 1. 背景、定位与核心设计原则

### 1.1 产品定位升级

当前框架已具备完整的 Bot 会话、后台任务、定时调度、内置浏览器、招乎 IM 接入与项目模式能力，但存在两个核心短板：
1. **交互主轴偏“聊 Bot”而非“追任务”**：入口打开即全屏进入会话式 `BotsWorkspace`，任务被折叠在单个 Bot/群对话的右侧抽屉里，缺乏跨 Bot、跨渠道、跨项目的全局任务看板视角。
2. **数据归属与消息渠道强耦合**：现有任务与 Feature 跟进按 `(botId, audienceKey)` 隔离，无法以**项目维度**统一统筹多个任务（包含项目模式 Feature 推进及立项、需求澄清、项目时间表等企业内网流程）。

本次重构的核心目标：
- **一级入口重构**：复用现有侧边栏 `Bots` 菜单作为**独立任务看板（参考 Multica 样式：左侧切换项目 / 无项目，右侧展示概览与任务状态列）**；原 `BotsWorkspace` 收起作为**二级页面**，形成“看板跟踪任务进展为主、按需下钻 Bot 对话为辅”的体验。
- **全局通用任务内核**：同时承载“项目下任务”与“无项目任务”，**任务本身保持通用设计，绝不把具体企业业务流程硬编码为任务类型枚举**（不设 `企业流程 / Feature 跟进 / 排期` 等耦合类型）。具体业务能力通过**任务描述 + 挂载 0..1 个 Feature + 挂载 0..N 个 Skill + 定时跟进 + 审批确认 + SOP 模板预设**正交组合实现。

### 1.2 统一术语约定

为减少后续设计与研发沟通歧义，全文统一采用以下术语定义：

| 术语 | 精确含义 |
| --- | --- |
| **Bot 模板（`botId`）** | 可复用的 Bot 身份与配置模板（名称、头像、人设 `instructions`、默认模型、Skill 权限上限、`shared` 共享记忆，以及招乎侧对应的 Bot 账号与个人私聊 `dm` 连接）。同一个 `botId` 模板可同时加入多个不同的协作空间。 |
| **协作空间（Space / `spaceId`）** | 底层唯一的业务隔离与协作作用域（`bot_spaces` + `bot_space_entities`）。当前对用户零感知（每个项目模式项目隐式对应 1 个协作空间，UI 仍按「项目绑定负责 Bot」呈现）；未来可挂接多个项目、后续合入的**产品模式**或其他实体，作为任务归属、记忆隔离、知识库聚合、群同步与历史任务召回的唯一锚点。 |
| **Bot 实体（`botId + spaceId`）** | 某 Bot 模板在指定协作空间内的唯一运行实体（在单个 `spaceId` 内按 `botId` 唯一）。拥有该空间独立的主对话线程 `bot-space-<hash>`、空间记忆 `space:<spaceId>`、以及（M4）专属招乎群聊绑定；普通私聊与未绑空间的普通招乎群沿用原渠道作用域。 |
| **任务（Task / 扩展 `BotWorkItem`）** | 看板上的一等持久化业务对象，扩展现有 `BotWorkItem` 承载，不另建平行任务引擎。同时记录归属协作空间 `space_id` 与具体来源实体 `(entity_type, entity_id)`（当前 `harness_project`，预留未来 `product_mode` 等）。 |
| **执行子会话（Work Thread）** | 每个任务关联的独立执行线程（`work.threadId`）与独立浏览器隔离域（`work-<workId>--<botId>`）。主 Bot 会话只做沟通与协调，实际执行（含工具、浏览器、Skill）全部在执行子会话中完成。 |
| **单次执行轮次（Run / `BotTask`）** | 派发给任务子会话的一次具体执行作业（启动、追问、定时唤醒、审核打回、解阻续跑各产生一条 `BotTask`）。一个任务生命周期内可对应 `0..N` 次 `BotTask`。 |

### 1.3 底层工程铁律（全期适用）

1. **扩展复用优先**：复用现有 `BotWorkItem`、`BotTask`、`BotSchedule`、`work-result-settlement`、`BotImBinding` 与内置浏览器引擎，不另建第二套任务队列或基础调度器。
2. **职责边界清晰**：模型负责推理、分析与工具调用；DevClaw 框架（Host/Store）负责状态机约束、版本并发控制、权限校验、调度、持久化与消息投递。框架能确定的状态流转不依赖模型“记得调工具”。
3. **数据同源 ≠ 消息广播**：同一项目的数据在看板、项目会话、绑定群之间实时一致；但消息通知按来源或显式投递目标路由，不默认跨渠道刷屏。
4. **本地运行诚实与统一时间存储/GMT+8 计算口径**：Bot 仅在本地设备运行；应用退出或休眠时不执行、不伪造离线检查结果，恢复后基于最新状态处理。**已产品拍板确认方案 A（显式覆盖旧归档文档的文本落库约定）**：所有新增持久化时间字段（`due_at`、`closed_at`、`lastCheck.checkedAt/lastSuccessAt`、`sinceAt`）在 SQLite 中统一存为 **`INTEGER` Unix epoch 毫秒**（与现有 `bot_work_items.created_at / updated_at` 一致）；在前端展示、自然语言时间解析、以及新增 `taskWakeup` 的每日/工作日/每周周期计算上**显式按 GMT+8 换算**（调用现有 `once` 调度校验时在适配层转为带时区 ISO 字符串，不迁移历史基础时间列）。
5. **Prompt Prefix Cache（前缀缓存）稳定铁律**：在任何已有会话（Bot 主会话、项目主会话、任务执行子会话）生命周期内，**严禁中途动态修改 System Prompt、Tools 定义列表或 Skills 列表**。所有按轮次变化的动态上下文（M2 定时巡检时间、上次核查快照、巡检只读指示、用户打回/追问意见）**一律放在追加的本轮 `User Message` 中传入**，绝不拼入 `extraSystemPrompt`；M2 `bot_work_set_followup` 固定注册且始终可用；一期不开放任务级 `allowedSkillNames` 中途修改。

---

## 2. 协作空间（Space）作用域、权限矩阵、记忆隔离与分层 IM 绑定模型

### 2.1 三类平级作用域与协作空间底座 DDL（开发阶段零历史兼容）

将**“协作空间（Space）”**抽象为与现有“普通私聊 / 普通群”平级的新作用域 `scope = space:<spaceId>`（产品 UI 阶段对用户零感知，每个项目模式项目首次绑定负责 Bot 时自动创建一个隐式协作空间，并将该项目与负责 Bot 绑定到该空间；开发阶段直接一步到位，**不保留 `project_bot_configs` / `bot-project-*` / `project:*` 旧格式兼容**）：

```mermaid
flowchart TD
    BotTpl["Bot 模板 (botId: 如 Mika)\n共享: 名称 / 头像 / 人设 / 默认模型 / Skill 上限 / shared 记忆 / 招乎个人私聊(dm)"]

    BotTpl --> S1["普通私聊作用域 (audience_key = desktop)\n• App 私聊 & 招乎本人私聊\n• 记忆: private + shared / 默认工作区\n• 项目权限: 仅可只读查看项目列表与 Feature 概况，禁止直接操作项目\n• 任务归入看板「无项目」"]
    BotTpl --> S2["普通群作用域 (audience_key = im:<groupScopeId>)\n• 未绑定协作空间的招乎群（含独立群 / connect_current / 带入私聊）\n• 记忆: group:<groupScopeId> + shared\n• 项目权限: 禁止查看与操作任何项目\n• 任务归入看板「无项目」"]
    BotTpl --> S3["协作空间 Bot 实体 (botId + spaceId, audience_key = space:<spaceId>)\n• 空间内按 botId 唯一；可绑定 1..N 个业务实体（当前 1:1 harness_project，预留多项目/产品模式）\n• 记忆: space:<spaceId> + shared（跨空间硬隔离）\n• 知识库: 自动聚合本空间所有绑定项目的 bot_project_knowledge\n• 三入口共享任务池: 任务看板 / App 空间主会话 bot-space-* / 绑定的招乎通道"]
```

#### 协作空间核心表结构（替代旧 `project_bot_configs`）
```sql
CREATE TABLE IF NOT EXISTS bot_spaces (
  id TEXT PRIMARY KEY,
  default_bot_id TEXT,
  main_thread_id TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_spaces_bot ON bot_spaces(default_bot_id);

CREATE TABLE IF NOT EXISTS bot_space_entities (
  space_id TEXT NOT NULL,
  entity_type TEXT NOT NULL, -- 当前: 'harness_project'；后续可扩展: 'product_mode' 等
  entity_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, entity_type, entity_id),
  UNIQUE (entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS bot_space_entities_lookup ON bot_space_entities(entity_type, entity_id);
```

- **绑定与实体映射语义**：
  - 用户在项目侧为项目 `P` 选定负责 Bot `B` 时：若 `('harness_project', P)` 尚未映射空间，事务内自动创建 `bot_spaces(id, default_bot_id = B)` 与 `bot_space_entities(space_id, 'harness_project', P)`；
  - 若 `P` 已有空间，切换负责 Bot 或清空时保留 `bot_spaces` 与 `bot_space_entities`，仅更新 `default_bot_id`（及重建对应 `(space_id, bot_id)` 主线程）；
  - 每个空间内 Bot 实体 `(space_id, bot_id)` 的主对话线程固定为 **`bot-space-<sha256(spaceId + ':' + botId).slice(0, 16)>`**。

#### 「查看项目」与「操作项目」的权限矩阵（废弃 `project_ids_json` 与二级页 `BotContextProject`）
- **明确废弃合入分支的以下会话级绑定机制**：废弃 `bot_thread_contexts.project_ids_json`、二级页右侧详情栏 `BotContextProject` 多选弹窗、`bots:thread:project` IPC、`FeatureBotLinkButton` 中的 `project_unlinked` 校验与多群 Feature 跟进。
- **保留并升级为基于协作空间的清晰读写分层**：

| 会话上下文 | 查看项目模式情况（只读） | 操作项目（建项目任务 / 进项目目录 / `bot_project_knowledge` / 控制 Feature） |
| --- | --- | --- |
| **桌面 Bot 私聊**（无 Space） | **允许**：`bot_work_projects` 浏览/搜索本机项目；`bot_feature_list(projectId)` 查看项目 Feature 列表与概况 | **拦截并引导**：拒绝 `bot_work_create(workspace: project)` 与 `bot_feature_update`，返回可操作提示（未绑 Bot 引导先在项目中指定负责 Bot；已绑 Bot X 引导前往该项目看板或项目对话操作） |
| **招乎本人私聊**（无 Space） | **允许按名查询**：`bot_work_projects(query)` 按名称查询；`bot_feature_list(projectId)` 查看概况 | **拦截并引导**：同上，禁止在无空间的私聊直接对项目发起写操作 |
| **协作空间主对话 & 空间内任务**（`space:<spaceId>`） | **允许查看本空间已绑定实体**（严禁跨空间读取其他项目） | **完整允许**：在本空间绑定的项目目录建卡/执行（任务卡同时写入 `space_id` 与 `(entity_type='harness_project', entity_id=projectId)`）、自动聚合读取本空间绑定项目的 **`bot_project_knowledge`**、操控本空间绑定项目的 Feature |
| **未绑定空间的普通招乎群** | **禁止**（防止普通群暴露本机项目清单） | **禁止**（只能在群自身工作区对话与执行普通任务；需协作项目则走 M4 将群绑定到对应协作空间） |

#### 协作空间作用域的精确代码落地契约（贯通全调用链，消除运行时断层）
1. **每次调用的 4 个可信服务端不变量（绝不信任客户端或模型透传）**：
   - **`spaceId`（及实体 `(entityType, entityId)`）**：来自受信任入口（看板参数按 `entity` 解析 `spaceId` / App 空间主会话 `thread.metadata.botSpaceId` / M4 已绑定空间招乎群反查 `space_im_channels`）；
   - **`requestSource`**：区分 `desktop_board`、`desktop_space_chat`、`im:<bindingId>`、`schedule`；
   - **`audienceKey`**：所有协作空间任务在 `bot_work_items` 中统一写入 **`audience_key = "space:<spaceId>"`**；`assertWorkAudience` 与 [matchesBotWorkAudience](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/work.ts#L90-L95) 放行同空间内的看板、App 空间主会话与已绑定空间招乎群；
   - **`deliveryTarget`**：空间绑了招乎通道（专属群或订阅私聊）时，任务卡上的「同步进展到招乎」（`syncToGroup`）**默认一律开启 (`true`)**，提问（`request_user_input`）与 4 类关键进展同步发往绑定的招乎通道；仅当用户手动关闭时，才只留在桌面看板与 `bot_spaces.main_thread_id`。
2. **贯通本机身份、知识库聚合、提问/审批与历史任务召回的关键链路**：
   - **本机身份与执行线程核验（`work.ts`、`work-result-thread.ts`、`store.ts`）**：`isLocalBotWork(work)`、`verifyWorkThreadMetadata` 与定时目标校验 `scopedScheduleWork` 合法放行 `work.spaceId != null && work.audienceKey === "space:<spaceId>"`（同时确保跨空间或失效绑定仍被严格拒绝）；
   - **成果发布校验（`work-result-runtime.ts`）**：当 `work.spaceId != null` 或 `work.source != null` 时校验 `work.parentThreadId === task.threadId`，打通空间任务的私有复核与发布交付；
   - **项目知识库自动聚合（`context-project.ts` + `runtime-adapter.ts`）**：当任务/主对话属于 `spaceId` 时，从 `bot_space_entities` 解析本空间所有绑定且活跃的 `harness_project`（当前为 1 个，未来可为多个），自动注入项目资料快照并挂载 `bot_project_knowledge` 工具；
   - **提问与 Git 审批合流（`host.ts` + `task-board-service.ts`）**：统一 `workInteraction` 同时支持 `desktop`、`im:<groupScopeId>`（合入分支原会话回答）与 `space:<spaceId>`（本分支抽屉弹窗与单题评论回答）；合入分支的独立任务 Git 提交确认挂起态实时投影到 `pendingApprovalRequestId`（留 `in_progress` 并计入「待我介入」）；
   - **历史任务按名称召回（`work-recall.ts` + `store.ts`）**：空间会话内 `namedWorksForModel` 按 `space_id` 匹配（覆盖手动卡/对话卡/特性卡且绝不跨空间泄露）；普通私聊与普通招乎群保持原 `(bot_id, audience_key)` 召回；
   - **`connect_current` 隔离护栏**：合入分支的 `connect_current`（将群接到普通 Bot 私聊主线程 `bot.threadId`）严禁影响 `bot-space-*` 空间主线程；M4 再将 `connect_current` 机制泛化到 `bot-space-*` 实现空间直连群聊与无损换绑群聊；
   - **招乎通道入队受众校验（M4）**：`enqueue` 层查 `space_im_channels` 核验该有效绑定归属当前 `targetWork.spaceId` 后放行入队（换绑后的旧通道和其他空间通道仍一律拒绝）。
3. **两类主会话的清晰边界（避免混淆）**：
   - **App 内协作空间主会话（每空间 Bot 实体 1 条）**：记录在 `bot_spaces.main_thread_id`（格式 `bot-space-<hash>`，惰性创建），`thread.metadata` 显式标记 `botSpaceId: <spaceId>`（同步在 `local-service.ts`、`prompt.ts`、历史与未读路由中识别并放行）；M4 绑定空间专属招乎群后，通过泛化 `connect_current` 将该招乎群直接接到这条 `bot-space-<hash>` 主会话，桌面与群合二为一；
   - **未绑空间的普通招乎群主会话（按群独立）**：完整保留合入分支 `bot_im_conversations` 与 3 种开群方式（空白 / 带入私聊含沿用原目录 / `connect_current` 接到普通 Bot 私聊），与协作空间互不干扰。
4. **看板草稿任务（`todo`）的必填身份规则（统一先选 Bot）**：
   - 满足现表 `bot_id NOT NULL`、`thread_id TEXT UNIQUE NOT NULL`、`parent_thread_id TEXT NOT NULL`：
     - **一期硬规则**：项目必须**先选定负责 Bot（`bot_spaces.default_bot_id`）**，才允许在该项目内新建任务或批量导入 Feature；
     - **`parent_thread_id`**：空间任务指向 `bot_spaces.main_thread_id`（惰性创建），「无项目」任务指向 `bot.threadId`；
     - **`thread_id`**：创建 `todo` 草稿卡时预分配唯一 ID（保留 `threadInitialized = false`），首次 `todo → in_progress` 启动时初始化真实执行线程（草稿未启动前 UI 禁用「查看执行对话」）。
5. **`taskKey` 动态编号规则与跨实体生命周期保护**：
   - **`taskKey`（读取时动态计算）**：基于 `bot_work_items.ordinal` 与来源实体最新编号（如项目 `projectCode`）实时拼装 **`<PREFIX>-<ordinal>`**（无项目及存量用 `TASK`）；
   - **删除 Bot 保护**：删除 Bot 入口拦截仍绑定任何协作空间（`bot_spaces.default_bot_id`）或名下有空间任务的 Bot，明确提示先解绑/处理，绝不静默删光历史；
   - **项目改名 / 归档 / 删除**：默认不做额外自动强杀或批量取消，历史任务卡片保留在「已归档 / 历史」折叠区供查阅。

### 2.2 关键解耦规则

1. **Bot 模板、协作空间与 Bot 实体解耦（模型 1：`1 Bot 模板 : N 协作空间`，空间内 `botId` 唯一）**
   - **一期约束**：1 个项目隐式对应 1 个协作空间、绑定 1 个负责 Bot（`bot_spaces.default_bot_id`）；项目尚无任务历史时允许换绑或清空，产生任务历史后一期锁定负责 Bot；
   - **空间级记忆隔离（改造 `memory-scope.ts`，不重写 `memory.ts` 引擎）**：
     - `BotTask` 携带只读可选 `spaceId?: string | null`；
     - **优先级规则**：① 若 `task.spaceId` 非空（桌面空间主对话、空间任务、及 M4 绑定到空间的招乎群）→ 返回 **`{ groupId: "space:" + task.spaceId }`**；② 否则若为未绑空间的普通招乎群（`task.threadContext?.groupScopeId` 或群 `mockSource`）→ 返回 `{ groupId: groupScopeId }`；③ 其余普通私聊 → 返回 `{}`（`private`）；
     - `botMemoryScopeLabel` 对 `space:` 前缀展示为 `"项目内"`（未来多实体空间可展示 `"空间内"`）；
     - **隔离效果**：同一个 `botId` 模板在空间 A、空间 B、普通私聊与普通招乎群之间记忆完全硬隔离，仅显式标记 `"shared"` 的通用记忆跨空间共享。
2. **Skill 继承与前缀缓存保护（一期不做任务级技能白名单配置）**
   - 任务卡直接继承负责 Bot 已配置的可用技能，不在运行中途改写 System Prompt 技能段或工具定义，保护 Prompt Prefix Cache；底层 `allowed_skill_names_json` 列保留供二期 SOP 模板启用。
3. **分层 IM 通道绑定模型（群聊绑 Bot 实体 `(space_id, bot_id)`，私聊绑 Bot 模板 `botId` 按需复用，0 网关改造，M4 开放）**
   - **核心表结构 `space_im_channels`**（替代旧 `project_im_channels`）：
     ```sql
     CREATE TABLE IF NOT EXISTS space_im_channels (
       space_id TEXT NOT NULL,
       bot_id TEXT NOT NULL,
       channel_type TEXT NOT NULL, -- 'group' | 'dm'
       binding_id TEXT UNIQUE,     -- group: 专属群 binding_id（全局唯一）；dm: NULL（动态复用 bot_id 模板的活跃 DM binding）
       conversation_key TEXT,      -- group: 招乎群 ID（禁止同一 conversation_key 跨到不同 space_id，允许同 space_id 下多 Bot 实体通过各自短码共用同群）
       sync_enabled INTEGER NOT NULL DEFAULT 1,
       label TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (space_id, bot_id)
     );
     CREATE INDEX IF NOT EXISTS space_im_channels_conv ON space_im_channels(conversation_key) WHERE conversation_key IS NOT NULL;
     ```
   - **招乎群聊（`channel_type = 'group'`）**：强绑定在 Bot 实体 `(space_id, bot_id)` 上。① 同一 `botId` 模板可分别在空间 A 绑群 A、空间 B 绑群 B，互不冲突；② 同一 `conversation_key` 严禁跨两个不同 `space_id`，但**原生兼容未来同一空间内 `botId A` 与 `botId B` 通过各自短码绑定到同一个招乎群**；③ M4 复用合入分支 `connect_current` 机制将群直接接到 `bot-space-<hash>` 主线程（支持 App 端 `ImGroupComposer` 群内直发）及群连接管理实现**无损换绑新群**（换群保留空间记忆与看板任务，用历史水位线隔离旧群流水）；④ 空间更换 Bot 模板时，原 `(oldBot, space)` 群绑定自动失效，提示为新 Bot 实体重新接群。
   - **招乎私聊（`channel_type = 'dm'`）**：物理 DM 连接归属 Bot 模板 `botId` 本身（1 个 `botId` 仅 1 条个人招乎私聊，连一次即可）；空间内 Bot 实体开启 `channel_type = 'dm'` 后订阅复用该 DM 通道推送带 `[项目名]` 前缀的任务里程碑卡片，卡片回复按 `workId` 精准路由回对应空间任务，且不抢占该 Bot 模板的普通私聊主线程。
   - **默认私聊防误发护栏**：在 `runtime-adapter.ts` 显式排除空间作用域自动回退到未订阅的全局 `personalBinding`（是否推招乎只认 `space_im_channels` 与任务卡 `syncToGroup` 开关）。
   - **统一配置入口**：继续通过 `<ProjectBotBindingSection />` 嵌入「新建项目」「编辑项目」弹窗与 Bots 项目「概览」（M1 选 Bot，M4 一步开放群聊绑定/换绑与私聊订阅复用；项目侧开群入口锁定「从空白独立接入当前空间主线程」，不暴露普通私聊带入与劫持 `bot.threadId`）。

---

## 3. 通用任务 6 状态模型、`board_epoch` 防冲突与多源真相映射

本章定义任务系统的底层状态机、读写权责、防人机并发冲突机制、结单校验流水线与异常恢复策略，作为后续所有前端看板与后端调度实现的唯一规范。

### 3.1 三层正交状态模型与多源真相映射

严禁将“业务推进进度”与“子会话此刻是否在跑 LLM”混成一套状态机。系统严格维护三层正交状态：

#### L1：业务看板状态（`boardStatus`，持久化于 `bot_work_items`）

参考 Multica 状态体系并合并「待规划 + 待办」，看板固定按以下 **6 个顺序状态** 展示：

| 顺序 | 状态键 (`boardStatus`) | 中文名称 | 业务语义 |
| :---: | --- | --- | --- |
| 1 | `todo` | **待办** | 任务已创建、尚未启动执行，**不消耗任何 token**；支持自由编辑全部配置（项目内建卡需先绑定项目默认 Bot）。 |
| 2 | `in_progress` | **进行中** | 任务已启动：子会话正在执行、排队执行、触发本机操作审批等待批准（以 L2 实时角标 `pendingApprovalRequestId` 呈现并计入「待我介入」，**不跳列**）、本轮检查结束后**等待外部自然进展（如等待外部审批/别人补材料，不进「待我介入」）**，或普通聊天交办任务交付后待继续追问/手动标记完成。 |
| 3 | `in_review` | **审核中** | 子会话已产出阶段/最终交付成果停下来纯粹等待验收（`reviewInfo.kind = "delivery"`）。（本机操作审批留在 `in_progress` 用角标呈现；关联 Feature 门禁在独立 Feature 徽章区呈现，均**不覆写**任务主状态列。） |
| 4 | `blocked` | **已阻塞** | **确实需要用户本人介入**才能继续推进：任务调用 `request_user_input` 等待人工回答/确认、浏览器需人工接管登录、执行失败/重启中断/外部提交结果待核实、缺少 Skill/群、或用户需手动补齐前提（由 `blockedInfo.kind` 精确区分；等待外部审批等自然等待留在 `in_progress` 而非 `blocked`）。 |
| 5 | `done` | **已完成** | 达成完成条件并已沉淀结论与核实依据；所有未执行的定时跟进已自动撤销。 |
| 6 | `cancelled` | **已取消** | 用户主动放弃任务；在途执行已请求停止、未执行定时跟进与待答交互已撤销，历史记录保留只读（带外部提交的任务标记“外部结果待人工核实”）。 |

#### 与现有 `BotWorkItem` 多源真相的权威映射表（统一全入口语义，严防已取消卡复活）

| 现有字段 / 机制 | 与 L1 `boardStatus` 的权威映射规则 |
| --- | --- |
| **`state` 列（`"active" \| "completed"`）与 `cancelled` 防复活** | `todo / in_progress / in_review / blocked` 保持 `state = 'active'`；`done` 与 `cancelled` 均写 `state = 'completed'`。**关键防复活护栏**：在 [store.ts#L2195-L2201](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts#L2195-L2201)（`sendWork` 带 `expectedVersion` 自动重开）、[store.ts#L2701-L2710](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts#L2701-L2710)（`changeWork`）、[store.ts#L9546](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts#L9546)（旧 `workMonitor` 完成观察）与 [ConversationTaskControls.tsx#L318](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/bots/ConversationTaskControls.tsx#L318) 中**全部显式感知 `board_status === 'cancelled'`**：旧聊天/追问/继续工具**严禁重开已取消的任务**；旧观察器遇到 `cancelled` 直接静默停用而非误报“已完成”；旧控件区分展示「已取消」文案。 |
| **`dispatchStopped`（停止派发）与取消停止反馈** | `dispatchStopped` 仅暂停自动派发，**不改变 L1 所在列**（卡片展示「已暂停」角标）。注：现有源码中设 `dispatch_stopped = 1` 的是删除路径 [store.ts#L1871-L1873](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts#L1871-L1873)，普通完成 [store.ts#L2706](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts#L2706) 保留原标志；`reopen (done → in_progress)` 同事务置 `dispatch_stopped = 0`。区分为三种用户可查反馈：**「已暂停自动派发」「已请求停止/清理中」「已取消（若涉及外部提交，提示外部结果待核实）」**。 |
| **`userControl`（人工接管 take / return）** | 保持当前 L1 状态列不变，卡片展示「人工接管中」徽标，接管/归还不推进 `board_epoch`。 |
| **删除与游离（`deletionPending / deletionCommitted / detached`）** | 现有删除阶段来自 `bot_work_commands` 动态投影（[store.ts#L1323-L1324](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts#L1323-L1324)，**`bot_work_items` 表中并无 `deletion_committed` 列**）。凡 `detached = 1` 或存在 `work-delete:<id>` 阶段记录的行一律**从看板隐藏**，且在事务中校验释放 Feature 唯一关联。 |
| **外部关联对话与 Peer 协作子任务** | 经 `bot_thread_link` 关联的普通桌面工作归入看板「无项目」；内部 `peer` 委派产生的子任务归属于父任务活动记录，**不独立上看板成为顶层卡片**。 |
| **`resultConclusion`（只读发布投影） vs `lastCheck`（独立核查存储）** | **核心修正**：现有 `resultConclusion` 是在读取时从已发布成果回执动态投影出来的（[store.ts#L1216-L1250](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts#L1216-L1250)，且 `userControl` 会隐藏部分投影）。**绝不把每轮定时核查的“暂无变化”写进 `resultConclusion`**；新增独立持久化字段 **`last_check_json` (`lastCheck`)** 存储最近一次核查时间、状态（含 `waiting_external`）、摘要与证据，与已发布交付成果彻底分离、互不污染。 |

#### L2：执行作业状态（`execution`，直接复用现有 `BotWorkExecutionStatus`）

直接复用 [src/shared/bots/work.ts](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/work.ts#L58) 与 [src/shared/bots/work-status.ts](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/work-status.ts) 现有的只读执行投影 `BotWorkExecutionStatus`（`phase` + `waitingFor` + `lastExecution`），不另造第二套执行态枚举。
- **展示原则**：在 `进行中` 列中，卡片用轻量运行角标区分“正在处理（`phase === "running"`）”与“等待下次检查：明天 10:00（`idle` + `nextScheduleAt`）”。
- **写入权威**：**100% 由宿主运行时（Host）独占维护**，模型永远不可直接改写 L2 执行态。

#### L3：实时运行计数（Presence）

不单独持久化布尔字段，**严格按 L2 `execution.phase === "running"` 的任务计数实时派生**（排除正在等待人工输入/浏览器接管的轮内等待任务，与左侧「运行中」视图口径完全一致）。

---

### 3.2 状态流转全景图与合法转移矩阵

```mermaid
stateDiagram-v2
    [*] --> todo : 看板新建 / 批量导入 / 对话建待办（默认不启动）
    [*] --> in_progress : 对话直接交办且立即执行

    todo --> in_progress : 用户点击「交给 Bot 启动」/ 拖入进行中
    todo --> cancelled : 用户取消

    in_progress --> in_review : 看板任务产出交付成果（经结算核查，本机审批留在进行中以角标呈现）
    in_progress --> blocked : ① 触发 request_user_input 提问或确认 / 浏览器人工接管\n② 子会话上报需本人介入的阻塞\n③ 执行失败/重启中断/空转兜底
    in_progress --> done : 用户点击「标记完成」（无在途未完工作；二期开放确定性自动结单）
    in_progress --> cancelled : 用户点击「取消任务」

    in_review --> done : 用户点击「验收通过」
    in_review --> in_progress : ① 用户「打回返工」附意见\n② 用户在子对话直接追问（自动按打回处理）
    in_review --> cancelled : 用户点击「取消任务」

    blocked --> in_progress : 用户提交 request_user_input 回答或确认 / 完成浏览器接管 / 点击重试或补充指令\n（所有待处理原因清零后自动回正）
    blocked --> cancelled : 用户点击「取消任务」

    done --> in_progress : 用户显式点击「重新打开」或发送新追问（带版本校验；cancelled 绝不可复活）
```

#### 状态转移权责矩阵（精确到唯一写入者，含写操作幂等回执）

> **写入幂等约束**：所有新写路径（`createDraftWork`、`batchCreateFromFeatures`、`startWork`、状态转移、外发招乎通知）均沿用现有 `requestKey` / `bot_work_commands` 操作回执与主动消息投递记录（[store.ts#L1823](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts#L1823)、[event-store.ts#L787](file:///Users/sixinjian/CmbCoworkAgent/src/main/services/im/event-store.ts#L787)），确保响应丢失重试或重启不重复建卡、不重复推送。

| 转移路径 | 触发源 | 实际写入执行者 | 必要前置校验与副作用 |
| --- | --- | --- | --- |
| `[*] → todo` | 看板创建 / 批量导入 Feature / 主 Bot 创建待办 | Host / Store | 项目内建卡须已绑定 `default_bot_id`；带幂等 `requestKey` 持久化 `BotWorkItem`（`board_status='todo'`、`board_epoch=1`、`task_origin_kind` 为 `manual/feature/chat`、预分配 `thread_id`、`threadInitialized=false`），**不创建首次 `BotTask`**。 |
| `todo → in_progress` | 用户点击「启动」或拖入进行中 | Host | 校验负责 Bot 可用；SQLite 事务内置 `in_progress`、创建首次 `BotTask` 并固化 `claimedBoardEpoch`（直接继承负责 Bot 技能）。 |
| `in_progress → in_review` | `review_required` 任务结算交付 | Host（结算） | 交付结算校验 `board_epoch == claimedBoardEpoch && board_status == 'in_progress'`，落 `in_review (reviewInfo.kind = "delivery")`。（本机操作审批不再移动 L1 列，留在 `in_progress` 以实时 `pendingApprovalRequestId` 角标呈现并计入「待我介入」。） |
| `in_progress → done` | ① 用户在桌面抽屉点击「标记完成」（支持单条及超 7 天聊天卡批量标记完成）；② （二期）命中确定性 Verifier 自动结单 | Host | ① 手动完成：沿用宿主现有未完工作校验（无活动 run / 后台命令 / pending 交互），递增 `board_epoch` 落 `done`；写 `state='completed'`、`closedAt` 并停用全部未执行唤醒。 |
| `in_progress → blocked` | ① 触发 `request_user_input` / 浏览器接管；② 子会话上报需本人介入的阻塞；③ 执行失败/重启中断/空转兜底 | Host | 校验 `board_epoch == claimedBoardEpoch && board_status == 'in_progress'`；写入携带原始请求/轮次身份的结构化 `blockedInfo`；等待外部审批等自然等待留在 `in_progress`（写 `lastCheck.status = "waiting_external"`）不进此列。 |
| `in_review → done` | 用户点击「验收通过」（`reviewInfo.kind === "delivery"`） | Host（校验 UI `expectedVersion`） | 落 `done`、`state='completed'`、递增 `board_epoch`、记录 `closedAt`、停用全部未执行定时跟进。 |
| `in_review → in_progress` | ① 用户「打回返工」并附意见；② 用户在子对话直接发追问消息（自动按打回处理） | Host | 清除 `reviewInfo`、递增 `board_epoch`、将批注/追问入队新 `BotTask`（固化新 `claimedBoardEpoch`）。 |
| `blocked → in_progress` | 用户提交 `request_user_input` / 归还浏览器 / 重试 / 补充指令 | Host（多原因重算回正） | 清除该项待处理原因后**重查是否仍有其他有效待处理原因**（在 `blocked(user_input)` 时收到普通聊天消息不吞掉当前 `requestId`，按正常队列排队）；全部清空时回正 `in_progress`：① 轮内等待（未重启）**不递增 `board_epoch`**，原 run 继续；② 跨轮恢复（重启后提交/重试/补充指令）递增 `board_epoch` 并入队新 `BotTask`。 |
| `非终态 → cancelled` | 用户点击「取消任务」 | Host（人类最高抢占权） | SQLite 事务内置 `cancelled`、`state='completed'`、`closedAt`、**递增 `board_epoch`**、停用全部定时跟进、撤销所有 **`pending` 与 `answered_pending_resume`** `bot_work_user_inputs`、取消排队中 `BotTask`；事务外异步停止在途进程树并反馈清理状态。 |
| `done → in_progress` | 用户显式点击「重新打开」或追问 | Host（带 `expectedVersion`） | 仅允许从 `done` 重开（**`cancelled` 严禁从旧聊天追问隐式重开**）；若该 `done` 卡关联的 Feature 已被项目内另一张活跃卡 B 接手，**直接拒绝重开并提示前往活跃卡 B 处理**（不搞剥离关联重开，保护前缀缓存与简洁性）；递增 `board_epoch`、清零 `dispatch_stopped=0`、置 `state='active'`；重算未来周期检查。 |

---

### 3.3 看板交互权限、运行后可编辑字段分级与 `board_epoch` 防冲突

#### 1. 看板交互原则与运行后可编辑字段分级（兼顾前缀缓存稳定）
- **「待办 (`todo`)」归人主导**：可自由编辑标题、目标说明、（M2）定时计划、（M4 且项目绑了招乎时）「同步进展到招乎」开关、点击「交给 Bot 启动」（或拖入 `进行中`）、或直接「取消」。（一期建卡与抽屉不展示技能白名单、截止时间与结单策略下拉框。）
- **进入执行流（`进行中 / 审核中 / 已阻塞 / 已完成 / 已取消`）后，一期不开放自由跨列拖拽**，用户通过精确的语义化按钮操作：
  - `进行中`：存在 `pendingApprovalRequestId` 时展示「待你批准操作」角标与审批直达入口；无活动执行/未完工作时支持 **「标记完成」**（含超 7 天无活动 `聊天交办` 卡的折叠与一键批量标记完成）；运行中保留 **「暂停自动派发 / 请求停止」**；
  - `审核中`（纯粹代表 `delivery` 交付验收）：**「验收通过（完成）」「打回返工」**（在子对话直接追问也自动按打回处理）；
  - `已阻塞`：按 `blockedInfo.kind` 显示对应操作（**「提交回答/确认」「拉起浏览器接管」「重新核查」「重试」**）；
  - 关联 Feature 存在门禁/问题时，在抽屉独立 Feature 区块直接展示对应状态与原位处理入口（不混淆任务主操作）；
  - 任意非终态 → **「取消任务」**；`已完成` → **「重新打开」**。
- **运行后可编辑字段分级（不改动已有会话提示词与工具前缀）**：
  - **随时可改（不推 `board_epoch`、不破坏前缀缓存）**：任务标题、（M2）定时计划增删改（可在任务详情抽屉随时调整时间、频率与意图）、（M4）「同步进展到招乎」`syncToGroup` 开关、目标补充说明（通过新消息带入）；
  - **启动后锁定不可改**：项目归属 `projectId`、负责 Bot `botId`、关联 Feature `featureSlug` 与底层 `completionPolicy`（技能直接继承负责 Bot，一期不开放单卡技能动态修改）。
  - **操作归属边界**：Bot 执行子会话只能写入核查记录（`lastCheck`）与申请状态汇报，**严禁 Bot 擅自修改用户设置的任务目标或人类定时计划**。

#### 2. 独立执行代次硬锁（`board_epoch` CAS，绝不复用 `work.version`）
> **架构修正原因**：现有 `bot_work_items.version` 是通用乐观锁兼变更计数器，任何新 `BotTask` 入队（[store.ts#L4480-L4484](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts#L4480-L4484)）、改名、用户接管、修复派发都会递增 `version`；若用 `version` 做结算 CAS，正常运行中的任务只要中途改名或收到后台通知就会被误丢弃。

因此引入独立列 **`board_epoch INTEGER NOT NULL DEFAULT 1`** 与 `work.version` 职责彻底解耦：
1. **`board_epoch` 递增白名单（仅人工抢占、手动结单或跨轮重开递增）**：
   - **递增**：`cancel`、`reject（打回返工 / in_review 直接追问）`、`reopen（重开）`、`accept（验收通过）`、`completeWorkManually（手动标记完成及旧 bot_work_complete/continue）`、**跨轮解阻/重试入队新轮次**、二期 `reassignBot`；
   - **绝不递增**：改名、修改普通字段、后台通知/私有复核 `repair` 任务入队、人工接管 `take/return`、**轮内等待（未重启的 `request_user_input` / 浏览器接管 / 本机操作审批 / Feature 门禁）的挂起与回正**。
2. **启动快照与条件原子更新（CAS）**：
   - 每次派发 `BotTask`（含关联的私有复核 `work_result` 与 `repair`）固化 `claimed_board_epoch` 与 `bound_board_status`；
   - 结算更新业务态执行严格 CAS：
     ```sql
     UPDATE bot_work_items
     SET board_status = ?, version = version + 1, updated_at = ?
     WHERE id = ? AND board_epoch = ? AND board_status = ?
     ```
   - **冲突处理**：若中途用户已取消或打回（`board_epoch` 已推进），迟到的旧结算命中 0 行 → 静默拦截状态覆写（工具调用返回冲突提示），仅将执行产出安全保留在历史记录中，杜绝幽灵回写；而运行期间改名、后台通知、repair 派发因不推 `board_epoch`，正常结算 100% 顺利落盘。

---

### 3.4 结单机制、成果复核衔接与宿主兜底收敛

复用并扩展现有 [work-result-settlement.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/work-result-settlement.ts) 与 [work-result-review.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/work-result-review.ts) 流水线，明确落库时点与可机检判据：

#### 1. 自然结单规则与二期自动结单扩展位（一期前端不暴露策略下拉框）
一期按任务来源自动赋值内部 `completionPolicy`（不向建卡/抽屉暴露下拉配置项），同时底层保留 `auto_on_criteria` 与 `completionRule` 供二期外部 API 校验器接入：
- **看板建卡 / 批量导入 Feature → 自动赋值 `review_required`（交付落 `审核中`）**：
  - **精确落库时点**：走主会话私有复核的任务在复核完成（`publish` 结算，校验当前 `requestTaskId / executionTaskId` 与 `board_epoch`）时落 `in_review (reviewInfo.kind = "delivery")`（复核期间自动 `repair` 继承同一 `claimedBoardEpoch`，仍保持 `in_progress`）；不走主会话复核的看板独立任务在子会话本轮干净结算时落 `in_review`；
  - **精准区分 `needs_user` 语义**：仅当交付复核明确产出了待验收成果才落 `in_review (delivery)`；若 `needs_user` 是询问下一步或要求确认发送，落入 `blocked (user_input)` 并展示对应操作，绝不直接渲染“验收通过即结单”；
  - 严禁模型擅自把 `review_required` 任务标为 `done`。
- **对话直接交办 → 自动赋值 `chat_continuous`（沿用现有体验，不淹没看板）**：
  - 本轮交付完仍留在 `in_progress` 待用户继续追问，同时**在看板抽屉提供「标记完成」按钮**（以及「进行中」列超 7 天无活动 `聊天交办` 卡片的折叠收纳与一键批量「标记完成」）。
- **二期预留扩展位 `auto_on_criteria`（外部 API 确定性自动结单，一期不对用户开放）**：
  - 底层保留 `completionRule?: { kind: "feature_all_done" | "external_verifier"; verifierId?: string; params?: Record<string, unknown> }` 与 `registerCompletionVerifier(id, verifier)` 接口；二期接入企业审批查询等确定性 API 后，叠加 4 项硬核验（`board_epoch` 与身份锁、确定性 Verifier 返回 `verified: true`、无未完结异步工作、非空 `summary` 与 `evidence`）才可自动落 `done`；未注册 Verifier 时一律降级落 `in_review (delivery)`，绝不允许仅凭大模型口头声称完成而自动关单。

> **`bot_work_report_outcome` 适用范围**：仅对**非 `chat_continuous` 任务执行子会话**（即看板新建与特性导入任务）固定注册该受限工具（不在普通聊天子会话产生工具噪声，且同一会话中途不增删以保护前缀缓存），支持上报：
> - `in_progress`（更新 `lastCheck` 阶段结论、核实依据，可标记 `waitingExternal: true` 及 `waitingOn` 如“等待部门领导审批”，留在 `in_progress` 不进「待我介入」）；
> - `blocked`（上报确需用户本人介入的阻塞原因与建议动作）；
> - `in_review`（附 `evidence` 请求桌面人工验收）；
> - `complete_request`（附 `evidence` 申请结单：仅命中确定性 Verifier 时自动落 `done`，无 Verifier 时自动降级为 `in_review` 等待桌面一键验收）。

#### 2. 宿主兜底收敛（全机检判据，不依赖模型自觉）
1. **阻塞解除自动回正**：按 3.2 / 3.3 节重算剩余待处理原因，全部清零后区分轮内等待（不推 `board_epoch`）与跨轮恢复（推 `board_epoch`）回正 `in_progress`。
2. **退出必收敛（`finally` 兜底）**：当 `in_progress` 任务本轮退出（且非私有复核中转 `repair`、亦未显式触发有效转移）时，宿主按可机检条件兜底：
   - 正常结束且挂载了后续有效定时唤醒（或策略为 `chat_continuous`，或 `lastCheck.status === "waiting_external"`）→ **保持 `in_progress`**；
   - 正常结束、`review_required` 且无后续待执行唤醒，满足**严格可机检交付判据**（本轮 `lastCheck.status === "ready_for_review"`，或有 `bot_deliver_files` 交付文件，或私有复核结果为 `ready`）→ **自动落 `in_review (reviewInfo.kind = "delivery")`**（若仅上报了 `unchanged` 且无后续唤醒，绝不误触发待验收，保持 `in_progress` 提示补充下一步或手动完成）；
   - 异常报错（`failed`）、被中断（`interrupted`）、结果不明（`outcome_unknown`）或空转无有效产出 → **自动落 `blocked`** 并写入对应 `blockedInfo.kind`；
   - **保护非 `in_progress` 状态**：宿主兜底**绝不回滚**已经处于 `in_review / blocked / done / cancelled` 的任务。

---

### 3.5 两类等待语义、浏览器接管与崩溃恢复

1. **明确区分「轮内等待」与「跨轮挂起」及重启续跑机制**
   - **轮内等待（进程内 `await` 未被中断）**：浏览器人工接管（[tools.ts#L864-L866](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/tools.ts#L864-L866)）、以及 App 未重启时的 `request_user_input`——挂起期间 L1 置为 `blocked`，用户提交回答或归还浏览器后直接 resolve 原等待并回正 `in_progress`（**不递增 `board_epoch`**），原执行轮次继续跑完并走正常结算；
   - **跨轮挂起（App 重启后原进程内 `await` 已销毁，M4）**：Bot 任务子会话调用 `request_user_input` 时同步落盘 `bot_work_user_inputs`（4 态生命周期：`pending → answered_pending_resume → resumed | revoked`，**永不自动过期**）；若 App 重启，原中断的 `BotTask` 收敛但 `bot_work_user_inputs` **保持 `pending` 有效**（桌面看板抽屉可继续提交；重启前发出的招乎旧卡因原内存会话已销毁统一标记失效并提示回桌面处理）；桌面提交答案后先原子落库 `answered_pending_resume`，再递增 `board_epoch` 入队一条**新的续跑 `BotTask`** 并置 `resumed`（若保存答案后立刻崩溃重启，启动恢复自动检测 `answered_pending_resume` 并补齐入队）。
2. **人工交互永不自动过期（一期精简策略）**
   - 取消“后台定时触发 24h 自动过期”机制，所有 `request_user_input` 待答问题行为一致（保持 `pending` 等待用户回答，或随任务进入终态统一 `revoked`）。
3. **浏览器人工接管与重启丢失处理**
   - 浏览器接管复用现有 `BotBrowserHelpCard` / `browser.ts`（轮内等待语义）；若接管期间 App 重启，原 Electron Tab 句柄已不可归还，启动恢复将其投影为 `blocked (blockedInfo.kind = "browser_session_lost")` 并提供一键「重新核查」入口；
   - 生产环境 [local-service.ts#L375](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/local-service.ts#L375) 已传入 `Number.POSITIVE_INFINITY`，不需改造并发槽位计数器。
4. **终态清理与重启恢复（衔接现有 `store.recover()`）**
   - **终态清理**：进入 `done` 或 `cancelled` 时，SQLite 事务内更新状态、停用该 `workId` 全部未执行 `BotSchedule`、将所有 **`pending` 及 `answered_pending_resume`** `bot_work_user_inputs` 置为 `revoked`（关闭桌面与旧群卡，拒绝迟到回答并杜绝重启误补派）、取消队列中未启动 `BotTask`；事务外异步通知在途进程树停止。
   - **启动恢复与现有 `store.recover()` 衔接**：**不另建冲突的孤儿回收器**，而是在现有 [store.recover()](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts#L5870) 执行完之后追加一层 **L1 投影与断点恢复扫描**：
     - 对被 `store.recover()` 有意重新入队的 `publish` 阶段 `work_result` 或暂扣的 `repair` 任务，**保持原 L1 状态不变**；
     - 对处于 `answered_pending_resume` 的交互记录（M4），**在同一个 SQLite 事务内原子完成**：复核任务非 `done / cancelled` 且 `work.board_epoch === input.expected_board_epoch` → 递增 `board_epoch` → 以固定确定性 `requestId = "work-input-resume-" + requestId` 幂等入队续跑 `BotTask` → 置 `resumed`（彻底消除“已推代次或已入队但未标 `resumed`”的中间崩溃断点）；对仍存在有效 `pending` `bot_work_user_inputs` 的任务（M4），保持 `blocked (user_input)`；**在 M1–M3 持久化交互上线前，重启后原处于 `blocked (user_input)` 且无活体内存请求的卡片同步投影转为 `blocked (interrupted)`**，避免抽屉留下失效的回答按钮；
     - 对中断于浏览器接管的任务，投影为 `blocked (browser_session_lost)`；
     - 对其余被 `store.recover()` 标为 `interrupted / outcome_unknown` 且原处于 `in_progress` 的任务，投影为 **`blocked (blockedInfo.kind = "interrupted" | "outcome_unknown")`**，绝不自动重放外部写操作。

---

### 3.6 数据模型扩展草案与现有源码改造点

#### 1. `BotWorkItem`（[src/shared/bots/work.ts](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/work.ts) & [src/main/bots/store.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts)）
新增独立核查记录字段 `lastCheck`（**不覆写只读投影的 `resultConclusion`**）及结构化看板扩展字段：
```ts
export type BotWorkBoardStatus =
  | "todo"
  | "in_progress"
  | "in_review"
  | "blocked"
  | "done"
  | "cancelled"

export type BotWorkCompletionPolicy =
  | "review_required"
  | "chat_continuous"
  | "auto_on_criteria"

export interface BotWorkCompletionRule {
  kind: "feature_all_done" | "external_verifier"
  /** 宿主注册的确定性校验器标识（例如后续接入的企业审批状态查询 API 校验器） */
  verifierId?: string
  params?: Record<string, unknown>
}

export interface BotWorkLastCheck {
  checkedAt: number
  status: "unchanged" | "progressed" | "waiting_external" | "ready_for_review" | "failed"
  summary: string
  evidence?: string
  /** 等待外部对象说明（status === "waiting_external" 时展示在卡片，不进「待我介入」） */
  waitingOn?: string
  /** 最近一次成功核实的时间（查询失败时保留不覆盖） */
  lastSuccessAt?: number
}

export type BotWorkOriginKind = "chat" | "manual" | "feature"

export interface BotWorkReviewInfo {
  kind: "delivery"
  requestId?: string
  summary?: string
  sinceAt: number
}

export interface BotWorkBlockedInfo {
  kind:
    | "user_input"
    | "legacy_needs_user"
    | "browser"
    | "browser_session_lost"
    | "skill_missing"
    | "channel_missing"
    | "execution_failed"
    | "interrupted"
    | "outcome_unknown"
    | "business"
  requestId?: string
  reason: string
  actionHint?: string
  sinceAt: number
}

export type BotSpaceEntityType = "harness_project" | "product_mode" | (string & {})

interface BotWorkBoardExtensions {
  /** 可读任务编号：读取投影时基于来源实体最新编号 + ordinal 动态计算，如 CMB-12 / PROJ-8 / TASK-5 */
  taskKey: string
  /** UI 任务来源三分类：聊天交办 / 手动创建 / 特性卡 */
  taskOriginKind: BotWorkOriginKind
  /** 归属协作空间 ID；null 表示归入「无项目」（空间任务 audience_key = "space:<spaceId>"） */
  spaceId: string | null
  /** 具体业务来源实体类型（当前 'harness_project'，预留未来 'product_mode' 等） */
  entityType?: BotSpaceEntityType | null
  /** 具体业务来源实体 ID（如 projectId 或未来产品 ID） */
  entityId?: string | null
  /** 便捷投影：当 entityType === 'harness_project' 时等于 entityId，否则 null */
  projectId: string | null
  /** 6 态看板业务状态 */
  boardStatus: BotWorkBoardStatus
  /** 独立执行代次，仅人工抢占/手动完成/跨轮重开递增，与 UI 乐观锁 version 解耦 */
  boardEpoch: number
  /** 结单策略：一期按来源自然赋值（看板/特性 = review_required，对话交办 = chat_continuous）；auto_on_criteria 留二期 */
  completionPolicy: BotWorkCompletionPolicy
  /** 确定性自动结单规则（二期开放外部 API 校验器） */
  completionRule?: BotWorkCompletionRule | null
  /** 独立持久化核查记录（与只读投影 resultConclusion 彻底分离） */
  lastCheck?: BotWorkLastCheck | null
  /** 保留列兼容（一期不做单卡级技能白名单配置，直接继承负责 Bot 技能，二期 SOP 模板启用） */
  allowedSkillNames?: string[] | null
  /** 关联本项目 Feature 的 slug（归属项目即 entityId / projectId） */
  featureSlug?: string | null
  /** 实时本机操作审批与 Git 提交确认投影（不落库，由 Host 内存活动审批集合实时注入；卡片留在 in_progress 并计入「待我介入」） */
  pendingApprovalRequestId?: string | null
  /** 是否同步提问与关键进展到已绑定的空间招乎（专属群或订阅私聊），一期默认一律 true */
  syncToGroup?: boolean
  /** 自主跟进版本代次（用户取消或改期 Bot 预约时递增，防止在途旧轮次写回覆盖） */
  followupEpoch?: number
  /** 二期预留：可选业务截止时间（DDL，标准 epoch ms，二期自动创建前3天/前1天/前6小时唤醒） */
  dueAt?: number | null
  /** 审核中来源详情（仅 boardStatus === "in_review" 时有值，纯粹代表交付验收） */
  reviewInfo?: BotWorkReviewInfo | null
  /** 阻塞详情（仅 boardStatus === "blocked" 时有值） */
  blockedInfo?: BotWorkBlockedInfo | null
  /** 终态时间（done 或 cancelled 时写入） */
  closedAt?: number | null
}
```

#### 2. `BotTask`（[src/shared/bots/contracts.ts](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/contracts.ts)）
```ts
interface BotTaskBoardBinding {
  /** 所属协作空间 ID（用于空间级记忆隔离 space:<spaceId>） */
  spaceId?: string | null
  /** 派发/接管时锁定的 board_epoch（CAS 依据） */
  claimedBoardEpoch?: number
  /** 派发/接管时锁定的 followup_epoch（M2 防止旧轮次覆盖用户取消/改期） */
  claimedFollowupEpoch?: number
  /** 派发/接管时锁定的业务状态（通常为 "in_progress"） */
  boundBoardStatus?: BotWorkBoardStatus
}
```

#### 3. 涉及的核心源码改造清单
| 模块 | 文件路径 | 核心改动 |
| --- | --- | --- |
| 共享契约与记忆隔离 | [src/shared/bots/work.ts](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/work.ts)、[src/shared/bots/contracts.ts](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/contracts.ts)、[src/shared/bots/memory-scope.ts](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/memory-scope.ts) | 新增 6 态枚举、`BotWorkBoardExtensions`（含 `taskOriginKind / boardEpoch / lastCheck / pendingApprovalRequestId / reviewInfo / blockedInfo / syncToGroup`）、`BotTaskBoardBinding`（含 `projectId / claimedBoardEpoch / claimedFollowupEpoch`）、扩展 `matchesBotWorkAudience` 支持 `project:<projectId>`、`botMemoryContext` 返回 `project:<projectId>` 隔离多项目记忆 |
| 存储与事务 | [src/main/bots/store.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts) + 新建 `src/main/bots/work-board-lifecycle.ts` | `bot_work_items` / `bot_tasks` 增量加列与保守幂等回填迁移；新增 `project_bot_configs`；实现带幂等回执的 `createDraftWork (todo)`、`startWork`、`transitionBoardStatusWithCas`、`completeWorkManually`、`batchComplete`、`cancelWork`；`in_review` 直接追问自动按打回处理；在 `sendWork / changeWork / workMonitor / deleteBot` 补齐 `cancelled` 防复活与删 Bot 拦截；实现 `store.recover()` 后的 L1 投影（含 M1–M3 `blocked(user_input) → blocked(interrupted)`） |
| 结算与子会话工具 | [src/main/bots/work-tools.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/work-tools.ts)、[src/main/bots/work-result-settlement.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/work-result-settlement.ts)、[src/main/bots/work-result-runtime.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/work-result-runtime.ts) | 修复 `work-result-runtime.ts#L333` 项目主会话交付校验；仅对非 `chat_continuous` 任务子会话固定注册 `bot_work_report_outcome`（写 `lastCheck` / `waitingExternal`）；结算流水线接入自然结单、二期 Verifier 扩展点与可机检兜底 |
| 调度与状态联动 | [src/main/bots/host.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/host.ts)、[src/main/bots/runtime-adapter.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/runtime-adapter.ts) | 修复 `prepareBotThread` 放行项目主会话；排除项目作用域自动回退未绑定的招乎个人私聊 `personalBinding`；本机审批由 Host 实时投影 `pendingApprovalRequestId`（留 `in_progress` 计入「待我介入」）；项目归档/删除默认不做额外自动操作 |
| 前端状态映射 | [src/renderer/src/lib/bot/work-status.ts](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/lib/bot/work-status.ts)、[ConversationTaskControls.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/bots/ConversationTaskControls.tsx) | 区分 6 态看板列、三类来源角标、外部等待提示、旧控件区分「已取消」文案 |

---

### 3.7 第 3 章验收标准（M1 阶段全部可独立自洽验收）

| 编号 | 验收场景 | 预期可检验结果 |
| --- | --- | --- |
| S01 | 先选 Bot 建草稿、不耗 token 与项目主会话交付 | 未绑 Bot 的项目提示先选 Bot；绑定后看板建卡落在 `待办`（预分配 `threadId`、`parentThreadId = 项目主会话`、动态 `taskKey`、`taskOriginKind = "manual"`，支持幂等重试，不产生 `BotTask`）；点启动进入 `进行中`，交付结算通过 `work-result-runtime.ts` 正常发布到项目主会话，不报“原任务会话已变化”。 |
| S02 | 自然结单、手动/批量完成与 `in_review` 追问自动打回 | 看板建卡默认 `review_required`（交付落 `审核中`，点「通过」进 `已完成`、点「打回」或在子对话直接追问递增 `board_epoch` 回 `进行中`）；普通聊天交办默认 `chat_continuous`（交付后留 `进行中`，抽屉支持单条及超 7 天聊天卡批量「标记完成」）；未配置 Verifier 时 `complete_request` 强制带证据落 `审核中`，绝不自动关单。 |
| S03 | 项目级记忆隔离与二期 Verifier 扩展位单测 | 同一 Bot 在项目 A、项目 B、无项目私聊下的桌面记忆按 `project:<id>` / `private` 物理隔离（仅 `shared` 共享）；预留的 `registerCompletionVerifier` 4 项硬核验单测通过。 |
| S04 | `board_epoch` 防幽灵回写、取消防复活与正常变更不误杀 | ① 运行中取消任务：`board_epoch` 递增、迟到结算被 CAS 拒绝；**从旧聊天/带版本号 `sendWork` 追问刚取消的卡被明确拒绝复活**，旧 `workMonitor` 静默停用不误报完成；② 运行中改名、后台通知、本机审批或私有复核 `repair` 不递增 `board_epoch`，本轮结算正常落盘。 |
| S05 | 本机审批留「进行中」、外部等待不阻塞与轮内等待回正 | 触发本机审批时卡片留在 `进行中` 并附带 `pendingApprovalRequestId` 且计入 `attention`；上报 `waiting_external` 留在 `进行中` 并更新 `lastCheck`（不覆盖 `resultConclusion`，不进「待我介入」）；`blocked(user_input)` 收到无关消息不吞待答问题；轮内等待（未重启）回答/归还后不递增 `board_epoch` 回正 `进行中`；异常退出无有效交付时兜底落 `已阻塞`。 |
| S06 | 终态清理、`store.recover()` 联动与删 Bot 保护 | 进入 `已完成`/`已取消` 同步写 `state='completed'`；App 重启后 `store.recover()` 重入队的 `publish/repair` 保持原态，遗留 `running` 与 M1–M3 期间 `blocked(user_input)` 投影为 `blocked(interrupted)`、浏览器接管中断投影为 `blocked(browser_session_lost)`；尝试删除仍绑定项目的 Bot 被拦截提示；项目归档/删除不做额外自动强杀或批量取消。 |

---

### 3.8 明确后置项（不纳入一期）

以下优化点已评估确认**后置到二期及以后**，一期保持核心简洁：
- 跨任务「事件/条件联动唤醒」（如任务 A 完成后自动唤醒任务 B）；
- 周期巡检连续无变化折叠与自动唤醒环路熔断（区分于二级页现有的 `workMonitor`）；
- 任务详情评论框 `/note` 纯备注模式与多条留言防抖合并；
- 会话污染感知的重试（保留文件重建干净子会话）；
- 「待我介入」自动归档与撤回机制；
- 开放非 `待办` 卡片的自由跨列拖拽；
- 已有任务历史后的项目换绑 Bot 与单项目多 Bot 协同。

---

## 4. 任务与项目模式 Feature 的融合规则（保留全量托管控制能力 + 彻底切割老 follow）

本章确立任务系统与现有项目模式（Harness Board）的融合边界：在**完整保留现有 `feature-command.ts` 同等控制能力（`manage / stop / interrupt / session / continue / read / list`）**的前提下，**彻底切割老 `bot_feature_follows` 历史包袱（唯一所有者 = 看板任务卡）**，并采用“独立 Feature 徽章不覆写任务主状态”设计，以最简洁的架构将项目内 Feature 跟进收编进通用任务看板。

### 4.1 绑定基数、活跃唯一约束与老 `follow` 直接切割

1. **单任务最多关联 1 个可操控 Feature（`0..1`）**
   - `bot_work_items` 只存 **`feature_slug TEXT`**（不重复存 `projectId`，所属项目即 `project_id`）；
   - 不做 `1 任务 ↔ N Feature` 的多对多复杂绑定；涉及跨多个 Feature 的联调/提测任务可不绑单个控制权（`featureSlug = null`），通过项目内全量 Feature 只读权统筹多个特性。
2. **项目内活跃 Feature 唯一关联（仅活跃态 `1:1`，修复原 DDL 假列）**
   - **修正**：现有 `bot_work_items` 表中不存在 `deletion_committed` 列（删除阶段来自 `bot_work_commands` 动态投影）。同时改为**仅约束活跃状态（`todo / in_progress / in_review / blocked`）**——当原开发任务进入 `done` 或 `cancelled` 后释放唯一位置，允许后续为同一 Feature 新建“提测/上线后复盘”等新任务而不破坏历史已验收卡片：
     ```sql
     -- M3 新增可索引删除标记列 deleting INTEGER NOT NULL DEFAULT 0，删除启动时置 1（不清空 feature_slug 保留历史关联）
     CREATE UNIQUE INDEX bot_work_project_feature_active
     ON bot_work_items(project_id, feature_slug)
     WHERE project_id IS NOT NULL
       AND feature_slug IS NOT NULL
       AND board_status IN ('todo', 'in_progress', 'in_review', 'blocked')
       AND detached = 0
       AND deleting = 0
     ```
3. **单一所有者（看板任务卡）+ 彻底切割老 `bot_feature_follows`（不保留双轨兼容）**
   - **单一所有者抽象**：改造 [feature-store.ts#L155](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/feature-store.ts#L155) 的 `owner(id, scope)` 及 `executionOwner()`，统一且**仅**以 **`work:<workId>`（直接复用 `bot_feature_sessions.follow_id` / `bot_feature_ops.follow_id` 列存储 `work:<workId>`）** 作为唯一归属主体，直接复用 `bot_feature_sessions / bot_feature_ops` 完成全量 `manage / stop / interrupt / session / continue / read` 控制能力；
   - **彻底切割老 `bot_feature_follows`（完整清理防悬挂外键）**：
     - M3 启动一次性迁移事务**连同清理 Bot 侧的旧 `bot_feature_follows` 以及其关联的旧 `bot_feature_sessions / bot_feature_ops`（非 `work:` 前缀）并清空内存旧决策路由**，**绝不自动调用 `stopManagedRun`**（不替用户伪造“用户停止托管运行”审计记录），也**绝不删除或修改项目模式中 Feature 本体、任何正在运行的托管与原生对话历史**；若本次迁移清理记录数 > 0，首次打开项目看板时展示一次性迁移提示横幅（「已升级为任务看板管理 Feature，可在此一键导入」）；
     - 二级 Bot 页面同步移除旧 Feature 跟进列表兼容入口；「新建特性」弹窗 [HarnessBoardView.tsx#L3834](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/harness-board/HarnessBoardView.tsx#L3834) 的 `FeatureBotLinkButton mode="create"` 改为勾选“同时生成本项目看板任务”；
     - 原测试套件 [feature-follow.test.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/feature-follow.test.ts) 与 [feature-steering.test.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/feature-steering.test.ts) 在 M3 同步改写为面向看板任务卡控制 Feature 的回归测试。
4. **统筹多个 Feature 的两种自然方式**
   - **精细并行跟进**：批量把项目下多个 Feature 一键导入为多张独立任务卡，与立项、需求澄清、排期任务并排呈现在项目 6 列看板上；
   - **全局汇总 / 前置检查**：不绑具体单个 Feature 的项目通用任务（`featureSlug = null`），凭借项目作用域内的**全项目 Feature 只读查询权**，直接拉取本项目全部 Feature 的实时阶段与卡点并生成汇总/风险预警。

### 4.2 低摩擦批量导入与双向入口

1. **项目看板内批量导入（含幂等与部分失败语义）**
   - 须先绑定项目负责 Bot；在项目任务看板顶部操作区提供 **「从项目 Feature 导入」** 入口：列出本项目尚未关联活跃任务卡的 Feature（支持搜索与全选/多选），确认后携带幂等 `requestKey` **一键批量生成对应数量的 `待办 (todo)` 任务卡**（默认自动填好标题、继承项目绑定 Bot 与项目工作区、写入 `featureSlug`，不消耗 token，待用户启动）；返回结构化结果 `{ created, skippedExisting, failed }`，重复提交同一 `requestKey` 幂等返回原结果。
2. **项目模式（`HarnessBoardView`）双向联动与原位切 Tab**
   - 项目详情页将原有单栏「特性列表」升级为浏览器风格双 Tab：**`特性列表`** 与 **`任务看板`**（复用同一个 `<ProjectTaskBoard projectId />` 组件，详见第 5.1–5.2 节）；
   - 「特性列表」新增 **多选勾选 → 批量加入任务看板** 快捷动作（一键生成 `待办` 任务卡）；
   - 「新建特性」弹窗的 `FeatureBotLinkButton mode="create"` 升级为勾选“同时加入本项目任务看板（生成待办卡）”；单特性详情上的 [FeatureBotLinkButton.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/harness-board/FeatureBotLinkButton.tsx) 升级为 **「加入看板任务 / 查看看板任务」**：
     - 直接继承本项目已绑定的 Bot（若项目未绑定 Bot，先引导一键绑定）；
     - 点击「查看看板任务」**原位切至当前项目详情页的 `任务看板` Tab 并自动展开该任务详情抽屉**，无需跨顶级菜单跳走。

### 4.3 主会话与执行子会话的 Feature 分级工具权限（含群隐私隔离）

解除当前 [work-tools.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/work-tools.ts#L124) 中 `!task.workId` 对子会话调用 Feature 工具的一刀切禁止（同步调整 `MAIN_TURN_ONLY` 校验放行授权任务子会话，并将 `bot_feature_read` 入参统一为 `(projectId, slug)` / `workId`，移除旧 `followId` 支持），实行**宿主级最小权限鉴权**（一期优先跑顺核心功能，暂不过度区分招乎与桌面权限）：

| 会话 / 任务类型 | 允许调用的 Feature 工具 | 写操作收口与隐私禁止边界 |
| --- | --- | --- |
| **项目主 Bot 会话**（App 项目私聊 / 招乎项目群，`projectId = X`） | 对本项目全部 Feature 拥有直接 **`list / read`** 能力（快速答疑，无需为查询进度新建任务） | **不直接调用 `bot_feature_update` 绕开看板操控**；用户要求推进/托管/修改 `slugA` 时，统一路由至 `slugA` 对应的看板任务子会话执行（见“先查后派”规则）；**群来源仅返回阶段与进展摘要，严禁通过 `read(threadId)` 读取桌面会话正文**，且须通过现有远程 Feature 访问开关校验 |
| **项目内绑定了 Feature 的任务子会话**（`projectId = X, featureSlug = slugA`） | 对 `slugA` 拥有**与现有代码完全同等的完整操控权**：`read`、`session`、`continue`、`manage`、`stop`、`interrupt`；对本项目其他 Feature 仅可 `list / read` | 禁止操控本项目其他未绑定 Feature；禁止读取或操控其他项目任何 Feature |
| **项目内通用任务子会话**（`projectId = X, featureSlug = null`） | 对本项目（`projectId = X`）全部 Feature 拥有**只读**查询权：`list`、`read`（用于项目进度汇总、排期偏差核查、ST/提测前置检查） | 禁止修改、启动托管或向 Feature 会话注入消息；禁止跨项目读取 |
| **「无项目」任务子会话**（`projectId = null`） | 不注册项目 Feature 工具 | 禁止访问任意项目模式 Feature |

> **项目主会话（含已绑定项目招乎通道）推进 Feature 的「先查后派」铁律**：
> - 一期优先跑顺核心协同，暂不过度区分招乎通道与桌面的操作权限；
> - 当用户在**项目主会话或已绑定的项目招乎通道**要求推进或操作某 Feature（`slugA`）时，**绝不重复创建新任务卡**：
>   1. **已存在活跃任务卡（`todo / in_progress / in_review / blocked`）**：直接复用该任务卡——处于 `todo` 时启动它（`todo → in_progress`）并将指令派给其执行子会话；处于 `in_progress / in_review / blocked` 时直接向该任务的执行子会话派发指令或按对应状态续跑；
>   2. **尚无活跃任务卡（无卡或旧卡已 `done / cancelled`）**：新建关联 `slugA` 的任务卡并立即启动执行（`in_progress`）；
>   3. **宿主硬兜底**：数据库部分唯一索引 `bot_work_project_feature_active` 拦截并发重复创建并返回已有 `workId`。
> - 所有权限校验均由主进程 Host 从已验证的 `scope / requestSource / work.projectId` 与 `work.featureSlug` 强约束，绝不信任模型参数传入的跨项目 `projectId` 或越权 `slug`。

### 4.4 Feature 与 6 态看板的实时状态联动（独立徽章架构，彻底消除双等待覆盖）

1. **直接订阅项目模式全量事件 + 实时只读快照（覆盖手动启动的 Feature）**
   - 现有 `feature-service.ts#L486` 的 `observeDecisions()` 只会触发存在活跃 `bot_feature_ops` 的 Feature。M3 补充直接订阅 Harness Board 项目模式的状态变更与通知流，使得**无论 Feature 是由 Bot 托管启动还是用户在项目模式手动启动**，其当前阶段（stage）、托管运行状态（`ManagedRunSummary`）、活跃会话与待处理卡点（Human Gate / 本机审批 / 问题 / 失败）都能实时投影到关联任务卡片与抽屉的 **`featureSnapshot`** 中。
2. **独立 Feature 徽章与原位操作区（不覆写任务卡 6 列主状态，杜绝并发 CAS 冲突）**
   - **关键架构修正**：关联 Feature 的 `decision`（Human Gate）、`approval`（本机审批）、`question`（Feature 内提问）、`failed` **不再覆写任务卡自身的 `boardStatus / reviewInfo / blockedInfo`**，而是作为卡片与抽屉内的**独立 Feature 状态徽章 + 快捷操作条**（带原位跳转项目模式该 Feature 详情或直达门禁确认的按钮），并同时纳入左侧「待我介入」聚合角标；
   - **优势**：任务自身在等用户回答（`blocked`）的同时 Feature 触发门禁，两条待处理互不覆盖；Feature 门禁通过后也不会把任务自身未答的问题误清回 `in_progress`；任务本轮结算按 `WHERE board_status='in_progress'` 永不被 Feature 外部事件抢先改列打挂。
3. **Feature 完成后的任务收敛（防误唤醒历史卡与未启动待办）**
   - 当所绑 Feature 在项目模式中全部阶段达到 `done` 时：
     - **先刷新独立 `featureSnapshot` 进度徽章**；
     - **仅当关联任务卡满足全部 3 个条件时才触发收尾唤醒**：① 处于 **`in_progress` 且已启动（`threadInitialized = true`，绝不唤醒 `done` 历史卡或未启动的 `todo` 新卡）**；② 未暂停派发（`!dispatchStopped`）；③ **该次 Feature 完成事件 ID 尚未被该任务处理过（幂等去重，重复到达不重复派发）**；
     - 宿主不直接跳过业务校验强行置 `done`，而是唤醒满足条件的任务子会话核实收尾工作，随后按第 3 章规则落盘 **`审核中 (in_review, reviewInfo.kind = "delivery")`**（或命中 `completionRule = { kind: "feature_all_done" }` 确定性 Verifier 自动落 **`已完成 (done)`**）。
4. **反向操作隔离铁律（绝不破坏项目模式状态）**
   - 用户在看板上将任务卡「取消 (`cancelled`)」、「完成 (`done`)」或「停止派发」时，**仅停止 Bot 对该 Feature 的自动跟进与新托管触发，绝不改写或删除项目模式中该 Feature 自身的状态与会话历史**。

### 4.5 底层数据与源码改造清单

| 模块 | 文件路径 | 核心改动 |
| --- | --- | --- |
| 共享契约 | [src/shared/bots/work.ts](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/work.ts)、[src/shared/bots/feature.ts](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/feature.ts) | `BotWorkSummary / BotWorkItem` 新增 `featureSlug?: string | null` 及实时投影 `featureSnapshot?`（含阶段、托管态、独立卡点列表）；新增带幂等 `requestKey` 的 `batchCreateFromFeatures` |
| 存储与单一所有者改造 | [src/main/bots/store.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts)、[src/main/bots/feature-store.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/feature-store.ts) | `bot_work_items` 增加 `feature_slug` 列与 `bot_work_project_feature_active` 活跃态部分唯一索引；改造 `feature-store.ts` 的 `owner()` 统一仅认看板任务卡 `work:<workId>`，完整复用 `bot_feature_sessions / bot_feature_ops`；M3 迁移一次性清理旧 `bot_feature_follows` 绑定（不动项目模式 Feature 本身） |
| 工具与鉴权 | [src/main/bots/work-tools.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/work-tools.ts)、[src/main/bots/feature-command.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/feature-command.ts) | 解除 `!task.workId` 与 `MAIN_TURN_ONLY` 限制，`bot_feature_read` 支持 `(projectId, slug)` 并限制群来源读取 `threadId` 正文；对绑 Feature 任务开放完整 `manage / stop / interrupt / session / continue / read` 控制权 |
| 状态监听联动 | [src/main/bots/feature-service.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/feature-service.ts) + `work-board-lifecycle.ts` | 订阅 Harness Board 全量状态/通知事件与 `bot_feature_ops`，独立投影到 `featureSnapshot`（不覆写任务 `boardStatus`）并在 Feature 全部 `done` 时触发核实唤醒或确定性 `feature_all_done` 校验 |
| 前端入口 | [FeatureBotLinkButton.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/harness-board/FeatureBotLinkButton.tsx)、[HarnessBoardView.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/harness-board/HarnessBoardView.tsx)、看板导入弹窗 | 升级「新建特性」弹窗 `mode="create"` 生成本项目看板任务；特性列表多选批量加入看板；单特性按钮原位切至 `任务看板` Tab 展开抽屉；卡片与抽屉展示独立 Feature 徽章与一键原位跳转 |

### 4.6 第 4 章验收标准（M3 独立验收）

| 编号 | 验收场景 | 预期可检验结果 |
| --- | --- | --- |
| F01 | 批量一键导入与幂等防重 | 已绑 Bot 的项目在看板或特性列表多选 5 个 Feature 一键导入，自动生成 5 张 `待办` 任务卡（不耗 token）；重复提交同一 `requestKey` 幂等返回原结果；已关联活跃任务卡的 Feature 不可重复勾选；「新建特性」弹窗勾选后直接生成本项目 `待办` 卡。 |
| F02 | 活跃态 1:1 唯一性、终态释放与彻底切割验证 | 同一项目下同一 Feature 无法建出两张活跃卡；任务进入 `done` 或 `cancelled` 后释放唯一约束允许后续为同一 Feature 建新卡；升级迁移清理旧 `bot_feature_follows` 后项目模式 Feature 本体与历史会话完好无损，看板可直接导入接管。 |
| F03 | 全量同等控制权与分级/隐私隔离 | 绑了 Feature A 的任务子会话可完整调用 `manage / stop / interrupt / session / continue / read` 操控 Feature A（不低于现有能力），但尝试操控 Feature B 或跨项目 Feature 被拒绝；通用任务可只读本项目全部 Feature；受控 `mockSource` 群来源调 `read` 无法获取桌面对话原文（真实项目群入站端到端在 M4 `C02` 验收）。 |
| F04 | 独立 Feature 徽章同步与零并发状态冲突 | 无论 Feature 由 Bot 托管还是项目模式手动启动，其阶段/Human Gate/审批/失败实时显示在卡片与抽屉的独立 Feature 徽章区并支持原位跳转处理；任务自身等待回答与 Feature 门禁同时存在时互不覆盖、互不破坏任务结算 CAS。 |
| F05 | Feature 完成精准收敛与反向隔离 | 旧卡已 `done` 且新卡处于 `todo` 未启动时，在项目模式手动完成 Feature 仅刷新徽章，两张卡均不产生新执行轮次；`in_progress` 活跃卡收到完成事件仅幂等唤醒 1 次（重复事件不重复派发）；在看板取消或完成任务后，项目模式里 Feature 自身状态与会话历史完好无损。 |

## 5. 双入口复用任务看板与二级 Bot 页面信息架构

本章定义新版任务看板的页面层级、路由切换、核心信息架构与工程化边界（性能、迁移、灰度回滚开关）。

### 5.1 双入口共用可复用组件与导航路由

鉴于 `Bots` 与 `项目模式` 当前仍为两个独立顶级菜单，一期采用 **“双入口共享同一套无壳业务组件”** 的架构，既让用户在两个入口下都获得完整、一致的体验，又为后续任意形态的入口融合做好解耦：

1. **入口 A：`Bots` 侧边栏菜单（全局 + 跨项目任务看板，一级入口 + 二级收起）**
   - [ThreadSidebar.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/sidebar/ThreadSidebar.tsx) 左侧栏菜单保持 **`Bots`** 文案不变；角标升级为优先提示“待我介入（审核中/已阻塞）提醒或未读消息”；
   - [App.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/App.tsx) 在 `mainView === "bots"` 时挂载 `BotsHubView`，由 [view-store.ts](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/bots/view-store.ts) 新增 `surface: "board" | "bots"`（默认 `"board"`，配套持久化迁移与可回退到旧 `BotsWorkspace` 的前端开关）控制：
     - **一级页面（默认）**：全局任务看板 `TaskBoardWorkspace`（可查看 `全部活跃 / 运行中 / 待我介入`、`无项目` 及全部项目的任务）；
     - **二级页面**：现有 [BotsWorkspace.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/bots/BotsWorkspace.tsx)（收起为二级页，用于 Bot 配置、普通聊天与下钻查看执行对话，左上角固定提供 `← 返回任务看板` 按钮）。
2. **入口 B：`项目模式` 项目详情页（浏览器风格双 Tab 原位内嵌任务看板 + 直达项目对话）**
   - 在 [HarnessBoardView.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/harness-board/HarnessBoardView.tsx#L5863-L5874) 的项目详情页，将原有单块「特性列表」改造为**类似浏览器的 Tab 页签容器**，并在顶栏提供 **「与项目 Bot 对话」** 快捷入口（与 Bots 概览页一致，两个项目入口都能直达本项目主会话）：
     - **Tab 1：`特性列表 (N)`**：保留原有特性列表、阶段流与（M3 开放）批量导入动作；
     - **Tab 2：`任务看板 (M)`**：直接挂载与 `Bots` 页面**完全相同的 `<ProjectTaskBoard projectId />` 可复用组件**，原位支持 6 列看板、搜索/筛选、新建任务、（M3）从 Feature 批量导入、以及点击卡片滑出右侧 `TaskDetailDrawer` 完成启动/验收/标记完成/取消，**无需跳出项目模式**。
   - **项目创建/编辑弹窗一步完成 Bot 与招乎绑定**：在「新建项目」弹窗、「编辑项目」弹窗与 Bots 项目「概览」嵌入同一 **`<ProjectBotBindingSection />`**（M1 开放负责 Bot 选择；M4 同步在三处一步开放选择/复用现有 `BotImChannelDialog` 绑定该 Bot 的招乎私聊或群聊，新建项目保存时一次性落盘）。
3. **跨视图跳转、返回原处与路由隔离原则**
   - 在项目模式「特性列表」点击「查看看板任务」时，**原位切到当前项目详情页的 `任务看板` Tab** 并自动展开该任务抽屉；
   - 从项目详情页下钻「查看执行对话」或「与项目 Bot 对话」进入二级 `BotsWorkspace` 时，记录返回栈上下文（来源入口、原项目、原 Tab、筛选条件、原展开卡片），点击 `← 返回` 精准回到原处；
   - 点击未读聊天通知直达对应会话原消息，点击任务待介入通知直达 `Bots` 一级看板对应项目并展开任务抽屉；
   - [view-store.ts](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/bots/view-store.ts#L33) 在同一 Bot 服务多个项目时，按 `(projectId)` 独立记录项目主会话与选中上下文，不与单 Bot 普通私聊互相覆盖；
   - 所有可复用业务组件（`<ProjectTaskBoard />`、`<ProjectBotBindingSection />`）**只依赖 `projectId` 与外部注入的导航回调**，解耦顶级菜单路由。

### 5.2 一级任务看板布局（参考 Multica 样式）

```text
+-------------------------+------------------------------------------------------------------+
| 工作                    |  🤖 项目名 ∨       [概览]   [任务 7]           [筛选] [+导入] [+新建] |
|                         +------------------------------------------------------------------+
| ◯ 全部活跃          8   |  待办 4      + |  进行中 2       |  审核中 1       |  已阻塞 1 ...  |
| 🤖 运行中           1   | +------------+ | +-------------+ | +-------------+ | +------------+ |
| 🔔 待我介入         2   | | CMB-4      | | | CMB-1       | | | CMB-3       | | | CMB-2      | |
|                         | | 补齐测试   | | | 发起立项    | | | 需求澄清    | | | 联调环境   | |
| 项目                +   | | [Mika] 4天 | | | [Mika] 2天  | | | [Mika] 1天  | | | [Mika] 3时 | |
| 📁 无项目           3   | +------------+ | +-------------+ | +-------------+ | +------------+ |
| 🤖 AI 协作交付      7   |                                                                  |
|   ◯ 盘点当前仓库...     |   （向右横向滚动完整呈现 6 列：                                    |
|   ◐ 发起立项审批        |     待办 → 进行中 → 审核中 → 已阻塞 → 已完成 → 已取消）           |
|   ● 需求澄清            |                                                                  |
|   ... (最多展开前 5 条) |   [点击任意卡片 → 右侧滑出任务详情抽屉；按需下钻「查看执行对话」]  |
|   ⌄ 加载更多 2          |                                                                  |
| ----------------------- |                                                                  |
| 💬 Bot 会话与管理   ›   |                                                                  |
+-------------------------+------------------------------------------------------------------+
```

#### 1. 左侧导航栏
- **顶部全局视图**：
  - `全部活跃`：跨项目全部活跃任务（含活跃总数）；
  - `运行中`：严格按活动任务集合实时聚合的 `execution.phase === "running"` 任务（不含轮内等待人工任务，不逐行扫描全量历史）；
  - `待我介入`：汇总全部**确实需要用户本人处理**的卡片（`审核中 (in_review)` + `已阻塞 (blocked)` + `进行中` 里存在 `pendingApprovalRequestId` 待批准本机操作的卡片 + 关联 Feature 存在待处理门禁/问题的卡片）；**不含**停留在 `进行中` 的外部自然等待（`waiting_external`）卡片。
- **「项目」分组**：
  - `无项目`：承接所有 `projectId = null` 的普通 Bot 任务；
  - 项目列表：读取项目模式活跃项目（已归档项目默认收起到折叠区，不自动修改或停止其中的任务），每行显示活跃任务数，并**支持展开/折叠预览前 5 条任务**（带状态圆点图标，超出显示 `加载更多 N`，点击任务直接定位并打开详情抽屉）；分组标题旁提供 `+` 快捷复用项目创建弹窗。
- **底部二级入口**：固定展示 **`Bot 会话与管理`**（带未读红点），点击切入二级 `BotsWorkspace`。

#### 2. 右侧主区域（一期精简 2 Tab，不设「活动」Tab）
- **选中具体项目时**：顶部仅提供 **`概览`** 与 **`任务 N`**（默认）两个 Tab：
  - **`概览`**：复用同一个 **`<ProjectBotBindingSection />`** 组件呈现项目负责 Bot 与（M4 开放）招乎私聊/群聊绑定、项目基础统计，以及 **「与项目 Bot 对话」** 快捷按钮（任务截止视图留至二期）；
  - **`任务 N`**：直接挂载可复用组件 **`<ProjectTaskBoard />`**，严格按第 3 章顺序横向展示 6 列（未绑 Bot 时展示一键选 Bot 空态引导）；顶栏提供关键词搜索、**一键「隐藏聊天交办」筛选**、（M3）`+ 从项目 Feature 导入` 与 `+ 新建任务`（极简建卡表单：标题、目标说明、无项目时选负责 Bot，不放技能/DDL/结单策略下拉框）；「进行中」列底部自动折叠收纳 **超过 7 天无活动的 `聊天交办`** 卡片并提供一键批量「标记完成」。
- **选中「无项目」或顶部全局视图时**：不显示 `概览` Tab，直接展示任务看板。
- **任务卡片信息密度（优先展示「等谁 / 下一步 / 何时再查」）**：
  - 任务编号（动态计算的 `CMB-12` / `TASK-5`）+ 标题；
  - 核心状态副行：优先清晰展示**“等谁 / 下一步 / 最近核查进展”**（如 `正在处理中…`、`等待外部：财务审批 · 明天 09:00 核查`、`待你验收`、`需要你回答问题`）；按需叠加轻量角标：**三类任务来源角标（`聊天交办` / `手动创建` / `特性卡`）**、**「待你批准操作」**（本机审批，留在「进行中」不跳列）、关联 Feature 独立阶段/门禁徽章、已暂停/人工接管中角标；
  - 底部：负责 Bot 头像与名称（执行者信息，带实时运行动效点）+ 相对更新时间。

#### 3. 右侧任务详情抽屉与下钻机制
- **点击卡片不跳页**：右侧滑出任务详情抽屉，覆盖全部高频操作：
  - 顶部状态徽章 + 主动作区（`待办` →「交给 Bot 启动」；`进行中` 若有 `pendingApprovalRequestId` 提示前往审批，空闲时 →「标记完成 / 暂停或停止」；`审核中` →「验收通过 / 打回返工」；`已阻塞` → 对应「回答或确认 / 接管浏览器 / 重新核查 / 重试」；非终态 →「取消任务」；`已完成` →「重新打开」）；
  - 基础配置区（按第 3.3 节展示：`待办` 态可编辑标题、目标说明，运行后支持修改标题、补充说明，M2 随时增改定时计划，M4 且项目绑了招乎时展示「同步进展到招乎」开关默认开启）；
  - 关联 Feature 区块（M3：独立展示实时阶段、托管状态、独立门禁操作与一键跳转项目模式）；
  - 进展与成果区块：平时简洁展示已交付成果（`resultConclusion` + 附件追溯）；仅当存在巡检记录（`lastCheck`）时附带展示最近核查时间与一句话进展，绝不污染交付成果。
- **按需下钻二级会话**：抽屉顶部提供 **「查看执行对话」** 按钮——**`待办` 草稿未启动前（`threadInitialized === false`）置灰并提示「启动后可查看执行对话」**；已启动任务点击切入二级 `BotsWorkspace` 并精准定位到 `work.threadId`（左上角 `← 返回` 无损回到原入口、原项目、原 Tab 与原卡片）。

### 5.3 后端有界聚合查询、性能索引与前端改造清单

| 模块 | 文件路径 | 核心改动 |
| --- | --- | --- |
| 看板有界聚合服务、索引与 IPC | 新建 `src/main/bots/task-board-service.ts`、[src/main/ipc/bots.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/ipc/bots.ts)、preload | 建立复合索引 `bot_work_items(project_id, board_status, updated_at DESC)` 与 `(board_status, updated_at DESC)`；列表仅返回有界摘要（活跃列 50 条 + 终态列 30 条分页，支持 `hideChatOrigin` 过滤与 `batchComplete` 批量标记完成）；全局「运行中」与本机审批角标直接从 Host 内存活动集合 O(active) 聚合（**绝不逐行扫描全量 runtime**），动态拼装 `taskKey`；完整详情与 Feature/历史按抽屉打开时按需读取 |
| 视图路由状态与回滚开关 | [src/renderer/src/components/bots/view-store.ts](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/bots/view-store.ts)、[src/renderer/src/App.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/App.tsx) | `view-store` 新增带版本号的持久化迁移（`surface: "board" \| "bots"`、`hideChatOrigin`、按 `projectId` 隔离项目上下文、返回栈记录）及可回退旧 `BotsWorkspace` 的保护开关；`App.tsx` 在 `mainView === "bots"` 渲染 `BotsHubView` |
| 可复用核心组件 | 新建 `src/renderer/src/components/task-board/*`（注意：不碰普通聊天页的 `components/kanban/`） | 抽离无壳业务组件 **`ProjectTaskBoard`**（含工具栏 + 6 列 `TaskKanbanColumns` + 超 7 天聊天卡折叠批量完成 + `TaskCard` + 极简 `TaskCreateDialog` + `TaskDetailDrawer` + M3 `FeatureBatchImportDialog`）、**`ProjectBotBindingSection`**（M1 选 Bot，M4 一步开放绑招乎私聊/群聊），全部按 `projectId` + 注入回调驱动 |
| Bots 入口外壳 | `BotsHubView`、`TaskBoardSidebar`、`ProjectOverviewTab`、[BotsWorkspace.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/bots/BotsWorkspace.tsx) | `BotsHubView` 组合左侧导航（含项目展开前 5 条）+ 右侧 `ProjectOverviewTab` / `ProjectTaskBoard`；二级 `BotsWorkspace` 顶部新增 `← 返回` 面包屑（按返回栈精准回原入口），IM 渠道列表展示只读项目归属徽章 |
| 项目模式原位集成 | [HarnessBoardView.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/harness-board/HarnessBoardView.tsx)、[FeatureBotLinkButton.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/harness-board/FeatureBotLinkButton.tsx) | 项目详情页将「特性列表」升级为浏览器风格双 Tab（`特性列表` / `任务看板`，原位挂载 `ProjectTaskBoard`）并增加「与项目 Bot 对话」入口；「新建/编辑项目」弹窗嵌入 `ProjectBotBindingSection`（M1 选 Bot，M4 一步开放绑招乎私聊/群聊） |

### 5.4 第 5 章验收标准（M1 独立验收，剥离 M3/M4 前向依赖）

| 编号 | 验收场景 | 预期可检验结果 |
| --- | --- | --- |
| U01 | 一级入口与二级收起及无损返回 | 点击左侧栏 `Bots` 默认进入全局任务看板；点左下角「Bot 会话与管理」进入原 `BotsWorkspace`，无论从 `Bots` 还是从 `项目模式` 下钻查看执行对话/项目对话，点 `← 返回` 均精准回到原入口、原项目、原 Tab 与筛选态。 |
| U02 | 左侧项目切换、精确「运行中 / 待我介入」与有界查询基线 | 左侧切换 `全部活跃 / 运行中 / 待我介入 / 无项目 / 各项目`（含「已归档/已删除历史」折叠查看）；`运行中` 严格从活动任务集合聚合；`待我介入` 不含 `waiting_external`；每个项目展开前 5 条预览；在 **200 张活跃卡 + 200 张已完成卡** 压测样本下，首屏仅发 1 次有界查询（活跃列首屏 50 条 + 翻页、`done/cancelled` 每页 30 条），0 次全表 runtime 逐行扫描。 |
| U03 | 双入口复用同一看板与项目模式浏览器双 Tab | `Bots` 项目页显示 `概览` 与 `任务 N`；`项目模式` 项目详情页以浏览器风格 Tab 提供 `特性列表` 与 `任务看板` 并提供「与项目 Bot 对话」；两边挂载同一 `<ProjectTaskBoard />`，6 列展示、建卡与抽屉交互完全一致、数据实时同源。 |
| U04 | M1 桌面抽屉闭环、草稿防护与配置同源 | 抽屉支持启动、`in_progress` 手动标记完成、验收通过、打回返工、轮内回答/接管、取消、重开及按三级矩阵编辑字段；未启动 `todo` 草稿禁用「查看执行对话」；「新建/编辑项目」与 `Bots → 概览` 通过同一 `<ProjectBotBindingSection />` 同步负责 Bot 配置。 |
| U05 | 通知精准直达与多项目上下文隔离 | 点击未读聊天通知跳原消息、点击任务待介入通知直达看板对应项目并展开抽屉；同一 Bot 服务项目 A 与项目 B 时，切换项目会话与任务上下文互不串扰。 |

> **本章明确后置项**：项目级全局「活动」Tab（待看板骨架稳定后再按需补充）。

## 6. 定时唤醒（人 / Bot 均可配置）

本章是**对通用 Bot 任务系统（`BotWorkItem` + `BotSchedule`）的通用能力扩展**（同时适用于项目下任务与「无项目」普通任务），明确人类定时计划与 Bot 自主预约下一次检查的边界、GMT+8 调度换算与休眠合并策略（任务截止时间 DDL 与自动阶梯唤醒已规划至二期）。

### 6.1 与现有「例行任务 / 观察」的共存边界及 GMT+8 调度规则

- **存量调度形态共存边界**（[contracts.ts#L391-L418](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/contracts.ts#L391-L418)）：
  - **现有 `workMonitor`（静默/变更观察）、`fixedReminder`（固定提醒）、`dedicatedWork`（独立例行）** 继续完整保留原有行为与测试契约（[work-schedules.test.ts#L405](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/work-schedules.test.ts#L405) 不受破坏）；
  - **本期 `taskWakeup`** 作用于看板任务定时唤醒（`check_in` 每次到期路由至该任务卡的 `work.threadId`）；任务进入 `done / cancelled` 时同事务停用该 `workId` 名下所有未执行唤醒；旧 `bot_schedule` 带顶层 `workId` 禁止绕过看板门禁。
- **底层索引、GMT+8 周期计算与离线合并**：
  - 复用 `bot_schedules` 表与 `resumeSchedules / fireSchedule` 引擎，增加 `work_id` 索引支持按任务常数时间批量停用与唯一 `bot_followup` 槽位约束；
  - **显式 GMT+8 计算**：针对 `taskWakeup` 的 `daily / weekdays / weekly` 周期计算显式按 **GMT+8** 换算（修复 [storage.ts#L2793-L2825](file:///Users/sixinjian/CmbCoworkAgent/src/main/storage.ts#L2793-L2825) 在非东八区本机错点触发的问题，且不迁移历史基础时间列），单次时间统一转换并校验合法时区；
  - **休眠/离线合并与手动补查**：休眠跨越多次周期唤醒时合并为 **1 次最新核查**；用户在抽屉随时可点「立即检查」手动触发核查（一期砍掉复杂的 5 分钟错过状态机与内存顺延队列，保持调度简洁稳定）。

### 6.2 两类唤醒意图分离与「人类计划 vs Bot 自主跟进」控制边界（一期极简版）

1. **明确分离两种核心意图（砍掉一期「到点自动启动待办」「每次回报开关」「专门已错过状态」，DDL + 前3天/1天/6小时阶梯唤醒挪入二期）**：
   - **`remind_only`（仅提醒我）**：沿用固定提醒语义，到点仅弹桌面通知与看板高亮，**不启动模型、不消耗 token、不改变状态**；
   - **`check_in`（定时唤醒检查）**：用于 `in_progress` 任务（含 `waiting_external`），到点唤醒该任务的执行子会话 `work.threadId` 检查进展并刷新 `lastCheck`（通过**本轮追加的 User Message** 给出“本轮只查进展并汇报、不擅自修改或提交”的巡检指令，**严禁改写 System Prompt 或动态裁剪工具列表以保护前缀缓存**；敏感本机命令仍由现有本机审批把关）。
2. **「人类计划 vs Bot 自主跟进」权限边界**：
   - **人类设置 (`createdBy: "user"`)**：支持 `remind_only` / `check_in`（`once / daily / weekdays / weekly / interval`，显式按 **GMT+8** 换算）；**Bot 严禁修改或删除人类计划**；
   - **Bot 自主预约 (`createdBy: "bot"`)**：子会话**固定注册且始终可用** `bot_work_set_followup(runAt, reason)`（无开关增删，保护前缀缓存），仅限单次检查预约（最多 1 条、`runAt >= now + 5 分钟`），校验 `work.followupEpoch === task.claimedFollowupEpoch` 与 `board_epoch` 一致；用户在抽屉取消或改期 Bot 预约时递增 `followup_epoch`，在途旧轮次无法覆盖用户决定。
3. **旧执行例行防绕过门禁**：禁止主会话 `bot_schedule` 带顶层 `workId` 的旧执行例行指向看板托管任务（或统一走 §6.3 状态门禁），防止在 `in_review / blocked` 时被旧调度绕过拉起。
4. **唤醒上下文传入规范（护前缀缓存）**：触发元数据（计划/实际时间 GMT+8、原因 `reason`）、上次核查摘要 `lastCheck` 与巡检只读指令**全部拼装在本次派发的 `User Message` 中**，严禁写入 `extraSystemPrompt`。

*(注：任务截止时间 `dueAt`、DDL 前 3 天 / 前 1 天 / 前 6 小时自动阶梯唤醒、以及项目「概览」分组任务截止视图均已规划至**二期**，详见第 10.3 节。)*

### 6.3 任务唤醒触发后的实际执行闭环

定时唤醒到达触发时间点后，按 **「准入门禁 → 上下文装配 → 子会话核查 → 结算落点与通知」** 四步确定性推进：

#### 1. 触发前准入门禁（先判业务态，不覆盖待验收/阻塞卡）
- **`done / cancelled`**：直接作废/跳过全部唤醒，不启动子会话、不消耗 token。
- **`mode === "remind_only"`**：只要非终态（**即使已 `dispatchStopped` 暂停派发或处于 `in_review / blocked`**）均直接发送桌面纯提醒，不启模型、不改状态列。
- **`dispatchStopped`（已暂停自动派发）**：跳过 `check_in` 模型执行唤醒。
- **`todo / in_review / blocked`**：**直接跳过 `check_in`**，绝不拉起子会话空跑或覆写待验收状态。
- **检查负责 Bot 可用性**：仅当上述门禁确认应执行 `check_in` 时检查——Bot 不可用统一落 `blocked (business)`。
- **`in_progress`（含 `waiting_external`）+ `mode === "check_in"`（校验通过）**：空闲时正式放行，创建 `origin.kind = "schedule"` 的 `BotTask`（固化 `claimedBoardEpoch` 与 `claimedFollowupEpoch`）派发到 `work.threadId`。

#### 2. 通过本轮追加 `User Message` 传入唤醒上下文（护前缀缓存，严禁写入 System Prompt）
- **触发元数据**：唤醒来源、计划时间、实际触发时间（GMT+8）及本次跟进目的 `reason`；
- **任务最新事实快照**：上次 `lastCheck` 与 `lastSuccessAt`、关联 Feature 实时摘要；
- **巡检核实指令**：明确要求基于实时工具核查进展并汇报、不擅自修改或提交，不得把上次快照伪装为本次结果。

#### 3. 执行结束后的确定性落点与通知规则（与第 8.3 节推送边界一致）
| 本轮核查结果 | 状态流转与调度动作 | 通知行为（常规默认静默不刷屏） |
| --- | --- | --- |
| **A. 常规无变化 / 有阶段进展 / 等待外部自然推进（`waiting_external`）** | 保持 **`in_progress`**，更新独立 **`lastCheck`**（绝不污染 `resultConclusion`）；子会话可调 `bot_work_set_followup` 预约 1 条下次单次检查 | **默认静默**（仅刷新卡片“上次核查时间 / 进展摘要 / 下次核查”） |
| **B. 产出阶段/最终待验收成果** | 流转至 `in_review (delivery)` | 推桌面「待我介入」；项目绑了招乎且开启「同步进展到招乎」时发 1 条待验收提醒 |
| **C. 调用 `request_user_input` 或遇到登录失效 / 查询失败 / 需介入阻塞** | 写入 `blockedInfo` 并流转至 `blocked`（查询失败保留 `lastCheck.lastSuccessAt`；待答问题永不自动过期） | 推桌面「待我介入」；项目绑了招乎且开启「同步进展到招乎」时同步发问题卡或简短提醒 |
| **D. 达成最终完成（人工验收通过或二期确定性自动结单）** | 落 **`done`** 并停用剩余未执行唤醒 | 推桌面通知；项目绑了招乎且开启「同步进展到招乎」时推送简短完成结论摘要 |

### 6.4 底层数据与源码改造清单

| 模块 | 文件路径 | 核心改动 |
| --- | --- | --- |
| 调度契约与解析器扩展 | [src/shared/bots/contracts.ts](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/contracts.ts)、[src/shared/bots/validation.ts](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/validation.ts) | 频率枚举与 `parseSchedule` 补充支持 **`weekdays`（工作日）**；`BotSchedule` 新增可选字段 `taskWakeup?: { createdBy: "user" \| "bot"; mode: "remind_only" \| "check_in"; kind: "once" \| "periodic" \| "bot_followup"; reason?: string }` |
| 存储、索引与 GMT+8 计算 | [src/shared/bots/work.ts](file:///Users/sixinjian/CmbCoworkAgent/src/shared/bots/work.ts)、[src/main/bots/store.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/store.ts)、[src/main/storage.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/storage.ts) | `bot_work_items` 使用 `followup_epoch`、`bot_tasks` 增加 `claimed_followup_epoch`；`bot_schedules` 增加 `work_id` 索引；新增显式 GMT+8 的 `taskWakeup` 周期计算（含 `weekdays` 周五→下周一，不破坏旧周期） |
| 唤醒触发与门禁 | [src/main/bots/host.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/host.ts)、[src/main/bots/runtime-adapter.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/runtime-adapter.ts) | `fireSchedule` 落实状态门禁、禁止旧 `bot_schedule(workId)` 绕过门禁、离线周期合并为 1 次、唤醒上下文通过追加 `User Message` 传入（不改 `prompt.ts` System Prompt 护前缀缓存）并固化 `claimedBoardEpoch / claimedFollowupEpoch` |
| Bot 自主 follow-up 工具 | [src/main/bots/work-tools.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/work-tools.ts)、[src/main/bots/tools.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/tools.ts) | 任务子会话**固定注册且始终可用** `bot_work_set_followup(runAt, reason)`：校验 **`work.followupEpoch === task.claimedFollowupEpoch`**（防止覆盖用户在途取消或改期）、`board_epoch` 一致、单次时间 **`runAt >= now + 5 分钟`**、仅覆写唯一 `bot_followup` 槽位、严禁碰触 `createdBy: "user"` 安排 |
| 前端抽屉配置 | `TaskDetailDrawer` | M2 在任务详情抽屉随时可增/改/删「我的定时计划」（选 `仅提醒我 / 定时唤醒检查` 与频率/时间）以及查看/修改/取消「🤖 Bot 预约的下一次检查」 |

### 6.5 第 6 章验收标准（M2 独立验收）

| 编号 | 验收场景 | 预期可检验结果 |
| --- | --- | --- |
| T01 | 两类唤醒意图分离与状态门禁 | `remind_only` 到点只发桌面提醒不启模型（`dispatchStopped` 时仍发）；`in_review / blocked / todo` 遇 `check_in` 跳过不覆写；旧 `bot_schedule(workId)` 无法绕过看板门禁；`in_progress` 遇 Bot 不可用落 `blocked(business)`。 |
| T02 | Bot 自主 follow-up 与 `followup_epoch` 防覆盖 | `bot_work_set_followup` 固定注册始终可用；用户在抽屉取消或改期 Bot 预约时递增 `followup_epoch`，在途旧轮次写回被拒绝不覆盖用户决定；单次时间 `< now + 5min` 被拒绝；Bot 无法修改人类计划。 |
| T03 | 前缀缓存稳定与常规静默通知 | `check_in` 唤醒上下文全部在追加 `User Message` 中传入，不修改 System Prompt 或工具定义；`waiting_external / unchanged` 默认静默不弹窗；查询失败保留 `lastSuccessAt` 转 `blocked(execution_failed)`。 |
| T04 | 工作日 `weekdays` 与非东八区 GMT+8 校验 | 从抽屉保存或修改 `weekdays` 经 `parseSchedule` 到周五之后下一触发点，在非东八区系统时区下按北京时间周一精确触发，且不破坏现有 `work-schedules.test.ts`。 |
| T05 | 终态自动停用与休眠周期合并 | 任务进入 `已完成` 或 `已取消` 后，人类与 Bot 设置的所有未执行唤醒立即失效；休眠跨越多次周期唤醒合并为 1 次最新核查。 |

## 7. 持久化人工交互、安全边界与浏览器回归口径

本章确立跨执行轮次的人工交互持久化机制、守住内网写操作安全底线的群卡片隔离开关、浏览器异常与登录态边界，以及“外网开发能力 + 内网端到端验收”的交付分工。

### 7.1 复用并持久化升级 `request_user_input`（对已有模式零侵入、不新增 `kind` 入参）

1. **工具入参零改动，彻底隔离对话模式与项目模式**
   - **不修改**现有 `request_user_input` 的工具定义与入参 Schema（[user-input-tool.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/agent/tools/user-input-tool.ts)），**不要求模型传入 `kind` 参数**，确保已有对话模式、项目模式的交互链路零变更、零回归风险；
   - 仅在 **Bot 任务执行子会话（`task.workId`）的宿主拦截层**（[runtime-adapter.ts](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/runtime-adapter.ts)）挂载持久化与看板联动；
   - **统一状态语义**：子会话调用 `request_user_input` 一律进入 **`已阻塞 (blocked, blockedInfo.kind = "user_input")`**；**`审核中 (in_review)`** 聚焦在纯粹的交付成果验收（`delivery`）；本机操作审批（复用现有 `tool-orchestrator.ts`）留在 `in_progress` 以实时角标呈现并计入「待我介入」；关联 Feature 门禁以独立徽章展示、不覆写任务主列；左侧「待我介入」聚合 `审核中 + 已阻塞 + 待批准本机操作 + 关联 Feature 待处理门禁`。
2. **复用现有本机审批与浏览器人工接管（一期精简策略，去掉整卡只读澄清卡与 24h 自动过期）**
   - **一期优先跑顺核心协同**：暂不过度区分招乎渠道与桌面的权限；取消 `allowGroupInput` 整卡只读与新建第二张执行卡的繁琐流程，统一由任务卡唯一开关 **「同步进展到招乎」（`syncToGroup`，默认一律 `true`）** 控制：`true` 时 `request_user_input` 在桌面抽屉与已绑定项目招乎（私聊或群聊）双端同步发出，任一端回答后另一端自动锁定，**同一张任务卡直接继续执行**；仅用户手动关闭时，提问与提醒才只留在桌面抽屉；
   - **复用现有常规卡点（不新增拦截规则）**：终端命令/文件修改走 App 原有的 `tool-orchestrator.ts` 本机操作审批（卡片留 `in_progress` 亮角标）；内网登录/验证码或任务说明中要求由本人确认提交的步骤，由模型调用现有的 `bot_request_browser_help` 触发浏览器人工接管（卡片进 `blocked(browser)`，归还后回正 `in_progress`）。
3. **跨轮次持久化挂起状态机与单事务原子续跑（永不自动过期，取消 24h 过期扫描）**
   - 新增持久化表 `bot_work_user_inputs`（`request_id, work_id, task_id, expected_board_epoch, binding_id, payload_json, state, response_json, created_at, resolved_at`），明确定义 4 态生命周期：
     - **`pending → answered_pending_resume → resumed | revoked`**（不做 24h 自动过期，所有待答问题统一等待用户回答或任务终态撤销）；
   - **提交时强制现查与单事务原子续跑（含跨轮续跑上下文补齐）**：
     - 每次提交答案前现查数据库：校验任务未处于 `done / cancelled`、请求仍为 `pending`、若来自招乎通道还须校验 `binding_id` 与当前项目主绑定一致且未解绑/换绑；
     - **桌面跨重启提交**：桌面抽屉走 DB-backed `bot_work_user_inputs` 专用接口提交——未重启（轮内等待）直接 resolve 原 `await` 并回正 `in_progress`（不推 `board_epoch`）；已重启（跨轮挂起）先原子落库 `answered_pending_resume`，再在**同一个 SQLite 事务内**完成「复核非终态与 `work.board_epoch === expected_board_epoch` → 递增 `board_epoch` → 以固定确定性 `requestId = "work-input-resume-" + requestId` 幂等入队续跑 `BotTask`（补齐原被中断 `request_user_input` 工具调用的合成结果，并将结构化用户作答作为新一轮用户输入注入）→ 置 `resumed`」；若保存答案后尚未进入续跑事务就崩溃，启动恢复运行同一单事务；
     - **重启前招乎旧卡处理**：因 [remote-user-input-service.ts#L415](file:///Users/sixinjian/CmbCoworkAgent/src/main/services/im/remote-user-input-service.ts#L415) 依赖内存会话，App 重启后重启前发出的招乎旧卡明确失效并提示「应用已重启，请在桌面看板处理」；未重启时双端任一提交立即锁定并关闭另一端；
     - **精确撤销边界**：任务取消 / 完成 / 删除 → 同事务将该项目任务下所有 `pending` 与 `answered_pending_resume` 置 `revoked`；项目换绑 / 解绑招乎通道 → 仅作废旧通道待发消息与旧通道交互卡回调，**绝不误杀桌面待答或已保存答案**。

### 7.2 浏览器提交异常、只读查询规范与内网登录态边界

1. **提交超时与只读查询红线（浏览器专项超时/重启恢复后置至二期）**
   - 外部只读查询严格区分「查询失败 / 未查到记录 / 确认尚未发起 / 审批中 / 已通过」，查询失败时保留 `lastCheck.lastSuccessAt` 并转入 `blocked (execution_failed)`；
   - 浏览器写提交超时/断连专项进入 `blocked (outcome_unknown)` 与接管期间重启投影 `blocked (browser_session_lost)` + 一键「重新核查」已明确后置至二期（见第 10.3 节），一期沿用既有重启中断与多任务会话隔离基线。
2. **内网登录态复用与多任务会话隔离（M4 保留）**
   - 现有 `BotBrowserService`（[local-service.ts#L79](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/local-service.ts#L79)、[electron-browser-engine.ts#L232](file:///Users/sixinjian/CmbCoworkAgent/src/main/bots/electron-browser-engine.ts#L232)）基于单一持久化 Profile（`bots/browser-profile`）共享 Cookie/登录态，并按 `work-<workId>--<botId>` 通过 `OwnedPage` 隔离页面与 Tab，确保多任务并发或交替使用浏览器时会话互不串台；
   - **已知平台边界**：复用 Profile 不能自动证明所有企业内网免重登或账号/租户不会切换；若遇“单会话互踢”系统，按现有人工接管链路处理。

### 7.3 外网建设与内网验收分工

- **外网开发交付**：通过本地模拟渠道与模拟内网夹具，重点验证恢复断点（保存答案后立刻重启、取消/换群后迟到群卡回调）、防重幂等、权限隔离与超时中止。
- **内网与真实网关分项验收**：
  - 真实内网分别验收：① 本机复用既有浏览器会话；② 业务页面实际识别到的账号与项目无误；③ 只读查询立项审批与经桌面确认提交后获得唯一业务回执；
  - 真实招乎网关验证：群单绑定唯一性、交互卡片回调、过期、解绑换群、断线重连后的投递。

### 7.4 第 7 章验收标准（M4 独立验收）

| 编号 | 验收场景 | 预期可检验结果 |
| --- | --- | --- |
| B01 | 跨重启持久化交互、断点恢复与双端防重 | ① 开启「同步进展到招乎」（默认）时桌面 + 招乎双端发卡，任一端答完另一端锁定，同一张任务卡直接继续跑；② 关闭开关时仅桌面抽屉弹卡；③ 桌面提交跨重启可单事务原子续跑（含“保存答案后立刻重启”断点恢复），重启前旧招乎卡、任务取消后或换绑后的迟到回调一律被明确拒绝。 |
| B02 | 待答问题永不过期与换绑不误杀桌面答案 | 无论前台还是后台定时触发的 `request_user_input` 均永不自动过期；换绑或解绑招乎通道仅失效旧通道回调，绝不撤销桌面待答或已保存答案。 |
| B03 | *（已移至二期）* 提交超时不重放与接管重启恢复 | 后置至二期验收：浏览器提交超时落 `blocked (outcome_unknown)`；接管重启落 `blocked (browser_session_lost)` +「重新核查」。 |
| B04 | 多任务共用浏览器会话隔离与内网登录态分项验证 | 模拟环境验证多任务共用 Profile 时按 `botWorkBrowserScope` 实现页签/作用域隔离互不干扰；内网实测分别核验“复用会话”“页面实际账号与项目”“提交唯一回执”。 |

## 8. 招乎通道协同（群聊直连与换绑 / 私聊订阅复用）与通知边界

本章确立招乎 IM 侧与协作空间任务看板的协同边界：一期优先把核心功能跑顺，**支持项目在创建/编辑时一步配置招乎专属群（绑定到 Bot 实体 `(space_id, bot_id)`）或开启招乎私聊订阅复用（归属 Bot 模板 `botId`）**。

### 8.1 分层绑定模型与无损换绑群聊（0 网关改造、随 M4 开放）

- **一期 UI 规则与统一复用入口**：通过可复用组件 `<ProjectBotBindingSection />`，在 **「新建项目」弹窗、「编辑项目」弹窗、Bots 项目「概览」** 三处，选完负责 Bot 后可一步配置（随 M4 路由开放）：
  - **招乎群聊（`channel_type = 'group'`）**：复用 [BotImChannelDialog.tsx](file:///Users/sixinjian/CmbCoworkAgent/src/renderer/src/components/bots/BotImChannelDialog.tsx)，项目入口锁定「从空白独立接入当前空间主线程（泛化 `connect_current` 到 `bot-space-<hash>`）」，不展示普通私聊带入与劫持 `bot.threadId`；绑定后支持 App 内 `ImGroupComposer` 直接往群发言及**无损换绑新群**（保留空间记忆与看板任务，用历史水位线隔离旧群聊天流水）。
  - **招乎私聊（`channel_type = 'dm'`）**：复用 `botId` 模板已连接的招乎个人私聊（如未连则引导连接一次）；开启后空间推送带 `[项目名]` 前缀的任务里程碑卡片与快捷回复，不抢占该 Bot 模板的普通私聊对话。
- **底层桥接、唯一约束与解绑作废（0 网关改造）**：
  - 本地表 `space_im_channels(space_id, bot_id, channel_type, binding_id, conversation_key, sync_enabled, label, created_at, updated_at)` 以 `(space_id, bot_id, channel_type)` 为主键（允许同一项目同时绑定专属招乎群与开启本人私聊订阅）；`binding_id` 仅对 `channel_type = 'group'` 施加部分唯一索引（群绑定独占 `binding_id`），`channel_type = 'dm'` 允许同一 Bot 模板下的多个 Space 各自订阅同一个本人私聊绑定（互不干扰，按 `(space_id, bot_id, channel_type)` 独立开关与撤销推送）；
  - 同一 `conversation_key` 严禁跨两个不同 `space_id`，但**允许同 `space_id` 内多个 Bot 实体通过各自短码接入同一招乎群**（为二期单空间多 Bot 同群协作预留）；
  - `pending → active` 激活时复核空间存在、Bot 模板一致、无跨空间群冲突；解绑或换绑不删除空间任务历史，但**立即撤销旧通道待发主动消息并将旧通道 `pending` 卡片置失效**。

### 8.2 招乎内交互与定位（贴合 `bot-channel-v1` 协议，与桌面空间主会话一致）

1. **物理平台约束与入站路径**：依据 `bot-channel-v1` 协议，入站包含交互卡片回调（带 `requestId`）与私聊 / 群内 `@Bot` 文本消息。
2. **群聊与私聊的清晰交互分流**：
   - **空间专属招乎群 `@Bot`**：直接接入该空间的 `bot-space-<hash>` 主线程，与桌面空间主会话执行意图完全统一——问进展/查项目知识库就地回复；要求新建/交办任务生成 `taskOriginKind = "chat"` 的空间任务，由主 Bot 自主决定落 `todo` 或直接启动 `in_progress`；按 `taskKey`（如 `CMB-12`）或历史任务名在当前 `space_id` 范围内精准定位。
   - **Bot 模板招乎私聊（DM）**：交互卡片回调按 `workId` 精准路由回对应空间任务；普通自由打字遵循第 2.1 节权限矩阵（可按名称只读查项目概况，禁止绕过空间直接写项目）。

### 8.3 主动推送招乎的防刷屏边界（唯一开关「同步进展到招乎」，默认一律开启）

- **唯一任务卡开关 `syncToGroup`（UI 文案：「同步进展到招乎」）**：仅当空间配置了专属招乎群或开启了招乎私聊订阅时显示，**默认一律开启 (`true`)**；
  - **开启（默认）**：`request_user_input` 在桌面抽屉与已配置招乎通道同步发出（任一端答完另一端锁定，原卡继续跑）；仅对以下 **4 类关键节点** 通过幂等记录发 1 条简洁摘要（防刷屏、重启不重推）：
    1. 任务进入 `已阻塞`（含提问卡片或简短提醒）；
    2. 任务进入 `审核中`（待验收提醒）；
    3. 任务流转至 `已完成`（简短最终结论摘要）；
    4. 任务流转至 `已取消`（仅当此前已向该招乎通道发过消息时补发一条取消通知）。
  - **关闭（用户手动关闭）**：提问（`request_user_input`）与关键进展提醒均只留在桌面看板抽屉，**不发招乎**。

**默认不主动推招乎**：看板新建 `待办` 卡片、常规周期巡检无实质变化、`waiting_external` 例行等待、子会话内部过程日志。

### 8.4 第 8 章验收标准（M4 独立验收）

| 编号 | 验收场景 | 预期可检验结果 |
| --- | --- | --- |
| C01 | 分层绑定（群绑实体 / 私聊复用模板）、同群约束与无损换群 | 新建项目、编辑项目与 Bots 概览均可一步选 Bot 并绑定空间专属招乎群（直连 `bot-space-*`）或开启 `botId` 私聊订阅；禁止同一 `conversation_key` 跨两个不同 `space_id`，允许同空间多 Bot 实体各自短码同群；换绑新群保留空间记忆与看板任务、隔离旧群流水并立即撤销旧通道待发消息与旧卡。 |
| C02 | 统一对话意图、群内定位与私聊卡片路由 | 空间专属招乎群与桌面空间主会话执行意图一致（问进展/查知识库/按名召回/建卡）；招乎私聊点击任务卡片精准路由回对应 `workId` 任务，自由打字仅可只读查项目概况不污染空间记忆。 |
| C03 | 招乎默认私聊防误发（含 `personalBinding` 排除） | 未在 `space_im_channels` 显式配置群或开启私聊订阅的空间任务，绝不经全局 `personalBinding` 误发至招乎私聊。 |
| C04 | 同步开关与 4 类防刷屏推送幂等 | 「同步进展到招乎」默认开启，仅 4 类节点（阻塞/审核中/已完成/已取消）推送且重启不重复投递，常规无变化巡检静默；手动关闭后提问与进展均只留在桌面看板抽屉。 |

## 9. 技能继承、二期 SOP 模板演进与存量回填迁移

本章明确一期技能继承与前缀缓存保护策略、二期 JSON SOP 模板的前置兼容设计，以及升级前后存量数据的幂等回填迁移策略。

### 9.1 一期技能继承与二期任务级 Skill 预留

- **一期规则**：新建任务卡与详情抽屉**不开放单卡级技能白名单配置**，任务直接继承所属负责 Bot 已配置的可用技能（不产生缺技能配置负担，且从根源避免运行中途改技能列表导致前缀缓存失效）。
- **二期预留**：`bot_work_items.allowed_skill_names_json` 列与既有 `skill-policy.ts` 保留兼容，二期接入 SOP JSON 模板批量实例化标准项目待办卡时启用（建卡固化、启动后锁定）。

### 9.2 SOP 模板排期

- **一期范围**：不建设插件清单扩展与 SOP 模板批量初始化界面，聚焦把核心看板骨架、6 状态机、Feature 批量导入与托管融合、定时唤醒、持久化交互与招乎通道协作跑稳。
- **二期演进**：基于已固化的可移植建卡契约接入插件/自定义 JSON 任务模板，并配套任务截止时间（DDL 前 3 天 / 1 天 / 6 小时阶梯唤醒）与需求澄清产物路径传递至项目模式。

### 9.3 二级页新任务默认策略与保守存量回填迁移

遵循“不淹没「待我介入」、保守回填不激进改写、旧聊天向后兼容、老 follow 平滑交接”的原则：

| 数据对象 | 过渡策略 | 精确规则 |
| --- | --- | --- |
| **升级后对话交办的新任务** | **实时同步进看板 + 默认 `chat_continuous`** | 普通私聊 / 普通群聊出来的任务实时进入看板 **`无项目`**；项目主会话 / 已绑定项目招乎通道出来的任务实时进入对应 **`项目`**（UI 来源角标统一为 **`聊天交办`**）。主 Bot 可自主决定创建为 `todo` 或直接启动 `in_progress`（交付后保持 `in_progress`，抽屉支持单条与超 7 天批量「标记完成」，不淹没「待我介入」）。 |
| **升级前存量 `BotWorkItem`** | **保守幂等启动回填（不破坏原聊天行为）** | 在数据库升级迁移中对存量行做保守幂等回填（`project_id = NULL` 归入「无项目」，`task_origin_kind = 'chat'`），**重复升级安全且前端回退开关可用**：<br>• `board_epoch = 1`、`completion_policy = 'chat_continuous'`（`taskKey` 读取时动态计算 `TASK-<ordinal>`）；<br>• `board_status` 精准保守映射：<br>&nbsp;&nbsp;- `state = 'completed'` → `'done'`；<br>&nbsp;&nbsp;- `state = 'active'` 且存在 `resultNeedsUser` → **`'blocked'` (`blockedInfo.kind = "legacy_needs_user"`)**（抽屉展示摘要并引导「前往原主会话处理」）；<br>&nbsp;&nbsp;- `state = 'active'` 且最近执行为 `interrupted / outcome_unknown` 或 `resultConclusion.kind = 'blocked'` → `'blocked'`（对应精确 `kind`）；<br>&nbsp;&nbsp;- 其余 `active`（含未运行过的旧独立例行）→ `'in_progress'`（让 `todo` 纯粹归人类草稿；看板「进行中」支持一键隐藏 `聊天交办` 及超 7 天无活动 `聊天交办` 折叠 + 批量标记完成）；<br>• 旧聊天入口的完成、继续、停止、查看文件全部保持原有向后兼容行为。 |
| **升级前存量 `BotFeatureFollow`** | **直接切割（不兼容老 follow）** | M1–M2 期间暂不动旧代码；M3 上线时启动迁移事务一次性清理旧 `bot_feature_follows` 及其关联的旧 `bot_feature_sessions / bot_feature_ops`，二级 Bot 页面移除老 follow 入口，Feature 操控统一收口到看板任务卡（项目模式 Feature 本体与会话历史无损保留，首次打开看板提示一键导入）。 |

### 9.4 第 9 章验收标准（M1 独立验收）

| 编号 | 验收场景 | 预期可检验结果 |
| --- | --- | --- |
| K01 | 技能继承与前缀缓存稳定 | 看板新建任务直接继承负责 Bot 可用技能（无单卡技能选择项）；同一会话连续多轮追问不中途改动系统提示词或工具列表。 |
| K02 | 二级页与看板双向实时一致与旧聊天完整回归 | 二级 Bot 页普通私聊交办新任务实时进「无项目」（来源角标 `聊天交办`，抽屉支持单条及超 7 天批量完成）；项目会话交办进对应项目；原聊天的完成、继续、停止、查看文件等存量功能回归通过。 |
| K03 | 保守存量幂等回填与可重复升级 | 升级启动后，存量 `BotWorkItem` 幂等回填保守 6 态（未首跑旧独立例行 → `in_progress`、`resultNeedsUser` → **`blocked(legacy_needs_user)`**、已中断 → `blocked(interrupted)`、已完成 → `done`，动态计算 `TASK-<ordinal>`），重复启动不覆写已有新状态，前端回滚开关可无损切回旧视图。 |

## 10. 4 阶段独立验收实施路线、架构总账与总验收清单

本章将实施顺序安排为 **4 个每期都能独立编译、独立跑测、独立真机闭环验收的里程碑（M1 拆分为 M1a 后端 + M1b 前端，后续滚动推进 M2–M4）**，消除里程碑间的前向验收依赖倒置。

### 10.1 一期 4 阶段独立验收路线（M1a → M1b → M2 → M3 → M4）

| 里程碑 | 核心工程交付（当期可独立闭环） | 当期独立验收项 |
| --- | --- | --- |
| **M1（M1a + M1b + 合入 `f904a988b` 与协作空间底座融合基线）** | **后端**：1. 新增 **`bot_spaces` + `bot_space_entities(space_id, entity_type, entity_id)`**（不背旧 `project_bot_configs` 兼容），扩展 `bot_work_items`（`space_id / entity_type / entity_id / board_status / board_epoch / task_origin_kind / completion_policy / last_check_json / feature_slug / sync_to_group(默认1) / followup_epoch / review_info_json / blocked_info_json / closed_at`）与 `bot_tasks`（`space_id / claimed_board_epoch / claimed_followup_epoch / bound_board_status`）；<br>2. 全链路统一 `bot-space-<hash>` 与 `space:<spaceId>` 记忆隔离（`memory-scope.ts` 优先 `space:<id>` → 普通群 `groupScopeId` → 私聊 `{}`）；接入合入分支的 **`bot_project_knowledge`**（按空间绑定项目自动聚合）；落地「私聊只读查看项目 / 操作必须进已绑定协作空间 / 普通群禁止」权限矩阵，废弃 `project_ids_json` 与 `project_unlinked`；<br>3. 完整融合 `codex/merge-uat-into-bot-beta`（`f904a988b`）全部 IM 与 Bot 基础能力：招乎普通群独立对话 / App 群直发 / `connect_current`（与 `bot-space-*` 严格隔离）/ 带入任务沿用原目录 / 失败脱敏通知 / 默认正文回传 / `work-recall` 按 `space_id` 作用域适配 / 首条消息跳过初始化 / Git 提交确认投影至 `pendingApprovalRequestId` / 统一 `workInteraction` 同时支持原会话问答与看板抽屉问答（含单题评论直答）；<br>**前端**：`components/task-board/*` 双入口看板与抽屉（Markdown 全文交付、行内改标题、`todo` 编辑目标、进度评论框与单题直答）、`BotsHubView` + 二级 `BotsWorkspace`（下线 `BotContextProject` 多选项目入口，保留全部普通 IM 群聊与暗色配色统一）、`ConversationTaskControls` 融合紧凑面包屑与返回看板栈、`HarnessBoardView` 浏览器双 Tab（`FeatureBotLinkButton` M1 过渡期移除 `project_unlinked` 与多群目标，仅保留空间负责 Bot）。 | 自动化 + 桌面端到端闭环：`S01–S06`、`U01–U05`、`K01–K03` + 上游 `im-channel / context-project / workspace-host / work-questions` 完整回归 |
| **M2：定时唤醒与 Bot 自主跟进** | 1. 扩展 `BotSchedule` 支持 `taskWakeup`（`remind_only / check_in` + `weekdays` 工作日 + 显式 **GMT+8** 计算）并加 `work_id` 索引；<br>2. 任务子会话固定注册且始终可用 `bot_work_set_followup`（受 `followup_epoch / board_epoch` 与 `>= now + 5min` 约束，禁改人类计划）；<br>3. `fireSchedule` 落实状态门禁、禁止旧 `bot_schedule(workId)` 绕过、休眠合并为 1 次、唤醒上下文全部经追加 `User Message` 传入（护前缀缓存）；<br>4. 任务详情抽屉开放随时增改删人类定时计划与取消/改期 Bot 预约。 | 可控时钟 + 非东八区时区 + 休眠恢复实测：`T01–T05` |
| **M3：Feature 看板融合与全量控制收口** | 1. `bot_work_items` 增加可索引 `deleting` 列并建立 `bot_work_project_feature_active` 活跃态部分唯一索引；<br>2. `feature-store.ts` 统一在 `follow_id` 存 `work:<workId>`，完整保留 `manage / stop / interrupt / session / continue / read / list` 控制能力；升级迁移事务一次性清理旧 `bot_feature_follows / bot_feature_sessions / bot_feature_ops`（不动项目模式 Feature 本体）并展示首次打开迁移提示；<br>3. 解除 `!task.workId` & `MAIN_TURN_ONLY` 限制，`bot_feature_read` 移除 `followId` 统一按 `(projectId, slug)` / `workId`；实现 `batchCreateFromFeatures`、特性列表多选加入、「新建特性」同步建卡、单特性按钮原位切 Tab；重开已占用 Feature 卡直接提示跳转活跃卡（不剥离）；<br>4. 订阅 Harness Board 全量状态事件投影至独立 Feature 徽章（不覆写 `boardStatus`），迁移 `feature-follow.test.ts / feature-steering.test.ts`。 | Feature 集成与界面实测：`F01–F05` + 迁移后的 Feature 控制回归套件 |
| **M4：协作空间招乎群直连/换绑、私聊订阅推送、跨重启问答、项目对话体验与内网验收** | 1. 新增 `bot_work_user_inputs`（4 态：`pending → answered_pending_resume → resumed \| revoked`，永不自动过期），在 Bot 任务宿主层持久化升级 `request_user_input`（0 Schema 改动）：支持桌面跨重启单事务原子续跑、重启前旧招乎卡明确失效提示、换绑不误杀桌面答案；<br>2. 新增 `space_im_channels(space_id, bot_id, channel_type, binding_id, conversation_key, ...)`：群聊按 Bot 实体 `(space_id, bot_id)` 绑定并泛化 `connect_current` 直连 `bot-space-<hash>`（支持 App 端 `ImGroupComposer` 群内直发、无损换绑新群与同空间多 Bot 短码同群扩展），私聊归属 `botId` 模板由空间按需订阅推送带前缀卡片；在新建项目、编辑项目与 Bots 概览三处复用 `BotImChannelDialog` 一步开放；<br>3. 统一「同步进展到招乎」（`syncToGroup` 默认 `true`，关闭仅桌面）、4 类防刷屏幂等推送、与桌面一致的主 Bot 对话意图路由；<br>4. 多任务共用浏览器时的会话/页签隔离验证（`botWorkBrowserScope` 作用域互不串台；浏览器提交超时 `outcome_unknown` 与接管重启 `browser_session_lost` 一键「重新核查」后置至二期）；<br>5. 项目 Bot 对话体验优化：在 Bots 项目页与项目模式详情页增加平级 `对话` Tab 原位挂载 `BoardBotConversation`，二级 `Bot 会话与管理` 左侧栏在各 Bot 下并列展示其项目主对话，私聊拦截项目写操作时明确带出项目名称引导；跑通跨空间黄金综合案例。 | 模拟网关/夹具 + 真实内网/网关分项验收：`B01–B02`、`B04`、`C01–C04` + 跨空间黄金综合案例 |

### 10.2 架构总账：新增资产、扩展点与对象关系

- **新增 Bot 工具（2 个，仅对任务子会话固定注册）**：`bot_work_report_outcome`（M1，非 `chat_continuous` 子会话）、`bot_work_set_followup`（M2，任务子会话始终可用）；同时在协作空间会话/任务中复用合入分支的 `bot_project_knowledge`。
- **扩展现有工具（不新增名称）**：`bot_work_create / list / send / projects`（协作空间作用域、私聊只读发现 vs 空间内写操作、`todo` 启动、`in_review` 追问自动打回、`cancelled` 防复活）、`bot_feature_list / read / update`（M3 解除 `!task.workId` & `MAIN_TURN_ONLY`、统一 `(projectId, slug)` / `workId`、保留全量操控权）；`request_user_input` **Schema 零改动**（仅在 M4 Bot 任务宿主层持久化拦截）。
- **新增数据表（4 张）**：`bot_spaces`（M1）、`bot_space_entities`（M1）、`space_im_channels`（M4）、`bot_work_user_inputs`（M4）。
- **增量扩展旧表（3 张）**：`bot_work_items`（`space_id / entity_type / entity_id / task_origin_kind / last_check_json`、M3 `deleting` 列与复合/活跃唯一索引）、`bot_tasks`（`space_id / claimed_board_epoch / claimed_followup_epoch / bound_board_status`）、`bot_schedules`（`taskWakeup` 与 `work_id` 索引）。
- **轻量扩展 / 明确不改造的现有子系统**：仅扩展 `memory-scope.ts` 复用 `groupId = "space:<id>"` 实现空间级记忆隔离（**不重写 `memory.ts` 引擎**）；明确不改造 IM 网关协议（`bot-channel-v1`）、对话与项目模式 `user-input-tool.ts`、现有浏览器单 Profile Cookie 复用与 `tool-orchestrator.ts` 审批判断规则、普通聊天页 `components/kanban/`。

```mermaid
erDiagram
    BotSpace ||--|{ BotSpaceEntity : "1..N 实体 (harness_project / 未来 product_mode)"
    BotSpace }o--|| BotTemplate : "default_bot_id (Bot模板, 删除前拦截)"
    BotSpace ||--o| SpaceMainThread : "(spaceId+botId) 空间唯一主会话 bot-space-*"

    BotSpace ||--o{ SpaceImChannel : "(space_id, bot_id) 群聊直连或私聊订阅 (M4开放)"
    SpaceImChannel |o--o| BotImBinding : "group: binding_id UNIQUE; dm: 复用 botId 模板 DM"

    BotSpace ||--o{ BotWorkItem : "space_id + audience_key=space:<id> (NULL=无项目)"
    BotWorkItem }o--o| BotSpaceEntity : "来源实体 (entity_type, entity_id)"
    BotWorkItem }o--|| BotTemplate : "bot_id (当前执行者模板, 继承其技能)"
    BotWorkItem ||--|| WorkThread : "预分配 work.threadId (启动时初始化)"
    BotWorkItem ||--o{ BotTask : "0..N 次 Run (固化 spaceId / claimed_board_epoch)"
    BotWorkItem |o--o| HarnessFeature : "feature_slug (项目内活跃态 1:1, 终态释放)"
    BotWorkItem ||--o{ BotSchedule : "人类定时计划 0..N (2模式) + bot_followup 0..1"
    BotWorkItem ||--o{ BotWorkUserInput : "持久化交互 (4态生命周期, 永不过期)"
```

### 10.3 二期明确后置演进清单

以下能力均已在底层数据结构做好演进预留，明确放二期演进，不在一期膨胀复杂度：
1. **任务截止时间（DDL）与自动阶梯唤醒**：任务卡支持设置截止时间；设置 DDL 后，自动在 **DDL 前 3 天、前 1 天、前 6 小时** 创建对应任务的自动唤醒，并在项目「概览」页提供分组任务截止视图（已逾期 / 即将到期 / 已完成折叠）；
2. **需求澄清产物传递至项目模式**：Bot 绑定项目并完成需求澄清（或其他前置任务）后，产出的文件产物可直接传递给项目模式，在项目模式启动对应 Feature 或指定阶段时自动给出产物文件路径作为输入上下文；
3. **外部 API 确定性自动结单 Verifier 接入**：基于预留的 `completionRule: { kind: "external_verifier", verifierId, params }`，接入真实企业审批查询 API，实现无人工确认的安全自动结单；
4. **SOP JSON 模板一键批量建卡与任务级 Skill 白名单**：基于预留的 `allowed_skill_names_json` 与可移植建卡契约，支持插件/自定义 JSON 模板勾选批量生成项目 `待办` 任务卡；
5. **跨任务事件/条件联动唤醒**（如任务 A 进入 `已完成` 自动唤醒任务 B）；
6. **项目级扩展**：项目「活动」Tab、项目多招乎通道 UI 开放、招乎群内细粒度角色权限控制、已有任务历史后的项目换绑 Bot 交接流程、单项目多 Bot / 任务级改派、以及项目日报（按需）；
7. **项目主会话直控 Feature 快路径（方案 B，消除高频操控中间 LLM 传话）**：一期保留「主 Bot → 特性任务子会话 → Feature」统一链路；二期在不改变 `work:<workId>` 单一归属、`bot_work_entity_feature_active` 活跃 1:1 索引与看板 UI 的前提下，对协作空间主会话（含 M4 绑定的项目招乎群）开放 `bot_feature_update` 快路径——宿主原子查找或创建活跃特性卡（`todo` 自动转 `in_progress` 而不额外触发空壳子会话 LLM）后直连原生托管/会话，同时保留任务子会话用于 M2 定时巡检、交付验收与复合跟进（仅需放宽 `work-tools.ts` / `feature-command.ts` / `feature-service.ts#executionOwner`，零数据库迁移）。
8. **浏览器提交超时防重放与接管重启一键「重新核查」（原 `B03`）**：一期保留多任务共用浏览器 Profile 的会话/页签隔离（`B04`）及既有重启中断基线；二期专项补齐浏览器写提交超时/断连落 `blocked (outcome_unknown)` 禁止自动重放、以及浏览器接管期间重启后自动投影 `blocked (browser_session_lost)` 并提供一键「重新核查」核验外部页面状态再安全续跑。

### 10.4 总验收索引、黄金综合案例与质量门禁

- **总验收项（共 31 条，每里程碑完全自洽无前向依赖）**：
  - **M1（14 条）**：`S01–S06`（第 3.7 节）+ `U01–U05`（第 5.4 节）+ `K01–K03`（第 9.4 节）+ 原聊天完整回归
  - **M2（5 条）**：`T01–T05`（第 6.5 节）
  - **M3（5 条）**：`F01–F05`（第 4.6 节）+ 迁移后的 Feature 控制回归套件
  - **M4（7 条）**：`B01–B02`、`B04`（第 7.4 节）+ `C01–C04`（第 8.4 节）
- **终验黄金综合案例（M4 端到端必跑）**：
  > 同一 Bot 同时服务项目 A 与项目 B：用户在项目 A 桌面建卡交办，项目 A 绑定招乎通道回复提问，设备休眠后恢复，用户取消该任务，迟到的 A 招乎卡片回答与旧轮次执行结果随后返回。验收须明确可查证：① 项目 A 用户看到了准确状态与核查依据；② 项目 B 与无项目视角（含项目级记忆）零串扰；③ 哪次执行真实发生且迟到回调/旧结果均被安全拦截；④ 若涉及外部提交，明确提示外部结果待核实；⑤ 下一次定时唤醒已被彻底停用不再触发。
- **开发验证门禁**：每个里程碑开工前基于本分支最新源码产出 1–2 页《Mx Codex 实施契约》（精确 DDL / TS 类型 / 禁碰红线 / 回归测试命令），由本机 Codex CLI 实施，完成后审查 `git diff`、定向运行新增与关联 `vitest` 单测（含 `bots` 与 `harness-board` 回归）及全量 `npm run typecheck`，全部验收通过后再进入下一里程碑。
