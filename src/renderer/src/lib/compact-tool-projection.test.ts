import { describe, expect, it } from "vitest"
import { compactPhaseSummary } from "./live-tool-phases"
import type { Message, ToolCall } from "../types"
import { NOTIFICATION_ASSISTANT_ID_PREFIX } from "../../../shared/graph-transcript-boundary"
import { buildToolResultAssociations, getWorkerToolUiKey } from "./worker-tool-result-key"
import { CompactToolReadingStore } from "./compact-tool-reading"
import {
  applyWorkflowProgressEvent,
  archivedWorkflowCardRequests,
  compactWorkflowAgentRoster,
  indexWorkflowDetailPhases,
  previewWorkflowPhases,
  projectWorkflowCards,
  rememberCompletedWorkflowCard,
  type CompletedWorkflowCard,
  type WorkflowRunView
} from "./workflow-run-view"
import {
  compactFilePathKey,
  compactReasoningKey,
  createCompactToolProjector,
  type CompactGroup,
  type CompactProjectionInput,
  type CompactToolProjection
} from "./compact-tool-projection"

const call = (name: string, path?: string, id = name): ToolCall => ({
  name,
  id,
  args: path ? { path } : {}
})
const assistant = (
  id: string,
  tool_calls: ToolCall[] = [],
  content = "",
  reasoning?: string
): Message => ({ id, role: "assistant", content, tool_calls, reasoning, created_at: new Date(0) })
const user = (id: string): Message => ({
  id,
  role: "user",
  content: "开始",
  created_at: new Date(0)
})
const input = (
  messages: Message[],
  extras?: Partial<CompactProjectionInput>
): CompactProjectionInput => ({
  enabled: true,
  threadId: "main",
  messages,
  visibleMessageIndexes: messages.map((_, i) => i),
  changedMessages: [],
  structureVersion: 1,
  isLoading: false,
  workspacePath: "/repo",
  ...extras
})

function allGroups(projection: CompactToolProjection) {
  return Array.from(projection.rows.values()).flatMap((row) => [
    ...row.beforeBody,
    ...row.afterBody.filter((item): item is CompactGroup => item.kind === "group")
  ])
}

