/**
 * Renderer view model for a dynamic workflow run, built incrementally from
 * `workflow_progress` custom stream events emitted by the main process.
 */

import { WORKFLOW_CARD_LIMIT, type ArchivedWorkflowCard, type WorkflowCardAttempt } from "../../../shared/workflow-card"
import { workflowDraftDiagnostic } from "./tool-call-display-state"

export interface WorkflowAgentView {
  agentIndex: number
  label: string
  phase: string | null
  status: "running" | "completed" | "error" | "cached"
  outputTokens: number
  durationMs: number
  error?: string
  /** Truncated prompt — drill-down: what this agent was asked. */
  promptPreview?: string
  /** Truncated final text — drill-down: what it returned. */
  resultPreview?: string
  /** Compact cards discard the preview but can retain its JSON string type. */
  resultIsString?: boolean
}

export function workflowResultIsString(agent: Pick<WorkflowAgentView, "resultPreview" | "resultIsString">): boolean {
  return agent.resultIsString ?? (typeof agent.resultPreview === "string" && agent.resultPreview.startsWith('"'))
}

export function compactWorkflowAgentView(agent: WorkflowAgentView): WorkflowAgentView {
  const { agentIndex, label, phase, status, durationMs, outputTokens, error } = agent
  return { agentIndex, label, phase, status, durationMs, outputTokens, error, resultIsString: workflowResultIsString(agent) }
}

export interface WorkflowRunStatsView {
  agentsTotal: number
  agentsCached: number
  agentsFailed: number
  outputTokens: number
  durationMs: number
}

export type WorkflowWorktreeStatusView =
  | "provisioning"
  | "running"
  | "ready"
  | "recoverable"
  | "integrating"
  | "merged"
  | "discarded"

export interface WorkflowWorktreeView {
  id: string
  branch: string
  /** Actual linked-worktree root; may differ from the agent's scoped workspace. */
  directory: string
  workspaceDirectory: string
  dirty: boolean
  status: WorkflowWorktreeStatusView
  cleanupPending?: boolean
  error?: string
  updatedAt: string
}

export function newerWorkflowWorktree(
  current: WorkflowWorktreeView,
  incoming: WorkflowWorktreeView
): WorkflowWorktreeView {
  const currentTerminal = current.status === "merged" || current.status === "discarded"
  const incomingTerminal = incoming.status === "merged" || incoming.status === "discarded"
  if (currentTerminal) {
    if (incoming.status !== current.status) return current
    return incoming.updatedAt >= current.updatedAt ? incoming : current
  }
  if (incomingTerminal) return incoming
  return incoming.updatedAt >= current.updatedAt ? incoming : current
}

export interface WorkflowRunView {
  runId: string
  name: string
  description: string
  status: "running" | "completed" | "error" | "aborted"
  resumed: boolean
  /** Declared phases first, then phases discovered at runtime, in order. */
  phases: string[]
  currentPhase: string | null
  /** Observed phase markers. Older saved runs only contain the final marker. */
  phaseHistory?: { startedAtMs?: number; fromStart: boolean; entered: readonly string[] }
  agents: WorkflowAgentView[]
  worktrees: WorkflowWorktreeView[]
  logs: string[]
  error?: string
  /** Non-fatal advisory (e.g. completed but ran 0 agents). */
  warning?: string
  /** Read-time worktree verification failed; keep delivery actions disabled. */
  worktreeReadError?: string
  stats: WorkflowRunStatsView | null
  startedAtMs: number
}

export type CompletedWorkflowCard = Omit<ArchivedWorkflowCard, "runId"> & {
  callKey: string
  phaseHistory?: WorkflowRunView["phaseHistory"]
  worktreeReadError?: string
}

