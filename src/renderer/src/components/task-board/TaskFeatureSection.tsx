import { useState } from "react"
import { ArrowUpRight, CheckCircle2, Circle, CircleCheck, Plus } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { botErrorMessage } from "@/lib/bot-error-message"
import { useAppStore } from "@/lib/store"
import { cn } from "@/lib/utils"
import type {
  BotWorkBoardStatus,
  BotWorkFeatureAttention,
  BotWorkFeatureSnapshot
} from "../../../../shared/bots/work"
import { MANAGED_RUN_STATUS_LABELS } from "../../../../shared/harness-board-types"
import { FEATURE_SESSION_PHASE_LABELS, NEW_FEATURE_SESSION_TARGET } from "./board-actions"
import { formatBoardTime } from "./board-format"

const featureLabels = { todo: "未开始", in_progress: "进行中", done: "已完成", error: "异常", archived: "已归档" }
const redundantStageStatusByBoard: Partial<Record<BotWorkBoardStatus, ReadonlySet<string>>> = {
  todo: new Set(["未开始"]),
  in_progress: new Set(["进行中"]),
  done: new Set(["已完成"])
}

export async function decideFeatureHumanGate(
  notificationId: string,
  action: "approve" | "reject"
): Promise<void> {
  const decide = typeof window !== "undefined" ? window.api?.appNotifications?.decide : undefined
  if (!decide) throw new Error("当前环境暂不支持在看板处理特性门禁。")
  const result = await decide({ notificationId, action })
  if (!result.applied) throw new Error("门禁状态已变化，请刷新后重试")
}

export function FeatureBadges({
  snapshot,
  boardStatus,
  hideStageName = false
}: {
  snapshot: BotWorkFeatureSnapshot
  boardStatus?: BotWorkBoardStatus
  hideStageName?: boolean
}) {
  const featureStatusLabel = snapshot.featureStatus ? featureLabels[snapshot.featureStatus] : undefined
  const rawStatus = snapshot.featureStatus === "done"
    ? featureStatusLabel
    : snapshot.stageStatus || featureStatusLabel
  const status = rawStatus && (!boardStatus || !redundantStageStatusByBoard[boardStatus]?.has(rawStatus))
    ? rawStatus
    : undefined
  const stageName = hideStageName ? undefined : snapshot.stageName || undefined
  const stage = [stageName, status].filter(Boolean).join(" · ")
  const attentions = [...new Map(snapshot.attentions.map(attention => [attention.kind, attention])).values()]
  if (!stage && !attentions.length) return null
  return <span aria-label="特性状态" className="mt-2 flex flex-wrap gap-1">
    {stage && <Badge variant="outline" className="max-w-full truncate normal-case">{stage}</Badge>}
    {attentions.map(({ kind, label }) => <Badge key={kind} variant={kind === "failed" ? "destructive" : "outline"}
      className={kind === "failed" ? undefined : "border-status-warning/40 text-status-warning"}>{label}</Badge>)}
  </span>
}

export function openBoardFeature(projectId: string, slug: string, threadId?: string) {
  useAppStore.getState().setShowHarnessBoardView(true)
  useAppStore.setState({ botFeatureDestination: { projectId, slug, threadId } })
}

export function FeatureStatusLine({ snapshot, boardStatus }: {
  snapshot: BotWorkFeatureSnapshot
  boardStatus: BotWorkBoardStatus
}) {
  const managed = snapshot.managedRun?.status
  const status = snapshot.featureStatus && featureLabels[snapshot.featureStatus]
  const labels = new Set([snapshot.stageName, snapshot.stageStatus, status])
  for (const label of redundantStageStatusByBoard[boardStatus] ?? []) labels.delete(label)
  if (managed && !(managed === "failed" && snapshot.attentions.some(item => item.kind === "failed")))
    labels.add(managed === "cancelled" ? "托管已停止" : MANAGED_RUN_STATUS_LABELS[managed])
  const line = [...labels].filter(Boolean).join(" · ")
  return line ? <p className="text-xs text-muted-foreground">{line}</p> : null
}

