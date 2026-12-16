import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from "react"
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  CircleSlash,
  CircleCheck,
  CircleX,
  Code2,
  Copy,
  History,
  Loader2,
  Maximize2,
  Sparkles,
  Square,
  Workflow
} from "lucide-react"
import { toast } from "sonner"
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { useAppStore, type WorkflowPhaseDisclosure, type WorkflowPhaseFocusView } from "@/lib/store"
import { useCompactToolDisplay } from "@/lib/compact-tool-preference"
import { useThreadStateSelector } from "@/lib/thread-context"
import {
  COMPACT_ROSTER_THRESHOLD,
  compactWorkflowAgentRoster,
  compactWorkflowAgentView,
  groupWorkflowAgentsByPhase,
  previewWorkflowPhases,
  workflowResultIsString,
  workflowRunViewFromPersisted,
  type PersistedWorkflowRunDTO,
  type CompletedWorkflowCard,
  type WorkflowLaunchView,
  type WorkflowAgentView,
  type WorkflowRunView
} from "@/lib/workflow-run-view"
import { WorkflowResumeGuideButton, WorkflowRunsDialog } from "./WorkflowRunsDialog"
import { WorkflowWorktreeList } from "./WorkflowWorktreeList"

/**
 * Live observability panel for a dynamic workflow run — the desktop
 * counterpart of Claude Code's `/workflows` live view. Phase groups with
 * per-agent drill-down (prompt / result / error / tokens / duration), a
 * narrator log tail, cancel for running runs, elapsed time, and an entry
 * point into the runs-history dialog. Survives renderer reloads (state is
 * hydrated from disk) because background runs outlive the launching turn.
 */

const MAX_VISIBLE_AGENTS_PER_PHASE = 30
const MAX_VISIBLE_LOGS = 6
const WORKFLOW_OVERVIEW_CACHE_LIMIT = 8

interface WorkflowRunPanelProps {
  threadId: string
  run: WorkflowRunView
  hideHistory?: boolean
  onOpenAgent?: () => void
}

function statusBadge(status: WorkflowRunView["status"]): { label: string; className: string } {
  switch (status) {
    case "running":
      return {
        label: "运行中",
        className:
          "border-violet-200 bg-violet-100 text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/15 dark:text-violet-300"
      }
    case "completed":
      return {
        label: "已完成",
        className:
          "border-emerald-200 bg-emerald-100 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300"
      }
    case "aborted":
      return {
        label: "已中止",
        className:
          "border-amber-200 bg-amber-100 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200"
      }
    default:
      return {
        label: "失败",
        className:
          "border-red-200 bg-red-100 text-red-700 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300"
      }
  }
}