// The UI can keep the last few observed receipts after the execution state is cleared.
// Keep only what the card draws. The detail panel still reads the authoritative run.
export function rememberCompletedWorkflowCard(
  cards: Map<string, CompletedWorkflowCard>, callKey: string, run: WorkflowRunView
): void {
  if (run.status === "running") return
  cards.delete(run.runId)
  cards.set(run.runId, {
    callKey, startedAtMs: run.startedAtMs, status: run.status, phases: run.phases, currentPhase: run.currentPhase,
    phaseHistory: run.phaseHistory,
    agents: run.agents.map(compactWorkflowAgentView),
    error: run.error, warning: run.warning, worktreeReadError: run.worktreeReadError, worktreeCount: run.worktrees.length
  })
  if (cards.size > WORKFLOW_CARD_LIMIT) cards.delete(cards.keys().next().value!)
}

export interface WorkflowLaunchView {
  callKey?: string
  runId: string
  name: string
  ownerThreadId?: string
  superseded?: boolean
  ended?: true
  archiveAttempt?: WorkflowCardAttempt
  keepReceipt?: true
}

function workflowLaunchFromResult(content: string): WorkflowLaunchView | undefined {
  if (!content.startsWith("{")) return undefined
  try {
    // PostToolUse may append feedback to a successful JSON receipt.
    const feedback = content.indexOf("\n\n[Hook ")
    const launch = JSON.parse(feedback < 0 ? content : content.slice(0, feedback))
    if (
      launch?.status === "launched" &&
      typeof launch.runId === "string" &&
      /^[\w-]{1,128}$/.test(launch.runId) &&
      typeof launch.name === "string" &&
      launch.name.trim()
    ) {
      const segments = typeof launch.scriptPath === "string" ? launch.scriptPath.split(/[/\\]/) : []
      // The native tool saves scripts under the owning conversation's workflow directory.
      const ownerThreadId = segments.at(-1) !== `${launch.runId}.workflow.js` ? undefined
        : segments.at(-2) === "workflows" ? segments.at(-3)
        : segments.at(-3) === "workflows" && segments.at(-4) === ".cmbdevclaw" ? segments.at(-2)
        : undefined
      return {
        runId: launch.runId,
        name: launch.name,
        ...(ownerThreadId && { ownerThreadId }),
        ...(launch.warning || launch.resumeNote || feedback >= 0 ? { keepReceipt: true as const } : {})
      }
    }
  } catch {
    // Unrecognized results remain available on the original tool row.
  }
  return undefined
}

function isDurableOrdinal(ordinal?: number): ordinal is number {
  return ordinal !== undefined && Number.isSafeInteger(ordinal) && ordinal >= 0
}

