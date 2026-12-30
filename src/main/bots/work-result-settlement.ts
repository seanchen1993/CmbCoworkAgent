import { isAbsolute, parse, relative, sep } from "node:path"
import { botWorkAttachmentHref, botWorkHistoryHref, botWorkHref, parseBotWorkAttachmentHref, parseBotWorkHistoryHref } from "../../shared/bots/work-history"
import type { BotDeliveredFile } from "../../shared/bots/file-delivery"
import type { BotResultDelivery, BotWorkSummary } from "../../shared/bots/work"
import type { BotTask, BotTaskState } from "../../shared/bots/contracts"
import { splitBotInlineReasoning } from "../../shared/bots/inline-reasoning"

export function isBoardCommentTurn(task: BotTask): boolean {
  return task.origin.kind === "user" && (task.origin.boardComment === true || task.requestId.startsWith("board-comment-"))
}

export function needsBoardResponse(task: BotTask, work: BotWorkSummary): boolean {
  // A group repair can carry the original audience on the origin instead of mockSource.
  // Its final reply goes back through the parent Bot, just as on the first execution.
  if (task.mockSource || task.origin.groupReplySource || task.workId !== work.id || work.featureSlug) return false
  if (work.boardStatus === "blocked") return isBoardCommentTurn(task)
  if (work.boardStatus !== "in_progress" && work.boardStatus !== "in_review") return false
  if (task.origin.kind === "work") return work.completionPolicy !== "chat_continuous"
  if (task.origin.kind === "bot") return task.origin.expectsReply && !!task.origin.collaborationExecution &&
    (work.completionPolicy === "review_required" || work.completionPolicy === "bot_review")
  if (task.origin.kind !== "user") return false
  return isBoardCommentTurn(task) || (work.completionPolicy !== "chat_continuous" &&
    (work.taskOriginKind === "manual" || task.requestId.startsWith("work-start-") || task.requestId.startsWith("board-reject-")))
}

export interface BotWorkResultAttachmentReference {
  sourceTaskId: string
  callId: string
  fileIndex: number
}

/** Internal mapping of a final citation to a command actually read by this private review. */
export type BotWorkResultCommandReference = { evidenceId: string; sourceTaskId: string } & (
  | { kind: "foreground"; callId: string }
  | { kind: "background"; commandId: string }
)

export interface BotWorkResultAttachment extends BotWorkResultAttachmentReference {
  /** The tool call's disposition, independent of content-addressed snapshot reuse. */
  deliveryPhase?: "interim" | "final"
  file: BotDeliveredFile
  owner?: { workId: string; threadId: string; incarnation: string }
  finalMessageId?: string
  assistantMessageId?: string
}

/** Labels for the local share picker. The stable selection is the index in the reviewed packet. */
export function groupAttachmentLabels(items: readonly BotWorkResultAttachment[], workspace?: string): string[] {
  const names = items.map(({ file }) => file.name)
  const labels = items.map(({ file }, index) => {
    if (names.indexOf(file.name) === names.lastIndexOf(file.name)) return file.name
    if (workspace && isAbsolute(workspace) && parse(workspace).root !== workspace && isAbsolute(file.filePath)) {
      const path = relative(workspace, file.filePath)
      if (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep) && path.includes(sep))
        return path.split(sep).join("/")
    }
    return `${file.name}（附件 ${index + 1}，${file.size.toLocaleString("zh-CN")} 字节）`
  })
  return labels.map((label, i) => labels.indexOf(label) === labels.lastIndexOf(label) ? label : `${label}（附件 ${i + 1}）`)
}

export interface BotWorkResultExecutionEvidence {
  taskId: string
  threadId: string
  finalMessageId?: string
  /** Private process endpoint for a silent physical turn. Never used as a result link. */
  processMessageId?: string
  deliveries: BotWorkResultAttachment[]
  foregroundCommands?: { callId: string; command: string; exactCommand?: true; directory?: string;
    exitCode: number; output: string; excerpt: boolean; startedAt?: number; observedAt?: number }[]
}

