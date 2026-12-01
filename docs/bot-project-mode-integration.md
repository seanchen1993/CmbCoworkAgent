# Bot 关联项目与跟进 Feature

核对基线 `e30ee2bf1`（`codex/merge-uat-into-bot-beta`）。

**Bot 可以直接关联多个项目。** 用户在 Bot 私聊或群聊的「详情 → 关联项目」里搜索、勾选并保存。比如小 R 私聊关联了支付和营销，支付研发群只关联支付。用户在私聊交办“排查营销项目的报错”，Bot 可以直接在营销项目目录创建独立任务。整个过程在 App 内就能完成，无需先建 Feature 或接入招乎。

项目侧按要做的事选择接口，两者都用 `botId` 指定 Bot。

- **给 Bot 关联项目**用 `changeThreadProject`。同一个 Bot 的私聊和各个群分别保存可用项目。省略 `targetThreadId` 时配置该 Bot 的私聊；配置某个群时传该群的线程 ID。新任务据此选项目，已有任务保留原归属。
- **把已有 Feature 交给 Bot 跟进**用 `features.follow`。例如让小 R 在支付研发群跟进「支付超时重试」，传小 R 的 `botId`、该 Feature 的 `projectId` 和 `slug`，以及支付研发群的本地 `groupId`。省略 `groupId` 时，跟进项出现在小 R 私聊的任务列表里。

## 1. Bot 直接关联项目：从多选到一次交办

| 环节 | 当前代码如何工作 |
| --- | --- |
| 列出可选项目 | `BotContextProject` 读取当前对话的关联 ID，调用 `features.projectPage` 按关键字和页码偏移搜索项目目录。已选项目跨页保留。这个方法虽然挂在 `features` 客户端下，查询对象是项目，调用不需要 Feature slug。[选择器](../src/renderer/src/components/bots/BotContextProject.tsx) · [查询与返回类型](../src/shared/bots/project-page.ts) · [项目目录读取](../src/main/harness-board/catalog-reader.ts) |
| 保存关联集合 | `changeThreadProject(botId, version, projectIds, targetThreadId?)` 经 IPC `bots:thread:project` 送到 Host。省略线程时写 Bot 私聊，指定群线程时校验它属于该 Bot。Host 按 ID 校验新加入的项目；Store 在事务内检查 Bot 版本，按线程保存**整组** ID。旧数据从 `project_id` 回读；单选兼容字段不承担多项目路由。[preload](../src/preload/bots.ts) · [Host](../src/main/bots/host.ts) · [事务与版本检查](../src/main/bots/store.ts) · [会话存储](../src/main/bots/thread-context.ts) |
| 确定本次任务的项目 | 主 Bot 用 `bot_work_projects` 查询，Host 的 `workProjects` 根据请求所属对话调用 `projectChoices`。选了多个项目时没有默认优先项；工具提示要求按任务语义选择，多个候选都符合时向用户澄清。选定后以 `bot_work_create({ …, workspace: { kind: "project", projectId } })` 交办。普通聊天可直接回答，普通任务也可使用 Bot 自己的工作区。[模型工具约定](../src/main/bots/work-tools.ts) · [候选范围与交办](../src/main/bots/host.ts) |
| 在项目目录执行与续办 | `createWork → resolveNewWorkspace → store.createWork` 解析登记的实际目录，异步解析后再核对所选项目；`forNewTask` 给独立任务保存本次的 `projectId`，不复制整组候选。以后续办按 `workId` 找原任务。调整项目集合不会把旧任务或例行任务迁去另一项目。执行轮可用的项目知识库仍按项目和资料授权检查。[工作区解析](../src/main/bots/workspace.ts) · [任务上下文](../src/main/bots/thread-context.ts) · [项目知识](../src/main/bots/context-project.ts) |