export function projectWorkflowCards(
  sites: ReadonlyMap<string, { anchor: number; turnId?: string; ordinal?: number; pendingResumeRunId?: string }> | undefined,
  results: ReadonlyMap<string, { content: unknown; is_error?: boolean; workflowReceiptTime?: number | null; workflowReceiptOrdinal?: number }>,
  liveRunId?: string,
  forkBoundary?: number,
  threadId?: string,
  attempt?: { running: boolean; resumedAt?: number },
  readLaunch = workflowLaunchFromResult
) {
  const byCall = new Map<string, WorkflowLaunchView>()
  const latest = new Map<string, number>()
  const launches = new Map<number, Map<string, WorkflowLaunchView>>()
  const drafts = new Map<string, { ordinal?: number; superseded: boolean }>()
  const lastDraft = new Map<string, { key: string; turnId?: string }>()
  let liveCallKey: string | undefined
  let liveAnchor: number | undefined
  let lastOwnedLaunch: { runId: string; ordinal: number } | undefined
  for (const [key, site] of sites ?? []) {
    const result = results.get(key)
    const launch = !result?.is_error && typeof result?.content === "string"
      ? readLaunch(result.content)
      : undefined
    // ZCode counts compilation attempts within a turn and dims a replaced draft.
    // A resumed workflow has its own lineage. A partial turn has no reliable ordinal.
    const lineage = site.pendingResumeRunId ?? ""
    const previous = lastDraft.get(lineage)
    const previousDraft = previous && drafts.get(previous.key)
    if (previousDraft) previousDraft.superseded = true
    if (workflowDraftDiagnostic(result?.content)) {
      const previousOrdinal = previous?.turnId === site.turnId ? previousDraft?.ordinal : undefined
      drafts.set(key, { ordinal: site.turnId ? (previousOrdinal ?? 0) + 1 : undefined, superseded: false })
      lastDraft.set(lineage, { key, turnId: site.turnId })
    } else if (launch) lastDraft.delete(lineage)
    if (!launch) {
      // A resumed run can finish before its launch receipt arrives. Keep it off the old card.
      if (attempt?.running && attempt.resumedAt === undefined && liveRunId && site.pendingResumeRunId === liveRunId && !result)
        liveAnchor = undefined
      continue
    }
    if (forkBoundary !== undefined &&
        (site.ordinal === undefined || site.ordinal < forkBoundary) && launch.runId !== liveRunId &&
        (!threadId || launch.ownerThreadId !== threadId)) continue
    if (!launch.keepReceipt) byCall.set(key, launch)
    const receiptOrdinal = result?.workflowReceiptOrdinal
    if (threadId && launch.ownerThreadId === threadId && isDurableOrdinal(site.ordinal) &&
        isDurableOrdinal(receiptOrdinal) && site.ordinal < receiptOrdinal &&
        (!lastOwnedLaunch || site.ordinal > lastOwnedLaunch.ordinal)) {
      lastOwnedLaunch = { runId: launch.runId, ordinal: site.ordinal }
    }
    latest.set(launch.runId, site.anchor)
    if (launch.runId === liveRunId && (attempt?.resumedAt === undefined ||
        (result?.workflowReceiptTime ?? -Infinity) >= attempt.resumedAt)) {
      liveAnchor = site.anchor
      liveCallKey = key
    }
    let receipts = launches.get(site.anchor)
    if (!receipts) launches.set(site.anchor, receipts = new Map())
    receipts.set(launch.runId, { ...launch, callKey: key })
  }
  const cards = new Map<number, WorkflowLaunchView[]>()
  for (const [anchor, receipts] of launches) {
    cards.set(anchor, Array.from(receipts.values(), (launch) => {
      if (latest.get(launch.runId) !== anchor) return { ...launch, superseded: true }
      if (!threadId || !launch.callKey || launch.ownerThreadId !== threadId) return launch
      const site = sites?.get(launch.callKey)
      const callOrdinal = site?.ordinal
      const receiptOrdinal = results.get(launch.callKey)?.workflowReceiptOrdinal
      if (!isDurableOrdinal(callOrdinal) || !isDurableOrdinal(receiptOrdinal) || callOrdinal >= receiptOrdinal) {
        return launch
      }
      const archiveAttempt = { callOrdinal, receiptOrdinal, resumed: site?.pendingResumeRunId === launch.runId }
      // A thread can launch its next run only after the preceding run has ended.
      const ended = lastOwnedLaunch && launch.runId !== lastOwnedLaunch.runId && receiptOrdinal < lastOwnedLaunch.ordinal
      return { ...launch, archiveAttempt, ...(ended ? { ended: true as const } : {}) }
    }))
  }
  return { cards, liveAnchor, liveCallKey, byCall, drafts }
}

export function archivedWorkflowCardRequests(
  cards: ReadonlyMap<number, WorkflowLaunchView[]> | undefined,
  sites: ReadonlyMap<string, { pendingResumeRunId?: string }> | undefined,
  tailStart: number,
  currentRunId: string | undefined,
  retained?: ReadonlyMap<string, CompletedWorkflowCard>
): Map<string, string> {
  const requests = new Map<string, string>()
  if (!cards || !sites) return requests
  const recent: [runId: string, callKey: string, attempt: WorkflowCardAttempt][] = []
  for (const [anchor, launches] of cards) {
    if (anchor < tailStart) continue
    for (const launch of launches) {
      const { runId, callKey, superseded, archiveAttempt } = launch
      if (!superseded && callKey && archiveAttempt && runId !== currentRunId && sites.has(callKey)) {
        recent.push([runId, callKey, archiveAttempt])
      }
    }
  }
  for (const request of recent.slice(-WORKFLOW_CARD_LIMIT).reverse()) {
    const [runId, callKey] = request
    if (retained?.get(runId)?.callKey !== callKey) requests.set(runId, JSON.stringify(request))
  }
  return requests
}

