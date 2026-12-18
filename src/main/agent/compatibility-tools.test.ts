import { describe, expect, it, vi } from "vitest"
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages"
import { FakeListChatModel } from "@langchain/core/utils/testing"
import { createAgent, createMiddleware } from "langchain"
import { compatibilityToolMiddleware, projectLegacyWorkUpdates } from "./compatibility-tools"
import { filterTaskSubagentTools } from "./runtime-tool-catalog"
import { createBotWorkTools } from "../bots/work-tools"
import { WorkUpdateUnavailable } from "../bots/work-update-policy"
import type { LocalBotHost } from "../bots/host"

const old = ["bot_work_comment_add", "bot_work_report_outcome"]
const args = [{ requestKey: "comment", body: "原讨论" }, { status: "in_progress", summary: "待复核" }]
const calls = old.map((name, i) => ({ name, id: "call-" + i, args: args[i] }))
const assistant = new AIMessage({ content: "", tool_calls: calls })
const receipts = calls.map(call => new ToolMessage({
  tool_call_id: call.id, name: call.name,
  content: JSON.stringify({ kind: "bot-work-receipt", operation: call.name, receipt: { recorded: true } })
}))
const followup = new HumanMessage("请继续")

describe("Bot task update protocol", () => {
  it.each([false, true])("keeps the catalog stable and returns a terminal receipt after a late update (legacy=%s)", async legacy => {
    const task = { id: "task", workId: "work", ...(legacy ? { legacyWorkUpdates: true as const } : {}) }
    const reject = vi.fn(() => { throw new WorkUpdateUnavailable() })
    const host = {
      workToolSource: () => ({ ...task, origin: { kind: "user" } }),
      reportBoardOutcome: reject, updateWorkProgress: reject
    }
    const tools = createBotWorkTools(task, () => host as unknown as LocalBotHost, new AbortController().signal, undefined, true)
      .filter(t => old.includes(t.name) || ["bot_work_update", "bot_work_set_followup"].includes(t.name))
    const offered: string[][] = []
    const agent = createAgent({
      model: new FakeListChatModel({ responses: ["unused"] }), tools,
      middleware: [...compatibilityToolMiddleware(tools), createMiddleware({
        name: "changeWhileGenerating",
        wrapModelCall(request) {
          offered.push(request.tools.map(t => "name" in t ? String(t.name) : ""))
          if (offered.length > 1) return new AIMessage("已在正文中回复")
          return new AIMessage({ content: "", tool_calls: [{ name: legacy ? old[1] : "bot_work_update",
            id: "late", args: { status: "in_review", summary: "已核对" } }] })
        }
      })] as const
    })
    const { messages } = await agent.invoke({ messages: [followup] })
    const expected = ["bot_work_set_followup", ...(legacy ? old : ["bot_work_update"])]
    expect(offered).toEqual([expected, expected])
    expect(reject).toHaveBeenCalledOnce()
    const receipt = messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === "late")
    expect(JSON.parse(String(receipt?.content))).toMatchObject({
      retryable: false, code: "WORK_UPDATE_UNAVAILABLE", action: "return_final_answer"
    })
  })

  it("projects completed old pairs only in outbound history, with the source graph unchanged", () => {
    const history = [assistant, receipts[1], receipts[0], followup]
    const before = JSON.stringify(history)
    const out = projectLegacyWorkUpdates(history)
    expect(out).toHaveLength(2)
    expect(out[0].content).toContain("原讨论")
    expect(out[0].content).toContain("待复核")
    expect(out[1]).toBe(followup)
    expect(JSON.stringify(history)).toBe(before)
  })

  it("retains missing, failing, mixed, mismatched and current calls verbatim", () => {
    const mixed = new AIMessage({ content: "", tool_calls: [...calls, { name: "read_file", id: "other", args: {} }] })
    for (const history of [
      [assistant, receipts[0], followup],
      [assistant, receipts[0], new ToolMessage({ tool_call_id: calls[1].id, content: receipts[1].content, status: "error" }), followup],
      [assistant, receipts[0], new ToolMessage({ tool_call_id: calls[1].id, content: receipts[0].content }), followup],
      [mixed, ...receipts, new ToolMessage({ tool_call_id: "other", content: "ok" }), followup],
      [followup, assistant, ...receipts]
    ]) expect(projectLegacyWorkUpdates(history)).toBe(history)
  })

  it.each([true, false])("limits model visibility but preserves the original handler and receipt (legacy=%s)", async legacy => {
    const task = { id: "task", workId: "work", ...(legacy ? { legacyWorkUpdates: true as const } : {}) }
    const host = {
      workToolSource: () => ({ ...task, origin: { kind: "user" } }),
      reportBoardOutcome: vi.fn(() => ({ recorded: true })),
      addBoardComment: vi.fn(() => ({ recorded: true }))
    }
    const tools = createBotWorkTools(task, () => host as unknown as LocalBotHost, new AbortController().signal, undefined, true)
      .filter(t => old.includes(t.name) || t.name === "bot_work_update")
    expect(filterTaskSubagentTools(tools)).toEqual([])
    const offered: string[][] = []
    const agent = createAgent({
      model: new FakeListChatModel({ responses: ["unused"] }), tools,
      middleware: [...compatibilityToolMiddleware(tools), createMiddleware({
        name: "fixture",
        wrapModelCall(request) {
          offered.push(request.tools.map(t => "name" in t ? String(t.name) : ""))
          return request.messages.some(m => ToolMessage.isInstance(m)) ? new AIMessage("done") : assistant
        }
      })] as const
    })
    const { messages } = await agent.invoke({ messages: [followup] })
    expect(offered).toEqual([legacy ? old : ["bot_work_update"], legacy ? old : ["bot_work_update"]])
    expect(host.addBoardComment).toHaveBeenCalledExactlyOnceWith("task", args[0])
    expect(host.reportBoardOutcome).toHaveBeenCalledExactlyOnceWith("task", args[1])
    for (const call of calls) {
      const receipt = messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === call.id)
      expect(JSON.parse(String(receipt?.content))).toMatchObject({ operation: call.name, receipt: { recorded: true } })
    }
  })
})
