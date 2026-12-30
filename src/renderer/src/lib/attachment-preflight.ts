import { askAboutAttachments, AttachmentSendCancelled } from "./attachment-confirmation"
import { attachmentVisualCount, type AttachmentDeliveryScope, type AttachmentReceiptStatus } from "../../../shared/attachment-delivery"
import { presentationImageNotice, readableAttachmentName, type FileAttachment } from "../../../shared/file-attachment"
import { withoutOriginalReference } from "../../../shared/attachment-message-parts"
import type { BotAttachmentRecipient } from "../../../shared/bots/contracts"

export function deliveryReceiptLabel(status?: AttachmentReceiptStatus) {
  if (status === "stopped-unconfirmed") return "已停止，未收到投递确认"
  if (status === "stopped-unsent") return "已停止，未发送"
  if (status === "confirmed") return "已发送"
  if (status === "rejected") return "发送被拒绝"
  if (status === "not-attempted") return "未发送"
  if (status === "unknown") return "发送结果待核对"
  return "正在确认发送结果"
}

/** A detached work draft owns its extracted text, never the Bot's file capability. */
export function ordinarySubmissionFile(file: FileAttachment): FileAttachment {
  if (!file.botInputId) return file
  if (file.selection)
    throw new Error("当前聊天无法核实 Bot 附件的发送范围。请移除后重新添加。")
  if (file.fileInfoOnly) return { ...file, filePath: "", botInputId: undefined }
  if (attachmentVisualCount(file))
    throw new Error("草稿里有 Bot 会话的图片。请移除这些附件，在当前聊天中重新添加后再发送。")
  const { attachmentId, filename, content, mimeType, size, truncated } = withoutOriginalReference(file)
  if (!content.trim()) throw new Error("Bot 附件没有可转交的正文，请移除后在当前聊天中重新添加。")
  return { attachmentId, filename, content, mimeType, size, truncated, filePath: "", originalUnavailable: true }
}

/** Check the final allocation, including legacy threads with no draft preview or reader. */
export function hasPartialDirectText(file: FileAttachment): boolean {
  return file.truncated && !file.inlineKey && !file.fileInfoOnly && !file.draftImageOnly &&
    (!file.selection || file.selection.text === "auto")
}

/** A frozen text plan describes the first request. Never change it to acknowledge a warning. */
export function hasTextGap(scope: AttachmentDeliveryScope, files?: BotAttachmentRecipient["fileSummaries"]) {
  if (!scope.textPlan?.partial) return false
  if (files?.length) return !files.some(file => file.textCoverage === "on-demand") ||
    files.some(file => file.textCoverage === "partial" || file.textCoverage === "none" || file.excerptOnly)
  return !scope.routeFingerprint || !scope.textPlan.readableRemainder
}

export function describeDelivery(scope: AttachmentDeliveryScope, files?: BotAttachmentRecipient["fileSummaries"]): string {
  const text = hasTextGap(scope, files)
    ? files?.some(file => file.textCoverage === "partial" || file.textCoverage === "full") ? "仅发送部分正文"
      : files?.some(file => file.textCoverage === "none") ? "未发送附件正文" : "附件正文未完整发送"
    : undefined
  if (scope.mode === "images") return text ? "发送图片，" + text : "正文和图片"
  if (scope.omittedImages === 0) return text ?? "文字和可读附件"
  const reason = scope.capability === "text" ? "不支持图片"
    : scope.capability === "catalog-unavailable" ? "模型目录暂不可读，图片能力未确认"
    : "模型未声明是否支持图片"
  return [reason, text, `省略 ${scope.omittedImages} 张图`].filter(Boolean).join("，")
}

export function attachmentModelName(ref: string, models?: readonly { id: string; name: string }[]) {
  const readable = (name: string) => name.trim().replace(/^(?:custom|builtin|remote):/i, "")
  const configured = models?.find(model => model.id === ref)
  const label = readable(configured?.name || ref) || "当前模型"
  if (configured) {
    const duplicates = models?.filter(m => m.id !== ref && readable(m.name || m.id) === label)
    if (!duplicates?.length) return label
    const source = ref.split(":", 1)[0]
    if (duplicates.some(model => model.id.startsWith(source + ":")))
      return label + "（" + readable(ref) + "）"
  }
  if (ref.startsWith("custom:")) return label + "（自定义）"
  if (ref.startsWith("builtin:")) return label + "（内置）"
  return label
}

function sendsSlideImages(recipient: BotAttachmentRecipient) {
  return recipient.fileSummaries?.some(file => file.mode === "images" && /\.pp[ts][xm]$/i.test(file.filename))
}