export function createWorkflowCardProjector() {
  let receipts = new Map<string, WorkflowLaunchView | undefined>()
  return (sites: Parameters<typeof projectWorkflowCards>[0], results: Parameters<typeof projectWorkflowCards>[1], liveRunId?: string, forkBoundary?: number, threadId?: string, attempt?: Parameters<typeof projectWorkflowCards>[5]) => {
    const nextReceipts = new Map<string, WorkflowLaunchView | undefined>()
    const projection = projectWorkflowCards(sites, results, liveRunId, forkBoundary, threadId, attempt, (content) => {
      const launch = receipts.has(content) ? receipts.get(content) : workflowLaunchFromResult(content)
      nextReceipts.set(content, launch)
      return launch
    })
    receipts = nextReceipts
    return projection
  }
}

const MAX_VIEW_LOGS = 200
const MAX_VIEW_AGENTS = 1200

export interface WorkflowProgressEventView {
  kind: string
  runId?: string
  [key: string]: unknown
}

export function applyWorkflowProgressEvent(
  previous: WorkflowRunView | null,
  event: WorkflowProgressEventView
): WorkflowRunView | null {
  if (!event || typeof event !== "object" || typeof event.kind !== "string") return previous
  const runId = typeof event.runId === "string" ? event.runId : null
  if (!runId) return previous

  if (event.kind === "started") {
    const startedAt = typeof event.startedAt === "string" ? Date.parse(event.startedAt) : NaN
    return {
      runId,
      name: typeof event.name === "string" ? event.name : "workflow",
      description: typeof event.description === "string" ? event.description : "",
      status: "running",
      resumed: event.resumed === true,
      phases: Array.isArray(event.phases)
        ? event.phases.filter((phase): phase is string => typeof phase === "string")
        : [],
      currentPhase: null,
      phaseHistory: { startedAtMs: Number.isFinite(startedAt) ? startedAt : undefined, fromStart: true, entered: [] },
      agents: [],
      worktrees: Array.isArray(event.worktrees)
        ? event.worktrees
            .map((worktree) => toWorktreeView(worktree))
            .filter((worktree): worktree is WorkflowWorktreeView => worktree !== null)
        : [],
      logs: [],
      stats: null,
      startedAtMs: Number.isFinite(startedAt) ? startedAt : Date.now()
    }
  }

  // All other events require a matching live run.
  if (!previous || previous.runId !== runId) return previous

  switch (event.kind) {
    case "phase": {
      const title = typeof event.title === "string" ? event.title : null
      if (!title) return previous
      const history = previous.phaseHistory ?? { startedAtMs: previous.startedAtMs, fromStart: false, entered: [] }
      return {
        ...previous,
        currentPhase: title,
        phaseHistory: history.entered.includes(title) ? history : { ...history, entered: [...history.entered, title] },
        phases: previous.phases.includes(title) ? previous.phases : [...previous.phases, title]
      }
    }
    case "log": {
      const message = typeof event.message === "string" ? event.message : null
      if (message === null) return previous
      const logs = [...previous.logs, message]
      if (logs.length > MAX_VIEW_LOGS) logs.splice(0, logs.length - MAX_VIEW_LOGS)
      return { ...previous, logs }
    }
    case "agent_start": {
      const agent = toAgentView(event, "running")
      if (!agent) return previous
      return { ...previous, agents: upsertAgent(previous.agents, agent) }
    }
    case "agent_end": {
      const status = event.status
      if (status !== "completed" && status !== "error" && status !== "cached") return previous
      const agent = toAgentView(event, status)
      if (!agent) return previous
      return { ...previous, agents: upsertAgent(previous.agents, agent) }
    }
    case "worktree_update": {
      const worktree = toWorktreeView(event.worktree)
      if (!worktree) return previous
      const index = previous.worktrees.findIndex((candidate) => candidate.id === worktree.id)
      if (index < 0) return { ...previous, worktrees: [...previous.worktrees, worktree] }
      const worktrees = [...previous.worktrees]
      worktrees[index] = newerWorkflowWorktree(worktrees[index], worktree)
      return { ...previous, worktrees }
    }
    case "worktree_remove": {
      if (typeof event.worktreeId !== "string") return previous
      return {
        ...previous,
        worktrees: previous.worktrees.filter((candidate) => candidate.id !== event.worktreeId)
      }
    }
    case "finished": {
      const status =
        event.status === "completed" || event.status === "error" || event.status === "aborted"
          ? event.status
          : "error"
      const stats = toStatsView(event.stats)
      return {
        ...previous,
        status,
        error: typeof event.error === "string" ? event.error : undefined,
        warning: typeof event.warning === "string" ? event.warning : undefined,
        stats,
        // A finished run has no in-flight agents; normalize stragglers.
        agents: previous.agents.map((agent) =>
          agent.status === "running"
            ? { ...agent, status: status === "completed" ? "completed" : "error" }
            : agent
        )
      }
    }
    default:
      return previous
  }
}

