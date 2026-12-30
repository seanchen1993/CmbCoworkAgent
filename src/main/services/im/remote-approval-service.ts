import { getDesignApprovalOwner, readDesignConversation } from "../design/conversation-execution"
import { botInteractionRoutes } from "./bot-interaction-route"
import { randomBytes } from "node:crypto"
import { existsSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import {
  approvalDecisionBroker,
  type ApprovalBrokerRegistration,
  type ApprovalDecisionBroker
} from "../../agent/approval-decision-broker"
import { parseStandardThreadMetadata } from "../../agent/standard-thread-turn"
import { getThread } from "../../db"
import { getBuiltinRobotSettings } from "../../storage"
import type { ApprovalRequest } from "../../types"
import type { RemoteImReplyV1 } from "../../../shared/im-gateway-contract"
import { buildApprovalCard, buildResolvedCard, type CardComponent } from "./card-builder"
import { imCardPublisher, type ImCardPublisher } from "./card-publisher"
import { imConversationStateStore, type ImConversationStateStore } from "./conversation-state"
import { imEventStore, type ImEventStore } from "./event-store"
import { imRemoteAccessService, type ImRemoteAccessService } from "./remote-access-service"
import {
  imRemoteApprovalAuditStore,
  type ImRemoteApprovalAuditRecord,
  type ImRemoteApprovalAuditStore
} from "./remote-approval-audit-store"
import { imRemoteGrantStore, type ImRemoteGrantStore } from "./remote-grant-store"
import { imFeatureReplyPrefix, imInboxReplyPrefix, imThreadReplyPrefix } from "./reply-context"
import { buildImProactiveReplies, IM_REPLY_TRUNCATION_NOTICE } from "./reply-segmentation"
import type { ImReplyClient } from "./reply-client"
import type { ImTextResendResult } from "./withheld-text-notices"

/**
 * Approval short codes carry no deadline of their own.
 *
 * An approval is a human safety gate. The runtime never auto-rejects one
 * (APPROVAL_TIMEOUT_MS is null in runtime.ts) precisely because the user
 * stepping away must not decide it for them, so the Zhaohu code must not be
 * the one place that does — a code that dies while its request is still
 * pending leaves the person holding the notification with no way to answer it
 * except walking back to the desktop.
 *
 * A code's lifetime is therefore exactly its request's: pruneResolvedCodes
 * drops it as soon as the broker no longer holds that request (decided on the
 * desktop, decided here, or the run was cancelled), and resolveCode consumes
 * it on use. Codes cannot accumulate for a request that is no longer waiting.
 */
interface RemoteApprovalRoute {
  principalId: string
  conversationKey: string
  threadId: string
  workId?: string
  subjectKind?: "design"
  workspacePath: string
  prefix: string
  botEventId?: string
  botBindingRef?: string
  sendAppApprovalNotice?: (requestId: string) => boolean
  kind?: "dm" | "group"
  isCurrent?: () => boolean
}

interface RemoteApprovalCode {
  code: string
  requestId: string
  toolCallId: string
  operation: string
  summary: string
  allowedDecisions: ReadonlyArray<"approve" | "reject">
  route: RemoteApprovalRoute
  /**
   * The text notice a delivered card stood in for, exactly as built.
   *
   * Set only when the card went out and the text did not. /文字模式 sends it,
   * then clears it, so switching back and forth never sends it twice. Stored
   * rather than rebuilt: the resend has to be byte for byte what this gate
   * would have sent, because the outbox rejects a delivery id that comes back
   * with different content. It lives on the code, so it goes when the code goes.
   */
  withheldNotice?: RemoteImReplyV1[]
}

interface ApprovalPresentation {
  approvable: boolean
  operation: string
  summary: string
  detail: string
  allowedDecisions: ReadonlyArray<"approve" | "reject">
}

type ReplyDrainer = Pick<ImReplyClient, "sendPending">
type AuditListener = (record: ImRemoteApprovalAuditRecord) => void

interface RemoteApprovalDependencies {
  broker: ApprovalDecisionBroker
  conversations: ImConversationStateStore
  access: Pick<ImRemoteAccessService, "getThreadGrant">
  grants: ImRemoteGrantStore
  events: Pick<ImEventStore, "enqueueProactiveReplies" | "markOutboxFailed">
  audits: ImRemoteApprovalAuditStore
  cards: ImCardPublisher
  getThread: typeof getThread
  getSettings: typeof getBuiltinRobotSettings
  createCode: () => string
  warn: (message: string, error?: unknown) => void
}

export function remoteApprovalDesktopNotice(record: ImRemoteApprovalAuditRecord): string {
  const action = record.decision === "approve" ? "一次性批准" : "拒绝"
  return `已从招乎远程${action}工具调用：${record.summary}`
}

function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`)
}

function canonicalDirectory(path: string): string | null {
  try {
    if (!existsSync(path) || !statSync(path).isDirectory()) return null
    return realpathSync(path)
  } catch {
    return null
  }
}

function canonicalPotentialPath(path: string): string | null {
  let ancestor = resolve(path)
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor)
    if (parent === ancestor) return null
    ancestor = parent
  }
  try {
    const canonicalAncestor = realpathSync(ancestor)
    return resolve(canonicalAncestor, relative(ancestor, resolve(path)))
  } catch {
    return null
  }
}

function safeRelativePath(workspacePath: string, request: ApprovalRequest): string | null {
  const filePath = request.filePath?.trim()
  if (!filePath) return null
  const base = request.cwd?.trim() || workspacePath
  const candidate = isAbsolute(filePath) ? resolve(filePath) : resolve(base, filePath)
  const canonicalWorkspace = canonicalDirectory(workspacePath)
  const canonicalCandidate = canonicalPotentialPath(candidate)
  if (
    !canonicalWorkspace ||
    !canonicalCandidate ||
    !isWithin(canonicalWorkspace, canonicalCandidate)
  ) {
    return null
  }
  const display = relative(canonicalWorkspace, canonicalCandidate)
  return display && !display.startsWith("..") && !isAbsolute(display) ? display : null
}

/**
 * Resolve the absolute side-effect path used when the target lies outside the
 * authorized workspace. The approver must still see exactly which file is
 * being written, so the IM message falls back to the resolved path (with a
 * workspace-outside marker) instead of hiding it behind a desktop-only notice.
 */
function resolvedFilePath(workspacePath: string, request: ApprovalRequest): string | null {
  const filePath = request.filePath?.trim()
  if (!filePath) return null
  const base = request.cwd?.trim() || workspacePath
  return isAbsolute(filePath) ? resolve(filePath) : resolve(base, filePath)
}

function approvalOperation(request: ApprovalRequest): string {
  if (request.operation) return request.operation
  if (request.command?.trim() || toolCallCommand(request)) return "execute"
  const toolName = request.tool_call?.name?.trim()
  return toolName || "unknown"
}

/**
 * Some approval paths carry the shell command only inside the tool call
 * arguments (tool_call.args.command) while the top-level `command` field stays
 * empty. Read both so the remote approver sees the actual command instead of a
 * fallback "unknown" / desktop-only notice.
 */
function toolCallCommand(request: ApprovalRequest): string | null {
  const command = request.command?.trim()
  if (command) return command
  const args = request.tool_call?.args
  if (!args || typeof args !== "object" || Array.isArray(args)) return null
  const nested = args as Record<string, unknown>
  return typeof nested.command === "string" && nested.command.trim() ? nested.command.trim() : null
}

/**
 * A workflow launch, as the approval card describes it.
 *
 * Returns null unless the script is present. Launching a dynamic workflow puts
 * sub-agents in the workspace that can write files and run commands, so the
 * desktop card deliberately shows the WHOLE script — a hidden tail can carry
 * the dangerous part (see the comment on the request in workflow/tool.ts).
 * Approving from Zhaohu must clear the same bar: no script, no remote
 * approval. The token budget travels for the same reason — an unbounded run is
 * a materially different thing to say yes to.
 */
function workflowApprovalArgs(request: ApprovalRequest): {
  name: string
  description: string
  phases: string[]
  args: string
  script: string
  tokenBudget: string
} | null {
  const args = request.tool_call?.args
  if (!args || typeof args !== "object" || Array.isArray(args)) return null
  const record = args as Record<string, unknown>
  const name = typeof record.name === "string" ? record.name.trim() : ""
  const script = typeof record.scriptPreview === "string" ? record.scriptPreview.trim() : ""
  if (!name || !script) return null
  return {
    name,
    description: typeof record.description === "string" ? record.description.trim() : "",
    phases: Array.isArray(record.phases)
      ? record.phases.filter(
          (phase): phase is string => typeof phase === "string" && !!phase.trim()
        )
      : [],
    args: typeof record.argsPreview === "string" ? record.argsPreview.trim() : "",
    script,
    tokenBudget:
      typeof record.tokenBudget === "number" && Number.isFinite(record.tokenBudget)
        ? `${record.tokenBudget.toLocaleString()} tokens`
        : "未设置（无上限）"
  }
}

/**
 * Closing line for every notice that cannot be answered from Zhaohu.
 *
 * No wait expires any more (see remote-runner onWaitStart), so the turn really
 * does sit there until someone opens the desktop. Saying so is the difference
 * between "I will deal with it later" and "I am blocking a run right now".
 */
const DESKTOP_ONLY_WAIT_NOTICE = "本轮会一直等待，请到桌面确认。"

function presentationFor(request: ApprovalRequest, workspacePath: string): ApprovalPresentation {
  const operation = approvalOperation(request)
  const allowedDecisions = (["approve", "reject"] as const).filter((decision) =>
    request.allowed_approval_types.includes(decision)
  )
  const oneShotDecisionAllowed = allowedDecisions.length > 0
  if (operation === "write_file" || operation === "edit_file") {
    const label = operation === "write_file" ? "写入文件" : "编辑文件"
    if (!oneShotDecisionAllowed) {
      return {
        approvable: false,
        operation,
        summary: `${label}（仅桌面确认）`,
        detail: "该请求不接受一次性批准。",
        allowedDecisions: []
      }
    }
    const relativePath = safeRelativePath(workspacePath, request)
    const displayPath = relativePath ?? resolvedFilePath(workspacePath, request)
    if (!displayPath) {
      return {
        approvable: false,
        operation,
        summary: `${label}（仅桌面确认）`,
        detail: "该请求没有可展示的文件路径。",
        allowedDecisions: []
      }
    }
    const outsideWorkspace = relativePath === null
    return {
      approvable: true,
      operation,
      summary: `${label} ${displayPath}${outsideWorkspace ? "（工作区外）" : ""}`,
      detail: [
        `${label}：${displayPath}`,
        outsideWorkspace ? "目标在已授权工作区外，请核对后再决定。" : ""
      ]
        .filter(Boolean)
        .join("\n"),
      allowedDecisions
    }
  }
  if (operation === "execute") {
    const command = toolCallCommand(request) ?? ""
    if (!command || !oneShotDecisionAllowed) {
      return {
        approvable: false,
        operation,
        summary: "执行命令（仅桌面确认）",
        detail: "该请求没有可展示的命令，或不接受一次性批准。",
        allowedDecisions: []
      }
    }
    return {
      approvable: true,
      operation,
      summary: `执行命令：${command}`,
      detail: `执行命令：\n${command}`,
      allowedDecisions
    }
  }
  if (operation === "workflow") {
    const workflow = workflowApprovalArgs(request)
    if (!workflow || !oneShotDecisionAllowed) {
      return {
        approvable: false,
        operation,
        summary: "运行工作流（仅桌面确认）",
        detail: workflow
          ? `运行工作流「${workflow.name}」\n该请求不接受一次性批准。`
          : "运行工作流\n该请求没有附带可审阅的脚本，因此不提供远程批准。",
        allowedDecisions: []
      }
    }
    // The whole script goes out. If that makes the reply too long to send, the
    // caller's truncation check drops the code and falls back to the
    // desktop-only notice — the right outcome, since a script that cannot be
    // shown in full cannot be audited in full.
    //
    // "本会话允许" stays a desktop decision: allowedDecisions only ever carries
    // approve/reject, so a remote yes authorizes this one launch and nothing
    // after it.
    return {
      approvable: true,
      operation,
      summary: `运行工作流：${workflow.name}`,
      detail: [
        `运行工作流：${workflow.name}`,
        workflow.description,
        workflow.phases.length > 0
          ? `阶段（${workflow.phases.length}）：${workflow.phases.join(" → ")}`
          : "",
        workflow.args && workflow.args !== "(none)" ? `参数：${workflow.args}` : "",
        `Token 预算上限：${workflow.tokenBudget}`,
        "将在后台启动多个子代理，可读写文件、执行命令。请通读脚本后再决定。",
        "",
        "完整脚本：",
        workflow.script
      ]
        .filter(Boolean)
        .join("\n"),
      allowedDecisions
    }
  }
  return {
    approvable: false,
    operation,
    summary: `${operation}（仅桌面确认）`,
    detail: `这类操作（${operation}）不支持从招乎批准。`,
    allowedDecisions: []
  }
}

export class ImRemoteApprovalService {
  private readonly dependencies: RemoteApprovalDependencies
  private readonly codes = new Map<string, RemoteApprovalCode>()
  private readonly auditListeners = new Set<AuditListener>()
  private replyDrainer: ReplyDrainer | null = null
  private readonly unsubscribePending: () => void
  private readonly unsubscribeRemoved: () => void

  constructor(dependencies: Partial<RemoteApprovalDependencies> = {}) {
    this.dependencies = {
      broker: dependencies.broker ?? approvalDecisionBroker,
      conversations: dependencies.conversations ?? imConversationStateStore,
      access: dependencies.access ?? imRemoteAccessService,
      grants: dependencies.grants ?? imRemoteGrantStore,
      events: dependencies.events ?? imEventStore,
      audits: dependencies.audits ?? imRemoteApprovalAuditStore,
      cards: dependencies.cards ?? imCardPublisher,
      getThread: dependencies.getThread ?? getThread,
      getSettings: dependencies.getSettings ?? getBuiltinRobotSettings,
      createCode: dependencies.createCode ?? (() => randomBytes(3).toString("hex").toUpperCase()),
      warn: dependencies.warn ?? ((message, error) => console.warn(`[IM] ${message}`, error ?? ""))
    }
    this.unsubscribePending = this.dependencies.broker.subscribePending((registration) => {
      if (registration.desktopOwnerId !== undefined) return
      const delivery = this.handlePending(registration).catch((error) => {
        this.dependencies.warn("Failed to publish remote approval request.", error)
      })
      registration.trackRemoteDelivery?.(delivery.then(result => result === true))
    })
    this.unsubscribeRemoved = this.dependencies.broker.subscribeRemoved((requestId) => {
      this.removeRequestCodes(requestId)
    })
  }

  registerReplyDrainer(replyDrainer: ReplyDrainer): () => void {
    this.replyDrainer = replyDrainer
    return () => {
      if (this.replyDrainer === replyDrainer) this.replyDrainer = null
    }
  }

  subscribeAudit(listener: AuditListener): () => void {
    this.auditListeners.add(listener)
    return () => this.auditListeners.delete(listener)
  }

  dispose(): void {
    this.unsubscribePending()
    this.unsubscribeRemoved()
    this.codes.clear()
    this.replyDrainer = null
  }

  async resolveCode(input: {
    code: string
    decision: "approve" | "reject"
    principalId: string
    conversationKey: string
    isCurrent?: () => boolean
  }): Promise<string> {
    return this.resolveApproval(input, false)
  }

  private async resolveApproval(
    input: {
      code: string
      decision: "approve" | "reject"
      principalId: string
      conversationKey: string
      isCurrent?: () => boolean
    },
    ownerVerifiedCard: boolean
  ): Promise<string> {
    const settings = this.dependencies.getSettings()
    if (!settings.enabled || !settings.remoteApprovalEnabled) {
      return "招乎远程审批未开启，请回到桌面确认。"
    }
    this.pruneResolvedCodes()
    const code = input.code.trim().toUpperCase()
    if (!/^[A-F0-9]{6}$/u.test(code)) return "审批短码无效，请核对后重试。"
    const pendingCode = this.codes.get(code)
    if (!pendingCode) return "审批短码不存在、已使用，或该审批已不在等待中。"
    if (
      pendingCode.route.principalId !== input.principalId ||
      pendingCode.route.conversationKey !== input.conversationKey
    ) {
      return "该审批短码不属于当前招乎会话。"
    }
    if (pendingCode.route.isCurrent?.() === false || input.isCurrent?.() === false)
      return "此 Bot 连接已变化，请回到桌面确认。"
    // Group text events identify the binding owner, not the human sender. Only
    // the gateway's owner-checked card callback can authorize a local operation.
    if (pendingCode.route.kind === "group" && !ownerVerifiedCard)
      return "请由绑定 Bot 的本人点击审批卡片；卡片不可用时，请在 App 确认。"
    if (!pendingCode.allowedDecisions.includes(input.decision)) {
      return "该请求不接受这个审批决定，请使用提示中的可用指令或回到桌面确认。"
    }
    const registration = this.dependencies.broker.get(pendingCode.requestId)
    if (!registration) {
      this.codes.delete(code)
      return "该审批已在桌面处理或不再有效。"
    }

    // Reserve the short code before crossing the audit flush. The Runtime is not
    // resumed until the remote decision has a durable audit row.
    this.codes.delete(code)
    let audit: ImRemoteApprovalAuditRecord
    try {
      audit = await this.dependencies.audits.record({
        requestId: pendingCode.requestId,
        toolCallId: pendingCode.toolCallId,
        threadId: pendingCode.route.threadId,
        subjectKind: pendingCode.route.subjectKind,
        principalId: input.principalId,
        conversationKey: input.conversationKey,
        operation: pendingCode.operation,
        decision: input.decision,
        summary: pendingCode.summary
      })
    } catch (error) {
      this.dependencies.warn(
        "Remote approval audit persistence failed; decision was not applied.",
        error
      )
      if (this.dependencies.broker.get(pendingCode.requestId)) {
        this.codes.set(code, pendingCode)
      }
      return "无法安全写入远程审批审计，本次决定未执行；请重试或回到桌面确认。"
    }

    // Revoking the inbound command need not revoke the original waiting task.
    // Release its code only after undoing the uncommitted audit.
    if (pendingCode.route.isCurrent?.() === false || input.isCurrent?.() === false) {
      try {
        await this.dependencies.audits.remove(pendingCode.requestId)
      } finally {
        if (input.isCurrent && this.dependencies.broker.get(pendingCode.requestId) === registration &&
            pendingCode.route.isCurrent?.() !== false && !this.codes.has(code))
          this.codes.set(code, pendingCode)
      }
      return "此 Bot 连接已变化，请回到桌面确认。"
    }
    const result = this.dependencies.broker.decide({
      source: {
        kind: "im",
        principalId: input.principalId,
        conversationKey: input.conversationKey
      },
      requestId: pendingCode.requestId,
      decision: {
        type: input.decision,
        tool_call_id: pendingCode.toolCallId
      }
    })
    if (!result.accepted) {
      try {
        await this.dependencies.audits.remove(pendingCode.requestId)
      } catch (error) {
        this.dependencies.warn("Failed to remove an uncommitted remote approval audit.", error)
      }
      return result.reasonCode === "REMOTE_APPROVAL_TYPE_NOT_ALLOWED"
        ? "该请求不接受这个审批决定，请回到桌面确认。"
        : "该审批已失效或发生变化，请回到桌面确认。"
    }

    for (const listener of this.auditListeners) {
      try {
        listener(audit)
      } catch (error) {
        this.dependencies.warn("Remote approval audit listener failed.", error)
      }
    }
    this.resolveCardFor(
      code,
      pendingCode.operation,
      input.decision === "approve" ? "已批准" : "已拒绝",
      input.decision === "approve" ? "approved" : "rejected"
    )
    return input.decision === "approve"
      ? "已从招乎一次性批准，任务将继续执行。"
      : "已从招乎拒绝，本次工具调用不会执行。"
  }

  /**
   * Sends as text every gate in this conversation whose card stood in for its
   * notice, and returns how many went out.
   *
   * Each is the notice the gate would have sent had there been no card — same
   * text, same short code, same delivery id — so answering it by typing works
   * exactly as it always has. The card stays live: whichever the reader uses
   * first decides the gate, and the other is told the code is spent.
   */
  async resendPendingAsText(conversationKey: string): Promise<ImTextResendResult> {
    let resent = 0
    let failed = 0
    for (const code of [...this.codes.values()]) {
      const notice = code.withheldNotice
      if (!notice || code.route.conversationKey !== conversationKey) continue
      // Cleared before the first await, so nothing that runs meanwhile can
      // send the same notice a second time.
      code.withheldNotice = undefined
      if (!this.dependencies.broker.get(code.requestId) || code.route.isCurrent?.() === false)
        continue
      try {
        const outbox = await this.dependencies.events.enqueueProactiveReplies(notice)
        // The check the original text path makes: a gate decided while this
        // was being queued must not arrive afterwards looking open.
        if (!this.dependencies.broker.get(code.requestId) || code.route.isCurrent?.() === false) {
          await Promise.all(
            outbox.map((record) =>
              this.dependencies.events.markOutboxFailed(
                record.outboxId,
                "APPROVAL_ALREADY_RESOLVED"
              )
            )
          )
          continue
        }
        resent += 1
      } catch (error) {
        // Put back, so the next /文字模式 开 can try this one again.
        code.withheldNotice = notice
        failed += 1
        this.dependencies.warn("Withheld approval notice could not be resent.", error)
      }
    }
    if (resent > 0) this.drainReplies()
    return { resent, failed }
  }

  private switchedToText(conversationKey: string): boolean {
    try {
      return this.dependencies.conversations.getReplyMode(conversationKey) === "text"
    } catch (error) {
      // Kept either way; only the immediate handover is skipped.
      this.dependencies.warn("Reply mode could not be read.", error)
      return false
    }
  }

  canPublish(threadId: string): boolean {
    const settings = this.dependencies.getSettings()
    return !!(settings.enabled && settings.remoteApprovalEnabled && this.resolveRoute(threadId))
  }

  private async handlePending(registration: Readonly<ApprovalBrokerRegistration>): Promise<boolean | void> {
    const settings = this.dependencies.getSettings()
    const group = botInteractionRoutes.queuedGroup(registration.threadId)
    if (!settings.enabled || !settings.remoteApprovalEnabled || (group && !botInteractionRoutes.available(group))) {
      return group?.sendAppApprovalNotice?.(registration.request.id)
    }
    const route = this.resolveRoute(registration.threadId, registration.runtimeThreadId)
    if (!route) return
    const presentation = presentationFor(registration.request, route.workspacePath)
    if (!presentation.approvable && route.sendAppApprovalNotice) {
      return route.sendAppApprovalNotice(registration.request.id)
    }
    let code: RemoteApprovalCode | null = null
    if (presentation.approvable) {
      code = {
        code: this.uniqueCode(),
        requestId: registration.request.id,
        toolCallId: registration.request.tool_call?.id ?? registration.request.id,
        operation: presentation.operation,
        summary: presentation.summary,
        allowedDecisions: presentation.allowedDecisions,
        route
      }
      this.codes.set(code.code, code)
    }
    const decisionCommands = code
      ? [
          ...(code.allowedDecisions.includes("approve") ? [`/批准 ${code.code}`] : []),
          ...(code.allowedDecisions.includes("reject") ? [`/拒绝 ${code.code}`] : [])
        ].join("   或   ")
      : ""
    const text = code
      ? [
          `${route.prefix}需要批准`,
          presentation.detail,
          "",
          route.kind === "group"
            ? "仅绑定 Bot 的本人可点击审批卡片批准或拒绝；群内文字不用于本机审批。"
            : decisionCommands,
          route.kind === "group"
            ? "处理后会同步更新 App 中的审批状态。"
            : "短码单次有效，在本轮等待期间一直可用。"
        ].join("\n")
      : route.workId && presentation.operation === "git_commit" &&
          registration.runtimeThreadId === route.threadId && registration.threadId === route.threadId
        ? [
            `${route.prefix}等待确认 Git 提交`,
            "在 App 打开这项任务，可查看改动并确认提交。",
            route.kind === "group"
              ? "要跳过本次提交，请在群里 @Bot，说明这项任务接下来怎么做。"
              : "要跳过本次提交，请告诉 Bot 这项任务接下来怎么做。"
          ].join("\n")
        : [`${route.prefix}需要在桌面确认`, presentation.detail, DESKTOP_ONLY_WAIT_NOTICE].join("\n")
    const replies = buildImProactiveReplies({
      deliveryId: `approval-request:${registration.request.id}`,
      conversationKey: route.conversationKey,
      text
    })
    if (
      code &&
      replies.some((reply) => reply.message.content.includes(IM_REPLY_TRUNCATION_NOTICE))
    ) {
      this.codes.delete(code.code)
      code = null
      return this.publishDesktopOnlyNotice(
        registration,
        route,
        [
          presentation.summary,
          `内容过长（约 ${text.length} 字），无法在招乎里完整展示，因此不提供远程批准。`
        ].join("\n")
      )
    }
    // The card goes first so it is the thing the reader acts on, and the notice
    // below it is visibly the fallback rather than the same gate stated twice.
    //
    // It cannot replace the notice outright: the card may be accepted by the
    // platform and still render as nothing — that failure is silent on both
    // sides — and an approval has no timeout, so a gate whose only affordance
    // was invisible would wait forever. What the card earns is a shorter
    // notice, not the absence of one.
    let carded = false
    if (code) {
      try {
        carded = await this.publishCard(code, presentation)
      } catch (error) {
        this.dependencies.warn("Remote approval card could not be published.", error)
      }
    }
    if (carded) {
      // The card carries the gate in full, so no notice follows it. The check
      // below is the one the text path also does: publishing now happens before
      // it, so a gate that closed while the card was in flight has to be taken
      // back rather than left on screen looking live.
      if (!this.dependencies.broker.get(registration.request.id) || route.isCurrent?.() === false) {
        // Revokes the code and closes the card it addresses, which is why this
        // is the shared helper rather than a delete plus a close written again.
        this.removeRequestCodes(registration.request.id)
        return
      }
      // Kept for /文字模式: the reader may find the card cut short by the
      // client and ask for this instead.
      if (code) code.withheldNotice = replies
      // Or they already have: the switch can land while this card is in
      // flight, and the resend that came with it could not see a gate not yet
      // recorded. Hand it over now. Through the resend rather than the text
      // path below, because a failure there revokes the code — and here the
      // card carrying that code is live and still answers the gate.
      if (this.switchedToText(route.conversationKey)) {
        await this.resendPendingAsText(route.conversationKey)
      }
      return true
    }
    if (route.kind === "group" && code) {
      this.codes.delete(code.code)
      if (!this.dependencies.broker.get(registration.request.id) || route.isCurrent?.() === false)
        return
      return this.publishDesktopOnlyNotice(
        registration,
        route,
        "群内审批卡片未能送达，请在 App 确认。若网关尚未升级，请升级后重试。"
      )
    }
    try {
      const outbox = await this.dependencies.events.enqueueProactiveReplies(replies)
      if (!this.dependencies.broker.get(registration.request.id) || route.isCurrent?.() === false) {
        if (code) this.codes.delete(code.code)
        await Promise.all(
          outbox.map((record) =>
            this.dependencies.events.markOutboxFailed(record.outboxId, "APPROVAL_ALREADY_RESOLVED")
          )
        )
        return
      }
      this.drainReplies()
      // A desktop-only notice also promises to keep the approval available.
      return true
    } catch (error) {
      if (code) this.codes.delete(code.code)
      throw error
    }
  }

  /**
   * Returns whether the platform accepted the card.
   *
   * The caller shortens its notice on a true, so this must never report a card
   * the reader might not have: a rejected send and an unknown outcome both
   * answer false, and the full notice goes out.
   */
  private async publishCard(
    code: RemoteApprovalCode,
    presentation: ApprovalPresentation
  ): Promise<boolean> {
    const interaction = await this.dependencies.cards.publish({
      kind: "approval",
      botEventId: code.route.botEventId,
      botBindingRef: code.route.botBindingRef,
      threadId: code.route.threadId,
      principalId: code.route.principalId,
      conversationKey: code.route.conversationKey,
      // The short code is the addressable identity of this gate. Routing a
      // click through it means the card cannot take a decision the typed
      // command could not: same authorization, same audit, same single use.
      requestRef: code.code,
      targetLabel: code.route.prefix.replace(/[\u3010\u3011]/gu, "").trim(),
      build: (tag) =>
        buildApprovalCard({
          targetLabel: code.route.prefix.replace(/[\u3010\u3011]/gu, "").trim(),
          operation: presentation.operation,
          detail: presentation.detail,
          tag,
          group: code.route.kind === "group",
          allowedDecisions: code.allowedDecisions
        })
    })
    return interaction !== null
  }

  /**
   * Applies a card click by replaying it as the short code it carries.
   *
   * All decisions share the same single-use code, durable audit and runtime
   * resolver. Group approvals additionally require the owner identity check
   * performed by the gateway before it emits this card receipt; group text
   * events do not carry that proof and cannot approve local operations.
   */
  async resolveCardClick(input: {
    interactionId: string
    requestRef: string
    decision: "approve" | "reject"
    principalId: string
    conversationKey: string
  }): Promise<string> {
    const message = await this.resolveApproval(
      {
        code: input.requestRef,
        decision: input.decision,
        principalId: input.principalId,
        conversationKey: input.conversationKey
      },
      true
    )
    return message
  }

  /**
   * `operation` is passed in rather than looked up: every caller has already
   * consumed the short code from `this.codes` before the card can be closed,
   * so reading it back here would always fall through to a placeholder.
   */
  private resolveCardFor(
    requestRef: string,
    operation: string,
    outcome: string,
    outcomeStyle: "approved" | "rejected" | "neutral"
  ): void {
    const interaction = this.dependencies.cards.interactions.findByRequestRef(requestRef)
    if (!interaction) return
    const content: CardComponent[] = buildResolvedCard({
      targetLabel: interaction.targetLabel,
      operation,
      outcome,
      outcomeStyle
    })
    this.dependencies.cards.resolveDetached(interaction.interactionId, content)
  }

  /**
   * The request stays pending on the desktop; only the short code is withheld.
   * `reason` must name what is waiting and say why it cannot be shown here —
   * "操作 workflow 无法展示" told a reader neither which workflow nor whether
   * the feature was simply unsupported.
   */
  private async publishDesktopOnlyNotice(
    registration: Readonly<ApprovalBrokerRegistration>,
    route: RemoteApprovalRoute,
    reason: string
  ): Promise<boolean> {
    if (route.sendAppApprovalNotice) {
      if (!this.dependencies.broker.get(registration.request.id) || route.isCurrent?.() === false)
        return false
      return route.sendAppApprovalNotice(registration.request.id)
    }
    const queued = await this.dependencies.events.enqueueProactiveReplies(
      buildImProactiveReplies({
        deliveryId: `approval-request:${registration.request.id}`,
        conversationKey: route.conversationKey,
        text: [`${route.prefix}需要在桌面确认`, reason, DESKTOP_ONLY_WAIT_NOTICE].join("\n")
      })
    )
    if (!this.dependencies.broker.get(registration.request.id) || route.isCurrent?.() === false) {
      await Promise.all(
        queued.map((row) =>
          this.dependencies.events.markOutboxFailed(row.outboxId, "APPROVAL_ALREADY_RESOLVED")
        )
      )
      return false
    }
    this.drainReplies()
    return true
  }

  private resolveRoute(threadId: string, runtimeThreadId = threadId): RemoteApprovalRoute | null {
    const owner = getDesignApprovalOwner(runtimeThreadId)
    if (owner) {
      const session = readDesignConversation(owner.id)
      const grant = this.dependencies.access.getThreadGrant(owner.id, "design")
      if (!session || grant?.state !== "active" || grant.workspaceRevision !== session.workspaceRevision) return null
      const conversation = this.dependencies.conversations.getConversation(grant.conversationKey)
      if (conversation?.state !== "active" || conversation.principalId !== grant.principalId) return null
      return {
        principalId: grant.principalId, conversationKey: grant.conversationKey,
        threadId: owner.id, subjectKind: "design",
        workspacePath: session.workspacePath, prefix: imThreadReplyPrefix(session.title),
        isCurrent: () => {
          const latest = this.dependencies.access.getThreadGrant(owner.id, "design")
          return latest?.state === "active" && latest.grantId === grant.grantId &&
            latest.grantVersion === grant.grantVersion &&
            readDesignConversation(owner.id)?.workspaceRevision === session.workspaceRevision
        }
      }
    }
    const bot = botInteractionRoutes.get(threadId)
    const thread = this.dependencies.getThread(bot?.threadId ?? threadId)
    if (!thread) return null
    const parsed = parseStandardThreadMetadata(thread.metadata)
    const workspacePath = parsed.workspacePath ? canonicalDirectory(parsed.workspacePath) : null
    if (!workspacePath) return null
    if (botInteractionRoutes.has(threadId)) {
      return bot && (bot.kind === "dm" || bot.botEventId || bot.botBindingRef)
        ? { ...bot, workspacePath, isCurrent: () => botInteractionRoutes.get(threadId) === bot }
        : null
    }

    const threadGrant = this.dependencies.access.getThreadGrant(threadId)
    if (threadGrant?.state === "active") {
      const conversation = this.dependencies.conversations.getConversation(
        threadGrant.conversationKey
      )
      if (
        conversation?.state === "active" &&
        conversation.principalId === threadGrant.principalId
      ) {
        return {
          principalId: threadGrant.principalId,
          conversationKey: threadGrant.conversationKey,
          threadId,
          workspacePath,
          prefix: imThreadReplyPrefix(thread.title?.trim() || threadGrant.titleSnapshot)
        }
      }
    }

    for (const conversation of this.dependencies.conversations.listConversations()) {
      if (conversation.state !== "active") continue
      const target = this.dependencies.conversations
        .listTargets(conversation.conversationKey)
        .find(
          (candidate) => candidate.state === "active" && candidate.snapshot.threadId === threadId
        )
      if (!target) continue
      if (target.snapshot.kind === "feature") {
        if (!target.snapshot.grantId || !target.snapshot.grantVersion) continue
        const grant = this.dependencies.grants.getFeatureGrantById(target.snapshot.grantId)
        if (
          !grant ||
          grant.state !== "active" ||
          grant.grantVersion !== target.snapshot.grantVersion ||
          grant.principalId !== conversation.principalId
        ) {
          continue
        }
        return {
          principalId: conversation.principalId,
          conversationKey: conversation.conversationKey,
          threadId,
          workspacePath,
          prefix: imFeatureReplyPrefix({
            projectName: grant.projectNameSnapshot,
            projectId: grant.projectId,
            featureTitle: grant.featureTitleSnapshot,
            featureSlug: grant.featureSlug,
            threadTitle: thread.title
          })
        }
      }
      if (target.snapshot.kind === "inbox") {
        return {
          principalId: conversation.principalId,
          conversationKey: conversation.conversationKey,
          threadId,
          workspacePath,
          prefix: imInboxReplyPrefix()
        }
      }
    }
    return null
  }

  private uniqueCode(): string {
    this.pruneResolvedCodes()
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const code = this.dependencies.createCode().trim().toUpperCase()
      if (/^[A-F0-9]{6}$/u.test(code) && !this.codes.has(code)) return code
    }
    throw new Error("unable to allocate a unique remote approval code")
  }

  /** Drops codes whose request is no longer waiting, so none outlive its gate. */
  private pruneResolvedCodes(): void {
    for (const [code, pending] of this.codes) {
      if (!this.dependencies.broker.get(pending.requestId)) this.codes.delete(code)
    }
  }

  /**
   * The desktop decided, or the run was cancelled. The card in Zhaohu is still
   * showing "待处理" and still clickable, so it has to be closed here too —
   * otherwise the next person to scroll back finds a live-looking button for a
   * request that ended long ago.
   */
  private removeRequestCodes(requestId: string): void {
    for (const [code, pending] of this.codes) {
      if (pending.requestId !== requestId) continue
      this.codes.delete(code)
      this.resolveCardFor(code, pending.operation, "已在桌面处理", "neutral")
    }
  }

  private drainReplies(): void {
    const drainer = this.replyDrainer
    if (!drainer) return
    void drainer.sendPending().catch((error) => {
      this.dependencies.warn("Remote approval notification remains queued.", error)
    })
  }
}

export const imRemoteApprovalService = new ImRemoteApprovalService()
