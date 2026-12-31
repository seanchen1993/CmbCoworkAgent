# CmbCoworkAgent 模型输出重复死循环防护：调研进展与落地方案

> 更新时间：2026-12-12  
> 文档用途：沉淀 CmbCoworkAgent 防模型输出/思考死循环的目标、要求、竞品调研结论及本仓库架构接入点，供后续跟进设计与实现。

---

## 一、背景与目标

### 1. 问题背景
在长上下文 Coding Agent 场景下（尤其是接入 GLM、DeepSeek、MiniMax、Qwen 等思考/多模型推理网关时），模型在单轮生成中偶发出现**“复读机 / 重复退化（Repetition Loop）”**现象：
- 在**思考过程（reasoning）**、**正文（text）**或**工具参数（tool_input，最常见如 `Write` 写文件内容）**中反复输出同一段话或口癖（如 `Go. Emit. Now.`、`hmm, hmm, …`）或重复型乱码；
- 或者单次回复里连续吐出大量参数完全相同的工具调用；
- 如果客户端不拦截，模型会一直写满 `maxOutputTokens`（例如 128k 往往要干等 10～20 分钟），整轮输出作废且白烧大量 Token。

真实线上归因（结合智谱 GLM-5 公开复盘与 ZCode 设计文档）：除大模型自回归局部概率塌缩外，高并发长上下文下的推理底座 KV Cache 竞态异常也会诱发注意力退化并把生成推入高置信度死循环；这类问题具有偶发随机性，**丢弃当前坏输出并原样重发请求**后，再次复读的概率极低（ZCode 实测仅 2%～4%），而带着已跑偏的半截输出继续续写/纠偏仍有约 1/3 会继续复读。

### 2. CmbCoworkAgent 的落地目标与硬性要求
1. **纯客户端、模型无关**：不依赖特定推理服务端的私有 SSE 事件或 `logprobs`，必须兼容 CmbCoworkAgent 对接的所有 OpenAI 兼容网关与模型。
2. **全流式通道覆盖**：独立覆盖 `reasoning`（思考）、`text`（正文）、每个 `toolCallId` 的 `tool_input`（工具参数）三路文本流，同时覆盖单轮内重复工具调用。
3. **快速止损 + 低误报**：在数千字符内（而非写满上限后）及时熔断；同时保证长代码、规整 Markdown/CSV 表格、批量 SQL `INSERT` 等合法长输出不误杀。
4. **干净自愈（不污染上下文与 UI）**：命中后立刻掐断当前上游流、回滚 DB 中已落盘的半截消息、通知前端清理已渲染的复读气泡，并从安全检查点**原样重发**（不把坏输出留在历史消息里）。
5. **有界、温和降级**：
   - 给重复重试设**独立上限**（默认最多重发 `2` 次），不与网络断连重试混用导致死循环；
   - 达到上限后停止检测、放行按原样走完，不粗暴杀死会话；
   - 不把模型随机输出退化误判为 Provider/网络故障，不误触发渠道降级；
   - 掐断上游流时必须使用**局部 `AbortController`**，严禁触发外层用户取消信号（`turnAbortSignal`）。
6. **入口覆盖范围**：优先评估如何兼顾桌面主对话、子代理（subagent）、Goal / IM Bot 等后台运行入口。

---

## 二、行业竞品与开源生态调研进展

已对本机 `/Users/chenqiang/Desktop/ai/` 目录下的 10 余款主流 Agent 进行源码级横向调研，核心结论如下：

### 1. 横向对比总览