const WORKTREE_STATUSES = new Set<WorkflowWorktreeStatusView>([
  "provisioning",
  "running",
  "ready",
  "recoverable",
  "integrating",
  "merged",
  "discarded"
])

export function toWorktreeView(value: unknown): WorkflowWorktreeView | null {
  if (!value || typeof value !== "object") return null
  const record = value as Record<string, unknown>
  if (
    typeof record.id !== "string" ||
    typeof record.branch !== "string" ||
    typeof record.directory !== "string" ||
    typeof record.workspaceDirectory !== "string" ||
    typeof record.dirty !== "boolean" ||
    typeof record.status !== "string" ||
    !WORKTREE_STATUSES.has(record.status as WorkflowWorktreeStatusView) ||
    typeof record.updatedAt !== "string"
  ) {
    return null
  }
  return {
    id: record.id,
    branch: record.branch,
    directory: record.directory,
    workspaceDirectory: record.workspaceDirectory,
    dirty: record.dirty,
    status: record.status as WorkflowWorktreeStatusView,
    cleanupPending: record.cleanupPending === true,
    error: typeof record.error === "string" ? record.error : undefined,
    updatedAt: record.updatedAt
  }
}

function toAgentView(
  event: WorkflowProgressEventView,
  status: WorkflowAgentView["status"]
): WorkflowAgentView | null {
  const agentIndex = typeof event.agentIndex === "number" ? event.agentIndex : null
  if (agentIndex === null) return null
  return {
    agentIndex,
    label: typeof event.label === "string" ? event.label : `agent ${agentIndex}`,
    phase: typeof event.phase === "string" ? event.phase : null,
    status,
    outputTokens: typeof event.outputTokens === "number" ? event.outputTokens : 0,
    durationMs: typeof event.durationMs === "number" ? event.durationMs : 0,
    error: typeof event.error === "string" ? event.error : undefined,
    promptPreview: typeof event.promptPreview === "string" ? event.promptPreview : undefined,
    resultPreview: typeof event.resultPreview === "string" ? event.resultPreview : undefined
  }
}

function upsertAgent(agents: WorkflowAgentView[], next: WorkflowAgentView): WorkflowAgentView[] {
  const index = agents.findIndex((agent) => agent.agentIndex === next.agentIndex)
  if (index >= 0) {
    const merged = [...agents]
    merged[index] = {
      ...merged[index],
      ...next,
      promptPreview: next.promptPreview ?? merged[index].promptPreview,
      resultPreview: next.resultPreview ?? merged[index].resultPreview
    }
    return merged
  }
  const appended = [...agents, next]
  if (appended.length > MAX_VIEW_AGENTS) appended.splice(0, appended.length - MAX_VIEW_AGENTS)
  return appended
}

