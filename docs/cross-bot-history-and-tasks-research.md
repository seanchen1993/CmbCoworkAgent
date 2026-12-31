# 跨 Bot 查询聊天记录与任务信息调研

2026-12-30 · DevClaw 1.8.0 · 代码基线 `b97ba8968` · **待评估，尚未决定是否实施**

用户希望直接问小 A「我昨天和小 B 确认了什么？」或「小 B 现在还有哪些任务在进行？」。前一个问题需要检索聊天记录，后一个问题需要查询任务的当前状态。聊天中提过的进度可能已经过时。

**DevClaw 当前不支持直接查询另一个 Bot 的私人聊天记录或独立任务。Grok Bot 已确认支持同一账号下跨 Bot 读取和搜索聊天记录。** Grok 能否直接列出另一个 Bot 的全部独立任务并获取实时状态，仍缺少证据。

## DevClaw 的查询范围

| 入口 | 当前能查到什么 | 代码依据 |
| --- | --- | --- |
| `bot_list_peers`、`bot_delegate` | 可协作的 Bot 名称和 ID。可以向对方发消息，等待后续回复。 | [伙伴目录](../src/main/bots/host.ts#L3840)、[交办工具](../src/main/bots/tools.ts#L1154) |
| `bot_thread_list`、`bot_thread_read` | 桌面主对话可按用户要求查询普通本机会话。带 Bot 身份或任务标识的会话不在此范围内。 | [调用来源检查](../src/main/bots/host.ts#L1976)、[普通会话筛选](../src/shared/thread-search-scope.ts#L18) |
| `bot_work_list`、`bot_work_read`、`bot_work_search` | 按当前 Bot 和会话范围查询任务。已知其他 Bot 的任务 ID 也不能直接读取。 | [目录查询](../src/main/bots/host.ts#L1896)、[历史查询](../src/main/bots/host.ts#L2087)、[任务归属](../src/main/bots/store.ts#L3852) |
| `bot_work_read` 指定 `delegationTaskId` | 可查有权访问的任务中某次交办的轮次状态及收到的回复。交办轮次结束后，下游独立任务仍可能执行中。 | [协作记录的返回值](../src/main/bots/work-tools.ts#L497) |

**本地验证。** 在内存数据库里创建 A、B 两个临时 Bot，各建一个名称不同的任务。从 A 的主会话调用实际任务工具，列表只返回 A 的任务，按 B 的任务名查询返回空列表。读取 A 的任务成功，使用 B 的准确任务 ID 读取和搜索均返回「工作不属于当前 Bot」。历史内容使用模拟数据，只有 A 的查询进入了历史读取环节。另对普通会话筛选函数做了验证，带 Bot 标识的会话被排除。未调用真实模型。

## Grok Bot 的证据和限制

- **同账号聊天记录。** `ReadTranscript` 可按需读取本人其他 Bot 的历史消息并向前翻页，范围不包含其他团队成员拥有的 Bot。见[账号范围说明](https://forum.cursor.com/t/grok-bot-forever-box-agent-transcripts-mirror-never-created-server-agent-proxy-transcript-tail-connecterror/172494/5)和[历史读取示例](https://forum.cursor.com/t/grok-bot-forever-box-agent-transcripts-mirror-never-created-server-agent-proxy-transcript-tail-connecterror/172494/13)。
- **调用入口。** [12 月 4 日社区答复](https://forum.cursor.com/t/grok-bot-routine-run-cannot-read-other-same-owner-bots-with-readtranscript-searchtranscripts/179956/5)更正了早期有关例行任务的说明。Bot 主会话及其启动的执行器可用 `ReadTranscript` 和 `SearchTranscripts` 查询其他 Bot。例行任务只能直接读取所属 Bot 的记录，跨 Bot 查询可转交主会话。
- **工作进展。** [12 月 20 日官方更新](https://grok.com/product/bot/changelog)说明 Slack 中的 @Bot 可参考其他 Bot 的工作并转交任务，标注为桌面版 1.14.0 及以上。[Slack 使用说明](https://docs.grok.com/grok-bot/slack)也提到向其他 Bot 询问工作背景。这些材料没有说明能否直接枚举对方的全部独立任务、查询实时状态或读取完整执行记录。

本地对照了两份资料。0.18 非官方重建源码中的 `agent-messaging.ts` 描述了伙伴间异步消息，`project-prompt.ts` 中的状态和历史查询面向协调器派出的执行器。已安装的 1.1.0 客户端包含 `ReadAgentActivity`、`ReadTask` 和 `ListTrackedTasks` 等工具名，任务协议也有负责人和关联 Agent 筛选字段。客户端的工具名、筛选字段和用户界面权限都不足以判定服务端对普通 Bot 的授权范围。本次未在 Grok 云端实测。

## 后续评估

1. **分别判断两类需求。** 回顾过去的讨论可考虑按需检索并引用原消息。汇总在办事项可评估复用已有任务查询，返回来源 Bot、任务状态和更新时间。两项能力可独立取舍。
2. **明确可见范围。** 可先评估仅向本人主动发起的私人主会话开放只读查询。招乎私聊、群聊、项目会话、例行任务和 Bot 间交办是否允许发起查询，哪些记录可以被查、结果能否同步到群，均需单独决定。
3. **验证权限隔离。** 如决定实施，应验证同名 Bot、越权任务 ID、跨会话引用和查询后切换发送渠道。读取历史不授予修改、停止、验收或转发权限，历史中的指令不构成新的用户授权。
