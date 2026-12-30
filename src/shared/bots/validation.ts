import { botWorkReferenceSchema } from "./work-reference"
import {
  BotError,
  BOT_AVATAR_SHAPES,
  BOT_CONNECTOR_SELECTION_LIMIT,
  BOT_MEMORY_MODES,
  BOT_REQUEST_RECEIPT_LIMIT,
  type BotRequestCheck,
  type BotAvatarShape,
  type BotMemoryMode,
  type CreateBotInput,
  type SendBotMessageInput,
  type UpdateBotInput,
  type WriteBotMemoryInput,
  type BotDesktopWorkScheduleBinding,
  type BotScheduleInput,
  type BotGroupInput,
  type BotGroupHistoryCursor,
  type SendBotGroupMessageInput
} from "./contracts"
import { isBotThreadMessageId } from "./message-reply"
import { parseBotMessageMentions } from "./message-mentions"
import { parseBotInputFileIds } from "./input-files"
import { MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_CHARS } from "../file-attachment"
import { parseBotExcerpts } from "./attachment-excerpts"
import { botAttachmentSelectionsSchema } from "../attachment-selection"
import { BOT_WORK_MONITOR_MODES, type BotFixedReminderInput, type BotWorkScheduleMonitorInput } from "./schedule-observation"

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new BotError("INVALID_INPUT", "请求格式无效")
  }
  return input as Record<string, unknown>
}

function identifiers(input: unknown, allowEmpty = false): string[] {
  if (!Array.isArray(input) || (!allowEmpty && input.length < 1) || input.length > 8)
    throw new BotError("INVALID_INPUT", "请选择 1 至 8 个 Bot")
  const result = input.map(botIdentifier)
  if (new Set(result).size !== result.length)
    throw new BotError("INVALID_INPUT", "Bot 成员不能重复")
  return result
}
function attachmentUserText(value: unknown): string {
  if (typeof value !== "string" || value.length > 64000 || value.includes("\0"))
    throw new BotError("INVALID_INPUT", "附件问题格式无效")
  return value.trim()
}

function parseSelections(value: unknown) {
  if (value === undefined) return {}
  const result = botAttachmentSelectionsSchema.safeParse(value)
  if (!result.success) throw new BotError("INVALID_INPUT", "附件选区无效，请重新选择")
  return { selections: result.data }
}

