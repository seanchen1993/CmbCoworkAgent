import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject
} from "react"
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  CircleSlash,
  Code2,
  Copy,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Square
} from "lucide-react"
import { toast } from "sonner"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useAppStore } from "@/lib/store"
import { cn } from "@/lib/utils"
import {
  indexWorkflowDetailPhases,
  newerWorkflowWorktree,
  toWorktreeView,
  workflowResultIsString,
  type PersistedWorkflowRunDTO,
  type WorkflowRunSummaryDTO
} from "@/lib/workflow-run-view"
import { WorkflowWorktreeList } from "./WorkflowWorktreeList"

/**
 * Runs-history management dialog — the desktop counterpart of Claude Code's
 * `/workflows` manager. Lists this thread's persisted runs; drill into one to
 * see phases → agents (full prompt/result previews, errors, tokens, duration),
 * narrator logs, the final result JSON, the exact script that ran, and the
 * resume command for failed runs. The active run can be cancelled from here.
 */

interface WorkflowRunsDialogProps {
  threadId: string
  open: boolean
  suspended?: boolean
  onOpenChange: (open: boolean) => void
  compact?: boolean
  initialRunId?: string
  liveDetails?: ReactNode
  returnFocusTarget?: HTMLElement
  fallbackFocusRef?: RefObject<HTMLElement | null>
}

const WORKFLOW_RUN_LIST_PAGE_SIZE = 50
const WORKFLOW_AGENT_DETAIL_PAGE_SIZE = 240
const WORKFLOW_PLAIN_PHASE_PAGE_SIZE = 20

function statusChip(status: string): { label: string; className: string } {
  switch (status) {
    case "running":
      return {
        label: "运行中",
        className: "bg-violet-100 text-violet-700 dark:bg-violet-500/15 dark:text-violet-300"
      }
    case "completed":
      return {
        label: "已完成",
        className: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300"
      }
    case "aborted":
      return {
        label: "已中止",
        className: "bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-200"
      }
    default:
      return {
        label: "失败",
        className: "bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300"
      }
  }
}

function formatTime(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return new Date(ms).toLocaleString()
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${Math.round(ms / 100) / 10}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

function CopyButton({ text, label, compact = false }: { text: string; label: string; compact?: boolean }): JSX.Element {
  const Icon = compact ? RotateCcw : Copy
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text)
          toast.success(`已复制${label}`)
        } catch {
          toast.error("复制失败")
        }
      }}
      className={compact
        ? "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border px-2 text-xs text-foreground hover:bg-muted focus-visible:outline-foreground"
        : "inline-flex items-center gap-0.5 text-[10px] text-muted-foreground hover:text-foreground"}
      title={`复制${label}`}
    >
      <Icon aria-hidden className={compact ? "size-3.5" : "size-2.5"} />
      {compact ? `复制${label}` : label}
    </button>
  )
}

export function WorkflowResumeGuideButton({ runId, compact }: { runId: string; compact?: boolean }): JSX.Element {
  // Passing only the run ID lets the workflow tool use the existing saved script.
  const command = `workflow 工具入参: {"resumeFromRunId": ${JSON.stringify(runId)}}`
  return <CopyButton text={command} label="续跑指引" compact={compact} />
}

function Section({
  title,
  defaultOpen = false,
  compact = false,
  children
}: {
  title: string
  defaultOpen?: boolean
  compact?: boolean
  children: JSX.Element | null
}): JSX.Element {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="rounded-lg border border-border/60">
      <button
        type="button"
        aria-expanded={compact ? open : undefined}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs font-medium text-foreground"
      >
        {open ? (
          <ChevronDown className={cn("size-3 text-muted-foreground", compact && "shrink-0")} />
        ) : (
          <ChevronRight className={cn("size-3 text-muted-foreground", compact && "shrink-0")} />
        )}
        {compact ? <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span> : title}
      </button>
      {open && <div className="px-2 pb-2">{children}</div>}
    </div>
  )
}