**空集合有渠道差异。** App 私聊未勾选项目时仍可发现当前可用项目，招乎本人私聊需要按名称查询；独立群聊未勾选项目时，新交办没有可选项目。配置了候选范围后，Host 还会按目录可用性和请求来源校验。两个群关联同一项目，也各自保留聊天、任务归属和回复渠道。[范围与发现逻辑](../src/main/bots/host.ts) · [私聊与群聊回归](../src/main/bots/workspace-host.test.ts)

**项目侧以后要加反向入口时**，例如从“支付项目”页让小 R 参与，先定位目标私聊或具体群线程，读取其现有 `projectIds`，把支付项目 ID 合入后用当前 Bot 版本提交整组。版本冲突时重新读取再合并。只传支付项目一个 ID 会覆盖这个对话原先勾选的其他项目。当前已有入口在 Bot 详情；Feature 详情的关联按钮用于另一项操作。[现有保存调用](../src/renderer/src/components/bots/BotContextProject.tsx)

验证项目选择行为可从点名、重名、跨项目和日常聊天四个案例入手。已有真实模型记录使用合成项目与工具回执；实际目录、受众隔离和项目变更由本地测试覆盖。[模型样本与覆盖边界](experiments/bot-dispatch/runs/20261201T023546Z-8d0dc4a2/summary.md) · [目录查询测试](../src/main/harness-board/catalog-reader.test.ts) · [工作区回归](../src/main/bots/workspace-host.test.ts)

## 2. 关联、跟进与执行分别存在哪里

| 对象 | 稳定标识 | 代码与持久化约定 |
| --- | --- | --- |
| 对话可使用的项目 | Bot 对话的 `threadId` | Bot 侧 `bot_thread_contexts.project_ids_json` 存多选集合。`storedProjectIds` 兼容历史单列 `project_id`。私聊与各群分别解析。调整候选集合只影响新的项目选择，已有任务保留创建时的归属。[thread-context.ts](../src/main/bots/thread-context.ts) |
| Feature 及其阶段 | `projectId + slug` | 项目目录提供 Feature 和当前阶段。托管接口中的 `featureId` 对应这里的 `slug`。Bot 保存的名称和标题供列表显示；查实时阶段走 `resolveHarnessFeatureCurrentStage`。[项目服务](../src/main/harness-board/service.ts) |
| 某个对话的跟进项 | `followId` | Bot 侧 `bot_feature_follows` 对 `(bot_id, audience, project_id, slug)` 做唯一约束。两个群跟进同一 Feature 会有两个跟进项。跟进项的 `state/version` 表示该对话是否已确认完成；看板阶段由项目侧维护。[feature-store.ts](../src/main/bots/feature-store.ts) |
| 项目会话 | 原生 `threadId` | Thread 元数据中的 `harnessFeature` 标识所属 Feature。Bot 侧 `bot_feature_sessions` 以线程 ID 为主键，记录已认领的 `follow_id`、线程实例标识 `incarnation` 和可选阶段 `node_id`。读取或续办前由 `checkFeatureThread` 校验。[feature-service.ts](../src/main/bots/feature-service.ts) |
| 一次交办与托管运行 | Bot 的 `operationId`、项目侧的 `runId` | `bot_feature_ops` 记录来源 Bot 任务 `task_id`、跟进项、动作、回执状态及关联的线程或运行。Bot 发起的托管在原生运行上保存 `botOperationId`，供后续阶段和重启恢复时反查来源。[操作回执](../src/main/bots/feature-store.ts) · [托管控制器](../src/main/harness-board/auto-mode-controller.ts) |

## 3. Feature 跟进与原生执行的调用链

### 项目模式 → Bot：把已有 Feature 交给指定对话

