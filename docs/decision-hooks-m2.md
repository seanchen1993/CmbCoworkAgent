# M2 决策钩子与 decision_check 验收报告

## 在工作区启用

先配置决策服务地址和密钥，可通过启动环境中的 `CMB_JEV_BASE_URL` 和 `CMB_JEV_API_KEY` 提供。密钥不要写进钩子文件。在「设置 → 任务运行 → 异常检测模式」选择 `active`。如设置了环境变量 `CMB_JEV_MODE`，它会优先于界面设置。

在工作区根目录创建 `.cmbdevclaw/hooks/`。按需要保存下面任一文件，也可以同时保存两个。项目没有这些配置时不会自动检查。示例规则只存在于配置和测试中，宿主不解析 Java。

### 回合结束时要求修订

保存为 `.cmbdevclaw/hooks/transaction-stop.json`。

```json
{
  "event": "Stop",
  "type": "decision",
  "prompt": "只判断本次变更新增或保留的行为。Spring @Transactional 事务方法内禁止直接调用 Kafka 客户端发送消息，包括 kafkaTemplate.send。发布应用事件，由 @TransactionalEventListener 在事务提交后发送消息，符合规范。忽略补丁中已删除的代码。",
  "files": ["**/*.java"],
  "includeDiff": true,
  "minConfidence": 0.85,
  "timeout": 5000,
  "fallback": "allow",
  "onBlock": {
    "reason": "请将事务方法内直接发送 Kafka 消息的代码移到事务提交后的事件监听器。"
  }
}
```

### 调用提交命令前检查

保存为 `.cmbdevclaw/hooks/transaction-commit.json`。

```json
{
  "event": "PreToolUse",
  "matcher": "execute",
  "if": "execute(git commit*)",
  "type": "decision",
  "prompt": "只判断本次变更新增或保留的行为。Spring @Transactional 事务方法内禁止直接调用 Kafka 客户端发送消息，包括 kafkaTemplate.send。发布应用事件，由 @TransactionalEventListener 在事务提交后发送消息，符合规范。忽略补丁中已删除的代码。",
  "files": ["**/*.java"],
  "includeDiff": true,
  "minConfidence": 0.85,
  "timeout": 5000,
  "fallback": "allow",
  "onBlock": {
    "reason": "请先将 Kafka 消息发送移到事务提交后的事件监听器，再提交。"
  }
}
```

该条件匹配智能体通过 `execute` 发起、以 `git commit` 开头的命令。其他终端、别名和复合命令不在这个匹配条件的保证范围内。删除文件或将 `enabled` 设为 `false` 即可停用。

## 判断与上下文

- `active` 执行判断并按结果拦截。`shadow` 记录判断并始终放行。`off` 不请求服务。关闭、未配置、超时、网络或响应异常时按 `fallback` 回退，默认放行。需要严格阻断时可选 `block`。异步钩子不会阻止当前操作。
- 单个 `prompt` 会生成“是否违规”的 `noul` 问题。也可以提供与下方工具相同的 `questions`。任意 `noul` 值达到阈值，或 `choice` 为 `violation` 且置信度达到阈值时，判断为违规。`score` 只提供评分。阈值大于 0 且不超过 1，默认 0.85。
- 命令标准输入、HTTP 请求体和两类模型输入都可读取 `changed_files`，完成事件另保留 `stop_context.changedFiles`。路径来自本轮成功的写入、编辑、上传和可归因的前台 shell 改动，按工作区相对路径去重。后台命令、超出追踪预算或无法归因的改动可能缺失。文件列表不写入环境变量。
- `files` 按路径匹配。未开启差异提取时也可以匹配工具目标文件。`includeDiff` 默认关闭，开启后仅检查本轮命中的文件，没有命中直接放行。按文件读取相对 HEAD 的差异，包含暂存和未暂存内容，保留约 12 行上下文。若同一文件原有用户改动，补丁中也可能包含这些行。未跟踪文件和非 Git 工作区使用受限文本片段。差异总计最多 8,000 字符，按文件均分并保留头尾。超大改动可能缺少关键行。
- `decision` 和 `prompt` 都支持可选的 `contextCommand`，执行目录、解释器和标准输入沿用命令钩子。成功且输出为空时跳过模型，非空输出放入 `collected_context`，最多 8,000 字符。同时提供差异时，采集内容最多 3,000 字符。采集失败时按 `fallback` 处理。只使用可信命令。差异和采集输出会发送给配置的模型服务。
- Stop 打回后，如果本轮有已记录文件，修订结束时按文件路径和完整内容哈希比较。指纹相同会提示并停止重复修订。没有文件记录或无法可靠读取时保留原有修订次数上限，避免影响纯文本修订。

