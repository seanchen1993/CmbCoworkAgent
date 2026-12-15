# 独立任务向招乎发送 Markdown 附件的条件

## 核查范围

2026-11-26，macOS arm64，Node 22.23.5。检查主 Bot 交办、独立任务提交文件、主 Bot 汇报和招乎私聊／群聊发送队列。应用分支为 `codex/merge-uat-into-bot-beta`，项目接入提交为 `61502cd55`，对照实验运行时分支为 `accc1ab7f`。本地网关源码为 `e6b047a`。本轮只做检查，未改产品代码。

## 输入与结果

同一条合成请求为“检查异常并告诉我原因。”两个渠道分别使用独立的内存数据库、临时工作目录和本地测试网关。每轮都在工作目录写入 `notes.md` 和 `counts.csv`。按表设置任务提交的快照和主 Bot 的选择，正文始终相同。检查发布决定、原会话可见回复、实际招乎发送队列、重复回执和旁观群。模型的决定由夹具指定，渠道验收到 App 生成发送记录为止。

| 独立任务行为 | 主 Bot 汇报时的选择 | 招乎本人私聊 | 招乎群聊 |
| --- | --- | --- | --- |
| 文件只存于工作目录 | 默认 | 一条正文，零附件（97 ms） | 一条正文，零附件（82 ms） |
| 只正式提交笔记 | 默认 | 正文和 `notes.md`（94 ms） | 正文和 `notes.md`（94 ms） |
| 只正式提交笔记 | 明确选零个 | 一条正文，零附件（81 ms） | 一条正文，零附件（90 ms） |
| 正式提交笔记和数据表 | 只选数据表 | 正文和 `counts.csv`（87 ms） | 正文和 `counts.csv`（88 ms） |

八例在主 Bot 发布前的附件队列均为空。发布确认重放后均只保留一份正文和所选附件，另一个群的收件记录为空。

**运行记录。** 首轮 4/8 通过，退出码 1。四个有附件的用例都在校验目标绑定时失败，文件名和数量相符。夹具误将网关返回的绑定标识与 App 的本地绑定键直接比较。第二轮通过登记的绑定核对目标会话，再用本地键核对队列。工作请求、文件、选择和收件要求相同。第二轮 8/8 通过，退出码 0，用时 2.40 秒。表中时间是本地测试耗时。

**复现方法。** 复用 [IM 测试夹具和父会话发布用例](../../../src/main/bots/im-channel.test.ts)，在未运行模型的夹具中从原会话创建任务，不指定必交文件。将表中指定文件用 `snapshotBotDeliveryFile` 留存，再用 `recordWorkResultEvidence` 登记。汇报调用 `commitWorkResultReview` 时，默认选择省略 `filesSelected`，明确选择传入 `filesSelected: true` 和相应文件引用。随后检查 `acknowledgeWorkResultPublication` 前后的 `bot_im_outbox` 文件名、目标绑定和两个会话的历史。

四个现有套件 472/472 通过，用时 39.43 秒，退出码 0。结果结算 206 项、正式发布 72 项、IM 渠道 184 项、文件传输 10 项。

```sh
node_modules/.bin/vitest run src/main/bots/work-result.test.ts src/main/bots/work-result-publication.test.ts src/main/bots/im-channel.test.ts src/main/services/im/bot-file-delivery.test.ts --maxWorkers=2
```

## 原因与证据边界

- 主 Bot 的稳定提示已经强调诊断直接给答案，用户请求或选定技能要求文档时才单独交办文档。任务回传可以只有结论。登记必交文件是可选项。[主 Bot 提示](../../../src/main/agent/bot-communication-prompt.ts) · [交办参数和附件选择](../../../src/main/bots/work-tools.ts)
- 招乎独立群上下文的文件工具通常使用通用说明，允许提交有用的阶段性文件。符合桌面任务回执条件时才使用“只提交所需交付物、过程材料留在任务内”的说明。两条路径存在措辞差异。[附件工具](../../../src/main/bots/tools.ts) · [工具装配和回执处理](../../../src/main/bots/runtime-adapter.ts) · [附件存储条件](../../../src/main/bots/attachment-storage.ts)
- 主 Bot 汇报可以显式排除全部文件或选择特定版本。常规汇报用默认值时，宿主从本轮已正式登记的快照选择文件，同一路径取当前版本。已标记版本有歧义的结果另行处理。未启用结果汇报且允许直接发布的渠道也有文件直发分支。[结果结算](../../../src/main/bots/store.ts) · [直接发送守卫](../../../src/main/bots/host.ts)
- App 发送正文与上传文件走不同分支。网关将 Markdown 正文投递为卡片，必要时回退为文字，上传文件使用独立的文件消息类型。[App 招乎投递](../../../src/main/services/im/bot-channel-service.ts)
- 只读汇总本机已有投递记录时，带独立任务标识的两条最终消息来自同一任务，均有正文，均无附件。历史真实模型实验中，合成日志排查的 `ops-log-triage` 用例工具记录没有 `bot_deliver_files`，业务结论已回传。[历史模型记录](../bot-dispatch/runs/20261119T120805Z-4538f054/record.json)
- 本轮没有调用真实模型或向内网招乎发消息。上述结果能说明哪些条件会发文件。未取得用户所见那一轮的原始交办、技能说明和文件回执，无法判定该轮是谁先要求生成 Markdown，或推算发生比例。