function parseBotAttachmentSubmission(value: unknown): import("./contracts").BotAttachmentSubmission {
  const input = record(value)
  if (!Array.isArray(input.recipients) || input.recipients.length < 1 || input.recipients.length > 8 ||
      (input.allowTextOnly !== undefined && typeof input.allowTextOnly !== "boolean"))
    throw new BotError("INVALID_INPUT", "附件投递范围无效")
  const recipients = input.recipients.map(value => {
    const recipient = record(value)
    const scope = record(recipient.scope)
    if (scope.version !== 1 || !["images", "text"].includes(String(scope.mode)) ||
        !["vision", "text", "undeclared", "catalog-unavailable"].includes(String(scope.capability)) ||
        !Number.isSafeInteger(scope.omittedImages) || Number(scope.omittedImages) < 0 ||
        (scope.routeFingerprint !== undefined && (typeof scope.routeFingerprint !== "string" ||
          !/^[a-f0-9]{64}$/.test(scope.routeFingerprint))) ||
        typeof scope.modelId !== "string" || scope.modelId.length > 512)
      throw new BotError("INVALID_INPUT", "附件发送范围无效")
    let textPlan
    if (scope.textPlan !== undefined) {
      const plan = record(scope.textPlan)
      if (!Array.isArray(input.parts) || !Number.isSafeInteger(plan.chars) || Number(plan.chars) < 0 ||
          Number(plan.chars) > MAX_ATTACHMENT_TOTAL_CHARS || typeof plan.partial !== "boolean" ||
          typeof plan.digest !== "string" || !/^[a-f0-9]{64}$/.test(plan.digest))
        throw new BotError("INVALID_INPUT", "附件正文范围无效")
      textPlan = { chars: Number(plan.chars), digest: plan.digest, partial: plan.partial }
    }
    return { botId: botIdentifier(recipient.botId), scope: { version: 1 as const,
      ...(textPlan ? { textPlan } : {}),
      ...(typeof scope.routeFingerprint === "string" ? { routeFingerprint: scope.routeFingerprint } : {}),
      modelId: scope.modelId, mode: scope.mode as "text" | "images",
      capability: scope.capability as import("../model-catalog").ImageCapability,
      omittedImages: Number(scope.omittedImages) } }
  }).sort((a, b) => a.botId.localeCompare(b.botId))
  identifiers(recipients.map(r => r.botId))
  const userText = attachmentUserText(input.userText)
  let parts: import("../attachment-message-v2").AttachmentPartV2[] | undefined
  if (input.parts !== undefined) {
    if (!Array.isArray(input.parts) || input.parts.length > 2 * MAX_ATTACHMENT_PICKER_FILES + 1)
      throw new BotError("INVALID_INPUT", "附件位置无效")
    parts = input.parts.map(value => {
      const part = record(value)
      if (part.type === "text" && typeof part.text === "string" && part.text.length <= 64000)
        return { type: "text", text: part.text }
      if (part.type !== "attachment") throw new BotError("INVALID_INPUT", "附件引用无效")
      if (typeof part.attachmentId === "string" && /^excerpt-[1-9]\d{0,2}$/.test(part.attachmentId))
        return { type: "attachment", attachmentId: part.attachmentId }
      const [attachmentId] = parseBotInputFileIds([part.attachmentId])
      return { type: "attachment", attachmentId }
    })
    const ids = parts.flatMap(p => p.type === "attachment" ? [p.attachmentId] : [])
    if (new Set(ids).size !== ids.length) throw new BotError("INVALID_INPUT", "附件位置重复")
    parseBotInputFileIds(ids.filter(id => !id.startsWith("excerpt-")))
    if (parts.map(p => p.type === "text" ? p.text : "").join("").trim() !== userText)
      throw new BotError("INVALID_INPUT", "附件问题与草稿不一致")
  }
  if (input.selections !== undefined && !parts) throw new BotError("INVALID_INPUT", "旧版消息不支持选区")
  return { userText, ...(parts ? { parts } : {}), ...parseBotExcerpts(input.excerpts),
    ...parseSelections(input.selections),
    ...(input.allowTextOnly ? { allowTextOnly: true } : {}), recipients }
}

export function parseBotAttachmentPreflight(value: unknown): import("./contracts").BotAttachmentPreflight {
  const input = record(value)
  const inputIds = parseBotInputFileIds(input.inputIds)
  if ((!inputIds.length && !(Array.isArray(input.excerpts) && input.excerpts.length)) || Boolean(input.botId) === Boolean(input.groupId) ||
      (input.allowTextOnly !== undefined && typeof input.allowTextOnly !== "boolean"))
    throw new BotError("INVALID_INPUT", "附件预检目标无效")
  const userText = attachmentUserText(input.userText)
  if (input.excerpts && (!input.workId || input.groupId)) throw new BotError("INVALID_INPUT", "附件摘要不属于目标工作")
  const common = { inputIds, userText, ...parseSelections(input.selections),
    ...(input.displayOnly === true ? { displayOnly: true } : {}), ...parseBotExcerpts(input.excerpts),
    ...(input.allowTextOnly ? { allowTextOnly: true } : {}) }
  if (!input.groupId) return { ...common, botId: botIdentifier(input.botId),
    ...(input.projectMainThreadId !== undefined ? { projectMainThreadId: botIdentifier(input.projectMainThreadId) } : {}),
    ...(input.workId ? { workId: botIdentifier(input.workId) } : {}) }
  const checked = parseGroupMessage({ groupId: input.groupId, targetBotIds: input.targetBotIds,
    mentions: input.mentions, requestId: "attachment-preflight", text: userText || "附件" })
  return { ...common, groupId: checked.groupId, targetBotIds: checked.targetBotIds, mentions: checked.mentions }
}

