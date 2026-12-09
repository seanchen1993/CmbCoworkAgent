import { createElement } from "react"
import { renderToReadableStream } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { useAgentStreamPresentation } from "../components/chat/useAgentStreamPresentation"
import type { Message } from "../types"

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
  nextMessageRole?: Message["role"]
  useRecordedDuration?: boolean
  durationMs?: number
}) {
  const { compactBubbles } = useAgentStreamPresentation({
    compact: true, messages, scope: "test", threadId: "parent", isTailWindow: true, isRunning: false, ...props
  })
  return compactBubbles?.get(index)?.beforeContent
}

describe("compact agent history duration", () => {
  it.each([
    [{}, "已工作"],
    [{ useRecordedDuration: true }, "已工作 9 秒"],
    [{ durationMs: 5_000 }, "已工作 5 秒"]
  ] as const)("renders the duration allowed by the transcript source (%j)", async (props, label) => {
    const stream = await renderToReadableStream(createElement(HistoryHeader, props))
    await stream.allReady
    expect(await new Response(stream).text()).toContain(`>${label}<`)
  }, 20_000)

  it("only times complete turns on an older local page", async () => {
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
      expect(await new Response(stream).text()).toContain(`>${label}<`)
    }
  })
})