function toStatsView(stats: unknown): WorkflowRunStatsView | null {
  if (!stats || typeof stats !== "object") return null
  const record = stats as Record<string, unknown>
  const num = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0
  return {
    agentsTotal: num(record.agentsTotal),
    agentsCached: num(record.agentsCached),
    agentsFailed: num(record.agentsFailed),
    outputTokens: num(record.outputTokens),
    durationMs: num(record.durationMs)
  }
}

/** Groups agents under their phase for display; phaseless agents go last. */
export function groupWorkflowAgentsByPhase(
  view: Pick<WorkflowRunView, "phases" | "agents">
): Array<{ phase: string | null; agents: WorkflowAgentView[] }> {
  const order: Array<string | null> = [...view.phases]
  const groups = new Map<string | null, WorkflowAgentView[]>()
  for (const phase of order) groups.set(phase, [])
  for (const agent of view.agents) {
    const key = agent.phase
    if (!groups.has(key)) {
      groups.set(key, [])
      order.push(key)
    }
    groups.get(key)!.push(agent)
  }
  return order
    .map((phase) => ({ phase, agents: groups.get(phase) ?? [] }))
    .filter((group) => group.agents.length > 0 || group.phase !== null)
}

export const COMPACT_ROSTER_THRESHOLD = 6

/** In a busy phase keep active and failed agents in view. */
export function compactWorkflowAgentRoster(agents: readonly WorkflowAgentView[]) {
  const rest: WorkflowAgentView[] = []
  const deck: WorkflowAgentView[] = []
  const counts = { completed: 0, running: 0, error: 0, cached: 0 }
  if (agents.length <= COMPACT_ROSTER_THRESHOLD) return { pinned: agents, rest, deck, counts, hiddenFailures: 0 }
  const pinned: WorkflowAgentView[] = []
  for (const status of ["running", "error", "settled"] as const) {
    for (const agent of agents) {
      if (pinned.length === 5) break
      if (status === "settled"
        ? agent.status === "completed" || agent.status === "cached"
        : agent.status === status) pinned.push(agent)
    }
  }
  // Keep each status in participant order. The overflow faces draw attention to hidden failures first.
  const failures: WorkflowAgentView[] = []
  const running: WorkflowAgentView[] = []
  const settled: WorkflowAgentView[] = []
  for (const agent of agents) {
    if (pinned.includes(agent)) continue
    rest.push(agent)
    counts[agent.status]++
    const faces = agent.status === "error" ? failures : agent.status === "running" ? running : settled
    if (faces.length < 3) faces.push(agent)
  }
  for (const group of [failures, running, settled]) deck.push(...group.slice(0, 3 - deck.length))
  return { pinned, rest, deck, counts, hiddenFailures: counts.error }
}

export function previewWorkflowPhases(view: Pick<WorkflowRunView, "phases" | "agents" | "currentPhase">) {
  const groups = groupWorkflowAgentsByPhase({ phases: [...new Set(view.phases)], agents: view.agents })
  const preview = groups.map((group, position) => {
    let settled = 0
    let failed = false
    for (const agent of group.agents) {
      if (agent.status !== "running") settled++
      if (agent.status === "error") failed = true
    }
    return { ...group, position, settled, failed }
  })
  const phaseCount = groups.reduce((count, group) => count + Number(group.phase !== null), 0)
  const currentPosition = view.currentPhase === null ? -1 : preview.findIndex(group => group.phase === view.currentPhase)
  const agentRows = groups.reduce((max, group) => Math.max(max, Math.min(6, group.agents.length)), 0)
  return { groups: preview, phaseCount, currentPosition, agentRows }
}