| 项目 | 是否有单轮流式文本/思考防复读 | 核心实现路线 | 优缺点与参考源码 |
| --- | --- | --- | --- |
| **ZCode**（智谱 v4.2.0） | **有（纯客户端标杆）** | 客户端 `zlib.deflateSync` 压缩比分路检测 + 丢弃原样重发（最多 2 次） | 135 行零外部依赖；覆盖 `reasoning`/`text`/`tool_input` + 单轮 5 次重复工具调用；经过 GLM-5.x 300 条线上复读样本（召回 298/300）和 30 万评测（误报 < 万分之一）标定。源码：`/Users/chenqiang/Desktop/ai/ZCode/apps/zcode-cli/packages/core/src/runtime/helpers/repetition-loop.ts`、`turn-repetition-guard.ts`、`docs/design/v2/loop/model-anomaly-fallbacks.md` |
| **Grok Build**（xAI） | **有（强绑定自家网关）** | 服务端实时检测（`tail_repetition` + `low_logprob`）+ 非标 SSE `response.doom_loop_check` 通知客户端重采样（最多 2 次） | 能拿到服务端 `logprob`，信号最强；但强依赖 xAI 自家推理网关，第三方模型无法使用，且默认只自动恢复 `thinking` 通道。源码：`/Users/chenqiang/Desktop/ai/grok-build/crates/codegen/xai-grok-sampling-types/src/doom_loop.rs` |
| **Hermes-Agent** | **有（纯客户端，偏保守）** | 三层字符串扫描（整行重复 + 60 字滑窗计数 + 锚点双向扩展周期扫描）+ 多行去重率二次校验 | 抗误报能力强（专门豁免了批量 SQL `INSERT`/表格行）；但门槛保守（16,000 字符才首检、尾窗 64,000），不监控 `tool_input`，命中后直接报错中止 turn 而不自动重发。源码：`/Users/chenqiang/Desktop/ai/hermes-agent/agent/repetition_guard.py` |
| **MiMo-Code**（小米） | **有（纯客户端，单轮偏弱）** | 500 token 滑窗严格周期匹配（`p ∈ [4, 25]`、连续 ≥ 20 次、`minDistinct ≥ 3`）+ 保留脏历史塞 `<system-reminder>` | 单轮算法对极短循环/乱码（`<3` 去重 token）和长段落（`>25` token）均漏检，不监控 `tool_input`，每 delta 全量扫描开销大，且保留脏历史易复发。但**跨轮 `loop-streak`（按 thinking SHA-256 裁剪重复历史）**是亮点。源码：`/Users/chenqiang/Desktop/ai/MiMo-Code/packages/cli/src/session/prompt/text-ngram-detection.ts`、`loop-streak.ts` |
| **CoPaw (QwenPaw)** | **无** | 仅工具调用级 `DoomLoopGate`（滑窗 `tool_name + args_hash`，分阶段提示/终止） | 无单轮流式文本/思考防复读。源码：`/Users/chenqiang/Desktop/ai/CoPaw/src/qwenpaw/loop/gates/doom_loop.py` |
| **OpenCode / Roo-Code / KiloCode / ForgeCode / DeepSeek-Harness** | **无** | 仅工具级 Doom Loop 检测（如 Roo-Code `ToolRepetitionDetector`、ForgeCode 支持 `[A,B,C]` 工具序列循环） | 均无单轮流式文本/思考防复读。 |
| **Claude Code / Codex** | **无** | — | 仅服务自家官方模型与推理后端，客户端不做文本复读熔断。 |

### 2. 调研结论
- **90% 的开源 Agent 仍停留在“工具调用级 Doom Loop 检测”**；
- 在不依赖自家推理网关的**纯客户端方案**里，**ZCode 这套方案在简洁度、覆盖面、性能、止损速度和自愈体验上综合最优**；
- **推荐路线**：以 **ZCode 为主骨架**，顺手吸收 **Hermes-Agent 的多行去重率防误报校验**；二期按线上情况补充 **ZCode §4.3（跨轮同参同果提醒）** 与 **MiMo-Code（`loop-streak` 思考哈希历史裁剪）**。

---

## 三、推荐方案设计（分期规划）

### 一期（核心必做）：单轮流式防复读 + 干净重发

