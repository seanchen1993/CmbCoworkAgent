import { useMemo, useState } from "react"
import { ArrowUpRight, CheckCircle2, ChevronDown, ChevronUp, SendHorizontal } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { botErrorMessage } from "@/lib/bot-error-message"
import { useAppStore } from "@/lib/store"
import { cn } from "@/lib/utils"
import type { BotClient } from "../../../../shared/bots/contracts"
import type {
  BotBoardWorkItem,
  BotWorkBoardStatus,
  BotWorkFeatureAttention,
  BotWorkFeatureSnapshot
} from "../../../../shared/bots/work"
import { MANAGED_RUN_STATUS_LABELS } from "../../../../shared/harness-board-types"
import { FEATURE_SESSION_PHASE_LABELS, mergeFeatureSnapshot } from "./board-actions"
import { useBoardRead } from "./use-task-board"

const featureLabels = { todo: "未开始", in_progress: "进行中", done: "已完成", error: "异常", archived: "已归档" }
const redundantStageStatusByBoard: Partial<Record<BotWorkBoardStatus, ReadonlySet<string>>> = {
  todo: new Set(["未开始"]),
  in_progress: new Set(["进行中"]),
  done: new Set(["已完成"])
}
export const FEATURE_SESSIONS_VISIBLE_LIMIT = 3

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

