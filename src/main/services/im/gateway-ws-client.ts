import {
  BOT_GROUP_CREATE_EXTENSION, BOT_GROUP_CREATE_DIAGNOSTICS, groupCreationReason,
  type GroupCreationUnavailableReason
} from "../../../shared/bots/im-create-group"
import { BOT_GROUP_MENTIONS_EXTENSION, IM_GROUP_MENTIONS_UNAVAILABLE, readGroupMemberPage, type BotImGroupMemberPage } from "../../../shared/bots/im-mentions"
import { ImDeliveryOrder, nextImDeliveryOrder } from "./delivery-order"
import { BOT_IM_FILE_EXTENSION, BOT_IM_FILE_RECEIPTS_EXTENSION, BOT_IM_FILE_PARALLEL_EXTENSION, type BotImFileCommand, type BotImFileResult } from "../../../shared/bots/im-file"
import {
  BOT_IM_EXTENSION,
  assertBotImEvent,
  assertBotImBindingResult,
  type BotImEvent,
  type BotImCommand,
  type BotImBinding,
  type BotImBindingPage
} from "../../../shared/bots/im-channel"
import { randomUUID } from "node:crypto"
import WebSocket from "ws"
import {
  IM_MARKDOWN_REPLY_EXTENSION,
  ImGatewayContractError,
  assertRemoteImCardReceiptV1,
  assertRemoteImEventV1,
  type RemoteImAckV1,
  type RemoteImCardReceiptV1,
  type RemoteImCardSendV1,
  type RemoteImCardUpdateV1,
  type RemoteImEventV1,
  type RemoteImReplyV1
} from "../../../shared/im-gateway-contract"
import type { BuiltinRobotConnectionState, BuiltinRobotRouteStatus } from "../../types"
import type {
  ImExecutionPermitResult,
  ImCardSubmissionResult,
  ImGatewayClientPort,
  ImReplySubmissionResult
} from "./gateway-client"
import { isImGatewayUrlAllowed } from "./gateway-url"
import type { ImEventRecord } from "./event-store"

const CONNECT_TIMEOUT_MS = 10_000
const COMMAND_TIMEOUT_MS = 15_000
const RECONNECT_MAX_MS = 60_000
const AUTHENTICATION_REFRESH_RETRY_MAX_MS = 60_000
const MAX_FRAME_BYTES = 64 * 1024
const MAX_TIMER_DELAY_MS = 2_147_000_000
const DESKTOP_WAIT_EXTENSION = "desktop-wait-v1"
const DEFAULT_ROUTE_SYNC_EXTENSION = "sync-default-route-v1"
const PERMANENT_REPLY_REASON_CODES = new Set([
  "PRINCIPAL_MISMATCH",
  "INVALID_PAYLOAD",
  "ROUTE_NOT_FOUND",
  "REPLY_IDEMPOTENCY_CONFLICT",
  "SEGMENT_INVALID",
  "OUTBOX_INCOMPLETE",
  "PLATFORM_PERMANENT_FAILURE",
  "GROUP_MEMBER_NOT_FOUND",
  "BOT_GROUP_MENTIONS_DISABLED",
  "BINDING_REVOKED",
  "BOT_GROUP_ROUTE_INVALID"
])

interface GatewayEnvelope {
  schemaVersion: 1
  type: string
  messageId?: string
  commandId?: string
  sentAt: string
  payload: Record<string, unknown>
}

export interface ImGatewayWsStatus {
  connectionState: BuiltinRobotConnectionState
  authenticationFailed: boolean
  sessionId: string | null
  principalId: string | null
  lastConnectedAt: string | null
  lastError: string | null
  lastHandshakeStatus: number | null
  lastCloseCode: number | null
  lastCloseReason: string | null
  lastTransportError: string | null
  reconnectAttempt: number
  routes: BuiltinRobotRouteStatus[]
}

export interface ImGatewayWsClientOptions {
  url: () => string | null
  token: () => string | null
  appVersion: string
  capabilities?: string[]
  onRemoteEvent: (event: RemoteImEventV1) => void | Promise<void>
  onBotEvent?: (event: BotImEvent) => void | Promise<void>
  onLeaseRevoked?: (payload: Record<string, unknown>) => void | Promise<void>
  onCardReceipt?: (receipt: RemoteImCardReceiptV1) => void | Promise<void>
  onAuthenticationRequired?: (rejectedToken: string) => boolean | Promise<boolean>
  onRoutesSynchronized?: (
    routes: readonly BuiltinRobotRouteStatus[],
    principalId: string,
    defaultConversationKey: string | null
  ) => void | Promise<void>
  isProactiveRouteConfirmed?: (conversationKey: string, principalId: string) => boolean
  onStatusChange?: (status: ImGatewayWsStatus) => void
  deliveryOrder?: ImDeliveryOrder
  now?: () => number
}

interface PendingCommand<T> {
  resolve: (value: T) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class ImGatewayCommandError extends Error {
  reasonCode?: string
  resultUnknown?: boolean
  permanent?: boolean

  constructor(
    message: string,
    options: { reasonCode?: string; resultUnknown?: boolean; permanent?: boolean } = {}
  ) {
    super(message)
    this.name = "ImGatewayCommandError"
    Object.assign(this, options)
  }
}

class ImGatewayProtocolError extends Error {}
class ImGatewaySessionError extends Error {}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null
}

function positiveInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : null
}

function assertOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string
): void {
  const allowedKeys = new Set(allowed)
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) {
    throw new ImGatewayProtocolError(`${label} has unknown fields`)
  }
}

function diagnosticText(value: string, limit = 240): string | null {
  const text = value.trim()
  if (!text) return null
  return text
    .replace(/Bearer\s+\S+/gi, "Bearer <redacted>")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "<redacted-jwt>")
    .slice(0, limit)
}

function diagnosticCloseReason(value: Buffer): string | null {
  return diagnosticText(value.toString("utf8"), 160)
}

function jwtExpiresAtMs(token: string): number | null {
  const parts = token.split(".")
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")
    const payload = record(JSON.parse(Buffer.from(padded, "base64").toString("utf8")))
    const expiresAtSeconds = payload?.exp
    if (typeof expiresAtSeconds !== "number" || !Number.isFinite(expiresAtSeconds)) return null
    const expiresAtMs = expiresAtSeconds * 1_000
    return Number.isSafeInteger(expiresAtMs) && expiresAtMs > 0 ? expiresAtMs : null
  } catch {
    return null
  }
}

export class ImGatewayWsClient implements ImGatewayClientPort {
  private socket: WebSocket | null = null
  private stopped = true
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private connectTimer: ReturnType<typeof setTimeout> | undefined
  private authenticationRefreshTimer: ReturnType<typeof setTimeout> | undefined
  private authenticationRefreshRetryTimer: ReturnType<typeof setTimeout> | undefined
  private connectionGeneration = 0
  private connectionToken: string | null = null
  private reconnectBlocked = false
  private authenticationRefreshInFlight = false
  private authenticationRefreshRetryAttempt = 0
  private helloCommandId: string | null = null
  private syncCommandId: string | null = null
  /** Set by this connection's WELCOME only; every new connection starts at text. */
  private markdownReplies = false
  private desktopWaitRecovery = false
  private readonly pendingConnections = new Set<() => void>()
  private quitNotice = false
  private botChannel = false
  private botCards = false
  private parallelBotFiles = false
  private botFileReceipts = false
  private groupMentions = false
  private groupCreation = false
  private groupCreateReason?: GroupCreationUnavailableReason
  private readonly memberCommands = new Map<string, PendingCommand<BotImGroupMemberPage>>()
  private botFiles = false
  private readonly fileCommands = new Map<string, PendingCommand<BotImFileResult>>()
  private readonly botCommands = new Map<
    string,
    PendingCommand<BotImBinding | BotImBindingPage> & { request: BotImCommand }
  >()
  private readonly permitCommands = new Map<string, PendingCommand<ImExecutionPermitResult>>()
  private readonly permitCommandByEvent = new Map<string, string>()
  private readonly replyCommands = new Map<string, PendingCommand<ImReplySubmissionResult>>()
  private readonly replyCommandByIdempotencyKey = new Map<string, string>()
  private readonly cardCommands = new Map<string, PendingCommand<ImCardSubmissionResult>>()
  private readonly cardCommandByInteraction = new Map<string, string>()
  /** One command at a time per interaction, in submission order. */
  private readonly cardChains = new Map<string, Promise<void>>()
  private readonly now: () => number
  private status: ImGatewayWsStatus = {
    connectionState: "offline",
    authenticationFailed: false,
    sessionId: null,
    principalId: null,
    lastConnectedAt: null,
    lastError: null,
    lastHandshakeStatus: null,
    lastCloseCode: null,
    lastCloseReason: null,
    lastTransportError: null,
    reconnectAttempt: 0,
    routes: []
  }