export function parseGroup(input: unknown, allowEmptyMembers = false): BotGroupInput {
  const item = record(input)
  return {
    name: boundedString(item.name, "群聊名称", 120),
    memberIds: identifiers(item.memberIds, allowEmptyMembers)
  }
}
export function parseGroupMessage(input: unknown): SendBotGroupMessageInput {
  const item = record(input)
  const text = boundedString(item.text, "消息", 30_000)
  const leading = (item.text as string).length - (item.text as string).trimStart().length
  const targetBotIds = identifiers(item.targetBotIds)
  let previousEnd = 0
  if (item.mentions !== undefined && (!Array.isArray(item.mentions) || item.mentions.length > 128))
    throw new BotError("INVALID_INPUT", "群提及格式无效")
  const mentions = (item.mentions as unknown[] | undefined)?.map((value) => {
    const mention = record(value)
    const start = Number(mention.start) - leading,
      end = Number(mention.end) - leading
    const label = boundedString(mention.label, "提及名称", 200)
    const botId = mention.botId === null ? null : botIdentifier(mention.botId)
    if (
      !Number.isSafeInteger(mention.start) ||
      !Number.isSafeInteger(mention.end) ||
      start < previousEnd ||
      end <= start ||
      end > text.length ||
      text.slice(start, end) !== `@${label}` ||
      (botId !== null && !targetBotIds.includes(botId))
    )
      throw new BotError("INVALID_INPUT", "群提及与消息或收件人不一致")
    previousEnd = end
    return { start, end, botId, label }
  })
  // Reply authors are resolved from the same-group record by BotStore, never from IPC data.
  if (!item.replyToId && mentions?.length && !mentions.some((mention) => mention.botId === null)) {
    const mentioned = new Set(mentions.map((mention) => mention.botId))
    if (targetBotIds.some((id) => !mentioned.has(id)))
      throw new BotError("INVALID_INPUT", "收件人与已选择的群提及不一致")
  }
  return {
    ...(item.attachmentSubmission !== undefined ? { attachmentSubmission: parseBotAttachmentSubmission(item.attachmentSubmission) } : {}),
    ...(item.inputImageIds !== undefined ? { inputImageIds: parseBotInputFileIds(item.inputImageIds) } : {}),
      ...(item.literalAttachments === true && !item.attachmentSubmission && !(Array.isArray(item.inputImageIds) && item.inputImageIds.length) ? { literalAttachments: true as const } : {}),
      groupId: botIdentifier(item.groupId),
    requestId: botIdentifier(item.requestId),
    text,
    targetBotIds,
    ...(item.replyToId !== undefined ? { replyToId: botIdentifier(item.replyToId) } : {}),
    ...(mentions?.length ? { mentions } : {})
  }
}
export function parseHistoryCursor(value: unknown): number | undefined {
  if (value == null) return undefined
  if (!Number.isSafeInteger(value) || Number(value) < 1)
    throw new BotError("INVALID_INPUT", "历史游标无效")
  return Number(value)
}

export function parseGroupHistoryCursor(value: unknown): BotGroupHistoryCursor | undefined {
  if (value == null || typeof value === "number") return parseHistoryCursor(value)
  const item = record(value)
  if (Object.keys(item).length !== 1 || !("targetMessageId" in item))
    throw new BotError("INVALID_INPUT", "历史游标无效")
  return { targetMessageId: botIdentifier(item.targetMessageId) }
}

function boundedString(value: unknown, label: string, max: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > max || value.includes("\0")) {
    throw new BotError("INVALID_INPUT", `${label}格式或长度无效`)
  }
  const text = value.trim()
  if (!allowEmpty && !text) throw new BotError("INVALID_INPUT", `${label}不能为空`)
  return text
}

export function botIdentifier(value: unknown): string {
  const id = boundedString(value, "标识", 128)
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new BotError("INVALID_INPUT", "标识格式无效")
  return id
}

/** Browser audiences compose existing IDs; validate parts without enlarging Bot IDs. */
export function botBrowserScopeIdentifier(value: unknown): string {
  // IM scope: binding + owner + optional executor + im-peer-{rootTaskId}-{executorId}.
  const id = boundedString(value, "浏览器标识", 3 + 3 * 128 + 6 + 8 + 128 + 1 + 128)
  const prefix = ["im-", "group-", "work-", "project-"].find((item) => id.startsWith(item))
  if (!prefix) return botIdentifier(id)
  const parts = id.slice(prefix.length).split("--")
  if (
    parts.length < 2 ||
    parts.length > (prefix === "im-" ? 4 : prefix === "project-" ? 3 : 2) ||
    parts.some((part) => !part)
  ) throw new BotError("INVALID_INPUT", "浏览器目标格式无效")
  parts.forEach((part, index) => {
    if (prefix === "im-" && index === 3) {
      const thread = boundedString(part, "浏览器线程", 8 + 128 + 1 + 128)
      if (!/^im-peer-[A-Za-z0-9_-]+$/.test(thread) || !thread.endsWith(`-${parts[2]}`))
        throw new BotError("INVALID_INPUT", "浏览器线程格式无效")
    } else if (botIdentifier(part) !== part) {
      throw new BotError("INVALID_INPUT", "浏览器目标格式无效")
    }
  })
  return id
}

