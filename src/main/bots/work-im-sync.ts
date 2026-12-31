import { createHash } from "node:crypto"
import type { BotBoardWorkItem } from "../../shared/bots/work"
import { botImReplyText } from "../services/im/bot-reply-text"

export const WORK_IM_MILESTONES = {
  blocked: "已阻塞",
  in_review: "待验收",
  done: "已完成",
  cancelled: "已取消"
}

export type WorkImMilestone = keyof typeof WORK_IM_MILESTONES

export function workImMilestoneText(work: BotBoardWorkItem, milestone: WorkImMilestone, projectName?: string): string {
  const summary = milestone === "blocked"
    ? [work.blockedInfo?.reason, work.blockedInfo?.actionHint].filter(Boolean).join("\n")
    : milestone === "in_review"
      ? [work.reviewInfo?.summary ?? work.lastCheck?.summary, "请在桌面任务看板验收。"].filter(Boolean).join("\n")
      : milestone === "done"
        ? work.lastCheck?.summary ?? work.resultConclusion?.summary ?? ""
        : ""
  const headline = `${projectName ? `[${projectName}] ` : ""}[${work.taskKey}] ${work.title} · ${WORK_IM_MILESTONES[milestone]}`
  return botImReplyText([headline, summary.slice(0, 600)].filter(Boolean).join("\n"), undefined,
    work.workspace?.path ? [work.workspace.path] : [])
}

export function workImPushId(dedupeKey: string): string {
  return "work-im-" + createHash("sha256").update(dedupeKey).digest("hex")
}

export interface WorkImPush {
  deliveryOrder: number
  id: string
  workId: string
  spaceId: string
  botId: string
  bindingId: string
  text: string
}