export function TaskFeatureSection({
  snapshot,
  error,
  refresh,
  onChanged,
  selectedTargetThreadId,
  onSelectTargetThread,
  handledAttentionKinds,
  handledNotificationIds
}: {
  snapshot: BotWorkFeatureSnapshot
  error?: string
  refresh(): void
  onChanged(): void
  selectedTargetThreadId?: string
  onSelectTargetThread?(threadId: string): void
  handledAttentionKinds: ReadonlySet<BotWorkFeatureAttention["kind"]>
  handledNotificationIds: ReadonlySet<string>
}) {
  const [deciding, setDeciding] = useState<{ notificationId: string; action: "approve" | "reject" } | null>(null)
  const [gateError, setGateError] = useState("")
  const open = (threadId?: string) => openBoardFeature(snapshot.projectId, snapshot.slug, threadId)
  const decideGate = async (notificationId: string, action: "approve" | "reject") => {
    if (deciding) return
    setDeciding({ notificationId, action })
    setGateError("")
    try {
      await decideFeatureHumanGate(notificationId, action)
      refresh()
      onChanged()
    } catch (cause) {
      setGateError(botErrorMessage(cause, "门禁操作未完成，请重试。"))
    } finally {
      setDeciding(null)
    }
  }

  const visibleAttentions = snapshot.attentions.filter(attention => {
    if (handledAttentionKinds.has(attention.kind)) return false
    if (attention.notificationId && handledNotificationIds.has(attention.notificationId)) return false
    return true
  })
  const sessions = snapshot.sessions ?? []
  const managedRunning = snapshot.managedRun?.status === "running"
  const managedThreadId = snapshot.managedRun?.currentThreadId
  const newSelected = selectedTargetThreadId === NEW_FEATURE_SESSION_TARGET

  return (
    <section aria-label="项目会话" className="space-y-2">
      {visibleAttentions.map(({ kind, label, detail, threadId, notificationId }, index) => {
        const canDecideGate = kind === "human_gate" && Boolean(notificationId)
        const busyThisGate = Boolean(notificationId && deciding?.notificationId === notificationId)
        return (
          <div
            key={notificationId ?? `${kind}-${threadId}-${index}`}
            className="flex flex-wrap items-start gap-2 rounded-lg border border-status-warning/30 bg-status-warning/5 p-2.5"
          >
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{label}</p>
              {detail && <p className="break-words text-xs text-muted-foreground">{detail}</p>}
            </div>
            {canDecideGate && notificationId ? (
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  className="h-7 rounded-lg px-2.5 text-xs"
                  disabled={deciding !== null}
                  onClick={() => void decideGate(notificationId, "approve")}
                >
                  <CheckCircle2 className="size-3.5" aria-hidden="true" />
                  {busyThisGate && deciding?.action === "approve" ? "正在通过…" : "通过门禁"}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 rounded-lg px-2.5 text-xs"
                  disabled={deciding !== null}
                  onClick={() => void decideGate(notificationId, "reject")}
                >
                  {busyThisGate && deciding?.action === "reject" ? "正在驳回…" : "驳回"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-muted-foreground"
                  disabled={deciding !== null}
                  onClick={() => open(threadId)}
                >
                  查看特性
                </Button>
              </div>
            ) : (
              <Button variant="ghost" size="sm" onClick={() => open(threadId)}>
                前往处理
              </Button>
            )}
          </div>
        )
      })}
      {gateError && <p role="alert" className="text-xs text-destructive">{gateError}</p>}
      <div className="flex items-center gap-1.5 text-xs font-medium">
        项目会话
        {!!sessions.length && (
          <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
            {sessions.length}
          </span>
        )}
        {onSelectTargetThread && !managedRunning && sessions.length > 0 && (
          <Button
            type="button"
            variant={newSelected ? "secondary" : "ghost"}
            size="sm"
            className="ml-auto h-7 gap-1 rounded-lg px-2 text-xs"
            aria-pressed={newSelected}
            title="选择新建当前阶段会话"
            onClick={() => onSelectTargetThread(NEW_FEATURE_SESSION_TARGET)}
          >
            {newSelected ? <CircleCheck className="size-3.5" /> : <Plus className="size-3.5" />}
            新建会话
          </Button>
        )}
      </div>
      {!sessions.length && !error && (
        <p className="py-4 text-center text-xs text-muted-foreground">
          {snapshot.sessions ? "暂无项目会话" : "正在读取项目会话…"}
        </p>
      )}
      <ul className="space-y-1">
        {sessions.map(session => {
          const selected = selectedTargetThreadId === session.threadId
          const unavailable = session.phase === "unavailable"
          const locked = managedRunning && session.threadId !== managedThreadId
          const title = session.title.replace(/^auto[\w-]+[·・]\s*/i, "") || session.title
          const lastManaged = !managedRunning && managedThreadId === session.threadId
          return (
            <li key={session.threadId} className={cn(
              "flex items-center gap-1 rounded-lg pr-1.5 transition-colors",
              selected ? "bg-muted" : "hover:bg-muted/60"
            )}>
              <button
                type="button"
                aria-pressed={selected}
                disabled={!onSelectTargetThread || unavailable || managedRunning}
                title={locked ? "托管运行中不可切换会话" : session.title}
                onClick={() => onSelectTargetThread?.(session.threadId)}
                className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left disabled:cursor-default"
              >
                {selected
                  ? <CircleCheck className="size-4 shrink-0" aria-hidden="true" />
                  : <Circle className="size-4 shrink-0 text-muted-foreground/50" aria-hidden="true" />}
                <span className="min-w-0">
                  <span className={cn("block truncate text-sm font-medium", unavailable && "text-muted-foreground")}>{title}</span>
                  <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                    {FEATURE_SESSION_PHASE_LABELS[session.phase]}
                    {lastManaged && " · 上次托管"}
                    {session.updatedAt != null && ` · ${formatBoardTime(session.updatedAt).slice(5, 16)}`}
                  </span>
                </span>
              </button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7 shrink-0 rounded-lg text-muted-foreground"
                disabled={unavailable}
                aria-label={`打开项目会话：${title}`}
                title="打开项目会话"
                onClick={() => open(session.threadId)}
              >
                <ArrowUpRight className="size-4" aria-hidden="true" />
              </Button>
            </li>
          )
        })}
      </ul>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error} <Button variant="ghost" size="sm" onClick={refresh}>重试</Button>
        </p>
      )}
    </section>
  )
}