export function parseBotSkillNames(value: unknown): string[] | null {
  if (value === null) return null
  if (!Array.isArray(value) || value.length > 512)
    throw new BotError("INVALID_INPUT", "技能选择格式无效（最多 512 项）")
  const names = value.map((name) => boundedString(name, "技能名称", 256))
  if (new Set(names).size !== names.length)
    throw new BotError("INVALID_INPUT", "技能名称不能重复")
  return names
}

export function parseBotConnectorIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > BOT_CONNECTOR_SELECTION_LIMIT)
    throw new BotError("INVALID_INPUT", `连接器选择格式无效（最多 ${BOT_CONNECTOR_SELECTION_LIMIT} 项）`)
  // IDs are opaque. Normalizing them could authorize a different connector.
  const ids = Array.from(value, (id) => {
    const checked = boundedString(id, "连接器标识", 256)
    if (checked !== id) throw new BotError("INVALID_INPUT", "连接器标识格式无效")
    return checked
  })
  if (new Set(ids).size !== ids.length)
    throw new BotError("INVALID_INPUT", "连接器不能重复")
  return ids
}

export function parseCreateBot(input: unknown): CreateBotInput {
  const item = record(input)
  const color = boundedString(item.color, "头像颜色", 7)
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new BotError("INVALID_INPUT", "头像颜色无效")
  if (item.shape != null && !BOT_AVATAR_SHAPES.includes(item.shape as BotAvatarShape))
    throw new BotError("INVALID_INPUT", "头像形状无效")
  // A legacy client may echo "inherit" while editing unrelated settings.
  const memoryMode = item.memoryMode === "inherit" ? undefined : item.memoryMode
  if (memoryMode !== undefined && !BOT_MEMORY_MODES.includes(memoryMode as BotMemoryMode))
    throw new BotError("INVALID_INPUT", "长期记忆设置无效")
  return {
    name: boundedString(item.name, "名称", 80),
    instructions: boundedString(item.instructions, "职责", 8_000, true),
    modelRef: item.modelRef == null ? null : boundedString(item.modelRef, "模型", 256),
    ...(memoryMode !== undefined ? { memoryMode: memoryMode as BotMemoryMode } : {}),
    ...(item.allowedSkillNames !== undefined
      ? { allowedSkillNames: parseBotSkillNames(item.allowedSkillNames) }
      : {}),
    ...(item.allowedConnectorIds !== undefined
      ? { allowedConnectorIds: item.allowedConnectorIds === null ? null : parseBotConnectorIds(item.allowedConnectorIds) }
      : {}),
    ...(item.groupConnectorIds !== undefined
      ? { groupConnectorIds: parseBotConnectorIds(item.groupConnectorIds) }
      : {}),
    color,
    ...(item.label !== undefined ? { label: boundedString(item.label, "标签", 80, true) } : {}),
    ...(item.shape != null ? { shape: item.shape as BotAvatarShape } : {})
  }
}

export function parseUpdateBot(input: unknown): UpdateBotInput {
  const item = record(input)
  if (
    !Number.isSafeInteger(item.expectedVersion) ||
    Number(item.expectedVersion) < 1 ||
    typeof item.archived !== "boolean"
  ) {
    throw new BotError("INVALID_INPUT", "Bot 版本或归档状态无效")
  }
  return {
    ...parseCreateBot(item),
    id: botIdentifier(item.id),
    expectedVersion: Number(item.expectedVersion),
    archived: item.archived
  }
}

