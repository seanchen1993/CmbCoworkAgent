import type { BotGroupContextSelection } from "./im-channel"

export const BOT_GROUP_CREATE_EXTENSION = "bot-group-create-v1"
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
  operationId: string
  botId: string
  groupName: string
  members: ZhaohuGroupMember[]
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