function AgentDetail({
  agent,
  threadId,
  runId,
  runStartedAtMs,
  onClose
}: {
  agent: PersistedWorkflowRunDTO["agents"][number]
  runStartedAtMs?: number
  threadId: string
  runId: string
  onClose: () => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const openWorkflowAgentFocusView = useAppStore((state) => state.openWorkflowAgentFocusView)
  const durationMs =
    agent.endedAt && agent.startedAt
      ? Math.max(0, Date.parse(agent.endedAt) - Date.parse(agent.startedAt))
      : 0
  return (
    <div className="rounded-md border border-border/40">
      <div className="flex items-center">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 py-1 text-left text-[11px]"
        >
          {agent.status === "running" ? (
            <Loader2 className="size-3 animate-spin text-violet-500" />
          ) : agent.status === "completed" ? (
            <Check className="size-3 text-emerald-500" />
          ) : agent.status === "cached" ? (
            <History className="size-3 text-sky-500" />
          ) : (
            <CircleSlash className="size-3 text-red-500" />
          )}
          <span className="min-w-0 flex-1 truncate text-foreground/80">{agent.label}</span>
          {durationMs > 0 && (
            <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
              {formatDuration(durationMs)}
            </span>
          )}
          {agent.outputTokens > 0 && (
            <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
              {agent.outputTokens}tk
            </span>
          )}
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90"
            )}
          />
        </button>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            openWorkflowAgentFocusView({
              threadId,
              runId,
              runStartedAtMs,
              agentIndex: agent.index,
              label: agent.label,
              status: agent.status,
              durationMs,
              resultIsString: workflowResultIsString(agent),
              error: agent.error
            })
            onClose()
          }}
          className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-violet-100/70 hover:text-violet-600 dark:hover:bg-violet-500/20 dark:hover:text-violet-300"
          title="查看该子代理的工具流"
          aria-label="查看该子代理的工具流"
        >
          <Code2 className="size-3" />
        </button>
      </div>
      {open && (
        <div className="space-y-1.5 px-2 pb-1.5">
          {agent.promptPreview && (
            <div>
              <div className="text-[10px] font-medium text-muted-foreground">指令</div>
              <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded bg-muted/60 p-1.5 text-[10px] leading-4">
                {agent.promptPreview}
              </pre>
            </div>
          )}
          {agent.resultPreview && (
            <div>
              <div className="text-[10px] font-medium text-muted-foreground">结果</div>
              <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded bg-muted/60 p-1.5 text-[10px] leading-4">
                {agent.resultPreview}
              </pre>
            </div>
          )}
          {agent.error && (
            <div>
              <div className="text-[10px] font-medium text-red-500">错误</div>
              <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded bg-red-50 p-1.5 text-[10px] leading-4 text-red-700 dark:bg-red-500/10 dark:text-red-300">
                {agent.error}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function RunDetail({
  threadId,
  runId,
  active,
  compact,
  onBack,
  onClose
}: {
  threadId: string
  runId: string
  active: boolean
  compact: boolean
  onBack: () => void
  onClose: () => void
}): JSX.Element {
  const [run, setRun] = useState<PersistedWorkflowRunDTO | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const readDetail = useRef<() => Promise<void>>(undefined)
  const [agentPageSelection, setAgentPageSelection] = useState({ runId: "", page: 0 })
  const [phasePageSelection, setPhasePageSelection] = useState({ runId: "", page: 0 })
  const runStartedAt = run ? Date.parse(run.startedAt) : NaN
  const phases = run?.phases
  const agents = run?.agents
  const phaseIndex = useMemo(
    () => compact && phases && agents ? indexWorkflowDetailPhases(phases, agents) : undefined,
    [agents, compact, phases]
  )

  // Radix can keep the closing dialog mounted while a request settles.
  useLayoutEffect(() => {
    if (!active) return
    let latestRequest = 0
    const read = async (): Promise<void> => {
      if (readDetail.current !== read) return
      const request = ++latestRequest
      const isCurrent = () => readDetail.current === read && request === latestRequest
      setLoading(true)
      setLoadError(null)
      try {
        const raw = await window.api.workflows.getRun(threadId, runId)
        if (isCurrent()) setRun(raw as PersistedWorkflowRunDTO | null)
      } catch (error) {
        if (!isCurrent()) return
        console.warn("[WorkflowRunsDialog] Failed to load run:", error)
        setLoadError("加载运行详情失败，请重试。")
        toast.error("加载运行详情失败")
      } finally {
        if (isCurrent()) setLoading(false)
      }
    }
    readDetail.current = read
    return () => { readDetail.current = undefined }
  }, [active, threadId, runId])

  useEffect(() => {
    void readDetail.current?.()
  }, [active, threadId, runId])

  // Keep an already-open history detail in sync when another window performs
  // merge/discard/cleanup. The event already contains the durable record, so
  // apply it directly instead of reloading and reconciling the whole run.
  useEffect(() => {
    return window.api.workflows.onWorkflowEvents(threadId, (payload) => {
      const envelope =
        payload && typeof payload === "object"
          ? (payload as { workflowEvent?: unknown }).workflowEvent
          : undefined
      const event =
        envelope && typeof envelope === "object"
          ? (envelope as {
              kind?: unknown
              runId?: unknown
              worktree?: unknown
              worktreeId?: unknown
            })
          : payload && typeof payload === "object"
            ? (payload as {
                kind?: unknown
                runId?: unknown
                worktree?: unknown
                worktreeId?: unknown
              })
            : undefined
      if (event?.runId !== runId) return
      if (event.kind === "worktree_update") {
        const worktree = toWorktreeView(event.worktree)
        if (!worktree) return
        setRun((current) => {
          if (!current) return current
          const worktrees = current.worktrees ?? []
          const index = worktrees.findIndex((candidate) => candidate.id === worktree.id)
          if (index < 0) return { ...current, worktrees: [...worktrees, worktree] }
          const next = [...worktrees]
          next[index] = newerWorkflowWorktree(next[index], worktree)
          return { ...current, worktrees: next }
        })
      } else if (event.kind === "worktree_remove" && typeof event.worktreeId === "string") {
        setRun((current) =>
          current
            ? {
                ...current,
                worktrees: (current.worktrees ?? []).filter(
                  (candidate) => candidate.id !== event.worktreeId
                )
              }
            : current
        )
      }
    })
  }, [runId, threadId])

  if (loading) {
    return (
      <div className="flex h-48 items-center justify-center text-muted-foreground">
        <Loader2 className="size-5 animate-spin" />
      </div>
    )
  }
  if (!run) {
    return (
      <div className="space-y-2 p-4 text-sm text-muted-foreground">
        <p role={loadError ? "alert" : undefined}>{loadError ?? "未找到该运行记录。"}</p>
        <div className="flex gap-3">
          <button type="button" onClick={onBack}>
            返回列表
          </button>
          <button type="button" onClick={() => void readDetail.current?.()}>
            重试
          </button>
        </div>
      </div>
    )
  }

  const chip = statusChip(run.status)
  const worktrees = (run.worktrees ?? []).map(toWorktreeView).filter((record) => record !== null)
  const requestedAgentPage = agentPageSelection.runId === runId ? agentPageSelection.page : 0
  const agentPageCount = Math.max(1, Math.ceil(run.agents.length / WORKFLOW_AGENT_DETAIL_PAGE_SIZE))
  const agentPage = Math.min(requestedAgentPage, agentPageCount - 1)
  const agentPageStart = agentPage * WORKFLOW_AGENT_DETAIL_PAGE_SIZE
  const agentPageEnd = Math.min(
    run.agents.length,
    agentPageStart + WORKFLOW_AGENT_DETAIL_PAGE_SIZE
  )
  const visibleAgents = run.agents.slice(agentPageStart, agentPageEnd)
  const agentsByPhase = new Map<string | null, PersistedWorkflowRunDTO["agents"]>()
  for (const agent of visibleAgents) {
    const list = agentsByPhase.get(agent.phase) ?? []
    list.push(agent)
    agentsByPhase.set(agent.phase, list)
  }
  const plainPhaseCount = phaseIndex?.plainRows.length ?? 0
  const lastPhasePage = Math.max(0, Math.ceil(plainPhaseCount / WORKFLOW_PLAIN_PHASE_PAGE_SIZE) - 1)
  const requestedPhasePage = phasePageSelection.runId === runId ? phasePageSelection.page : 0
  const phasePage = Math.min(requestedPhasePage, lastPhasePage)
  const phaseStart = phasePage * WORKFLOW_PLAIN_PHASE_PAGE_SIZE
  const phaseEnd = Math.min(phaseStart + WORKFLOW_PLAIN_PHASE_PAGE_SIZE, plainPhaseCount)
  const phaseRows = Array.from(agentsByPhase, ([phase, agents]) => ({
    phase,
    agents,
    position: phase === null ? run.phases.length : (phaseIndex?.positions.get(phase) ?? run.phases.length),
    key: phase === null ? "unassigned" : `agents:${phase}`
  }))
  if (phaseIndex) {
    for (const { phase, position } of phaseIndex.plainRows.slice(phaseStart, phaseEnd)) {
      phaseRows.push({ phase, position, agents: [], key: `phase:${position}` })
    }
    phaseRows.sort((left, right) => left.position - right.position)
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1 rounded-md border border-border px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <ArrowLeft className="size-3" />
          返回列表
        </button>
        <span className="truncate text-sm font-semibold">{run.workflowName}</span>
        <span className={cn("rounded-full px-1.5 py-0.5 text-[10px]", chip.className)}>
          {chip.label}
        </span>
        <button
          type="button"
          onClick={() => void readDetail.current?.()}
          className="ml-auto inline-flex items-center gap-1 rounded-md border border-border px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
          title="刷新"
        >
          <RefreshCw className="size-3" />
        </button>
        {run.status === "running" && (
          <button
            type="button"
            onClick={async () => {
              const refresh = readDetail.current
              const cancelled = await window.api.workflows
                .cancelRun(threadId, run.runId)
                .catch(() => false)
              if (cancelled) {
                toast.success("已请求中止")
                void refresh?.()
              } else {
                toast.info("该工作流已不在运行中")
              }
            }}
            className="inline-flex items-center gap-1 rounded-md border border-red-200 bg-red-50 px-1.5 py-1 text-[11px] text-red-600 hover:bg-red-100 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
          >
            <Square className="size-3" />
            取消
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          {run.runId}
          <CopyButton text={run.runId} label="runId" />
        </span>
        <span>开始 {formatTime(run.startedAt)}</span>
        {run.completedAt && <span>结束 {formatTime(run.completedAt)}</span>}
        <span>
          子代理 {run.agents.length} · 缓存 {run.stats.agentsCached} · 失败 {run.stats.agentsFailed}{" "}
          · 输出 {run.stats.outputTokens.toLocaleString()} tokens
        </span>
      </div>

      {run.error && (
        <pre className="whitespace-pre-wrap break-words rounded-md bg-red-50 p-2 text-[11px] leading-4 text-red-700 dark:bg-red-500/10 dark:text-red-300">
          {run.error}
        </pre>
      )}

      {run.warning && (
        <pre className="whitespace-pre-wrap break-words rounded-md bg-amber-50 p-2 text-[11px] leading-4 text-amber-800 dark:bg-amber-500/10 dark:text-amber-200">
          {run.warning}
        </pre>
      )}

      {(loadError || run.worktreeReadError) && (
        <div
          role="alert"
          className="rounded-md bg-amber-50 p-2 text-[11px] text-amber-800 dark:bg-amber-500/10 dark:text-amber-200"
        >
          {loadError ?? run.worktreeReadError}
        </div>
      )}

      {run.status !== "completed" && run.status !== "running" && (
        <div className="flex items-center gap-2 rounded-md border border-sky-200 bg-sky-50 px-2 py-1.5 text-[11px] text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-200">
          <span className="min-w-0 flex-1">
            普通子代理可从 journal 回放；worktree 子代理会在新 worktree 重跑，原交付物仍保留。
          </span>
          <WorkflowResumeGuideButton runId={run.runId} />
        </div>
      )}

      {worktrees.length > 0 && (
        <Section title={`Worktree 交付物(${worktrees.length})`} defaultOpen>
          <WorkflowWorktreeList
            key={`${threadId}:${run.runId}`}
            threadId={threadId}
            runId={run.runId}
            worktrees={worktrees}
            manageAllowed={run.status !== "running" && !loadError && !run.worktreeReadError}
            onRecordChange={(record) => {
              setRun((current) =>
                current
                  ? {
                      ...current,
                      worktrees: (current.worktrees ?? []).map((candidate) =>
                        candidate.id === record.id
                          ? newerWorkflowWorktree(candidate, record)
                          : candidate
                      )
                    }
                  : current
              )
            }}
          />
        </Section>
      )}

      {run.agents.length > WORKFLOW_AGENT_DETAIL_PAGE_SIZE && (
        <div className="flex items-center justify-center gap-2 rounded-md border border-border/60 bg-muted/20 px-2 py-1.5 text-[11px] text-muted-foreground">
          <span>
            子代理 {agentPageStart + 1}–{agentPageEnd} / {run.agents.length}
          </span>
          <button
            type="button"
            disabled={agentPage === 0}
            onClick={() =>
              setAgentPageSelection({ runId, page: Math.max(0, agentPage - 1) })
            }
            className="rounded border border-border px-2 py-0.5 disabled:cursor-not-allowed disabled:opacity-40"
          >
            前一页
          </button>
          <button
            type="button"
            disabled={agentPage + 1 >= agentPageCount}
            onClick={() =>
              setAgentPageSelection({
                runId,
                page: Math.min(agentPageCount - 1, agentPage + 1)
              })
            }
            className="rounded border border-border px-2 py-0.5 disabled:cursor-not-allowed disabled:opacity-40"
          >
            后一页
          </button>
        </div>
      )}

      {lastPhasePage > 0 && (
        <div className="flex items-center justify-center gap-2 text-[11px] text-muted-foreground">
          <span aria-live="polite" className="tabular-nums">
            其他阶段 {phaseStart + 1}–{phaseEnd} / {plainPhaseCount}
          </span>
          <button
            type="button"
            aria-label="其他阶段 上一页"
            aria-disabled={phasePage === 0}
            onClick={() => {
              if (phasePage > 0) setPhasePageSelection({ runId, page: phasePage - 1 })
            }}
            className="rounded border border-border px-2 py-0.5 aria-disabled:opacity-40"
          >
            上一页
          </button>
          <button
            type="button"
            aria-label="其他阶段 下一页"
            aria-disabled={phasePage === lastPhasePage}
            onClick={() => {
              if (phasePage < lastPhasePage) setPhasePageSelection({ runId, page: phasePage + 1 })
            }}
            className="rounded border border-border px-2 py-0.5 aria-disabled:opacity-40"
          >
            下一页
          </button>
        </div>
      )}

      <div
        role={compact && phaseRows.length ? "list" : undefined}
        aria-label={compact && phaseRows.length ? "工作流阶段" : undefined}
        className="space-y-1.5"
      >
        {phaseRows.map(({ phase, agents, key }) => {
          const row = agents.length === 0 ? (
            <div className="rounded-lg border border-border/60 px-2 py-1.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {phase}
            </div>
          ) : (
            <Section compact={compact} title={`${phase ?? "未分组"}(${agents.length})`} defaultOpen={agents.length <= 12}>
              <div className="space-y-1">
                {agents.map((agent) => (
                  <AgentDetail
                    key={agent.index}
                    agent={agent}
                    runStartedAtMs={Number.isFinite(runStartedAt) ? runStartedAt : undefined}
                    threadId={threadId}
                    runId={runId}
                    onClose={onClose}
                  />
                ))}
              </div>
            </Section>
          )
          return compact ? <div key={key} role="listitem">{row}</div> : <Fragment key={key}>{row}</Fragment>
        })}
      </div>

      {run.logs.length > 0 && (
        <Section title={`日志(${run.logs.length})`}>
          <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded bg-muted/60 p-2 text-[10px] leading-4">
            {run.logs.join("\n")}
          </pre>
        </Section>
      )}

      {run.result !== undefined && run.result !== null && (
        <Section title="最终结果" defaultOpen>
          <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded bg-muted/60 p-2 text-[10px] leading-4">
            {typeof run.result === "string" ? run.result : JSON.stringify(run.result, null, 2)}
          </pre>
        </Section>
      )}

      {run.script && (
        <Section title="编排脚本">
          <pre className="max-h-64 overflow-y-auto whitespace-pre break-words rounded bg-muted/60 p-2 text-[10px] leading-4">
            {run.script}
          </pre>
        </Section>
      )}
    </div>
  )
}

export function WorkflowRunsDialog({
  threadId,
  open,
  suspended = false,
  onOpenChange,
  compact = false,
  initialRunId,
  liveDetails,
  returnFocusTarget,
  fallbackFocusRef
}: WorkflowRunsDialogProps): JSX.Element {
  const [runs, setRuns] = useState<WorkflowRunSummaryDTO[]>([])
  const [loading, setLoading] = useState(false)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(initialRunId ?? null)
  const [currentCursor, setCurrentCursor] = useState<string | null>(null)
  const [cursorHistory, setCursorHistory] = useState<Array<string | null>>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const dialogOpen = open && !suspended
  const readRuns = useRef<(cursor: string | null) => Promise<void>>(undefined)
  const pendingCursor = useRef<string | null | undefined>(undefined)

  useLayoutEffect(() => {
    if (!dialogOpen) return
    let latestRequest = 0
    const read = async (cursor: string | null): Promise<void> => {
      if (readRuns.current !== read) return
      const request = ++latestRequest
      const isCurrent = () => readRuns.current === read && request === latestRequest
      pendingCursor.current = cursor
      setLoading(true)
      try {
        const page = await window.api.workflows.listRuns(threadId, {
          cursor,
          limit: WORKFLOW_RUN_LIST_PAGE_SIZE
        })
        if (!isCurrent()) return
        setRuns(page.runs as WorkflowRunSummaryDTO[])
        setCurrentCursor(cursor)
        setNextCursor(page.nextCursor)
      } catch (error) {
        if (!isCurrent()) return
        console.warn("[WorkflowRunsDialog] Failed to list runs:", error)
        toast.error("加载工作流历史失败")
      } finally {
        if (isCurrent()) {
          pendingCursor.current = undefined
          setLoading(false)
        }
      }
    }
    readRuns.current = read
    return () => { readRuns.current = undefined }
  }, [dialogOpen, initialRunId, threadId])

  useEffect(() => {
    pendingCursor.current = open && !initialRunId ? null : undefined
    if (open) {
      setSelectedRunId(initialRunId ?? null)
      setCursorHistory([])
      setLoading(false)
    }
  }, [open, threadId, initialRunId])

  // Suspending keeps the selected run and pagination state. Only restart an unfinished page read.
  useEffect(() => {
    const cursor = pendingCursor.current
    if (cursor !== undefined) void readRuns.current?.(cursor)
  }, [dialogOpen, open, threadId, initialRunId])

  const showHistory = () => {
    setSelectedRunId(null)
    if (initialRunId && runs.length === 0) void readRuns.current?.(null)
  }

  return (
    <Dialog open={dialogOpen} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[80vh] max-w-2xl overflow-y-auto"
        onCloseAutoFocus={(event) => {
          if (suspended) {
            event.preventDefault()
            return
          }
          const target = returnFocusTarget?.isConnected ? returnFocusTarget : fallbackFocusRef?.current
          if (target?.isConnected) {
            event.preventDefault()
            target.focus({ preventScroll: true })
          }
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <History className="size-4 text-violet-500" />
            {initialRunId && selectedRunId ? "工作流实例详情" : "工作流运行历史"}
          </DialogTitle>
        </DialogHeader>
        {selectedRunId && selectedRunId === initialRunId && liveDetails ? (
          <>
            <button
              type="button"
              onClick={showHistory}
              className="flex w-fit items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground"
            >
              <ArrowLeft aria-hidden className="size-3.5" /> 返回列表
            </button>
            {liveDetails}
          </>
        ) : selectedRunId ? (
          <RunDetail
            threadId={threadId}
            runId={selectedRunId}
            active={dialogOpen}
            compact={compact}
            onBack={showHistory}
            onClose={() => onOpenChange(false)}
          />
        ) : loading ? (
          <div className="flex h-32 items-center justify-center text-muted-foreground">
            <Loader2 className="size-5 animate-spin" />
          </div>
        ) : runs.length === 0 ? (
          <div className="p-4 text-sm text-muted-foreground">本线程还没有工作流运行记录。</div>
        ) : (
          <div className="space-y-1.5">
            {runs.map((run) => {
              const chip = statusChip(run.status)
              return (
                <button
                  key={run.runId}
                  type="button"
                  onClick={() => setSelectedRunId(run.runId)}
                  className="flex w-full items-center gap-2 rounded-lg border border-border/60 px-2.5 py-2 text-left transition-colors hover:bg-muted/50"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-xs font-medium text-foreground">
                        {run.workflowName}
                      </span>
                      <span
                        className={cn("rounded-full px-1.5 py-0.5 text-[10px]", chip.className)}
                      >
                        {chip.label}
                      </span>
                    </div>
                    <div className="truncate text-[10px] text-muted-foreground">
                      {run.runId} · {formatTime(run.startedAt)} · {run.agentCount} 个子代理 · 输出{" "}
                      {run.stats.outputTokens.toLocaleString()} tokens
                    </div>
                  </div>
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                </button>
              )
            })}
            <div className="flex items-center justify-center gap-2 pt-1.5 text-[11px] text-muted-foreground">
              <button
                type="button"
                disabled={cursorHistory.length === 0}
                onClick={() => {
                  const previousCursor = cursorHistory.at(-1) ?? null
                  setCursorHistory((history) => history.slice(0, -1))
                  void readRuns.current?.(previousCursor)
                }}
                className="rounded border border-border px-2 py-1 disabled:cursor-not-allowed disabled:opacity-40"
              >
                上一页
              </button>
              <span>本页 {runs.length} 条</span>
              <button
                type="button"
                disabled={!nextCursor}
                onClick={() => {
                  if (!nextCursor) return
                  setCursorHistory((history) => [...history, currentCursor])
                  void readRuns.current?.(nextCursor)
                }}
                className="rounded border border-border px-2 py-1 disabled:cursor-not-allowed disabled:opacity-40"
              >
                加载更多
              </button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
