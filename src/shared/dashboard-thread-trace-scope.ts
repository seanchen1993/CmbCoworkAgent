import type { BotTraceAttribution } from "./bots/telemetry"
import type { StageBucket } from "./harness-stage-bucket"

export type DashboardTraceTriggerScope = "active" | "all" | "bot"
export type DashboardTraceCursor = [string | number, string]
export const BOT_THREAD_PREVIEW_TURNS = 5
export const threadCategoryLabels = {
  ordinary: "普通对话",
  project: "项目对话",
  bot: "Bot 对话"
} as const
export type ThreadCategory = keyof typeof threadCategoryLabels
export interface UserThreadCategories {
  counts: Record<ThreadCategory, number>
  byThread: Record<string, ThreadCategory>
}

export interface DashboardThreadPageRequest {
  after?: DashboardTraceCursor
  content?: "summary"
}

export interface DashboardThreadTraceScope {
  traceId?: string
  sapId?: string
  skill?: string
  scope?: "platform" | "project"
  projectId?: string
  range?: { from: string; to: string }
  featureSlug?: string
  nodeName?: string
  nodeStatus?: string
  stageBucket?: StageBucket
  triggerScope?: DashboardTraceTriggerScope
}

export interface DashboardBotTraceTurn extends BotTraceAttribution {
  traceId: string
  threadId: string
  startedAt: string
  isSubagent: boolean
  outcome?: string
}

export interface DashboardBotTracePage {
  anchor: DashboardBotTraceTurn
  turns: DashboardBotTraceTurn[]
  nextCursor?: DashboardTraceCursor
}