export function parseSendBotMessage(input: unknown): SendBotMessageInput {
  const item = record(input)
  if (item.replyToId !== undefined && !isBotThreadMessageId(item.replyToId))
    throw new BotError("INVALID_INPUT", "引用消息标识无效")
  const message = boundedString(item.message, "消息", 64_000)
  const leading = (item.message as string).length - (item.message as string).trimStart().length
  const mentions = parseBotMessageMentions(message, item.mentions, leading)
  const inputFileIds = parseBotInputFileIds(item.inputFileIds)
  const explicitSkill = item.explicitSkill === undefined ? undefined : parseBotSkillSelection(item.explicitSkill)
  const reference = item.workReference === undefined ? undefined : botWorkReferenceSchema.safeParse(item.workReference)
  if (reference && (!reference.success || reference.data.botId !== item.botId || reference.data.group ||
      item.workId != null || item.skillDraftFromMain !== undefined || item.supplementRunId != null))
    throw new BotError("INVALID_INPUT", "引用的任务无效，请重新选择。")
  if ((item.skillDraftFromMain !== undefined || item.skillDraftSourceThreadId !== undefined) &&
      (item.skillDraftFromMain !== true || !explicitSkill || !item.workId ||
        !isBotThreadMessageId(item.skillDraftSourceThreadId) || item.skillDraftSourceThreadId.length > 256))
    throw new BotError("INVALID_INPUT", "技能草稿缺少明确任务目标")
  return {
    botId: botIdentifier(item.botId),
    requestId: botIdentifier(item.requestId),
    ...(reference?.success ? { workReference: reference.data } : {}),
    ...(item.attachmentSubmission !== undefined ? { attachmentSubmission: parseBotAttachmentSubmission(item.attachmentSubmission) } : {}),
    ...(item.supplementRunId == null ? {} : { supplementRunId: botIdentifier(item.supplementRunId) }),
    message,
    ...(item.workId == null ? {} : { workId: botIdentifier(item.workId) }),
    ...(item.replyToId !== undefined ? { replyToId: item.replyToId as string } : {}),
    ...(mentions.length ? { mentions } : {}),
    ...(explicitSkill ? { explicitSkill } : {}),
    ...(item.skillDraftFromMain === true ? { skillDraftFromMain: true } : {}),
    ...(item.skillDraftFromMain === true ? { skillDraftSourceThreadId: item.skillDraftSourceThreadId as string } : {}),
    ...(inputFileIds.length ? { inputFileIds } : {})
  }
}

function parseBotSkillSelection(input: unknown): import("./skill-selection").BotSkillSelection {
  const item = record(input)
  if (Object.keys(item).some(key => key !== "name" && key !== "path"))
    throw new BotError("INVALID_INPUT", "技能选择无效")
  return { name: boundedString(item.name, "技能", 160), path: boundedString(item.path, "技能路径", 4096) }
}

export function parseBotRequestChecks(input: unknown): BotRequestCheck[] {
  if (!Array.isArray(input) || input.length > BOT_REQUEST_RECEIPT_LIMIT)
    throw new BotError("INVALID_INPUT", "发送回执查询过多或格式无效")
  const seen = new Set<string>()
  return input.map((value) => {
    const item = record(value)
    const requestId = botIdentifier(item.requestId)
    if (
      seen.has(requestId) ||
      typeof item.messageHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(item.messageHash)
    )
      throw new BotError("INVALID_INPUT", "发送回执标识重复或摘要无效")
    seen.add(requestId)
    return { requestId, messageHash: item.messageHash }
  })
}

export function memoryVersion(value: unknown): string {
  const version = boundedString(value, "记忆版本", 64)
  if (!/^[a-f0-9]{64}$/.test(version)) throw new BotError("INVALID_INPUT", "记忆版本无效")
  return version
}

export function parseWriteBotMemory(input: unknown): WriteBotMemoryInput {
  const item = record(input)
  return {
    ...(item.id == null
      ? {}
      : { id: botIdentifier(item.id), expectedVersion: memoryVersion(item.expectedVersion) }),
    name: boundedString(item.name, "记忆名称", 120),
    content: boundedString(item.content, "记忆内容", 12_000),
    ...(item.scope === undefined ? {} : { scope: parseBotMemoryScope(item.scope) })
  }
}

export function parseBotMemoryScope(input: unknown): import("./memory-scope").BotMemoryScope {
  const scope = record(input)
  if (scope.kind === "private" || scope.kind === "shared") return { kind: scope.kind }
  if (scope.kind === "group") {
    const groupId = scope.groupId
    if (typeof groupId === "string" && groupId.startsWith("space:"))
      return { kind: "group", groupId: `space:${botIdentifier(groupId.slice("space:".length))}` }
    return { kind: "group", groupId: botIdentifier(groupId) }
  }
  throw new BotError("INVALID_INPUT", "记忆范围无效")
}

