import { createElement } from "react"
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { useAgentStreamPresentation } from "../components/chat/useAgentStreamPresentation"
import { getWorkerToolUiKey } from "./worker-tool-result-key"
import { workflowResultIsString } from "./workflow-run-view"
import type { Message } from "../types"

vi.mock("../components/chat/markdown-file-preview-components", () => ({ useMarkdownFilePreviewComponents: () => ({}) }))

const messages: Message[] = [
  { id: "prompt", role: "user", content: "Run", created_at: new Date(0) },
  { id: "call", role: "assistant", content: "", created_at: new Date(1_000),
    tool_calls: [{ id: "cmd", name: "execute", args: {} }] },
  { id: "receipt", role: "tool", tool_call_id: "cmd", content: "done", created_at: new Date(2_000) },
  { id: "reply", role: "assistant", content: "Done", created_at: new Date(9_000) }
]

function HistoryHeader({ index = 1, ...props }: {
  index?: number
  messages?: Message[]
  isTailWindow?: boolean
  isCompleted?: boolean
  resultIsString?: boolean
  isRunning?: boolean
  nextMessageRole?: Message["role"]
  useRecordedDuration?: boolean
  durationMs?: number
}) {
  const { compactBubbles } = useAgentStreamPresentation({
    compact: true, messages, scope: "test", threadId: "parent", isTailWindow: true, isRunning: false, isCompleted: true, ...props
  })
  return compactBubbles?.get(index)?.beforeContent
}