export interface BotWorkResultReviewRecord {
  /** Absent on pre-upgrade reviews, which retain the existing verification contract. */
  delivery?: import("../../shared/bots/work").BotResultDelivery
  combined?: { workId: string; requestTaskId: string; executionTaskId: string }[]
  interimFiles?: string[]
  selectionReason?: string
  requestTaskId: string
  authorityTaskId: string
  sourceTaskIds?: string[]
  incarnation: string
  phase: "executing" | "waiting" | "checking" | "interrupted" | "settled" | "retired"
  attempts: number
  repairs: number
  executionTaskId: string
  executionIds: string[]
  /** Standalone input that superseded an earlier execution in this request chain. */
  inputExecutionTaskId?: string
  /** First automatically attachable receipt after the latest accepted input. */
  attachmentBoundary?: { taskId: string; deliveryOffset: number }
  /** Accepted input that owns the current command and peer evidence. */
  commandScopeId?: string
  repairTaskId?: string
  reviewTaskId?: string
  outcome?: {
    state: BotTaskState
    text: string
    truncated: boolean
    /** A quiet continuation can keep the prior visible result. Null records that no source is available. */
    finalMessageId?: string | null
  }
  lastRepairFingerprint?: string
  deliveryOnly?: true
  redirectedExecutionTaskId?: string
}

export type BotWorkAcceptance = { workId: string; expectedVersion: number; executionTaskId: string }

/** The final assistant row and the original peer file versions delivered by this run. */
export type PeerWorkDelivery = { messageId: string; files: BotDeliveredFile[] }

export interface BotWorkResultPublication {
  /** The parent accepted only these submissions. Acknowledgement still checks each live task. */
  accepted?: BotWorkAcceptance[]
  /** Drafts and final reports can both be reported. Only a final can address recipients. */
  deliveryPhase?: "interim" | "final"
  /** Execution history within this input only. Never resolve a later input by work ID. */
  replyExecutionIds?: string[]
  /** Frozen local sources in dispatch order, including the lead. One reply still owns delivery. */
  sources?: BotWorkResultSource[]
  /** Frozen at review. Reconnecting the work cannot make an earlier group result private. */
  groupAudience?: { scopeId: string; reply?: { bindingId: string; grantVersion: number } }
  id: string
  botId: string
  workId: string
  workThreadId: string
  incarnation: string
  requestTaskId: string
  executionTaskId: string
  /** Visible result in the same request chain, possibly before the final execution. */
  finalMessageId?: string
  sourceCreatedAt: number
  /** Already persisted final reply of the normal parent Bot turn; never a model-supplied ID. */
  responseMessageId?: string
  /** Original streamed text, retained if dependency validation amends the publication. */
  responseText?: string
  kind: "reported" | "ready" | "blocked" | "needs_user" | "interrupted"
  summary: string
  /** Absent on older receipts, whose persisted publication text must remain identical on retry. */
  attachmentLinkVersion?: 1
  /** Exact silent commands this result still needs. Empty explicitly means an offline result. */
  serviceIds?: string[]
  /** A selected dependency became unavailable while this result was being settled. */
  unavailableDependency?: true
  attachments: BotWorkResultAttachment[]
  /** Reviewed selection for a group that did not receive the owner's drafts, only when different. */
  groupSyncAttachments?: BotWorkResultAttachment[]
  /** Formal files in the same request scope that are available in its original history. */
  moreAttachments?: { count: number; messageId?: string }
}

export type BotWorkResultSource = Pick<BotWorkResultPublication,
  "workId" | "workThreadId" | "incarnation" | "requestTaskId" | "executionTaskId" | "finalMessageId" | "replyExecutionIds"> & { title: string }

/** Earlier App receipts identified drafts only in the host-issued publication id. */
export function canAddressWorkResult(packet: BotWorkResultPublication): boolean {
  if (packet.kind !== "reported" && packet.kind !== "ready") return false
  return packet.deliveryPhase ? packet.deliveryPhase === "final" :
    !packet.id.startsWith(`work-result-publication-${packet.requestTaskId}-${packet.executionTaskId}-draft-`)
}

