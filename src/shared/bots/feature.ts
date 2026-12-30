import type { BotWorkFeatureSnapshot } from "./work"

export function featureStartBlockedReason(
  snapshot: BotWorkFeatureSnapshot,
  schedule?: { status: string; scheduledAt: string } | null
): string | undefined {
  if (snapshot.featureStatus === "archived") return "该特性已归档"
  if (snapshot.featureStatus === "done") return "该特性已完成"
  if (schedule?.status === "pending" || schedule?.status === "starting")
    return `已预约托管，启动时间为 ${schedule.scheduledAt}（北京时间）`
  if (snapshot.attentions.some(item => item.kind !== "failed")) return "请先处理该特性的人工待办"
  if (snapshot.managedRun?.status === "running") return "该特性已在托管中"
  if (snapshot.sessionRunning || snapshot.sessions?.some(s => ["running", "question", "approval", "decision"].includes(s.phase)))
    return "已有运行中的会话或待汇总结果"
  if (snapshot.sessions?.some(s => s.phase === "unavailable" || s.phase === "unknown"))
    return "部分会话状态无法核实"
  return undefined
}

export interface BotFeatureSession {
  threadId: string
  title: string
  workspacePath?: string
  phase:
    | "idle"
    | "running"
    | "question"
    | "approval"
    | "decision"
    | "interrupted"
    | "failed"
    | "unavailable"
    | "unknown"
  /** Live child execution/result-delivery detail; never inferred from transcript text. */
  activity?: string
  questions?: string[]
  nodeId?: string
  updatedAt?: number
  stageName?: string
}

export interface BotProjectChoice { id: string; name: string; projectCode?: string }
export interface BotFeatureClient {
  projects(botId: string, groupId?: string, forGroupSetup?: boolean, summaryIds?: string[]): Promise<BotProjectChoice[]>
}
