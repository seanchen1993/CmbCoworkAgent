import { createHash, randomUUID } from "node:crypto"
import { card, failure, projection, readSelectedImages, smallText } from "./deferred-projection"
import {
  hasNarrowedAttachmentSelection, ON_DEMAND_LOCATION
} from "../shared/attachment-selection"
import {
  MAX_ATTACHMENT_TOTAL_CHARS, MAX_CHAT_IMAGE_REFERENCES, type FileAttachment
} from "../shared/file-attachment"
import { validateOrdinaryAttachmentInputs } from "../shared/ordinary-attachment-delivery"
import { allocateAttachmentText } from "./attachment-allocation"
import type { FileJobAdapter } from "./file-jobs"
import { documentToolsFor } from "./models/document-tools"
import { captureOrdinaryImageDraft, stageOrdinaryDocument } from "./workspace-chat-image"

export type DeferredSource = {
  owner: number
  bytes: Uint8Array
  signal: AbortSignal
  authorized: boolean
  check(): void
}

export type DeliveryBudget = {
  chars: number
  textOnly: boolean
  modelId?: string
  routeFingerprint?: string
  directDocumentsOnly?: boolean
}

async function publishSelected(
  file: FileAttachment, count: number, source: DeferredSource, adapter: FileJobAdapter
) {
  const images = await readSelectedImages(file, count, source)
  const { threadId, workspacePath } = adapter.receiptOwner
  const draft = captureOrdinaryImageDraft(threadId, workspacePath, source.check)
  return stageOrdinaryDocument(threadId, {
    ...file, documentImages: images.map((image, index) => ({ ...image, index }))
  }, draft, undefined, source.signal)
}

// An automatic duplicate must not undo a narrower request for the same bytes.
// Hash only size matches in mixed batches, never filenames or a rendered preview.
function rejectOverlappingSources(files: FileAttachment[], sources: Map<string, DeferredSource>) {
  const restricted = files.filter(file => file.deferredDocument && hasNarrowedAttachmentSelection([file]))
  const automatic = files.filter(file => file.deferredDocument && !hasNarrowedAttachmentSelection([file]))
  const digest = (file: FileAttachment) =>
    createHash("sha256").update(sources.get(file.draftTextToken!)!.bytes).digest("hex")
  const sizes = new Set(automatic.map(file => file.size))
  const hashes = new Set(restricted.filter(file => sizes.has(file.size)).map(digest))
  if (!hashes.size) return
  const protectedSizes = new Set(restricted.map(file => file.size))
  for (const file of automatic) {
    if (protectedSizes.has(file.size) && hashes.has(digest(file)))
      throw failure(file, "与仅发送部分内容的附件相同")
  }
}

export async function allocateDeferred(
  files: FileAttachment[], sources: Map<string, DeferredSource>,
  adapter: FileJobAdapter, plan: DeliveryBudget,
  keys: Map<string, string>,
  legacy: (budget: number, preview: boolean) => FileAttachment[],
  question?: string
) {
  if (!plan.routeFingerprint)
    throw new Error("无法核对当前模型，请确认模型可用后重新发送。")
  const narrowed = hasNarrowedAttachmentSelection(files)
  if (narrowed) rejectOverlappingSources(files, sources)
  const tools = !narrowed && !plan.directDocumentsOnly && documentToolsFor(plan.modelId, "program") !== "none"
  if (!tools) keys.clear()
  const staged: FileAttachment[] = []
  const prepared = new Map<string, { file: FileAttachment; count: number }>()
  const auto = new Set<string>()
  let figures = 0, required = 0
  for (const file of files) {
    const count = file.selection?.figures.length ?? (file.image ? 1 : file.embeddedImages?.length ?? 0)
    if ((figures += count) > MAX_CHAT_IMAGE_REFERENCES) throw failure(file, "的图片数量超过上限")
    if (file.deferredDocument && count && plan.textOnly) throw failure(file, "所选图片需要支持图片的模型")
  }
  for (const file of files) {
    if (!file.deferredDocument) continue
    const token = file.draftTextToken!
    const source = sources.get(token)!
    source.check()
    if (file.selection!.text === "auto") {
      if (file.selection!.figures.length) throw failure(file, "的自动选区无效")
      const small = await smallText(file, source, !tools && !narrowed ? question : undefined,
        plan.chars - required, tools)
      if (small || tools) {
        if (small && !tools) required += small.content.length
        auto.add(token)
        prepared.set(token, { file: small ?? card(file), count: 0 })
        continue
      }
    }
    const selected = await projection(file, source, narrowed ? undefined : question,
      Math.min(plan.chars, MAX_ATTACHMENT_TOTAL_CHARS) - required)
    required += selected.file.content.length
    if (required > Math.min(plan.chars, MAX_ATTACHMENT_TOTAL_CHARS))
      throw failure(file, "正文超出当前可用额度")
    prepared.set(token, selected)
  }

  // Share the same allocator with legacy drafts. Explicit ranges have priority,
  // automatic text is either complete or becomes a zero-body directory entry.
  const items = [...prepared.values()]
  const allocation = allocateAttachmentText(
    [...items.map(item => item.file), ...legacy(MAX_ATTACHMENT_TOTAL_CHARS, true)],
    plan.chars, plan.textOnly
  )
  let index = 0, remaining = plan.chars
  for (const [token, item] of prepared) {
    const file = item.file
    const fits = allocation[index++].content === file.content
    delete file.fairText
    if (fits && (!auto.has(token) || file.content)) {
      remaining -= file.content.length
      continue
    }
    if (!tools || !auto.has(token)) throw failure(file, "正文超出当前可用额度")
    if (!sources.get(token)!.authorized)
      throw failure(file, "缺少本轮完整读取授权")
    const inlineKey = randomUUID()
    keys.set(token, inlineKey)
    item.file = {
      ...card(file), onDemand: true, inlineKey,
      selection: { ...file.selection!, inline: true }, selectionLocation: ON_DEMAND_LOCATION
    }
  }
  if (keys.size > 8) {
    const ninth = files.filter(file => file.draftTextToken && keys.has(file.draftTextToken))[8]
    throw failure(ninth, "超出每批 8 份自动读取文档的上限")
  }
  const batch = randomUUID()
  try {
    for (const [token, item] of prepared) {
      if (item.file.selection!.figures.length) {
        item.file = await publishSelected(item.file, item.count, sources.get(token)!, adapter)
        staged.push(item.file)
      }
      item.file.deferredDelivery = batch
      item.file.deferredRoute = plan.routeFingerprint
      item.file.sourceSeal = adapter.seal!(item.file)
    }
    adapter.assertCurrent()
    for (const source of sources.values()) source.check()
    const direct = legacy(remaining, false)
    for (const file of direct) {
      if (!file.image && !file.inlineKey && file.truncated &&
          (!file.selection || file.selection.text === "auto"))
        throw failure(file, "的旧版草稿无法完整投递")
    }
    let position = 0
    const result = files.map(file => file.deferredDocument
      ? prepared.get(file.draftTextToken!)!.file : direct[position++])
    validateOrdinaryAttachmentInputs({ files: result, userText: "", allowTextOnly: false })
    return result
  } catch (error) {
    await Promise.allSettled(staged.map(file => adapter.rollback(file)))
    throw error
  }
}