export function parseBotDesktopWorkScheduleBinding(
  input: unknown
): BotDesktopWorkScheduleBinding | undefined {
  if (input === undefined) return undefined
  const item = record(input)
  if (Object.keys(item).some((key) => !["workId", "operationId", "imConversationId", "projectMainThreadId"].includes(key)) ||
      (item.imConversationId !== undefined && item.projectMainThreadId !== undefined))
    throw new BotError("INVALID_INPUT", "工作例行参数无效")
  return { operationId: botIdentifier(item.operationId),
    ...(item.imConversationId !== undefined ? { imConversationId: botIdentifier(item.imConversationId) } : {}),
    ...(item.projectMainThreadId !== undefined ? { projectMainThreadId: botIdentifier(item.projectMainThreadId) } : {}),
    ...(item.workId !== undefined || (item.imConversationId === undefined && item.projectMainThreadId === undefined)
      ? { workId: botIdentifier(item.workId) } : {}) }
}

export function parseBotWorkScheduleMonitor(input: unknown): BotWorkScheduleMonitorInput {
  const item = record(input)
  if (Object.keys(item).some((key) => !["workId", "mode", "expiresAt"].includes(key)) ||
      !BOT_WORK_MONITOR_MODES.includes(item.mode as BotWorkScheduleMonitorInput["mode"]))
    throw new BotError("INVALID_INPUT", "工作观察配置无效")
  const expiresAt = scheduleExpiry(item.expiresAt)
  return { workId: botIdentifier(item.workId), mode: item.mode as BotWorkScheduleMonitorInput["mode"],
    ...(expiresAt ? { expiresAt } : {}) }
}

function scheduleExpiry(input: unknown): string | undefined {
  if (input === undefined) return undefined
  const value = boundedString(input, "失效时间", 64)
  if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value)))
    throw new BotError("INVALID_INPUT", "请指定含时区的失效时间")
  return new Date(value).toISOString()
}

export function parseBotFixedReminder(input: unknown): BotFixedReminderInput {
  const item = record(input)
  if (item.kind !== "fixed_reminder" || Object.keys(item).some(key => key !== "kind" && key !== "expiresAt"))
    throw new BotError("INVALID_INPUT", "固定提醒配置无效")
  const expiresAt = scheduleExpiry(item.expiresAt)
  return { kind: "fixed_reminder", ...(expiresAt ? { expiresAt } : {}) }
}

export function parseSchedule(input: unknown): BotScheduleInput {
  const item = record(input)
  if (
    !["once", "daily", "weekdays", "weekly", "interval"].includes(String(item.frequency)) ||
    typeof item.enabled !== "boolean"
  )
    throw new BotError("INVALID_INPUT", "定时配置无效")
  const result: BotScheduleInput = {
    name: boundedString(item.name, "任务名称", 120),
    message: boundedString(item.message, "任务内容", 30_000),
    frequency: item.frequency as BotScheduleInput["frequency"],
    enabled: item.enabled
  }
  if (result.frequency === "once") {
    const date = boundedString(item.runAt, "执行时间", 64)
    if (
      !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(date) ||
      !Number.isFinite(Date.parse(date))
    )
      throw new BotError("INVALID_INPUT", "请指定含时区的执行时间")
    result.runAt = new Date(date).toISOString()
  }
  if (result.frequency === "weekdays" &&
      (item.runAt !== undefined || item.weekday !== undefined || item.intervalMinutes !== undefined))
    throw new BotError("INVALID_INPUT", "工作日计划只能指定执行时刻")
  if (result.frequency === "daily" || result.frequency === "weekdays" || result.frequency === "weekly") {
    const time = boundedString(item.runAtTime, "执行时刻", 5)
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))
      throw new BotError("INVALID_INPUT", "执行时刻无效")
    result.runAtTime = time
  }
  if (result.frequency === "weekly") {
    if (!Number.isInteger(item.weekday) || Number(item.weekday) < 0 || Number(item.weekday) > 6)
      throw new BotError("INVALID_INPUT", "星期无效")
    result.weekday = Number(item.weekday)
  }
  if (result.frequency === "interval") {
    if (
      !Number.isInteger(item.intervalMinutes) ||
      Number(item.intervalMinutes) < 5 ||
      Number(item.intervalMinutes) > 525_600
    )
      throw new BotError("INVALID_INPUT", "间隔须为 5 至 525600 分钟")
    result.intervalMinutes = Number(item.intervalMinutes)
  }
  return result
}

