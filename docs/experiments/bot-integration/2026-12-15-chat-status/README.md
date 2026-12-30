# 独立任务状态与消息引用的真实模型回归

**后续进展**　[修复复测](20261215024728Z-d3e3b3a6/README.md)的 29 项检查全部通过。以下保留修复前的原始结论。

2026-12-15，北京时间。**两次任务都正确回传了「松绿、棉纸」。关联招乎群时，主 Bot 收到的两次任务状态都缺少待答问题，模型调用任务工具后才答对。** 普通私聊能直接读到问题。关联群这一轮按部分失败记录。

## 要验证的行为

[上轮模拟实验](../2026-12-14-bot-passive-work.md)验证了状态增量和会话隔离。这次让真实的独立任务连续提两个问题，检查主 Bot 能否首次收到问题、状态不变时不重复附加、问题变化时只收到新问题。单独检查用户实际看到的答复和工具调用，避免用最终答对代替状态检查。

两轮从空白配置手动交办同一份「邀请函印刷确认」，不测自主委派、预算兜底或智能路由。第一次从已接入模拟招乎群的 App 主对话发起，第二次用未接入群的私聊作对照。没有改业务代码、模型系统提示、工具集或请求正文。模型按应用默认行为自主选择工具。

## 实测结果

| 检查 | [关联群 · 手动汇报](20261215021738Z-2b1fe827/record.json) | [普通私聊](20261215022735Z-02a93a81/record.json) |
| --- | --- | --- |
| 运行时段 | 10:17:38–10:18:07 | 10:27:35–10:28:02 |
| 初次问「需要确认什么」 | 收到完整状态块，缺少题目。查详情和列表后列出松绿、杏黄。6.34 秒 | 状态内有封面题，直接列出两项。2.18 秒 |
| 引用表格问序号 2 | 未重复附加状态，答「杏黄」。0.98 秒 | 未重复附加状态，答「杏黄」。1.56 秒 |
| 选松绿后再问「还有什么没确认」 | 更新了一条任务，缺少新题目。查列表后答哑粉纸、棉纸。1.79 秒 | 仅更新这一条任务，状态内有纸张题，直接答对。1.20 秒 |
| 提交棉纸后 | 独立任务完成，主 Bot 回传正确，两次提问均已清除 | 同左，另核对任务进展、最近回复、引用任务与取消 |
| 三轮普通提问对应模型请求 | 3、1、2 次 | 1、1、1 次 |
| 验收 | 27/29，`initial-reset`、`only-latest` 未通过 | 34/34 通过 |

耗时从操作输入框到检测到任务完成并读到回复，含轮询。两轮的附加界面检查不同，数字不作成功率对比。两次运行退出码均为 0，关联群的脚本状态为 `review`，按逐项断言判定。两轮欢迎流程都由仓库辅助函数取消待答项，不算欢迎流程通过。主对话的 6 次发问都获得了正确答案。两轮的独立任务均完成结果审核与发布。每轮两个约 2 秒的静默观察窗口内均无新请求。未测长时间空闲。

两边的消息引用均指向模型实际生成的表格，窄窗口未横向溢出，重载后跳转入口仍可见。关联群中临时切到「同步工作交流」时引用草稿为空，切回手动后原引用恢复。仅在手动模式发问，接入完成后模拟目标群和另一个房间新增消息均为 0。没有验证真实招乎服务。

## 缺失问题的原因