describe("compact tool display", () => {
  it("groups repeated attachment reads without swallowing approvals or executable commands", () => {
    const calls = Array.from({ length: 7 }, (_, i) =>
      assistant("a" + i, [call("read_attachment_text", undefined, "read" + i)]))
    const messages = [user("u"), ...calls, assistant("image", [call("view_attachment_image")])]
    const [group] = allGroups(createCompactToolProjector()(input(messages))!)
    expect(group.items).toHaveLength(8)
    expect(group.statistics).toBe("已查阅 附件 8 次")
    const split = createCompactToolProjector()(input([...messages, assistant("cmd", [call("execute")])], {
      pendingApprovalToolCallKeys: new Set([group.items[2].key])
    }))!
    expect(allGroups(split)).toHaveLength(2)
    expect(allGroups(split).at(-1)?.statistics).toContain("已执行 1 命令")
    expect(split.rows.get(3)?.afterBody).toContainEqual({ kind: "original", slot: 0 })
  })

  it.each(["task", "custom_mcp"])("counts live tools before a standalone %s card", name => {
    const messages = [user("u"), assistant("a", [
      call("read_file", "a.txt", "a1"), call("read_file", "b.txt", "a2"), call(name)
    ])]
    const [group] = allGroups(createCompactToolProjector()(input(messages, { isLoading: true }))!)
    expect(group.running).toBe(false)
    expect(group.items).toHaveLength(2)
    const states = new Map(group.items.map(item => [item.key, {
      id: item.key, status: "running" as const, phase: "running" as const, updatedAt: new Date()
    }]))
    expect(compactPhaseSummary(group.items, states)).toBe("2 项处理中")
    const results = new Map([[group.items[0].key, {}]])
    expect(compactPhaseSummary(group.items, states, results)).toBe("1 项处理中 · 1 项已返回")
    results.set(group.items[1].key, {})
    expect(compactPhaseSummary(group.items, states, results)).toBeUndefined()
    expect(compactPhaseSummary(group.items, new Map())).toBeUndefined()
  })

  it("keeps unassigned stages and groups repeated stage names only once", () => {
    const phases = ["Earlier", "Unstarted", "Earlier", "Later", "Unstarted", "Runtime-only"]
    const agents = [
      ...Array.from({ length: 240 }, () => ({ phase: "Earlier" })),
      { phase: "Later" },
      { phase: null }
    ]
    const index = indexWorkflowDetailPhases(phases, agents)
    expect(index.positions.get("Earlier")).toBe(0)
    expect(index.positions.get("Later")).toBe(3)
    expect(index.plainRows).toEqual([
      { phase: "Unstarted", position: 1 },
      { phase: "Runtime-only", position: 5 }
    ])
    expect(indexWorkflowDetailPhases([], agents).plainRows).toEqual([])
  })

  it("keeps every stage in execution order on the scrollable compact rail", () => {
    const phases = Array.from({ length: 7 }, (_, i) => `Phase ${i + 1}`)
    const run: WorkflowRunView = {
      runId: "wf_preview", name: "Preview", description: "", status: "running", resumed: false,
      phases, currentPhase: "Phase 7", worktrees: [], logs: [], stats: null, startedAtMs: 0,
      agents: [phases[0], "Phase 6", "Agent-only phase", null].map((phase, agentIndex) => ({
        phase, agentIndex, label: `Agent ${agentIndex}`, status: "completed", outputTokens: 0, durationMs: 0
      }))
    }
    const preview = previewWorkflowPhases(run)
    expect(preview.currentPosition).toBe(6)
    expect(preview.phaseCount).toBe(8)
    expect(preview.groups.map(group => group.phase)).toEqual([...phases, "Agent-only phase", null])
    expect(preview.groups.flatMap(group => group.agents.map(agent => agent.agentIndex))).toEqual([0, 1, 2, 3])
  })

  it("surfaces active and failed agents in a hundred-agent phase without reordering the run", () => {
    const agents: WorkflowRunView["agents"] = Array.from({length: 100}, (_, index) => ({
      agentIndex: index + 1, label: String(index + 1), phase: "review",
      status: index === 99 ? "running" : index === 97 ? "error" : "completed", outputTokens: 0, durationMs: 0
    }))
    const roster = compactWorkflowAgentRoster(agents)
    expect(roster.pinned.map(agent => agent.agentIndex)).toEqual([100, 98, 1, 2, 3])
    expect(roster.rest).toHaveLength(95)
    expect(roster.rest[0]).toBe(agents[3])
    expect(agents[0].agentIndex).toBe(1)
    expect(compactWorkflowAgentRoster(agents.slice(-6)).pinned).toEqual(agents.slice(-6))
  })

  it("numbers failed drafts within their turn and only supersedes drafts in the same workflow lineage", () => {
    const sites = new Map([
      ["draft1", { anchor: 2, turnId: "u1" }], ["resume", { anchor: 2, turnId: "u1", pendingResumeRunId: "wf_old" }],
      ["draft2", { anchor: 2, turnId: "u1" }], ["next", { anchor: 3, turnId: "u2" }],
      ["launched", { anchor: 3, turnId: "u2" }], ["fresh", { anchor: 3, turnId: "u2" }],
      ["partial", { anchor: 4 }]
    ])
    const results = new Map(Array.from(sites.keys(), key => [key, {
      content: key === "launched" ? '{"status":"launched","runId":"wf_retry","name":"Retry"}' : "invalid meta: description: Invalid input"
    }]))
    const { drafts } = projectWorkflowCards(sites, results)
    expect(drafts.get("draft1")).toEqual({ ordinal: 1, superseded: true })
    expect(drafts.get("draft2")).toEqual({ ordinal: 2, superseded: true })
    expect(drafts.get("resume")).toEqual({ ordinal: 1, superseded: false })
    expect(drafts.get("next")?.ordinal).toBe(1)
    expect(drafts.get("fresh")?.ordinal).toBe(1)
    expect(drafts.get("partial")).toEqual({ ordinal: undefined, superseded: false })
  })

  it("keeps workflow cards on their launching reply when notifications and later turns arrive", () => {
    const first = { runId: "wf_first", name: "Read markers" }
    const second = { runId: "wf_second", name: "Check markers" }
    const workflow = call("workflow")
    const messages = [
      user("one"), assistant("launch-one", [workflow]), assistant("reply-one", [], "Started"),
      assistant(`${NOTIFICATION_ASSISTANT_ID_PREFIX}done`, [], "Completed"),
      user("two"), assistant("launch-two", [workflow]), assistant("reply-two", [], "Started")
    ].map((message, ordinal) => ({ ...message, ordinal }))
    const receipts = new Map([
      [getWorkerToolUiKey("launch-one", workflow.id, 0), { content: JSON.stringify({ status: "launched", ...first }) + "\n\n[Hook context]\nchecked" }],
      [getWorkerToolUiKey("launch-two", workflow.id, 0), { content: JSON.stringify({ status: "launched", ...second }) }]
    ])
    const project = createCompactToolProjector()
    const finished = project(input(messages))!
    expect(projectWorkflowCards(finished.workflowSites, receipts, second.runId)).toMatchObject({
      cards: new Map([[2, [first]], [6, [second]]]), liveAnchor: 6
    })
    expect(finished.visibleMessageIndexes).toEqual(expect.arrayContaining([2, 6]))
    expect(finished.rows.get(3)).toMatchObject({
      showBody: true, preserveAssistantHead: true, beforeBody: [], afterBody: []
    })

    const passiveStart = project(input(messages, { isLoading: true }))!
    expect(projectWorkflowCards(passiveStart.workflowSites, receipts, second.runId).liveAnchor).toBe(6)

    const resuming = [...messages, user("resume"), assistant("resume-call", [{
      name: "workflow", id: "resume", args: { resumeFromRunId: ` ${second.runId} ` }
    }])]
    const pending = createCompactToolProjector()(input(resuming, { isLoading: true }))!
    const originalCards = new Map([[2, [first]], [6, [second]]])
    expect(projectWorkflowCards(pending.workflowSites, receipts, second.runId)).toMatchObject({
      cards: originalCards, liveAnchor: 6
    })
    expect(projectWorkflowCards(pending.workflowSites, receipts, second.runId, undefined, undefined, { running: true })).toMatchObject({
      cards: originalCards, liveAnchor: undefined
    })
    const stopped = createCompactToolProjector()(input(resuming, { interrupted: true }))!
    expect(projectWorkflowCards(stopped.workflowSites, receipts, second.runId, undefined, undefined, { running: true })).toMatchObject({
      cards: originalCards, liveAnchor: undefined
    })
    expect(projectWorkflowCards(finished.workflowSites, receipts, undefined, 4).cards)
      .toEqual(new Map([[6, [{ ...second, callKey: getWorkerToolUiKey("launch-two", workflow.id, 0) }]]]))

    const resumeKey = getWorkerToolUiKey("resume-call", "resume", 0)
    receipts.set(resumeKey, { content: '{"status":"rejected"}' })
    expect(projectWorkflowCards(pending.workflowSites, receipts, second.runId)).toMatchObject({
      cards: originalCards, liveAnchor: 6
    })
    receipts.set(resumeKey, {
      content: JSON.stringify({ status: "launched", ...second })
    })
    const resumed = project(input([...resuming, assistant("resumed", [], "Resumed")], {
      structureVersion: 2
    }))!
    expect(projectWorkflowCards(resumed.workflowSites, receipts, second.runId)).toMatchObject({
      cards: new Map([[2, [first]], [6, [{ ...second, superseded: true }]], [9, [second]]]), liveAnchor: 9
    })
  })

  it("only marks a historical launch ended after its native receipt precedes another owned launch", () => {
    const receipt = (id: string, runId: string, owner: string, ordinal?: number): Message => ({
      id, ordinal, role: "tool", name: "workflow", tool_call_id: "workflow", created_at: new Date(0),
      content: JSON.stringify({ status: "launched", name: runId, runId, scriptPath: `/projects/${owner}/workflows/${runId}.workflow.js` }),
    })
    const cards = (owner: string, ordinal?: number, laterOwner = "here", laterId = "wf_b", laterReceipt: number | null = 6) => {
      const messages = [
        user("one"), { ...assistant("call-a", [call("workflow")]), ordinal: 1 }, receipt("result-a", "wf_a", owner, ordinal),
        user("two"), { ...assistant("call-b", [call("workflow")]), ordinal: 5 },
        ...(laterReceipt === null ? [] : [receipt("result-b", laterId, laterOwner, laterReceipt)])
      ]
      const sites = createCompactToolProjector()(input(messages))!.workflowSites
      return projectWorkflowCards(sites, buildToolResultAssociations(messages), laterId, undefined, "here").cards
    }
    expect(cards("here", 2).get(1)?.[0]).toMatchObject({
      ended: true, archiveAttempt: { callOrdinal: 1, receiptOrdinal: 2, resumed: false }
    })
    expect(cards("here", 2).get(4)?.[0]).not.toHaveProperty("ended")
    for (const unclear of [cards("here"), cards("here", 5), cards("here", 0), cards("here", 2.5), cards("parent", 2),
      cards("here", 2, "parent"), cards("here", 2, "here", "wf_b", null), cards("here", 2, "here", "wf_b", 4),
      cards("here", 2, "here", "wf_b", Infinity)]) {
      expect(unclear.get(1)?.[0]).not.toHaveProperty("ended")
    }
    for (const unclear of [cards("here"), cards("here", 0), cards("here", 2.5), cards("parent", 2)]) {
      expect(unclear.get(1)?.[0]).not.toHaveProperty("archiveAttempt")
    }
    const superseded = cards("here", 2, "here", "wf_a").get(1)?.[0]
    expect(superseded).toHaveProperty("superseded", true)
    expect(superseded).not.toHaveProperty("archiveAttempt")
  })

  it("only requests recent cards with a proven attempt in the contiguous history tail", () => {
    const entries = Array.from({ length: 14 }, (_, i) => ({
      runId: `wf_${i}`, name: "history", callKey: `call${i}`, ended: true as const, superseded: i === 11,
      archiveAttempt: i === 12 ? undefined : { callOrdinal: 2 * i, receiptOrdinal: 2 * i + 1, resumed: i === 10 }
    }))
    const sites = new Map(entries.map((entry, i) => [entry.callKey, { pendingResumeRunId: i === 12 ? entry.runId : undefined }]))
    const cards = new Map(entries.map((entry, i) => [i, [entry]]))
    const requests = (start: number): [string, string][] => Array.from(archivedWorkflowCardRequests(cards, sites, start, "wf_13"))
    expect(requests(0).map(([id]) => id)).toEqual(["wf_10", "wf_9", "wf_8", "wf_7", "wf_6", "wf_5", "wf_4", "wf_3"])
    expect(requests(9).map(([id]) => id)).toEqual(["wf_10", "wf_9"])
    expect(requests(Infinity)).toEqual([])
    const originalKey = requests(9)[0][1]
    expect(JSON.parse(originalKey)).toEqual(["wf_10", "call10", { callOrdinal: 20, receiptOrdinal: 21, resumed: true }])
    entries[10].callKey = "later-call"
    sites.set("later-call", { pendingResumeRunId: undefined })
    expect(requests(9)[0][1]).not.toBe(originalKey)
  })

  it("requests a resumed archive when the workflow call's durable ordinal arrives in a content update", () => {
    const threadId = "main"
    const runId = "wf_again"
    const laterRunId = "wf_later"
    const resumed = assistant("resume", [{ ...call("workflow"), args: { resumeFromRunId: runId } }])
    const later = { ...assistant("later", [call("workflow")]), ordinal: 5 }
    const receipt = (id: string, ordinal: number): Message => ({
      id, ordinal, role: "tool", name: "workflow", tool_call_id: "workflow", created_at: new Date(0),
      content: JSON.stringify({ status: "launched", name: id, runId: id, scriptPath: `/projects/${threadId}/workflows/${id}.workflow.js` })
    })
    const messages = [user("one"), resumed, receipt(runId, 2), user("two"), later, receipt(laterRunId, 6)]
    const first = input(messages, { threadId, contentVersion: 1 })
    const project = createCompactToolProjector()
    const resumedCallKey = getWorkerToolUiKey(resumed.id, "workflow", 0)
    const requests = (frame: CompactProjectionInput) => {
      const sites = project(frame)?.workflowSites
      const { cards } = projectWorkflowCards(sites, buildToolResultAssociations(messages), laterRunId, undefined, threadId)
      return archivedWorkflowCardRequests(cards, sites, 0, laterRunId)
    }
    expect(requests(first).size).toBe(0)

    messages[1] = { ...resumed, ordinal: 1 }
    const updated = { ...first, changedMessages: [messages[1]], contentVersion: 2 }
    expect(requests(updated).get(runId)).toBe(JSON.stringify([
      runId, resumedCallKey, { callOrdinal: 1, receiptOrdinal: 2, resumed: true }
    ]))
  })

  it("requests the latest archived card after a plain follow-up releases the live run", () => {
    const threadId = "main"
    const runId = "wf_latest"
    const launch = { ...assistant("launch", [call("workflow")]), ordinal: 1 }
    const receipt: Message = {
      id: "result", ordinal: 2, role: "tool", name: "workflow", tool_call_id: "workflow", created_at: new Date(0),
      content: JSON.stringify({ status: "launched", name: runId, runId, scriptPath: `/projects/${threadId}/workflows/${runId}.workflow.js` })
    }
    const messages = [user("launch-request"), launch, receipt, assistant("launch-reply", [], "Started")]
    const project = createCompactToolProjector()
    const requests = (frame: CompactProjectionInput, currentRunId?: string) => {
      const sites = project(frame)?.workflowSites
      const { cards } = projectWorkflowCards(sites, buildToolResultAssociations(frame.messages), currentRunId, undefined, threadId)
      const [latest] = [...cards.values()].flat()
      expect(latest).toMatchObject({ runId, archiveAttempt: { callOrdinal: 1, receiptOrdinal: 2, resumed: false } })
      expect(latest).not.toHaveProperty("ended")
      return archivedWorkflowCardRequests(cards, sites, 0, currentRunId)
    }
    expect(requests(input(messages, { threadId }), runId).size).toBe(0)

    const followUp = [...messages, user("follow-up"), assistant("follow-up-reply", [], "Answered")]
    expect(requests(input(followUp, { threadId, structureVersion: 2 })).get(runId)).toBe(JSON.stringify([
      runId, getWorkerToolUiKey(launch.id, "workflow", 0), { callOrdinal: 1, receiptOrdinal: 2, resumed: false }
    ]))
  })

  it("matches a resumed run after delayed progress delivery or a missing foreground receipt", () => {
    const startedAt = "2026-01-01T00:00:00Z"
    const run = applyWorkflowProgressEvent(null, { kind: "started", runId: "wf", resumed: true, startedAt })!
    const sites = new Map([["earlier", { anchor: 2 }], ["hook", { anchor: 5 }], ["pending", { anchor: 8, pendingResumeRunId: "wf" }]])
    const receipt = { content: JSON.stringify({ status: "launched", runId: "wf", name: "Review" }) }
    const results = new Map([["earlier", { ...receipt, workflowReceiptTime: Date.parse(startedAt) - 10 }]])
    expect(run.startedAtMs).toBe(Date.parse(startedAt))
    const project = () => projectWorkflowCards(sites, results, "wf", undefined, undefined, { running: false, resumedAt: run.startedAtMs })
    expect(project().liveAnchor).toBeUndefined()
    results.set("hook", { ...receipt, workflowReceiptTime: Date.parse(startedAt) + 1 })
    expect(project()).toMatchObject({ liveCallKey: "hook", liveAnchor: 5 })
  })

  it("keeps workflow cards visible when a completed task update ends a turn without a reply", () => {
    const messages = [
      user("one"), assistant("launch", [call("workflow")]),
      assistant("read", [call("read_file")]),
      assistant("tail", [call("write_todos")], "", "Reviewing")
    ]
    const launchKey = getWorkerToolUiKey("launch", "workflow", 0)
    const completedTodoKeys = new Set([getWorkerToolUiKey("tail", "write_todos", 0)])
    for (const isLoading of [false, true]) {
      const projection = createCompactToolProjector()(input(messages, { completedTodoKeys, isLoading }))!
      expect(projection.workflowSites?.get(launchKey)?.anchor).toBe(1)
      expect(projection.visibleMessageIndexes).toContain(1)
    }
  })

  it("keeps only presentation data for recent completed workflow receipts", () => {
    const cards = new Map<string, CompletedWorkflowCard>()
    const agent = { agentIndex: 1, phase: "Review", label: "reviewer", status: "error" as const,
      durationMs: 540, outputTokens: 2, error: "Invalid output", promptPreview: "input", resultPreview: "output" }
    const run: WorkflowRunView = { runId: "wf-0", name: "Review", description: "", status: "running", resumed: false,
      phases: ["Review"], currentPhase: "Review", agents: [agent], worktrees: [], logs: ["log"], stats: null, startedAtMs: 100 }
    rememberCompletedWorkflowCard(cards, "first", run)
    expect(cards.size).toBe(0)
    for (let i = 0; i < 9; i++)
      rememberCompletedWorkflowCard(cards, "first", { ...run, status: "completed", runId: `wf-${i}` })
    expect(cards.size).toBe(8)
    expect(cards.has("wf-0")).toBe(false)
    rememberCompletedWorkflowCard(cards, "resumed", { ...run, status: "aborted", runId: "wf-1" })
    const saved = cards.get("wf-1")
    expect(saved).toMatchObject({ callKey: "resumed", status: "aborted", agents: [{ label: "reviewer", error: "Invalid output" }] })
    expect(saved).not.toHaveProperty("logs")
    expect(saved?.agents[0]).not.toHaveProperty("promptPreview")
    expect(saved?.agents[0]).not.toHaveProperty("resultPreview")

    const textAgent = { ...agent, status: "completed" as const, resultPreview: '"正文"' }
    rememberCompletedWorkflowCard(cards, "last", { ...run, status: "completed", agents: [textAgent] })
    const retained = cards.get(run.runId)!.agents[0]
    expect(retained).not.toHaveProperty("resultPreview")
    expect(retained).toMatchObject({ resultIsString: true })
  })

  it("keeps launch warnings, resume notes and hook feedback readable on the original tool row", () => {
    const receipt = { status: "launched", runId: "wf_checked", name: "Review" }
    const sites = new Map([["call", { anchor: 1 }]])
    for (const content of [
      JSON.stringify({ ...receipt, warning: "The initial run state could not be saved" }),
      JSON.stringify({ ...receipt, resumeNote: "The script changed" }),
      JSON.stringify(receipt) + "\n\n[Hook feedback]\nCheck the paths"
    ]) {
      const projection = projectWorkflowCards(sites, new Map([["call", { content }]]))
      expect(projection.byCall.has("call")).toBe(false)
      expect(projection.cards.get(1)?.[0].runId).toBe(receipt.runId)
    }
  })

  it("keeps workflow cards owned by an older fork without reusing its copied receipts", () => {
    const site = new Map([["source", { anchor: 1 }], ["child", { anchor: 3 }]])
    const receipt = (runId: string, scriptPath: string) => ({
      content: JSON.stringify({ status: "launched", runId, name: runId, scriptPath })
    })
    const results = new Map([
      ["source", receipt("wf_source", "/tmp/.cmbdevclaw/workflows/parent/wf_source.workflow.js")],
      ["child", receipt("wf_child", "C:\\Data\\child\\workflows\\wf_child.workflow.js")]
    ])
    const projected = projectWorkflowCards(site, results, undefined, Infinity, "child")
    expect([...projected.cards.keys()]).toEqual([3])
    expect([...projected.byCall.keys()]).toEqual(["child"])
  })

  it("restores explicit choices when a fresh projector starts with a wider history window", () => {
    const tool = assistant("current", [call("execute")])
    const answer = assistant("answer", [], "done")
    const reading = new CompactToolReadingStore()
    const project = createCompactToolProjector()
    const partial = [tool, answer]
    const first = project(input(partial))!
    const history = first.rows.get(0)!.history!
    reading.setHistoryOpen(history.key, true, tool.id)
    const [group] = allGroups(project(input(partial, { openHistoryKeys: reading.readHistories() }))!)
    reading.setGroupOpen(group.key, group.items[0].key, true, new Set([group.items[0].key]))
    const wider = createCompactToolProjector()(input(
      [user("original-user"), assistant("previous-call", [call("execute")]), ...partial],
      { reading, openHistoryKeys: reading.readHistories() }
    ))!
    expect(wider.rows.get(1)?.history).toMatchObject({ key: history.key, open: true })
    expect(allGroups(wider).map((item) => item.key)).toEqual([group.key])
  })

  it("reveals successive source links to progress text and leaves visible answers alone", () => {
    const messages = ["first", "second"].flatMap(id => [
      user(id), assistant(id + "-start", [call("read_file")], "Starting"),
      assistant(id + "-progress", [call("execute")], "Progress to cite"), assistant(id + "-answer", [], "Done")
    ])
    const reading = new CompactToolReadingStore()
    const project = createCompactToolProjector()
    const layout = () => project(input(messages, { reading, openHistoryKeys: reading.readHistories() }))!
    expect(reading.revealMessageBody(layout(), "first-answer", 3)).toBe(false)
    expect(reading.readHistories()).toBeUndefined()
    for (const [index, shouldOpen] of [[2, true], [5, true], [6, false], [2, false]] as const) {
      const id = messages[index].id
      const before = layout()
      expect(reading.revealMessageBody(before, id, index)).toBe(shouldOpen)
      const after = layout()
      expect(after.rows.get(index)?.showBody).toBe(true)
      expect(after.visibleMessageIndexes).toContain(index)
      expect(after.ownerByMessageId.get(id)).toBe(index)
    }
  })

  it("does not treat a pre-gap older page as the live or interrupted tail when no visible rows follow the gap", () => {
    const messages = [
      user("old-user"),
      assistant("old-work", [call("execute")], "Old progress"),
      assistant("old-answer", [], "Old done")
    ]
    const project = createCompactToolProjector()
    const loading = project(input(messages, { isLoading: true, gapIndex: messages.length }))!
    expect(allGroups(loading).every((group) => !group.running)).toBe(true)
    expect(loading.rows.get(1)?.history?.open).toBe(false)

    const stopped = project(input(messages, { isLoading: false, interrupted: true, gapIndex: messages.length }))!
    expect(stopped.rows.get(1)?.history?.interrupted).toBeFalsy()
  })

  it("drops only reading choices belonging to discarded messages, including split keys", () => {
    const reading = new CompactToolReadingStore()
    const removedId = "retry::cmb-reasoning:split-source"
    const removedCall = getWorkerToolUiKey(removedId, "file", 0)
    const keptCall = getWorkerToolUiKey("keep", "file", 0)
    reading.setHistoryOpen(`history:${removedId}:split`, true, removedId)
    reading.setHistoryOpen("history:keep:split", true, "keep")
    reading.setGroupOpen(`${removedCall}:split`, removedCall, true, new Set())
    reading.setGroupOpen(keptCall, keptCall, true, new Set([removedCall, keptCall]))
    reading.discardMessages(new Set([removedId]))
    expect(reading.readHistories()).toEqual(new Set(["history:keep:split"]))
    expect([...reading.readGroups().keys()]).toEqual([keptCall])
    expect(reading.readGroups().get(keptCall)?.openDetails).toEqual(new Set([keptCall]))
  })

  it("does no message work with the setting off, including after releasing an active layout", () => {
    const project = createCompactToolProjector()
    let reads = 0
    const work = {
      ...assistant("a", [call("read_file")]),
      get content() {
        reads++
        return ""
      }
    }
    const fixture = input([user("u"), work])
    const disabled = {
      ...fixture,
      enabled: false,
      get messages(): Message[] {
        throw Error("read")
      }
    }
    expect(project(disabled)).toBeUndefined()
    const beforeDisable = project(fixture)
    expect(allGroups(beforeDisable!)).toHaveLength(1)
    reads = 0
    expect(project(disabled)).toBeUndefined()
    expect(reads).toBe(0)
    expect(project(fixture)).not.toBe(beforeDisable)
    expect(reads).toBeGreaterThan(0)
  })

  it("counts slots, deduplicates lexical file aliases, preserves order and chooses the representative by category", () => {
    const messages = [
      user("u"),
      assistant("a", [call("read_file"), call("grep"), call("execute")]),
      assistant("b", [
        call("write_file", "./lib/t.ts"),
        call("edit_file", "/repo/lib/../lib/t.ts"),
        call("edit_file")
      ])
    ]
    const [group] = allGroups(createCompactToolProjector()(input(messages))!)
    expect(group.statistics).toBe(
      "已查阅 2 项，已执行 1 命令，已修改 3 次"
    )
    expect(group.representative).toBe(group.items[3])
    expect(group.changeFiles).toBeUndefined()
    expect(group.items.map(({ messageIndex, slot }) => [messageIndex, slot])).toEqual([
      [1, 0],
      [1, 1],
      [1, 2],
      [2, 0],
      [2, 1],
      [2, 2]
    ])
    const onlyChanges = allGroups(createCompactToolProjector()(input([messages[2]]))!)[0]
    expect(onlyChanges.changeFiles).toEqual([[onlyChanges.items[0], onlyChanges.items[1]]])
  })

  it("keeps literal POSIX filenames distinct while grouping their relative and absolute spellings", () => {
    const [group] = allGroups(createCompactToolProjector()(input([
      user("u"),
      assistant("a", [
        call("write_file", "src\\report.ts"),
        call("edit_file", "/repo/./src\\report.ts"),
        call("write_file", "/repo/src/report.ts"),
        call("write_file", "report.ts "),
        call("edit_file", "/repo/report.ts "),
        call("write_file", "/repo/report.ts")
      ])
    ]))!)
    expect(group.statistics).toBe("已修改 6 次")
    expect(group.changeFiles?.map((calls) => calls.map((item) => item.slot))).toEqual([
      [0, 1], [2], [3, 4], [5]
    ])
  })

  it("uses the recorded Windows workspace style to group path aliases", () => {
    const [group] = allGroups(createCompactToolProjector()(input([
      user("u"),
      assistant("a", [
        call("write_file", "src\\report.ts"),
        call("edit_file", "C:/REPO/src/./REPORT.ts"),
        call("write_file", "C:\\another\\report.ts")
      ])
    ], { workspacePath: "C:\\Repo" }))!)
    expect(group.statistics).toBe("已修改 3 次")
    expect(group.changeFiles?.map((calls) => calls.map((item) => item.slot))).toEqual([[0, 1], [2]])
  })

  it("preserves distinct verified Windows names and accepts either slash", () => {
    expect(compactFilePathKey("C:\\Repo\\Report.ts", "C:\\Repo", true)).toBe("C:/Repo/Report.ts")
    expect(compactFilePathKey("C:/Repo/report.ts", "C:\\Repo", true)).toBe("C:/Repo/report.ts")
  })

  it("keeps body, approvals and unknown tool slots in sequence without conflating equal provider IDs", () => {
    const messages = [
      user("u"),
      assistant("a", [
        call("read_file", "", "same"),
        call("execute", "", "same"),
        call("unknown"),
        call("ls")
      ]),
      assistant("b", [call("execute", "", "same")], "后续", "思考")
    ]
    const approval = getWorkerToolUiKey("a", "same", 1)
    const project = createCompactToolProjector()
    const result = project(
      input(messages, { pendingApprovalToolCallKeys: new Set([approval]), isLoading: true })
    )!
    const groups = allGroups(result)
    expect(groups.map((g) => g.items.map((i) => i.key))).toEqual([
      [getWorkerToolUiKey("a", "same", 0)],
      [getWorkerToolUiKey("a", "ls", 3), compactReasoningKey("b")],
      [getWorkerToolUiKey("b", "same", 0)]
    ])
    expect(groups[2].running).toBe(true)
    expect(groups.slice(0, 2).every((g) => !g.running)).toBe(true)
    expect(result.groupByToolKey.has(approval)).toBe(false)
    expect(
      result.rows.get(1)?.afterBody.map((p) => (p.kind === "original" ? p.slot : p.kind))
    ).toEqual(["group", 1, 2, "group"])
    expect(result.rows.get(2)?.showBody).toBe(true)
    expect(result.rows.get(1)?.history).toBeUndefined()
  })

  it("folds native tool details with history, preserving pending operations and delivered attachments", () => {
    const work = assistant("work", ["task", "launch_workflow", "mcp__docs__read", "custom", "bot_deliver_files", "execute"].map(name => call(name)))
    const key = (slot: number) => getWorkerToolUiKey(work.id, work.tool_calls![slot].id, slot)
    const fixture = input([user("u"), work, assistant("answer", [], "完成")], {
      deliveredFileKeys: new Set([key(4)]), pendingApprovalToolCallKeys: new Set([key(5)])
    })
    const project = createCompactToolProjector()
    const closed = project(fixture)!.rows.get(1)!
    expect(closed.history?.open).toBe(false)
    expect(closed.afterBody).toEqual([4, 5].map(slot => ({kind: "original", slot})))
    expect(project({...fixture, openHistoryKeys: new Set([closed.history!.key])})!.rows.get(1)?.afterBody)
      .toEqual([0, 1, 2, 3, 4, 5].map(slot => ({kind: "original", slot})))
    expect(project({...fixture, deliveredFileKeys: undefined, pendingApprovalToolCallKeys: undefined})!.rows.get(1)?.afterBody)
      .toEqual([])
  })

  it("folds agent work when the final reply is confirmed and allows reopening the steps", () => {
    const work = assistant("agent-work", [call("read_file", "one.txt"), call("edit_file", "two.txt")])
    const fixture = input([user("u"), work, assistant("answer", [], "完成")])
    const project = createCompactToolProjector()
    const pending = project({ ...fixture, keepLastTurnOpen: true })!
    expect(pending.rows.get(1)?.history).toMatchObject({ open: true, collapsible: false })
    const closed = project(fixture)!
    const history = closed.rows.get(1)!.history!
    expect(history).toMatchObject({ open: false, collapsible: true })
    expect(allGroups(closed)).toEqual([])
    expect(closed.rows.get(2)).toMatchObject({ showBody: true, finalBody: true })
    const opened = project({ ...fixture, openHistoryKeys: new Set([history.key]) })!
    expect(allGroups(opened).flatMap((group) => group.items.map((item) => item.category)))
      .toEqual(["explore", "change"])
    expect(project(fixture)!.rows.get(1)?.history?.open).toBe(false)
  })

  it.each([false, true])("keeps only the final submission outside agent work (batched: %s)", (batched) => {
    const project = createCompactToolProjector()
    const read = call("ls")
    const submit = call("structured_output")
    const fixture = input(batched
      ? [user("u"), assistant("final", [read, submit])]
      : [user("u"), assistant("read", [read]), assistant("final", [submit])])
    const slot = batched ? 1 : 0
    const index = batched ? 1 : 2
    expect(project(fixture)!.rows.get(1)?.history?.collapsible).toBe(false)
    const completed = { ...fixture, finalSubmissionKey: getWorkerToolUiKey("final", submit.id, slot) }
    const closed = project(completed)!
    const history = closed.rows.get(1)!.history!
    expect(history).toMatchObject({ open: false, collapsible: true })
    expect(allGroups(closed)).toEqual([])
    const opened = project({ ...completed, openHistoryKeys: new Set([history.key]) })!
    expect(allGroups(opened)).toHaveLength(1)
    for (const view of [closed, opened]) {
      expect(view.visibleMessageIndexes).toContain(index)
      expect(view.rows.get(index)?.afterBody.filter(item => item.kind === "original")).toEqual([{ kind: "original", slot }])
    }
  })

  it("keeps live tool groups visible up to an independent call", () => {
    const batch = assistant("live-batch", [call("execute"), call("write_file", "two.txt")])
    const live = createCompactToolProjector()(input([user("u"), batch], { isLoading: true }))!
    expect(allGroups(live).flatMap(group => group.items.map(item => item.category))).toEqual(["run", "change"])
    expect(live.rows.get(1)?.afterBody.every(item => item.kind === "group")).toBe(true)

    const withBoundary = assistant("live-batch", [...batch.tool_calls!, call("structured_output")])
    const after = createCompactToolProjector()(input([user("u"), withBoundary], { isLoading: true }))!
    expect(after.rows.get(1)?.afterBody).toMatchObject([
      { kind: "group", running: false }, { kind: "original", slot: 2 }
    ])
  })

  it("keeps successful task updates in the task panel, including when the final text precedes the update", () => {
    const todo = assistant("task-update", [call("write_todos")])
    const key = getWorkerToolUiKey(todo.id, "write_todos", 0)
    const answer = assistant("final", [], "完成")
    const project = createCompactToolProjector()
    for (const messages of [[user("u"), todo, answer], [user("u"), answer, todo]]) {
      const fixture = input(messages, { completedTodoKeys: new Set([key]) })
      const answerIndex = messages.indexOf(answer)
      const todoIndex = messages.indexOf(todo)
      const closed = project(fixture)!
      expect(closed.visibleMessageIndexes).toEqual([0, answerIndex])
      expect(closed.rows.get(answerIndex)?.finalBody).toBe(true)
      expect([...closed.rows.values()].some(row => row.history)).toBe(false)
      if (todoIndex > answerIndex) {
        const withFiles = project({ ...fixture, fileAnchors: new Map([[todo.id, false]]) })!
        expect(withFiles.visibleMessageIndexes).toEqual([0, answerIndex])
        expect(withFiles.rows.get(answerIndex)?.fileSummarySourceIndex).toBe(todoIndex)
        expect(withFiles.ownerByMessageId.get(todo.id)).toBe(answerIndex)
      }
      const revealed = project({...fixture, revealMessageId: todo.id, revealToolCallKey: key})!
      expect(revealed.rows.get(todoIndex)?.afterBody).toEqual([{kind: "original", slot: 0}])
    }
    const notified = project(input([user("u"), assistant("edit", [call("edit_file")]), answer, todo, assistant("notice", [], "后台完成")], {
      completedTodoKeys: new Set([key]), fileAnchors: new Map([[todo.id, true]])
    }))!
    expect(notified.rows.get(2)).toMatchObject({ showBody: true, finalBody: true, fileSummarySourceIndex: 3 })
    expect(notified.visibleMessageIndexes).toEqual([0, 1, 2, 4])
    expect(notified.rows.has(4)).toBe(false)
    const mixed = input([user("u"), assistant("r", [call("read_file")]), todo, answer], { completedTodoKeys: new Set([key]) })
    const history = project(mixed)!.rows.get(1)!.history!
    const open = project({...mixed, openHistoryKeys: new Set([history.key])})!
    expect(open.visibleMessageIndexes).toEqual([0, 1, 3])
    expect(project({...mixed, completedTodoKeys: undefined, openHistoryKeys: new Set([history.key])})!.rows.get(2)?.afterBody)
      .toEqual([{kind: "original", slot: 0}])
    const live = project(input([user("u"), todo, assistant("r", [call("read_file")])], {
      isLoading: true, completedTodoKeys: new Set([key])
    }))!
    expect([...live.ownerByMessageId.values()].every(i => live.visibleMessageIndexes.includes(i))).toBe(true)
  })

  it("folds completed history while retaining the real answer and file anchor, and reveals the exact group for search", () => {
    const project = createCompactToolProjector()
    const fixture = input(
      [
        user("u"),
        assistant("a", [call("ls")]),
        assistant("b", [call("glob")], "中间"),
        assistant("c", [call("read_file")]),
        assistant("final", [], "答案")
      ],
      { fileAnchors: new Map([["c", false]]) }
    )
    const folded = project(fixture)!
    expect(folded.visibleMessageIndexes).toEqual([0, 1, 3, 4])
    expect(folded.rows.get(1)?.history).toMatchObject({ open: false, collapsible: true })
    expect(folded.rows.get(4)?.showBody).toBe(true)
    expect(folded.rows.get(2)?.showBody).toBe(false)
    const answerHit = project({ ...fixture, revealMessageId: "final" })!
    expect(answerHit.rows.get(1)?.history?.open).toBe(false)
    expect(folded.ownerByMessageId.get("c")).toBe(3)
    const revealed = project({ ...fixture, revealMessageId: "c" })!
    const sourceGroup = revealed.groupByToolKey.get(getWorkerToolUiKey("c", "read_file", 0))!
    expect(revealed.ownerByGroupKey.get(sourceGroup)).toBe(2)
    expect(revealed.rows.get(1)?.history?.open).toBe(true)
    expect(revealed.rows.get(2)?.showBody).toBe(true)
    expect(
      project({ ...fixture, openHistoryKeys: new Set([folded.historyByMessageId.get("c")!]) })!
        .visibleMessageIndexes
    ).toEqual([0, 1, 2, 3, 4])
  })

  it("keeps work visible next to a partial answer after interruption or failure", () => {
    const fixture = input([
      user("previous"),
      assistant("previous-work", [call("ls")]),
      assistant("previous-answer", [], "先前结果"),
      user("current"),
      assistant("work", [call("read_file"), call("execute")]),
      assistant("partial", [], "部分回复"),
      { ...user("notice"), role: "system", content: "运行通知" }
    ])
    const project = createCompactToolProjector()
    expect(project(fixture)!.rows.get(4)?.history).toMatchObject({ open: false, collapsible: true })
    for (const terminal of [{ interrupted: true }, { failed: true }]) {
      const projection = project({ ...fixture, ...terminal })!
      expect(projection.rows.get(1)?.history).toMatchObject({ open: false })
      expect(projection.rows.get(4)?.history).toMatchObject({
        open: true,
        collapsible: false,
        interrupted: terminal.interrupted === true
      })
      expect(projection.rows.get(4)?.afterBody[0]).toMatchObject({ kind: "group" })
      expect(projection.rows.get(5)?.showBody).toBe(true)
    }
  })

  it("keeps the original and guided work visible until their shared run settles", () => {
    const fixture = input([
      user("finished"), assistant("finished-tool", [call("ls")]), assistant("finished-text", [], "先前答案"),
      user("prompt"), assistant("prompt-tool", [call("read_file")]), assistant("prompt-text", [], "引导前进度"),
      user("guide-1"), assistant("first-guide-tool", [call("glob")]), assistant("guide-1-text", [], "引导一进度"),
      user("guide-2"), assistant("guide-tool", [call("execute")])
    ], { isLoading: true })
    const project = createCompactToolProjector()
    const beforeReceipt = project(fixture)!
    expect(beforeReceipt.rows.get(4)?.history?.collapsible).toBe(true)
    const guided = {
      ...fixture,
      activeWorkUserMessageIds: new Set(["prompt", "guide-1", "guide-2"])
    }
    const working = project(guided)!
    expect(working.rows.get(1)?.history).toMatchObject({ open: false, collapsible: true })
    expect([4, 7, 10].map(index => working.rows.get(index)?.history)).toEqual([
      undefined, undefined, undefined
    ])
    expect([5, 8].map(index => working.rows.get(index)?.showBody)).toEqual([true, true])
    expect(allGroups(working).filter(group => group.running).map(group => group.representative.messageIndex))
      .toEqual([10])
    const settled = project({ ...guided, isLoading: false })!
    expect(settled.rows.get(4)?.history).toMatchObject({ open: false, collapsible: true })
    expect(settled.rows.get(7)?.history).toMatchObject({ open: false, collapsible: true })
    expect(working.groupByToolKey.get(getWorkerToolUiKey("prompt-tool", "read_file", 0)))
      .toBe(settled.groupByToolKey.get(getWorkerToolUiKey("prompt-tool", "read_file", 0)))
  })

  it("requires a retained user anchor to extend guided activity across assistant rows", () => {
    const project = createCompactToolProjector()
    const result = project(input([
      user("prompt"), assistant("prompt-tool", [call("read_file")]), assistant("prompt-text", [], "原进度"),
      assistant("uncertain-tool", [call("execute")]), assistant("uncertain-text", [], "分页后的内容"),
      user("guide"), assistant("guide-tool", [call("glob")])
    ], { gapIndex: 3, isLoading: true, activeWorkUserMessageIds: new Set(["prompt", "guide"]) }))!
    expect(result.rows.get(1)?.history).toBeUndefined()
    expect(result.rows.get(3)?.history?.collapsible).toBe(true)
    expect(result.rows.get(6)?.history).toBeUndefined()
  })

  it("adds one stopped heading to a text-only reply without folding or relabeling plain answers", () => {
    const messages = [
      user("finished"), assistant("answer", [], "正常回答"),
      user("stopped"), assistant("partial-1", [], "前段"),
      { ...user("notice"), role: "system" as const },
      assistant("partial-2", [], "后段"),
      assistant("partial-3", [], "尾段")
    ]
    const project = createCompactToolProjector()
    const complete = input(messages)
    expect(project(complete)!.rows.size).toBe(0)
    const statusOnly = project({ ...complete, interrupted: true })!
    expect(statusOnly.rows.size).toBe(1)
    expect(statusOnly.rows.get(5)?.history).toMatchObject({
      open: true, collapsible: false, interrupted: true
    })
    const followup = project(input([
      ...messages, user("follow-up"), assistant("second-answer", [], "第二次正常回答")
    ], {
      structureVersion: 2, turnOutcomes: new Map([["stopped", "interrupted"]])
    }))!
    expect(followup.rows.size).toBe(1)
    expect(followup.rows.get(5)).toMatchObject({ showBody: true, history: { interrupted: true } })
    expect(followup.visibleMessageIndexes).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(followup.ownerByMessageId.get("partial-3")).toBe(6)
  })

  it.each(["start_worker", "workflow"])("keeps the original answer and detached %s reports independently visible", (toolName) => {
    const notify = (id: string, calls?: ToolCall[], body?: string, reasoning?: string) =>
      assistant(NOTIFICATION_ASSISTANT_ID_PREFIX + id, calls, body, reasoning)
    const firstWork = notify("agent:inspect", [call("read_file")])
    const result: Message = {
      ...assistant("inspect-result"), role: "tool", tool_call_id: "read_file", content: "result"
    }
    const firstAnswer = notify("agent:report", [], "第一个后台结果")
    const taskUpdate = notify("agent:todo", [call("write_todos")])
    const secondWork = notify("agent:collect", [call("execute")], "进度", "思考")
    const secondAnswer = notify("agent:second-report", [], "第二个后台结果")
    const original = [user("u"), assistant("work", [call(toolName)]), assistant("answer", [], "任务已启动")]
    const firstReport = [...original, firstWork, result, firstAnswer, taskUpdate]
    const messages = [...firstReport, secondWork, secondAnswer]
    const completedTodoKeys = new Set([getWorkerToolUiKey(taskUpdate.id, "write_todos", 0)])
    const project = createCompactToolProjector()
    const projectReport = (rows: Message[], isLoading: boolean, version: number) => project(input(rows, {
      isLoading, structureVersion: version, completedTodoKeys,
      visibleMessageIndexes: rows.flatMap((row, i) => row.role === "tool" ? [] : [i])
    }))!
    const firstLive = projectReport(firstReport, true, 1)
    expect(firstLive.rows.get(1)?.history).toMatchObject({ collapsible: true, open: false })
    expect(firstLive.rows.get(2)).toMatchObject({ finalBody: true, showBody: true })
    expect(firstLive.rows.get(3)?.history).toBeUndefined()
    expect(firstLive.rows.get(5)?.showBody).toBe(true)
    const secondLive = projectReport(messages, true, 2)
    expect(secondLive.rows.get(3)?.history).toMatchObject({ collapsible: true, open: false })
    expect(secondLive.rows.get(5)).toMatchObject({ finalBody: true, showBody: true })
    expect(secondLive.rows.get(7)?.history).toBeUndefined()
    expect(secondLive.rows.get(8)?.showBody).toBe(true)
    const cold = createCompactToolProjector()(input(messages, {
      completedTodoKeys, visibleMessageIndexes: [0, 1, 2, 3, 5, 6, 7, 8]
    }))!
    expect(cold.visibleMessageIndexes).toEqual([0, 1, 2, 3, 5, 7, 8])
    for (const i of [2, 5, 8]) expect(cold.rows.get(i)).toMatchObject({ finalBody: true, showBody: true })
    expect(cold.rows.get(7)?.showBody).toBe(false)
    const olderPage = projectReport(messages.slice(4), false, 3)
    expect(olderPage.visibleMessageIndexes).toEqual([1, 3, 4])
    expect(projectReport(messages, false, 4).visibleMessageIndexes).toEqual(cold.visibleMessageIndexes)
  })

  it("keeps completed work duration attached to its own segment when a detached report arrives", () => {
    const prompt = user("prompt")
    const work = assistant("work", [call("start_worker")])
    const answer = { ...assistant("answer", [], "任务已启动"), end_at: new Date(2_000) }
    const reportWork = {
      ...assistant(`${NOTIFICATION_ASSISTANT_ID_PREFIX}collect`, [call("read_file")]),
      created_at: new Date(89_000)
    }
    const report = {
      ...assistant(`${NOTIFICATION_ASSISTANT_ID_PREFIX}report`, [], "后台结果"),
      end_at: new Date(90_000)
    }
    const project = createCompactToolProjector()
    expect(project(input([prompt, work, answer]))?.rows.get(1)?.history?.durationMs).toBe(2_000)
    const messages = [prompt, work, answer, reportWork, report]
    const complete = input(messages, { structureVersion: 2 })
    const withReport = project(complete)!
    expect(withReport.rows.get(1)?.history?.durationMs).toBe(2_000)
    expect(withReport.rows.get(3)?.history?.durationMs).toBeUndefined()

    const correctedAnswer = { ...answer, end_at: new Date(2_500) }
    messages[2] = correctedAnswer
    const corrected = project({ ...complete, contentVersion: 2, changedMessages: [correctedAnswer] })!
    expect(corrected.rows.get(1)?.history?.durationMs).toBe(2_500)
    const newReport = { ...report, content: "后台结果补充" }
    messages[4] = newReport
    expect(project({ ...complete, contentVersion: 3, changedMessages: [newReport] })).toBe(corrected)
  })

  it("uses the resident user or guide as the work start and leaves a split section untimed", () => {
    const systemNotice = { ...user("notice"), role: "system" as const, created_at: new Date(8_000) }
    const guide = { ...user("guide"), created_at: new Date(12_000) }
    const messages = [
      user("prompt"),
      assistant("work", [call("ls")]),
      { ...assistant("progress", [], "前段"), end_at: new Date(3_000) },
      systemNotice,
      assistant("continuation", [call("ls")]),
      { ...assistant("after-notice", [], "后段"), end_at: new Date(10_000) },
      guide,
      assistant("guided-work", [call("read_file")]),
      { ...assistant("guided-answer", [], "引导答复"), end_at: new Date(15_000) }
    ]
    const project = createCompactToolProjector()
    const result = project(input(messages))!
    expect([1, 4, 7].map(index => result.rows.get(index)?.history?.durationMs)).toEqual([
      3_000, undefined, 3_000
    ])
    expect(project(input(messages, { gapIndex: 1 }))?.rows.get(1)?.history?.durationMs).toBeUndefined()
  })

  it("counts a final task update in the same segment whether or not search reveals it", () => {
    const taskUpdate = { ...assistant("todos", [call("write_todos")]), end_at: new Date(2_500) }
    const key = getWorkerToolUiKey(taskUpdate.id, "write_todos", 0)
    const fixture = input([
      user("prompt"),
      assistant("work", [call("ls")]),
      { ...assistant("answer", [], "完成"), end_at: new Date(2_000) },
      taskUpdate
    ], { completedTodoKeys: new Set([key]) })
    const project = createCompactToolProjector()
    expect(project(fixture)?.rows.get(1)?.history?.durationMs).toBe(2_500)
    expect(project({ ...fixture, revealMessageId: taskUpdate.id, revealToolCallKey: key })
      ?.rows.get(1)?.history?.durationMs).toBe(2_500)
  })

  it("keeps a detached reply visible through a repair and a following Goal continuation", () => {
    const notify = (id: string, body: string) =>
      assistant(NOTIFICATION_ASSISTANT_ID_PREFIX + id, [], body)
    const messages = [
      user("u"), assistant("work", [call("task")]), assistant("answer", [], "原答复"),
      notify("agent:report", "报告"), notify("agent:repair", "修订报告"),
      assistant("goal-work", [call("read_file")]), assistant("goal-answer", [], "继续 Goal")
    ]
    const projected = createCompactToolProjector()(input(messages))!
    expect(projected.visibleMessageIndexes).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(projected.rows.get(1)?.history?.open).toBe(false)
    expect(projected.rows.get(5)?.history?.open).toBe(false)
  })

  it("keeps a stopped partial answer visible when successful task updates are omitted", () => {
    const todo = assistant("todo", [call("write_todos")])
    const text = assistant("text", [], "部分回答")
    const key = getWorkerToolUiKey("todo", "write_todos", 0)
    for (const rows of [[todo, text], [text, todo], [{ ...todo, content: "部分回答" }]]) {
      const messages = [user("u"), ...rows]
      const body = messages.findIndex(message => message.content === "部分回答")
      for (const stop of [{ interrupted: true }, { turnOutcomes: new Map([["u", "interrupted" as const]]) }]) {
        const projected = createCompactToolProjector()(input(messages, {
          completedTodoKeys: new Set([key]), ...stop
        }))!
        expect(projected.visibleMessageIndexes).toEqual([0, body])
        expect(projected.rows.get(body)).toMatchObject({
          showBody: true, afterBody: [], history: { interrupted: true, collapsible: false }
        })
      }
    }
    const options = { completedTodoKeys: new Set([key]), turnOutcomes: new Map([["u", "interrupted" as const]]) }
    expect(createCompactToolProjector()(input([user("u"), todo], options))!.visibleMessageIndexes).toEqual([0])
    const split = createCompactToolProjector()(input([
      user("u"), text, todo, { ...user("notice"), role: "system" }, assistant("tail", [], "后半段")
    ], { ...options, fileAnchors: new Map([["todo", false]]) }))!
    expect(split.rows.get(1)?.fileSummarySourceIndex).toBe(2)
    expect(split.rows.get(1)?.history).toBeUndefined()
    expect(split.rows.get(4)?.history?.interrupted).toBe(true)
  })

  it.each(["interrupted", "failed"] as const)(
    "keeps a %s desktop turn open across notices, a follow-up and a remount",
    (outcome) => {
      const stopped = [
        user("first"),
        assistant("first-work", [call("read_file")]),
        { ...user("notice"), role: "system" as const },
        assistant("work-after-notice", [call("execute")]),
        assistant("partial", [], "部分回复")
      ]
      const turnOutcomes = new Map([["first", outcome]])
      const project = createCompactToolProjector()
      const fixture = input(stopped)
      expect(project(fixture)!.rows.get(3)?.history?.open).toBe(false)
      expect(project({ ...fixture, turnOutcomes })!.rows.get(3)?.history).toMatchObject({
        open: true,
        collapsible: false,
        interrupted: outcome === "interrupted"
      })
      const next = input([
        ...stopped,
        user("follow-up"),
        assistant("follow-up-work", [call("execute")]),
        assistant("final", [], "完整回复")
      ], { turnOutcomes })
      const running = project({ ...next, isLoading: true })!
      expect(running.rows.get(3)?.history?.open).toBe(true)
      expect(running.rows.get(6)?.history).toBeUndefined()
      const remounted = createCompactToolProjector()(next)!
      expect(remounted.rows.get(1)?.history?.interrupted).toBe(false)
      expect(remounted.rows.get(3)?.history?.interrupted).toBe(outcome === "interrupted")
      expect(remounted.rows.get(6)?.history).toMatchObject({ open: false, interrupted: false })
    }
  )

  it("keeps progress text in the work history if the last item is a tool call", () => {
    for (const ending of [
      [assistant("progress", [], "处理中"), assistant("run", [call("execute")])],
      [assistant("progress", [call("execute")], "处理中")]
    ]) {
      const fixture = input([user("u"), assistant("read", [call("ls")]), ...ending])
      const projection = createCompactToolProjector()(fixture)!
      expect(projection.rows.get(1)?.history).toMatchObject({ open: true, collapsible: false })
      expect(projection.rows.get(2)?.showBody).toBe(true)
      expect(projection.rows.get(2)?.finalBody).toBeUndefined()
      expect(allGroups(projection)).toHaveLength(2)
    }
  })

  it("does not cross an omitted user row, system boundary or the unretained history gap", () => {
    const messages = [
      user("u"),
      assistant("a", [call("ls")]),
      user("hidden"),
      assistant("b", [call("ls")]),
      assistant("c", [call("ls")]),
      { ...user("s"), role: "system" as const },
      assistant("d", [call("ls")])
    ]
    const result = createCompactToolProjector()(
      input(messages, { visibleMessageIndexes: [0, 1, 3, 4, 6], gapIndex: 4 })
    )!
    expect(allGroups(result).map((g) => g.items.map((i) => i.messageIndex))).toEqual([
      [1],
      [3],
      [4],
      [6]
    ])
    expect(result.rows.get(1)?.history?.key).not.toEqual(result.rows.get(3)?.history?.key)
  })

  it("keeps a deliberately expanded history when its user and first work arrive on a prior page", () => {
    const b = assistant("b", [call("read_file")])
    const c = assistant("c", [call("execute")])
    const answer = assistant("answer", [], "结果")
    const project = createCompactToolProjector()
    const initial = input([b, c, answer])
    const key = project(initial)!.rows.get(0)!.history!.key
    const openHistoryKeys = new Set([key])
    expect(project({ ...initial, openHistoryKeys })!.rows.get(0)?.history?.open).toBe(true)

    const expanded = input(
      [
        user("u"),
        assistant("a", [call("ls")]),
        b,
        c,
        answer,
        user("next"),
        assistant("d", [call("ls")]),
        assistant("next-answer", [], "下一轮结果")
      ],
      { structureVersion: 2, openHistoryKeys }
    )
    const prepended = project(expanded)!
    expect(prepended.rows.get(1)?.history).toMatchObject({ key, open: true })
    expect(prepended.rows.get(1)?.afterBody[0]).toMatchObject({ kind: "group" })
    expect(prepended.rows.get(6)?.history).toMatchObject({ key: "history:next", open: false })
    const closed = project({ ...expanded, openHistoryKeys: new Set() })!
    expect(closed.rows.get(1)?.history).toMatchObject({ key, open: false })
    expect(project(expanded)!.rows.get(1)?.history).toMatchObject({ key, open: true })

    const reassigned = project(input([user("different"), b, c, answer], {
      structureVersion: 3,
      openHistoryKeys
    }))!
    expect(reassigned.rows.get(1)?.history).toMatchObject({ key: "history:different", open: false })
  })

  it("preserves an expanded group identity across history prepend and splits on a new approval", () => {
    const project = createCompactToolProjector()
    const b = assistant("b", [call("read_file")])
    const c = assistant("c", [call("execute")])
    const d = assistant("d", [call("glob")])
    const original = allGroups(project(input([b, c, d]))!)[0]
    const expanded = input([assistant("a", [call("ls")]), b, c, d], { structureVersion: 2 })
    const combined = allGroups(project(expanded)!)[0]
    expect(combined.key).toBe(original.key)
    const split = allGroups(
      project({
        ...expanded,
        pendingApprovalToolCallKeys: new Set([getWorkerToolUiKey("c", "execute", 0)])
      })!
    )
    expect(split.map((g) => g.items.map((i) => i.messageIndex))).toEqual([[0, 1], [3]])
    expect(split[0].key).toBe(original.key)
    expect(split[1].key).not.toBe(original.key)
  })

  it("keeps uncompleted inline reasoning in the BTW work stream and doesn't invent a final body", () => {
    const messages = [user("u"), assistant("a", [], "<think>想法")]
    const result = createCompactToolProjector()(
      input(messages, {
        threadId: "btw-01234567-89ab-4def-8123-456789abcdef-01234567-89ab-4def-8123-456789abcdef",
        interrupted: true
      })
    )!
    expect(result.rows.get(1)?.history).toMatchObject({
      collapsible: false,
      open: true,
      interrupted: true
    })
    expect(allGroups(result)[0].items[0].key).toBe(compactReasoningKey("a"))
  })

  it("leaves plain answers and approval-only histories on the original rendering path", () => {
    const project = createCompactToolProjector()
    const plain = input([user("user"), assistant("answer", [], "答案")])
    expect(project(plain)?.rows.size).toBe(0)
    const approval = input([assistant("only", [call("execute")])], {
      pendingApprovalToolCallKeys: new Set([getWorkerToolUiKey("only", "execute", 0)])
    })
    expect(project(approval)?.rows.size).toBe(0)
  })

  it("handles old or partial assistant rows which do not have content yet", () => {
    const row = { ...assistant("waiting", [call("execute")]), content: null } as unknown as Message
    expect(allGroups(createCompactToolProjector()(input([row]))!)[0].items).toHaveLength(1)
  })

  it("does not revisit the last reconcile batch during unrelated UI renders", () => {
    const project = createCompactToolProjector()
    let count = 0
    const measured = {
      ...assistant("a", [call("ls")]),
      get content() {
        count++
        return ""
      }
    }
    const fixture = input([measured], { changedMessages: [measured], contentVersion: 1 })
    project(fixture)
    expect(count).toBeGreaterThan(0)
    count = 0
    project({ ...fixture, pendingApprovalToolCallKeys: new Set() })
    expect(count).toBe(0)
  })

  it("reuses resident shapes when a tool result or new assistant appends and reads replacement rows", () => {
    const project = createCompactToolProjector()
    let reads = 0
    const old = {
      ...assistant("old", [call("edit_file", "src/one.ts")]),
      get content() {
        reads++
        return ""
      }
    }
    const result: Message = {
      id: "result",
      role: "tool",
      content: "done",
      tool_call_id: "edit_file",
      created_at: new Date(0)
    }
    const next = assistant("next", [call("edit_file", "src/two.ts")])
    const prompt = user("u")
    project(input([prompt, old], { isLoading: true }))
    reads = 0
    project(input([prompt, old, result], {
      visibleMessageIndexes: [0, 1],
      structureVersion: 2,
      isLoading: true
    }))
    const appended = project(input([prompt, old, result, next], {
      visibleMessageIndexes: [0, 1, 3],
      structureVersion: 3,
      isLoading: true
    }))!
    const [appendedGroup] = allGroups(appended)
    expect(appendedGroup.statistics).toBe("修改 2 次")
    expect(appendedGroup.changeFiles?.map(calls => calls.map(item => item.messageIndex))).toEqual([[1], [3]])
    expect(reads).toBe(0)

    const replacement = assistant("old", [call("edit_file", "src/two.ts")])
    const replaced = project(input([prompt, replacement, result, next], {
      visibleMessageIndexes: [0, 1, 3],
      structureVersion: 4,
      isLoading: true
    }))!
    const [replacedGroup] = allGroups(replaced)
    expect(replacedGroup.statistics).toBe("修改 2 次")
    expect(replacedGroup.changeFiles?.map(calls => calls.map(item => item.messageIndex))).toEqual([[1, 3]])
  })

  it("refreshes cached shapes when the workspace, replay body or thread changes", () => {
    const project = createCompactToolProjector()
    const first = assistant("a", [call("edit_file", "src/one.ts")], "<think>回放</think>")
    const second = assistant("b", [call("edit_file", "/repo/src/one.ts")])
    const fixture = input([first, second], { isLoading: true })
    const [initial] = allGroups(project(fixture)!)
    expect(initial.statistics).toBe("修改 2 次")
    expect(initial.changeFiles?.map(calls => calls.map(item => item.messageIndex))).toEqual([[0, 1]])
    const [rebound] = allGroups(project({ ...fixture, workspacePath: "/other" })!)
    expect(rebound.statistics).toBe("修改 2 次")
    expect(rebound.changeFiles?.map(calls => calls.map(item => item.messageIndex))).toEqual([[0], [1]])

    const side = {
      ...fixture,
      threadId: "btw-01234567-89ab-4def-8123-456789abcdef-01234567-89ab-4def-8123-456789abcdef"
    }
    expect(allGroups(project(side)!)[0].items[0].key).toBe(compactReasoningKey(first.id))
    const replay = project({ ...side, assistantReplayContent: new Map([[first.id, "已恢复正文"]]) })!
    expect(replay.groupByToolKey.has(compactReasoningKey(first.id))).toBe(false)
  })

  it("returns identical group structures and never reads history or result payloads for body-only frames", () => {
    const project = createCompactToolProjector()
    const history = Array.from({ length: 500 }, (_, i) => assistant(String(i), [call("read_file")]))
    const answer = assistant("answer", [], "新")
    const fixture = input([...history, answer], { isLoading: true })
    const before = project(fixture)!
    expect(allGroups(before)[0].items).toHaveLength(500)
    const hiddenMessages = new Proxy(fixture.messages, {
      get(_target, key) {
        throw Error("old message/result read: " + String(key))
      }
    })
    const next = project({
      ...fixture,
      messages: hiddenMessages,
      contentVersion: 2,
      changedMessages: [{ ...answer, content: "新的正文" }],
      pendingApprovalToolCallKeys: new Set()
    })
    expect(next).toBe(before)
  })
})