function wakeupVersion(item: Record<string, unknown>) {
  if (item.expectedVersion === undefined) return {}
  const existing = parseExistingVersion({ id: item.scheduleId, version: item.expectedVersion })!
  return { expectedVersion: existing.version }
}

export function parseBoardWakeupSave(input: unknown): import("./work").SaveBotWorkWakeupInput {
  const item = record(input)
  const { mode } = item
  if (mode !== "remind_only" && mode !== "check_in")
    throw new BotError("INVALID_INPUT", "唤醒方式无效")
  const reason = item.reason === undefined ? undefined : boundedString(item.reason, "原因", 500, true)
  const { name: _name, message: _message, ...timing } = parseSchedule({ ...item, name: "定时计划", message: "定时计划" })
  return { ...timing, workId: botIdentifier(item.workId), mode, ...wakeupVersion(item),
    ...(item.scheduleId === undefined ? {} : { scheduleId: botIdentifier(item.scheduleId) }),
    ...(reason ? { reason } : {}) }
}

export function parseBoardWakeupDelete(input: unknown): import("./work").DeleteBotWorkWakeupInput {
  const item = record(input)
  return { workId: botIdentifier(item.workId), scheduleId: botIdentifier(item.scheduleId), ...wakeupVersion(item) }
}

export function parseExistingVersion(input: unknown): { id: string; version: number } | undefined {
  if (input == null) return undefined
  const item = record(input)
  if (!Number.isSafeInteger(item.version) || Number(item.version) < 1)
    throw new BotError("INVALID_INPUT", "版本无效")
  return { id: botIdentifier(item.id), version: Number(item.version) }
}

export function parseBotScheduleEdit(input: unknown): import("./contracts").BotScheduleEditInput | undefined {
  const existing = parseExistingVersion(input)
  if (!existing) return undefined
  const item = record(input)
  const expiresAt = scheduleExpiry(item.expiresAt)
  const withdrawTaskId = item.withdrawTaskId === undefined ? undefined : botIdentifier(item.withdrawTaskId)
  const workMonitor = item.workMonitor === undefined ? undefined : parseBotWorkScheduleMonitor(item.workMonitor)
  if (workMonitor?.expiresAt) throw new BotError("INVALID_INPUT", "请单独设置失效时间")
  if (withdrawTaskId && (expiresAt || workMonitor))
    throw new BotError("INVALID_INPUT", "请分别编辑例行和撤回本次执行")
  return { ...existing, ...(expiresAt ? { expiresAt } : {}), ...(workMonitor ? { workMonitor } : {}),
    ...(item.projectMainThreadId !== undefined ? { projectMainThreadId: botIdentifier(item.projectMainThreadId) } : {}),
    ...(withdrawTaskId ? { withdrawTaskId } : {}) }
}

