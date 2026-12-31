import { assertRemoteImEventV1, type RemoteImEventV1 } from "../im-gateway-contract"
import type { BotImMessageReply } from "./message-reply"

/** Persisted in the Bot control database. A channel grant identifies a request, not this scope. */
export interface BotThreadContext {
  threadId: string
  revision: number
  /** Stable memory/work scope. Remains after disconnecting or replacing a grant. */
  groupScopeId?: string
  groupLabel?: string
  connected?: boolean
  nativeConversationId?: string
  incarnation?: string
  /** Earlier legacy history contains both private and group messages. */
  privateHistoryAfter?: number
  /** The native task predates the channel switch and retains its original metadata. */
  nativeWorkAudience?: "desktop" | `im:${string}`
  /** Original native thread metadata only. Never a delivery route or execution grant. */
  nativeWorkSource?: import("./mock-channel").BotMockSource
  mode?: "independent" | "reuse_bot_thread" | "connect_current"
}
export function usesBotMainThread(mode: unknown): mode is "connect_current" | "reuse_bot_thread" {
  return mode === "connect_current" || mode === "reuse_bot_thread"
}

/** Main and dedicated group chats can both receive an owner's private replies.
 * The legacy shared thread is read-only until it is disconnected. */
export function supportsGroupPersonalChannel(mode: BotThreadContext["mode"]): boolean {
  return mode === "independent" || mode === "connect_current"
}

/** Local to this Bot binding. The gateway does not interpret publication preferences. */
export type BotGroupPublicationMode = "key_updates" | "sync_conversation" | "manual"
/** Only migrated bindings may retain the old combination of chat on and progress off. */
export type BotChannelMode = BotGroupPublicationMode | "conversation_only"
export type BotGroupComposerIntent = "group" | "app" | "sync"
export type BotGroupDeliveryState = "queued" | "accepted" | "unknown" | "blocked" | "failed"

export type BotGroupContextSelection =
  | { mode: "connect_current" }
  | { mode: "independent"; includeWorkspaceFiles?: true }
  | {
      mode: "copy_private_history" | "copy_tasks"
      workIds: string[]
      /** Previous clients requested a directory snapshot. Preserve that choice on retry. */
      includeTaskWorkspaces?: true
      /** The group task uses the original user-selected directory, with its own execution identity. */
      useOriginalTaskWorkspaces?: true
      /** An independent opt-in to the private Bot's full workspace. */
      includeWorkspaceFiles?: true
    }
  /** Read compatibility for binding commands issued before groups got their own chats. */
  | { mode: "reuse_bot_thread" }
  | { mode: "reconnect"; previousBindingId: string }
  | { mode: "space_connect"; spaceId: string; projectId: string; replaceBindingId?: string }

const appGroupMessageHeading = "来自 App 的消息\n"
export const DM_GROUP_MESSAGE_PREFIX = "来自招乎私聊的消息\n---\n"
export const APP_GROUP_MESSAGE_PREFIX = appGroupMessageHeading + "---\n"
const legacyAppGroupMessagePrefix = appGroupMessageHeading + "\n"

/** The outbox retains the original wire text, including the separator used when queued. */
export function appGroupMessageBody(text: string): string {
  if (text.startsWith(DM_GROUP_MESSAGE_PREFIX)) return text.slice(DM_GROUP_MESSAGE_PREFIX.length)
  if (text.startsWith(APP_GROUP_MESSAGE_PREFIX)) return text.slice(APP_GROUP_MESSAGE_PREFIX.length)
  if (text.startsWith(legacyAppGroupMessagePrefix)) return text.slice(legacyAppGroupMessagePrefix.length)
  return text
}

/** Negotiated separately from the existing personal IM/project protocol. */
export const BOT_IM_EXTENSION = "bot-channel-v1"
export interface BotImRoute {
  bindingId: string
  botId: string
  kind: "dm" | "group"
  label: string
  version: number
  senderId: string
}
export interface BotImEvent {
  event: RemoteImEventV1
  route: BotImRoute
}
/** Local DM destination. Never sent to the gateway. */
export interface BotDmGroupTarget {
  id: string
  version: number
}

