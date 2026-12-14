import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { MessageBubble } from "@/components/chat/MessageBubble"
import { ThreadProvider } from "./thread-context"
import { resolveTurnFileAnchors } from "./turn-file-anchor"

const messages = [
  { id: "first", role: "user" },
  { id: "first-write", role: "assistant" },
  { id: "first-result", role: "tool" },
  { id: "first-final", role: "assistant" },
  { id: "second", role: "user" },
  { id: "second-final", role: "assistant" }
] as const

describe("turn file card placement", () => {
  it("anchors after the final assistant row, including when the next user is hidden", () => {
    expect([...resolveTurnFileAnchors(messages, [0, 1, 3, 5], undefined, false)]).toEqual([
      [3, "first"],
      [5, "second"]
    ])
  })

  it("keeps completed cards when the next turn is running", () => {
    expect([...resolveTurnFileAnchors(messages, [0, 1, 3, 5], undefined, true)]).toEqual([
      [3, "first"]
    ])
  })

  it("anchors a restored partial turn once without carrying it across a history gap", () => {
    const partial = messages.slice(1, 4)
    const leading = new Map([["first-write", { leadingMessageId: "first-write" }]])
    expect([...resolveTurnFileAnchors(partial, [0, 2], undefined, false, leading)]).toEqual([
      [2, "first-write"]
    ])
    expect([...resolveTurnFileAnchors(partial, [0, 2], undefined, true, leading)]).toEqual([])
    expect([...resolveTurnFileAnchors(partial, [0, 2], 2, false, leading)]).toEqual([])
    expect([...resolveTurnFileAnchors(messages.slice(0, 4), [0, 1, 3], undefined, false, leading)]).toEqual([
      [3, "first"]
    ])
  })

  it("keeps a partial turn's card off a live notification when its own reply is on an earlier page", () => {
    const tool = { id: "tool", role: "tool", ordinal: 2 } as const
    const notification = { id: "notification", role: "assistant" } as const
    const summaries = new Map([[tool.id, {
      leadingMessageId: tool.id,
      notificationBoundary: { ordinal: 3, lastOwnedMessageId: "reply" }
    }]])

    expect([...resolveTurnFileAnchors([tool, notification], [1], undefined, false, summaries)]).toEqual([])
    // A streamed copy without an ordinal still belongs to the old turn when its ID matches.
    const reply = { id: "reply", role: "assistant" } as const
    expect([...resolveTurnFileAnchors([tool, reply, notification], [1, 2], undefined, false, summaries)])
      .toEqual([[1, tool.id]])
  })

  it("waits for a guided run to finish and anchors its summary under the final reply", () => {
    const rows = [
      { id: "start", role: "user" },
      { id: "before-guide", role: "assistant" },
      { id: "first-guide", role: "user" },
      { id: "between-guides", role: "assistant" },
      { id: "last-guide", role: "user" },
      { id: "final-reply", role: "assistant" }
    ] as const
    const indexes = rows.map((_, index) => index)
    // The persisted summary is keyed by the final guide; file operations still use the start id.
    const visibleCards = (tailIncomplete: boolean) =>
      [...resolveTurnFileAnchors(rows, indexes, undefined, tailIncomplete)]
        .filter(([, userId]) => userId === "last-guide")
        .map(([index]) => rows[index].id)

    expect(visibleCards(true)).toEqual([])
    expect(visibleCards(false)).toEqual(["final-reply"])
  })

  it("ends a saved turn at its own reply before a detached notification", () => {
    const rows = [
      { id: "initial", role: "user", ordinal: 0 },
      { id: "initial-reply", role: "assistant", ordinal: 1 },
      { id: "steering", role: "user", ordinal: 2 },
      { id: "interim-reply", role: "assistant", ordinal: 3 },
      { id: "final-reply", role: "assistant", ordinal: 4 },
      { id: "notification", role: "assistant" },
      { id: "next", role: "user", ordinal: 7 },
      { id: "next-assistant", role: "assistant", ordinal: 8 },
      { id: "next-final", role: "assistant", ordinal: 9 }
    ] as const
    const summaries = new Map([["steering", {
      notificationBoundary: { ordinal: 5, lastOwnedMessageId: "final-reply" }
    }]])
    expect([...resolveTurnFileAnchors(rows, [0, 1, 2, 3, 4, 5, 6, 7, 8], undefined, false, summaries)])
      .toEqual([[1, "initial"], [4, "steering"], [8, "next"]])
    expect([...resolveTurnFileAnchors(rows.slice(0, 6), [0, 1, 2, 3, 5], undefined, true, summaries)])
      .toEqual([[1, "initial"], [3, "steering"]])
    // A paginated fragment without the closing reply or notification provides no end.
    expect([...resolveTurnFileAnchors(rows.slice(2, 4), [0, 1], undefined, true, summaries)]).toEqual([])
  })

  it("keeps a completed reply as the anchor before the notification boundary is durable", () => {
    const rows = [
      { id: "user", role: "user" },
      { id: "reply", role: "assistant" },
      { id: "notification", role: "assistant" }
    ] as const
    const completed = { userId: "user", messageId: "reply" }
    expect([...resolveTurnFileAnchors(rows, [0, 1, 2], undefined, true, undefined, completed)])
      .toEqual([[1, "user"]])
    expect([...resolveTurnFileAnchors(rows, [0, 1, 2], undefined, false, undefined, completed)])
      .toEqual([[1, "user"]])
    expect([...resolveTurnFileAnchors([rows[0], rows[2]], [0, 1], undefined, false, undefined, completed)])
      .toEqual([])
  })

  it("requires a known turn ending and never borrows a user from before a history gap", () => {
    expect([...resolveTurnFileAnchors(messages, [0, 1, 3, 4, 5], 2, false)]).toEqual([
      [5, "second"]
    ])
    expect([...resolveTurnFileAnchors(messages, [0, 1, 3, 5], 4, false)]).toEqual([[5, "second"]])
  })

  it("keeps cards with their assistant actions when system notices follow the reply", () => {
    const rows = [
      ...messages.slice(0, 4),
      { id: "notice-before-next-turn", role: "system" },
      ...messages.slice(4),
      { id: "notice-at-tail", role: "system" }
    ] as const
    expect([...resolveTurnFileAnchors(rows, [0, 1, 3, 4, 5, 6, 7], undefined, false)]).toEqual([
      [3, "first"],
      [6, "second"]
    ])
  })

  it("anchors tool-only turns on the assistant call and skips rows that render nothing", () => {
    const rows = [
      ...messages.slice(0, 3),
      { id: "im-remote-approval:legacy", role: "system" },
      messages[4],
      { id: "notice-without-assistant", role: "system" }
    ] as const
    expect([...resolveTurnFileAnchors(rows, [0, 1, 2, 3, 4, 5], undefined, false)]).toEqual([
      [1, "first"],
      [5, "second"]
    ])
  })

  it("renders the summary between the assistant reply and its existing actions", () => {
    const props = {
      message: { id: "reply", role: "assistant", content: "Final answer", created_at: new Date(0) },
      threadId: "thread",
      isLoading: false,
      isStreaming: false
    } as const
    function render(fileCard?: ReturnType<typeof createElement>) {
      return renderToStaticMarkup(
        createElement(ThreadProvider, null, createElement(MessageBubble, { ...props, fileCard }))
      )
    }
    const plain = render()
    expect(plain).toContain("Final answer")
    expect(plain.indexOf("data-message-actions")).toBeGreaterThan(plain.indexOf("Final answer"))

    const withCard = render(createElement("section", null, "Saved file summary"))
    expect(withCard).toContain("Final answer")
    const card = withCard.indexOf("Saved file summary")
    expect(card).toBeGreaterThan(withCard.indexOf("Final answer"))
    expect(withCard.indexOf("data-message-actions")).toBeGreaterThan(card)
  })
})
