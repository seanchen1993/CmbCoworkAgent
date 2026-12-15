import { attachmentVisualCount, type AttachmentDeliveryScope, type AttachmentReceiptStatus } from "../../../shared/attachment-delivery"
import { presentationImageNotice, type FileAttachment } from "../../../shared/file-attachment"
import { withoutOriginalReference } from "../../../shared/attachment-message-parts"
import type { BotAttachmentRecipient } from "../../../shared/bots/contracts"

export function deliveryReceiptLabel(status?: AttachmentReceiptStatus) {
  if (status === "stopped-unconfirmed") return "已停止，未收到投递确认"
  if (status === "stopped-unsent") return "已停止，未发送"
  if (status === "confirmed") return "端点已确认"
  if (status === "rejected") return "投递已拒绝"
  if (status === "not-attempted") return "未向端点发送"
  if (status === "unknown") return "投递结果待核对"
  return "投递范围待确认"
}

/** A detached work draft owns its extracted text, never the Bot's file capability. */
export function ordinarySubmissionFile(file: FileAttachment): FileAttachment {
  if (!file.botInputId) return file
  if (file.fileInfoOnly) return { ...file, filePath: "", botInputId: undefined }
  if (attachmentVisualCount(file))
    throw new Error("草稿里有 Bot 会话的图片。请移除这些附件，在当前聊天中重新添加后再发送。")
  const { attachmentId, filename, content, mimeType, size, truncated } = withoutOriginalReference(file)
  if (!content.trim()) throw new Error("Bot 附件没有可转交的正文，请移除后在当前聊天中重新添加。")
  return { attachmentId, filename, content, mimeType, size, truncated, filePath: "", originalUnavailable: true }
}

export function describeDelivery(scope: AttachmentDeliveryScope): string {
  if (scope.mode === "images") return "正文和图片"
  if (scope.omittedImages === 0) return "文字和可读附件"
  const reason = scope.capability === "text" ? "模型仅支持文字"
    : scope.capability === "catalog-unavailable" ? "模型目录暂不可读，图片能力未确认"
    : "模型未声明图片能力"
  return `文字和可读附件，发送 0 张图，省略 ${scope.omittedImages} 张图（${reason}）`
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

export function describeRecipientDelivery(recipient: BotAttachmentRecipient, name?: (id: string) => string) {
  const lines = [`${name?.(recipient.botId) ?? attachmentModelName(recipient.scope.modelId)}：${describeDelivery(recipient.scope)}`]
  if (recipient.fileSummaries?.some(file => file.mode === "images" && /\.pptx$/i.test(file.filename)))
    lines[0] += " · " + presentationImageNotice
  for (const file of recipient.fileSummaries ?? []) {
    const label = `附件 ${file.position} · ${file.filename}`
    if (file.mode === "info") {
      lines.push(`${label} — 仅文件信息，未提取正文`)
    } else if (file.excerptOnly) {
      lines.push(`${label} — 仅发送已保存的文字摘要（无原件）`)
    } else if (file.mode === "images") {
      lines.push(`${label} — ${file.kind === "image" ? "发送独立图片" : `发送文档内容和 ${file.imageCount} 张图`}`)
    } else if (file.mode === "omitted") {
      lines.push(`${label} — 完全跳过${file.kind === "image" ? "独立图片" : "纯图文档"}，省略 ${file.imageCount} 张图`)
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
  const { version, mode, modelId, capability, omittedImages } = scope
  return { version, mode, modelId, capability, omittedImages }
}

export function sameDeliveryScope(left: AttachmentDeliveryScope | undefined, right: AttachmentDeliveryScope) {
  return left?.version === right.version && left.modelId === right.modelId && left.mode === right.mode &&
    left.capability === right.capability && left.omittedImages === right.omittedImages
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

/** A changed scope can be reviewed in the submit gesture, including before a refreshed notice paints. */
export function reviewAttachmentChange(prior: readonly BotAttachmentRecipient[] | undefined,
  actual: BotAttachmentRecipient[], name?: (id: string) => string, compareFiles = true) {
  if (prior ? sameRecipientDelivery(prior, actual, compareFiles) : actual.every(item => item.scope.mode === "images")) return
  const lines = actual.flatMap(item => describeRecipientDelivery(item, name))
  if (!window.confirm([...lines, "", "请核对当前附件发送范围。确认发送？"].join("\n")))
    throw new Error("草稿已保留，请核对当前附件发送范围。")
}

export type DeliveryCheck = (allowTextOnly: boolean) => Promise<BotAttachmentRecipient[]>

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
  confirm?: (recipients: BotAttachmentRecipient[]) => boolean,
  present?: (recipients: BotAttachmentRecipient[]) => void) {
  const outcome = await inspectAttachmentDelivery(check)
  if (outcome.allowTextOnly && !confirm?.(outcome.recipients))
    throw new Error("草稿已保留。可更换视觉模型，或确认仅发送文字和可读附件。")
  if (!outcome.allowTextOnly) present?.(outcome.recipients)
  return { allowTextOnly: outcome.allowTextOnly,
    recipients: outcome.recipients.map(({ botId, scope }) => ({ botId, scope: deliveryScope(scope) })) }
}

export function confirmTextDelivery(recipients: BotAttachmentRecipient[], name?: (botId: string) => string) {
  const lines = recipients.flatMap(recipient => describeRecipientDelivery(recipient, name))
  return window.confirm([...lines, "", "确认仅向上述文本端点发送文字和可读附件？取消将保留草稿。"].join("\n"))
}
