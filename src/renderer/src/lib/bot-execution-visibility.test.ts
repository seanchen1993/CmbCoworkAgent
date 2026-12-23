import { describe, expect, it, vi } from "vitest"
import type { Message, ToolCallState } from "@/types"
import type { BotWorkSummary } from "../../../shared/bots/work"
import { isBotExecutionTool, orderWorkDeliveryRows, projectBotExecution } from "./bot-execution-visibility"
import { botMessageDate } from "./bot-message-date"
import { botToolControlReceipt, isBotContinuationReceipt, isBotToolControlError } from "../../../shared/bots/turn-feedback"
import { botToolResultStatus } from "./bot-tool-result-status"
import { botWorkCardIds, botWorkReceipt, loadBotWorkCards } from "./bot-work-receipt"
import { parseBotFeatureStopReceipt } from "./bot-feature-receipt"
import { getWorkerToolUiKey } from "./worker-tool-result-key"
const created_at = new Date(2026, 9, 14)

const call = (id: string, name = "read_file", content = ""): Message => ({
  id,
  role: "assistant",
  content,
  created_at,
  tool_calls: [{ id: `call-${id}`, name, args: {} }]
})
const result = (id: string, is_error = false, content = "done"): Message => ({
  id: `result-${id}`,
  role: "tool",
  tool_call_id: `call-${id}`,
  content,
  created_at,
  is_error
})
const details = (messages: Message[]) =>
  projectBotExecution(messages, false, new Set(), null, undefined, undefined, { showExecutionDetails: true })

describe("Bot task delivery order", () => {
  const prompt: Message = { id: "request", role: "user", content: "核对报表", created_at }
  const reply: Message = { id: "reply", role: "assistant", content: "已核对三页。", created_at }
  const delivery = (id: string) => [call(id, "bot_deliver_files"), result(id, false, JSON.stringify({
    kind: "bot-file-delivery", receiptThread: "thread-" + "a".repeat(64), receiptWorkId: "work",
    files: [{ name: id + ".png", filePath: id + ".png", size: 23 }]
  }))]
  function display(messages: Message[], active?: string, gap?: number, showExecutionDetails = false) {
    const view = projectBotExecution(messages, !!active, new Set(), null, undefined, "work", { showExecutionDetails })
    const visible = messages.flatMap((m, i) =>
      m.role === "tool" || m.id === "quiet" || view.hiddenMessages.has(m.id) ? [] : [i])
    return orderWorkDeliveryRows(messages, visible, view.deliveryRows, view.foldedTools, active, gap)
      .map(i => messages[i].id)
  }
  it("keeps original file identities and batch order below the reply, with raw execution order in details", () => {
    const messages = [prompt, ...delivery("first"), ...delivery("second"), call("report", "bot_work_update"), result("report"), reply]
    const original = messages.slice()
    expect(display(messages)).toEqual(["request", "reply", "first", "second"])
    expect(display(messages, undefined, undefined, true)).toEqual(["request", "first", "second", "report", "reply"])
    expect(messages).toEqual(original)
  })
  it("holds the active file row while text streams, and releases file-only or stopped deliveries", () => {
    const files = [prompt, ...delivery("files")]
    expect(display(files, "request")).toEqual(["request"])
    expect(display([...files, reply], "request")).toEqual(["request", "reply"])
    expect(display(files)).toEqual(["request", "files"])
    expect(display(files, "another-request")).toEqual(["request", "files"])
  })
  it("does not add a time break between a reply and its earlier receipt", () => {
    const later = { ...reply, created_at: new Date(created_at.getTime() + 5000) }
    const [files] = delivery("report")
    expect(botMessageDate(files, later)).toBeNull()
    expect(botMessageDate(files)).not.toBeNull()
    expect(botMessageDate(prompt, later)).not.toBeNull()
  })
  it("never carries files across a user message, missing history or an interactive row", () => {
    const files = [prompt, ...delivery("files")]
    expect(display([...files, { ...prompt, id: "quiet" }, reply])).toEqual(["request", "files", "reply"])
    expect(display([...files, reply], undefined, files.length)).toEqual(["request", "files", "reply"])
    expect(display([...files, call("input", "request_user_input"), reply])).toEqual(["request", "files", "input", "reply"])
    expect(display([...files, { ...prompt, id: "next" }, ...delivery("new"), reply]))
      .toEqual(["request", "files", "next", "reply", "new"])
  })
  it("preserves inline text and failed deliveries, and leaves unverified files hidden", () => {
    const [files, receipt] = delivery("report")
    expect(display([prompt, { ...files, content: "第一版" }, receipt, reply])).toEqual(["request", "report", "reply"])
    expect(display([prompt, files, { ...receipt, is_error: true }, reply])).toEqual(["request", "report", "reply"])
    expect(display([prompt, files, result("report", false, "invalid"), reply])).toEqual(["request", "reply"])
  })
})