describe("compact agent history", () => {
  it("only offers message copy when the progress text before a submission is visible", async ({ onTestFinished }) => {
    const { MessageBubble } = await import("../components/chat/MessageBubble")
    vi.stubGlobal("window", {})
    onTestFinished(() => { vi.unstubAllGlobals() })
    function Submission({ compact, completed, content }: { compact: boolean; completed: boolean; content: string }) {
      const message: Message = { ...messages[1], content,
        tool_calls: [{ id: "cmd", name: "structured_output", args: { value: "验收通过" } }] }
      const { compactBubbles, toolResults } = useAgentStreamPresentation({
        compact, scope: "test", threadId: "parent", isTailWindow: true, isRunning: false,
        isCompleted: completed, resultIsString: true, messages: [messages[0], message, messages[2]]
      })
      return createElement(MessageBubble, {
        message, threadId: "parent", compact: compactBubbles?.get(1), toolResults, isLoading: false, isStreaming: false
      })
    }
    const render = async (compact: boolean, completed: boolean, content = "正在核对") => {
      const stream = await renderToReadableStream(createElement(Submission, { compact, completed, content }))
      await stream.allReady
      return new Response(stream).text()
    }
    const folded = await render(true, true)
    expect(folded).toContain("验收通过")
    expect(folded).not.toContain("正在核对")
    expect(folded).not.toContain('aria-label="复制消息"')
    expect(folded).toContain('aria-label="点赞"')
    expect(folded).toContain('aria-label="点踩"')
    const withoutBody = await render(true, true, "")
    expect(withoutBody).toContain("验收通过")
    expect(withoutBody).not.toContain('aria-label="复制消息"')
    for (const visible of [await render(true, false), await render(false, true)]) {
      expect(visible).toContain("正在核对")
      expect(visible).toContain('aria-label="复制消息"')
    }
  }, 20_000)

  it("only unwraps confirmed text submissions and mounts the JSON viewer on demand", async () => {
    const { CompactWorkflowToolRow } = await import("../components/chat/CompactToolGroup")
    function Submission({ value, resultPreview, expanded = true }: { value: string; resultPreview?: string; expanded?: boolean }) {
      const call = { id: "cmd", name: "structured_output", args: { value } }
      const { compactBubbles } = useAgentStreamPresentation({
        compact: true, scope: "test", threadId: "parent", isTailWindow: true, isRunning: false, isCompleted: true,
        messages: [messages[0], { ...messages[1], tool_calls: [call] }, messages[2]],
        resultIsString: workflowResultIsString({ resultPreview })
      })
      return createElement(CompactWorkflowToolRow, {
        call, status: "completed", expanded, onToggle: () => {}, submissionText: compactBubbles?.get(1)?.submissionText
      })
    }
    const render = (value: string, resultPreview?: string, expanded = true) =>
      renderToStaticMarkup(createElement(Submission, { value, resultPreview, expanded }))
    for (const text of ["第一行\n第二行", "null", "[未完成]", "42"]) {
      const body = render(text, JSON.stringify(text))
      expect(body).toContain(`>${text}</p>`)
      expect(body).not.toContain("shiki-wrapper")
    }
    expect(render("<b>标题</b>", '"<b>标题</b>"')).toContain("&lt;b&gt;标题&lt;/b&gt;")
    const padded = " ".repeat(170) + "正文"
    expect(render(padded, JSON.stringify(padded), false)).toContain(">正文</span>")
    const identifier = '{"id":901122334455667788}'
    expect(render(identifier, JSON.stringify(identifier))).toContain("901122334455667788}</pre>")
    for (const json of ['{"ok":true}', "[1,2]"]) {
      expect(render(json, JSON.stringify(json))).toContain("shiki-wrapper")
    }
    for (const preview of [undefined, '{"value":"保留"}']) {
      const html = render("保留", preview)
      expect(html).toContain("shiki-wrapper")
      expect(html).toContain("&quot;value&quot;: &quot;保留&quot;")
      expect(html).not.toContain("result.json")
      expect(render("保留", preview, false)).not.toContain("shiki-wrapper")
    }
  }, 20_000)

  it("only folds work after a confirmed completion with a final reply", async () => {
    const renderHeader = async (props: Parameters<typeof HistoryHeader>[0]) => {
      const stream = await renderToReadableStream(createElement(HistoryHeader, props))
      await stream.allReady
      return new Response(stream).text()
    }
    expect(await renderHeader({})).toContain('aria-expanded="false"')
    const call = { id: "submit", name: "structured_output", args: { pass: true } }
    const submit: Message = { ...messages[3], content: "", tool_calls: [call] }
    const receipt: Message = {
      ...messages[2], id: "accepted", tool_call_id: call.id,
      content: "Structured output recorded successfully. End your turn now — no further text is needed."
    }
    const work = [...messages.slice(0, -1), submit]
    const submitted = [...work, receipt]
    expect(await renderHeader({ messages: submitted })).toContain('aria-expanded="false"')
    for (const args of [undefined, null]) {
      const damaged = { ...submit, tool_calls: [{ ...call, args }] } as unknown as Message
      expect(await renderHeader({ messages: [...messages.slice(0, -1), damaged, receipt], resultIsString: true }))
        .toContain('aria-expanded="false"')
    }
    const read = { id: "cmd", name: "ls", args: {} }
    const batch = (tool_calls: Message["tool_calls"]) => [messages[0], { ...submit, tool_calls }, messages[2], receipt]
    expect(await renderHeader({ messages: batch([read, call]) })).toContain('aria-expanded="false"')
    for (const props of [
      { messages: batch([call, read]) },
      { messages: batch([{ ...call, id: "cmd" }, call]) },
      { messages: work },
      { messages: submitted, isCompleted: false },
      { messages: submitted, isTailWindow: false },
      { messages: [...work, { ...receipt, is_error: true }] },
      { messages: [...work, { ...receipt, content: "StructuredOutput schema mismatch:\ninvalid" }] }
    ]) {
      expect(await renderHeader(props)).not.toContain("aria-expanded")
    }
    expect(await renderHeader({ isRunning: true, isCompleted: false })).not.toContain("已工作")
    for (const props of [{ isCompleted: false }, { messages: messages.slice(0, -1) }]) {
      const header = await renderHeader(props)
      expect(header).toContain("已工作")
      expect(header).not.toContain("aria-expanded")
    }
  }, 20_000)

  it.each([
    [{}, "已工作"],
    [{ useRecordedDuration: true }, "已工作 9 秒"],
    [{ durationMs: 5_000 }, "已工作 5 秒"]
  ] as const)("renders the duration allowed by the transcript source (%j)", async (props, label) => {
    const stream = await renderToReadableStream(createElement(HistoryHeader, props))
    await stream.allReady
    expect(await new Response(stream).text()).toContain(`>${label}<`)
  }, 20_000)

  it("only times and folds complete turns on an older local page", async () => {
    const page = [...messages, ...messages.map(row => ({ ...row, id: `second-${row.id}` }))]
    for (const [index, nextMessageRole, label] of [
      [1, "assistant", "已工作 9 秒"],
      [5, "assistant", "已工作"],
      [5, "user", "已工作 9 秒"]
    ] as const) {
      const stream = await renderToReadableStream(createElement(HistoryHeader, {
        index, messages: page, isTailWindow: false, nextMessageRole, useRecordedDuration: true
      }))
      await stream.allReady
      const header = await new Response(stream).text()
      expect(header).toContain(`>${label}<`)
      expect(header.includes('aria-expanded="false"')).toBe(index === 1 || nextMessageRole === "user")
    }
  })
})