function AgentStatusIcon({ agent }: { agent: WorkflowAgentView }): JSX.Element {
  switch (agent.status) {
    case "running":
      return <Loader2 className="size-3 animate-spin text-violet-500" />
    case "completed":
      return <Check className="size-3 text-emerald-500" />
    case "cached":
      return <History className="size-3 text-sky-500" />
    default:
      return <CircleSlash className="size-3 text-red-500" />
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${Math.round(ms / 100) / 10}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

async function copyRunId(runId: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(runId)
    toast.success("已复制 runId")
  } catch {
    toast.error("复制失败")
  }
}

function AgentRow({
  agent,
  threadId,
  runId,
  runStartedAtMs,
  onOpenAgent
}: {
  agent: WorkflowAgentView
  threadId: string
  runId: string
  runStartedAtMs: number
  onOpenAgent?: () => void
}): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const openWorkflowAgentFocusView = useAppStore((state) => state.openWorkflowAgentFocusView)
  const hasDetail = Boolean(agent.promptPreview || agent.resultPreview || agent.error)
  const openToolStream = (): void =>
    openWorkflowAgentFocusView({
      threadId,
      runId,
      runStartedAtMs,
      agentIndex: agent.agentIndex,
      label: agent.label,
      status: agent.status,
      resultIsString: workflowResultIsString(agent),
      durationMs: agent.durationMs,
      error: agent.error
    })
  return (
    <div className="rounded-md transition-colors hover:bg-violet-50/60 dark:hover:bg-violet-500/10">
      <div className="flex items-center">
        <button
          type="button"
          onClick={() => hasDetail && setExpanded((value) => !value)}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-1.5 px-1 py-0.5 text-left text-[11px] leading-5",
            hasDetail ? "cursor-pointer" : "cursor-default"
          )}
          title={hasDetail ? "点击查看该子代理的指令与结果" : undefined}
        >
          <AgentStatusIcon agent={agent} />
          <span className="min-w-0 flex-1 truncate text-foreground/80">{agent.label}</span>
          {agent.status === "cached" && (
            <span className="shrink-0 text-[10px] text-sky-500">缓存</span>
          )}
          {agent.durationMs > 0 && (
            <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
              {formatDuration(agent.durationMs)}
            </span>
          )}
          {agent.outputTokens > 0 && (
            <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
              {agent.outputTokens}tk
            </span>
          )}
          {hasDetail && (
            <ChevronRight
              className={cn(
                "size-3 shrink-0 text-muted-foreground transition-transform",
                expanded && "rotate-90"
              )}
            />
          )}
        </button>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            openToolStream()
            onOpenAgent?.()
          }}
          className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-violet-100/70 hover:text-violet-600 dark:hover:bg-violet-500/20 dark:hover:text-violet-300"
          title="查看该子代理的实时工具流"
          aria-label="查看该子代理的实时工具流"
        >
          <Code2 className="size-3" />
        </button>
      </div>
      {expanded && (
        <div className="space-y-1 px-2 pb-1.5 pt-0.5">
          {agent.promptPreview && (
            <div>
              <div className="text-[10px] font-medium text-muted-foreground">指令</div>
              <pre className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded bg-muted/60 p-1.5 text-[10px] leading-4 text-foreground/80">
                {agent.promptPreview}
              </pre>
            </div>
          )}
          {agent.resultPreview && (
            <div>
              <div className="text-[10px] font-medium text-muted-foreground">结果</div>
              <pre className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded bg-muted/60 p-1.5 text-[10px] leading-4 text-foreground/80">
                {agent.resultPreview}
              </pre>
            </div>
          )}
          {agent.error && (
            <div>
              <div className="text-[10px] font-medium text-red-500">错误</div>
              <pre className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded bg-red-50 p-1.5 text-[10px] leading-4 text-red-700 dark:bg-red-500/10 dark:text-red-300">
                {agent.error}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function PhaseGroup({
  phase,
  agents,
  isCurrent,
  threadId,
  runId,
  runStartedAtMs,
  onOpenAgent
}: {
  phase: string | null
  agents: WorkflowAgentView[]
  isCurrent: boolean
  threadId: string
  runId: string
  runStartedAtMs: number
  onOpenAgent?: () => void
}): JSX.Element {
  const [collapsed, setCollapsed] = useState(false)
  const done = agents.filter((agent) => agent.status !== "running").length
  const visibleAgents = collapsed ? [] : agents.slice(-MAX_VISIBLE_AGENTS_PER_PHASE)
  const hiddenCount = collapsed ? 0 : Math.max(0, agents.length - visibleAgents.length)

  return (
    <div className="rounded-lg border border-border/60 bg-background/60">
      <button
        type="button"
        onClick={() => setCollapsed((value) => !value)}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left"
      >
        {collapsed ? (
          <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
        )}
        <span
          className={cn(
            "truncate text-xs font-medium",
            isCurrent ? "text-violet-600 dark:text-violet-300" : "text-foreground"
          )}
        >
          {phase ?? "未分组"}
        </span>
        {agents.length > 0 && (
          <span className="ml-1 h-1 max-w-16 flex-1 overflow-hidden rounded-full bg-muted">
            <span
              className="block h-full rounded-full bg-violet-400 transition-all dark:bg-violet-500"
              style={{ width: `${Math.round((done / agents.length) * 100)}%` }}
            />
          </span>
        )}
        <span className="ml-auto shrink-0 text-[10px] tabular-nums text-muted-foreground">
          {done}/{agents.length}
        </span>
      </button>
      {!collapsed && agents.length > 0 && (
        <div className="space-y-0.5 px-1.5 pb-1.5">
          {hiddenCount > 0 && (
            <div className="px-1 text-[10px] text-muted-foreground">
              … {hiddenCount} 个较早的子代理已折叠(可在运行历史中查看全部)
            </div>
          )}
          {visibleAgents.map((agent) => (
            <AgentRow
              key={agent.agentIndex}
              agent={agent}
              threadId={threadId}
              runId={runId}
              runStartedAtMs={runStartedAtMs}
              onOpenAgent={onOpenAgent}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Isolated elapsed clock — owns its own per-second state so only this tiny node
 * re-renders each tick, not the whole panel (which holds the phase/agent tree).
 */
function ElapsedClock({ startedAtMs }: { startedAtMs: number }): JSX.Element {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return <>{` · 已运行 ${formatDuration(Math.max(0, now - startedAtMs))}`}</>
}

const selectWorkflowRun = (state: { workflowRun: WorkflowRunView | null }) => state.workflowRun
const compactAgentAvatarColors = [
  "#54b9a6", "#f19d38", "#6464ef", "#885cf5", "#3c82f6", "#ed712e", "#eb4699", "#5bc67a", "#ea4045"
]

const compactAgentStatusLabels: Record<WorkflowAgentView["status"], string> = {
  running: "运行中",
  completed: "已完成",
  error: "失败",
  cached: "已复用"
}

const compactPhaseLamps = {
  pending: { label: "待开始", className: "border-muted-foreground" },
  noRecord: { label: "没有阶段执行记录", className: "border-muted-foreground" },
  running: { label: "运行中", className: "border-status-info bg-status-info" },
  completed: { label: "已完成", className: "border-status-nominal bg-status-nominal" },
  error: { label: "已失败", className: "border-status-critical bg-status-critical" },
  workflowError: { label: "工作流已失败", className: "border-status-critical bg-status-critical" },
  aborted: { label: "已停止", className: "border-status-critical bg-status-critical" }
}

function compactPhaseStatus(
  run: Pick<WorkflowRunView, "status" | "currentPhase" | "phaseHistory"> | undefined,
  phase: string | null,
  total: number,
  settled: number,
  failed: boolean,
  history = run?.phaseHistory
): keyof typeof compactPhaseLamps {
  const runStatus = run?.status
  const currentStatus = phase !== null && phase === run?.currentPhase ? runStatus : undefined
  // Ending a run can mark its outstanding agents as failed. The current phase still stopped.
  if (currentStatus === "aborted") return "aborted"
  // Agent activity takes precedence over the workflow's current-phase marker.
  if (settled < total && (runStatus === undefined || runStatus === "running")) return "running"
  if (failed) return "error"
  if (currentStatus && currentStatus !== "error") return currentStatus
  if (total > 0 && settled === total) return "completed"
  // In a parallel run the most recent phase marker does not locate a workflow failure.
  if (currentStatus === "error") return "workflowError"
  if (phase !== null && history?.entered.includes(phase)) return "completed"
  return history?.fromStart && runStatus === "running" ? "pending" : "noRecord"
}

function CompactAgentFace({ agent, className }: { agent: WorkflowAgentView; className?: string }): JSX.Element {
  return (
    <svg aria-hidden viewBox="0 0 20 20" fill="none" className={cn("size-5 shrink-0 overflow-visible", className)}>
        <rect width="20" height="20" rx="7" fill={compactAgentAvatarColors[(agent.agentIndex - 1) % compactAgentAvatarColors.length]} />
        <path d={agent.status === "completed"
          ? "M7 11V8a2 2 0 0 1 4 0v3zM13 11V8a2 2 0 0 1 4 0v3z"
          : "M7 8a2 2 0 0 1 4 0v2a2 2 0 0 1-4 0zM13 8a2 2 0 0 1 4 0v2a2 2 0 0 1-4 0z"} fill="white" />
        {agent.status === "completed" && (
          <g>
            <circle cx="3" cy="17" r="5.5" className="fill-status-nominal stroke-background" strokeWidth="1.5" />
            <path d="m.5 17 1.7 1.7 3.3-3.4" fill="none" className="stroke-background" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </g>
        )}
      </svg>
  )
}

function CompactWorkflowAgentButton({
  agent,
  onOpen,
  onFocusedUnmount,
  showTaskCount = false,
  flat = false
}: {
  agent: WorkflowAgentView
  onOpen: (trigger: HTMLButtonElement) => void
  onFocusedUnmount?: (button: HTMLButtonElement, agentIndex: number) => void
  /** Each CmbCowork agentIndex represents one invocation of workflow agent(). */
  showTaskCount?: boolean
  flat?: boolean
}): JSX.Element {
  const agentIndex = agent.agentIndex
  const failureReason = agent.status === "error" ? agent.error : undefined
  const trackButton = useCallback((button: HTMLButtonElement | null) => {
    if (!button || !onFocusedUnmount) return
    return () => {
      if (button.ownerDocument.activeElement === button) onFocusedUnmount(button, agentIndex)
    }
  }, [agentIndex, onFocusedUnmount])
  return (
    <button
      type="button"
      ref={onFocusedUnmount ? trackButton : undefined}
      data-workflow-agent-index={onFocusedUnmount ? agentIndex : undefined}
      aria-label={showTaskCount ? `${agent.label}，1 个任务，${compactAgentStatusLabels[agent.status]}` : undefined}
      title={failureReason ? `${agent.label} · 失败：${failureReason}` : agent.label}
      aria-description={failureReason}
      className={cn(
        "group/agent flex w-full min-w-0 items-center gap-2 text-left hover:bg-background-interactive focus-visible:outline-foreground",
        flat ? "h-7 rounded px-1.5" : "h-8 rounded-full bg-muted pl-2 pr-2.5"
      )}
      onClick={(event) => onOpen(event.currentTarget)}
    >
      <CompactAgentFace agent={agent} className={flat ? "size-4" : undefined} />
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className={cn("min-w-0 truncate", failureReason && "max-w-[50%] shrink-0")}>{agent.label}</span>
        {failureReason && <span className="min-w-0 truncate text-xs text-status-critical-foreground">失败：{failureReason}</span>}
      </span>
      {showTaskCount && <span className="shrink-0 text-xs text-muted-foreground">1 个任务</span>}
      <span aria-hidden className="grid size-3.5 shrink-0 place-items-center">
        {agent.status !== "completed" && (
          <span className="col-start-1 row-start-1 group-hover/agent:invisible group-focus-visible/agent:invisible">
            <AgentStatusIcon agent={agent} />
          </span>
        )}
        <ArrowUpRight className="invisible col-start-1 row-start-1 size-3.5 group-hover/agent:visible group-focus-visible/agent:visible" />
      </span>
      <span className="sr-only">{compactAgentStatusLabels[agent.status]}</span>
    </button>
  )
}

const phaseRosterStatuses = ["error", "running", "cached", "completed"] as const

const overflowStatuses = [
  { status: "completed", icon: CircleCheck, color: "text-status-nominal-foreground" },
  { status: "running", icon: Loader2, color: "text-status-warning-foreground" },
  { status: "error", icon: CircleX, color: "text-status-critical-foreground" },
  { status: "cached", icon: History, color: "text-status-info" }
] as const

function WorkflowMoreButton({ count, deck, counts, expanded, onOpen }: {
  count: number
  deck: readonly WorkflowAgentView[]
  counts: Record<WorkflowAgentView["status"], number>
  expanded?: boolean
  onOpen: (button: HTMLButtonElement) => void
}): JSX.Element {
  const action = expanded === undefined ? "在运行侧栏里列出全部" : expanded ? "收起" : "在这里列出"
  const title = `还有 ${count} 个子代理 · ${action}`
  return (
    <button type="button" title={title} aria-label={title} aria-expanded={expanded}
      onClick={(event) => onOpen(event.currentTarget)}
      className={cn("group/more flex h-8 w-full min-w-0 items-center gap-2 rounded-full pl-2 pr-2.5 text-left text-xs hover:bg-background-interactive focus-visible:outline-foreground",
        expanded ? "bg-background-interactive" : "bg-muted text-muted-foreground")}>
      <span aria-hidden className="flex shrink-0 items-center">
        {deck.map((agent) => <CompactAgentFace key={agent.agentIndex} agent={agent}
          className="rounded-[35%] ring-[1.5px] ring-background not-first:-ml-[5px] group-hover/more:not-first:-ml-0.5 group-focus-visible/more:not-first:-ml-0.5 motion-safe:transition-[margin-left]" />)}
      </span>
      <span className="min-w-0 flex-1 truncate group-hover/more:text-foreground">还有 {count} 个</span>
      {expanded !== true && overflowStatuses.map(({ status, icon: Icon, color }) => (
        counts[status] > 0 && (expanded === false || status === "error") &&
        <span key={status} title={`${counts[status]} 个${compactAgentStatusLabels[status]}`}
          className={cn("flex shrink-0 items-center gap-[3px] font-mono text-[10px] tabular-nums", color)}>
          <Icon aria-hidden className={cn("size-2.5", status === "running" && "motion-safe:animate-spin")} />{counts[status]}
        </span>
      ))}
      {expanded === undefined ? <ArrowUpRight aria-hidden className="size-3.5 shrink-0" /> :
        <ChevronDown aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground", expanded && "rotate-180")} />}
    </button>
  )
}

type WorkflowOverviewRun = Pick<WorkflowRunView, "name" | "status" | "phases" | "currentPhase" | "agents" | "stats" | "startedAtMs" | "error"> & { worktreeCount: number }
type WorkflowOverviewStatus = Exclude<WorkflowRunView["status"], "running"> | undefined

interface WorkflowOverviewRequest {
  liveStatus: WorkflowOverviewStatus
  promise: Promise<WorkflowOverviewRun | null>
  overview?: WorkflowOverviewRun
}

interface WorkflowOverviewCacheState {
  requests: Map<string, WorkflowOverviewRequest>
  lastResume?: { runId: string; startedAt: number }
}

const WorkflowOverviewCache = createContext<WorkflowOverviewCacheState | null>(null)

const selectResumedRunStart = (state: { workflowRun: WorkflowRunView | null }) =>
  state.workflowRun?.resumed ? state.workflowRun.startedAtMs : undefined

const selectResumedRunId = (state: { workflowRun: WorkflowRunView | null }) =>
  state.workflowRun?.resumed ? state.workflowRun.runId : undefined

export function WorkflowOverviewCacheProvider({ threadId, children }: { threadId: string; children: ReactNode }): JSX.Element {
  const resumedAt = useThreadStateSelector(threadId, selectResumedRunStart)
  const resumedId = useThreadStateSelector(threadId, selectResumedRunId)
  const cache = useMemo<WorkflowOverviewCacheState>(() => ({ requests: new Map() }), [threadId])
  useLayoutEffect(() => {
    if (!resumedId || typeof resumedAt !== "number") return
    cache.lastResume = { runId: resumedId, startedAt: resumedAt }
    if (cache.requests.get(resumedId)?.overview?.startedAtMs !== resumedAt) cache.requests.delete(resumedId)
  }, [cache, resumedId, resumedAt])
  useEffect(() => () => cache.requests.clear(), [cache])
  return <WorkflowOverviewCache.Provider value={cache}>{children}</WorkflowOverviewCache.Provider>
}

function projectWorkflowOverview(detail: PersistedWorkflowRunDTO): WorkflowOverviewRun {
  const { name, status, phases, currentPhase, agents, stats, startedAtMs, error, worktrees } = workflowRunViewFromPersisted({
    ...detail, logs: [], worktrees: Array.isArray(detail.worktrees) ? detail.worktrees : []
  })
  return {
    name, status, phases, currentPhase, stats, startedAtMs, error, worktreeCount: worktrees.length,
    agents: agents.map(compactWorkflowAgentView)
  }
}

function readWorkflowOverview(
  state: WorkflowOverviewCacheState | null,
  threadId: string,
  runId: string,
  liveStatus: WorkflowOverviewStatus
): Promise<WorkflowOverviewRun | null> {
  const cache = state?.requests
  const expectedStart = state?.lastResume?.runId === runId ? state.lastResume.startedAt : undefined
  const cached = cache?.get(runId)
  if (cached?.overview && (!liveStatus || cached.overview.status === liveStatus)) return cached.promise
  if (cached && !cached.overview && (!liveStatus || cached.liveStatus === liveStatus)) return cached.promise

  const request: WorkflowOverviewRequest = {
    liveStatus,
    promise: window.api.workflows.getRun(threadId, runId).then((value) => {
      const detail = value as PersistedWorkflowRunDTO | null
      if (detail?.runId !== runId || (expectedStart !== undefined && Date.parse(detail.startedAt) !== expectedStart)) return null
      return projectWorkflowOverview(detail)
    }).catch(() => null).then((overview) => {
      // A terminal request can replace a read started before live progress arrived.
      if (!cache || cache.get(runId) !== request) return overview
      if (!overview || overview.status === "running" || (liveStatus && overview.status !== liveStatus)) {
        cache.delete(runId)
        return overview
      }
      request.overview = overview
      if (cache.size > WORKFLOW_OVERVIEW_CACHE_LIMIT) {
        for (const [cachedRunId, entry] of cache) {
          if (entry === request || !entry.overview) continue
          cache.delete(cachedRunId)
          break
        }
      }
      return overview
    })
  }
  cache?.set(runId, request)
  return request.promise
}

type RunPhaseGroup = { phase: string | null; agents: readonly WorkflowAgentView[] }
type PhaseRosterRow = { key: string; phase: string | null } & (
  | { kind: "phase"; open: boolean; total: number; settled: number; failed: number; agents: readonly WorkflowAgentView[] }
  | { kind: "more"; open: boolean; count: number; avatars: readonly WorkflowAgentView[]; counts: Record<WorkflowAgentView["status"], number> }
  | { kind: "status"; status: WorkflowAgentView["status"]; count: number }
  | { kind: "agents"; agents: readonly WorkflowAgentView[]; pinned: boolean }
  | { kind: "empty" }
)

function phaseRosterRows(
  groups: readonly RunPhaseGroup[],
  disclosures: ReadonlyMap<string | null, WorkflowPhaseDisclosure> | undefined,
  runStatus: WorkflowRunView["status"] | undefined,
  currentPhase: WorkflowRunView["currentPhase"] | undefined,
  focus: WorkflowPhaseFocusView,
  startedAtMs: number | undefined
) {
  const rows: PhaseRosterRow[] = []
  let remembered: Map<string | null, WorkflowPhaseDisclosure> | undefined
  for (const { phase, agents } of groups) {
    const key = JSON.stringify(phase)
    let running = 0
    let failed = 0
    for (const agent of agents) {
      if (agent.status === "running") running++
      else if (agent.status === "error") failed++
    }
    const active = runStatus === "running" && (currentPhase === phase || running > 0)
    const targeted = !focus.overview && phase === focus.phase
    const disclosure = disclosures?.get(phase)
    const previouslyActive = startedAtMs !== undefined && disclosure?.autoOpenedAt === startedAtMs
    const open = disclosure?.open ?? (targeted || active || previouslyActive)
    // Keep phases observed running in this attempt open when progress moves on.
    if (active && startedAtMs !== undefined && !previouslyActive && disclosure?.open === undefined) {
      remembered ??= new Map(disclosures)
      remembered.set(phase, { ...disclosure, autoOpenedAt: startedAtMs })
    }
    rows.push({
      key, phase, kind: "phase", open, total: agents.length, settled: agents.length - running, failed, agents
    })
    if (!open) continue
    if (!agents.length) rows.push({ key: `${key}:empty`, phase, kind: "empty" })
    const { pinned, rest, deck, counts } = compactWorkflowAgentRoster(agents)
    for (const agent of pinned) {
      rows.push({ key: `${key}:agent:${agent.agentIndex}`, phase, kind: "agents", agents: [agent], pinned: true })
    }
    if (!rest.length) continue
    const rosterOpen = disclosure?.roster ?? targeted
    rows.push({ key: `${key}:more`, phase, kind: "more", open: rosterOpen, count: rest.length, avatars: deck, counts })
    if (!rosterOpen) continue
    for (const status of phaseRosterStatuses) {
      const group = rest.filter((agent) => agent.status === status)
      if (!group.length) continue
      rows.push({ key: `${key}:${status}`, phase, kind: "status", status, count: group.length })
      for (let index = 0; index < group.length; index += 2) {
        rows.push({
          key: `${key}:agent:${group[index].agentIndex}`, phase, kind: "agents",
          agents: group.slice(index, index + 2), pinned: false
        })
      }
    }
  }
  return { rows, remembered }
}

export const workflowOverviewLoaded = "cmb:workflow-overview-loaded"

export function WorkflowPhasePanel({ focus, onReturnToConversation }: {
  focus: WorkflowPhaseFocusView
  onReturnToConversation: (findReturnTarget: () => HTMLButtonElement | undefined) => void
}): JSX.Element | null {
  const { phase, threadId, runId, trigger, cardTitle, openDetails } = focus
  const compact = useCompactToolDisplay()
  const openAgent = useAppStore((state) => state.openWorkflowAgentFocusView)
  const run = useThreadStateSelector(threadId, selectWorkflowRun)
  const live = run?.runId === runId ? run : undefined
  const cache = useContext(WorkflowOverviewCache)
  const [persisted, setPersisted] = useState<WorkflowOverviewRun | null | undefined>(() => cache?.requests.get(runId)?.overview)
  const liveStatus = live?.status
  const resumedAt = live?.resumed ? live.startedAtMs : undefined
  useEffect(() => {
    if (!compact) return
    if (liveStatus === "running") {
      cache?.requests.delete(runId)
      setPersisted(undefined)
      return
    }
    let cancelled = false
    void readWorkflowOverview(cache, threadId, runId, liveStatus).then((overview) => {
      if (!cancelled) setPersisted(overview)
      // The conversation card can still be mounted after leaving this panel.
      if (overview && overview.status !== "running" && !liveStatus) {
        window.dispatchEvent(new CustomEvent(workflowOverviewLoaded, { detail: { threadId, runId } }))
      }
    })
    return () => { cancelled = true }
  }, [cache, compact, threadId, runId, liveStatus, resumedAt])
  const lastKnownRun = useRef<WorkflowRunView | undefined>(undefined)
  useLayoutEffect(() => {
    if (live) lastKnownRun.current = live
  }, [live])
  const lastRun = lastKnownRun.current
  const outdated = lastRun?.resumed && persisted && persisted.startedAtMs < lastRun.startedAtMs
  const view = live ?? (outdated ? lastRun : persisted ?? lastRun)
  const savedPosition = focus.rosterReturn
  const rosterReturn = savedPosition?.runStartedAtMs !== undefined && view && savedPosition.runStartedAtMs !== view.startedAtMs
    ? undefined : savedPosition
  const knownHistory = focus.getPhaseHistory?.() ?? (lastRun?.runId === runId ? lastRun.phaseHistory : undefined)
  const phaseHistory = live?.phaseHistory ?? (view && knownHistory?.startedAtMs === view.startedAtMs ? knownHistory : undefined)
  const runPhases = view?.phases
  const runAgents = view?.agents
  const groups = useMemo<readonly RunPhaseGroup[]>(() => {
    if (!runPhases || !runAgents) {
      if (focus.overview) return []
      return focus.agents.length || phase !== null ? [{ phase, agents: focus.agents }] : []
    }
    const groups = groupWorkflowAgentsByPhase({ phases: [...new Set(runPhases)], agents: runAgents })
    if (!focus.overview && !groups.some((group) => group.phase === phase)) groups.push({ phase, agents: [] })
    return focus.overview ? groups.filter((group) => group.phase !== null || group.agents.length > 0) : groups
  }, [focus.agents, focus.overview, phase, runAgents, runPhases])
  const [disclosure, setDisclosure] = useState<{ focus: WorkflowPhaseFocusView; phases: ReadonlyMap<string | null, WorkflowPhaseDisclosure> }>()
  const disclosures = disclosure?.focus === focus ? disclosure.phases : rosterReturn?.disclosures
  const updateDisclosure = (phase: string | null, values: WorkflowPhaseDisclosure): void => {
    setDisclosure((previous) => {
      const phases = new Map(previous?.focus === focus ? previous.phases : rosterReturn?.disclosures)
      phases.set(phase, { ...phases.get(phase), ...values })
      return { focus, phases }
    })
  }
  const runStatus = view?.status
  const currentPhase = view?.currentPhase
  const startedAtMs = view?.startedAtMs
  const { rows, remembered } = useMemo(() => phaseRosterRows(groups, disclosures, runStatus, currentPhase, focus, startedAtMs),
    [groups, disclosures, runStatus, currentPhase, focus, startedAtMs])
  useLayoutEffect(() => {
    if (remembered) setDisclosure({ focus, phases: remembered })
  }, [focus, remembered])
  const savedScrollTop = rosterReturn?.scrollTop
  // A partial phase cannot stand in for the overview or restore its saved offset.
  const waitingForRoster = (focus.overview || Boolean(savedScrollTop)) && !view && persisted === undefined
  const landingPhase = rosterReturn?.phase === undefined ? phase : rosterReturn.phase
  // The fallback already begins at the target phase. Wait for the full roster before scrolling.
  const landingIndex = !view || (focus.overview && !rosterReturn) || savedScrollTop !== undefined ? -1 : rows.findIndex(
    (row) => row.kind === "phase" && row.phase === landingPhase
  )
  const virtuoso = useRef<VirtuosoHandle>(null)
  const lastLanding = useRef<WorkflowPhaseFocusView | undefined>(undefined)
  useEffect(() => {
    if (landingIndex < 0 || lastLanding.current === focus) return
    // Let the virtual list commit the full scroll height before moving to the target.
    const frame = requestAnimationFrame(() => {
      lastLanding.current = focus
      virtuoso.current?.scrollToIndex({ index: landingIndex, align: "start" })
    })
    return () => cancelAnimationFrame(frame)
  }, [focus, landingIndex])
  const rosterScroller = useRef<HTMLElement | null>(null)
  const setRosterScroller = useCallback((element: HTMLElement | Window | null) => {
    rosterScroller.current = element instanceof HTMLElement ? element : null
  }, [])
  const hasFullRoster = Boolean(view)
  const latestRoster = useRef({ disclosures, hasFullRoster, rosterReturn, startedAtMs })
  useLayoutEffect(() => {
    latestRoster.current = { disclosures, hasFullRoster, rosterReturn, startedAtMs }
  }, [disclosures, hasFullRoster, rosterReturn, startedAtMs])
  useLayoutEffect(() => () => {
    const scroller = rosterScroller.current
    if (!scroller) return
    const { disclosures, hasFullRoster, rosterReturn, startedAtMs } = latestRoster.current
    useAppStore.getState().saveWorkflowInspectorPhasePosition(focus, {
      ...rosterReturn, runStartedAtMs: startedAtMs ?? rosterReturn?.runStartedAtMs, disclosures,
      scrollTop: hasFullRoster ? scroller.scrollTop : rosterReturn?.scrollTop
    })
  }, [focus])
  const recoverRosterFocus = useCallback((button: HTMLButtonElement, agentIndex: number) => {
    const scroller = rosterScroller.current
    if (!scroller) return
    queueMicrotask(() => {
      const doc = button.ownerDocument
      if (rosterScroller.current !== scroller || !scroller.isConnected || button.isConnected || doc.activeElement !== doc.body) return
      const replacement = latestRoster.current.startedAtMs === startedAtMs
        ? scroller.querySelector<HTMLButtonElement>(`[data-workflow-agent-index="${agentIndex}"]`) : null
      const viewport = scroller.getBoundingClientRect()
      const rect = replacement?.getBoundingClientRect()
      const target = rect && rect.bottom > viewport.top && rect.top < viewport.bottom ? replacement : scroller
      target?.focus({ preventScroll: true })
    })
  }, [startedAtMs])
  const backButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!document.activeElement?.closest("[data-workflow-inspector-tabs]")) {
      backButton.current?.focus({ preventScroll: true })
    }
  }, [])
  const restoredAgentFocus = useRef<WorkflowPhaseFocusView | undefined>(undefined)
  const agentIndex = !view && rosterReturn?.runStartedAtMs !== undefined ? undefined : rosterReturn?.agentIndex
  const restoreAgentFocus = useCallback(() => {
    if (agentIndex === undefined || restoredAgentFocus.current === focus) return
    requestAnimationFrame(() => {
      const scroller = rosterScroller.current
      if (!scroller?.isConnected || restoredAgentFocus.current === focus || latestRoster.current.rosterReturn !== rosterReturn) return
      const agent = scroller.querySelector<HTMLButtonElement>(`[data-workflow-agent-index="${agentIndex}"]`)
      if (!agent) return
      restoredAgentFocus.current = focus
      const { activeElement, body } = agent.ownerDocument
      if (activeElement === body || activeElement === backButton.current || activeElement === scroller) {
        agent.focus({ preventScroll: true })
      }
    })
  }, [focus, agentIndex, rosterReturn])
  const title = view?.name || focus.runName || "工作流"
  const badge = view ? statusBadge(view.status) : undefined
  const running = view?.status === "running"
  const totalAgents = Math.max(view?.stats?.agentsTotal ?? 0, groups.reduce((total, group) => total + group.agents.length, 0))
  const phaseCount = groups.filter(({ phase }) => phase !== null).length
  const workingAgents = running ? runAgents?.filter((agent) => agent.status === "running").length ?? 0 : 0
  const summary = [
    running && totalAgents > 0 ? `${workingAgents}/${totalAgents} 个子代理运行中` : `${totalAgents} 个子代理`,
    `${phaseCount} 个阶段`
  ]
  if (view?.status !== "completed" && totalAgents > 0 && runAgents?.length === totalAgents) {
    const completed = runAgents.filter((agent) => agent.status === "completed" || agent.status === "cached").length
    summary.push(`已完成 ${completed}/${totalAgents}`)
  }
  if (view?.stats) {
    summary.push(`输出 ${view.stats.outputTokens.toLocaleString()} tokens`, `耗时 ${formatDuration(view.stats.durationMs)}`)
  }
  if (view && !running) {
    const count = "worktrees" in view ? view.worktrees.length : view.worktreeCount
    if (count > 0) summary.push(`${count} 个 Worktree 交付物`)
  }
  const close = (): void => {
    onReturnToConversation(() => [trigger.deref(), cardTitle?.deref()].find((candidate) => candidate?.isConnected &&
      (candidate.dataset.workflowLaunchRunId === runId ||
        candidate.closest<HTMLElement>("[data-workflow-card-run-id]")?.dataset.workflowCardRunId === runId)))
  }
  const showAgent = (agent: WorkflowAgentView, phaseSelection: string | null): void => {
    const runStartedAtMs = view?.startedAtMs ?? focus.runStartedAtMs
    openAgent({ threadId, runId, runStartedAtMs, agentIndex: agent.agentIndex, label: agent.label, status: agent.status,
      durationMs: agent.durationMs, error: agent.error, resultIsString: workflowResultIsString(agent) }, {
      phase: focus, phaseSelection, runStartedAtMs, scrollTop: hasFullRoster ? rosterScroller.current?.scrollTop : savedScrollTop,
      agentIndex: agent.agentIndex, disclosures
    })
  }

  if (!compact) return null

  return (
    <aside
      aria-label="工作流运行详情"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
      }}
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background"
    >
      <header className="shrink-0 space-y-2 border-b border-border/70 px-3 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button
            ref={backButton}
            variant="ghost"
            size="sm"
            type="button"
            onClick={close}
            className="h-7 w-8 shrink-0 p-0"
            title="返回"
            aria-label="返回"
          >
            <ArrowLeft aria-hidden className="size-5" strokeWidth={1.5} />
          </Button>
          <h2 title={title} className="line-clamp-2 min-w-24 flex-1 text-sm font-semibold [overflow-wrap:anywhere]">{title}</h2>
          {openDetails && (
            <Button variant="outline" size="sm" className="h-7 shrink-0 px-2 text-xs" type="button"
              onClick={(event) => openDetails(event.currentTarget)}>
              完整实例详情
            </Button>
          )}
        </div>
        {view && (
          <>
            <div role="status" className="ml-1 flex items-center gap-1.5 text-xs text-foreground">
              <span aria-hidden className={cn("size-2 rounded-full",
                view.status === "running" ? "bg-status-info" : view.status === "completed" ? "bg-status-nominal"
                  : view.status === "error" ? "bg-status-critical" : "bg-muted-foreground")} />
              {badge?.label}
            </div>
            <p data-workflow-run-summary className="ml-1 text-xs leading-5 text-muted-foreground tabular-nums">
              {summary.join(" · ")}
              {running && <ElapsedClock startedAtMs={view.startedAtMs} />}
            </p>
          </>
        )}
        {persisted === null && liveStatus !== "running" && <p className="text-xs text-muted-foreground">运行详情暂不可用</p>}
      </header>
      {view?.error && (
        <div role="status" className="max-h-24 shrink-0 overflow-auto whitespace-pre-wrap border-b border-border px-4 py-2 text-xs text-status-critical-foreground [overflow-wrap:anywhere]">
          {view.error}
        </div>
      )}
      {view?.status === "completed" && (
        <section className="shrink-0 border-b border-border px-4 py-3">
          <h3 className="text-xs font-medium text-muted-foreground">结果</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            本实例已完成。可在会话中查看后台结果消息，也可打开运行历史。
          </p>
        </section>
      )}
      {waitingForRoster ? (
        <p role="status" className="p-4 text-xs text-muted-foreground">正在加载阶段…</p>
      ) : rows.length > 0 ? (
        <Virtuoso
          ref={virtuoso}
          aria-label="工作流阶段"
          role="region"
          tabIndex={0}
          scrollerRef={setRosterScroller}
          itemsRendered={restoreAgentFocus}
          className="min-h-0 flex-1 focus-visible:outline-foreground"
          data={rows}
          fixedItemHeight={38}
          increaseViewportBy={120}
          initialScrollTop={hasFullRoster ? savedScrollTop : undefined}
          initialTopMostItemIndex={landingIndex >= 0 ? { index: landingIndex, align: "start" } : undefined}
          computeItemKey={(_index, row) => row.key}
          itemContent={(_index, row) => {
            if (row.kind === "phase") {
              const phaseName = row.phase ?? "未分阶段"
              const done = row.settled - row.failed
              const running = row.total - row.settled
              const lamp = compactPhaseLamps[compactPhaseStatus(view, row.phase, row.total, row.settled, row.failed > 0, phaseHistory)]
              const showMeter = !row.open && row.total > COMPACT_ROSTER_THRESHOLD
              return (
                <h3 className="h-[38px] px-2 py-0.5">
                  <button type="button" title={phaseName} aria-label={`${row.open ? "收起" : "展开"}阶段 ${phaseName}`} aria-expanded={row.open}
                    aria-description={showMeter
                      ? `${lamp.label}，${done} 个成功（含复用），${row.failed} 个失败，${running} 个运行中`
                      : row.total ? `${lamp.label}，${row.settled}/${row.total}` : lamp.label}
                    onClick={() => updateDisclosure(row.phase, { open: !row.open })}
                    className="flex h-full w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm font-medium hover:bg-muted focus-visible:outline-foreground">
                    <span aria-hidden className={cn("size-2.5 shrink-0 rounded-full border", lamp.className)} />
                    <span className="min-w-0 flex-1 truncate">{phaseName}</span>
                    {showMeter ? (
                      <span aria-hidden data-workflow-roster-meter
                        className="flex h-[3px] w-11 shrink-0 gap-px overflow-hidden rounded-xs">
                        {done > 0 && <span className="min-w-0.5 basis-0 bg-status-nominal" style={{ flexGrow: done }} />}
                        {row.failed > 0 && <span className="min-w-0.5 basis-0 bg-status-critical" style={{ flexGrow: row.failed }} />}
                        {running > 0 && <span className="min-w-0.5 basis-0 bg-status-warning" style={{ flexGrow: running }} />}
                      </span>
                    ) : !row.open && row.total > 0 && (
                      <span className="flex shrink-0 items-center gap-1">
                        {row.agents.slice(0, 3).map((agent) => <span key={agent.agentIndex} title={agent.label}><CompactAgentFace agent={agent} className="size-4" /></span>)}
                        {row.total > 3 && <span className="ml-1 text-xs tabular-nums text-muted-foreground">+{row.total - 3}</span>}
                      </span>
                    )}
                    {row.total > 0 && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{row.settled}/{row.total}</span>}
                    <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground", row.open && "rotate-90")} />
                  </button>
                </h3>
              )
            }
            if (row.kind === "more") {
              return (
                <div data-workflow-phase={row.phase ?? ""} className="ml-5 flex h-[38px] items-center border-l border-border pl-3 pr-3">
                  <WorkflowMoreButton count={row.count} deck={row.avatars} counts={row.counts} expanded={row.open}
                    onOpen={() => updateDisclosure(row.phase, { roster: !row.open })} />
                </div>
              )
            }
            if (row.kind === "status") {
              return (
                <h4 className={cn(
                  "ml-5 flex h-[38px] items-center gap-2 border-l border-border pl-3 pr-3 text-xs tabular-nums",
                  row.status === "error" && "text-status-critical-foreground",
                  row.status === "running" && "text-status-info",
                  row.status === "completed" && "text-status-nominal-foreground",
                  row.status === "cached" && "text-muted-foreground"
                )}>
                  {row.count} 个{compactAgentStatusLabels[row.status]}
                  <span aria-hidden className="h-px min-w-0 flex-1 bg-border" />
                </h4>
              )
            }
            if (row.kind === "empty") {
              return <p className="ml-5 flex h-[38px] items-center border-l border-border pl-3 text-xs text-muted-foreground">该阶段暂无子代理</p>
            }
            return (
              <div className={cn("ml-5 grid h-[38px] items-center gap-2 border-l border-border pl-3 pr-3", row.pinned ? "grid-cols-1" : "grid-cols-2")}>
                {row.agents.map((agent) => (
                  <CompactWorkflowAgentButton key={`${startedAtMs ?? ""}:${agent.agentIndex}`} agent={agent} flat={!row.pinned} showTaskCount={row.pinned}
                    onFocusedUnmount={recoverRosterFocus} onOpen={() => showAgent(agent, row.phase)} />
                ))}
              </div>
            )
          }}
        />
      ) : view ? <p className="p-4 text-xs text-muted-foreground">此工作流暂无阶段</p> : null}
    </aside>
  )
}

export function WorkflowLaunchLink({ launch, threadId, live, completedCards, onDetails }: {
  launch: WorkflowLaunchView
  threadId: string
  live: boolean
  completedCards?: ReadonlyMap<string, CompletedWorkflowCard>
  onDetails: (runId: string, trigger?: HTMLButtonElement) => void
}): JSX.Element {
  const selectAgentCount = useCallback(
    (state: { workflowRun: WorkflowRunView | null }) =>
      state.workflowRun?.runId === launch.runId ? state.workflowRun.agents.length : null,
    [launch.runId]
  )
  const count = useThreadStateSelector(live ? threadId : null, selectAgentCount)
  return (
    <div className="compact-tools">
      <div className="compact-line">
        <button type="button" className="compact-entry-toggle" data-workflow-launch-run-id={launch.runId}
          aria-label={`查看工作流：${launch.name}`}
          onClick={({ currentTarget }) => {
            const store = useAppStore.getState()
            if (store.mainView !== "harness" && (store.mainView !== "thread" || store.currentThreadId !== threadId)) {
              onDetails(launch.runId, currentTarget)
              return
            }
            store.openWorkflowPhaseFocusView({
              threadId, runId: launch.runId, runName: launch.name, phase: null, agents: [], overview: true,
              getPhaseHistory: () => completedCards?.get(launch.runId)?.phaseHistory,
              trigger: new WeakRef(currentTarget), openDetails: (trigger) => onDetails(launch.runId, trigger)
            })
          }}>
          <Workflow aria-hidden className="compact-leading-icon" />
          <span data-chat-search-text>工作流</span>
          {count != null && <span className="compact-target">{count} 个子代理</span>}
          <ArrowUpRight aria-hidden className="compact-chevron" />
        </button>
      </div>
    </div>
  )
}

export const WorkflowCompactCard = memo(function WorkflowCompactCard({
  threadId,
  runId,
  name,
  superseded,
  ended,
  completedCard,
  completedCards,
  archivedCard,
  callKey,
  live,
  showHistory,
  onOpen
}: {
  threadId: string
  runId: string
  name: string
  superseded?: boolean
  ended?: boolean
  archivedCard?: import("../../../../shared/workflow-card").ArchivedWorkflowCard
  completedCard?: CompletedWorkflowCard
  completedCards?: ReadonlyMap<string, CompletedWorkflowCard>
  callKey?: string
  live: boolean
  showHistory?: boolean
  onOpen: (runId: string | undefined, trigger?: HTMLButtonElement) => void
}): JSX.Element {
  const latest = useThreadStateSelector(live ? threadId : null, selectWorkflowRun)
  const liveRun = latest?.runId === runId ? latest : null
  const retained = completedCard?.callKey === callKey ? completedCard : undefined
  const run = liveRun ?? retained ?? archivedCard
  const worktreeCount = liveRun?.worktrees.length ?? retained?.worktreeCount ?? archivedCard?.worktreeCount ?? 0
  const worktreeReadError = liveRun ? liveRun.worktreeReadError : retained?.worktreeReadError
  const stopped = run?.status === "aborted"
  const status = run?.status
  const runIssue = run?.error || run?.warning
  const label = `工作流${superseded ? "已续跑" : status === "aborted" ? "已停止" : status ? statusBadge(status).label : ended ? "已结束" : ""}`
  const [cancelling, setCancelling] = useState(false)
  const [expanded, setExpanded] = useState(true)
  const openAgent = useAppStore((state) => state.openWorkflowAgentFocusView)
  const openPhase = useAppStore((state) => state.openWorkflowPhaseFocusView)
  const titleButton = useRef<HTMLButtonElement>(null)
  const phases = run?.phases
  const agents = run?.agents
  const currentPhase = run?.currentPhase ?? null
  const phasePreview = useMemo(() => phases && agents
    ? previewWorkflowPhases({ phases, agents, currentPhase }) : undefined, [phases, agents, currentPhase])
  const shownPhases = phasePreview?.groups ?? []
  const phaseRail = useRef<HTMLOListElement>(null)
  const phaseCount = shownPhases.length
  const [viewport, setViewport] = useState({ first: 0, end: 5 })
  const phasePitch = useRef(192)
  useLayoutEffect(() => {
    const rail = phaseRail.current
    if (!rail || phaseCount < 2) return
    const updateWindow = () => {
      const first = Math.min(phaseCount - 1, Math.round(rail.scrollLeft / phasePitch.current))
      const end = Math.min(phaseCount, Math.max(first + 1, Math.round((rail.scrollLeft + rail.clientWidth) / phasePitch.current)))
      setViewport(previous => previous.first === first && previous.end === end ? previous : { first, end })
    }
    const measure = () => {
      const css = getComputedStyle(rail)
      const pitch = parseFloat(css.gridAutoColumns) + parseFloat(css.columnGap)
      if (pitch > 0) phasePitch.current = pitch
      updateWindow()
    }
    measure()
    rail.addEventListener("scroll", updateWindow, { passive: true })
    const observer = new ResizeObserver(measure)
    observer.observe(rail)
    return () => {
      observer.disconnect()
      rail.removeEventListener("scroll", updateWindow)
    }
  }, [phaseCount])
  const scrollToPhase = (position: number) => {
    const rail = phaseRail.current
    if (!rail) return
    rail.scrollTo({ left: (position + 0.5) * phasePitch.current - rail.clientWidth / 2,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" })
  }
  // Leave neighbouring columns mounted so keyboard focus can scroll across a viewport boundary.
  const firstMounted = Math.max(0, Math.min(viewport.first, phaseCount - 1) - 2)
  const endMounted = Math.min(phaseCount, viewport.end + 2)
  const mountedPhases = useMemo(() => phasePreview?.groups.slice(firstMounted, endMounted)
    .map(group => ({ ...group, roster: compactWorkflowAgentRoster(group.agents) })) ?? [],
    [phasePreview, firstMounted, endMounted])
  const agentCount = run?.agents.length ?? 0
  const hasAgents = agentCount > 0
  const detailLabel = superseded ? "查看续跑后的实例详情" : "查看实例详情"
  const trackCurrentPhase = stopped || run?.status === "running"
  const openAgentStream = (agent: WorkflowAgentView, trigger: HTMLButtonElement): void => {
    openAgent({ threadId, runId, runStartedAtMs: run?.startedAtMs, agentIndex: agent.agentIndex, label: agent.label, status: agent.status,
      durationMs: agent.durationMs, error: agent.error, resultIsString: workflowResultIsString(agent), trigger: new WeakRef(trigger) })
  }
  const openPhaseRoster = (
    phase: string | null,
    agents: readonly WorkflowAgentView[],
    trigger: HTMLButtonElement,
    overview = false
  ): void => {
    const { mainView, currentThreadId } = useAppStore.getState()
    if (mainView !== "harness" && (mainView !== "thread" || currentThreadId !== threadId)) {
      onOpen(runId, trigger)
      return
    }
    openPhase({
      threadId,
      runId,
      runName: name,
      runStartedAtMs: run?.startedAtMs,
      overview,
      getPhaseHistory: () => completedCards?.get(runId)?.phaseHistory ?? retained?.phaseHistory,
      openDetails: (detailTrigger) => onOpen(runId, detailTrigger),
      phase,
      agents,
      trigger: new WeakRef(trigger),
      cardTitle: titleButton.current ? new WeakRef(titleButton.current) : undefined
    })
  }
  const openRunDetails = (trigger: HTMLButtonElement): void => {
    const phase = currentPhase ?? shownPhases[0]?.phase ?? null
    openPhaseRoster(phase, shownPhases.find(group => group.phase === phase)?.agents ?? [], trigger, true)
  }
  const currentPosition = phasePreview?.currentPosition ?? -1
  useLayoutEffect(() => {
    const rail = phaseRail.current
    const focus = useAppStore.getState().workflowAgentFocusView
    const isPhaseOpen = focus?.kind === "phase" && focus.threadId === threadId && focus.runId === runId
    if (!trackCurrentPhase || !rail || isPhaseOpen || rail.contains(document.activeElement)) return
    if (currentPosition < 0) return
    const left = currentPosition * phasePitch.current
    const right = left + phasePitch.current - 24
    if (left < rail.scrollLeft) rail.scrollLeft = left
    else if (right > rail.scrollLeft + rail.clientWidth) rail.scrollLeft = right - rail.clientWidth
  }, [currentPosition, trackCurrentPhase, threadId, runId])
  const cancel = async () => {
    setCancelling(true)
    try {
      if (!(await window.api.workflows.cancelRun(threadId, runId)))
        toast.info("该工作流已不在运行中")
    } catch {
      toast.error("取消工作流失败,请重试")
    } finally {
      setCancelling(false)
    }
  }

  return (
    <section
      aria-label={name}
      data-chat-search-ignore
      data-workflow-card-run-id={runId}
      onClick={hasAgents ? (event) => {
        if (event.target instanceof Element && event.currentTarget.contains(event.target) &&
            !event.target.closest("button, a") && window.getSelection()?.isCollapsed !== false) {
          setExpanded((value) => !value)
        }
      } : undefined}
      className={cn("@container my-2 rounded-xl border border-border bg-background-elevated text-sm", hasAgents && "cursor-pointer")}
    >
      <div className="flex flex-wrap items-center gap-2 px-3.5 py-2">
        <button
          ref={titleButton}
          type="button"
          onClick={(event) => {
            if (hasAgents) setExpanded((value) => !value)
            else openRunDetails(event.currentTarget)
          }}
          aria-expanded={hasAgents ? expanded : undefined}
          title={hasAgents ? expanded ? "收起子代理" : "展开子代理" : detailLabel}
          className="flex min-w-0 flex-1 basis-36 items-center gap-1.5 rounded px-0.5 py-0.5 text-left hover:bg-muted focus-visible:outline-foreground"
        >
          <Workflow
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground @max-[220px]:hidden"
          />
          <span className="shrink-0 font-medium">{label}</span>
          <span className="min-w-0 truncate text-foreground/80" title={name}>
            {name}
          </span>
          {!hasAgents && <Maximize2 aria-hidden className="ml-auto size-3.5 shrink-0" />}
        </button>
        <div className="ml-auto flex min-w-0 items-center justify-end gap-2 empty:hidden @max-[220px]:flex-wrap [&>button]:shrink-0">
          {phasePreview && (phasePreview.phaseCount > 0 || hasAgents) && (
            <span className="min-w-0 truncate text-sm tabular-nums text-foreground/80">
              {phasePreview.phaseCount} 个阶段 · {agentCount} 个子代理
            </span>
          )}
          {(stopped || run?.status === "error") && (
            <WorkflowResumeGuideButton runId={runId} compact />
          )}
          <button
            type="button"
            aria-label="复制 runId"
            title="复制 runId"
            onClick={() => void copyRunId(runId)}
            className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-foreground"
          >
            <Copy aria-hidden className="size-3.5" />
          </button>
          {hasAgents && (
            <button
              type="button"
              aria-label={detailLabel}
              title={detailLabel}
              onClick={(event) => openRunDetails(event.currentTarget)}
              className="grid size-7 shrink-0 place-items-center rounded text-foreground hover:bg-muted focus-visible:outline-foreground"
            >
              <Maximize2 aria-hidden className="size-3.5" />
            </button>
          )}
          {showHistory && (
            <button
              type="button"
              aria-label="运行历史"
              onClick={(event) => onOpen(undefined, event.currentTarget)}
              title="运行历史"
              className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-foreground"
            >
              <History aria-hidden className="size-3.5" />
            </button>
          )}
          {run?.status === "running" && (
            <button
              type="button"
              onClick={() => void cancel()}
              disabled={cancelling}
              className="shrink-0 rounded-md px-1.5 py-1 text-xs text-foreground hover:bg-muted focus-visible:outline-foreground disabled:opacity-50"
            >
              {cancelling ? "取消中…" : "取消"}
            </button>
          )}
        </div>
      </div>
      {run && (
        <div className="space-y-2 px-3.5 pb-3 text-xs text-foreground">
          {shownPhases.length > 0 && (
            <div className="relative">
              <ol
                ref={phaseRail}
                aria-label="工作流阶段"
                style={{ minHeight: expanded && phasePreview?.agentRows ? (30 + phasePreview.agentRows * 38) : undefined }}
                tabIndex={0}
                className="relative grid grid-flow-col auto-cols-[8rem] items-start justify-start gap-6 overflow-x-auto rounded pb-1 focus-visible:outline-foreground @min-[360px]:auto-cols-[168px]"
              >
                {mountedPhases.map(({ phase, agents, position, settled, failed, roster }) => {
                  const phaseName = phase ?? "未分阶段"
                  const current = phase !== null && phase === currentPhase
                  const lamp = compactPhaseLamps[compactPhaseStatus(run, phase, agents.length, settled, failed)]
                  const visibleAgents = expanded ? roster.pinned : []
                  return (
                    <li
                      key={`${phase}:${position}`}
                      style={{ gridColumn: position + 1 }}
                      aria-current={current && trackCurrentPhase ? "step" : undefined}
                      className="w-32 min-w-0 shrink-0 @min-[360px]:w-[168px]"
                    >
                      <div className="flex h-6 min-w-0 items-center gap-3 pl-3" title={phaseName}>
                        <span role="img" aria-label={lamp.label} title={lamp.label}
                          className={cn("size-2.5 shrink-0 rounded-full border", lamp.className)} />
                        <span className="min-w-0 truncate font-medium">{phaseName}</span>
                        {agents.length > 0 && (
                          <span className="shrink-0 tabular-nums text-foreground/80">{settled}/{agents.length}</span>
                        )}
                        {position + 1 < phaseCount && (
                          <span aria-hidden className="-mr-[30px] h-px min-w-2 flex-1 bg-border-emphasis" />
                        )}
                      </div>
                      {visibleAgents.length > 0 && (
                        <ul aria-label={`${phaseName}的子代理`} className="mt-2 space-y-1.5">
                          {visibleAgents.map((agent) => (
                            <li key={`${run.startedAtMs}:${agent.agentIndex}`}>
                              <CompactWorkflowAgentButton agent={agent} onOpen={(trigger) => openAgentStream(agent, trigger)} />
                            </li>
                          ))}
                          {agents.length > visibleAgents.length && (
                            <li>
                              <WorkflowMoreButton count={roster.rest.length} deck={roster.deck} counts={roster.counts}
                                onOpen={(trigger) => openPhaseRoster(phase, agents, trigger)} />
                            </li>
                          )}
                        </ul>
                      )}
                    </li>
                  )
                })}
                {endMounted < phaseCount && <li aria-hidden style={{ gridColumn: phaseCount }} />}
              </ol>
              {(["left", "right"] as const).map(side => {
                const left = side === "left"
                const hidden = left ? Math.min(phaseCount - 1, viewport.first) : phaseCount - viewport.end
                if (hidden < 1) return null
                const start = left ? Math.max(0, hidden - 3) : viewport.end
                const lamps = shownPhases.slice(start, left ? hidden : start + 3)
                return (
                  <div key={side} className={cn("absolute top-0 flex h-6 items-center rounded bg-background-elevated px-1",
                    left ? "left-0 flex-row-reverse" : "right-0")}>
                    {(left ? lamps.reverse() : lamps).map(group => {
                      const lamp = compactPhaseLamps[compactPhaseStatus(run, group.phase, group.agents.length, group.settled, group.failed)]
                      const label = `${group.phase ?? "未分阶段"} · ${lamp.label}`
                      return (
                        <button key={group.position} type="button" title={label}
                          aria-label={`定位阶段：${label}`}
                          onClick={event => {
                            if (event.detail === 0) phaseRail.current?.focus({ preventScroll: true })
                            scrollToPhase(group.position)
                          }}
                          className="grid h-6 w-4 place-items-center rounded focus-visible:outline-foreground">
                          <span aria-hidden className={cn("size-2.5 rounded-full border", lamp.className)} />
                        </button>
                      )
                    })}
                    {hidden > lamps.length && <span className="text-xs text-muted-foreground">+{hidden - lamps.length}</span>}
                  </div>
                )
              })}
            </div>
          )}
          {run.currentPhase && currentPosition < 0 && (
            <p className="truncate" title={run.currentPhase}>
              {run.status === "running" ? "当前阶段" : "最后阶段"} · {run.currentPhase}
            </p>
          )}
          {runIssue && (
            <p role="status" className="break-words text-foreground">{runIssue}</p>
          )}
          {worktreeReadError && (
            <p role="alert" className="break-words text-foreground">{worktreeReadError}</p>
          )}
          {worktreeCount > 0 && (
            <button
              type="button"
              onClick={(event) => onOpen(runId, event.currentTarget)}
              className="rounded hover:bg-muted focus-visible:outline-foreground"
            >
              {worktreeCount} 个交付物
            </button>
          )}
        </div>
      )}
    </section>
  )
})

export const WorkflowRunPanel = memo(WorkflowRunPanelImpl)

function WorkflowRunPanelImpl({ threadId, run, hideHistory, onOpenAgent }: WorkflowRunPanelProps): JSX.Element {
  const badge = statusBadge(run.status)
  // Recompute the phase grouping only when the run object changes (a new
  // progress event), not on unrelated re-renders. `run` is replaced wholesale by
  // the reducer on each update, so depending on it is correct and exhaustive.
  const groups = useMemo(() => groupWorkflowAgentsByPhase(run), [run])
  const runningCount = run.agents.filter((agent) => agent.status === "running").length
  const doneCount = run.agents.length - runningCount
  const visibleLogs = run.logs.slice(-MAX_VISIBLE_LOGS)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [cancelling, setCancelling] = useState(false)

  // Tool-stream capture is no longer run-level: the focus panel loads ONE agent on
  // demand (live frames if running, the persisted sidecar if finished) and releases it
  // on switch/close, so nothing is buffered here. The "</>" button just opens the focus.

  const handleCancel = async (): Promise<void> => {
    setCancelling(true)
    try {
      const cancelled = await window.api.workflows.cancelRun(threadId, run.runId)
      if (!cancelled) toast.info("该工作流已不在运行中")
    } catch (error) {
      console.warn("[WorkflowRunPanel] Cancel failed:", error)
      toast.error("取消工作流失败,请重试")
    } finally {
      setCancelling(false)
    }
  }

  return (
    <div className="mx-1 my-2 overflow-hidden rounded-xl border border-violet-200/70 bg-violet-50/40 shadow-sm dark:border-violet-500/20 dark:bg-violet-500/5">
      <div className="flex items-center gap-2 border-b border-violet-200/60 px-3 py-2 dark:border-violet-500/20">
        <span className="grid size-6 shrink-0 place-items-center rounded-lg bg-violet-500 text-white">
          {run.status === "running" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Sparkles className="size-3.5" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-xs font-semibold text-foreground">{run.name}</span>
            <span
              className={cn(
                "shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] leading-none",
                badge.className
              )}
            >
              {badge.label}
            </span>
            {run.resumed && (
              <span className="shrink-0 rounded-full border border-sky-200 bg-sky-100 px-1.5 py-0.5 text-[10px] leading-none text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300">
                续跑
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 truncate text-[10px] text-muted-foreground">
            <button
              type="button"
              onClick={() => void copyRunId(run.runId)}
              className="inline-flex items-center gap-0.5 hover:text-foreground"
              title="复制 runId"
            >
              {run.runId}
              <Copy className="size-2.5" />
            </button>
            <span>
              · 子代理 {doneCount}/{run.agents.length}
              {runningCount > 0 ? ` · ${runningCount} 个运行中` : ""}
              {run.status === "running" && <ElapsedClock startedAtMs={run.startedAtMs} />}
            </span>
          </div>
        </div>
        {!hideHistory && (
          <button
            type="button"
            onClick={() => setHistoryOpen(true)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background/80 px-1.5 py-1 text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            title="查看本线程的工作流运行历史与完整明细"
          >
            <History className="size-3" />
            运行历史
          </button>
        )}
        {run.status === "running" && (
          <button
            type="button"
            onClick={handleCancel}
            disabled={cancelling}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-red-200 bg-red-50 px-1.5 py-1 text-[10px] text-red-600 transition-colors hover:bg-red-100 disabled:opacity-50 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
            title="中止后台工作流（普通子代理可从 journal 回放；worktree 子代理续跑时会新建 worktree）"
          >
            <Square className="size-3" />
            {cancelling ? "取消中…" : "取消"}
          </button>
        )}
      </div>

      {run.status === "error" && run.error && (
        <div className="flex items-start gap-1.5 border-b border-red-200/60 bg-red-50/60 px-3 py-1.5 text-[11px] leading-5 text-red-700 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-300">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" />
          <span className="min-w-0 break-words">{run.error}</span>
        </div>
      )}

      {run.status !== "error" && run.warning && (
        <div className="flex items-start gap-1.5 border-b border-amber-200/60 bg-amber-50/60 px-3 py-1.5 text-[11px] leading-5 text-amber-800 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" />
          <span className="min-w-0 break-words">{run.warning}</span>
        </div>
      )}

      {run.worktreeReadError && (
        <div
          role="alert"
          className="border-b border-amber-200/60 bg-amber-50/60 px-3 py-1.5 text-[11px] text-amber-800 dark:bg-amber-500/10 dark:text-amber-200"
        >
          {run.worktreeReadError}
        </div>
      )}

      {run.worktrees.length > 0 && (
        <div className="space-y-1 border-b border-violet-200/60 p-2 dark:border-violet-500/20">
          <div className="px-0.5 text-[10px] font-medium text-muted-foreground">
            Worktree 交付物 ({run.worktrees.length})
          </div>
          <WorkflowWorktreeList
            key={`${threadId}:${run.runId}`}
            threadId={threadId}
            runId={run.runId}
            worktrees={run.worktrees}
            manageAllowed={run.status !== "running" && !run.worktreeReadError}
          />
        </div>
      )}

      {groups.length > 0 && (
        <div className="max-h-72 space-y-1.5 overflow-y-auto p-2">
          {groups.map((group) => (
            <PhaseGroup
              key={group.phase ?? "__none__"}
              phase={group.phase}
              agents={group.agents}
              isCurrent={run.status === "running" && group.phase === run.currentPhase}
              threadId={threadId}
              runId={run.runId}
              runStartedAtMs={run.startedAtMs}
              onOpenAgent={onOpenAgent}
            />
          ))}
        </div>
      )}

      {visibleLogs.length > 0 && (
        <div className="space-y-0.5 border-t border-violet-200/60 px-3 py-1.5 dark:border-violet-500/20">
          {visibleLogs.map((message, index) => (
            <div
              key={`${run.logs.length - visibleLogs.length + index}`}
              className="truncate text-[10px] leading-4 text-muted-foreground"
              title={message}
            >
              {message}
            </div>
          ))}
        </div>
      )}

      {run.stats && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-t border-violet-200/60 px-3 py-1.5 text-[10px] tabular-nums text-muted-foreground dark:border-violet-500/20">
          <span>共 {run.stats.agentsTotal} 个子代理</span>
          {run.stats.agentsCached > 0 && <span>缓存复用 {run.stats.agentsCached}</span>}
          {run.stats.agentsFailed > 0 && (
            <span className="text-red-500">失败 {run.stats.agentsFailed}</span>
          )}
          <span>输出 {run.stats.outputTokens.toLocaleString()} tokens</span>
          <span>{formatDuration(run.stats.durationMs)}</span>
        </div>
      )}

      {!hideHistory && (
        <WorkflowRunsDialog threadId={threadId} open={historyOpen} onOpenChange={setHistoryOpen} />
      )}
    </div>
  )
}

/**
 * Standalone "run history" entry for workflow-mode threads that have NO live run
 * panel (the finished panel is cleared on the next message). Without this, the only
 * WorkflowRunsDialog entry lives inside WorkflowRunPanel, so once the finished panel
 * is gone the user can't reach past runs even though they're still on disk. (#4)
 */
export const WorkflowHistoryButton = memo(WorkflowHistoryButtonImpl)

function WorkflowHistoryButtonImpl({
  threadId,
  onOpen
}: {
  threadId: string
  onOpen?: (trigger: HTMLButtonElement) => void
}): JSX.Element {
  const [historyOpen, setHistoryOpen] = useState(false)
  if (onOpen && historyOpen) setHistoryOpen(false)
  return (
    <div className="flex justify-end">
      <button
        type="button"
        onClick={(event) => {
          if (onOpen) onOpen(event.currentTarget)
          else setHistoryOpen(true)
        }}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background/80 px-1.5 py-1 text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        title="查看本线程的工作流运行历史与完整明细"
      >
        <History className="size-3" />
        运行历史
      </button>
      {!onOpen && (
        <WorkflowRunsDialog threadId={threadId} open={historyOpen} onOpenChange={setHistoryOpen} />
      )}
    </div>
  )
}
