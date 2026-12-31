import { botFigureRead } from "../file-attachment-parser/protocol"
import { createHash } from "node:crypto"
import { attachmentLabelRanges, fileInfoPositions, compileAttachmentMessageV2, type AttachmentPartV2 } from "../../shared/attachment-message-v2"
import { canRequestWorkOriginal, restrictBotOriginal, taskInputAttachment } from "./input-files"
import { excerptFile } from "../../shared/bots/attachment-excerpts"
import { botFrozenScope, canReadGroupOriginal, frozenBotInputs, withoutOriginalReference } from "./attachment-delivery"
import { hasAuthoredAttachmentText } from "../../shared/attachment-delivery"
import type { BotTask } from "../../shared/bots/contracts"
import { botInputImageCount, hasBotInputImages, isBotImageInput, type BotInputFile } from "../../shared/bots/input-files"
export { botImageMime, hasBotInputImages, isBotImageInput } from "../../shared/bots/input-files"
import {
  attachmentFileByteLimit,
  displayedFigureNumber,
  attachmentSourceBudgetError,
  MAX_CHAT_IMAGE_REFERENCES,
  type SubmittedChatImage
} from "../../shared/file-attachment"
import { stageChatImage, holdBotImageStage, chatImageIdForKey } from "../chat-images"
import { openStableFileHandle, readStableFileHandleBounded } from "../services/stable-file-handle"
import { inputFileSnapshot, retainedInputFileIds } from "./input-files"
import { readRestrictedImages } from "./restricted-input"
import { parseSkillUseBlock, SKILL_USE_TAG_NAME } from "../../shared/skill-use-block"

export function literalBotSkillMarker(text: string): string {
  if (!parseSkillUseBlock(text)) return text
  // An earlier opener could otherwise pair with the trailing closing tag on
  // the second pass through the runtime and change the body bound to the files.
  return text.replaceAll(`<${SKILL_USE_TAG_NAME}>`, `&lt;${SKILL_USE_TAG_NAME}>`)
}

export function botStageKey(task: Pick<BotTask, "requestId">, file: BotInputFile) {
  return JSON.stringify([task.requestId, file.id, inputFileSnapshot(file).digest])
}

function imageKey(task: Pick<BotTask, "requestId">, file: BotInputFile, index: number) {
  const key = botStageKey(task, file)
  const ordinal = file.attachment?.selection?.figures[index]
  return isBotImageInput(file) ? key : JSON.stringify([key, ordinal ? ordinal - 1 : index])
}

export function botTaskParts(task: Pick<BotTask, "origin">) {
  const origin = task.origin
  return origin.kind === "user" ? origin.attachmentSubmission?.parts :
    origin.kind === "group" || origin.kind === "work" ? origin.attachmentParts : undefined
}

export function compileBotParts(task: BotTask, parts: AttachmentPartV2[], files: readonly BotInputFile[]) {
  return compileProjectedParts(task, parts, frozenBotInputs(task, files))
}

