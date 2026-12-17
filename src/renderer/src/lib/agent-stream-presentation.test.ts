import { createElement } from "react"
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { useAgentStreamPresentation } from "../components/chat/useAgentStreamPresentation"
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
