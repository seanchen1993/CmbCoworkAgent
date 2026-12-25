import { mockDecisionTurn, choiceAnswer } from "../decision/test-fixtures"
import { recentDecisions } from "../decision/policy"
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  isVisibleTranscriptMessage,
  isWorkflowPlumbingTranscriptContent
} from "../../shared/checkpoint-transcript"
import {
  DEFAULT_MAX_COMPLETION_RETRIES,
  clearTurnCompletionGateState,
  collectUnfinishedTodos,
  createTurnCompletionGateMiddleware,
  describeTurnCompletionFailure,
  inspectFinalAssistantMessage,
  readFinishSignal,
  readTurnCompletionGateReport,
  resetObservedFinishSignalsForTest,
  type TurnCompletionGateOptions
} from "./turn-completion-integrity"

/**
 * The bug this file pins: LangChain's ReactAgent ends a turn whenever the last
 * AIMessage has no tool_calls, and CmbCowork read that graph exit as "the
 * user's task succeeded". Every case below is a real reproduction from the
 * report — a turn that used to end as ✅ 任务完成 with nothing useful produced.
 */

const THREAD = "thread-under-test"
const RUN = "run-token-1"

/** `null` models a graph running without a thread id (no configurable key). */
function runtime(threadId: string | null): { configurable: Record<string, unknown> } {
  return { configurable: threadId ? { thread_id: threadId } : {} }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type HookResult = any

async function runGate(
  state: { messages: BaseMessage[]; todos?: unknown },
  options: TurnCompletionGateOptions = {},
  threadId: string | null = THREAD
): Promise<HookResult> {
  const middleware = createTurnCompletionGateMiddleware({
    ownerRunToken: RUN,
    ...options
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any
  const afterModel = middleware.afterModel
  const hook = typeof afterModel === "function" ? afterModel : afterModel.hook
  return await hook(state, runtime(threadId))
}

function jumpedToModel(result: HookResult): boolean {
  return result?.jumpTo === "model" && Array.isArray(result?.messages)
}

/** The recovery message must be a HumanMessage: LangChain's afterModel router
 * short-circuits to END when `messages.at(-1)` is a tool-call-free AIMessage,
 * BEFORE it ever looks at `jumpTo`. Appending a non-AI message is what makes
 * the jump reachable at all. */
function injectedHumanText(result: HookResult): string {
  const message = result.messages[0]
  expect(HumanMessage.isInstance(message)).toBe(true)
  return typeof message.content === "string" ? message.content : ""
}

function aiMessage(
  content: AIMessage["content"],
  metadata: Record<string, unknown> = {},
  extra: Record<string, unknown> = {}
): AIMessage {
  return new AIMessage({
    content,
    response_metadata: { model_name: "test-model", ...metadata },
    ...extra
  } as ConstructorParameters<typeof AIMessage>[0])
}

function toolResultThen(final: AIMessage): BaseMessage[] {
  return [
    new HumanMessage("看一下这个文件"),
    new AIMessage({
      content: "",
      tool_calls: [{ name: "read_file", args: { file_path: "a.ts" }, id: "call_1" }]
    }),
    new ToolMessage({ content: "file contents", tool_call_id: "call_1" }),
    final
  ]
}

beforeEach(() => {
  clearTurnCompletionGateState(THREAD, RUN)
  resetObservedFinishSignalsForTest()
})

describe("opt-in transport delivery check", () => {
  it("keeps the ordinary empty-response contract when no delivery check is supplied", async () => {
    const result = await runGate({ messages: [aiMessage("", { finish_reason: "stop" })] })
    expect(injectedHumanText(result)).toContain("empty_response")
  })

  it("reuses the bounded recovery and failure report for a missing formal delivery", async () => {
    const state = { messages: [aiMessage("Done", { finish_reason: "stop" })] }
    const options = {
      checkFinalDelivery: () => "Send the actual result through the provided tool."
    }
    for (let attempt = 0; attempt < DEFAULT_MAX_COMPLETION_RETRIES; attempt++) {
      const result = await runGate(state, options)
      expect(jumpedToModel(result)).toBe(true)
      const reminder = injectedHumanText(result)
      expect(reminder).toContain("missing_delivery")
      expect(reminder).toContain("Send the actual result")
      expect(isWorkflowPlumbingTranscriptContent(reminder)).toBe(true)
    }
    expect(await runGate(state, options)).toBeUndefined()
    expect(readTurnCompletionGateReport(THREAD, RUN)).toMatchObject({
      retriesUsed: DEFAULT_MAX_COMPLETION_RETRIES,
      unresolved: { defect: "missing_delivery" }
    })
  })

  it("accepts an empty private final only after the transport confirms a real delivery", async () => {
    const messages = toolResultThen(aiMessage("", { finish_reason: "stop" }))
    let inspected: readonly BaseMessage[] | undefined
    const result = await runGate(
      { messages },
      {
        checkFinalDelivery: (current) => {
          inspected = current
          return undefined
        }
      }
    )
    expect(inspected).toBe(messages)
    expect(result).toBeUndefined()
    expect(readTurnCompletionGateReport(THREAD, RUN)?.unresolved).toBeNull()
  })

  it("still enforces unfinished todos after a confirmed explicit delivery", async () => {
    const result = await runGate(
      {
        messages: [aiMessage("", { finish_reason: "stop" })],
        todos: [{ content: "Verify the delivered file", status: "in_progress" }]
      },
      { checkFinalDelivery: () => undefined }
    )
    expect(injectedHumanText(result)).toContain("Verify the delivered file")
    expect(readTurnCompletionGateReport(THREAD, RUN)?.todoNudgesUsed).toBe(1)
  })

  it.each(["length", "tool_calls"])("does not waive the %s protocol defect", async (finish) => {
    let calls = 0
    const result = await runGate(
      { messages: [aiMessage("Result", { finish_reason: finish })] },
      {
        checkFinalDelivery: () => {
          calls++
          return undefined
        }
      }
    )
    expect(jumpedToModel(result)).toBe(true)
    expect(calls).toBe(0)
  })

  it("does not check while tools are pending or when the graph has no foreground owner", async () => {
    let calls = 0
    const checkFinalDelivery = () => {
      calls++
      return "Missing delivery"
    }
    expect(
      await runGate(
        {
          messages: [
            new AIMessage({
              content: "",
              tool_calls: [{ id: "send", name: "send", args: {} }]
            })
          ]
        },
        { checkFinalDelivery }
      )
    ).toBeUndefined()
    expect(
      await runGate(
        { messages: [aiMessage("Done", { finish_reason: "stop" })] },
        {
          ownerRunToken: undefined,
          checkFinalDelivery
        }
      )
    ).toBeUndefined()
    expect(calls).toBe(0)
  })
})

describe("final message inspection", () => {
  it("accepts a genuine final answer, however short", () => {
    // A terse reply is NOT a defect. The gate judges protocol, never prose
    // length — "完成了" is a legitimate answer and must still end the turn.
    const inspection = inspectFinalAssistantMessage(aiMessage("完成了", { finish_reason: "stop" }))
    expect(inspection.defect).toBeNull()
  })

  it("flags an empty reply that follows a tool result", () => {
    const inspection = inspectFinalAssistantMessage(aiMessage("", { finish_reason: "stop" }))
    expect(inspection.defect).toBe("empty_response")
  })

  it("flags a reply that only contains reasoning", () => {
    const inspection = inspectFinalAssistantMessage(
      aiMessage([{ type: "thinking", thinking: "let me consider the file…" }], {
        finish_reason: "stop"
      })
    )
    expect(inspection.defect).toBe("reasoning_only")
  })

  it.each([
    "<think>pending</think>",
    "<think>unfinished",
    "<think>one</think> <think>two</think>",
    [{ type: "text", text: "<think>cross-" }, { type: "text", text: "block</think>" }]
  ].map(content => ({ content })))("recognizes inline reasoning without an answer", ({ content }) => {
    expect(inspectFinalAssistantMessage(aiMessage(content)).defect).toBe("reasoning_only")
  })

  it.each(["reasoning", "reasoning_content"])("recognizes reasoning in additional_kwargs.%s", key => {
    const msg = aiMessage("", {}, { additional_kwargs: { [key]: "considering" } })
    expect(inspectFinalAssistantMessage(msg).defect).toBe("reasoning_only")
  })

  it("checks a single tagged thought once when only the stream reported length", () => {
    const loop = "继续核对。".repeat(200)
    const closed = `<think>${loop}</think>`
    for (const [content, reasoning] of [
      ["", closed],
      [closed, `<think>${loop}`],
      [closed, closed]
    ]) {
      const msg = aiMessage(content, {}, { additional_kwargs: { reasoning } })
      expect(inspectFinalAssistantMessage(msg, { streamFinishReason: "length" })).toMatchObject({
        defect: "repetitive_truncation",
        recoveredRepetition: true
      })
      expect(inspectFinalAssistantMessage(msg, { streamFinishReason: "stop" }).defect).toBe(
        "reasoning_only"
      )
      expect(msg.additional_kwargs.reasoning).toBe(reasoning)
    }
  })

  it("does not combine or override ambiguous tagged thoughts to infer a loop", () => {
    const loop = "继续核对。".repeat(200)
    const closed = `<think>${loop}</think>`
    const short = `<think>${loop.slice(0, 300)}</think>`
    for (const [content, reasoning] of [
      [short, short],
      ["", `<think>先检查</think>${closed}`],
      [`<think>先检查</think>${closed}`, ""],
      ["", `<think>先检查</think>${loop}`],
      ["<think>其他思考</think>", closed]
    ]) {
      const msg = aiMessage(content, {}, { additional_kwargs: { reasoning } })
      expect(inspectFinalAssistantMessage(msg, { streamFinishReason: "length" }).defect).toBe(
        "reasoning_only"
      )
    }
    const extra = { additional_kwargs: { reasoning: closed } }
    const final = aiMessage("已核对。", {}, extra)
    expect(inspectFinalAssistantMessage(final, { streamFinishReason: "length" }).defect).toBeNull()
    for (const finish_reason of ["stop", "length"]) {
      const msg = aiMessage("", { finish_reason }, extra)
      expect(inspectFinalAssistantMessage(msg, { streamFinishReason: "length" }).defect).toBe(
        "reasoning_only"
      )
    }
  })

  it.each(["<think>considering</think>Done", "Use `<think>` here", "```xml\n<think>sample</think>\n```"])(
    "accepts an actual answer or literal markup", text => {
      expect(inspectFinalAssistantMessage(aiMessage(text)).defect).toBeNull()
    }
  )

  it("stops a length-capped loop immediately without prompting the model to repeat it", async () => {
    const text = "我需要继续确认文件是否已经更新。".repeat(75) + "我需要"
    for (const content of [text, `<think>${text}</think>`]) {
      const msg = aiMessage(content, { finish_reason: "length" })
      expect(await runGate({ messages: [msg] })).toBeUndefined()
      expect(readTurnCompletionGateReport(THREAD, RUN)).toMatchObject({
        retriesUsed: 0, unresolved: { defect: "repetitive_truncation" }
      })
    }
    for (const answer of [`\`\`\`js\n${"longVariable++\n".repeat(100)}`, "| 合计 | 2 |\n".repeat(100)]) {
      expect(inspectFinalAssistantMessage(aiMessage(answer, { finish_reason: "length" })).defect).toBe("length_truncated")
    }
    expect(inspectFinalAssistantMessage(aiMessage(text, { finish_reason: "stop" })).defect).toBeNull()
  })

  it.each(["message", "stream"])(
    "keeps original retry counts except for supplemental truncation via %s",
    async (source) => {
      const metadata = source === "message" ? { finish_reason: "length" } : {}
      const msg = aiMessage("重复输出".repeat(150), metadata)
      await runGate({ messages: [msg] }, {
        streamFinishReasons: source === "stream" ? new WeakMap([[msg, "length"]]) : undefined
      })
      const reason = describeTurnCompletionFailure(readTurnCompletionGateReport(THREAD, RUN)!)
      expect(reason).toContain("已停止自动续写")
      expect(reason).toContain("未完成")
      if (source === "message") expect(reason).toContain("已重试 0 次")
      else expect(reason).not.toContain("已重试")
    }
  )

  it("flags a length-truncated answer", () => {
    const inspection = inspectFinalAssistantMessage(
      aiMessage("第一步是修改 runtime.ts，第二", { finish_reason: "length" })
    )
    expect(inspection.defect).toBe("length_truncated")
  })

  it("flags finish_reason=tool_calls with nothing parsed", () => {
    const inspection = inspectFinalAssistantMessage(
      aiMessage("正在读取文件", { finish_reason: "tool_calls" })
    )
    expect(inspection.defect).toBe("unparsed_tool_call")
  })

  it("flags a raw provider tool call that never became a structured call", () => {
    const inspection = inspectFinalAssistantMessage(
      new AIMessage({
        content: "",
        response_metadata: { model_name: "test-model", finish_reason: "stop" },
        additional_kwargs: {
          tool_calls: [
            {
              id: "call_1",
              type: "function" as const,
              // Truncated argument JSON — the reason it never became a
              // normalized tool_call in the first place.
              function: { name: "read_file", arguments: '{"file_path": "a.t' }
            }
          ]
        }
      })
    )
    expect(inspection.defect).toBe("unparsed_tool_call")
  })

  it("flags a tool call the model wrote as plain text", () => {
    const inspection = inspectFinalAssistantMessage(
      aiMessage('<tool_call>{"name": "read_file"}</tool_call>', { finish_reason: "stop" })
    )
    expect(inspection.defect).toBe("textual_tool_call")
  })

  it("still flags a call emitted on its own line after some prose", () => {
    const inspection = inspectFinalAssistantMessage(
      aiMessage('好的，我来读取文件：\n<tool_call>{"name": "read_file"}</tool_call>', {
        finish_reason: "stop"
      })
    )
    expect(inspection.defect).toBe("textual_tool_call")
  })

  it.each([
    '<｜DSML｜tool_calls>\n<｜DSML｜invoke name="edit_file">',
    "Notification 正确。现在编辑 ServicesReport。插入点在 jackson-core-asl 前：</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>",
    "现在编辑 ServicesReport：</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>",
    String.raw`现在编辑 ServicesReport：\</｜DSML｜parameter>\</｜DSML｜invoke>\</｜DSML｜tool\_calls>`,
    '<|DSML|tool_calls>\n<|DSML|invoke name="edit_file">',
    '<｜DSML｜ tool_calls>\n<｜DSML｜ invoke name="edit_file">'
  ])("flags DSML tool syntax leaked into a final answer: %s", (content) => {
    expect(inspectFinalAssistantMessage(aiMessage(content, { finish_reason: "stop" })).defect).toBe(
      "textual_tool_call"
    )
  })

  // 这个产品的用户就是开发者，问的就是工具调用怎么解析。误判的终点是把一个
  // 正确回合判成失败——比漏判贵得多，所以下面每一种都必须放行。
  it.each([
    ["行内代码引用标签", "该解析器通过匹配 `<tool_call>` 标签识别工具调用。"],
    [
      "引用块中的日志示例",
      '日志中的错误格式如下：\n> <tool_call>{"name":"read_file"}</tool_call>\n这只是引用的日志。'
    ],
    ["嵌套引用中的标签", '  > > <invoke name="read_file">'],
    ["列表内引用中的标签", '- > <tool_call>{"name":"read_file"}</tool_call>'],
    ["句中裸提及标签", "代码里判断的是 <function=foo> 这种写法，注意不要漏掉闭合。"],
    ["DSML 行内代码", "异常尾部是 `</｜DSML｜invoke></｜DSML｜tool_calls>`。"],
    [
      "DSML 围栏示例",
      "```xml\n<｜DSML｜tool_calls>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>\n```"
    ],
    [
      "DSML 引用日志",
      "引用的日志：\n> </｜DSML｜parameter>\n> </｜DSML｜invoke>\n> </｜DSML｜tool_calls>"
    ],
    ["DSML 嵌套列表引用", "- > > </｜DSML｜invoke></｜DSML｜tool_calls>"],
    ["DSML 有序列表引用", "1. > </｜DSML｜invoke></｜DSML｜tool_calls>"],
    ["DSML 括号有序列表引用", "1) > </｜DSML｜invoke></｜DSML｜tool_calls>"],
    ["DSML 单个标签的正常提及", "模型使用 <｜DSML｜tool_calls> 标记工具调用。"],
    [
      "围栏代码块里的示例",
      '下面是模型误发的形态：\n```\n<tool_call>{"name":"x"}</tool_call>\n```\n应当被识别并重试。'
    ],
    [
      "解释参数结构",
      '你可以调用 read_file 工具，参数是 {"file_path": "a.ts"}，name/arguments 都是必填的。'
    ]
  ])("does not flag %s", (_label, content) => {
    expect(
      inspectFinalAssistantMessage(aiMessage(content, { finish_reason: "stop" })).defect
    ).toBeNull()
  })

  it("treats a missing finish signal as EOF only for models known to send one", () => {
    const noSignal = aiMessage("Now I will call read_file to check the config…")
    // Nothing observed yet for this model → cannot judge, must not fail.
    expect(inspectFinalAssistantMessage(noSignal).defect).toBeNull()

    // One well-formed response teaches the gate that this model reports a
    // finish_reason; a later reply without one is then a truncated stream.
    inspectFinalAssistantMessage(aiMessage("好的", { finish_reason: "stop" }))
    expect(inspectFinalAssistantMessage(noSignal).defect).toBe("missing_finish_signal")
  })

  it("never flags a provider that reports no name", () => {
    inspectFinalAssistantMessage(
      new AIMessage({ content: "ok", response_metadata: { finish_reason: "stop" } })
    )
    const anonymous = new AIMessage({ content: "继续", response_metadata: {} })
    expect(inspectFinalAssistantMessage(anonymous).defect).toBeNull()
  })

  it("reads the finish signal under any integration's key", () => {
    expect(readFinishSignal(aiMessage("x", { finish_reason: "STOP" }))).toBe("stop")
    expect(readFinishSignal(aiMessage("x", { stop_reason: "end_turn" }))).toBe("end_turn")
    expect(readFinishSignal(aiMessage("x", { done_reason: "stop" }))).toBe("stop")
    expect(readFinishSignal(aiMessage("x"))).toBeNull()
  })
})

describe("gate: reported reproductions", () => {
  it('tool → ai("") continues instead of ending the turn', async () => {
    const result = await runGate({
      messages: toolResultThen(aiMessage("", { finish_reason: "stop" }))
    })
    expect(jumpedToModel(result)).toBe(true)
    expect(injectedHumanText(result)).toContain("空的")
    // The turn is still recoverable, so nothing is recorded as unresolved yet.
    expect(readTurnCompletionGateReport(THREAD, RUN)?.unresolved).toBeNull()
  })

  it('tool → ai("继续", finish_reason=null) continues', async () => {
    inspectFinalAssistantMessage(aiMessage("好的", { finish_reason: "stop" }))
    const result = await runGate({
      messages: toolResultThen(aiMessage("继续"))
    })
    expect(jumpedToModel(result)).toBe(true)
    expect(injectedHumanText(result)).toContain("中断")
  })

  it("partial text then EOF without a finish reason continues", async () => {
    inspectFinalAssistantMessage(aiMessage("好的", { finish_reason: "stop" }))
    const result = await runGate({
      messages: [new HumanMessage("看下配置"), aiMessage("Now I will call read_file...")]
    })
    expect(jumpedToModel(result)).toBe(true)
  })

  it("finish_reason=length asks the model to continue, not to restart", async () => {
    const result = await runGate({
      messages: [
        new HumanMessage("写个方案"),
        aiMessage("方案第一步是", { finish_reason: "length" })
      ]
    })
    expect(jumpedToModel(result)).toBe(true)
    const prompt = injectedHumanText(result)
    expect(prompt).toContain("截断")
    expect(prompt).toContain("不要重复")
  })

  it("finish_reason=tool_calls with no parsed call continues", async () => {
    const result = await runGate({
      messages: [new HumanMessage("读文件"), aiMessage("好的", { finish_reason: "tool_calls" })]
    })
    expect(jumpedToModel(result)).toBe(true)
    expect(injectedHumanText(result)).toContain("没有被正确解析")
  })

  it("a normal tool call is left alone — the loop already continues", async () => {
    const result = await runGate({
      messages: [
        new HumanMessage("读文件"),
        new AIMessage({
          content: "",
          response_metadata: { model_name: "test-model", finish_reason: "tool_calls" },
          tool_calls: [{ name: "read_file", args: {}, id: "call_1" }]
        })
      ]
    })
    expect(result).toBeUndefined()
  })

  it("a valid final answer after a tool call ends the turn", async () => {
    const result = await runGate({
      messages: toolResultThen(aiMessage("文件里定义了三个导出函数。", { finish_reason: "stop" }))
    })
    expect(result).toBeUndefined()
    expect(describeTurnCompletionFailure(readTurnCompletionGateReport(THREAD, RUN)!)).toBeNull()
  })

  it("a valid final answer with no tools at all ends the turn", async () => {
    const result = await runGate({
      messages: [
        new HumanMessage("你好"),
        aiMessage("你好，有什么可以帮你？", { finish_reason: "stop" })
      ]
    })
    expect(result).toBeUndefined()
  })
})

describe("gate: bounded retries", () => {
  it("shares the truncation chance across defect types and restores it after a clean end", async () => {
    const empty = { messages: [aiMessage("", { finish_reason: "stop" })] }
    const thinking = { messages: [aiMessage("<think>还在推理", { finish_reason: "length" })] }
    const cutoff = { messages: [aiMessage("写到一半", { stop_reason: "max_tokens" })] }
    expect(injectedHumanText(await runGate(empty))).toContain("1/5")
    expect(injectedHumanText(await runGate(thinking))).toContain("1/1")
    expect(injectedHumanText(await runGate(empty))).toContain("3/5")
    expect(await runGate(cutoff)).toBeUndefined()
    expect(readTurnCompletionGateReport(THREAD, RUN)).toMatchObject({
      retriesUsed: 3, unresolved: { defect: "length_truncated" }
    })

    await runGate({ messages: [aiMessage("完成", { finish_reason: "stop" })] })
    expect(injectedHumanText(await runGate(cutoff))).toContain("1/1")
  })

  it("cannot use the truncation chance after the overall budget is exhausted", async () => {
    const options = { maxRetries: 1 }
    await runGate({ messages: [aiMessage("", { finish_reason: "stop" })] }, options)
    expect(await runGate({ messages: [aiMessage("半句", { finish_reason: "length" })] }, options))
      .toBeUndefined()
    expect(readTurnCompletionGateReport(THREAD, RUN)?.retriesUsed).toBe(1)
  })

  it("stops retrying and records the defect so the turn cannot report success", async () => {
    const empty = { messages: toolResultThen(aiMessage("", { finish_reason: "stop" })) }

    expect(jumpedToModel(await runGate(empty, { maxRetries: 2 }))).toBe(true)
    expect(jumpedToModel(await runGate(empty, { maxRetries: 2 }))).toBe(true)
    // Budget spent: no third nag.
    expect(await runGate(empty, { maxRetries: 2 })).toBeUndefined()

    const report = readTurnCompletionGateReport(THREAD, RUN)!
    expect(report.retriesUsed).toBe(2)
    expect(report.unresolved?.defect).toBe("empty_response")
    expect(describeTurnCompletionFailure(report)).toContain("已重试 2 次")
    expect(describeTurnCompletionFailure(report)).toContain("未完成")
  })

  it("clears the defect as soon as the model recovers", async () => {
    for (let attempt = 0; attempt <= DEFAULT_MAX_COMPLETION_RETRIES; attempt++) {
      await runGate({ messages: toolResultThen(aiMessage("", { finish_reason: "stop" })) })
    }
    expect(readTurnCompletionGateReport(THREAD, RUN)?.unresolved).not.toBeNull()

    const recovered = await runGate({
      messages: toolResultThen(aiMessage("读完了，一共 42 行。", { finish_reason: "stop" }))
    })
    expect(recovered).toBeUndefined()
    expect(describeTurnCompletionFailure(readTurnCompletionGateReport(THREAD, RUN)!)).toBeNull()
  })

  it("refunds the budget on a clean settle, so a later sub-turn still has retries", async () => {
    // One physical run can hold many sub-turns (goal continuation, Stop-hook
    // revision). A hiccup the model already recovered from must not leave a
    // later sub-turn with nothing left when it needs a retry.
    const empty = { messages: toolResultThen(aiMessage("", { finish_reason: "stop" })) }
    await runGate(empty)
    await runGate(empty)
    expect(readTurnCompletionGateReport(THREAD, RUN)?.retriesUsed).toBe(2)

    await runGate({ messages: toolResultThen(aiMessage("读完了。", { finish_reason: "stop" })) })
    expect(readTurnCompletionGateReport(THREAD, RUN)?.retriesUsed).toBe(0)

    // The next sub-turn gets a full budget rather than failing on its first defect.
    expect(jumpedToModel(await runGate(empty))).toBe(true)
  })

  it("is inert without a run token, so subagent graphs are untouched", async () => {
    const middleware = createTurnCompletionGateMiddleware({}) as unknown as {
      afterModel: { hook: (state: unknown, rt: unknown) => Promise<HookResult> }
    }
    const result = await middleware.afterModel.hook(
      { messages: toolResultThen(aiMessage("", { finish_reason: "stop" })) },
      runtime(THREAD)
    )
    expect(result).toBeUndefined()
  })

  it("is inert without a thread id", async () => {
    const result = await runGate(
      { messages: toolResultThen(aiMessage("", { finish_reason: "stop" })) },
      {},
      null
    )
    expect(result).toBeUndefined()
  })

  it("reports each recovery so the user sees why the turn kept going", async () => {
    const seen: string[] = []
    await runGate(
      { messages: toolResultThen(aiMessage("", { finish_reason: "stop" })) },
      { onRecovery: (input) => seen.push(`${input.kind}:${input.attempt}/${input.maxAttempts}`) }
    )
    expect(seen).toEqual(["defect:1/5"])
  })
})

describe("gate: unfinished todos", () => {
  const answered = () => ({
    messages: [
      new HumanMessage("做三件事"),
      aiMessage("第一件做完了。", { finish_reason: "stop" })
    ],
    todos: [
      { content: "改 runtime.ts", status: "completed" },
      { content: "改 agent.ts", status: "in_progress" },
      { content: "补测试", status: "pending" }
    ]
  })

  it("collects only the open items", () => {
    expect(collectUnfinishedTodos(answered().todos)).toEqual(["改 agent.ts", "补测试"])
    expect(collectUnfinishedTodos(undefined)).toEqual([])
    expect(collectUnfinishedTodos([{ content: "x", status: "completed" }])).toEqual([])
  })

  it("nudges a protocol-valid answer that leaves work open", async () => {
    const result = await runGate(answered(), { maxTodoNudges: 1 })
    expect(jumpedToModel(result)).toBe(true)
    const prompt = injectedHumanText(result)
    expect(prompt).toContain("改 agent.ts")
    expect(prompt).toContain("补测试")
  })

  it("settles as incomplete once the nudge budget is spent", async () => {
    await runGate(answered(), { maxTodoNudges: 1 })
    const result = await runGate(answered(), { maxTodoNudges: 1 })
    expect(result).toBeUndefined()

    const report = readTurnCompletionGateReport(THREAD, RUN)!
    expect(report.unfinishedTodos).toEqual(["改 agent.ts", "补测试"])
    expect(describeTurnCompletionFailure(report)).toContain("2 项待办未完成")
  })

  it("ends normally once every todo is closed", async () => {
    const result = await runGate({
      messages: [
        new HumanMessage("做三件事"),
        aiMessage("三件都做完了。", { finish_reason: "stop" })
      ],
      todos: [
        { content: "改 runtime.ts", status: "completed" },
        { content: "改 agent.ts", status: "completed" }
      ]
    })
    expect(result).toBeUndefined()
    expect(describeTurnCompletionFailure(readTurnCompletionGateReport(THREAD, RUN)!)).toBeNull()
  })

  it("can be switched off without touching the protocol gate", async () => {
    expect(await runGate(answered(), { todoGateEnabled: false })).toBeUndefined()
    expect(readTurnCompletionGateReport(THREAD, RUN)?.unfinishedTodos).toEqual([])

    clearTurnCompletionGateState(THREAD, RUN)
    const stillGated = await runGate(
      { messages: toolResultThen(aiMessage("", { finish_reason: "stop" })), todos: [] },
      { todoGateEnabled: false }
    )
    expect(jumpedToModel(stillGated)).toBe(true)
  })

  it("keeps a protocol defect ahead of the todo nudge", async () => {
    // An empty reply with open todos is an empty reply first: re-asking for the
    // answer is the useful move, listing todos at a model that said nothing is not.
    const result = await runGate({
      messages: toolResultThen(aiMessage("", { finish_reason: "stop" })),
      todos: [{ content: "补测试", status: "pending" }]
    })
    expect(injectedHumanText(result)).toContain("空的")
  })
})

describe("recovery prompts are runtime plumbing, not conversation", () => {
  it("is filtered out of every transcript surface", async () => {
    const result = await runGate({
      messages: toolResultThen(aiMessage("", { finish_reason: "stop" }))
    })
    const injected = injectedHumanText(result)

    // Persisted history, checkpoint restore, renderer display and the
    // "does this thread have user content" guards all route through these two.
    expect(isWorkflowPlumbingTranscriptContent(injected)).toBe(true)
    expect(isVisibleTranscriptMessage("user", injected)).toBe(false)

    // A real user message that merely mentions the gate is still conversation.
    expect(isVisibleTranscriptMessage("user", "为什么会有 CMB_TURN_COMPLETION_GATE_V1？")).toBe(
      true
    )
  })
})

describe("gate state lifecycle", () => {
  it("is scoped per run and cleared on exit", async () => {
    await runGate({ messages: toolResultThen(aiMessage("", { finish_reason: "stop" })) })
    expect(readTurnCompletionGateReport(THREAD, RUN)?.retriesUsed).toBe(1)
    expect(readTurnCompletionGateReport(THREAD, "another-run")).toBeNull()
    expect(readTurnCompletionGateReport("another-thread", RUN)).toBeNull()

    clearTurnCompletionGateState(THREAD, RUN)
    expect(readTurnCompletionGateReport(THREAD, RUN)).toBeNull()
  })
})

describe("semantic turn completion", () => {
  beforeEach(() => {
    mockDecisionTurn()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  const promise = "接下来我将检查测试目录："
  const reply = (text: string) => ({
    messages: toolResultThen(aiMessage(text, { finish_reason: "stop" }))
  })
  function review(choice = "premature_stop", confidence = 0.85, probability = 0.7) {
    const send = vi.fn<typeof fetch>(async () =>
      Response.json({
        model: "flash",
        answers: [
          choiceAnswer("stop_intent", choice, confidence, [
            "completed",
            "premature_stop",
            "waiting_user",
            "blocked"
          ]),
          { name: "unfulfilled_action_promise", type: "predicate", probability }
        ]
      })
    )
    vi.stubGlobal("fetch", send)
    return send
  }

  it("asks both questions once and waits for a tool call before intervening again", async () => {
    const send = review()
    const onRecovery = vi.fn()
    const result = await runGate(reply(promise), { onRecovery, todoGateEnabled: false })
    expect(jumpedToModel(result)).toBe(true)
    expect(injectedHumanText(result)).toContain("禁止重复执行")
    expect(isVisibleTranscriptMessage("user", injectedHumanText(result))).toBe(false)
    expect(onRecovery).toHaveBeenCalledOnce()
    const body = JSON.parse(String(send.mock.calls[0][1]?.body))
    expect(body.input[0].content[0].data).toMatchObject({
      request: "看一下这个文件",
      reply: promise
    })
    expect(body.input[0].content[0].data.tools).toMatchObject([{ name: "read_file" }])
    expect(body.questions).toMatchObject([
      { name: "stop_intent", type: "choice" },
      { name: "unfulfilled_action_promise", type: "predicate" }
    ])
    expect(await runGate(reply(promise))).toBeUndefined()
    expect(send).toHaveBeenCalledOnce()
    expect(jumpedToModel(await runGate(reply(promise)))).toBe(true)
    await runGate({ messages: toolResultThen(aiMessage("")).slice(0, 2) })
    expect(jumpedToModel(await runGate(reply(promise)))).toBe(true)
    expect(send).toHaveBeenCalledTimes(3)
  })

  it("limits semantic recoveries to two across tool calls until the turn settles", async () => {
    const send = review()
    const onRecovery = vi.fn()
    const toolCall = { messages: toolResultThen(aiMessage("")).slice(0, 2) }
    for (const attempt of [1, 2]) {
      expect(jumpedToModel(await runGate(reply(promise), { onRecovery }))).toBe(true)
      expect(onRecovery.mock.calls.at(-1)?.[0]).toMatchObject({ attempt, maxAttempts: 2 })
      expect(await runGate(toolCall)).toBeUndefined()
    }
    expect(await runGate(reply(promise), { onRecovery })).toBeUndefined()
    expect(send).toHaveBeenCalledTimes(2)
    expect(onRecovery).toHaveBeenCalledTimes(2)

    expect(jumpedToModel(await runGate(reply(promise), { onRecovery }))).toBe(true)
    expect(onRecovery.mock.calls.at(-1)?.[0]).toMatchObject({ attempt: 1 })
  })

  it.each([
    ["completed", "测试目录有两个文件。", 1, 1],
    ["waiting_user", "请确认是否授权。", 1, 1],
    ["blocked", "没有访问权限，无法继续。", 1, 1],
    ["premature_stop", promise, 0.84, 1],
    ["premature_stop", promise, 1, 0.69]
  ] as const)("allows %s for %s", async (choice, text, confidence, probability) => {
    const send = review(choice, confidence, probability)
    expect(await runGate(reply(text))).toBeUndefined()
    expect(send).toHaveBeenCalledOnce()
  })

  it("checks for an early stop independently of output review", async () => {
    const send = review()
    const turn = mockDecisionTurn()
    turn.features.turnCompletion = false
    expect(await runGate(reply(promise))).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
    turn.features.streamReview = false
    turn.features.turnCompletion = true
    expect(jumpedToModel(await runGate(reply(promise)))).toBe(true)
    expect(send).toHaveBeenCalledOnce()
  })

  it("skips disabled checks and observes without intervening in shadow mode", async () => {
    const send = review()
    mockDecisionTurn("off")
    expect(await runGate(reply(promise))).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
    mockDecisionTurn("shadow")
    expect(await runGate(reply(promise))).toBeUndefined()
    expect(send).toHaveBeenCalledOnce()
  })

  it("settles before a shadow review returns and only records its late verdict", async () => {
    mockDecisionTurn("shadow")
    const send = review()
    const pending = Promise.withResolvers<void>()
    const respond = send.getMockImplementation()!
    send.mockImplementationOnce(async (...args) => {
      await pending.promise
      return respond(...args)
    })
    const onRecovery = vi.fn()
    const gate = runGate(reply(promise), { onRecovery })
    const first = await Promise.race([
      gate,
      new Promise((resolve) => setImmediate(() => resolve("waiting")))
    ])
    pending.resolve()
    await gate
    await new Promise((resolve) => setImmediate(resolve))
    expect(first).toBeUndefined()
    expect(send).toHaveBeenCalledOnce()
    expect(onRecovery).not.toHaveBeenCalled()
    expect(recentDecisions().at(-1)).toMatchObject({
      policyId: "turn_completion",
      mode: "shadow",
      verdict: "premature_stop",
      enforced: false
    })
  })

  it("allows a final reply on timeout", async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      "fetch",
      (_url: string, { signal }: RequestInit) =>
        new Promise((_, reject) => signal?.addEventListener("abort", reject))
    )
    const pending = runGate(reply(promise))
    await vi.advanceTimersByTimeAsync(5000)
    expect(await pending).toBeUndefined()
  })
})
