import type { BotTask, BotTaskState } from "./contracts"

/** Development simulation only. These DTOs never extend production RemoteImEventV1. */
export interface BotMockBinding {
  simulation: true
  id: string
  botId: string
  kind: "dm" | "group"
  channelKey: string
  label: string
  allowedSenderIds: string[]
  grantVersion: number
  revoked: boolean
  online: boolean
  createdAt: number
}
/** Persisted external source; omitted transport identifies existing local simulations. */
interface BotChannelScope {
  bindingId: string
  grantVersion: number
  conversationId: string
  audienceKey: string
}
interface BotInboundSource extends BotChannelScope {
  transport?: "im"
  /** Host-verified owner DM shares the personal thread and local Bot capabilities. */
  personal?: true
  desktopWorkId?: never
  desktopMessageId?: never
  eventId: string
  messageId: string
  senderId: string
}
/** Desktop-created group work has no upstream event or sender. Its work row is the receipt. */
interface BotDesktopGroupSource extends BotChannelScope {
  transport: "im"
  desktopWorkId: string
  desktopMessageId?: never
  personal?: never
  eventId?: never
  messageId?: never
  senderId?: never
}
/** App-originated handoff, proven by a durable receipt rather than a fabricated IM event. */
interface BotDesktopMessageSource extends BotChannelScope {
  transport: "im"
  desktopMessageId: string
  desktopWorkId?: never
  personal?: never
  eventId?: never
  messageId?: never
  senderId?: never
}
export type BotMockSource = BotInboundSource | BotDesktopGroupSource | BotDesktopMessageSource
export interface CreateBotMockBinding {
  simulation: true
  botId: string
  operationId: string
  kind: "dm" | "group"
  channelKey: string
  label: string
  allowedSenderIds: string[]
}
export interface BotMockEvent {
  simulation: true
  bindingId: string
  eventId: string
  messageId: string
  senderId: string
  text: string
  mentionsBotIds: string[]
  replyToMessageId?: string
}
export interface BotMockEventReceipt {
  eventId: string
  status: "accepted" | "ignored"
  taskId: string | null
  reason: string | null
}
export interface BotMockOutbox {
  mentionMemberRefs?: string[]
  /** Only new, explicit Bot posts opt in. Previously queued payloads keep their wire identity. */
  nativeAt?: true
  /** Display aliases matched to this reply's selected references, never used for routing. */
  replyLabels?: string[]
  mentionText?: string
  mentionOriginEventId?: string
  fromApp?: true
  id: string
  botId: string
  bindingId: string
  conversationId: string
  replyToMessageId: string
  sourceTaskId: string
  fileDeliveryId?: string
  progress?: number
  reasonCode?: string
  retryRequested?: boolean
  /** Frozen wire plan and gateway progress. Only a definite rejection allows a manual retry. */
  textRetry?: BotGroupTextRetry
  receiptVersion?: number
  files?: import("./file-delivery").BotDeliveredFile[]
  workId?: string
  text: string
  state: "pending" | "sending" | "sent" | "accepted" | "unknown" | "blocked" | "failed"
  createdAt: number
}
export interface BotGroupTextRetry {
  /** Number of reminder batches accepted before the primary reply in a combined report. */
  mentionOffset?: number
  /** Index in this attempt's frozen body. A new manual retry starts its own sequence. */
  segmentOffset?: number
  firstSegmentAccepted?: true
  /** A native @ followed by a separately segmented body, or one text delivery. */
  mentionLayout?: "lead" | "text"
  attempt: number
  segments: string[]
}
export interface BotMockFeedEntry {
  mentionError?: string
  mentionLabels?: string[]
  /** A desktop user sent this message to the group through its Bot. */
  fromApp?: true
  retrying?: true
  canRetryText?: boolean
  files?: import("./file-delivery").BotDeliveredFile[]
  threadId?: string
  delivery?: BotFileDeliveryStatus
  id: string
  kind: "user" | "bot"
  text: string
  senderId: string
  replyToMessageId: string | null
  state: BotTaskState | BotMockOutbox["state"] | "ignored"
  workId?: string
  createdAt: number
}
export interface BotMockExecution {
  source: BotMockSource
  threadId: string
  threadInitialized: boolean
  label: string
}
export interface BotMockTransport {
  /** Only this simulated transport boundary may be replaced by a fault fixture. No production sender. */
  send(reply: BotMockOutbox): Promise<"sent" | "unknown">
}
export type BotMockTask = BotTask & { mockSource: BotMockSource }

/** Local projection; never contains platform URLs or recipient credentials. */
export interface BotFileDeliveryStatus {
  retrying?: true
  id: string
  file: import("./file-delivery").BotDeliveredFile
  state: BotMockOutbox["state"]
  progress: number
  reasonCode?: string
}