1. 看板创建页先调用 `harnessBoard.createFeature`，成功后将返回的 `projectId, slug` 交给 `linkFeatureToBot`。详情页可对已有 Feature 单独执行关联。**这是两次独立写入**；第二步失败时保留 Feature，重试关联即可。[看板调用点](../src/renderer/src/components/harness-board/HarnessBoardView.tsx) · [关联组件](../src/renderer/src/components/harness-board/FeatureBotLinkButton.tsx)
2. 渲染层契约是 `features.targets({ projectId, slug? })` 和 `features.follow(botId, projectId, slug, groupId?)`。`groupId` 使用选择器返回的 App 本地群记录 ID，私聊省略。由主进程 `featureScope` 解析实际受众；项目侧无需拼招乎群号或定位 Bot 主线程。[BotFeatureClient](../src/shared/bots/feature.ts)
3. IPC `bots:feature:follow` 经 `withCurrentHarnessFeature` 读取目录，读完后复核 Feature、项目范围、Bot 和群绑定，再调用 `featureStore.follow` 及 `featureChanged`。重复关联同一目标复用同一行。成功的可观察结果是对话任务列表出现 `kind: "feature"`，此时无需存在项目线程或托管运行。[IPC 处理](../src/main/ipc/bots.ts) · [目录变更与并发读取](../src/main/harness-board/feature-catalog-lifecycle.ts)

### Bot → 项目模式：查询、开会话、续办或托管

模型工具 `bot_feature_list/read/update` 汇入 `runBotFeatureCommand(host, taskId, input)`。入口从当前任务计算受众和渠道，选择 `desktopFeatureCatalog` 或 `imFeatureBindingService`。跟进只需通过 `featureAccess`；执行还要通过 `validateFeature` 取得可用的 Feature 工作区。模型当前操作的是已有 Feature；创建 Feature 的入口在项目侧。[工具 schema](../src/main/bots/work-tools.ts) · [命令分发](../src/main/bots/feature-command.ts) · [目录与工作区校验](../src/main/services/im/feature-binding-service.ts)

| 命令 | 项目侧实际发生的调用 |
| --- | --- |
| `list / read / follow` | `list` 指定项目时查询 Feature 目录，省略项目时列当前对话的跟进项。`read(followId)` 取实时阶段、会话与运行，另传合法 `threadId` 才读近期公开对话内容。`follow` 建立跟进。 |
| `session / continue` | `session` 调 `createThreadService({ harnessFeature, botFeatureFollowId, … })` 创建原生 Feature 线程，再走 `prepareManagedAgentRun → startPreparedManagedAgentRun`，本轮标记 `managedExecution = false`。`continue` 对指定线程先尝试 `steerFeatureTurn` 向本对话拥有的运行轮补充要求，空闲时启动下一轮。 |
| `manage / stop / interrupt` | `manage` 调 `startManagedRun`，在创建回调中将原生 `runId` 记入 Bot 回执。`stop` 针对本跟进项的托管运行；`interrupt` 针对本对话发起的线程执行轮。 |
| `complete / reopen` | 用 `expectedVersion` 修改跟进项的业务状态。若要批准阶段或结束托管，应走相应的原生关卡或运行控制器。 |

### 项目模式 → 来源对话：阶段线程、关卡和终态

- **新阶段线程。** 托管执行器在 Bot 来源存在时调用 `bindManagedFeatureSession(input, threadId, botOperationId)`。启动执行时将同一操作 ID 传入 `startFeatureTurn`，后者为这一轮注册提问、审批状态和渠道回传。之后有人在桌面手动开的执行轮有自己的来源。[执行器接入点](../src/main/harness-board/auto-mode-action-executor.ts) · [执行轮与交互路由](../src/main/bots/feature-service.ts)
- **等待人工决定。** Bot 侧 `observeDecisions` 从项目通知提取 `notificationId`、`sourceThreadId` 和可选 `runId`，再找到当前操作。可远程处理的关卡走有效渠道；卡片无法送达时提示回 App 处理。工具审批与项目阶段关卡保留各自的决定机制。[通知处理与有效性检查](../src/main/bots/feature-service.ts)
- **运行状态与投递。** 控制器调 `publishFeatureRun(run)`。无 `botOperationId` 的原生运行直接返回。Bot 发起的运行按回执找到原任务，核对项目、Feature、运行与绑定；运行中刷新状态，终态才发送通知并结束回执。即使两个群跟进同一 Feature，在群 A 发起的运行也只按 A 的请求来源投递。[状态发布](../src/main/harness-board/auto-mode-controller.ts) · [回执查找与投递](../src/main/bots/feature-service.ts)

