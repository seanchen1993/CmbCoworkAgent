/** Scoped to one active Zhaohu binding. A name is display text, never a destination. */
export const BOT_GROUP_MENTIONS_EXTENSION = "bot-group-mentions-v1"
export const MAX_GROUP_MENTIONS = 10
export const MAX_MENTION_TEXT = 240

/** Public text for an explicit Bot mention. Member references remain the only routing input. */
export interface BotGroupMention {
  mentionMemberRefs: string[]
  mentionText?: string
}
export const IM_GROUP_MENTIONS_UNAVAILABLE = "当前网关未启用招乎群成员 @ 功能，请升级或联系管理员。"
export const DEFAULT_BUSINESS_ROLES = ["产品", "开发", "测试", "设计", "项目经理"] as const
export const MAX_BUSINESS_ROLES = 8
export const MAX_BUSINESS_ROLE_LENGTH = 20

export function validBusinessRole(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.trim().length <= MAX_BUSINESS_ROLE_LENGTH &&
    !/[\p{Cc}\p{Cf}<>]/u.test(value)
}

export interface BotImSpeaker {
  kind: "member" | "app"
  name: string
  memberRef?: string
  /** Snapshot for the message. The editor always uses the current businessRoles. */
  messageRoles?: string[]
  nickname?: string
  businessRoles?: string[]
}
export interface BotImGroupMember {
  /** Local labels only; never supplied by the gateway or used as permissions. */
  businessRoles?: string[]
  memberRef: string
  name: string
  nickname?: string
  role: "owner" | "admin" | "member"
}
export interface BotImGroupMemberPage {
  availableRoles?: string[]
  members: BotImGroupMember[]
  hasMore: boolean
}

export function isMemberRef(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
}

export function validMentionRefs(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_GROUP_MENTIONS &&
    value.every(isMemberRef) && new Set(value).size === value.length
}

export function readGroupMemberPage(data: Record<string, unknown>): BotImGroupMemberPage {
  const invalid = () => new Error("招乎群成员查询返回格式无效")
  if (data.schemaVersion !== 1 || !Array.isArray(data.members) || data.members.length > 20 ||
      typeof data.hasMore !== "boolean" || (data.hasMore && !data.members.length)) throw invalid()
  const seen = new Set<string>()
  const members = data.members.map((item): BotImGroupMember => {
    if (!item || !isMemberRef(item.memberRef) || seen.has(item.memberRef) ||
        typeof item.name !== "string" || !item.name.trim() || item.name.length > 256 ||
        (item.nickname != null && (typeof item.nickname !== "string" || item.nickname.length > 256)) ||
        !["owner", "admin", "member"].includes(item.role)) throw invalid()
    seen.add(item.memberRef)
    return { memberRef: item.memberRef, name: item.name, role: item.role,
      ...(item.nickname ? { nickname: item.nickname } : {}) }
  })
  return { members, hasMore: data.hasMore }
}