export function workResultLinks(packet: Pick<BotWorkResultPublication, "sources" | "finalMessageId" | "workId" | "incarnation">) {
  if (!packet.sources?.length) return packet.finalMessageId
    ? `[查看原任务结果](${botWorkHistoryHref({ workId: packet.workId, messageId: packet.finalMessageId, incarnation: packet.incarnation })})`
    : ""
  return packet.sources.map(({ workId, title, incarnation, finalMessageId }, i) => {
    const label = title.replace(/\p{Cc}/gu, " ").trim().slice(0, 160).replace(/([\\[\]*_`<>])/g, "\\$1")
    const href = finalMessageId ? botWorkHistoryHref({ workId, incarnation, messageId: finalMessageId }) : botWorkHref(workId)
    return `- [${label || "任务 " + (i + 1)}](${href})`
  }).join("\n")
}

/** Reconstruct the exact local links from the frozen receipt, including on retry and historical repair. */
export function workResultFooter(publication: BotWorkResultPublication): string {
  const historyHref = (messageId: string) =>
    botWorkHistoryHref({ workId: publication.workId, messageId, incarnation: publication.incarnation })
  const links = publication.attachments.map((item) => {
    const owner = item.owner
    const name = item.file.name
      .replace(/\p{Cc}/gu, " ")
      .replace(/([\\[\]])/g, "\\$1")
      .slice(0, 160)
    const messageId = item.assistantMessageId ?? item.finalMessageId
    if (!messageId) return `- [${name}](${botWorkHref(owner?.workId ?? publication.workId)})`
    const href = publication.attachmentLinkVersion === 1 && item.assistantMessageId
      ? botWorkAttachmentHref({ workId: owner?.workId ?? publication.workId, messageId: item.assistantMessageId,
          incarnation: owner?.incarnation ?? publication.incarnation, callId: item.callId, fileIndex: item.fileIndex })
      : botWorkHistoryHref({ workId: owner?.workId ?? publication.workId, messageId, incarnation: owner?.incarnation ?? publication.incarnation })
    return `- [${name}](${href})`
  })
  const more = publication.moreAttachments
  const moreHref = more?.messageId ? historyHref(more.messageId) :
    publication.finalMessageId ? historyHref(publication.finalMessageId) : botWorkHref(publication.workId)
  return [
    ...(links.length ? [links.join("\n")] : []),
    ...(more ? [`[${workResultMoreAttachmentsLabel(more.count)}，点击查看](${moreHref})`] : []),
    workResultLinks(publication)
  ].filter(Boolean).join("\n\n")
}

/** An already reviewed alternative kept only until the first publication is prepared. */
export type BotWorkResultPublicationChoice = Pick<BotWorkResultPublication,
  "kind" | "summary" | "serviceIds" | "unavailableDependency" | "attachments" | "moreAttachments" | "accepted">

export function describeUnavailableWorkService(result: Pick<BotWorkResultPublicationChoice, "kind" | "summary">) {
  return { unavailableDependency: true as const, ...(result.kind === "ready"
    ? { kind: "blocked" as const, summary: "成果所需的服务已停止或就绪状态已失效，请在原任务查看已交付内容。" }
    : { kind: result.kind, summary: `成果所需的服务当前不可用。${result.kind === "reported" ? "原报告" : "原核查记录"}为「${splitBotInlineReasoning(result.summary).body}」` }) }
}

export function workResultMoreAttachmentsLabel(count: number): string {
  return `原任务还有 ${count} 个文件可查看`
}

export type BotWorkResultReviewCommit =
  | { state: "repair"; task: BotTask }
  | { state: "publish"; publication: BotWorkResultPublication }
  | { state: "yielded" }

export const BOT_WORK_RESULT_REPAIR_LIMIT = 2
export const BOT_WORK_RESULT_PUBLICATION_RETRY_LIMIT = 2
export const BOT_WORK_RESULT_DEFAULT_ATTACHMENT_LIMIT = 16
export const BOT_WORK_RESULT_SELECTED_ATTACHMENT_LIMIT = 64
export const BOT_WORK_RESULT_SERVICE_LIMIT = 16
export const BOT_WORK_RESULT_COMMAND_EVIDENCE_BASE = 8
export const BOT_WORK_RESULT_COMMAND_EVIDENCE_EXTRA = 8

export function hasWorkCommandOutput(output: unknown): boolean {
  if (typeof output !== "string") return false
  const text = output.trim()
  return text !== "" && text !== "<no output>"
}

export interface BotWorkResultServices {
  items: { id: string; command: string; state: string; ready: boolean;
    readiness?: { checkId: string; checkedAt: number; reason: string } }[]
  truncated: boolean
}

export function workResultServiceReadAllowance(services?: BotWorkResultServices): number {
  return Math.min(BOT_WORK_RESULT_COMMAND_EVIDENCE_EXTRA,
    services?.items.filter(item => item.state === "accepted" && !item.ready).length ?? 0)
}

/** The publication was accepted, but its transcript write or acknowledgement could not be confirmed. */
export class RetryableBotWorkPublicationError extends Error {
  constructor(options?: ErrorOptions) {
    super("原结果投递未确认，请在原任务查看已有成果。", options)
  }
}

/** Formal attachment rows and the current result link are generated from Host receipts. */
export function normalWorkResultSummary(text: string, workId: string,
  publication?: Pick<BotWorkResultPublication, "finalMessageId" | "attachments">): string {
  const deliveredNames = new Set(publication?.attachments.map(item => item.file.name
    .replace(/\p{Cc}/gu, " ").replace(/([\\[\]])/g, "\\$1").slice(0, 160)))
  let fence: { marker: string; length: number } | undefined
  return splitBotInlineReasoning(text).body.split("\n").filter(line => {
    const delimiter = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    if (delimiter) {
      if (!fence) fence = { marker: delimiter[1][0], length: delimiter[1].length }
      else if (delimiter[1][0] === fence.marker && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = undefined
      return true
    }
    if (fence || /^(?: {4}|\t)/.test(line)) return true
    const link = line.trim().match(/^(?:(?:[-*+]|\d{1,9}[.)])\s+)?\[((?:\\.|[^\]\\])+)\]\((#bot-history\/[^\s)]+)\)$/)
    if (!link) return true
    if (parseBotWorkAttachmentHref(link[2])?.workId === workId) return false
    const history = parseBotWorkHistoryHref(link[2])
    if (history?.workId !== workId) return true
    // A file label pointing at this result is an echoed delivery row, not an
    // attachment preview. Keep other messages and prose citations intact.
    if (publication?.finalMessageId === history.messageId && deliveredNames.has(link[1])) return false
    return link[1] !== "查看原任务结果"
  }).join("\n").trimEnd()
}

/** A host-only publication writes one durable message without acquiring the model's turn. */
export function botPublicationLease(task: Pick<import("../../shared/bots/contracts").BotTask, "threadId" | "origin">): string {
  return task.origin.kind === "work_result" && task.origin.review?.phase === "publish"
    ? `bot-result-publication:${task.threadId}` : task.threadId
}

/** A filename chosen by the parent identifies a deliverable only when it matches one logical file. */
export function requestedWorkFiles<T>(items: Iterable<T>, required: readonly string[] | undefined, fileOf: (item: T) => BotDeliveredFile): T[] {
  if (!required?.length) return []
  const wanted = new Set(required)
  const matches = new Map<string, T | null>()
  for (const item of items) {
    const file = fileOf(item)
    if (wanted.has(file.name)) matches.set(file.name, matches.has(file.name) ? null : item)
  }
  return [...wanted].flatMap(name => {
    const match = matches.get(name)
    return match == null ? [] : [match]
  })
}

/** The dispatch freezes the delivery contract. A correction cannot approve a pending release. */
export function mergeWorkDelivery(prior?: BotResultDelivery, next?: BotResultDelivery): BotResultDelivery {
  const delivery = { ...prior, ...next }
  if (prior?.review === "combine" && prior.waitForAll !== false) delivery.waitForAll = true
  if (prior?.confirmBeforeSending) delivery.confirmBeforeSending = true
  if (prior?.requireUserReview) delivery.requireUserReview = true
  return delivery
}

/** Stamp only new dispatches. A persisted combine without this flag promised one reply. */
export function dispatchedWorkDelivery(delivery: BotResultDelivery): BotResultDelivery {
  return delivery.review === "combine" ? { ...delivery, waitForAll: delivery.waitForAll ?? false } : delivery
}