function compileProjectedParts(task: BotTask, parts: AttachmentPartV2[], files: readonly BotInputFile[]) {
  const origin = task.origin
  const textOnly = (origin.kind === "user" || origin.kind === "work" || origin.kind === "group") &&
    origin.attachmentDelivery?.mode === "text"
  const inputs = files.map(file => {
    const projected = taskInputAttachment(task, file)
    const attachment = textOnly && !origin.attachmentDelivery?.textPlan && hasBotInputImages(file)
      ? withoutOriginalReference(projected) : projected
    const refs = Array.from({ length: botInputImageCount(file) }, (_, index) => ({
      id: chatImageIdForKey(imageKey(task, file, index)), filename: file.file.filename, width: 0, height: 0
    }))
    return { ...attachment, attachmentId: file.id, ...(isBotImageInput(file) ? { image: refs[0] } : { embeddedImages: refs }) }
  })
  const excerpts = origin.kind === "user" ? origin.attachmentSubmission?.excerpts ?? [] : []
  const selected = new Set(parts.flatMap(p => p.type === "attachment" ? [p.attachmentId] : []))
  const retained = excerpts.filter(e => selected.has("excerpt-" + e.position))
  const selectedFiles = [...inputs, ...retained.map(e => ({
    ...excerptFile(e), attachmentId: "excerpt-" + e.position
  }))]
  const message = compileAttachmentMessageV2(parts, selectedFiles, textOnly)
  // Only private user messages have a verified quote/browser envelope. Never
  // expose group or dispatcher routing instructions in the visible transcript.
  const wire = origin.kind === "user" ? origin.attachmentSubmission?.userText || "📎 附件" : undefined
  const prefix = wire && task.message.endsWith(wire) ? task.message.slice(0, -wire.length) : ""
  const displayMessage = prefix + message.displayMessage
  const labelRanges = attachmentLabelRanges(message.displayMessage, { partsV2: parts, files: selectedFiles })
    ?.map(([start, end]) => [prefix.length + start, prefix.length + end])
  // Keep selectors in this task's tool schema, out of the transcript and group notifications.
  // They only locate a snapshot. The host still checks post-Hook admission and revocation.
  const selectors = new Map<string, string>()
  let documents = 0, photos = 0
  for (const part of parts) {
    if (part.type !== "attachment") continue
    const index = files.findIndex(file => file.id === part.attachmentId)
    const file = files[index]
    if (!file) { documents++; continue } // visible excerpt, no original
    const withheld = textOnly && hasBotInputImages(file)
    if (withheld && (isBotImageInput(file) || !hasAuthoredAttachmentText(inputs[index]))) continue
    const selector = isBotImageInput(file) ? "photo-" + ++photos : "document-" + ++documents
    if (canRequestWorkOriginal(task, file) ||
        (!restrictBotOriginal(file) && !withheld && (origin.kind === "user" || canReadGroupOriginal(task, file))))
      selectors.set(selector, file.id)
  }
  // Match the private runtime's literal projection before binding the post-Hook
  // grants. Display and edit text still carry the author's original example.
  const body = origin.kind === "group" ? message.message : literalBotSkillMarker(message.message)
  return { ...message, message: body, displayMessage, prefix, labelRanges,
    fileInfoPositions: fileInfoPositions({ partsV2: parts, files: selectedFiles }), toolReferences: {
    description: "Use these input IDs in message order (count visible documents including excerpts " +
      "and standalone photos separately, starting at 1): " + ([...selectors.keys()].join(", ") || "none") + ".",
    originalIds: [...selectors.values()],
    resolve: (id: string) => selectors.get(id) ?? id
  } }
}

export type BotToolReferences = ReturnType<typeof compileBotParts>["toolReferences"]

export function botV2InputIds(task: BotTask, files: readonly BotInputFile[], body: string, compiledBody?: string) {
  const parts = botTaskParts(task)
  if (!parts) return
  const expected = compiledBody ?? compileBotParts(task, parts, files).message.trim()
  const at = expected ? body.indexOf(expected) : -1
  if (at < 0 || body.indexOf(expected, at + expected.length) >= 0) return []
  const origin = task.origin
  const textOnly = (origin.kind === "user" || origin.kind === "work" || origin.kind === "group") && origin.attachmentDelivery?.mode === "text"
  return files.filter(f => !textOnly || !hasBotInputImages(f)).map(file => file.id)
}

export function botBoundImageIds(task: Pick<BotTask, "requestId"> & Partial<Pick<BotTask, "origin">>, files: readonly BotInputFile[]) {
  const scope = task.origin && botFrozenScope({ origin: task.origin })
  if (scope?.mode === "text") return new Set<string>()
  return new Set(files.flatMap(file => {
    const selection = scope?.textPlan?.selections?.find(item => item.inputId === file.id)?.selection
    if (selection && !file.attachment?.selection)
      return selection.figures.map(n => chatImageIdForKey(imageKey(task, file, n - 1)))
    return Array.from({ length: botInputImageCount(file) },
      (_, index) => chatImageIdForKey(imageKey(task, file, index)))
  }))
}