export interface BotImBinding {
  dmGroup?: BotDmGroupTarget
  id: string
  botId: string
  kind: "dm" | "group"
  label: string
  version: number
  state: "pending" | "active" | "revoked" | "expired"
  conversationKey: string | null
  expiresAt: string
  createdAt: string
  instruction?: string
  peerLabel?: string
  /** App-only import failure; never part of the gateway protocol. */
  localError?: string
  spaceProjectId?: string
  contextMode?: "independent" | "reuse_bot_thread" | "connect_current"
  /** Older imports with a work count always included private history. */
  copiedPrivateHistory?: boolean
  copiedWorkCount?: number
  /** Local receipt for the one-time workspace copy. Counts visible working files from the selected directories, excluding retained deliveries. */
  copiedWorkspaceFileCount?: number
  /** App-only receipt of automatic replacement, not a gateway protocol field. */
  replacedBindingId?: string
}
/** Event-backed and desktop-origin runs freeze the same audience grant. */
export function botImCardRoute(binding: Pick<BotImBinding, "id" | "kind" | "version">, eventId?: string) {
  if (eventId) return { botEventId: eventId }
  return binding.kind === "group"
    ? { botBindingRef: `binding:${binding.id}:${binding.version}` }
    : {}
}

export type BotImCommand =
  | { action: "resume_work"; bindingId: string; expectedVersion: number; eventId: string }
  | { action: "create"; botId: string; kind: "dm" | "group"; label: string; provision?: true }
  | { action: "create_group"; bindingId: string; expectedVersion: number; groupName: string
      members: import("./im-create-group").ZhaohuGroupMember[] }
  | { action: "list"; botId: string; before?: string }
  | { action: "revoke"; bindingId: string; expectedVersion: number }
export interface BotImBindingPage {
  items: BotImBinding[]
  before: string | null
}

/** Local read model only: no gateway credentials or private account identifiers. */
export interface BotImConversation {
  /** Invalidates visible author labels only when this group's directory changed. */
  memberRevision?: number
  id: string
  botId: string
  bindingId: string
  bindingVersion?: number
  publicationMode?: BotChannelMode
  showPublicationUpgrade?: boolean
  ownerDm?: { connected: boolean }
  /** Local stable scope. The visible binding id still identifies this entrance. */
  groupScopeId?: string
  spaceProjectId?: string
  /** Native execution thread after the local route becomes ready. */
  threadId?: string
  contextMode?: "independent" | "reuse_bot_thread" | "connect_current"
  title: string
  state: "active" | "revoked"
  connected: boolean
  activity: import("./contracts").BotConversationActivity
}

function object(
  value: unknown,
  required: string[],
  optional: string[] = []
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("IM Bot 数据格式无效")
  const data = value as Record<string, unknown>
  if (
    required.some((key) => !(key in data)) ||
    Object.keys(data).some((key) => ![...required, ...optional].includes(key))
  )
    throw new Error("IM Bot 数据字段不匹配")
  return data
}
/** Opaque gateway identifiers; local Bot and filesystem IDs use their own stricter validator. */
export function botImExternalId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9:_-]{1,128}$/.test(value))
    throw new Error("IM Bot 标识无效")
  return value
}
function common(data: Record<string, unknown>): void {
  botImExternalId(data.botId)
  if (data.kind !== "dm" && data.kind !== "group") throw new Error("IM Bot 受众无效")
  if (typeof data.label !== "string" || !data.label.trim() || data.label.length > 100)
    throw new Error("IM Bot 名称无效")
  if (!Number.isSafeInteger(data.version) || Number(data.version) < 1)
    throw new Error("IM Bot 授权版本无效")
}
export function assertBotImEvent(value: unknown): asserts value is BotImEvent {
  const payload = object(value, ["event", "route"])
  assertRemoteImEventV1(payload.event)
  const route = object(payload.route, [
    "bindingId",
    "botId",
    "kind",
    "label",
    "version",
    "senderId"
  ])
  common(route)
  botImExternalId(route.bindingId)
  botImExternalId(route.senderId)
}
export function assertBotImBinding(value: unknown): asserts value is BotImBinding {
  const binding = object(
    value,
    [
      "id",
      "botId",
      "kind",
      "label",
      "version",
      "state",
      "conversationKey",
      "expiresAt",
      "createdAt"
    ],
    ["instruction", "peerLabel"]
  )
  common(binding)
  botImExternalId(binding.id)
  if (
    binding.peerLabel !== undefined &&
    (typeof binding.peerLabel !== "string" ||
      !binding.peerLabel.trim() ||
      binding.peerLabel.length > 100)
  )
    throw new Error("IM 会话名称无效")
  if (!["pending", "active", "revoked", "expired"].includes(String(binding.state)))
    throw new Error("IM Bot 绑定状态无效")
  for (const key of ["createdAt", "expiresAt"]) {
    if (typeof binding[key] !== "string" || !Number.isFinite(Date.parse(binding[key])))
      throw new Error("IM Bot 时间无效")
  }
  if (binding.conversationKey !== null) botImExternalId(binding.conversationKey)
  if (binding.state === "active" && !binding.conversationKey) throw new Error("IM Bot 路由缺失")
  if (
    binding.instruction !== undefined &&
    (binding.state !== "pending" ||
      typeof binding.instruction !== "string" ||
      !/^\/绑定Bot [A-Za-z0-9_-]{24}$/.test(binding.instruction))
  )
    throw new Error("IM Bot 绑定指令无效")
}
export function assertBotImBindingResult(
  value: unknown
): asserts value is BotImBinding | BotImBindingPage {
  if (value && typeof value === "object" && "items" in value) {
    const page = object(value, ["items", "before"])
    if (!Array.isArray(page.items) || page.items.length > 40) throw new Error("IM Bot 分页无效")
    page.items.forEach(assertBotImBinding)
    if (
      page.before !== null &&
      (typeof page.before !== "string" || !/^[1-9]\d{0,18}$/.test(page.before))
    )
      throw new Error("IM Bot 游标无效")
  } else assertBotImBinding(value)
}