  get deliveryOrder(): ImDeliveryOrder | undefined {
    return this.options.deliveryOrder
  }

  constructor(private readonly options: ImGatewayWsClientOptions) {
    this.now = options.now ?? Date.now
  }

  getStatus(): ImGatewayWsStatus {
    return { ...this.status, routes: this.status.routes.map((route) => ({ ...route })) }
  }

  isAuthenticated(): boolean {
    return this.status.connectionState === "online" && Boolean(this.status.sessionId)
  }

  supportsMarkdownReplies(): boolean {
    return this.markdownReplies
  }

  supportsBotCards(): boolean {
    return this.supportsBotChannel() && this.botCards
  }

  supportsParallelBotFiles(): boolean { return this.supportsBotFiles() && this.parallelBotFiles }
  supportsBotFileReceipts(): boolean { return this.supportsBotFiles() && this.botFileReceipts }

  supportsBotFiles(): boolean { return this.supportsBotChannel() && this.botFiles }

  supportsGroupCreation(): boolean { return this.supportsBotChannel() && this.groupCreation }
  groupCreationUnavailableReason(): GroupCreationUnavailableReason | undefined {
    return this.isAuthenticated() ? this.groupCreateReason : undefined
  }
  supportsGroupMentions(): boolean { return this.supportsBotChannel() && this.groupMentions }

