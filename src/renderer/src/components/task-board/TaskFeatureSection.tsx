import { useMemo } from "react"
import { ArrowUpRight } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useAppStore } from "@/lib/store"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotBoardWorkItem, BotWorkFeatureSnapshot } from "../../../../shared/bots/work"
import { MANAGED_RUN_STATUS_LABELS } from "../../../../shared/harness-board-types"
import { useBoardRead } from "./use-task-board"

const featureLabels = { todo: "未开始", in_progress: "进行中", done: "已完成", error: "异常", archived: "已归档" }
const sessionLabels = { idle: "空闲", running: "执行中", question: "待回答", approval: "待审批", decision: "待项目确认",
  interrupted: "已中断", failed: "执行失败", unavailable: "不可用", unknown: "状态暂不可用" }

export function FeatureBadges({ snapshot }: { snapshot: BotWorkFeatureSnapshot }) {
  const status = snapshot.featureStatus && featureLabels[snapshot.featureStatus]
  const stage = snapshot.stageName ? [snapshot.stageName, snapshot.featureStatus === "done" ? status : snapshot.stageStatus || status].filter(Boolean).join(" · ") : status
  const attentions = [...new Map(snapshot.attentions.map(attention => [attention.kind, attention])).values()]
  if (!stage && !attentions.length) return null
  return <span aria-label="特性状态" className="mt-2 flex flex-wrap gap-1">
    {stage && <Badge variant="outline" className="max-w-full truncate">{stage}</Badge>}
    {attentions.map(({ kind, label }) => <Badge key={kind} variant={kind === "failed" ? "destructive" : "outline"}
      className={kind === "failed" ? undefined : "border-status-warning/40 text-status-warning"}>{label}</Badge>)}
  </span>
}

export function openBoardFeature(projectId: string, slug: string, threadId?: string) {
  useAppStore.getState().setShowHarnessBoardView(true)
  useAppStore.setState({ botFeatureDestination: { projectId, slug, threadId } })
}

export function TaskFeatureSection({ client, work }: { client: BotClient; work: BotBoardWorkItem }) {
  const read = useMemo(() => client.board ? () => client.board!.getFeatureDetail(work.id) : null, [client, work.id])
  const { value, error, refresh } = useBoardRead(client, read, "无法读取特性详情。")
  const { projectId, featureSlug } = work
  if (!projectId || !featureSlug) return null
  const projected = work.featureSnapshot
  const current = projected && (!value || projected.updatedAt >= value.updatedAt) ? projected : value
  const snapshot = { ...current, title: value?.title ?? current?.title, sessions: value?.sessions }
  const open = (threadId?: string) => openBoardFeature(projectId, featureSlug, threadId)
  return <section aria-label="关联特性" className="space-y-3 border-t border-border pt-4">
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="flex-1 text-sm font-semibold">关联特性</h3>
      <Button variant="outline" size="sm" onClick={() => open()}><ArrowUpRight className="size-4" />在项目模式中打开</Button>
    </div>
    <p className="break-words text-sm">{snapshot.title && <span className="mr-2 font-medium">{snapshot.title}</span>}
      <span className="text-muted-foreground">{featureSlug}</span></p>
    {snapshot.stageName && <p className="text-sm">当前阶段　{snapshot.stageName}{snapshot.stageStatus ? ` · ${snapshot.stageStatus}` : ""}</p>}
    {snapshot.featureStatus && <p className="text-sm">特性进度　{featureLabels[snapshot.featureStatus]}</p>}
    {snapshot.managedRun && <p className="text-sm">托管状态　{MANAGED_RUN_STATUS_LABELS[snapshot.managedRun.status]}</p>}
    {snapshot.attentions?.map(({ kind, label, detail, threadId, notificationId }, index) => (
      <div key={notificationId ?? `${kind}-${threadId}-${index}`} className="flex items-start gap-2 rounded-md border border-status-warning/30 p-2">
        <div className="min-w-0 flex-1"><p className="text-sm font-medium">{label}</p>
          {detail && <p className="break-words text-xs text-muted-foreground">{detail}</p>}</div>
        <Button variant="ghost" size="sm" onClick={() => open(threadId)}>前往处理</Button>
      </div>
    ))}
    {!!snapshot.sessions?.length && <ul className="space-y-1" aria-label="项目会话">
      {snapshot.sessions.map(session => <li key={session.threadId}>
        <Button variant="ghost" size="sm" className="max-w-full" disabled={session.phase === "unavailable"}
          onClick={() => open(session.threadId)}><span className="truncate">{session.title}</span> · {sessionLabels[session.phase]}</Button>
      </li>)}
    </ul>}
    {error && <p role="alert" className="text-sm text-destructive">{error} <Button variant="ghost" size="sm" onClick={refresh}>重试</Button></p>}
  </section>
}