## 4. 项目侧改动时要保留的契约

| 项目组要改的地方 | 建议落点与回归条件 |
| --- | --- |
| 从新的项目页面交给 Bot | 复用 `BotFeatureClient`。若产品要在**项目创建时**选择 Bot，保存的是指定对话可使用的项目集合；`changeThreadProject(botId, version, selection, targetThreadId?)` 接收整组 ID 并检查版本。若交付对象是**某项 Feature**，走 `features.follow`。两次写入表达不同关系。[Host](../src/main/bots/host.ts) |
| 修改项目可用性、目录或工作区 | 新交办走 `assertNewProject`。本人私聊关联集合为空时仍可发现获准项目，群聊为空时无可用于新交办的项目。移除关联不迁移已有任务；已跟进项仍须校验实际资源。项目归档或目录失效后，原来源仍能停止自己已启动的运行。[命令处理](../src/main/bots/feature-command.ts) |
| 新增 Bot 可触发的执行动作 | 同步修改模型工具 schema 与 `FeatureCommand`，复用项目服务。现有执行动作在启动前调用 `featureStore.begin`：回执 ID 取自 `taskId + requestKey`，指纹包含跟进项、动作和参数。相同请求返回原回执，同键异参报错。异步等待后再次核验来源，避免撤权或删除后仍启动。[操作去重](../src/main/bots/feature-store.ts) |
| 修改线程元数据、托管阶段或恢复流程 | 保留 `harnessFeature`、工作区、线程实例和 `botOperationId` 的传递。普通未认领 Feature 会话可在校验后接续；其他跟进项拥有的线程或单独授权的渠道会话受访问检查约束。重启时 `recoverFeatureOperations` 用原生运行核对回执，无法对应的未结束操作标记中断，避免自动重跑。[会话校验与恢复](../src/main/bots/feature-service.ts) |

## 5. 接手后如何定位问题

| 现象 | 第一个检查点 | 对应回归 |
| --- | --- | --- |
| 看板已创建 Feature，Bot 没有跟进项 | 检查第二次 `bots:feature:follow` 的返回，核对目标受众和 `bot_feature_follows` 唯一键 | [feature-follow.test.ts](../src/main/bots/feature-follow.test.ts) |
| 群里能看到 Feature，却不能接续指定线程 | 检查 `checkFeatureThread` 的项目、实例、认领方和渠道授权，再看 `steerFeatureTurn` 是否拥有当前执行轮 | [feature-follow.test.ts](../src/main/bots/feature-follow.test.ts) · [feature-steering.test.ts](../src/main/bots/feature-steering.test.ts) |
| 项目已执行，但后续阶段或结果没回原群 | 从原生运行的 `botOperationId` 反查 `bot_feature_ops.id`，核对 `runId`、来源任务与绑定，再查阶段绑定和状态发布两个调用点 | [managed-run-start.test.ts](../src/main/harness-board/managed-run-start.test.ts) · [feature-follow.test.ts](../src/main/bots/feature-follow.test.ts) |
| 能查到项目，却进不了目录或读不到资料 | 分别检查项目登记目录、Feature 会话工作区和当前任务获准的知识库 ID | [workspace-host.test.ts](../src/main/bots/workspace-host.test.ts) · [context-project.test.ts](../src/main/bots/context-project.test.ts) |

在仓库根目录运行上述联动回归：

```sh
npx vitest run src/main/bots/{feature-follow,feature-steering,workspace-host,context-project}.test.ts src/main/harness-board/managed-run-start.test.ts
```
