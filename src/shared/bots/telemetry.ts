/** Versioned Bot properties; never include prompts, Bot/group names, paths or model output.
 * The envelope reuses the existing account/organization metadata of operational events. */
export const BOT_METRICS_VERSION = 1
/** Append-only Bot activity. Project counts come from the current project snapshots. */
export const BOT_OVERVIEW_EVENTS = {
  created: "bot.created",
  started: "bot.run.started",
  ended: "bot.run.ended",
  workCreated: "bot.work.created",
  workCompleted: "bot.work.completed",
  workReopened: "bot.work.reopened",
  connected: "bot.im.connected",
  revoked: "bot.im.revoked",
  attachmentSent: "bot.attachment.sent"
} as const
export const BOT_EVENTS = {
  ...BOT_OVERVIEW_EVENTS,
  bindingChanged: "bot.binding.changed"
} as const
export const BOT_CHANNELS = {
  app_private: "App 私聊",
  app_group: "App 群聊",
  zhaohu_private: "招乎私聊",
  zhaohu_group: "招乎群聊"
} as const
export const BOT_RUN_KINDS = {
  chat: "对话处理",
  work: "独立任务",
  schedule: "例行任务",
  collaboration: "Bot 协作",
  notification: "后台汇报",
  introduction: "首次招呼"
} as const

export interface BotTraceAttribution {
  botId: string
  /** One host dispatch, shared by its physical model turns and child agents. */
  botTaskId: string
  botWorkId?: string
  botParentTaskId?: string
  botChannel: keyof typeof BOT_CHANNELS | "simulation"
  botRunKind: keyof typeof BOT_RUN_KINDS
  botControlMode: "automatic" | "takeover"
}

export const BOT_TRACE_FIELDS = [
  "botId", "botTaskId", "botWorkId", "botParentTaskId", "botChannel", "botRunKind", "botControlMode"
] as const satisfies readonly (keyof BotTraceAttribution)[]

export interface BotOverviewData {
  source: "es" | "mock"
  hasData: boolean
  activeBots: number
  activeOwners: number
  createdBots: number
  /** First binding in the selected period and current bindings, respectively.
   * Null when no visible project has reported its binding state yet. */
  newProjectBindings: number | null
  boundProjects: number | null
  unknownProjectBindings: number
  started: number
  completed: number
  failed: number
  cancelled: number
  superseded: number
  successRate: number | null
  avgDurationMs: number | null
  worksCreated: number
  worksCompleted: number
  worksReopened: number
  connected: number
  revoked: number
  /** Individual files/images confirmed sent by Zhaohu; not local cards or accepted uploads. */
  attachmentsSent: number
  channels: { key: keyof typeof BOT_CHANNELS; count: number }[]
  runKinds: { key: keyof typeof BOT_RUN_KINDS; count: number }[]
}

export interface BotActiveUsersPage {
  items: {
    sapId: string
    userName?: string
    organization?: string
    activeBots: number
    /** Successful Zhaohu group binding events observed during the selected period. */
    zhaohuGroupBindings: number
    assignedWorks: number
    chatRuns: number
    lastActiveAt?: string
  }[]
  nextCursor: string | null
}
