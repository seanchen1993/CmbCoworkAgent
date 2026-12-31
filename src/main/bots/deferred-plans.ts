import { createHash } from "node:crypto"
import type { AttachmentDeliveryScope, AttachmentEndpoint } from "../../shared/attachment-delivery"
import { MAX_MODEL_REQUEST_IMAGE_BYTES } from "../../shared/chat-image-budget"
import {
  hasNarrowedAttachmentSelection,
  type AttachmentSelection
} from "../../shared/attachment-selection"
import { BotError, type BotAttachmentPreflight } from "../../shared/bots/contracts"
import { botInputImageCount, type BotInputFile } from "../../shared/bots/input-files"
import {
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_CHAT_IMAGE_REFERENCES,
  readableAttachmentName,
  type FileAttachment
} from "../../shared/file-attachment"
import { isDeferredBotEnabled } from "../draft-excerpts"
import { documentToolsFor } from "../models/document-tools"
import type { DocumentImage } from "../document-attachment-images"
import { prepareBotProjection } from "./deferred-projection"
import { prepareRestrictedInput, selectionPayloadBytes } from "./restricted-input"
import { inputFileSnapshot } from "./input-files"
import { wordTextVersion } from "../desktop-reader/index-projection"

type Request = Pick<BotAttachmentPreflight, "selections" | "userText">
export type DeferredPlan = {
  botId: string
  key: string
  files: BotInputFile[]
  choices: Map<string, AttachmentSelection>
  direct: boolean
  images: number
  question?: string
  endpoint: AttachmentEndpoint
}
type Restricted = Awaited<ReturnType<typeof prepareRestrictedInput>>
type Snapshot = {
  botId: string
  projections: Map<string, FileAttachment>
  bytes: number
  expires: number
  timer: NodeJS.Timeout
}
const maxDiskBytes = 128 * 1024 * 1024
const maxCacheBytes = 32 * 1024 * 1024
const lifetime = 5 * 60 * 1000

export const invalidPlan = () =>
  new BotError("CONFLICT", "附件或读取权限已变化，请重新选择并核对发送范围。")

export function deferredBotInput(input: BotInputFile) {
  return input.attachment?.botDocumentVersion === 2 || !!input.attachment?.deferredDocument
}

export function deferredReaderKey(id: string, filename: string) {
  const version = wordTextVersion(filename)
  return version ? id + "\0" + version : id
}

export function matchesReader(input: BotInputFile, owner: (id: string) => string) {
  const proof = input.attachment?.botInlineReader
  if (!proof) return false
  return proof === owner(input.id) || (input.attachment?.botDocumentVersion === 2 &&
    (proof === owner(deferredReaderKey(input.id, input.file.filename)) ||
      (!!wordTextVersion(input.file.filename) && proof === owner(input.id + "\0word-text-2"))))
}

export function checkDeferredOwner(input: BotInputFile, owner?: (id: string) => string) {
  const file = input.attachment
  if (
    !owner ||
    file?.botDocumentVersion !== 2 ||
    !file.deferredDocument ||
    !file.botInlineReader ||
    !matchesReader(input, owner) ||
    file.botInputId !== input.id ||
    file.selection ||
    !file.fairText ||
    file.filePath ||
    file.fileInfoOnly ||
    file.content ||
    file.onDemand ||
    botInputImageCount(input)
  )
    throw invalidPlan()
}