export interface BotImReplacement {
  botId: string
  bindingId: string
  version: number
}

export interface BotQuestionGroupShare {
  groupName: string
  mentionNames?: string[]
  state: "ready" | "sent" | "unconfirmed"
}

export type BotImNotificationKind = "featureProgress" | "featureReply"
export type BotImNotificationSettings = Record<BotImNotificationKind, Record<"group" | "dm", boolean>> & { attention: "group" | "dm" }

/** The local route, not the wire binding ID. Pins an explicit share to one group and grant. */
export interface BotImFileScope {
  botId: string
  bindingId: string
  bindingVersion: number
  threadId: string
}

export type BotImFileSource =
  | { kind: "library"; fileId: string; modifiedAt: string; size: number }
  | { kind: "delivery"; assistantMessageId: string; callId: string; fileIndex: number }

export function imFileScope(group: BotImConversation): BotImFileScope | undefined {
  if (group.state !== "active" || group.spaceProjectId || !group.threadId ||
      group.bindingVersion === undefined || (group.contextMode && group.contextMode !== "independent")) return
  return { botId: group.botId, bindingId: group.id, bindingVersion: group.bindingVersion, threadId: group.threadId }
}

export interface BotImClient {
  movePersonal?(current: Pick<BotImBinding, "id" | "version" | "botId" | "spaceProjectId" | "dmGroup">,
    group?: BotDmGroupTarget, projectId?: string): Promise<void>
  listGroupFiles?(scope: BotImFileScope, cursor?: string): Promise<import("./contracts").BotFilePage>
  importGroupFiles?(scope: BotImFileScope): Promise<string[]>
  previewGroupFile?(scope: BotImFileScope, fileId: string): Promise<{ filePath: string; grant: string }>
  exportGroupFile?(scope: BotImFileScope, fileId: string): Promise<boolean>
  sendGroupFile?(scope: BotImFileScope, source: BotImFileSource): Promise<import("./mock-channel").BotFileDeliveryStatus>
  groupFileStatuses?(scope: BotImFileScope, files: Array<{ filePath: string; attachmentPath: string }>, callId: string):
    Promise<import("./mock-channel").BotFileDeliveryStatus[]>
  getNotificationSettings(): Promise<BotImNotificationSettings>
  setNotification(
    kind: BotImNotificationKind | "attention",
    channel: "group" | "dm",
    enabled: boolean
  ): Promise<BotImNotificationSettings>
  createGroup?(input: import("./im-create-group").CreateZhaohuGroupInput): Promise<import("./im-create-group").CreateZhaohuGroupResult>
  searchGroupMembers?(bindingId: string, keyword: string, offset?: number, businessRole?: string): Promise<import("./im-mentions").BotImGroupMemberPage>
  /** Older hosts return just this member's roles. Newer hosts include filters across the whole binding. */
  setMemberRoles?(bindingId: string, bindingVersion: number, memberRef: string, roles: string[]):
    Promise<{ businessRoles: string[]; availableRoles: string[] } | string[]>
  groupSpeakers?(bindingId: string, bindingVersion: number, ids: string[]): Promise<Record<string, import("./im-mentions").BotImSpeaker>>
  questionGroupShare?(taskId: string, requestId: string, send: boolean): Promise<BotQuestionGroupShare | null>
  fileStatuses?(
    botId: string,
    threadId: string,
    callId: string
  ): Promise<import("./mock-channel").BotFileDeliveryStatus[]>
  retryFile?(botId: string, id: string, bindingId?: string): Promise<void>
  retryGroupText?(botId: string, bindingId: string, receiptId: string): Promise<void>
  exportDeliveredFile?(botId: string, bindingId: string, receiptId: string, snapshot: string): Promise<boolean>
  /** Local save of a retained group artifact, scoped by the host's binding ID. */
  exportFile?(botId: string, conversationId: string, fileId: string, workId?: string, suggestedName?: string): Promise<boolean>
  attachFiles?(botId: string, bindingId: string, count: number, chars: number): Promise<import("../file-attachment").FileAttachment[]>
  messageReply?(botId: string, bindingId: string, messageId: string): Promise<BotImMessageReply>
  sendConversation?(botId: string, bindingId: string, requestId: string, text: string, intent?: BotGroupComposerIntent,
    inputFileIds?: string[], workReference?: import("./work-reference").BotWorkReference, quote?: BotImMessageReply,
    mentionMemberRefs?: string[], mentionLabels?: string[], selectionVersion?: number): Promise<void>
  setPublicationMode?(botId: string, bindingId: string, mode: BotGroupPublicationMode): Promise<void>
  dismissPublicationUpgrade?(botId: string, bindingId: string): Promise<void>
  stageDetails?(botId: string, source: BotGroupStageSource): Promise<BotStageShareDetails>
  shareStage?(botId: string, source: BotGroupStageSource, bindingId: string, version: number, fingerprint: string): Promise<BotGroupDeliveryState>
  shareDetails?(botId: string, workId: string, messageId: string): Promise<{ summary: string; files: string[]; groupScopeId?: string; replyBinding?: { id: string; version: number } }>
  shareWorkResult?(botId: string, workId: string, messageId: string, bindingId: string, attachmentIndexes?: number[], expectedVersion?: number): Promise<BotGroupDeliveryState>
  stopConversation(botId: string, conversationId: string): Promise<void>
  conversationWorks?(
    botId: string,
    conversationId: string,
    cursor?: string,
    query?: string
  ): Promise<import("./work").BotWorkPage>
  /** Local retained group history remains readable while disconnected or revoked. */
  conversationHistory?(
    botId: string,
    conversationId: string,
    before?: string
  ): Promise<{ items: import("./mock-channel").BotMockFeedEntry[]; before: string | null }>
  history(
    botId: string,
    bindingId: string,
    before?: string
  ): Promise<{ items: import("./mock-channel").BotMockFeedEntry[]; before: string | null }>
  status(): Promise<{
    connected: boolean
    available: boolean
    groupCreation?: boolean
    groupCreationUnavailableReason?: import("./im-create-group").GroupCreationUnavailableReason
    scope?: string
    /** Desktop account + gateway independent of temporary WebSocket disconnections. */
    accountScope?: string
    simulatorUrl?: string
  }>
  /** The local conversation identifies the original group and account, including for a reconnect receipt. */
  conversationBinding(botId: string, conversationId: string, receiptId?: string): Promise<BotImBinding | null>
  list(botId: string, before?: string): Promise<BotImBindingPage>
  replacementTargets?(kind: "dm" | "group"): Promise<BotImBinding[]>
  create(
    botId: string,
    kind: "dm" | "group",
    operationId: string,
    // DM: null explicitly requires no existing route. Undefined keeps older callers compatible.
    replace?: BotImReplacement | null,
    selection?: BotGroupContextSelection,
    conversationId?: string,
    dmGroup?: BotDmGroupTarget
  ): Promise<BotImBinding | { kind: "dm_conflict"; message: string }>
  revoke(botId: string, bindingId: string, version: number, conversationId?: string): Promise<BotImBinding>
  /** Remove an inactive record from this device's configuration list, retaining history. */
  remove(botId: string, bindingId: string): Promise<void>
}

/** Local binding ID scopes pages to one IM audience; never use the platform group ID. */
export function botImBrowserScope(
  bindingId: string,
  botId: string,
  executorId = botId,
  threadId?: string
): string {
  const audience = `im-${bindingId}--${botId}`
  // Keep the desktop audience stable; independent peer threads own separate pages.
  if (threadId) return `${audience}--${executorId}--${threadId}`
  return executorId === botId ? audience : `${audience}--${executorId}`
}

/** Private-chat group references only select App groups this Bot belongs to. */
export interface BotGroupTarget {
  id: string
  source: "app"
  name: string
  description: string
  available: boolean
}


export interface BotGroupStageSource {
  threadId: string
  messageId: string
  workId?: string
}

export interface BotStageShareDetails {
  /** Only a published result can be sent with attachment indexes via shareWorkResult. */
  workResult?: { workId: string; messageId: string; files: string[] }
  summary: string
  fingerprint: string
  groupScopeId?: string
  replyBinding?: { id: string; version: number }
}
