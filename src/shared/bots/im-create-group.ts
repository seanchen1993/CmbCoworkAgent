import type { BotGroupContextSelection } from "./im-channel"

export const BOT_GROUP_CREATE_EXTENSION = "bot-group-create-v1"
export const BOT_GROUP_CREATE_DIAGNOSTICS = "bot-group-create-diagnostics-v1"

export const groupCreationMessages = {
  BOT_CHANNEL_NOT_REQUESTED: "当前连接未请求 Bot 接入，请重新连接招乎。",
  BOT_CHANNEL_DISABLED: "网关未开启 Bot 接入，请联系管理员。",
  GROUP_CREATE_NOT_REQUESTED: "当前连接未请求建群，请重新连接招乎。",
  GROUP_CREATE_SERVICE_UNAVAILABLE: "网关的建群服务暂不可用，请联系管理员。",
  BOT_GROUP_CREATE_DISABLED: "网关未开启建群功能。可先在招乎建群，再选择「接入已有群」。",
  GROUP_CREATOR_OPEN_ID_MISSING: "当前账号缺少招乎身份信息，请联系管理员核对登录配置。",
  GROUP_CREATOR_IDENTITY_MISMATCH: "登录账号与当前绑定的招乎账号不一致。请核对账号绑定，或使用「接入已有群」。",
  GROUP_CREATOR_NAME_MISSING: "登录信息中缺少建群所需的姓名，请联系管理员核对账号信息。",
  GROUP_CREATE_NOT_NEGOTIATED: "当前连接未提供建群能力。请重新连接招乎，或先在招乎建群再接入。"
} as const

export type GroupCreationUnavailableReason = keyof typeof groupCreationMessages

/** Never display or log arbitrary strings from a different gateway version. */
export function groupCreationReason(value: unknown): GroupCreationUnavailableReason {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(groupCreationMessages, value)
    ? (value as GroupCreationUnavailableReason)
    : "GROUP_CREATE_NOT_NEGOTIATED"
}

export const MAX_GROUP_INVITEES = 100
export const MAX_GROUP_OPENING = 2800
export const GROUP_OPEN_ID = /^[A-Za-z0-9:_-]{1,128}$/

export interface ZhaohuGroupMember {
  openId: string
  name: string
}

export interface ZhaohuGroupCandidate extends ZhaohuGroupMember {
  employeeId?: string
  role?: string
  selected?: boolean
}

export interface BotGroupBusinessContext {
  title: string
  description?: string
  links?: string[]
}

/** Renderer only. The source identifies an entry point, never a project or file grant. */
export interface CreateZhaohuGroupOptions {
  source?: { type: "product_mode" | "harness_project"; id: string }
  groupName?: string
  suggestedBotId?: string
  defaultContextMode?: "blank" | "import" | "current"
  candidates?: ZhaohuGroupCandidate[]
  businessContext?: BotGroupBusinessContext
  /** Omit to preview a generated opening, false to skip it. */
  openingMessage?: string | false
}

/** Only confirmed recipients and content cross IPC. Omitted opening means do not send. */
export interface CreateZhaohuGroupInput {
  expectedScope: string
  /** Only project group creation pins the open project conversation. Never sent to IM. */
  expectedProjectThreadId?: string
  /** Desktop only, checked before a binding is reserved. */
  directoryScope?: string
  operationId: string
  botId: string
  groupName: string
  /** Local role labels are never sent to the group creation API. */
  members: (ZhaohuGroupMember & { businessRoles?: string[] })[]
  selection: BotGroupContextSelection
  businessContext?: BotGroupBusinessContext
  openingMessage?: string
}

export interface CreateZhaohuGroupResult {
  status: "connected" | "pending" | "failed" | "cancelled"
  operationId?: string
  botId?: string
  bindingId?: string
  conversationId?: string
  message?: string
  unavailableReason?: GroupCreationUnavailableReason
}

export function defaultZhaohuOpening(
  botName: string,
  topic: string,
  sourceType?: "product_mode" | "harness_project"
): string {
  const subject = topic.trim()
  const suffix =
    sourceType === "product_mode" ? "需求" : sourceType === "harness_project" ? "项目" : ""
  const purpose = subject ? `本群用于协作推进「${subject}」${suffix}。` : "欢迎大家在群里一起协作。"
  return `大家好，我是${botName.trim()} 👋\n\n${purpose}\n\n可以直接 @我，协助大家分析需求、梳理待办、跟进研发进度。`
}