export function deferredPlan(
  files: BotInputFile[],
  request: Request,
  botId: string,
  workId: string | undefined,
  groupId: string | undefined,
  owner: ((id: string) => string) | undefined,
  route: (images: boolean) => AttachmentEndpoint,
  purpose: "program" | "viewer"
): DeferredPlan {
  const choices = new Map(request.selections?.map((item) => [item.inputId, item.selection]))
  const narrowed = hasNarrowedAttachmentSelection(request.selections ?? [])
  const restricted = new Set<string>(),
    automatic = new Set<string>()
  let images = 0
  const sources = files.map((input) => {
    const selection = choices.get(input.id)
    images += selection?.figures.length ?? botInputImageCount(input)
    if (!deferredBotInput(input)) {
      if (narrowed && input.attachment && !input.attachment.fileInfoOnly) {
        const { digest } = inputFileSnapshot(input)
        if (hasNarrowedAttachmentSelection([{ selection }])) restricted.add(digest)
        else automatic.add(digest)
      }
      return [input.id, input.blockHash, selection]
    }
    checkDeferredOwner(input, owner)
    const entry = input.attachment!.selectionEntry
    if (
      !selection ||
      !entry ||
      entry !== selection.entry ||
      (entry !== (groupId ? "bot-group" : "bot-private") && entry !== "bot-new") ||
      !isDeferredBotEnabled({
        kind: "bot",
        botId,
        workId,
        groupId,
        fairText: true,
        entry: groupId ? "bot-group" : "bot-private"
      }) ||
      !isDeferredBotEnabled({ kind: "bot", botId, workId, groupId, fairText: true, entry })
    )
      throw invalidPlan()
    const { digest } = inputFileSnapshot(input)
    if (hasNarrowedAttachmentSelection([{ selection }])) restricted.add(digest)
    else automatic.add(digest)
    return [input.id, input.blockHash, selection, digest]
  })
  if (images > MAX_CHAT_IMAGE_REFERENCES)
    throw new BotError("CONFLICT", "图片数量超过上限，请拆批发送。")
  if ([...restricted].some((digest) => automatic.has(digest)))
    throw new BotError("CONFLICT", "同一份文件不能同时发送选区和全文，请移除重复附件。")
  const endpoint = route(images > 0)
  if (!endpoint.routeFingerprint || !endpoint.modelId) throw invalidPlan()
  if (
    endpoint.capability !== "vision" &&
    files.some((input) => deferredBotInput(input) && choices.get(input.id)?.figures.length)
  )
    throw new BotError("CONFLICT", "所选图片需要支持图片的模型，请移除图片或更换模型。")
  const direct = narrowed || documentToolsFor(endpoint.modelId, purpose) === "none"
  // Preflight uses card order and enqueue uses picker order. The final text digest
  // separately commits to visual order, so compare the sources by unique input id.
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        botId,
        workId,
        groupId,
        endpoint,
        direct,
        request.userText,
        sources.sort((a, b) => String(a[0]).localeCompare(String(b[0])))
      ])
    )
    .digest("hex")
  return { key, botId, choices, files, direct, endpoint, images,
    question: direct && !narrowed ? request.userText?.slice(0, 2048) : undefined }
}

/** A short, bounded bridge between asynchronous preflight and the atomic
 * enqueue. There are no original bytes or image pixels here. Never rebuild
 * an expired entry from renderer data or reuse another recipient's result. */
export class DeferredBotPlans {
  private readonly snapshots = new Map<string, Snapshot>()
  private bytes = 0
  private diskBytes = 0
  private readonly restricted = new WeakMap<FileAttachment, Restricted>()
  private scheduled = false
  reclaim?: () => Promise<void>

  /** Each narrowed choice gets an independent lease. After the synchronous
   * admission transaction settles, the receipt index owns exactly one copy. */
  private discard(projections: Map<string, FileAttachment>) {
    for (const file of projections.values()) {
      const lease = this.restricted.get(file)
      if (!lease) continue
      lease.release()
      this.restricted.delete(file)
      if (this.scheduled || !this.reclaim) continue
      this.scheduled = true
      queueMicrotask(() => {
        this.scheduled = false
        void this.reclaim?.().catch(() => console.warn("[Bots] 选区附件清理待重试"))
      })
    }
  }

  restrictedPath(projection: FileAttachment) {
    if (projection.selection?.text === "auto") return
    const path = this.restricted.get(projection)?.path
    if (!path) throw invalidPlan()
    return path
  }

  private remove(key: string) {
    const entry = this.snapshots.get(key)
    if (!entry) return
    clearTimeout(entry.timer)
    this.discard(entry.projections)
    this.bytes -= entry.bytes
    this.snapshots.delete(key)
  }

  release(ids?: string[]) {
    for (const [key, snapshot] of this.snapshots)
      if (!ids || ids.some((id) => snapshot.projections.has(id))) this.remove(key)
  }