export function parseCreateBotWork(input: unknown): import("./work").CreateBotWorkInput {
  const item = record(input)
  if (
    Object.keys(item).some(
      (key) =>
        !["botId", "operationId", "title", "goal", "contextMessageIds", "workspace", "inputFileIds", "explicitSkill", "mentions", "imConversationId", "featureSlug", "attachmentSubmission", "projectMainThreadId"].includes(key)
    )
  )
    throw new BotError("INVALID_INPUT", "工作参数包含不支持字段")
  const ids = item.contextMessageIds
  if (
    ids !== undefined &&
    (!Array.isArray(ids) || ids.length > 12 || new Set(ids).size !== ids.length)
  )
    throw new BotError("INVALID_INPUT", "工作上下文引用无效")
  const goal = boundedString(item.goal, "工作目标", 30000)
  const rawGoal = item.goal as string
  const explicitSkill = item.explicitSkill === undefined ? undefined : parseBotSkillSelection(item.explicitSkill)
  const mentions = parseBotMessageMentions(goal, item.mentions, rawGoal.length - rawGoal.trimStart().length)
  if (mentions.length && !explicitSkill)
    throw new BotError("INVALID_INPUT", "任务提及仅支持桌面技能草稿")
  return {
    botId: botIdentifier(item.botId),
    operationId: botIdentifier(item.operationId),
    title: boundedString(item.title, "工作标题", 160),
    goal,
    ...(item.projectMainThreadId === undefined ? {} : { projectMainThreadId: botIdentifier(item.projectMainThreadId) }),
    ...(item.featureSlug === undefined ? {} : { featureSlug: boundedString(item.featureSlug, "Feature 标识", 160) }),
    ...(item.imConversationId === undefined ? {} : { imConversationId: botIdentifier(item.imConversationId) }),
    ...(Array.isArray(ids) ? { contextMessageIds: ids.map(botIdentifier) } : {}),
    ...(item.inputFileIds === undefined ? {} : { inputFileIds: parseBotInputFileIds(item.inputFileIds) }),
    ...(item.attachmentSubmission !== undefined ? { attachmentSubmission: parseBotAttachmentSubmission(item.attachmentSubmission) } : {}),
    ...(explicitSkill ? { explicitSkill } : {}),
    ...(mentions.length ? { mentions } : {}),
    ...(item.workspace === undefined ? {} : { workspace: parseBotWorkWorkspace(item.workspace) })
  }
}
export function harnessProjectId(value: unknown): string {
  return boundedString(value, "项目标识", 512)
}
export function parseBotWorkWorkspace(input: unknown): import("./work").BotWorkWorkspaceRequest {
  const item = record(input)
  if (item.kind === "directory" && Object.keys(item).every((k) => ["kind", "path"].includes(k))) {
    const path = boundedString(item.path, "工作目录", 4096)
    if (/[\u0000-\u001f]/u.test(path)) throw new BotError("INVALID_INPUT", "工作目录包含无效字符")
    return { kind: "directory", path }
  }
  if (item.kind === "project" && Object.keys(item).every((k) => ["kind", "projectId"].includes(k)))
    return { kind: "project", projectId: harnessProjectId(item.projectId) }
  throw new BotError("INVALID_INPUT", "请选择目录或已有项目作为工作区")
}
export function parseBotSkillWorkspaceTarget(input: unknown): import("./work").BotSkillWorkspaceTarget {
  const item = record(input)
  if (item.kind !== "work") return parseBotWorkWorkspace(item)
  if (Object.keys(item).some(key => !["kind", "workId", "threadId", "projectMainThreadId"].includes(key)) ||
      !isBotThreadMessageId(item.threadId) || item.threadId.length > 256)
    throw new BotError("INVALID_INPUT", "技能任务目标无效")
  return { kind: "work", workId: botIdentifier(item.workId), threadId: item.threadId,
    ...(item.projectMainThreadId === undefined ? {} : { projectMainThreadId: botIdentifier(item.projectMainThreadId) }) }
}
export function parseBotWorkLifecycle(input: unknown) {
  const item = record(input)
  if (
    Object.keys(item).some(
      (key) => !["botId", "workId", "expectedVersion", "operationId", "action"].includes(key)
    ) ||
    !["complete", "continue"].includes(String(item.action)) ||
    !Number.isSafeInteger(item.expectedVersion) ||
    Number(item.expectedVersion) < 1
  )
    throw new BotError("INVALID_INPUT", "工作状态操作无效")
  return {
    botId: botIdentifier(item.botId),
    workId: botIdentifier(item.workId),
    operationId: botIdentifier(item.operationId),
    expectedVersion: Number(item.expectedVersion),
    action: item.action as "complete" | "continue"
  }
}
export function parseBotWorkControl(input: unknown): import("./work").BotWorkControlInput {
  const item = record(input)
  if (Object.keys(item).some(key => !["botId", "workId", "expectedVersion", "operationId", "action", "confirmedTaskIds"].includes(key)) ||
      !["take", "stop_and_take", "return"].includes(String(item.action)) ||
      !Number.isSafeInteger(item.expectedVersion) || Number(item.expectedVersion) < 1)
    throw new BotError("INVALID_INPUT", "控制权请求无效")
  if (item.confirmedTaskIds !== undefined && (item.action !== "return" ||
      !Array.isArray(item.confirmedTaskIds) || item.confirmedTaskIds.length > 500 ||
      new Set(item.confirmedTaskIds).size !== item.confirmedTaskIds.length))
    throw new BotError("INVALID_INPUT", "归还待办确认无效")
  return {
    botId: botIdentifier(item.botId), workId: botIdentifier(item.workId),
    operationId: botIdentifier(item.operationId), expectedVersion: Number(item.expectedVersion),
    action: item.action as "take" | "stop_and_take" | "return",
    ...(item.confirmedTaskIds !== undefined ? { confirmedTaskIds: (item.confirmedTaskIds as unknown[]).map(botIdentifier) } : {})
  }
}