/** Reopen the trusted snapshot through a stable descriptor. Verify the very bytes being decoded. */
export async function prepareBotInputImages(
  task: BotTask,
  threadId: string,
  body: string,
  authorizedFiles: readonly BotInputFile[],
  signal: AbortSignal,
  stage = stageChatImage,
  releases?: Set<() => Promise<void>>
): Promise<SubmittedChatImage[]> {
  const parts = botTaskParts(task)
  const inputs = parts ? frozenBotInputs(task, authorizedFiles) : authorizedFiles
  const candidates = inputs.filter(hasBotInputImages)
  const accepted = new Set(botV2InputIds(task, authorizedFiles, body) ?? retainedInputFileIds(candidates, body, task))
  const byId = new Map(candidates.map(file => [file.id, file]))
  const ordered = parts ? parts.flatMap(p => p.type === "attachment" && byId.has(p.attachmentId) ? [byId.get(p.attachmentId)!] : []) : candidates
  const files = ordered.filter(file => accepted.has(file.id))
  if (files.reduce((sum, file) => sum + botInputImageCount(file), 0) > MAX_CHAT_IMAGE_REFERENCES)
    throw new Error(`图片引用超过客户端处理上限（${MAX_CHAT_IMAGE_REFERENCES} 张，含文档内嵌图片）`)
  const budgetError = attachmentSourceBudgetError(files.map(file => file.file))
  if (budgetError) throw new Error(budgetError)
  const refs: SubmittedChatImage[] = []
  for (const file of files) {
    signal.throwIfAborted()
    const { path, directory, digest, restricted } = inputFileSnapshot(file)
    const opened = restricted ? undefined : await openStableFileHandle(directory, path)
    try {
      const bytes = opened &&
        await readStableFileHandleBounded(opened, attachmentFileByteLimit(file.file.filename), signal)
      if (bytes && (bytes.byteLength !== file.file.size || createHash("sha256").update(bytes).digest("hex") !== digest))
        throw new Error("图片原件已变化，请重新选择")
      signal.throwIfAborted()
      const direct = isBotImageInput(file)
      const input = bytes && Uint8Array.from(bytes).buffer
      const images = direct && input ? [{ index: 0, name: file.file.filename, filename: file.file.filename, bytes: input }]
        : await (async () => {
            const { documentImageLabel } = await import("../document-attachment-images")
            const read = botFigureRead(file.attachment, botInputImageCount(file))
            const page = read.page
            const parsed = input
              ? await (await import("../file-attachment-parser/client")).getFileAttachmentParserClient()
                .parse({ kind: "bytes", fileName: file.file.filename, bytes: input,
                  ...read.options }, undefined, "bot-visual:" + botStageKey(task, file), page ?? true, signal)
              : { documentImages: await readRestrictedImages(file, signal) }
            if (parsed.documentImages?.length !== botInputImageCount(file) ||
                (page && parsed.documentImages.some((image, index) =>
                  image.index !== index || page.sources[index] !== image.sourceIndex)))
              throw new Error("文档内嵌图片与上传版本不一致，请重新上传")
            return parsed.documentImages.map(image => ({
              ...image, name: "embedded" + image.extension,
              filename: documentImageLabel(file.file.filename.slice(0, 430),
                (file.attachment?.wordDrawingOrder || file.attachment?.documentFigureNumbers
                  ? displayedFigureNumber(file.attachment, image.index)
                  : file.attachment?.selection?.figures[image.index] ?? image.index + 1) - 1) + "（" + file.id + "）"
            }))
          })()
      for (const image of images) {
        signal.throwIfAborted()
        const key = imageKey(task, file, image.index)
        if (releases) releases.add(holdBotImageStage(threadId, key))
        const staged = await stage(threadId, image.name, image.bytes,
          { deduplicationKey: key, signal })
        signal.throwIfAborted()
        if (!staged.image) throw new Error("图片解码失败")
        refs.push({ id: staged.image.id, filename: direct ? staged.filename : image.filename, slot: refs.length,
          ...(parts ? { layoutVersion: 2 as const } : {}) })
      }
    } finally {
      await opened?.handle.close()
    }
  }
  return refs
}