  private supersede(plan: DeferredPlan) {
    for (const [key, snapshot] of this.snapshots) {
      if (plan.botId === snapshot.botId && plan.files.some(file => snapshot.projections.has(file.id)))
        this.remove(key)
    }
  }

  async prepare(plan: DeferredPlan, signal: AbortSignal, check: () => void, available = MAX_ATTACHMENT_TOTAL_CHARS) {
    this.supersede(plan)
    const projections = new Map<string, FileAttachment>()
    try {
      let bytes = 0,
        required = 0,
        directories = 0,
        imageBytes = 0
      for (const file of plan.files) {
        if (!deferredBotInput(file)) continue
        const choice = plan.choices.get(file.id)!
        let images: DocumentImage[] | undefined
        const projection = await prepareBotProjection(
          file,
          choice,
          plan.direct,
          signal,
          check,
          (selected) => {
            images = selected
          },
          plan.question,
          available - required
        )
        if (projection.onDemand && ++directories > 8)
          throw new BotError(
            "CONFLICT",
            "「" + readableAttachmentName(file.file.filename) + "」超出每批 8 份自动读取文档的上限，请分批发送。"
          )
        if (plan.direct || choice.text !== "auto") required += projection.content.length
        if (required > MAX_ATTACHMENT_TOTAL_CHARS)
          throw new BotError("CONFLICT", "正文超出当前可用额度，请分批发送或更换模型。")
        projections.set(file.id, projection)
        if (choice.text !== "auto") {
          imageBytes +=
            projection.previewImageBytes?.reduce<number>((sum, n) => sum + (n ?? 0), 0) ?? 0
          if (imageBytes > MAX_MODEL_REQUEST_IMAGE_BYTES)
            throw new BotError("CONFLICT", "图片累计超过 24 MiB，请分批发送。")
          const reserved = selectionPayloadBytes(images)
          if (this.diskBytes + reserved > maxDiskBytes)
            throw new BotError("CONFLICT", "待发送的图片占用过大，请分批发送或稍后重试。")
          this.diskBytes += reserved
          try {
            const lease = await prepareRestrictedInput(file, projection, signal, check, images)
            this.restricted.set(projection, {
              path: lease.path,
              release: () => {
                this.diskBytes -= reserved
                lease.release()
              }
            })
          } catch (error) {
            this.diskBytes -= reserved
            throw error
          }
        }
        bytes += 512 + 2 * JSON.stringify(projection).length
        if (bytes > maxCacheBytes) throw new BotError("CONFLICT", "预检内容过大，请拆批发送。")
      }
      check()
      const now = Date.now()
      this.supersede(plan)
      for (const [key, snapshot] of this.snapshots) {
        if (
          snapshot.expires <= now ||
          this.bytes + bytes > maxCacheBytes ||
          this.snapshots.size >= 512
        )
          this.remove(key)
      }
      const { key } = plan
      const timer = setTimeout(() => this.remove(key), lifetime)
      timer.unref()
      this.snapshots.set(key, { botId: plan.botId, projections, bytes, expires: now + lifetime, timer })
      this.bytes += bytes
    } catch (error) {
      this.discard(projections)
      throw error
    }
  }

  resolve(plan: DeferredPlan, displayOnly: boolean) {
    if (displayOnly) {
      // Display never reads a file. An empty candidate here is deliberately
      // non-replayable and will be replaced by the real preflight.
      return new Map(
        plan.files.filter(deferredBotInput).map((file) => {
          const selection = plan.choices.get(file.id)!
          const projection: FileAttachment = {
            ...file.attachment!,
            selection,
            embeddedImageCount: selection.figures.length,
            ...(selection.inline && !plan.direct ? { onDemand: true } : {})
          }
          return [file.id, projection]
        })
      )
    }
    const snapshot = this.snapshots.get(plan.key)
    if (!snapshot || snapshot.expires <= Date.now()) {
      this.remove(plan.key)
      throw invalidPlan()
    }
    return snapshot.projections
  }
}

export function hasDeferredDirectory(scope?: AttachmentDeliveryScope) {
  return !!scope?.textPlan?.selections?.some((item) => item.deferredProjection?.onDemand)
}