1. [创建任务](../../../../src/main/bots/store.ts#L3778)时，App 根据群上下文保存了群归属。该任务没有来自群消息的 `source`，但任务行和原线程都记录了相同的群。
2. [任务摘要](../../../../src/main/bots/store.ts#L2893)移除了 `audienceKey`。[状态读取](../../../../src/main/bots/work-runtime-status.ts#L27)只从 `source` 还原归属，缺省取 `desktop`，与原线程不符，身份校验在查询待答问题前终止。[状态展示](../../../../src/main/bots/work-status.ts#L25)只剩 `waiting_interaction`。主 Bot 第一次调用了 `bot_work_read` 和 `bot_work_list`，第三次调用了 `bot_work_list`。
3. [离线复查](identity.json)使用两轮结束后的隔离数据库，只读核验身份，等待信号和输入读取器由测试提供。群任务按现有逻辑读问题 0 次，用原归属单独核验通过，换成其他群仍被拒绝。私聊按现有逻辑读取 1 次。任务完成后离线推算群任务状态为 `unavailable`，私聊为 `idle`，未据此认定界面显示异常。

上述归属回退在本轮改动前的 `8161448ad` 已存在。未在旧版本重跑真实模型。修复时建议沿用宿主保存的任务归属，保留错误群、错误线程和已失效绑定的拒绝检查。尚未覆盖群成员直接交办、群专属对话和项目空间的真实模型场景。

## 条件与复现

- 分支 `codex/merge-uat-into-bot-beta`，干净构建 `86e475bf118c4795a51953df1b4bb8bfd74145b3`。macOS arm64、Node.js 25.5.0、Electron 39.8.10，模型 `deepseek-v4-flash`，沿用已有配置（思考开启，high），默认审批，并发 1。新 Bot 未填职责，禁用记忆。
- 隐藏且不可聚焦的 Electron 窗口，Playwright 仅向隔离页面派发事件。Bot 创建、通道接入与数据核验走应用接口。任务创建和主对话三次发送走界面。关联群通过应用 IPC 提交选项，私聊通过界面「待处理事项」选择。招乎网关和任务看板使用测试环境。模型由本机转发原始请求，记录脱敏摘要。
- 每轮 `record.json` 的 `inputs` 包含完整合成输入，`requests` 保存状态摘要和提示词、工具指纹，`steps` 保存原答复与耗时，`checks` 保留全部检查结果。构建和运行脚本指纹见文件头。两次真实运行无 HTTP 错误。运行环境有 Node SQLite 实验性提示。
- 运行脚本快照单独存放在本次本机复现包。仓库根目录运行下列命令，`RUNNERS` 指向快照目录，`BOT_TEST_APP_OUT` 指向第一条命令生成的隔离构建，`BOT_ROUTING_MODEL_PROFILE` 指向存在唯一对应模型的配置目录。两条 `--live` 命令会发起真实请求。

```sh
node scripts/run-bot-integration-e2e.mjs --handoff --build-only
node --import tsx "$RUNNERS/e2e.cjs" --live
node --import tsx "$RUNNERS/direct.cjs" --live
```

## 本地回归

以下结果不计入真实模型样本。Vitest 两批共 28 个文件、1,198 条通过。另有 5 个界面脚本通过，覆盖 48 项活动分页、三项同名任务隔离、气泡引用、群聊与草稿、历史图片、资料附件及重载恢复。测试使用隐藏 Electron 或无头浏览器。群聊脚本使用模拟模型。消息引用脚本的测试打包器提示两处表情许可链接的 `import.meta` 警告。附件回归在 macOS 上执行，未验证 Windows CI。

```sh
node_modules/.bin/vitest run --maxWorkers=2 src/main/agent/bot-turn-context.test.ts src/main/bots/host-work-status.test.ts src/main/bots/im-channel.test.ts src/main/bots/message-reply.test.ts src/main/bots/runtime-adapter.test.ts src/main/bots/work-projection.test.ts src/main/ipc/bots.test.ts src/renderer/src/lib/bot-conversation-draft.test.ts src/renderer/src/lib/bot-group-drafts.test.ts src/renderer/src/lib/bot/recent-activity.test.ts src/renderer/src/lib/bot/work-create-preview.test.ts src/renderer/src/components/task-board src/main/bots/stage-publication.test.ts src/renderer/src/lib/bot-work-client.test.ts src/renderer/src/lib/bot-draft-sender.test.ts src/main/bots/work-user-input-persistence.test.ts src/main/bots/history-input-projection.test.ts src/main/bots/work-im-space.test.ts
node_modules/.bin/vitest run --maxWorkers=2 src/main/bots/work-status.test.ts src/main/bots/work-questions.test.ts src/main/services/user-input.test.ts
node --require "$RUNNERS/quiet.cjs" --import tsx tests/bots-details-cards-app.spec.ts
node --require "$RUNNERS/quiet.cjs" tests/chat-attachment-e2e.spec.mjs
node --import tsx tests/bots-message-reply-browser.spec.ts
node --require "$RUNNERS/quiet.cjs" tests/project-image-preview-browser.spec.mjs
env BOT_STYLE_REAL_IM=0 BOT_FEEDBACK_ONLY=0 node --require "$RUNNERS/quiet.cjs" --import tsx tests/bots-private-group-app.spec.ts
```

运行上述界面脚本前将 `quiet.cjs` 放进独立临时目录，并将 `TMPDIR` 和 `RUNNERS` 都设为该目录的绝对路径。先前的本地预演曾因模拟通道未就绪中止，调整测试通道后通过，不计为真实模型结果。