export function describeRecipientDelivery(recipient: BotAttachmentRecipient, name?: (id: string) => string) {
  const summary = describeDelivery(recipient.scope, recipient.fileSummaries)
  const lines = [`${name?.(recipient.botId) ?? attachmentModelName(recipient.scope.modelId)}：${summary}`]
  if (sendsSlideImages(recipient))
    lines[0] += " · " + presentationImageNotice
  for (const file of recipient.fileSummaries ?? []) {
    const label = `附件 ${file.position} · ${readableAttachmentName(file.filename)}`
    if (file.mode === "info") {
      lines.push(`${label} — 只发送文件名和大小，模型看不到内容`)
    } else if (file.selectionLocation) {
      lines.push(`${label} — ${file.selectionLocation}`)
    } else if (file.textCoverage === "on-demand") {
      const omitted = file.imageCount && file.mode !== "images" ? `，省略 ${file.imageCount} 张图` : ""
      lines.push(`${label} — 可按需查阅正文${omitted}`)
    } else if (file.mode === "omitted" && file.textCoverage === "none") {
      lines.push(`${label} — 不发送正文，省略 ${file.imageCount} 张图`)
    } else if (file.mode === "omitted") {
      lines.push(`${label} — ${file.kind === "image" ? "不发送这张图片" : `文档只有图片，不发送（共 ${file.imageCount} 张）`}`)
    } else if (file.textCoverage === "none") {
      const images = file.mode === "images" ? `，发送 ${file.imageCount} 张图` : ""
      lines.push(`${label} — 未发送附件正文${images}`)
    } else if (file.excerptOnly) {
      lines.push(`${label} — 仅发送已保存的文字摘要（无原件）`)
    } else if (file.textCoverage) {
      const text = file.textCoverage === "partial" ? "仅发送部分正文" : "发送全部已提取正文"
      const images = file.imageCount
        ? `，${file.mode === "images" ? "发送" : "省略"} ${file.imageCount} 张图` : ""
      lines.push(`${label} — ${text}${images}`)
    } else if (file.mode === "images") {
      lines.push(`${label} — ${file.kind === "image" ? "发送独立图片" : `发送文档内容和 ${file.imageCount} 张图`}`)
    } else {
      lines.push(`${label} — ${file.imageCount ? `仅发送正文和表格，省略 ${file.imageCount} 张图` : "发送文字和可读附件内容"}`)
    }
  }
  return lines
}

/** File/recipient tokens survive display normalization, but cannot be the only user question. */
export function attachmentUserText(raw: string, cleaned: string, tokens: readonly { start: number; end: number }[]) {
  let rest = raw
  for (const token of [...tokens].sort((a, b) => b.start - a.start))
    rest = rest.slice(0, token.start) + rest.slice(token.end)
  return rest.trim() ? cleaned.trim() : ""
}

export function deliveryScope(scope: AttachmentDeliveryScope): AttachmentDeliveryScope {
  const { version, mode, modelId, capability, omittedImages, textPlan, routeFingerprint } = scope
  return { version, mode, modelId, capability, omittedImages,
    ...(routeFingerprint ? { routeFingerprint } : {}), ...(textPlan ? {
    textPlan: { digest: textPlan.digest, chars: textPlan.chars, partial: textPlan.partial }
  } : {}) }
}

export function sameDeliveryScope(left: AttachmentDeliveryScope | undefined, right: AttachmentDeliveryScope) {
  return left?.version === right.version && left.modelId === right.modelId && left.mode === right.mode &&
    left.routeFingerprint === right.routeFingerprint &&
    left.capability === right.capability && left.omittedImages === right.omittedImages &&
    left.textPlan?.digest === right.textPlan?.digest && left.textPlan?.chars === right.textPlan?.chars &&
    left.textPlan?.partial === right.textPlan?.partial
}

/** Compare what the user saw with the authoritative preflight. Group order is presentational. */
export function sameRecipientDelivery(prior: readonly BotAttachmentRecipient[], next: readonly BotAttachmentRecipient[],
  compareFiles = true) {
  return prior.length === next.length && next.every(item => {
    const saved = prior.find(entry => entry.botId === item.botId)
    return sameDeliveryScope(saved?.scope, item.scope) && (!compareFiles ||
      JSON.stringify(saved?.fileSummaries) === JSON.stringify(item.fileSummaries))
  })
}

/** A confirmation that displays the same model name cannot authorize a different account or URL. */
export function assertStableAttachmentRoute(prior: readonly BotAttachmentRecipient[] | undefined,
  actual: readonly BotAttachmentRecipient[]) {
  for (const { botId, scope } of actual) {
    const saved = prior?.find(item => item.botId === botId)?.scope
    if (saved?.routeFingerprint && saved.modelId === scope.modelId &&
        saved.routeFingerprint !== scope.routeFingerprint)
      throw new Error("模型的接收地址或账号配置已变化，请重新核对附件后发送。")
  }
}

