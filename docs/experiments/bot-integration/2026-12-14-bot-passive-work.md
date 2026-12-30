# 主 Bot 静默接收独立任务状态

2026-12-14 在 macOS 上使用 Node.js 25.5.0、Electron 39.8.10 测试。起点为 `codex/merge-uat-into-bot-beta` 的 `8161448ad`。本次使用本地模拟模型和模拟招乎通道，检查发送给模型的实际请求、主会话记录和任务状态。没有向真实群发消息。

## 对话中增加了多少内容

构造 8 个运行中的独立任务，连续发送 10 轮主对话。每轮刷新采样时间，第 6 轮仅第一个任务从运行中变成空闲。统计每轮新追加的任务状态文本，按 JavaScript 字符串长度计。

| 轮次 | 原实现每轮 | 静默更新每轮 |
| --- | ---: | ---: |
| 1 | 4,009 | 3,343 |
| 2–5 | 4,009 | 0 |
| 6 | 4,016 | 433 |
| 7–10 | 4,016 | 0 |
| 合计 | 40,125 | 3,776 |

这组输入的状态文本减少了 90.59%。最初的实现把增量规则放在系统提示中，状态文本为 3,322 个字符，系统提示增加了 405 个字符。最终将规则放在首次完整状态中，无任务的主对话也能沿用原系统提示。对比基线中的同一私聊样例，`buildBotPrompt` 输出均为 2,691 个字符，逐字相同。

这里只计算新增的任务状态块。每次请求仍会携带历史，提示缓存是否命中取决于实际提供方。没有测量线上缓存命中率、账单或模型回答质量。

## 隔离 App 验证

用 `node scripts/run-bot-integration-e2e.mjs --handoff --build-only` 构建独立测试包。沿用 `tests/bots-work-questions-app.spec.ts` 的测试环境和提问工具，用临时脚本记录本机模型入口收到的请求。使用真实 App、IPC、任务调度、提问注册表和持久化会话。每次测试均从空白配置启动。

1. 在私聊、模拟招乎群 A、模拟招乎群 B 各创建一个独立任务，分别通过 `request_user_input` 等待用户选择。状态稳定后观察 1.5 秒，没有新增模型请求。
2. 分别向三个主会话各发送两条普通消息。6 条消息对应 6 次主会话模型请求。各自首轮仅带本会话的问题，第二轮历史里仍有原问题，当前输入未重复附带。逐项检查其他会话的任务 ID、问题内容和系统提示，未发现串群。
3. 重新构建后重复前两步，在私聊增加一个待答任务，再发第 7 条消息。只追加了新任务问题，旧问题仍可从历史读取。7 条消息对应 7 次主会话请求。4 个独立任务的提问均保持待答。
4. 独立的 SQLite 宿主测试让任务在运行和等待之间往返 20 次。空闲主会话未启动新运行，也未触发状态读取。下次用户消息进入时，宿主读取该任务一次，得到最新运行状态。

## 回归与边界

- 主会话沿用最多 8 条的同会话任务列表。可见历史中最多回看 96 条消息以核对完整状态。压缩丢失历史、找不到可用记录或引用指定任务后，下一次按需重建。结果回传、失败、审批、浏览器接管和用户提问保留原渠道。
- `src/main/agent/bot-turn-context.test.ts` 覆盖跨运行复用、可见文本、问题变更、用户接管、重试、顺序及成员变化、清空列表、隔离和压缩。另有宿主和运行适配器测试。首轮原有 572 条用例通过。扩展回归最终 25 个文件共 1,404 条，1,374 条通过。
- 剩余 30 条均来自 `src/main/ipc/bot-notification-source.test.ts`。该测试截取适配器函数到虚拟机执行时缺少 `privateChatBoundary`，未进入通知断言。将基线源码单独导出并复跑，失败用例名称及报错相同。修改涉及文件的 ESLint 检查与基线均有 16 个相同的错误。未改动这套通知测试或放宽检查。
- `npm run typecheck:node`、`npm run typecheck:web`、隔离应用构建和 `git diff --check` 通过。

### 复现状态文本计数

在仓库根目录运行以下命令。对照组使用仍为任务引用和汇报保留的完整快照函数。

```sh
node --import tsx <<'JS'
const { buildBotWorkStatusPrompt } = require("./src/main/bots/prompt.ts")
const { projectPassiveWork } = require("./src/main/agent/bot-passive-work.ts")
const messages = []
let before = 0, after = 0
for (let i = 0; i < 10; i++) {
  const items = Array.from({ length: 8 }, (_, j) => {
    const done = i >= 5 && j === 0
    return {
      workId: "work-" + j, title: "核对第" + (j + 1) + "项任务", version: done ? 2 : 1,
      execution: {
        observedAt: 1800000000000 + i * 10000, phase: done ? "idle" : "running",
        label: done ? "本轮已结束，当前未运行" : "正在执行",
        runActive: !done, businessState: "active", waitingFor: [], pendingPeers: 0,
        background: { commands: false, workflow: false, workers: false, pendingResults: false },
        lastExecution: { taskId: "run-" + j, state: done ? "completed" : "running",
          updatedAt: done ? 1800000050000 : 1800000000000, error: null }
      }
    }
  })
  const snapshot = { items, hasMore: false }
  const id = "req-" + i
  const update = projectPassiveWork({ scope: "private", snapshot }, id, { messages })
  before += buildBotWorkStatusPrompt(snapshot).length
  after += update.text.length
  messages.push({ id, additional_kwargs: update.metadata }, { id: "reply-" + i })
}
console.log({ before, after })
JS
```