export function TaskFeatureSection({
  client,
  work,
  onChanged,
  featureDetail,
  featureDetailError,
  onRefreshFeatureDetail,
  selectedTargetThreadId,
  onSelectTargetThread,
  handledAttentionKinds,
  handledNotificationIds
}: {
  client: BotClient
  work: BotBoardWorkItem
  onChanged?(): void
  featureDetail?: BotWorkFeatureSnapshot | null
  featureDetailError?: string
  onRefreshFeatureDetail?(): void
  selectedTargetThreadId?: string
  onSelectTargetThread?(threadId: string): void
  handledAttentionKinds?: ReadonlySet<BotWorkFeatureAttention["kind"]>
  handledNotificationIds?: ReadonlySet<string>
}) {
  const controlled = onRefreshFeatureDetail !== undefined
  const read = useMemo(
    () => (!controlled && client.board ? () => client.board!.getFeatureDetail(work.id) : null),
    [controlled, client, work.id]
  )
  const localRead = useBoardRead(client, read, "无法读取特性详情。")
  const value = controlled ? featureDetail : localRead.value
  const error = controlled ? featureDetailError : localRead.error
  const refresh = controlled ? onRefreshFeatureDetail : localRead.refresh

  const [deciding, setDeciding] = useState<{ notificationId: string; action: "approve" | "reject" } | null>(null)
  const [gateError, setGateError] = useState("")
  const [sessionsExpanded, setSessionsExpanded] = useState(false)
  const { projectId, featureSlug } = work
  if (!projectId || !featureSlug) return null
  const snapshot = mergeFeatureSnapshot(work, value) ?? {
    projectId,
    slug: featureSlug,
    attentions: [],
    updatedAt: 0
  }
  const open = (threadId?: string) => openBoardFeature(projectId, featureSlug, threadId)
  const decideGate = async (notificationId: string, action: "approve" | "reject") => {
    if (deciding) return
    setDeciding({ notificationId, action })
    setGateError("")
    try {
      await decideFeatureHumanGate(notificationId, action)
      refresh()
      onChanged?.()
    } catch (cause) {
      setGateError(botErrorMessage(cause, "门禁操作未完成，请重试。"))
    } finally {
      setDeciding(null)
    }
  }

  const visibleAttentions = snapshot.attentions.filter(attention => {
    if (handledAttentionKinds?.has(attention.kind)) return false
    if (attention.notificationId && handledNotificationIds?.has(attention.notificationId)) return false
    return true
  })
  const sessions = snapshot.sessions ?? []
  const hiddenSessionCount = Math.max(0, sessions.length - FEATURE_SESSIONS_VISIBLE_LIMIT)
  const visibleSessions = sessionsExpanded ? sessions : sessions.slice(0, FEATURE_SESSIONS_VISIBLE_LIMIT)
  const managedRunning = snapshot.managedRun?.status === "running"
  const managedThreadId = snapshot.managedRun?.currentThreadId

  return (
    <section aria-label="关联特性" className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="flex-1 text-sm font-semibold">关联特性</h3>
        <Button variant="outline" size="sm" onClick={() => open()}>
          <ArrowUpRight className="size-4" />
          在项目模式中打开
        </Button>
      </div>
      <p className="break-words text-sm">
        {snapshot.title && <span className="mr-2 font-medium">{snapshot.title}</span>}
        <span className="text-muted-foreground">{featureSlug}</span>
      </p>
      {snapshot.stageName && (
        <p className="text-sm">
          当前阶段　{snapshot.stageName}
          {snapshot.stageStatus ? ` · ${snapshot.stageStatus}` : ""}
        </p>
      )}
      {snapshot.featureStatus && <p className="text-sm">特性进度　{featureLabels[snapshot.featureStatus]}</p>}
      {snapshot.managedRun && (
        <p className="text-sm">托管状态　{MANAGED_RUN_STATUS_LABELS[snapshot.managedRun.status]}</p>
      )}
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
      {!!sessions.length && (
        <div className="space-y-1">
          <ul className="space-y-0.5" aria-label="项目会话">
            {visibleSessions.map(session => {
              const isSelectedTarget = selectedTargetThreadId === session.threadId
              const unavailable = session.phase === "unavailable"
              const lockSwitch = managedRunning && session.threadId !== managedThreadId
              return (
                <li
                  key={session.threadId}
                  className={cn(
                    "group flex items-center gap-1 rounded-lg px-2 py-1 transition-colors hover:bg-muted/60",
                    isSelectedTarget && "bg-primary/5"
                  )}
                >
                  <button
                    type="button"
                    disabled={unavailable}
                    onClick={() => open(session.threadId)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span className="min-w-0 truncate font-medium text-foreground">{session.title}</span>
                    {session.stageName && (
                      <span className="max-w-28 shrink-0 truncate text-[11px] text-muted-foreground">
                        · {session.stageName}
                      </span>
                    )}
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      · {FEATURE_SESSION_PHASE_LABELS[session.phase]}
                    </span>
                  </button>
                  {onSelectTargetThread && (
                    <button
                      type="button"
                      disabled={unavailable || lockSwitch}
                      data-selected-target={isSelectedTarget ? "true" : undefined}
                      aria-label={`发消息到此会话：${session.title}`}
                      title={
                        lockSwitch
                          ? "托管运行中不可切换会话"
                          : isSelectedTarget
                            ? "当前发送目标"
                            : "发消息到此会话"
                      }
                      onClick={() => onSelectTargetThread(session.threadId)}
                      className={cn(
                        "inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-opacity disabled:cursor-not-allowed disabled:opacity-35",
                        isSelectedTarget
                          ? "bg-primary/12 text-primary opacity-100"
                          : "text-muted-foreground opacity-0 hover:bg-background hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                      )}
                    >
                      <SendHorizontal className="size-3.5" aria-hidden="true" />
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
          {hiddenSessionCount > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 gap-1 px-2 text-xs text-muted-foreground"
              aria-expanded={sessionsExpanded}
              onClick={() => setSessionsExpanded(value => !value)}
            >
              {sessionsExpanded ? (
                <>
                  <ChevronUp className="size-3.5" aria-hidden="true" />
                  收起
                </>
              ) : (
                <>
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                  展开其余 {hiddenSessionCount} 条会话
                </>
              )}
            </Button>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error} <Button variant="ghost" size="sm" onClick={refresh}>重试</Button>
        </p>
      )}
    </section>
  )
}