/** Renderer-side mirror of the persisted run file (main process schema). */
export interface PersistedWorkflowRunDTO {
  runId: string
  workflowName: string
  description?: string
  status: "running" | "completed" | "error" | "aborted"
  phases: string[]
  currentPhase: string | null
  agents: Array<{
    index: number
    label: string
    phase: string | null
    status: "running" | "completed" | "error" | "cached"
    error?: string
    outputTokens: number
    startedAt: string
    endedAt?: string
    promptPreview?: string
    resultPreview?: string
  }>
  worktrees?: WorkflowWorktreeView[]
  worktreeReadError?: string
  logs: string[]
  result?: unknown
  error?: string
  warning?: string
  stats: WorkflowRunStatsView
  startedAt: string
  completedAt?: string
  script?: string
  resumed?: boolean
  notificationDelivered?: boolean
}

export interface WorkflowRunSummaryDTO {
  runId: string
  workflowName: string
  description?: string
  status: "running" | "completed" | "error" | "aborted"
  stats: WorkflowRunStatsView
  startedAt: string
  completedAt?: string
  agentCount: number
  notificationDelivered?: boolean
}

export function indexWorkflowDetailPhases(
  phases: readonly string[],
  agents: ReadonlyArray<Pick<WorkflowAgentView, "phase">>
) {
  const assigned = new Set(agents.map((agent) => agent.phase))
  const positions = new Map<string, number>()
  const plainRows: Array<{ phase: string; position: number }> = []
  phases.forEach((phase, position) => {
    if (positions.has(phase)) return
    positions.set(phase, position)
    if (!assigned.has(phase)) plainRows.push({ phase, position })
  })
  return { positions, plainRows }
}

/** Rebuilds the live panel view from a persisted run (renderer reload / app restart). */
/**
 * Merge a hydrated (persisted) run into the live panel state on reload/reconnect.
 * Keep the fresher LIVE state only when BOTH sides are still running; if hydrate
 * brings back a TERMINAL status (completed/error/aborted), adopt it even over a
 * local "running" — otherwise a dropped terminal event strands the panel on a
 * running spinner with a dead cancel button. (Caller guarantees same runId.)
 */
export function reconcileHydratedWorkflowRun(
  prev: WorkflowRunView | null | undefined,
  restored: WorkflowRunView
): WorkflowRunView {
  if (prev?.runId === restored.runId && prev.phaseHistory?.startedAtMs !== undefined) {
    // A resume reuses the run id. A late disk read can describe the previous attempt.
    if (restored.startedAtMs < prev.phaseHistory.startedAtMs) return prev
    if (restored.startedAtMs > prev.phaseHistory.startedAtMs) return restored
    if (restored.status !== "running") return { ...restored, phaseHistory: prev.phaseHistory }
  }
  if (prev?.status === "running" && restored.status === "running") return prev
  return restored
}

export function workflowRunViewFromPersisted(run: PersistedWorkflowRunDTO): WorkflowRunView {
  const startedAtMs = Date.parse(run.startedAt)
  return {
    runId: run.runId,
    name: run.workflowName,
    description: run.description ?? "",
    status: run.status,
    // Persisted on the run since launch (see PersistedWorkflowRun.resumed); a fresh
    // run's grown journal must NOT be mistaken for a resume after reload.
    resumed: run.resumed === true,
    phases: [...run.phases],
    currentPhase: run.currentPhase,
    agents: run.agents.map((agent) => ({
      agentIndex: agent.index,
      label: agent.label,
      phase: agent.phase,
      status: agent.status,
      outputTokens: agent.outputTokens,
      durationMs:
        agent.endedAt && agent.startedAt
          ? Math.max(0, Date.parse(agent.endedAt) - Date.parse(agent.startedAt))
          : 0,
      error: agent.error,
      promptPreview: agent.promptPreview,
      resultPreview: agent.resultPreview
    })),
    worktrees: (run.worktrees ?? [])
      .map((worktree) => toWorktreeView(worktree))
      .filter((worktree): worktree is WorkflowWorktreeView => worktree !== null),
    logs: [...run.logs],
    error: run.error,
    warning: run.warning,
    worktreeReadError: run.worktreeReadError,
    stats: run.status === "running" ? null : run.stats,
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : Date.now()
  }
}