  async searchGroupMembers(bindingId: string, expectedVersion: number, keyword: string, offset: number): Promise<BotImGroupMemberPage> {
    if (!this.supportsGroupMentions()) throw new Error(IM_GROUP_MENTIONS_UNAVAILABLE)
    const commandId = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.memberCommands.delete(commandId)
        reject(new Error("查询群成员超时，请稍后重试。"))
      }, COMMAND_TIMEOUT_MS)
      this.memberCommands.set(commandId, { resolve, reject, timer })
      try {
        this.sendCommand("BOT_GROUP_MEMBER_SEARCH", { schemaVersion: 1, bindingId, expectedVersion, keyword, offset }, commandId)
      } catch (error) {
        clearTimeout(timer)
        this.memberCommands.delete(commandId)
        reject(error)
      }
    })
  }

  botFileCommand(request: BotImFileCommand): Promise<BotImFileResult> {
    if (!this.supportsBotFiles()) return Promise.reject(new ImGatewayCommandError("当前网关不支持发送附件，请升级网关", { permanent: true }))
    const commandId = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fileCommands.delete(commandId)
        // Retrying begin checks the durable outbox before uploading or posting again.
        reject(new ImGatewayCommandError("附件传输确认超时，稍后重试"))
      }, request.action === "finish" ? 300_000 : COMMAND_TIMEOUT_MS)
      this.fileCommands.set(commandId, { resolve, reject, timer })
      try { this.sendCommand("BOT_FILE_COMMAND", request, commandId) }
      catch (error) {
        clearTimeout(timer); this.fileCommands.delete(commandId)
        reject(error)
      }
    })
  }

  isReconnectBlocked(): boolean {
    return this.reconnectBlocked
  }

  supportsWorkRestart(): boolean {
    return this.supportsBotChannel() && this.quitNotice
  }

  announceAppQuit(bindings: () => { id: string; version: number; running: number }[]): void {
    if (!this.quitNotice || !this.supportsBotChannel()) return
    this.quitNotice = false
    const targets = bindings()
    if (targets.length) this.sendCommand("BOT_BINDING_COMMAND", { action: "app_quit", targets })
  }

  supportsBotChannel(): boolean {
    return this.isAuthenticated() && this.botChannel
  }

  botBindingCommand(
    request: BotImCommand,
    commandId: string = randomUUID()
  ): Promise<BotImBinding | BotImBindingPage> {
    if (!this.supportsBotChannel())
      return Promise.reject(
        new ImGatewayCommandError("网关尚未启用 Bot 接入", {
          reasonCode: "BOT_CHANNEL_UNAVAILABLE"
        })
      )
    if ((request.action === "create_group" || (request.action === "create" && request.provision)) &&
        !this.supportsGroupCreation()) {
      return Promise.reject(new ImGatewayCommandError("当前网关不支持创建招乎群，请使用绑定指令。", {
        reasonCode: "BOT_GROUP_CREATE_DISABLED"
      }))
    }
    if (this.botCommands.has(commandId)) return Promise.reject(new Error("该绑定操作正在处理中"))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.botCommands.delete(commandId)
        reject(
          request.action === "create_group"
            ? new ImGatewayCommandError("创建招乎群超时", { reasonCode: "GROUP_CREATE_TIMEOUT", resultUnknown: true })
            : new ImGatewayCommandError("绑定操作结果尚未确认，请刷新后重试", { resultUnknown: true })
        )
      }, request.action === "create_group" ? 30_000 : COMMAND_TIMEOUT_MS)
      this.botCommands.set(commandId, { resolve, reject, timer, request })
      try {
        this.sendCommand(
          "BOT_BINDING_COMMAND",
          request as unknown as Record<string, unknown>,
          commandId
        )
      } catch (error) {
        clearTimeout(timer)
        this.botCommands.delete(commandId)
        reject(error instanceof Error ? error : new Error("绑定操作发送失败"))
      }
    })
  }

  acquireBotPermit(
    event: Pick<ImEventRecord, "eventId" | "leaseId">
  ): Promise<ImExecutionPermitResult> {
    return this.requestPermit("EXECUTION_PERMIT_ACQUIRE", event)
  }
  renewBotPermit(
    event: Pick<ImEventRecord, "eventId" | "leaseId">
  ): Promise<ImExecutionPermitResult> {
    return this.requestPermit("EXECUTION_PERMIT_RENEW", event)
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.connect()
  }

  stop(): void {
    this.disconnect(false)
  }

  private disconnect(reconnecting: boolean): void {
    this.stopped = !reconnecting
    this.connectionGeneration += 1
    this.connectionToken = null
    this.authenticationRefreshInFlight = false
    this.authenticationRefreshRetryAttempt = 0
    this.helloCommandId = null
    this.syncCommandId = null
    this.markdownReplies = false
    this.botChannel = false
    this.botCards = false
    this.groupMentions = false
    this.groupCreation = false
    this.groupCreateReason = undefined
    this.botFiles = false
    this.parallelBotFiles = false
    this.botFileReceipts = false
    this.clearTimers()
    this.rejectPending(
      new ImGatewayCommandError("统一机器人连接已断开", { reasonCode: "DESKTOP_OFFLINE" })
    )
    const socket = this.socket
    this.socket = null
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.close(1000, "client disconnect")
    this.updateStatus({
      connectionState: "offline",
      sessionId: null,
      principalId: null,
      routes: []
    })
  }

  reconnect(): void {
    this.disconnect(true)
    this.reconnectBlocked = false
    this.reconnectAttempt = 0
    this.connect()
  }

  async sendAcknowledgement(ack: RemoteImAckV1): Promise<void> {
    this.sendCommand("EVENT_ACK", ack as unknown as Record<string, unknown>)
  }

  acquireExecutionPermit(event: ImEventRecord, waitKey?: string): Promise<ImExecutionPermitResult> {
    return this.requestPermit("EXECUTION_PERMIT_ACQUIRE", event, waitKey)
  }

  private waitForConnection(signal?: AbortSignal, expectedSession?: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const check = (): void => {
        const closed = this.stopped || this.reconnectBlocked || this.status.authenticationFailed ||
          (expectedSession && expectedSession !== this.status.sessionId)
        if (!closed && !signal?.aborted && !this.isAuthenticated()) return
        this.pendingConnections.delete(check)
        signal?.removeEventListener("abort", check)
        if (signal?.aborted) reject(signal.reason)
        else if (closed) reject(new ImGatewayCommandError("招乎连接已关闭", { reasonCode: "DESKTOP_OFFLINE" }))
        else resolve()
      }
      this.pendingConnections.add(check)
      signal?.addEventListener("abort", check, { once: true })
      check()
    })
  }

  async renewExecutionPermit(event: ImEventRecord, wait?: {
    key: string
    signal: AbortSignal
  }): Promise<ImExecutionPermitResult> {
    if (!wait || event.state !== "waiting_desktop")
      return this.requestPermit("EXECUTION_PERMIT_RENEW", event)
    // Only a live local interaction may wait for WELCOME + SYNC. Never replay an execution.
    for (;;) {
      await this.waitForConnection(wait.signal)
      wait.signal.throwIfAborted()
      if (!this.isAuthenticated()) continue
      const { sessionId, principalId, routes } = this.status
      if (event.principalId !== principalId) return { status: "denied", reasonCode: "PRINCIPAL_MISMATCH" }
      if (!routes.some(r => r.state === "active" && r.principalId === principalId &&
          r.conversationKey === event.conversationKey)) return { status: "denied", reasonCode: "BINDING_REVOKED" }
      const changed = (): boolean => !this.isAuthenticated() || sessionId !== this.status.sessionId
      try {
        const result = await this.requestPermit("EXECUTION_PERMIT_RENEW", event, wait.key)
        if (result.status === "denied" && result.reasonCode !== "DESKTOP_OFFLINE") return result
        if (changed()) continue
        return { ...result, sessionId: sessionId! }
      } catch (error) {
        if (changed() && error instanceof ImGatewayCommandError &&
            (error.reasonCode === "DESKTOP_OFFLINE" || error.reasonCode === "AUTH_REQUIRED")) continue
        throw error
      }
    }
  }

  confirmDesktopResume(event: ImEventRecord, sessionId?: string): boolean {
    if (!this.isAuthenticated() || this.status.sessionId !== sessionId) return false
    if (this.desktopWaitRecovery)
      this.sendCommand("EVENT_ACK", { type: "accepted", eventId: event.eventId, leaseId: event.leaseId })
    return true
  }

  /**
   * A card never blocks its gate. Every failure here resolves to `rejected`
   * instead of throwing, because the caller has already published the text and
   * short code that actually answer the request — a thrown error would only
   * tempt a caller into treating a cosmetic failure as a fatal one.
   */
  sendCard(card: RemoteImCardSendV1, switchCardOrder?: number): Promise<ImCardSubmissionResult> {
    if (card.mentionMemberRefs && !this.supportsGroupMentions())
      return Promise.resolve({ state: "rejected", reasonCode: "BOT_GROUP_MENTIONS_DISABLED" })
    return this.submitCard(
      "CARD_SEND",
      card.interactionId,
      card as unknown as Record<string, unknown>,
      switchCardOrder
    )
  }

  updateCard(update: RemoteImCardUpdateV1): Promise<ImCardSubmissionResult> {
    return this.submitCard(
      "CARD_UPDATE",
      update.interactionId,
      update as unknown as Record<string, unknown>
    )
  }

  async acknowledgeCardReceipt(receiptId: string): Promise<void> {
    this.sendCommand("CARD_RECEIPT_ACK", { receiptId })
  }

  private submitCard(
    type: "CARD_SEND" | "CARD_UPDATE",
    interactionId: string,
    payload: Record<string, unknown>,
    switchCardOrder?: number
  ): Promise<ImCardSubmissionResult> {
    if (!this.isAuthenticated()) {
      return Promise.resolve({ state: "rejected", reasonCode: "DESKTOP_OFFLINE" })
    }
    // Queued behind whatever is already in flight for this interaction rather
    // than refused. A card's send and its terminal update routinely overlap —
    // the desktop can resolve a gate during the send round trip — and refusing
    // the update dropped it for good, leaving a decided request showing live
    // buttons in Zhaohu forever.
    const previous = this.cardChains.get(interactionId) ?? Promise.resolve()
    const admission = type === "CARD_SEND" && this.deliveryOrder
      ? this.deliveryOrder.acquire(String(payload.conversationKey), switchCardOrder === undefined ? "card" : "switch", switchCardOrder ?? nextImDeliveryOrder())
      : undefined
    const chained = Promise.all([previous.catch(() => undefined), admission])
      .then(async ([, release]) => {
        let result: ImCardSubmissionResult
        try {
          result = await this.sendCardCommand(type, interactionId, payload)
        } finally {
          // The gateway now owns platform delivery and its retries. Only the card's
          // own update needs the platform receipt; other messages can be admitted.
          release?.()
        }
        if (type !== "CARD_SEND" || result.state !== "accepted" || !this.supportsBotCards())
          return result
        return this.waitForCardDelivery(interactionId)
      }, (): ImCardSubmissionResult => ({ state: "rejected", reasonCode: "DESKTOP_OFFLINE" }))
    const link = chained.then(
      () => undefined,
      () => undefined
    )
    this.cardChains.set(interactionId, link)
    // Dropped once nothing is queued behind it. Without this the map keeps one
    // entry per interaction for the life of the connection, and a desktop that
    // stays open for weeks accumulates every card it has ever published.
    void link.then(() => {
      if (this.cardChains.get(interactionId) === link) this.cardChains.delete(interactionId)
    })
    return chained
  }

  private async waitForCardDelivery(interactionId: string): Promise<ImCardSubmissionResult> {
    const deadline = Date.now() + 15_000
    for (let attempt = 0; attempt < 10 && Date.now() < deadline; attempt++) {
      if (!this.isAuthenticated()) break
      const result = await this.sendCardCommand(
        "CARD_STATUS",
        interactionId,
        { interactionId },
        Math.min(3_000, deadline - Date.now())
      )
      if (result.state === "rejected")
        return {
          ...result,
          resultUnknown:
            result.resultUnknown ||
            ![
              "CARD_DELIVERY_FAILED",
              "CARD_SEND_NOT_FOUND",
              "BOT_CARD_ROUTE_INVALID",
              "ROUTE_NOT_FOUND"
            ].includes(result.reasonCode ?? "")
        }
      if (result.deliveryState === "sent") return result
      if (result.deliveryState !== "pending") break
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
    // Queued or unknown: keep the interaction live and expose the text answer path.
    return { state: "rejected", reasonCode: "CARD_DELIVERY_PENDING", resultUnknown: true }
  }

  private sendCardCommand(
    type: "CARD_SEND" | "CARD_UPDATE" | "CARD_STATUS",
    interactionId: string,
    payload: Record<string, unknown>,
    timeoutMs = COMMAND_TIMEOUT_MS
  ): Promise<ImCardSubmissionResult> {
    if (!this.isAuthenticated()) {
      return Promise.resolve({
        state: "rejected",
        reasonCode: "DESKTOP_OFFLINE",
        resultUnknown: type === "CARD_STATUS"
      })
    }
    return new Promise<ImCardSubmissionResult>((resolve) => {
      const commandId = randomUUID()
      const settle = (result: ImCardSubmissionResult): void => {
        this.cardCommands.delete(commandId)
        if (this.cardCommandByInteraction.get(interactionId) === commandId) {
          this.cardCommandByInteraction.delete(interactionId)
        }
        resolve(result)
      }
      const timer = setTimeout(
        () =>
          settle({ state: "rejected", reasonCode: "GATEWAY_CARD_TIMEOUT", resultUnknown: true }),
        timeoutMs
      )
      this.cardCommands.set(commandId, {
        resolve: (result) => {
          clearTimeout(timer)
          settle(result)
        },
        reject: (error) => {
          clearTimeout(timer)
          // Reached through rejectPending on a dropped connection: the command
          // was already sent, so the outcome is unknown rather than negative.
          settle({
            state: "rejected",
            reasonCode: (error as ImGatewayCommandError).reasonCode ?? "GATEWAY_CARD_FAILED",
            resultUnknown: true
          })
        },
        timer
      })
      this.cardCommandByInteraction.set(interactionId, commandId)
      try {
        this.sendCommand(type, payload, commandId)
      } catch {
        clearTimeout(timer)
        settle({
          state: "rejected",
          reasonCode: "GATEWAY_CARD_FAILED",
          resultUnknown: type === "CARD_STATUS"
        })
      }
    })
  }

  private resolveCard(payload: Record<string, unknown>, commandId: string | null): void {
    if (!commandId) throw new ImGatewayProtocolError("Card result is missing correlation fields")
    const pending = this.cardCommands.get(commandId)
    if (!pending) return
    assertOnlyKeys(
      payload,
      ["interactionId", "state", "reasonCode", "deliveryState"],
      "CARD_ACCEPTED payload"
    )
    const interactionId = nonEmptyString(payload.interactionId)
    if (!interactionId || this.cardCommandByInteraction.get(interactionId) !== commandId) {
      throw new ImGatewayProtocolError("Card result correlation does not match")
    }
    const state = String(payload.state ?? "").toUpperCase()
    if (state !== "ACCEPTED" && state !== "REJECTED") {
      throw new ImGatewayProtocolError("Card result has an invalid state")
    }
    const delivery = payload.deliveryState
    if (delivery !== undefined && !["PENDING", "SENT", "UNKNOWN"].includes(String(delivery)))
      throw new ImGatewayProtocolError("Card result has an invalid delivery state")
    const deliveryFields =
      delivery === undefined
        ? {}
        : {
            deliveryState: String(delivery).toLowerCase() as "pending" | "sent" | "unknown",
            ...(delivery === "UNKNOWN" ? { resultUnknown: true } : {})
          }
    pending.resolve(
      state === "ACCEPTED"
        ? { state: "accepted", ...deliveryFields }
        : {
            state: "rejected",
            reasonCode: nonEmptyString(payload.reasonCode) ?? "CARD_REJECTED",
            ...deliveryFields
          }
    )
  }

  /**
   * Retires a receipt this desktop can never read.
   *
   * The id is taken from the payload that just failed validation, which is the
   * only place it exists. That is safe because the gateway verifies the
   * acknowledging principal owns the receipt: an id that is malformed or
   * someone else's is refused there rather than retiring anything.
   */
  private async discardUnreadableReceipt(
    payload: Record<string, unknown>,
    error: unknown
  ): Promise<void> {
    const receiptId = nonEmptyString(record(payload.receipt)?.receiptId)
    console.warn(
      "[IM Gateway] card-receipt:unreadable",
      error instanceof Error ? error.message : "unknown",
      receiptId ? "discarding" : "no receiptId to discard"
    )
    if (!receiptId) return
    try {
      await this.acknowledgeCardReceipt(receiptId)
    } catch (ackError) {
      // The next delivery tries again; nothing here is worth failing over.
      console.warn(
        "[IM Gateway] card-receipt:discard-failed",
        ackError instanceof Error ? ackError.message : "unknown"
      )
    }
  }

  submitReply(reply: RemoteImReplyV1): Promise<ImReplySubmissionResult> {
    if ((reply.message.mentionMemberRefs || reply.message.mentionOriginEventId) && !this.supportsGroupMentions()) {
      return Promise.reject(new ImGatewayCommandError(IM_GROUP_MENTIONS_UNAVAILABLE, {
        permanent: true, reasonCode: "BOT_GROUP_MENTIONS_DISABLED"
      }))
    }
    const principalId = this.status.principalId
    if (
      !reply.eventId &&
      (!this.isAuthenticated() ||
        !principalId ||
        this.options.isProactiveRouteConfirmed?.(reply.conversationKey, principalId) === false)
    ) {
      return Promise.reject(
        new ImGatewayCommandError("统一机器人正在同步会话路由", {
          reasonCode: "ROUTE_SYNC_PENDING"
        })
      )
    }
    if (this.replyCommandByIdempotencyKey.has(reply.idempotencyKey)) {
      return Promise.reject(
        new ImGatewayCommandError("同一回复正在等待网关确认", {
          reasonCode: "REPLY_IDEMPOTENCY_CONFLICT"
        })
      )
    }
    return new Promise<ImReplySubmissionResult>((resolve, reject) => {
      const commandId = randomUUID()
      const timer = setTimeout(() => {
        this.replyCommands.delete(commandId)
        this.replyCommandByIdempotencyKey.delete(reply.idempotencyKey)
        reject(
          new ImGatewayCommandError("网关回复确认超时", {
            reasonCode: "GATEWAY_REPLY_TIMEOUT"
          })
        )
      }, COMMAND_TIMEOUT_MS)
      this.replyCommands.set(commandId, { resolve, reject, timer })
      this.replyCommandByIdempotencyKey.set(reply.idempotencyKey, commandId)
      try {
        this.sendCommand("REMOTE_REPLY", reply as unknown as Record<string, unknown>, commandId)
      } catch (error) {
        clearTimeout(timer)
        this.replyCommands.delete(commandId)
        this.replyCommandByIdempotencyKey.delete(reply.idempotencyKey)
        reject(error instanceof Error ? error : new Error("无法发送远程回复"))
      }
    })
  }

  private requestPermit(
    type: "EXECUTION_PERMIT_ACQUIRE" | "EXECUTION_PERMIT_RENEW",
    event: Pick<ImEventRecord, "eventId" | "leaseId">,
    waitKey?: string
  ): Promise<ImExecutionPermitResult> {
    if (this.permitCommandByEvent.has(event.eventId)) {
      return Promise.resolve({ status: "denied", reasonCode: "PERMIT_DENIED" })
    }
    return new Promise<ImExecutionPermitResult>((resolve, reject) => {
      const commandId = randomUUID()
      const timer = setTimeout(() => {
        this.permitCommands.delete(commandId)
        this.permitCommandByEvent.delete(event.eventId)
        resolve({ status: "denied", reasonCode: "DESKTOP_OFFLINE" })
      }, COMMAND_TIMEOUT_MS)
      this.permitCommands.set(commandId, { resolve, reject, timer })
      this.permitCommandByEvent.set(event.eventId, commandId)
      try {
        this.sendCommand(
          type,
          {
            eventId: event.eventId,
            lastLeaseId: event.leaseId,
            ...(this.desktopWaitRecovery && waitKey ? { waitKey } : {})
          },
          commandId
        )
      } catch {
        clearTimeout(timer)
        this.permitCommands.delete(commandId)
        this.permitCommandByEvent.delete(event.eventId)
        resolve({ status: "denied", reasonCode: "DESKTOP_OFFLINE" })
      }
    })
  }

  private connect(): void {
    if (this.stopped || this.reconnectBlocked) return
    const generation = ++this.connectionGeneration
    this.helloCommandId = null
    this.syncCommandId = null
    this.markdownReplies = false
    this.botChannel = false
    this.botCards = false
    this.groupMentions = false
    this.groupCreation = false
    this.groupCreateReason = undefined
    this.botFiles = false
    this.parallelBotFiles = false
    this.botFileReceipts = false
    const url = this.options.url()?.trim()
    const token = this.options.token()?.trim()
    if (!url || !token) {
      this.updateStatus({
        connectionState: "error",
        sessionId: null,
        principalId: null,
        routes: [],
        lastError: !token ? "未登录，无法连接统一机器人。" : "统一机器人网关地址未配置。"
      })
      return
    }
    if (!isImGatewayUrlAllowed(url)) {
      this.updateStatus({
        connectionState: "error",
        sessionId: null,
        principalId: null,
        routes: [],
        lastError: "统一机器人网关必须使用 WSS（仅本机调试允许 WS）。"
      })
      return
    }
    this.updateStatus({
      connectionState: "connecting",
      authenticationFailed: false,
      lastError: null,
      lastHandshakeStatus: null,
      lastTransportError: null,
      sessionId: null,
      principalId: null,
      routes: []
    })
    const tokenExpiresAt = jwtExpiresAtMs(token)
    if (tokenExpiresAt !== null && tokenExpiresAt <= this.now()) {
      console.info("[IM Gateway] token-refresh:preflight", {
        expiresAt: new Date(tokenExpiresAt).toISOString(),
        expired: true
      })
      this.beginAuthenticationRefresh(token, generation, null, "preflight")
      return
    }
    let socket: WebSocket
    try {
      socket = new WebSocket(url, {
        headers: { Authorization: `Bearer ${token}` },
        handshakeTimeout: CONNECT_TIMEOUT_MS,
        maxPayload: MAX_FRAME_BYTES
      })
    } catch {
      this.failConnection("无法建立统一机器人连接。")
      return
    }
    this.socket = socket
    this.connectionToken = token
    this.connectTimer = setTimeout(() => {
      if (
        this.connectionGeneration === generation &&
        this.socket === socket &&
        this.status.connectionState !== "online"
      ) {
        socket.terminate()
      }
    }, CONNECT_TIMEOUT_MS)
    socket.on("open", () => {
      if (this.connectionGeneration !== generation || this.socket !== socket) {
        socket.close(1000, "stale connection")
        return
      }
      this.updateStatus({ lastHandshakeStatus: 101 })
      this.helloCommandId = this.sendEnvelope("HELLO", {
        appVersion: this.options.appVersion,
        capabilities: this.options.capabilities ?? ["inbox", "feature", "scheduler", "hitl"],
        // Asking is safe on every gateway: released ones ignore extensions they
        // do not know, and only a gateway that knows this one answers it.
        protocolExtensions: [
          DEFAULT_ROUTE_SYNC_EXTENSION,
          DESKTOP_WAIT_EXTENSION,
          IM_MARKDOWN_REPLY_EXTENSION,
          ...(this.options.onBotEvent ? [BOT_IM_EXTENSION, BOT_GROUP_MENTIONS_EXTENSION, BOT_GROUP_CREATE_EXTENSION, BOT_GROUP_CREATE_DIAGNOSTICS, "bot-quit-v1", "bot-cards-v1", BOT_IM_FILE_EXTENSION, BOT_IM_FILE_RECEIPTS_EXTENSION, BOT_IM_FILE_PARALLEL_EXTENSION] : [])
        ]
      })
    })
    socket.on("message", (data) => {
      if (this.connectionGeneration !== generation || this.socket !== socket) return
      if (Buffer.byteLength(data as Buffer) > MAX_FRAME_BYTES) {
        socket.close(1009, "frame too large")
        return
      }
      this.handleMessage(String(data)).catch((error) => {
        if (this.connectionGeneration !== generation || this.socket !== socket) return
        const invalidPayload =
          error instanceof SyntaxError ||
          error instanceof ImGatewayProtocolError ||
          error instanceof ImGatewayContractError
        socket.close(
          invalidPayload ? 1007 : 1011,
          invalidPayload ? "invalid payload" : "processing failed"
        )
      })
    })
    socket.on("error", (error) => {
      if (this.connectionGeneration !== generation || this.socket !== socket) return
      if (this.status.authenticationFailed || this.authenticationRefreshInFlight) return
      this.updateStatus({
        lastError: "统一机器人连接异常。",
        lastTransportError: diagnosticText(error.message)
      })
    })
    socket.on("unexpected-response", (_request, response) => {
      if (this.connectionGeneration !== generation || this.socket !== socket) return
      this.updateStatus({ lastHandshakeStatus: response.statusCode })
      if (response.statusCode === 401) {
        this.handleAuthenticationRequired()
        return
      }
      const authenticationFailed = response.statusCode === 403
      this.updateStatus({
        connectionState: "error",
        authenticationFailed,
        sessionId: null,
        principalId: null,
        routes: [],
        lastError: authenticationFailed
          ? "登录失效，请重新登录。"
          : `统一机器人网关拒绝连接（${response.statusCode}）。`
      })
      socket.terminate()
    })
    socket.on("close", (code, reason) => {
      if (this.connectionGeneration !== generation || this.socket !== socket) return
      this.socket = null
      this.connectionToken = null
      this.helloCommandId = null
      this.syncCommandId = null
      if (this.connectTimer) clearTimeout(this.connectTimer)
      this.connectTimer = undefined
      this.stopHeartbeat()
      this.stopAuthenticationRefreshTimer()
      this.updateStatus({
        lastCloseCode: code,
        lastCloseReason: diagnosticCloseReason(reason)
      })
      this.rejectPending(
        new ImGatewayCommandError("统一机器人连接已中断", { reasonCode: "DESKTOP_OFFLINE" })
      )
      if (this.stopped) return
      if (this.authenticationRefreshInFlight || this.authenticationRefreshRetryTimer) return
      if (this.reconnectBlocked) {
        this.updateStatus({
          connectionState: "error",
          sessionId: null,
          principalId: null,
          routes: []
        })
        return
      }
      if (this.status.authenticationFailed) {
        this.updateStatus({
          connectionState: "error",
          sessionId: null,
          principalId: null,
          routes: []
        })
        return
      }
      this.updateStatus({
        connectionState: "offline",
        sessionId: null,
        principalId: null,
        routes: []
      })
      this.scheduleReconnect()
    })
  }

  private async handleMessage(raw: string): Promise<void> {
    const parsed = record(JSON.parse(raw))
    const payload = record(parsed?.payload)
    const type = nonEmptyString(parsed?.type)
    const commandId = nonEmptyString(parsed?.commandId)
    const messageId = nonEmptyString(parsed?.messageId)
    const sentAt = nonEmptyString(parsed?.sentAt)
    if (
      parsed?.schemaVersion !== 1 ||
      !payload ||
      !type ||
      !sentAt ||
      !Number.isFinite(Date.parse(sentAt))
    ) {
      throw new ImGatewayProtocolError("Invalid gateway envelope")
    }
    assertOnlyKeys(
      parsed,
      ["schemaVersion", "type", "commandId", "messageId", "sentAt", "payload"],
      "Gateway envelope"
    )
    switch (type) {
      case "WELCOME": {
        assertOnlyKeys(
          payload,
          [
            "sessionId",
            "principalId",
            "serverTime",
            "heartbeatIntervalSeconds",
            "protocolExtensions",
            "groupCreationUnavailableReason"
          ],
          "WELCOME payload"
        )
        if (!commandId || commandId !== this.helloCommandId) {
          throw new ImGatewayProtocolError("WELCOME correlation does not match")
        }
        this.helloCommandId = null
        const sessionId = nonEmptyString(payload.sessionId)
        const principalId = nonEmptyString(payload.principalId)
        const serverTime = nonEmptyString(payload.serverTime)
        const heartbeatIntervalSeconds = positiveInteger(payload.heartbeatIntervalSeconds)
        const extensions = payload.protocolExtensions
        if (
          !sessionId ||
          !principalId ||
          !serverTime ||
          !Number.isFinite(Date.parse(serverTime)) ||
          !heartbeatIntervalSeconds ||
          heartbeatIntervalSeconds < 5 ||
          heartbeatIntervalSeconds > 300 ||
          (extensions !== undefined &&
            (!Array.isArray(extensions) ||
              extensions.some((extension) => typeof extension !== "string")))
        ) {
          throw new ImGatewayProtocolError("WELCOME payload is invalid")
        }
        this.botChannel = Boolean(
          this.options.onBotEvent &&
          Array.isArray(extensions) &&
          extensions.includes(BOT_IM_EXTENSION)
        )
        this.groupCreation = this.botChannel && Array.isArray(extensions) && extensions.includes(BOT_GROUP_CREATE_EXTENSION)
        this.groupCreateReason = this.options.onBotEvent && !this.groupCreation
          ? groupCreationReason(payload.groupCreationUnavailableReason) : undefined
        if (this.options.onBotEvent) {
          console.log(`[IM] Bot capabilities: sessionId=${sessionId}, botChannel=${this.botChannel}, groupCreateNegotiated=${this.groupCreation}, groupCreateReason=${this.groupCreateReason ?? "OK"}`)
        }
        this.desktopWaitRecovery = Array.isArray(extensions) && extensions.includes(DESKTOP_WAIT_EXTENSION)
        this.groupMentions = this.botChannel && Array.isArray(extensions) && extensions.includes(BOT_GROUP_MENTIONS_EXTENSION)
        this.quitNotice = this.botChannel && Array.isArray(extensions) && extensions.includes("bot-quit-v1")
        this.parallelBotFiles = Array.isArray(extensions) && extensions.includes(BOT_IM_FILE_PARALLEL_EXTENSION)
        this.botFileReceipts = Array.isArray(extensions) && extensions.includes(BOT_IM_FILE_RECEIPTS_EXTENSION)
        this.botFiles = this.botChannel && Array.isArray(extensions) && extensions.includes(BOT_IM_FILE_EXTENSION)
        this.botCards =
          this.botChannel && Array.isArray(extensions) && extensions.includes("bot-cards-v1")
        this.markdownReplies =
          Array.isArray(extensions) && extensions.includes(IM_MARKDOWN_REPLY_EXTENSION)
        console.log(
          `[IM] Gateway session ${sessionId}: Agent replies go out as ${this.markdownReplies ? "markdown" : "text"}.`
        )
        if (this.connectTimer) clearTimeout(this.connectTimer)
        this.connectTimer = undefined
        this.reconnectAttempt = 0
        this.authenticationRefreshInFlight = false
        this.authenticationRefreshRetryAttempt = 0
        this.stopAuthenticationRefreshRetryTimer()
        this.updateStatus({
          // The session is authenticated, but durable replies must not drain
          // until SYNC_STATE has reconciled the gateway's authoritative route.
          connectionState: "connecting",
          authenticationFailed: false,
          sessionId,
          principalId,
          lastConnectedAt: new Date(this.now()).toISOString(),
          lastError: null,
          reconnectAttempt: 0
        })
        this.startHeartbeat(heartbeatIntervalSeconds)
        this.scheduleAuthenticationRefresh()
        this.syncCommandId = this.sendEnvelope("SYNC_REQUEST", {})
        return
      }
      case "BOT_GROUP_MEMBER_SEARCH_RESULT": {
        const pending = commandId ? this.memberCommands.get(commandId) : undefined
        if (!pending || !commandId) return
        clearTimeout(pending.timer)
        this.memberCommands.delete(commandId)
        try {
          pending.resolve(readGroupMemberPage(payload))
        } catch (error) {
          pending.reject(error as Error)
        }
        return
      }
      case "BOT_FILE_RESULT": {
        const pending = commandId ? this.fileCommands.get(commandId) : undefined
        if (!pending || !commandId) return
        if (!["uploading", "accepted", "aborted", "unknown", "failed", "sent", "receipts"].includes(String(payload.state)) ||
            (payload.uploadId !== undefined && !nonEmptyString(payload.uploadId)) ||
            (payload.version !== undefined && (!Number.isSafeInteger(payload.version) || Number(payload.version) < 0)) ||
            (payload.offset !== undefined && (!Number.isSafeInteger(payload.offset) || Number(payload.offset) < 0)))
          throw new ImGatewayProtocolError("附件回执格式无效")
        if (payload.state === "receipts" && (!Array.isArray(payload.receipts) || payload.receipts.length > 16 ||
            payload.receipts.some((item: unknown) => {
              if (!item || typeof item !== "object") return true
              const receipt = item as Record<string, unknown>
              return (receipt.version !== undefined && (!Number.isSafeInteger(receipt.version) || Number(receipt.version) < 0)) || !nonEmptyString(receipt.deliveryId) || String(receipt.deliveryId).length > 128 ||
                !["accepted", "sent", "failed", "unknown", "missing"].includes(String(receipt.state)) ||
                (receipt.reasonCode !== undefined && (typeof receipt.reasonCode !== "string" || !/^[A-Z0-9_]{1,80}$/.test(receipt.reasonCode)))
            }))) throw new ImGatewayProtocolError("附件送达回执格式无效")
        clearTimeout(pending.timer); this.fileCommands.delete(commandId)
        pending.resolve(payload as unknown as BotImFileResult)
        break
      }
      case "BOT_BINDING_RESULT": {
        const pending = commandId ? this.botCommands.get(commandId) : undefined
        if (!pending || !commandId) return
        assertBotImBindingResult(payload)
        const request = pending.request
        if (
          request.action === "list"
            ? !("items" in payload) ||
              (payload.items as BotImBinding[]).some((binding) => binding.botId !== request.botId)
            : "items" in payload ||
              (request.action === "create"
                ? payload.botId !== request.botId || payload.kind !== request.kind
                : payload.id !== request.bindingId)
        )
          throw new ImGatewayProtocolError("Bot binding result correlation does not match")
        clearTimeout(pending.timer)
        this.botCommands.delete(commandId)
        pending.resolve(payload)
        return
      }
      case "BOT_EVENT": {
        if (!this.botChannel || !messageId || !this.options.onBotEvent)
          throw new ImGatewayProtocolError("Bot channel was not negotiated")
        assertBotImEvent(payload)
        if (payload.event.principalId !== this.status.principalId)
          throw new ImGatewayProtocolError("Bot event principal does not match WELCOME")
        await this.options.onBotEvent(payload)
        return
      }
      case "REMOTE_EVENT": {
        if (!messageId) throw new ImGatewayProtocolError("REMOTE_EVENT missing messageId")
        assertOnlyKeys(payload, ["event"], "REMOTE_EVENT payload")
        const event = record(payload.event) as unknown
        assertRemoteImEventV1(event)
        if (!this.status.principalId || event.principalId !== this.status.principalId) {
          throw new ImGatewayProtocolError("REMOTE_EVENT principal does not match WELCOME")
        }
        await this.options.onRemoteEvent(event)
        return
      }
      case "PERMIT_RESULT":
        this.resolvePermit(payload, commandId)
        return
      case "CARD_ACCEPTED":
        this.resolveCard(payload, commandId)
        return
      case "CARD_RECEIPT": {
        // Never fatal. A card is an affordance; a receipt the desktop cannot
        // read is a lost button press, not a reason to drop the session that
        // carries every approval, reply and permit. Closing the socket here
        // also could not recover: the receipt is redelivered until it is
        // acknowledged, so a single unreadable one would cycle the connection
        // for as long as it existed.
        let receipt: RemoteImCardReceiptV1
        try {
          if (!messageId) throw new ImGatewayProtocolError("CARD_RECEIPT missing messageId")
          assertOnlyKeys(payload, ["receipt"], "CARD_RECEIPT payload")
          const candidate = record(payload.receipt) as unknown
          assertRemoteImCardReceiptV1(candidate)
          receipt = candidate
        } catch (error) {
          // Failing the contract is permanent: the same bytes will not parse on
          // the next delivery, and the gateway redelivers without a cap. Left
          // unacknowledged this becomes a receipt retried every five minutes for
          // the life of the row — which is what a desktop one version behind a
          // new card kind would do to itself. Acknowledge it and drop it.
          await this.discardUnreadableReceipt(payload, error)
          return
        }
        try {
          // Deliberately not acknowledged: a receipt addressed to someone else
          // is not this desktop's to retire, and the gateway refuses the
          // acknowledgement anyway. Redelivery is the correct outcome.
          if (!this.status.principalId || receipt.principalId !== this.status.principalId) {
            throw new ImGatewayProtocolError("CARD_RECEIPT principal does not match WELCOME")
          }
          // A stored card receipt may arrive between WELCOME and SYNC_STATE.
          // Do not let it retire a question against the previous route snapshot.
          const session = this.status.sessionId
          if (!session) return
          if (!this.isAuthenticated()) await this.waitForConnection(undefined, session)
          if (this.status.sessionId !== session || !this.isAuthenticated()) return
          await this.options.onCardReceipt?.(receipt)
        } catch (error) {
          console.warn(
            "[IM Gateway] card-receipt:rejected",
            error instanceof Error ? error.message : "unknown"
          )
        }
        return
      }
      case "REPLY_ACCEPTED":
      case "REPLY_RESULT":
        this.resolveReply(payload, commandId)
        return
      case "SYNC_STATE":
        if (!commandId || commandId !== this.syncCommandId) {
          throw new ImGatewayProtocolError("SYNC_STATE correlation does not match")
        }
        this.syncCommandId = null
        await this.updateRoutes(payload)
        return
      case "LEASE_REVOKED":
        if (!messageId) throw new ImGatewayProtocolError("LEASE_REVOKED missing messageId")
        assertOnlyKeys(payload, ["eventId", "reasonCode"], "LEASE_REVOKED payload")
        if (!nonEmptyString(payload.eventId) || !nonEmptyString(payload.reasonCode)) {
          throw new ImGatewayProtocolError("LEASE_REVOKED payload is invalid")
        }
        await this.options.onLeaseRevoked?.(payload)
        return
      case "ERROR":
        this.resolveError(payload, commandId)
        return
      default:
        throw new ImGatewayProtocolError("Gateway message type is unsupported")
    }
  }

  private resolvePermit(payload: Record<string, unknown>, commandId: string | null): void {
    const eventId = nonEmptyString(payload.eventId)
    if (!eventId || !commandId) {
      throw new ImGatewayProtocolError("Permit result is missing correlation fields")
    }
    const pending = this.permitCommands.get(commandId)
    if (!pending) return
    if (this.permitCommandByEvent.get(eventId) !== commandId) {
      throw new ImGatewayProtocolError("Permit result correlation does not match")
    }
    const status = String(payload.status ?? "").toUpperCase()
    if (status !== "GRANTED" && status !== "DENIED") {
      throw new ImGatewayProtocolError("Permit result has an invalid status")
    }
    const leaseId = nonEmptyString(payload.leaseId)
    const expiresAt = nonEmptyString(payload.expiresAt)
    assertOnlyKeys(
      payload,
      status === "GRANTED"
        ? ["eventId", "status", "leaseId", "expiresAt"]
        : ["eventId", "status", "reasonCode"],
      "PERMIT_RESULT payload"
    )
    if (
      status === "GRANTED" &&
      (!leaseId || !expiresAt || !Number.isFinite(Date.parse(expiresAt)))
    ) {
      throw new ImGatewayProtocolError("Granted permit is missing lease fields")
    }
    if (status === "DENIED" && !nonEmptyString(payload.reasonCode)) {
      throw new ImGatewayProtocolError("Denied permit is missing reasonCode")
    }
    clearTimeout(pending.timer)
    this.permitCommands.delete(commandId)
    if (this.permitCommandByEvent.get(eventId) === commandId) {
      this.permitCommandByEvent.delete(eventId)
    }
    pending.resolve(
      status === "GRANTED"
        ? {
            status: "granted",
            leaseId: leaseId!,
            expiresAt: expiresAt!
          }
        : {
            status: "denied",
            reasonCode: nonEmptyString(payload.reasonCode) ?? "PERMIT_DENIED"
          }
    )
  }

  private resolveReply(payload: Record<string, unknown>, commandId: string | null): void {
    const idempotencyKey = nonEmptyString(payload.idempotencyKey)
    if (!commandId || !idempotencyKey) {
      throw new ImGatewayProtocolError("Reply result is missing correlation fields")
    }
    const pending = this.replyCommands.get(commandId)
    if (!pending) return
    if (this.replyCommandByIdempotencyKey.get(idempotencyKey) !== commandId) {
      throw new ImGatewayProtocolError("Reply result correlation does not match")
    }
    const deliveryId = nonEmptyString(payload.deliveryId)
    const segmentIndex = Number.isSafeInteger(payload.segmentIndex)
      ? Number(payload.segmentIndex)
      : -1
    if (!deliveryId || segmentIndex < 0 || segmentIndex > 7) {
      throw new ImGatewayProtocolError("Reply result payload is invalid")
    }
    const state = String(payload.state ?? "").toUpperCase()
    if (state !== "ACCEPTED" && state !== "UNKNOWN" && state !== "PLATFORM_UNKNOWN") {
      throw new ImGatewayProtocolError("Reply result has an invalid state")
    }
    assertOnlyKeys(
      payload,
      state === "ACCEPTED"
        ? ["deliveryId", "idempotencyKey", "segmentIndex", "state", "platformReplyId"]
        : ["deliveryId", "idempotencyKey", "segmentIndex", "state"],
      "REPLY_RESULT payload"
    )
    if (payload.platformReplyId !== undefined && !nonEmptyString(payload.platformReplyId)) {
      throw new ImGatewayProtocolError("Reply result platformReplyId is invalid")
    }
    clearTimeout(pending.timer)
    this.replyCommands.delete(commandId)
    if (this.replyCommandByIdempotencyKey.get(idempotencyKey) === commandId) {
      this.replyCommandByIdempotencyKey.delete(idempotencyKey)
    }
    pending.resolve(
      state === "UNKNOWN" || state === "PLATFORM_UNKNOWN"
        ? { state: "platform_unknown" }
        : {
            state: "accepted",
            platformReplyId: nonEmptyString(payload.platformReplyId) ?? undefined
          }
    )
  }

  private async updateRoutes(payload: Record<string, unknown>): Promise<void> {
    assertOnlyKeys(payload, ["routes", "defaultConversationKey"], "SYNC_STATE payload")
    const routes = Array.isArray(payload.routes) ? payload.routes : []
    if (!Array.isArray(payload.routes)) {
      throw new ImGatewayProtocolError("SYNC_STATE routes are missing")
    }
    const defaultConversationKey =
      payload.defaultConversationKey === undefined
        ? null
        : nonEmptyString(payload.defaultConversationKey)
    if (payload.defaultConversationKey !== undefined && !defaultConversationKey) {
      throw new ImGatewayProtocolError("SYNC_STATE default conversation is invalid")
    }
    const normalized: BuiltinRobotRouteStatus[] = []
    for (const value of routes) {
      const route = record(value)
      const conversationKey = nonEmptyString(route?.conversationKey)
      const principalId = nonEmptyString(route?.principalId)
      if (!route || !principalId || !conversationKey) {
        throw new ImGatewayProtocolError("SYNC_STATE route is invalid")
      }
      assertOnlyKeys(route, ["principalId", "conversationKey", "state"], "SYNC_STATE route")
      const stateValue = String(route.state ?? "active").toLowerCase()
      if (stateValue !== "active" && stateValue !== "suspended" && stateValue !== "revoked") {
        throw new ImGatewayProtocolError("SYNC_STATE route state is invalid")
      }
      const state = stateValue
      if (!this.status.principalId || principalId !== this.status.principalId) {
        throw new ImGatewayProtocolError("SYNC_STATE route principal does not match WELCOME")
      }
      normalized.push({
        principalId,
        conversationKey,
        state
      })
    }
    const principalId = this.status.principalId
    if (!principalId) {
      throw new ImGatewayProtocolError("SYNC_STATE arrived before WELCOME")
    }
    if (
      defaultConversationKey &&
      !normalized.some(
        (route) =>
          route.principalId === principalId &&
          route.conversationKey === defaultConversationKey &&
          route.state === "active"
      )
    ) {
      throw new ImGatewayProtocolError("SYNC_STATE default conversation is not an active route")
    }
    const generation = this.connectionGeneration
    const session = this.status.sessionId
    await this.options.onRoutesSynchronized?.(
      normalized.map((route) => ({ ...route })),
      principalId,
      defaultConversationKey
    )
    if (generation !== this.connectionGeneration || !session || this.status.sessionId !== session) return
    this.updateStatus({ connectionState: "online", routes: normalized })
  }

  private resolveError(payload: Record<string, unknown>, commandId: string | null): void {
    assertOnlyKeys(
      payload,
      ["reasonCode", "message", "eventId", "idempotencyKey", "conversationKey"],
      "ERROR payload"
    )
    const reasonCode = nonEmptyString(payload.reasonCode)
    if (!reasonCode) throw new ImGatewayProtocolError("ERROR payload is missing reasonCode")
    if (reasonCode === "AUTH_REQUIRED") {
      this.handleAuthenticationRequired()
      return
    }
    if (reasonCode === "SESSION_SUPERSEDED") {
      this.reconnectBlocked = true
      this.rejectPending(new ImGatewayCommandError("当前用户已有新的桌面连接", { reasonCode }))
      this.updateStatus({
        connectionState: "error",
        sessionId: null,
        principalId: null,
        routes: [],
        lastError: "当前用户已由新的桌面连接接替；如需重新连接，请手动点击重连。"
      })
      this.socket?.close(4001, "session superseded")
      return
    }
    if (reasonCode === "ROBOT_OPEN_ID_NOT_CONFIGURED") {
      this.reconnectBlocked = true
      this.rejectPending(new ImGatewayCommandError("网关尚未配置统一机器人 OpenID", { reasonCode }))
      this.helloCommandId = null
      this.syncCommandId = null
      this.updateStatus({
        connectionState: "error",
        sessionId: null,
        principalId: null,
        routes: [],
        lastError: "统一机器人网关尚未配置机器人 OpenID；配置完成后请手动重连。"
      })
      this.socket?.close(4002, "robot OpenID is not configured")
      return
    }
    const memberPending = commandId ? this.memberCommands.get(commandId) : undefined
    if (memberPending && commandId) {
      clearTimeout(memberPending.timer)
      this.memberCommands.delete(commandId)
      const messages: Record<string, string> = {
        BINDING_REVOKED: "群绑定已变化，请重新打开群聊。",
        BOT_GROUP_MENTIONS_DISABLED: IM_GROUP_MENTIONS_UNAVAILABLE,
        GROUP_MEMBERS_UNAVAILABLE: "暂时无法查询招乎群成员，请稍后重试或检查网关权限。"
      }
      memberPending.reject(new ImGatewayCommandError(messages[reasonCode] ?? "查询招乎群成员失败，请稍后重试。", { reasonCode }))
      return
    }
    const filePending = commandId ? this.fileCommands.get(commandId) : undefined
    if (filePending && commandId) {
      clearTimeout(filePending.timer); this.fileCommands.delete(commandId)
      filePending.reject(new ImGatewayCommandError(`附件发送失败：${reasonCode}`, {
        reasonCode, permanent: !["FILE_UPLOAD_RETRY", "FILE_UPLOAD_MISSING", "FILE_UPLOAD_BUSY", "SESSION_SUPERSEDED"].includes(reasonCode)
      }))
      return
    }
    const botPending = commandId ? this.botCommands.get(commandId) : undefined
    if (botPending && commandId) {
      clearTimeout(botPending.timer)
      this.botCommands.delete(commandId)
      const messages: Record<string, string> = {
        BINDING_LIMIT: "有效绑定已达上限，请先撤销不再使用的绑定。",
        BINDING_VERSION_CONFLICT: "绑定状态已变化，请刷新后重试。",
        BINDING_NOT_FOUND: "当前账号没有此绑定，请检查登录账号。",
        BOT_CHANNEL_DISABLED: "网关尚未开启 Bot 接入。",
        BOT_CHANNEL_UNAVAILABLE: "当前网关未提供 Bot 接入，请升级后重试。",
        SESSION_SUPERSEDED: "当前连接已失效，请重新连接 IM 网关。",
        BINDING_CONFLICT: "绑定状态发生冲突，请刷新后重试。"
      }
      botPending.reject(
        new ImGatewayCommandError(messages[reasonCode] ?? `IM 绑定操作失败：${reasonCode}`, {
          reasonCode
        })
      )
      return
    }
    const eventId = nonEmptyString(payload.eventId)
    const permitPending = commandId ? this.permitCommands.get(commandId) : undefined
    if (permitPending) {
      if (!eventId || this.permitCommandByEvent.get(eventId) !== commandId) {
        throw new ImGatewayProtocolError("Permit error correlation does not match")
      }
      clearTimeout(permitPending.timer)
      this.permitCommands.delete(commandId)
      this.permitCommandByEvent.delete(eventId)
      permitPending.resolve({ status: "denied", reasonCode })
      return
    }
    const idempotencyKey = nonEmptyString(payload.idempotencyKey)
    const replyPending = commandId ? this.replyCommands.get(commandId) : undefined
    if (replyPending) {
      if (!idempotencyKey || this.replyCommandByIdempotencyKey.get(idempotencyKey) !== commandId) {
        throw new ImGatewayProtocolError("Reply error correlation does not match")
      }
      clearTimeout(replyPending.timer)
      this.replyCommands.delete(commandId)
      this.replyCommandByIdempotencyKey.delete(idempotencyKey)
      replyPending.reject(
        new ImGatewayCommandError("网关拒绝回复", {
          reasonCode,
          resultUnknown: reasonCode === "PLATFORM_RESULT_UNKNOWN",
          permanent: PERMANENT_REPLY_REASON_CODES.has(reasonCode)
        })
      )
      return
    }
    // A gateway that predates cards answers CARD_SEND with INVALID_PAYLOAD for
    // an unknown message type. Resolving here rather than letting the command
    // time out keeps the degradation immediate and silent: the reader already
    // has the text notice and its short code.
    const cardPending = commandId ? this.cardCommands.get(commandId) : undefined
    if (cardPending) {
      cardPending.resolve({ state: "rejected", reasonCode })
      return
    }
    if (commandId && (commandId === this.helloCommandId || commandId === this.syncCommandId)) {
      this.helloCommandId = null
      this.syncCommandId = null
      this.updateStatus({ connectionState: "error", lastError: `网关拒绝请求：${reasonCode}` })
      throw new ImGatewaySessionError("Gateway rejected a session command")
    }
    if (commandId) return
    this.updateStatus({ connectionState: "error", lastError: `网关拒绝请求：${reasonCode}` })
    throw new ImGatewaySessionError("Gateway reported an uncorrelated session error")
  }

  private sendCommand(
    type: string,
    payload: Record<string, unknown>,
    commandId: string = randomUUID()
  ): string {
    if (!this.status.sessionId || !this.status.principalId) {
      throw new ImGatewayCommandError("统一机器人当前未连接")
    }
    return this.sendEnvelope(type, payload, commandId)
  }

  private sendEnvelope(
    type: string,
    payload: Record<string, unknown>,
    commandId: string = randomUUID()
  ): string {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new ImGatewayCommandError("统一机器人当前未连接")
    }
    const envelope: GatewayEnvelope = {
      schemaVersion: 1,
      type,
      commandId,
      sentAt: new Date(this.now()).toISOString(),
      payload
    }
    socket.send(JSON.stringify(envelope))
    return commandId
  }

  private startHeartbeat(intervalSeconds: number): void {
    this.stopHeartbeat()
    const intervalMs = Math.max(5_000, intervalSeconds * 1_000)
    this.heartbeatTimer = setInterval(() => {
      if (!this.isAuthenticated()) return
      try {
        this.sendCommand("HEARTBEAT", {
          sessionId: this.status.sessionId
        })
      } catch {
        this.socket?.terminate()
      }
    }, intervalMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = undefined
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectBlocked || this.reconnectTimer) return
    const delay = Math.min(RECONNECT_MAX_MS, 1_000 * 2 ** Math.min(this.reconnectAttempt, 6))
    this.reconnectAttempt += 1
    this.updateStatus({ reconnectAttempt: this.reconnectAttempt })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connect()
    }, delay)
  }

  private failConnection(message: string): void {
    this.updateStatus({
      connectionState: "error",
      sessionId: null,
      principalId: null,
      routes: [],
      lastError: message
    })
    this.scheduleReconnect()
  }

  private handleAuthenticationRequired(): void {
    const generation = this.connectionGeneration
    const socket = this.socket
    const rejectedToken = this.connectionToken
    if (this.stopped || !socket || !rejectedToken) return

    this.beginAuthenticationRefresh(rejectedToken, generation, socket, "gateway")
  }

  private beginAuthenticationRefresh(
    rejectedToken: string,
    generation: number,
    socket: WebSocket | null,
    trigger: "preflight" | "gateway" | "proactive" | "retry"
  ): void {
    if (this.stopped || this.connectionGeneration !== generation) return

    if (this.authenticationRefreshInFlight) return
    this.rejectPending(new ImGatewayCommandError("登录已过期", { reasonCode: "AUTH_REQUIRED" }))
    if (!this.options.onAuthenticationRequired) {
      this.authenticationRefreshInFlight = false
      this.updateStatus({
        connectionState: "error",
        authenticationFailed: true,
        sessionId: null,
        principalId: null,
        routes: [],
        lastError: "登录失效，请重新登录。"
      })
      if (socket) socket.terminate()
      return
    }

    console.info("[IM Gateway] token-refresh:started", { trigger })
    this.authenticationRefreshInFlight = true
    if (this.connectTimer) clearTimeout(this.connectTimer)
    this.connectTimer = undefined
    this.stopHeartbeat()
    this.stopAuthenticationRefreshTimer()
    this.updateStatus({
      connectionState: "connecting",
      authenticationFailed: false,
      sessionId: null,
      principalId: null,
      routes: [],
      lastError: "登录已过期，正在刷新…"
    })
    if (socket?.readyState === WebSocket.OPEN) {
      socket.close(4003, "authentication required")
    } else if (socket) {
      socket.terminate()
    }

    void Promise.resolve()
      .then(() => this.options.onAuthenticationRequired?.(rejectedToken) ?? false)
      .then((refreshed) => {
        if (this.stopped || this.connectionGeneration !== generation) return
        this.authenticationRefreshInFlight = false
        const refreshedToken = this.options.token()?.trim()
        if (!refreshed || !refreshedToken || refreshedToken === rejectedToken) {
          this.scheduleAuthenticationRefreshRetry(
            rejectedToken,
            generation,
            trigger,
            "not-refreshed"
          )
          return
        }
        console.info("[IM Gateway] token-refresh:succeeded", { trigger })
        this.connect()
      })
      .catch((error) => {
        if (this.stopped || this.connectionGeneration !== generation) return
        this.authenticationRefreshInFlight = false
        console.warn("[IM Gateway] token-refresh:error", {
          trigger,
          message: error instanceof Error ? diagnosticText(error.message) : "unknown"
        })
        this.scheduleAuthenticationRefreshRetry(rejectedToken, generation, trigger, "exception")
      })
  }

  private scheduleAuthenticationRefreshRetry(
    rejectedToken: string,
    generation: number,
    trigger: "preflight" | "gateway" | "proactive" | "retry",
    reason: "not-refreshed" | "exception"
  ): void {
    if (
      this.stopped ||
      this.connectionGeneration !== generation ||
      this.authenticationRefreshRetryTimer
    ) {
      return
    }
    const attempt = ++this.authenticationRefreshRetryAttempt
    const delayMs = Math.min(
      AUTHENTICATION_REFRESH_RETRY_MAX_MS,
      1_000 * 2 ** Math.min(attempt - 1, 6)
    )
    console.warn("[IM Gateway] token-refresh:retry-scheduled", {
      trigger,
      reason,
      attempt,
      delayMs
    })
    this.updateStatus({
      connectionState: "connecting",
      authenticationFailed: false,
      sessionId: null,
      principalId: null,
      routes: [],
      lastError: "登录刷新暂时失败，正在自动重试…"
    })
    this.authenticationRefreshRetryTimer = setTimeout(() => {
      this.authenticationRefreshRetryTimer = undefined
      if (this.stopped || this.connectionGeneration !== generation) return
      const latestToken = this.options.token()?.trim()
      if (latestToken && latestToken !== rejectedToken) {
        console.info("[IM Gateway] token-refresh:new-token-detected", { attempt })
        this.connect()
        return
      }
      this.beginAuthenticationRefresh(rejectedToken, generation, null, "retry")
    }, delayMs)
  }

  private scheduleAuthenticationRefresh(): void {
    this.stopAuthenticationRefreshTimer()
    const token = this.connectionToken
    if (!token) return
    const expiresAt = jwtExpiresAtMs(token)
    if (expiresAt === null) return
    const remaining = expiresAt - this.now()
    const delay = Math.max(0, Math.min(remaining, MAX_TIMER_DELAY_MS))
    this.authenticationRefreshTimer = setTimeout(() => {
      this.authenticationRefreshTimer = undefined
      if (this.stopped || this.connectionToken !== token) return
      if (expiresAt > this.now()) {
        this.scheduleAuthenticationRefresh()
        return
      }
      const socket = this.socket
      if (!socket) return
      console.info("[IM Gateway] token-refresh:proactive", {
        expiresAt: new Date(expiresAt).toISOString()
      })
      this.beginAuthenticationRefresh(token, this.connectionGeneration, socket, "proactive")
    }, delay)
  }

  private stopAuthenticationRefreshTimer(): void {
    if (this.authenticationRefreshTimer) clearTimeout(this.authenticationRefreshTimer)
    this.authenticationRefreshTimer = undefined
  }

  private stopAuthenticationRefreshRetryTimer(): void {
    if (this.authenticationRefreshRetryTimer) clearTimeout(this.authenticationRefreshRetryTimer)
    this.authenticationRefreshRetryTimer = undefined
  }

  private updateStatus(patch: Partial<ImGatewayWsStatus>): void {
    this.status = { ...this.status, ...patch }
    for (const check of this.pendingConnections) check()
    this.options.onStatusChange?.(this.getStatus())
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.connectTimer) clearTimeout(this.connectTimer)
    this.reconnectTimer = undefined
    this.connectTimer = undefined
    this.stopHeartbeat()
    this.stopAuthenticationRefreshTimer()
    this.stopAuthenticationRefreshRetryTimer()
  }

  private rejectPending(error: Error): void {
    this.deliveryOrder?.disconnect(error)
    for (const pending of [
      ...this.permitCommands.values(),
      ...this.replyCommands.values(),
      ...this.cardCommands.values(),
      ...this.botCommands.values(),
      ...this.memberCommands.values(),
      ...this.fileCommands.values()
    ]) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.permitCommands.clear()
    this.permitCommandByEvent.clear()
    this.replyCommands.clear()
    this.replyCommandByIdempotencyKey.clear()
    this.botCommands.clear()
    this.memberCommands.clear()
    this.fileCommands.clear()
    this.cardCommands.clear()
    this.cardCommandByInteraction.clear()
    this.cardChains.clear()
  }
}