describe("Bot execution presentation", () => {
  const a = "38607a85-e47b-4fcb-a144-abcca82a9991"
  const b = "58fe9172-e236-4e3e-84ff-353b15cf1911"

  it.each(["bot_work_update", "bot_work_report_outcome", "bot_work_comment_add"])(
    "keeps stale %s guards out of both views, including legacy history, without dropping the answer",
    name => {
      const step = call("update", name)
      const key = getWorkerToolUiKey(step.id, "call-update", 0)
      const live = new Map([[key, { status: "failed" as const }]])
      for (const showExecutionDetails of [false, true]) {
        const pending = projectBotExecution([step], true, new Set(), null, live, undefined, { showExecutionDetails })
        expect(pending.hiddenMessages.has(step.id)).toBe(true)
        for (const receipt of [
          { ok: false, code: "WORK_UPDATE_UNAVAILABLE", retryable: false, action: "return_final_answer" },
          { ok: false, error: "任务状态已变化，本轮上报已失效" },
          { ok: false, error: "当前执行无法发布任务评论" }
        ]) {
          const failed = result(step.id, true, JSON.stringify(receipt))
          const messages = [step, failed]
          const view = projectBotExecution(messages, false, new Set(), null, undefined, undefined, { showExecutionDetails })
          expect([...view.hiddenMessages]).toEqual([step.id])
          expect(view.foldedTools.has(key)).toBe(true)
          expect(botToolResultStatus(step.tool_calls![0], failed)).toBe("failed")
          const mixed = [{ ...step, content: "已核对两张截图。" }, failed]
          const visible = projectBotExecution(mixed, false, new Set(), null, undefined, undefined, { showExecutionDetails })
          expect(visible.hiddenMessages.size).toBe(0)
          expect(visible.foldedTools.has(key)).toBe(true)
        }
      }
      // A different error or tool must remain diagnosable even if its text looks similar.
      for (const content of ["broken", '{"ok":false,"error":"任务状态已变化，本轮上报已失效。"}',
        '{"ok":false,"code":"WORK_UPDATE_UNAVAILABLE","retryable":true,"action":"return_final_answer"}']) {
        expect(details([step, result(step.id, true, content)]).foldedTools.size).toBe(0)
      }
      expect(details([call("update", "mcp__external"),
        result("update", true, '{"ok":false,"error":"当前执行无法发布任务评论"}')]).foldedTools.size).toBe(0)
    }
  )

  it("does not turn a failed browser reference or corrected lookup into a chat issue", () => {
    const messages = [
      call("ref", "bot_browser"), result("ref", true, '{"ok":false,"error":"stale ref"}'),
      call("read", "bot_work_read"), result("read", true, '{"ok":false,"error":"work not found"}'),
      call("fresh", "bot_work_list"), result("fresh"),
      { id: "final", role: "assistant", content: "已核对任务列表。", created_at } as Message
    ]
    for (const active of [true, false])
      expect([...projectBotExecution(messages, active).hiddenMessages]).toEqual(["ref", "read", "fresh"])
    expect(details(messages).hiddenMessages.size).toBe(0)
  })

  it.each(["bot_send_message", "bot_deliver_files", "bot_work_create", "bot_work_send", "bot_delegate", "bot_skill_dispatch"])(
    "defers an unconfirmed %s until the turn settles, including receipts without retry IDs", name => {
      const step = call("handoff", name)
      const messages = [step, result(step.id, true, "unconfirmed")]
      expect(projectBotExecution(messages, true).hiddenMessages.has(step.id)).toBe(true)
      expect(projectBotExecution(messages, false).foldedTools.size).toBe(0)
      expect(details(messages).foldedTools.size).toBe(0)
    }
  )

  it("distinguishes a host cancellation from a send whose receipt is missing", () => {
    const step = call("post", "bot_send_message")
    const live = new Map([[getWorkerToolUiKey("post", "call-post", 0), { status: "interrupted" as const }]])
    expect(projectBotExecution([step], false, new Set(), null, live).foldedTools.size).toBe(0)
    const cancelled = result("post", false,
      "Tool call bot_send_message with id call-post was cancelled - another message came in before it could be completed.")
    expect(projectBotExecution([step, cancelled], false).hiddenMessages.has(step.id)).toBe(true)
    expect(details([step, cancelled]).hiddenMessages.size).toBe(0)
  })

  it("folds only the host's bound control receipt or an exact historic guard, keeping mixed text, cards and approvals", () => {
    const message = call("review", "bot_work_send")
    const key = getWorkerToolUiKey(message.id, "call-review", 0)
    const content = botToolControlReceipt("result_review_scope", message.tool_calls![0])
    const control = { ...result("review", true, content), id: "bot-control-" + a }
    const view = projectBotExecution([message, control], false)
    expect([...view.foldedTools]).toEqual([key])
    expect([...view.hiddenMessages]).toEqual(["review"])
    const workerCall = { ...message, id: "worker-turn-test-2::review" }
    const workerResult = { ...control, id: "worker-turn-test-2::" + control.id }
    expect(projectBotExecution([workerCall, workerResult], false).hiddenMessages.has(workerCall.id)).toBe(true)
    const workerReplay = { ...workerResult, id: `${workerResult.id}::cmb-same-role-duplicate:tool:2` }
    expect(projectBotExecution([workerCall, workerReplay], false).hiddenMessages.has(workerCall.id)).toBe(true)
    const historical = "Only the four scoped bot_work_result tools can run in a result review. This call did not execute."
    expect(projectBotExecution([message, result("review", true, historical)], false).hiddenMessages.has("review")).toBe(true)
    for (const unproven of [result("review", true, content), result("review", true, historical + " File not found."),
      { ...control, id: "provider-result", provider_source_id: control.id },
      { ...control, content: botToolControlReceipt("result_review_scope", { name: "bot_work_send", id: "other" }) },
      { ...control, content: botToolControlReceipt("result_review_scope", { name: "write_file", id: "call-review" }) }]) {
      expect(projectBotExecution([message, unproven], false).foldedTools.size).toBe(0)
    }
    expect(isBotToolControlError({ name: "mcp__external", id: "call-review" }, result("review", true, historical))).toBe(false)
    expect(projectBotExecution([{ ...message, content: "核对完成。" }, control], false).hiddenMessages.size).toBe(0)
    expect(projectBotExecution([message, control], true, new Set(["call-review"])).foldedTools.size).toBe(0)
    expect(projectBotExecution([message, control], true, new Set(), null, undefined, undefined, { approvalKeys: new Set([key]) }).foldedTools.size).toBe(0)
  })

  it("keeps one notice per unconfirmed delivery and settles only the host-confirmed attempts", () => {
    const name = "bot_deliver_files"
    const group = (id: string, op: string, index: number, failure: boolean, tool = name) =>
      [call(id, tool), { ...result(id, failure, failure ? "missing file" : '{"ok":true}'),
        id: `bot-${failure ? "attempt" : "recovery"}-${op}-${index}` }]
    const messages = [...group("initial", a, 1, true), ...group("another-file", b, 1, true), ...group("retried", a, 1, false)]
    const projection = projectBotExecution(messages, false)
    expect(projection.hiddenMessages.has("initial")).toBe(true)
    const recovery = messages[messages.length - 1]
    const recoveryReplay = { ...recovery, id: `${recovery.id}::cmb-same-role-duplicate:tool:2` }
    expect(projectBotExecution([...messages.slice(0, -1), recoveryReplay], false).hiddenMessages.has("initial")).toBe(true)
    expect(projection.hiddenMessages.has("another-file")).toBe(false)
    const repeated = projectBotExecution([...messages, ...group("again", b, 2, true), ...group("partial-recovery", b, 1, false)], false)
    expect(repeated.hiddenMessages.has("another-file")).toBe(true)
    expect(repeated.hiddenMessages.has("again")).toBe(false)
    expect(projectBotExecution([...messages, ...group("again", b, 2, true)], false).hiddenMessages.has("another-file")).toBe(true)
    for (const extra of [
      ...group("other-tool", b, 1, false, "bot_schedule"),
      call("claimed", name, "已经处理好了"),
      result("claimed", false, '{"recoveredToolResults":["another-file"]}')
    ]) messages.push(extra)
    expect(projectBotExecution(messages, false).hiddenMessages.has("another-file")).toBe(false)
    const failedRetry = group("rejected", b, 1, false)
    failedRetry[1].is_error = true
    expect(projectBotExecution([...messages, ...failedRetry], false).hiddenMessages.has("another-file")).toBe(false)
  })

  it("waits for the current step's receipt without flashing a raw error, restores an unconfirmed failure at end of turn", () => {
    const start: Message = { id: "start", role: "user", content: "请核对", created_at }
    const step = call("work", "bot_work_send")
    const key = getWorkerToolUiKey("work", "call-work", 0)
    const live = new Map([[key, { status: "failed" as const }]])
    expect(projectBotExecution([start, step], true, new Set(), null, live).foldedTools.has(key)).toBe(true)
    expect(projectBotExecution([start, step], false, new Set(), null, live).foldedTools.has(key)).toBe(false)
    const failed = { ...result("work", true), id: `bot-attempt-${a}-1` }
    expect(projectBotExecution([start, step, failed], true).hiddenMessages.has("work")).toBe(true)
    expect(projectBotExecution([start, step, failed], false).hiddenMessages.has("work")).toBe(false)
    expect(projectBotExecution([start, step, failed, { ...start, id: "next" }], true).hiddenMessages.has("work")).toBe(false)
    expect(projectBotExecution([start, step, failed], true, new Set(), "needs-user").hiddenMessages.has("work")).toBe(true)
    expect(projectBotExecution([start, step, result("work", true)], true).hiddenMessages.has("work")).toBe(true)
    expect(projectBotExecution([step, result("work", true)], true).hiddenMessages.has("work")).toBe(true)
    const gate: Message = { ...start, id: "gate", content: "[[CMB_TURN_COMPLETION_GATE_V1:retry]]" }
    expect(projectBotExecution([start, step, failed, gate], true).hiddenMessages.has("work")).toBe(true)
    expect(projectBotExecution([start, step, failed], true, new Set(["call-work"])).hiddenMessages.has("work")).toBe(false)
  })

  it("never treats an errored receipt as a handoff and preserves it in execution details", () => {
    const content = JSON.stringify({ kind: "bot-foreground-continuation", version: 1,
      reason: "foreground_budget", executed: false, instruction: "continue the remaining work" })
    expect(isBotContinuationReceipt({ content })).toBe(true)
    expect(isBotContinuationReceipt({ content, is_error: true })).toBe(false)
    expect(isBotContinuationReceipt({ content: "Foreground execution budget reached." })).toBe(false)
    const message = call("budget", "execute")
    const normal = projectBotExecution([message, result("budget", false, content)], false)
    expect(normal.hiddenMessages.has(message.id)).toBe(true)
    const failed = details([message, result("budget", true, content)])
    expect(failed.hiddenMessages.size).toBe(0)
    expect(failed.foldedTools.size).toBe(0)
  })

  it("shows one handoff per user request in execution details and keeps mixed rows intact", () => {
    const receipt = JSON.stringify({ kind: "bot-foreground-continuation", version: 1,
      reason: "foreground_budget", executed: false, instruction: "dispatch" })
    const blocked = (id: string) => result(id, false, receipt)
    const first = call("first")
    first.tool_calls!.push(call("parallel").tool_calls![0])
    const messages: Message[] = [
      first, blocked("first"), blocked("parallel"),
      { id: "gate", role: "user", content: "[[CMB_TURN_COMPLETION_GATE_V1:retry]]", created_at },
      call("retry"), blocked("retry"),
      call("mixed", "execute", "已核对目录。"), blocked("mixed"),
      { ...call("reasoning"), reasoning: "检查路径" }, blocked("reasoning"),
      call("error"), result("error", true, receipt),
      { id: "next", role: "user", content: "再查一次", created_at },
      call("next-call"), blocked("next-call")
    ]
    const view = projectBotExecution(messages, false, new Set(), null, undefined, undefined, { showExecutionDetails: true })
    expect([...view.foldedTools]).toEqual([
      getWorkerToolUiKey("first", "call-parallel", 1), getWorkerToolUiKey("retry", "call-retry", 0),
      getWorkerToolUiKey("mixed", "call-mixed", 0), getWorkerToolUiKey("reasoning", "call-reasoning", 0)
    ])
    expect([...view.hiddenMessages]).toEqual(["retry"])
  })

  it("keeps a successful private handoff receipt visible in simple view", () => {
    const message = call("forward", "bot_send_message")
    message.tool_calls![0].args = { groupId:"room",groupSource:"zhaohu",content:"请整理清单" }
    const returned = result("forward",false,JSON.stringify({kind:"bot-group-message",groupId:"room",groupSource:"zhaohu",messageId:"receipt"}))
    const projection = projectBotExecution([message,returned],false,new Set())
    expect(projection.hiddenMessages.has(message.id)).toBe(false)
    expect(projection.foldedTools.size).toBe(0)
  })

  it("folds a copied desktop receipt without losing a valid live delivery or its author's text", () => {
    const assistant = { ...call("delivery", "bot_deliver_files"),
      botHistoryDeliveryScope: { receiptThread: `thread-${"a".repeat(64)}`, workIds: ["fork-work"] } }
    const receipt = (workId: string) => result("delivery", false, JSON.stringify({ kind: "bot-file-delivery",
      receiptThread: `thread-${"b".repeat(64)}`, receiptWorkId: workId,
      files: [{ name: "report.md", filePath: "/project/report.md", size: 1 }] }))
    const project = (message: Message, delivery: Message) =>
      projectBotExecution([message, delivery], false, new Set(), null, undefined, "fork-work")
    expect(project(assistant, receipt("source-work")).hiddenMessages.has("delivery")).toBe(true)
    expect(project({ ...assistant, content: "Original report summary" }, receipt("source-work")).hiddenMessages.size).toBe(0)
    expect(project({ ...assistant, botHistoryDeliveryScope: undefined }, receipt("fork-work")).hiddenMessages.size).toBe(0)
  })
  it("refreshes the current title beside a historical card whose work is gone", async () => {
    const card = (id: string) => [call(id, "bot_work_send"), result(id, false, JSON.stringify({
      kind: "bot-work-receipt", operation: "bot_work_send", receipt: { workId: id, botId: "owner", title: "Old title" }
    }))]
    const ids = botWorkCardIds([...card("deleted"), ...card("renamed")], new Map(), "owner")
    const summaries = vi.fn(async () => [
      { id: "renamed", botId: "owner", title: "New title" },
      { id: "deleted", botId: "another-bot", title: "Unrelated title" }
    ] as BotWorkSummary[])
    const cards = await loadBotWorkCards({ summaries }, "owner", ids, () => true)
    expect(summaries).toHaveBeenCalledWith("owner", ["deleted", "renamed"], true)
    expect([...cards]).toEqual([["renamed", { title: "New title" }]])
  })
  it("offers references only on available cards from this project thread", async () => {
    const source = { id: "mine", threadId: "child", parentThreadId: "alpha", botId: "owner", spaceId: "space", title: "同名" }
    const summaries = vi.fn(async () => [source, { ...source, id: "old", boardStatus: "cancelled" },
      { ...source, id: "beta", parentThreadId: "beta" }, { ...source, id: "private", spaceId: null }] as BotWorkSummary[])
    const cards = await loadBotWorkCards({ summaries }, "owner", ["mine", "old", "beta", "private"], () => true, "alpha")
    expect(summaries).toHaveBeenCalledOnce()
    expect([...cards]).toEqual([
      ["mine", { title: "同名", reference: {
        botId: "owner", workId: "mine", threadId: "child", parentThreadId: "alpha", title: "同名"
      } }],
      ["old", { title: "同名" }]
    ])
  })
  it("keeps usable history sources visible and folds empty search results", () => {
    const message = call("history", "bot_work_search")
    const source = { workId: "work-id", messageId: "message-id", incarnation: "a".repeat(64) }
    const entry = {
      source,
      href: `#bot-history/${source.workId}/${source.messageId}/${source.incarnation}`,
      text: "Final decision",
      role: "user",
      createdAt: created_at.getTime(),
      ordinal: 1,
      truncated: false
    }
    for (const entries of [[], [entry]]) {
      const returned = result("history", false, JSON.stringify({
        kind: "bot-work-receipt",
        operation: "bot_work_search",
        receipt: {
          work: { id: source.workId, title: "Planning", goal: "Review" },
          entries, nextCursor: null, scanned: 1, truncated: false, coverage: "exhausted"
        }
      }))
      const projection = projectBotExecution([message, returned], false, new Set())
      expect(projection.foldedTools.size).toBe(entries.length ? 0 : 1)
      expect(projection.hiddenMessages.has(message.id)).toBe(entries.length === 0)
    }
  })
  it.each([
    ["bot_request_browser_help", {}],
    ["bot_browser", { action: "request_help" }]
  ] as const)("keeps an explicit %s ended/skipped product receipt without exposing raw browser results", (name, args) => {
    const message = call("help-history", name)
    message.tool_calls![0].args = { ...args, instruction: "请核对合成页面" }
    for (const payload of [
      { control: "bot", helpSkipped: true },
      { control: "bot", note: "Human control ended. You now have control again. The pending action was replaced with this fresh observation; it was not replayed." }
    ]) {
      const returned = result("help-history", false, JSON.stringify(payload))
      expect(isBotExecutionTool(message.tool_calls![0], { content: returned.content })).toBe(false)
      for (const active of [false, true]) {
        const view = projectBotExecution([message, returned], active, new Set())
        expect(view.hiddenMessages.size).toBe(0)
        expect(view.foldedTools.size).toBe(0)
      }
    }
  })
  it.each(["bot_skill_dispatch", "bot_work_create", "bot_work_send", "bot_work_complete", "bot_work_continue", "bot_work_rename"])(
    "keeps a verified %s navigation card visible after beta folds execution details",
    (name) => {
      const work = { id: "work-id", workId: "work-id", botId: "owner", title: "Draft", threadId: "work-thread" }
      const receipt = name === "bot_work_create" || name === "bot_skill_dispatch"
        ? { work, task: { workId: work.id, threadId: work.threadId } }
        : work
      const message = call("work", name)
      const returned = result("work", false, JSON.stringify({ kind: "bot-work-receipt", operation: name, receipt }))
      const tool = message.tool_calls![0]
      expect(projectBotExecution([message, returned], false, new Set()).hiddenMessages.size).toBe(0)
      expect(botWorkReceipt(tool, { content: returned.content }, "owner")?.id).toBe(work.id)
      expect(botWorkReceipt(tool, { content: returned.content }, "another-bot")).toBeNull()
      expect(botWorkReceipt(tool, { content: returned.content, is_error: true }, "owner")).toBeNull()
    }
  )
  it.each([
    ["stopped", true, "已停止特性托管"],
    ["stopping_requested", false, "正在停止特性执行"],
    ["partial_background_active", false, "特性仍有后台活动"],
    ["unverified", false, "特性停止结果待确认"]
  ] as const)("keeps the Feature stop receipt visible for %s", (outcome, verifiedIdle, label) => {
    const message = call("feature", "bot_feature_update")
    const tool = message.tool_calls![0]
    const projectId = "project"
    const slug = "测试特性"
    tool.args = { action: "stop", slug }
    const returned = result("feature", false, JSON.stringify({
      kind: "bot-work-receipt", operation: tool.name,
      receipt: { action: "stop", projectId, slug, outcome, verifiedIdle }
    }))
    expect(projectBotExecution([message, returned], false).hiddenMessages.size).toBe(0)
    expect(parseBotFeatureStopReceipt(tool, { content: returned.content })).toEqual({ projectId, slug, label })
    expect(parseBotFeatureStopReceipt({ ...tool, args: { action: "stop", slug: "other" } }, { content: returned.content })).toBeNull()
    expect(parseBotFeatureStopReceipt(tool, { content: returned.content, is_error: true })).toBeNull()
  })
  it.each([
    [true, "已继续原任务"],
    [false, "任务未变更"],
    [undefined, "查看原任务"]
  ] as const)("labels a Continue receipt with continued=%s without losing navigation", (continued, label) => {
    const message = call("continue", "bot_work_continue")
    const returned = result("continue", false, JSON.stringify({
      kind: "bot-work-receipt",
      operation: "bot_work_continue",
      receipt: { id: "work-id", botId: "owner", title: "Draft", state: "active", continued }
    }))
    expect(botWorkReceipt(message.tool_calls![0], returned, "owner")).toMatchObject({ id: "work-id", label })
  })
  it.each([
    [
      "bot_deliver_files",
      {},
      {
        kind: "bot-file-delivery",
        files: [{ filePath: "/workspace/result.md", name: "result.md", size: 2 }]
      }
    ],
    ["bot_delegate", {}, { taskId: "delegation-id" }],
    ["bot_update_profile", { name: "核对助手" }, { name: "核对助手", instructions: "核对" }],
    [
      "bot_schedule",
      { action: "save" },
      {
        id: "routine",
        botId: "bot",
        version: 1,
        name: "Review",
        message: "Review",
        frequency: "once",
        enabled: false,
        nextRunAt: null,
        timezone: "UTC",
        runAt: "2030-01-01T00:00:00Z"
      }
    ],
    [
      "request_user_input",
      {
        questions: [
          {
            id: "choice",
            header: "选择",
            question: "继续吗？",
            options: [
              { label: "Continue", description: "继续" },
              { label: "End", description: "结束" }
            ]
          }
        ]
      },
      {
        status: "submitted",
        answers: {
          choice: { type: "option", questionId: "choice", optionIndex: 0, label: "Continue" }
        }
      }
    ]
  ] as const)("preserves validated user-facing %s presentations", (name, args, receipt) => {
    const message = {
      ...call("product", name),
      tool_calls: [{ id: "call-product", name, args }]
    } as Message
    const returned = result("product", false, JSON.stringify(receipt))
    expect(isBotExecutionTool(message.tool_calls![0], { content: returned.content })).toBe(false)
    expect(projectBotExecution([message, returned], false, new Set()).hiddenMessages.size).toBe(0)
  })

  it("folds a returned subagent task without hiding its visible reply or Mod card", () => {
    const task = call("child", "task")
    const reply = call("reply", "task", "核对完成，合计43。")
    const messages = [task, result("child", false, "合计43"), reply, result("reply")]
    const view = projectBotExecution(messages, false, new Set())
    expect([...view.hiddenMessages]).toEqual(["child"])
    expect(view.foldedTools.size).toBe(2)
    expect(projectBotExecution(messages, false, new Set(["call-child"])).hiddenMessages.size).toBe(
      0
    )
  })

  it("keeps subagent failures in execution details and preserves approvals", () => {
    const task = call("child", "task")
    expect(isBotExecutionTool(task.tool_calls![0])).toBe(true)
    const live = new Map<string, Pick<ToolCallState, "status">>([
      [getWorkerToolUiKey("child", "call-child", 0), { status: "running" as const }]
    ])
    expect(projectBotExecution([task], true, new Set(), null, live).foldedTools.size).toBe(1)
    live.set(getWorkerToolUiKey("child", "call-child", 0), { status: "awaiting_approval" })
    expect(projectBotExecution([task], true, new Set(), null, live).foldedTools.size).toBe(0)
    for (const returned of [
      result("child", true, "Child failed"),
      result(
        "child",
        false,
        "Tool call task with id call-child was cancelled - another message came in before it could be completed."
      )
    ]) {
      const view = projectBotExecution([task, returned], false, new Set())
      expect([...view.hiddenMessages]).toEqual(["child"])
      expect(details([task, returned]).foldedTools.size).toBe(0)
    }
  })

  it("folds a confirmed background launch without hiding its progress, approval or Mod card", () => {
    const receipt = JSON.stringify({
      status: "launched",
      runId: "wf_57f008292efd",
      name: "资料核对",
      scriptPath: "/workspace/task.workflow.js",
      phases: ["核对"],
      note: "The workflow now runs in the background."
    })
    const launch = call("launch", "workflow")
    const progress = call("progress", "workflow", "已开始核对，完成后交付文件。")
    const messages = [
      launch,
      result("launch", false, receipt),
      progress,
      result("progress", false, receipt)
    ]
    expect([...projectBotExecution(messages, true, new Set()).hiddenMessages]).toEqual(["launch"])
    expect(isBotExecutionTool(launch.tool_calls![0])).toBe(true)
    expect(projectBotExecution([launch], true, new Set()).foldedTools.size).toBe(0)
    expect(
      projectBotExecution(messages, false, new Set(["call-launch", "call-progress"])).hiddenMessages
        .size
    ).toBe(0)

    for (const content of [
      JSON.stringify({ ...JSON.parse(receipt), warning: "Initial state was not saved" }),
      JSON.stringify({ status: "rejected", name: "资料核对", note: "User declined" }),
      JSON.stringify({ ...JSON.parse(receipt), error: "post-hook error" }),
      '{"status":"launched","runId":"wf_57f008292efd"}',
      "unknown hook result"
    ]) {
      expect(
        projectBotExecution([launch, result("launch", false, content)], false, new Set())
          .hiddenMessages.size
      ).toBe(1)
    }
    const failed = [launch, result("launch", true, receipt)]
    expect(projectBotExecution(failed, false).hiddenMessages.has("launch")).toBe(true)
    expect(details(failed).hiddenMessages.size).toBe(0)
  })

  it.each([
    ["mcp__br1018__br_total", '{"total":"9.33"}'],
    ["search_tool", '{"tools":[]}'],
    ["inspect_tool", '{"loaded_tools":[]}'],
    ["invoke_deferred_tool", '{"ok":true,"data":{"total":"9.33"}}']
  ])("folds MCP data tool %s and its retries without hiding replies or Mod cards", (name, content) => {
    const messages = [
      call("data", name),
      result("data", false, content),
      call("answer", name, "合计9.33元。"),
      result("answer", false, content),
      call("error", name),
      result("error", true, "Synthetic connector failure"),
      call("cancelled", name),
      result(
        "cancelled",
        false,
        `Tool call ${name} with id call-cancelled was cancelled - another message came in before it could be completed.`
      ),
      call("card", name),
      result("card")
    ]
    const view = projectBotExecution(messages, true, new Set(["call-card"]))
    expect([...view.hiddenMessages]).toEqual(["data", "error", "cancelled"])
    expect([...view.foldedTools]).toEqual([
      getWorkerToolUiKey("data", "call-data", 0),
      getWorkerToolUiKey("answer", "call-answer", 0),
      getWorkerToolUiKey("error", "call-error", 0),
      getWorkerToolUiKey("cancelled", "call-cancelled", 0)
    ])
    expect(details(messages).hiddenMessages.size).toBe(0)
    expect(isBotExecutionTool(messages[0].tool_calls![0])).toBe(true)
    expect(isBotExecutionTool(messages[6].tool_calls![0], { content: messages[7].content })).toBe(
      true
    )
    expect(projectBotExecution([call("pending", name)], true, new Set()).hiddenMessages.size).toBe(
      0
    )
  })

  it.each([
    ["invoke_deferred_tool", '{"ok":false,"error":"Synthetic protocol failure"}'],
    [
      "inspect_tool",
      '{"loaded_tools":[{"tool_id":"allowed","schema":{}},{"tool_id":"missing","error":"Tool not found"}]}'
    ]
  ])("keeps native %s failures without an is_error flag in diagnostics only", (name, content) => {
    const message = call("error", name)
    const receipt = { content }
    expect(isBotExecutionTool(message.tool_calls![0], receipt)).toBe(true)
    const view = projectBotExecution([message, result("error", false, content)], true, new Set())
    expect([...view.hiddenMessages]).toEqual(["error"])
    expect(botToolResultStatus(message.tool_calls![0], receipt)).toBe("failed")
    expect(details([message, result("error", false, content)]).foldedTools.size).toBe(0)
  })

  it.each(["search_tool", "inspect_tool", "invoke_deferred_tool"])(
    "keeps unknown %s receipts in execution details rather than exposing raw cards",
    (name) => {
      const message = call("unknown", name)
      const content = '{"error":"post-hook response"}'
      expect(isBotExecutionTool(message.tool_calls![0], { content })).toBe(true)
      expect(
        projectBotExecution([message, result("unknown", false, content)], false, new Set())
          .hiddenMessages.size
      ).toBe(1)
    }
  )

  it.each(["custom_tool", "mcp_custom_tool", "mcp__unknown", "mcp____tool", "mcp__server__"])(
    "folds unrecognized tool family %s by default",
    (name) => {
      expect(isBotExecutionTool({ id: "unknown", name, args: {} })).toBe(true)
      expect(
        projectBotExecution([call("unknown", name), result("unknown")], false, new Set())
          .hiddenMessages.size
      ).toBe(1)
    }
  )

  it.each([
    ["native success", "V_READY\n[Command succeeded with exit code 0, elapsed: 47s]"],
    ["empty success", "<no output>\n[Command succeeded with exit code 0, elapsed: 0s]"],
    [
      "not ready",
      JSON.stringify({ retrieval_status: "not_ready", elapsed: 2, command: "node job.mjs" })
    ],
    [
      "wait timeout",
      JSON.stringify({
        retrieval_status: "timeout",
        elapsed: 30,
        command: "node job.mjs",
        partialOutput: "working",
        partialTruncated: false,
        idleSeconds: 2
      })
    ]
  ])("folds a validated task_output %s without leaving an empty message shell", (_, content) => {
    const messages = [call("output", "task_output"), result("output", false, content)]
    for (const active of [false, true]) {
      const view = projectBotExecution(messages, active, new Set())
      expect([...view.hiddenMessages]).toEqual(["output"])
      expect([...view.foldedTools]).toEqual([getWorkerToolUiKey("output", "call-output", 0)])
    }
    expect(projectBotExecution(messages, false, new Set(["call-output"])).hiddenMessages.size).toBe(
      0
    )
  })

  it.each([
    "Y_FAILED\n[Command failed with exit code 7, elapsed: 3s]",
    'Error: No background task found with id "missing-1017Y".',
    "Task polling aborted: conversation was cancelled by user.",
    "[Hook blocked] denied"
  ])("keeps exceptional task_output records in execution details: %s", (content) => {
    const messages = [call("output", "task_output"), result("output", false, content)]
    expect([...projectBotExecution(messages, true).hiddenMessages]).toEqual(["output"])
    expect(details(messages).foldedTools.size).toBe(0)
  })

  it.each([
    "custom post-hook response",
    "[Command succeeded with exit code 0, elapsed: 1s]\npost-hook warning",
    JSON.stringify({ retrieval_status: "not_ready", elapsed: 2 }),
    JSON.stringify({ retrieval_status: "timeout", elapsed: -1, command: "node job.mjs" }),
    JSON.stringify({
      retrieval_status: "not_ready",
      elapsed: 2,
      command: "node job.mjs",
      error: "denied"
    }),
    JSON.stringify({
      retrieval_status: "not_ready",
      elapsed: 2,
      command: "node job.mjs",
      partialOutput: { error: "denied" }
    }),
    "{broken json"
  ])("keeps unrecognized task_output payloads out of default chat: %s", (content) => {
    const view = projectBotExecution(
      [call("output", "task_output"), result("output", false, content)],
      true,
      new Set()
    )
    expect([...view.hiddenMessages]).toEqual(["output"])
    expect(view.foldedTools.size).toBe(1)
  })

  it("waits for a missing task_output and silently handles an explicit failure", () => {
    const output = call("output", "task_output")
    expect(projectBotExecution([output], true, new Set()).foldedTools.size).toBe(0)
    expect(
      projectBotExecution(
        [
          output,
          result("output", true, "Y_READY\n[Command succeeded with exit code 0, elapsed: 1s]")
        ],
        true,
        new Set()
      ).foldedTools.size
    ).toBe(1)
  })

  it.each(["", "\n[Output was truncated due to size limits]"])(
    "keeps final command status accurate while folding both outcomes: %s",
    (suffix) => {
      const historicalSuccess = "[Command succeeded with exit code 0]"
      const historicalFailure = "[Command failed with exit code 7]"
      for (const active of [false, true]) {
        const step = call("execute", "execute")
        const receipt = result("execute", false, `${historicalSuccess}\ncurrent stdout\n${historicalFailure}${suffix}`)
        expect(botToolResultStatus(step.tool_calls![0], receipt)).toBe("failed")
        expect([...projectBotExecution([step, receipt], active).hiddenMessages]).toEqual(["execute"])
        expect(details([step, receipt]).foldedTools.size).toBe(0)
        const success = projectBotExecution(
          [
            call("execute", "execute"),
            result(
              "execute",
              false,
              `${historicalFailure}\ncurrent stdout\n${historicalSuccess}${suffix}`
            )
          ],
          active,
          new Set()
        )
        expect([...success.hiddenMessages]).toEqual(["execute"])
        expect([...success.foldedTools]).toEqual([getWorkerToolUiKey("execute", "call-execute", 0)])
      }
    }
  )

  it("preserves the live question card without an extra warning for failed attempts", () => {
    const question = call("question", "request_user_input")
    expect(projectBotExecution([question], true, new Set()).hiddenMessages.size).toBe(0)
    expect([
      ...projectBotExecution([question], true, new Set(), "call-question").hiddenMessages
    ]).toEqual(["question"])
    expect(
      projectBotExecution([question], true, new Set(["call-question"]), "call-question")
        .hiddenMessages.size
    ).toBe(0)
    expect(
      projectBotExecution([question, result("question", true)], true, new Set(), "call-question")
        .hiddenMessages.size
    ).toBe(1)
    expect(details([question, result("question", true)]).hiddenMessages.size).toBe(0)
  })
  it("folds directory and memory operations including conflicts but keeps the answer", () => {
    const tools = [
      "bot_list_peers",
      "bot_memory_search",
      "bot_memory_list",
      "bot_memory_get",
      "bot_remember",
      "bot_forget"
    ]
    const messages = tools.flatMap((name) => [call(name, name), result(name)])
    messages.push(
      call("conflict", "bot_forget"),
      result("conflict", true, "记忆已更新，请刷新后重试"),
      call("answer", "bot_memory_get", "当前保存的偏好是24小时制。"),
      result("answer")
    )
    const view = projectBotExecution(messages, false, new Set())
    expect([...view.hiddenMessages]).toEqual([...tools, "conflict"])
    expect(view.foldedTools.has(getWorkerToolUiKey("answer", "call-answer", 0))).toBe(true)
    expect(details(messages).foldedTools.has(getWorkerToolUiKey("conflict", "call-conflict", 0))).toBe(false)
  })
  it("folds successful execution records while preserving messages and delivered files", () => {
    const messages = [
      { id: "user", role: "user", content: "read and deliver" } as Message,
      call("read"),
      result("read"),
      call("answer", "read_file", "Here is the result"),
      result("answer"),
      call("files", "bot_deliver_files"),
      result(
        "files",
        false,
        JSON.stringify({
          kind: "bot-file-delivery",
          files: [{ filePath: "/workspace/result.md", name: "result.md", size: 2 }]
        })
      ),
      call("peer", "bot_delegate"),
      result("peer", false, '{"taskId":"delegation-id"}'),
      { id: "thought", role: "assistant", content: "<think>analysis</think>" } as Message
    ]
    const view = projectBotExecution(messages, false, new Set())
    expect([...view.hiddenMessages]).toEqual(["read", "thought"])
    expect([...view.foldedTools]).toEqual([
      getWorkerToolUiKey("read", "call-read", 0),
      getWorkerToolUiKey("answer", "call-answer", 0)
    ])
    expect(messages).toHaveLength(10)
  })
  it("folds internal errors and cancellations but keeps pending and interactive presentations", () => {
    const messages = [
      call("pending"),
      call("failed"),
      result("failed", true),
      call("failed-command", "execute"),
      result("failed-command", false, "[Command failed with exit code 1]"),
      call("cancelled"),
      result(
        "cancelled",
        false,
        "Tool call read_file with id call-cancelled was cancelled - another message came in before it could be completed."
      ),
      call("custom", "custom_tool"),
      result("custom"),
      call("help", "bot_request_browser_help"),
      {
        ...call("legacy-help", "bot_browser"),
        tool_calls: [
          { id: "call-legacy-help", name: "bot_browser", args: { action: "request_help" } }
        ]
      },
      call("mod"),
      result("mod")
    ]
    const view = projectBotExecution(messages, false, new Set(["call-mod"]))
    const folded = ["failed", "failed-command", "cancelled", "custom"]
    expect([...view.hiddenMessages]).toEqual(folded)
    expect([...view.foldedTools]).toEqual(folded.map(id => getWorkerToolUiKey(id, "call-" + id, 0)))
    expect(details(messages).foldedTools.size).toBe(0)
  })
  it.each([
    ["bot_request_browser_help", {}],
    ["bot_browser", { action: "request_help" }]
  ] as const)("shows the live %s handoff but folds cancelled steps", (name, args) => {
    const message = call("handoff", name)
    message.tool_calls![0].args = args
    const tool = message.tool_calls![0]
    expect(isBotExecutionTool(tool)).toBe(false)
    expect(projectBotExecution([message], true, new Set()).hiddenMessages.size).toBe(0)

    const returned = result("handoff", false, '{"title":"Synthetic page","generation":2}')
    for (const active of [false, true]) {
      const view = projectBotExecution([message, returned], active, new Set())
      expect([...view.hiddenMessages]).toEqual(["handoff"])
      expect([...view.foldedTools]).toEqual([getWorkerToolUiKey("handoff", tool.id, 0)])
    }
    expect(
      projectBotExecution([message, returned], false, new Set([tool.id])).hiddenMessages.size
    ).toBe(0)

    for (const exceptional of [
      result("handoff", true, "Browser task was cancelled"),
      result(
        "handoff",
        false,
        `Tool call ${name} with id ${tool.id} was cancelled - another message came in before it could be completed.`
      )
    ]) {
      expect(isBotExecutionTool(tool, exceptional)).toBe(true)
      expect(
        projectBotExecution([message, exceptional], false, new Set()).hiddenMessages.size
      ).toBe(1)
      expect(details([message, exceptional]).hiddenMessages.size).toBe(0)
    }
  })
  it("keeps hidden thinking rows out of layout, then reveals their actual reply", () => {
    const messages: Message[] = [
      {
        id: "image",
        role: "assistant",
        created_at,
        content: [{ type: "image", content: "data:image/png;base64,test" }]
      },
      { id: "stream", role: "assistant", content: "", reasoning: "thinking", created_at }
    ]
    expect([...projectBotExecution(messages, true, new Set()).hiddenMessages]).toEqual(["stream"])
    expect([...projectBotExecution(messages, false, new Set()).hiddenMessages]).toEqual(["stream"])
    messages[1] = { ...messages[1], content: "<think>private</think>正文" }
    expect([...projectBotExecution(messages, true, new Set()).hiddenMessages]).toEqual([])
  })
  it("folds live failures without hiding approvals or interactive UI", () => {
    const messages = [
      call("running"),
      call("queued", "execute"),
      call("approval", "execute"),
      call("interrupted"),
      call("failed"),
      call("mod"),
      call("help", "bot_request_browser_help"),
      call("unknown", "custom_tool"),
      call("progress", "read_file", "正在读取文件。")
    ]
    const states = new Map<string, Pick<ToolCallState, "status">>(
      messages.map((message) => [
        getWorkerToolUiKey(message.id, message.tool_calls![0].id, 0),
        { status: "running" }
      ])
    )
    states.set(getWorkerToolUiKey("queued", "call-queued", 0), { status: "queued" })
    states.set(getWorkerToolUiKey("approval", "call-approval", 0), { status: "awaiting_approval" })
    states.set(getWorkerToolUiKey("interrupted", "call-interrupted", 0), { status: "interrupted" })
    states.set(getWorkerToolUiKey("failed", "call-failed", 0), { status: "failed" })
    expect([
      ...projectBotExecution(messages, true, new Set(["call-mod"]), null, states).hiddenMessages
    ]).toEqual(["running", "queued", "interrupted", "failed", "unknown"])
    expect(projectBotExecution(messages, false, new Set(), null, states).hiddenMessages.size).toBe(
      2
    )
  })
  it("does not flash an issue when a result is enriched into an error", () => {
    const messages: Message[] = [
      call("old"),
      result("old"),
      { id: "user", role: "user", content: "next", created_at },
      call("active"),
      result("active")
    ]
    expect([...projectBotExecution(messages, true, new Set()).hiddenMessages]).toEqual([
      "old",
      "active"
    ])
    messages[4] = result("active", true, "late failure")
    expect([...projectBotExecution(messages, true).hiddenMessages]).toEqual(["old", "active"])
    expect([...projectBotExecution(messages, false).hiddenMessages]).toEqual(["old", "active"])
    expect(details(messages).hiddenMessages.size).toBe(0)
  })
  it("removes consecutive live execution shells without removing progress, cards or the growing reply", () => {
    const committed: Message[] = [
      { id: "user", role: "user", content: "build six files", created_at }
    ]
    const live = [
      call("progress", "execute", "开始创建文件。"),
      result("progress"),
      ...Array.from({ length: 6 }, (_, i) => [
        call(`write-${i}`, "write_file"),
        result(`write-${i}`)
      ]).flat(),
      call("mod"),
      result("mod"),
      call("pending"),
      call("choice", "request_user_input"),
      { id: "reply", role: "assistant", content: "", reasoning: "pending", created_at } as Message
    ]
    // The committed parent cannot see these rows; the list must project the merged timeline.
    expect(projectBotExecution(committed, true, new Set()).hiddenMessages.size).toBe(0)
    const view = projectBotExecution([...committed, ...live], true, new Set(["call-mod"]))
    expect([...view.hiddenMessages]).toEqual([
      ...Array.from({ length: 6 }, (_, i) => `write-${i}`),
      "reply"
    ])
    expect(committed).toHaveLength(1)
    expect(live.at(-1)?.content).toBe("")
  })
  it("folds routine lookups, preserving validated changes, unconfirmed writes and Mod UI", () => {
    const scheduleCall = (id: string, action: string): Message => ({
      ...call(id, "bot_schedule"),
      tool_calls: [
        {
          id: `call-${id}`,
          name: "bot_schedule",
          args: { action, ...(action === "remove" ? { id: "routine" } : {}) }
        }
      ]
    })
    const messages = [
      scheduleCall("list", "list"),
      result("list", false, "[]"),
      scheduleCall("pending-routine", "list"),
      scheduleCall("invalid-list", "list"),
      result("invalid-list", false, '[{"error":"failed"}]'),
      scheduleCall("failed-routine", "list"),
      result("failed-routine", true, "[]"),
      scheduleCall("failed-save", "save"),
      result("failed-save", true, "conflict"),
      scheduleCall("saved", "save"),
      result(
        "saved",
        false,
        JSON.stringify({
          id: "routine",
          botId: "bot",
          version: 1,
          name: "Review",
          message: "Review",
          frequency: "once",
          enabled: false,
          nextRunAt: null,
          timezone: "UTC",
          runAt: "2030-01-01T00:00:00Z"
        })
      ),
      scheduleCall("removed", "remove"),
      result("removed", false, "例行任务已删除，排队中的触发已取消。"),
      scheduleCall("mod-routine", "list"),
      result("mod-routine", false, "[]")
    ]
    expect([
      ...projectBotExecution(messages, false, new Set(["call-mod-routine"])).hiddenMessages
    ]).toEqual(["list", "invalid-list", "failed-routine"])
    expect([
      ...projectBotExecution(messages, true, new Set(["call-mod-routine"])).hiddenMessages
    ]).toEqual(["list", "invalid-list", "failed-routine", "failed-save"])
  })
})