#### 1. 检测器设计（参考 ZCode `repetition-loop.ts` + Hermes 防误报）
- **分路独立缓冲**：按 `reasoning`、`text`、每个 `toolCallId` 的 `tool_input` 分路维护状态，避免不同通道互相干扰。
- **规则 A — 流式压缩比检测**：
  - 默认参数（先沿用 ZCode 标定值，后续用 CmbCoworkAgent 真实模型样本回归校准）：
    - 窗口长度：`REPETITION_WINDOW_CHARS = 4_000`
    - 检查步长：`REPETITION_CHECK_STEP_CHARS = 256`（满 4,000 字符后，每新增 256 字符检查一次）
    - 压缩算法：`node:zlib` 的 `deflateSync(utf8Bytes, { level: 6 })`
    - 压缩比阈值：`compressedBytes / rawBytes < 0.08`
    - 内存上限：单路 buffer 超过 `16_000` 字符时裁剪为最近 `8_000` 字符。
  - **叠加 Hermes 防误报二次校验**：
    - 当 `ratio < 0.08` 命中时，若窗口内存在多行结构（非空行数量 `>= 5`），额外检查去重行数占比：`uniqueNonEmptyLines / nonEmptyLines <= 0.5` 才确认触发（豁免每行 ID/数据不同但前缀模板高度一致的批量 SQL、表格、日志等）。
- **规则 B — 单轮重复工具调用检测**：
  - 同一次模型回复中，`toolName + stableJson(input)` 完全相同的工具调用达到 **5 次**时，直接判定为重复循环（优先在工具真正调度执行前拦截）。
- **能力边界（需知悉）**：
  - 可稳定拦截：文本/思考/工具参数逐字或整段复读、重复型乱码（如 ``、`aaaa`、固定乱码片段刷屏）。
  - 无法拦截：**高熵纯随机乱码**（每次输出完全不同的随机字符/多语种火星文，压缩比通常在 `0.5~0.9+`）。若未来遇到此类问题，需另行评估字符集/乱码比例规则。

#### 2. 异常与重试策略
- 命中后抛出带可恢复标记的 `ModelRepetitionLoopError`（`code: "model_repetition_loop"`、`retryable: true`，携带 `stream`、`kind`、`compressionRatio`、`generatedChars`、截断 80 字符的 `unitPreview`）。
- 同一请求链最多因重复重发 **2 次**（配置项支持设为 `0` 关闭）；一次正常完成后计数清零。
- 重发期间通过现有通道向前端展示清晰提示（如 `"检测到模型输出陷入重复，正在重试"`），并记录结构化告警日志（含 `stream`、`compressionRatio`、`generatedChars`、`resendNumber`、`unitPreview`）。

### 二期（按需演进）：跨轮死循环治理
1. **同参同果提醒（借鉴 ZCode §4.3）**：维护本 turn 最近 10 个已结算工具批次的 `toolName + stableJson(input) + sha256(result)`，首次重复即注入 `<system-reminder>` 提醒模型换思路（对轮询/状态查询类工具设白名单）。
2. **多轮思考卡死裁剪（借鉴 MiMo-Code `loop-streak`）**：对连续 3 轮 `reasoning` 哈希完全相同的 assistant 步骤，在请求层动态裁剪中间重复历史（不破坏落盘记录）。

---

## 四、CmbCoworkAgent 现有基座摸底与接入点分析

经过代码核查，CmbCoworkAgent **已经具备最关键的“流回滚 + 清理前端废气泡 + 从检查点重发”基础设施**，整体落地复杂度为**低～中**：

### 1. 可直接复用的现有能力
- **主进程流重试与 DB/UI 回滚**：`src/main/ipc/agent.ts`（约 L5590-L5665）
  - 已有 `attempt.rollback()`（回滚 DB 写入）、`discardPendingStreamTranscriptMessages()`、向渲染进程发送 `stream_retry_reset`（携带 `discardedMessageIds` / `restoredMessages`）；
  - 已有 `retryStreamAfterDisconnect()`、`isResumableStreamFailure()`，且已有针对 `isEmptyModelResponseError()` 的同类非网络异常重试范式可直接参照。
- **流转换器与前端清理**：
  - `src/main/agent/stream-converter.ts`（约 L380-L395）：`resetStreamAttempt()` 已支持按 `discardedMessageIds` 清理缓存状态；
  - `src/renderer/src/lib/electron-transport.ts`（约 L2143-L2160、L3347+）与 `src/renderer/src/lib/thread-context.tsx`（约 L4517+）：已完整处理 `stream_retry_reset` 并清除界面上的半截气泡。