/** A changed scope can be reviewed in the submit gesture, including before a refreshed notice paints. */
export async function reviewAttachmentChange(prior: readonly BotAttachmentRecipient[] | undefined,
  actual: BotAttachmentRecipient[], name?: (id: string) => string, compareFiles = true) {
  assertStableAttachmentRoute(prior, actual)
  if (prior && sameRecipientDelivery(prior, actual, compareFiles)) return
  const accepted = await askAboutAttachments({
    title: "请确认发送内容",
    description: "附件的发送范围有变化，请核对后再发送。",
    action: "确认发送",
    groups: actual.map(item => describeRecipientDelivery(item, name))
  })
  if (!accepted) throw new AttachmentSendCancelled()
}

export type DeliveryCheck = (allowTextOnly: boolean) => Promise<BotAttachmentRecipient[]>

/** Text previews can still be debouncing when Enter is pressed. A partial text
 * notice needs no extra consent. Keep image and already frozen queue checks. */
export async function presentDraftDelivery(prior: readonly BotAttachmentRecipient[] | undefined,
  actual: BotAttachmentRecipient[], warn: (message: string) => void, name?: (id: string) => string) {
  if (actual.some(item => item.scope.mode === "images" || item.scope.omittedImages)) {
    // Enter can beat the draft notice. Preserve the original-image warning without another dialog.
    if (!prior && actual.every(item => item.scope.mode === "images" && !hasTextGap(item.scope, item.fileSummaries))) {
      if (actual.some(sendsSlideImages)) warn(presentationImageNotice)
      return
    }
    return reviewAttachmentChange(prior, actual, name)
  }
  assertStableAttachmentRoute(prior, actual)
  const partial = actual.filter(item => hasTextGap(item.scope, item.fileSummaries))
  if (partial.length && !(prior && sameRecipientDelivery(prior, actual, false)))
    warn(partial.flatMap(item => describeRecipientDelivery(item, name)).join("\n"))
}

export async function inspectAttachmentDelivery(check: DeliveryCheck) {
  try {
    return { recipients: await check(false), allowTextOnly: false }
  } catch (error) {
    const recipients = await check(true)
    if (!recipients.length) throw error
    return { recipients, allowTextOnly: recipients.some(item => item.scope.omittedImages > 0) }
  }
}

export async function authorizeAttachmentDelivery(check: DeliveryCheck,
  confirm?: (recipients: BotAttachmentRecipient[]) => boolean | Promise<boolean>,
  present?: (recipients: BotAttachmentRecipient[]) => void | Promise<void>) {
  const outcome = await inspectAttachmentDelivery(check)
  if (outcome.allowTextOnly && !await confirm?.(outcome.recipients))
    throw new AttachmentSendCancelled()
  if (!outcome.allowTextOnly) await present?.(outcome.recipients)
  return { allowTextOnly: outcome.allowTextOnly,
    recipients: outcome.recipients.map(({ botId, scope }) => ({ botId, scope: deliveryScope(scope) })) }
}

/** A deferred draft has no recipient plan until the actual send. Compare what
 * each member receives, ignoring model keys and route-specific receipt IDs. */
export async function reviewBotDocumentDelivery(
  recipients: BotAttachmentRecipient[], name?: (id: string) => string, firstSend = false
) {
  const plans = new Set(recipients.map(({ fileSummaries }) => JSON.stringify(
    fileSummaries?.map(file => [file.mode, file.textCoverage, file.selectionLocation, file.imageCount])
  )))
  const partial = recipients.some(item => hasTextGap(item.scope, item.fileSummaries))
  const info = firstSend && recipients.some(item => item.fileSummaries?.some(file => file.mode === "info"))
  if (plans.size <= 1 && !partial && !info) return
  const accepted = await askAboutAttachments({
    title: plans.size > 1 ? "群成员收到的附件内容不同" : "请确认附件发送范围",
    description: "请核对本次发送的内容。返回修改可保留草稿。",
    action: "确认发送",
    groups: recipients.map(item => describeRecipientDelivery(item, name))
  })
  if (!accepted) throw new AttachmentSendCancelled()
}

export function confirmTextDelivery(recipients: BotAttachmentRecipient[], name?: (botId: string) => string) {
  const mixed = recipients.some(item => item.scope.mode === "images")
  return askAboutAttachments({
    title: mixed ? "部分成员收不到图片" : "不发送图片，继续吗？",
    description: mixed
      ? "支持看图的成员会收到图片，其他成员只能收到文字和可读的附件内容。"
      : "仅发送文字和可读取的附件内容。返回修改可保留草稿。",
    action: mixed ? "确认发送" : "不带图片发送",
    groups: recipients.map(item => describeRecipientDelivery(item, name))
  })
}