## 调用 decision_check

主会话和普通任务子代理可以按需调用，仍受运行环境的工具白名单限制。输入示例如下。

```json
{
  "state": { "text": "待评估的材料" },
  "questions": {
    "complete": { "type": "noul", "instructions": "材料是否完整？" },
    "category": {
      "type": "choice",
      "instructions": "选择材料的类别。",
      "criteria": { "request": "请求", "reply": "回复" }
    },
    "clarity": {
      "type": "score",
      "instructions": "评价表达清晰度。",
      "criteria": ["不清晰", "一般", "清晰"]
    }
  },
  "timeoutMs": 1500
}
```

`state` 可传文本或对象，沿用 M1 输入裁剪。每次可提交 1 至 12 个命名问题。`timeoutMs` 可省略，范围为 200 至 10,000 毫秒。返回 JSON 字符串，包含 `ok`、`mode` 和 `latencyMs`。成功时读取 `answers`，失败时读取 `reason`，例如 `off`、`unconfigured` 或 `timeout`。工具只返回判断，不自动执行阻断。

## 实现文件

以下路径相对于 `src/main/`。

| 范围 | 新增 | 修改 |
| --- | --- | --- |
| 决策协议与问题校验 | `decision/questions.ts` | `decision/client.ts`、`decision/policy.ts` |
| 配置、执行与日志 | `hooks/evaluation-config.ts`、`hooks/decision-runner.ts`、`hooks/changed-files.ts` | `hooks/types.ts`、`hooks/runner.ts`、`hooks/log-record.ts`、`hook-catalog/reader.ts`、`storage.ts`、`ipc/hooks.ts` |
| 文件追踪、修订和工具注册 | `agent/tools/decision-check-tool.ts` | `agent/runtime.ts`、`agent/local-sandbox.ts`、`agent/tool-hooks.ts`、`agent/skill-lifecycle/completion-hooks.ts`、`ipc/agent.ts`、`ipc/stop-hook-context.ts`、`services/im/remote-runner.ts` |
| 测试 | `hooks/decision-runner.test.ts`、`hooks/decision-workspace.test.ts`、`agent/tools/decision-check-tool.test.ts` | 无 |

本报告位于 `docs/decision-hooks-m2.md`。未更改依赖或默认启用任何业务规则。

## 验证结果

在本机 macOS 上执行以下命令，退出码均为 0。

```sh
npx vitest run --maxWorkers=3 src/main/decision src/main/hooks src/main/hook-catalog src/main/agent/tools/decision-check-tool.test.ts src/main/ipc/stop-hook-context.test.ts src/main/agent/runtime-tool-allowlist.test.ts src/main/agent/skill-lifecycle src/main/agent/local-sandbox-background-settlement.test.ts src/main/agent/stream-health-guard.test.ts src/main/agent/turn-completion-integrity.test.ts src/main/agent/side-tool-cancellation.test.ts src/main/agent/tool-strategy.test.ts src/main/agent/shell-file-effects.test.ts
npm run test:hooks
npm run typecheck
npx eslint $(git diff --name-only -- '*.ts') $(git ls-files --others --exclude-standard -- '*.ts') --format json --output-file /tmp/m2-eslint-867bd.json
git diff --check
```

| 检查 | 结果 |
| --- | --- |
| Vitest 相关单元和集成测试 | 24 个文件全部通过。371 项通过，0 项失败，1 项仅限 Windows 的沙箱测试跳过。M2 新增的 28 项全部通过。 |
| `npm run test:hooks` | 3 个 Vitest 文件的 16 项测试通过，后续 9 个测试脚本均成功，日志共 215 行 PASS。两次运行的用例有重叠，不合并计数。 |
| `npm run typecheck` | 主进程和渲染进程的 TypeScript 检查均通过。 |
| ESLint | 仅检查本次涉及的 23 个 TypeScript 文件，0 个错误，5,403 条 `prettier/prettier` 格式警告。对照新增文件和 `git diff -U0`，警告位置均在本次变更行之外。没有执行批量修复。 |
| `git diff --check` | 通过，无输出。 |

工作区测试实际创建临时 Git 仓库、加载 JSON 配置、写入文件、执行 shell 命令和 `git commit --dry-run`。决策服务和提示词模型使用模拟响应。测试验证了非 Java 改动跳过、违规打回、相同内容停止重试、修复后放行，以及已暂存改动的提交前检查。真实服务对项目代码的判断准确率未在本次验证中测量，建议先用 `shadow` 观察项目样本。