describe("agent command receipts", () => {
  const rejected = "Command rejected by user.\n[Command failed with exit code 1]"
  const sandboxError =
    "错误：沙箱启动失败，命令未执行。\n原因：spawn EPERM\n请检查沙箱配置或在设置中关闭沙箱模式后重试。"
  const failed = "B-fast\n\n[Command failed with exit code 7]"
  const success = "[Command succeeded with exit code 0]"
  const call = { id: "cmd", name: "execute", args: { command: "node -v" } }
  const parent = { ...messages[1], tool_calls: [call] }
  const key = getWorkerToolUiKey(parent.id, call.id, 0)

  function present(
    rows: Message[],
    options: Partial<Parameters<typeof useAgentStreamPresentation>[0]> = {}
  ) {
    const capture = vi.fn<(view: ReturnType<typeof useAgentStreamPresentation>) => void>()
    function Probe() {
      capture(
        useAgentStreamPresentation({
          compact: false,
          messages: rows,
          scope: "test",
          threadId: "parent",
          isTailWindow: false,
          isRunning: false,
          isCompleted: true,
          ...options
        })
      )
      return null
    }
    renderToStaticMarkup(createElement(Probe))
    return capture.mock.calls[0][0]
  }

  it.each([
    [rejected, "REJECTED", "已拒绝", undefined],
    [failed, "ERROR", "执行失败", undefined],
    [success, "OK", "已执行", undefined],
    [rejected, "ERROR", "执行失败", "cmb_command_failed"],
    [
      rejected.replace("\n", "\n\n[Hook notice]\nQA feedback\n"),
      "REJECTED",
      "已拒绝",
      "cmb_command_rejected"
    ]
  ])(
    "renders the command badge in both layouts for %s",
    async (content, standard, compactLabel, status) => {
      const { MessageBubble } = await import("../components/chat/MessageBubble")
      vi.stubGlobal("window", {})
      onTestFinished(() => {
        vi.unstubAllGlobals()
      })
      for (const compact of [false, true]) {
        const rows = [messages[0], parent, { ...messages[2], content, status }]
        const { compactBubbles, toolResults, toolCallStates } = present(rows, {
          compact,
          isTailWindow: true
        })
        const stream = await renderToReadableStream(
          createElement(MessageBubble, {
            message: parent,
            threadId: "parent",
            compact: compactBubbles?.get(1),
            toolResults,
            toolCallStates,
            isLoading: false,
            isStreaming: false
          })
        )
        await stream.allReady
        const html = await new Response(stream).text()
        expect(html).toContain(compact ? compactLabel : `>${standard}<`)
        expect(toolResults.get(key)?.is_error).toBe(content !== success)
      }
    },
    30_000
  )

  it.each([
    [rejected.replace("\n", "\r\n"), "rejected"],
    [`stdout\n${rejected}`, "failed"],
    [rejected.replace("code 1", "code 7"), "failed"],
    [rejected.replace("\n", "\n\n[Hook notice] extra\n"), "failed"],
    [`${"x".repeat(10000)}\n${failed}\r\n[Output was truncated due to size limits]`, "failed"],
    ["Background task was cancelled before it started.", "interrupted"],
    [`${rejected}\n${success}`, undefined],
    ["Command rejected by user.", undefined],
    [sandboxError, "failed"],
    [sandboxError.replaceAll("\n", "\r\n"), "failed"],
    [sandboxError + "\n" + success, undefined],
    [sandboxError.split("\n")[0], undefined],
    [
      "The foreground wait has ended. The existing command continues in the background (id: t)",
      undefined
    ],
    ["legacy output", undefined]
  ] as const)("projects only a complete receipt on an older page (#%#)", (content, expected) => {
    const receipt = Object.freeze({ ...messages[2], content, is_error: false })
    const { toolCallStates, toolResults } = present([parent], {
      toolResultMessages: [parent, receipt]
    })
    expect(toolCallStates?.get(key)?.status).toBe(expected)
    expect(toolResults.get(key)).toMatchObject({ content, is_error: !!expected })
    expect(receipt.is_error).toBe(false)
  })

  it("recognizes numbered SDK command previews only within the native wrapper", () => {
    const header =
      "Tool result too large, the result of this tool call cmd was saved in the filesystem at this path: /large_tool_results/cmd\n"
    const preview = header + "     1\tB-fast\n     2\t[Command failed with exit code 7]"
    for (const content of [
      preview,
      preview + "\n     3\t[Output was truncated due to size limits]"
    ]) {
      const view = present([parent, { ...messages[2], content }])
      expect(view.toolCallStates?.get(key)?.status).toBe("failed")
      expect(view.toolResults.get(key)).toMatchObject({ content, is_error: true })
    }
    for (const content of [
      preview.slice(header.length),
      preview + "\n" + success,
      header + "     1\t" + success,
      preview + "\nmore"
    ]) {
      const view = present([parent, { ...messages[2], content }])
      expect(view.toolCallStates?.get(key)).toBeUndefined()
      expect(view.toolResults.get(key)?.is_error).toBe(false)
    }
  })

  it("never shows a success detail if an old workflow snapshot lost its command footer", async () => {
    const { ToolCallRenderer } = await import("../components/chat/ToolCallRenderer")
    const content = "x".repeat(24_000) + "\n…[truncated 8042 chars]"
    const view = present([parent, { ...messages[2], content }])
    const status = view.toolCallStates?.get(key)?.status
    expect(status).toBe("result_unloaded")
    expect(view.toolResults.get(key)).toMatchObject({ content, is_error: false })
    for (const initiallyExpanded of [true, false]) {
      const html = renderToStaticMarkup(
        createElement(ToolCallRenderer, {
          initiallyExpanded,
          toolCall: call,
          threadId: "parent",
          result: content,
          status
        })
      )
      expect(html).toContain("结果未载入")
      expect(html).not.toContain("Command completed")
      if (initiallyExpanded) expect(html).toContain("truncated 8042 chars")
    }
    const error = present([parent, { ...messages[2], content, is_error: true }])
    expect(error.toolCallStates?.get(key)?.status).toBe("failed")
  }, 30_000)

  it("keeps explicit errors and ignores similar output from other tools", () => {
    for (const content of [success, []]) {
      const view = present([parent, { ...messages[2], content, is_error: true }])
      expect(view.toolCallStates?.get(key)?.status).toBe("failed")
    }
    for (const name of ["code_exec", "read_file"]) {
      const view = present([
        { ...parent, tool_calls: [{ ...call, name }] },
        { ...messages[2], content: rejected }
      ])
      expect(view.toolCallStates).toBeUndefined()
      expect(view.toolResults.get(key)?.is_error).toBe(false)
    }
  })

  it("settles only the matching command despite stale approval and a running sibling", () => {
    const row = { ...parent, tool_calls: [call, { ...call, id: "second" }] }
    const options = {
      isTailWindow: true,
      isRunning: true,
      isCompleted: false,
      liveBatch: {
        parentId: row.id,
        slots: [
          { callId: "cmd", slot: 0, phase: "awaiting_approval" as const },
          { callId: "second", slot: 1, phase: "running" as const }
        ]
      }
    }
    const before = present(
      [row, { ...messages[2], tool_call_id: "unknown", content: failed }],
      options
    )
    expect(before.toolCallStates?.get(key)?.phase).toBe("awaiting_approval")
    const after = present([row, { ...messages[2], content: rejected }], options)
    expect(after.toolCallStates?.get(key)?.status).toBe("rejected")
    expect(after.toolCallStates?.get(key)?.phase).toBeUndefined()
    expect(after.toolCallStates?.get(getWorkerToolUiKey(row.id, "second", 1))?.phase).toBe(
      "running"
    )
  })

  it("isolates reused call IDs across worker turns and duplicate slots", () => {
    const first = { ...parent, id: "worker-turn-w-1::a", tool_calls: [call, call] }
    const second = { ...parent, id: "worker-turn-w-2::a" }
    const { toolCallStates, toolResults } = present([
      first,
      { ...messages[2], id: "worker-turn-w-1::r1", content: success },
      { ...messages[2], id: "worker-turn-w-1::r2", content: failed },
      second,
      { ...messages[2], id: "worker-turn-w-2::r1", content: rejected }
    ])
    expect(toolResults.get(getWorkerToolUiKey(first.id, call.id, 0))?.is_error).toBe(false)
    expect(toolCallStates?.get(getWorkerToolUiKey(first.id, call.id, 1))?.status).toBe("failed")
    expect(toolCallStates?.get(getWorkerToolUiKey(second.id, call.id, 0))?.status).toBe("rejected")
  })
})
