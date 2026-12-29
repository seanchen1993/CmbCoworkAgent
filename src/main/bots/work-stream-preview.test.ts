import { EventEmitter } from "node:events"
import type { IpcRenderer } from "electron"
import { expect, it } from "vitest"
import { createBotWorkStreamPreview } from "../../preload/bot-work-stream-preview"

it("replays only the current unseen Bot reply, respecting provider occurrences and settlements", () => {
  const bus = new EventEmitter()
  const take = createBotWorkStreamPreview(bus as IpcRenderer)
  const start = (id: string, botWork = true) => bus.emit("scheduler:thread-activity", {}, { threadId: id, type: "started", botPreview: botWork ? "reply" : undefined })
  const send = (id: string, payload: object) => bus.emit("scheduler:stream:" + id, {}, payload)
  start("ordinary", false)
  expect(bus.listenerCount("scheduler:stream:ordinary")).toBe(0)
  start("work")
  for (const [content, provider_occurrence] of [["first", 1], ["new", 2], [" reply", 2]] as const)
    send("work", { type: "message-delta", id: "reused", content, provider_occurrence })
  send("work", { type: "message-delta", subagentId: "child", id: "other", content: "unrelated" })
  expect(take("work")).toMatchObject([{ id: "reused", content: "new reply", contentMode: "snapshot" }])
  expect(take("work")).toEqual([])
  for (const state of ["done", "error"]) {
    start("work")
    send("work", { type: "message-delta", id: "partial", content: "draft" })
    bus.emit("scheduler:thread-activity", {}, { threadId: "work", type: state })
    expect(take("work")).toEqual([])
    expect(bus.listenerCount("scheduler:stream:work")).toBe(0)
  }
})

it("replays only current Bot phases for a late viewer without arguments, results or child activity", () => {
  const bus = new EventEmitter()
  const take = createBotWorkStreamPreview(bus as IpcRenderer)
  const start = () => bus.emit("scheduler:thread-activity", {}, {
    threadId: "bot", type: "started", botPreview: "tools"
  })
  const emit = (event: object) => bus.emit("scheduler:stream:bot", {}, event)
  const phase = (slot: number, toolPhase: string, occurrence = 2) => emit({
    type: "custom", data: { type: "tool_phase", toolPhase, invocation: {
      parentId: "parent", provider_source_id: "parent", provider_occurrence: occurrence,
      callId: "call-" + slot, slot
    } }
  })
  start()
  emit({ type: "message-delta", id: "parent", content: "private", toolCalls: [{ args: { input: "private" } }] })
  phase(3, "running", 1)
  phase(0, "admitting")
  phase(0, "running")
  phase(1, "running")
  phase(2, "awaiting_approval")
  emit({ type: "tool-message", toolCallId: "call-0", content: "private", subagentId: "child" })
  emit({ type: "tool-message", toolCallId: "call-1", content: "private" })
  const replay = take("bot")
  expect(replay.map(e => e.type === "custom" && e.data.toolPhase)).toEqual(["running", "returned", "awaiting_approval"])
  expect(JSON.stringify(replay)).not.toContain("private")
  expect(take("bot")).toEqual([])
  start()
  phase(0, "running")
  emit({ type: "custom", data: { type: "stream_retry_reset" } })
  expect(take("bot")).toEqual([])
})