- **模型流式封装与取消链路**：
  - `src/main/agent/runtime.ts`（约 L5082-L5125）：统一构建 `ChatOpenAI` 及其自定义 `completions` 子类（`DeepSeekChatOpenAICompletions`、`InterleavedThinkingChatOpenAICompletions`、`ReasoningDisplayChatOpenAICompletions`、`ToolCallAwareChatOpenAICompletions`），并挂载了 `withModelResponseDiagnostics(withModelStreamCancellation(modelFetch))`。
  - `src/main/agent/standard-turn-stream.ts`：`StandardTurnStreamConsumer` 负责非主窗口的标准 turn 流消费。

### 2. 两种挂载方案对比（待最终定案）

| 维度 | 方案 A：挂在流消费层（`agent.ts` / `StandardTurnStreamConsumer`） | 方案 B：挂在模型流式层（`runtime.ts` 自定义 `completions` / 统一 stream wrapper） |
| --- | --- | --- |
| **改动面** | 小，直接与现有 `retryStreamAfterDisconnect` 衔接 | 稍大，需理清局部 `AbortController` 与 LangGraph `wrapModelCall` / 外层 `retryStreamAfterDisconnect` 的协作边界 |
| **覆盖范围** | 仅覆盖接入的消费端（主窗口，需单独补 subagent / goal / bot） | **一次覆盖所有入口**（主窗口、子代理、Goal、IM Bot、压缩等，可按 `purpose` 决定是否启用） |
| **工具参数流检测** | 依赖 LangGraph `messages` chunk 中 `tool_call_chunks` 的透出 | 直接在模型 chunk 产出点观测，最贴近原始流，延迟最低 |
| **前端气泡清理** | 直接复用现有 `stream_retry_reset` | 若在 `wrapModelCall` 内重试需额外触发 `stream_retry_reset`；若抛给外层 `retryStreamAfterDisconnect` 则天然复用 |

> **建议**：优先调研「**在 `completions` 层做流式检测 + 局部 abort 并抛出 `ModelRepetitionLoopError`，由外层现有的 `retryStreamAfterDisconnect`（及 subagent/standard-turn 等价重试点）负责回滚气泡和原样重发**」的混合方案——既保证检测统一覆盖所有模型子类，又能 100% 复用现有 `stream_retry_reset` 回滚链路。

---

## 五、交给 GPT 继续跟进的工作清单

1. **确认挂载架构与全入口行为**：
   - 核查 `src/main/agent/runtime.ts` 中各类 `*ChatOpenAICompletions` 的 `_streamResponseChunks` 实现，确认能否通过统一基类/包装器挂载 `RepetitionLoopDetector`；
   - 核查 `src/main/ipc/agent.ts` 中 `isResumableStreamFailure`、`retryStreamAfterDisconnect` 以及 `StandardTurnStreamConsumer`、subagent、goal runner 的错误处理路径，确认抛出 `ModelRepetitionLoopError` 后每条路径是否都能正确回滚并重发（且不触发 `turnAbortSignal`、不触发渠道降级）。
2. **编写核心模块**：
   - 新增 `src/main/agent/repetition-loop-detector.ts`（实现 ZCode zlib 压缩比检测 + Hermes 多行去重率防误报 + 单轮重复工具调用检测 + `ModelRepetitionLoopError`）；
   - 将检测器接入模型流式链路，并维护单请求链独立的 `repetitionLoopRetries` 计数（默认上限 `2`，达上限后本次请求禁用检测放行）。
3. **补齐测试与回归验证**：
   - 检测器单测：覆盖 `reasoning`/`text`/`tool_input` 复读、重复型乱码、单轮 5 次重复工具调用、长代码/规整表格/批量 SQL `INSERT` 零误报、超长输出内存裁剪；
   - 集成测试：验证命中后正确触发局部 abort、`attempt.rollback()`、`stream_retry_reset`（前端清掉半截废气泡）、原样重发、超过 2 次后放行不死循环；
   - （可选）拿线上 DeepSeek / MiniMax / GLM 真实长输出样本跑一遍阈值校准，确认 `4000 / 256 / 0.08` 无误报。
