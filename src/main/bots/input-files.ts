import { createHash } from "node:crypto"
import { lstat } from "node:fs/promises"
import { basename, dirname, isAbsolute, join } from "node:path"
import type { BotTask } from "../../shared/bots/contracts"
import { isPagedChatDocument, isParsedPagedDocument, type FileAttachment } from "../../shared/file-attachment"
import { hasBotInputImages, isBotImageInput, type BotInputFile } from "../../shared/bots/input-files"
import { compileTextAttachmentParts } from "../../shared/attachment-delivery"
import { buildAttachmentMessageParts } from "../../shared/attachment-message-parts"
import { hashBotFile, MAX_BOT_IMPORT_FILE_BYTES, snapshotBotDeliveryFile } from "./file-copy"

export const workInputPinKey = (workId: string): string => `work-${workId}`

export class WorkOriginalDeclined extends Error {}

/** A private snapshot can back admitted figures without allowing original-file tools. */
export function restrictBotOriginal(file: BotInputFile) {
  return file.attachment?.fileInfoOnly || !!file.attachment?.selectionEntry ||
    file.attachment?.botDocumentVersion !== undefined ||
    isParsedPagedDocument(file.attachment)
}

/** An identifier may request a decision. It never grants a read in the source chat. */
export function canRequestWorkOriginal(task: BotTask, file: BotInputFile) {
  const a = file.attachment
  return task.origin.kind === "user" && !task.mockSource && !task.workId && !file.workId &&
    (a?.selectionEntry === "bot-private" || a?.selectionEntry === "bot-new") &&
    !restrictedPath(file.file.filePath) &&
    (a.botDocumentVersion === 1 ||
      (a.botDocumentVersion === 2 && !!a.botInlineReader && !a.deferredDocument &&
        !isPagedChatDocument(a.filename) && a.selection?.text === "auto" && !a.selection.figures.length)) &&
    !a.fileInfoOnly && !isParsedPagedDocument(a) &&
    (a.selection?.text === "auto" || a.selection?.text === "all") &&
    !(task.origin.attachmentDelivery?.mode === "text" && hasBotInputImages(file))
}

/** Only the target's new receipt may expose the snapshot. Keep the upstream text budget. */
export function workOriginalCopy(file: BotInputFile): BotInputFile {
  const attachment = { ...file.attachment!, filePath: file.file.filePath }
  delete attachment.selection
  delete attachment.selectionEntry
  delete attachment.selectionLocation
  delete attachment.botInlineReader
  delete attachment.botDocumentVersion
  delete attachment.botSelectionDigest
  delete attachment.deferredDocument
  delete attachment.onDemand
  delete attachment.deferredDelivery
  delete attachment.deferredRoute
  delete attachment.inlineKey
  delete attachment.inlineAvailable
  return { ...file, attachment, blockHash: inputAttachmentHash(attachment) }
}

export function inputAttachmentHash(attachment: FileAttachment): string {
  return createHash("sha256")
    .update(buildAttachmentMessageParts([attachment]).attachmentModelBlocks.trim())
    .update(attachment.figureAnchors ? "\0figures:" + JSON.stringify(attachment.figureAnchors) : "")
    .update(attachment.wordDrawingOrder ? "\0word-drawings:" + JSON.stringify(attachment.wordDrawingOrder) : "")
    .update(attachment.documentFigureNumbers ? "\0projected-figures:" + JSON.stringify(attachment.documentFigureNumbers) : "")
    .update(attachment.botDocumentVersion !== undefined ? "\0bot-parser:" + attachment.botDocumentVersion : "")
    .update(attachment.askOnEmpty ? "\0ask-on-empty" : "")
    .update(attachment.botDocumentVersion === 2 ? "\0bot-deferred:" + JSON.stringify([
      attachment.filename, attachment.mimeType, attachment.size, attachment.truncated, attachment.fileInfoOnly,
      attachment.deferredDocument, attachment.onDemand, attachment.deferredDelivery, attachment.deferredRoute,
      attachment.previewImageBytes
    ]) : "")
    .update(attachment.botSelectionDigest ? "\0bot-pixels:" + attachment.botSelectionDigest : "")
    .update(attachment.botInlineReader ? "\0inline-reader:" + attachment.botInlineReader : "")
    .update(attachment.selectionEntry ? "\0selection:" + JSON.stringify([
      attachment.selectionEntry, attachment.selection, attachment.selectionLocation
    ]) : "")
    .update(attachment.fairText ? "\0fair:" + JSON.stringify([attachment.content, attachment.textSource?.firstAuthorOffset,
      attachment.embeddedImageSources, attachment.embeddedImageCount]) : "")
    .digest("hex")
}

export function projectWorkInputAttachment(file: BotInputFile, snapshotPath = file.file.filePath): FileAttachment {
  const original = file.attachment
  if (!original || !file.blockHash || inputAttachmentHash(original) !== file.blockHash)
    throw new Error("原草稿附件已不可用，请重新选择")
  if (restrictBotOriginal(file)) return { ...original, filePath: "" }
  if (original.fairText) return { ...original, filePath: snapshotPath }
  if (!original.filePath && /^image\/(png|jpeg|webp)$/.test(original.mimeType)) return { ...original }
  const quotedPath = JSON.stringify(original.filePath)
  const sourceReference = original.filePath && [
    `Original file retained in your workspace: ${quotedPath}.`,
    `Original file retained at ${quotedPath}.`
  ].find(reference => original.content.startsWith(reference) ||
    (original.truncated && reference.startsWith(original.content)))
  const retainedReference = `Original file retained at ${JSON.stringify(snapshotPath)}.`
  const content = sourceReference
    ? original.content.length < sourceReference.length
      ? retainedReference.slice(0, original.content.length)
      : retainedReference + original.content.slice(sourceReference.length)
    : original.content
  const offset = original.textSource?.firstAuthorOffset
  return { ...original, filePath: snapshotPath, content,
    ...(sourceReference && original.figureAnchors ? { figureAnchors: original.figureAnchors.map(a => ({ ...a,
      start: a.start + retainedReference.length - sourceReference.length,
      end: a.end + retainedReference.length - sourceReference.length })) } : {}),
    ...(offset != null && sourceReference
    ? { textSource: { firstAuthorOffset: offset + retainedReference.length - sourceReference.length } } : {}) }
}

/** Work-scoped picker receipts already refer to the target. A main-composer
 * receipt can enter a user task only through the explicit-skill handoff. */
function crossesSkillWorkspace(task: BotTask, file: BotInputFile): boolean {
  return Boolean(task.workId && task.origin.kind === "user" && task.origin.explicitSkill && !file.workId)
}

export function taskInputAttachment(task: BotTask, file: BotInputFile): FileAttachment {
  return crossesSkillWorkspace(task, file) ? projectWorkInputAttachment(file) : file.attachment!
}

export function projectSkillWorkInput(task: BotTask, files: readonly BotInputFile[]): string {
  let message = task.message
  for (const file of files) {
    if (!crossesSkillWorkspace(task, file)) continue
    const projected = projectWorkInputAttachment(file)
    const original = buildAttachmentMessageParts([file.attachment!]).attachmentModelBlocks.trim()
    const offset = message.indexOf(original)
    if (offset === -1 || message.indexOf(original, offset + original.length) !== -1)
      throw new Error("技能草稿附件与保留版本不一致，请重新选择")
    const block = buildAttachmentMessageParts([projected]).attachmentModelBlocks.trim()
    message = message.slice(0, offset) + block + message.slice(offset + original.length)
  }
  return message
}

/** Only whole, unchanged picker blocks in the actual submission body survive.
 * Hook/skill additional context is deliberately not an input to this function. */
export function retainedInputFileIds(files: readonly BotInputFile[], body: string, task?: BotTask): string[] {
  return files.filter(file => {
    if (!file.attachment || !file.blockHash || inputAttachmentHash(file.attachment) !== file.blockHash) return false
    const attachment = task ? taskInputAttachment(task, file) : file.attachment
    const textOnly = (task?.origin.kind === "user" || task?.origin.kind === "group" || task?.origin.kind === "work") && task.origin.attachmentDelivery?.mode === "text"
    if (textOnly && hasBotInputImages(file)) return false
    const block = textOnly ? compileTextAttachmentParts([attachment], true).trim() :
      buildAttachmentMessageParts([attachment]).attachmentModelBlocks.trim()
    const start = body.indexOf(block)
    return start !== -1 && body.indexOf(block, start + block.length) === -1
  }).map(file => file.id)
}

/** Model-authored instructions may quote attachment syntax, but cannot mint native input blocks. */
export function literalWorkAttachments(message: string): string {
  return message.replace(/<\/?attachment(?=[\s>])/gi, tag => tag.replace("<", "&lt;"))
}

/** Validate the existing content-addressed picker snapshot; never reopen the editable source. */
export async function verifyInputFiles(files: readonly BotInputFile[], signal: AbortSignal): Promise<void> {
  for (const file of files) {
    signal.throwIfAborted()
    const { path, directory, digest, restricted } = inputFileSnapshot(file)
    if (restricted === "text") continue
    if (await hashBotFile(directory, path, signal) !== (restricted || digest))
      throw new Error("所选附件的保存版本不可用或已变化，请重新选择附件")
  }
}

function restrictedPath(path: string) {
  if (/^selection:[a-f0-9]{64}$/.test(path)) return "text"
  return /^selected-([a-f0-9]{64})\.bot-selection$/.exec(basename(path))?.[1]
}

function matchesSelection(file: FileAttachment, restricted: string) {
  if (file.botDocumentVersion !== 2 || file.onDemand || file.filePath) return false
  // The shared picker row is a blank card. The checked per-recipient receipt
  // supplies a separate projection for display, dispatch and replay.
  if (file.deferredDocument)
    return !file.selection && !file.content && !file.embeddedImageCount && !file.botSelectionDigest
  if (!file.selection || file.selection.text === "auto") return false
  if (restricted === "text") return !file.selection.figures.length && !file.botSelectionDigest
  return !!file.selection.figures.length && file.botSelectionDigest === restricted
}

export function inputFileSnapshot(file: BotInputFile) {
  const path = file.file.filePath
  const directory = dirname(dirname(path))
  const restricted = restrictedPath(path)
  const digest = restricted === "text" ? path.slice("selection:".length) : basename(dirname(path))
  const attachment = file.attachment
  if (!attachment || !file.blockHash ||
      (restricted !== "text" && (!isAbsolute(path) || basename(directory) !== ".bot-deliveries")) ||
      (restricted && !matchesSelection(attachment, restricted)) ||
      (attachment.botDocumentVersion === 2 && (attachment.botInputId !== file.id ||
        attachment.size !== file.file.size || attachment.filename !== file.file.filename ||
        isBotImageInput(file))) ||
      (!isBotImageInput(file) && inputAttachmentHash(attachment) !== file.blockHash) ||
      !/^[a-f0-9]{64}$/.test(digest))
    throw new Error("所选附件的保存版本不可用或已变化，请重新选择附件")
  return { path, directory, digest, restricted }
}

/** Pin only an exact picker version, reusing the snapshot when the owner already holds it. */
export async function pinBotInputFile(file: BotInputFile, destination: string, signal: AbortSignal) {
  const { path, directory, digest, restricted } = inputFileSnapshot(file)
  if (restricted) throw new Error("选区不可用作原件")
  if (dirname(directory) === destination) {
    await verifyInputFiles([file], signal)
    return { attachmentPath: path, size: file.file.size }
  }
  return snapshotBotDeliveryFile(destination, path, signal, directory, MAX_BOT_IMPORT_FILE_BYTES,
    { digest, size: file.file.size })
}

/** Under the receiver's mutation lock, retain this exact version once in its own storage. */
export async function pinTransferredBotInputFile(
  file: BotInputFile, destination: string, signal: AbortSignal, createdPaths: Set<string>
): Promise<string> {
  const { path, digest, restricted } = inputFileSnapshot(file)
  if (restricted) throw new Error("选区不可用作原件")
  const candidate = join(destination, ".bot-deliveries", digest, basename(path))
  await lstat(candidate).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    // Publication may link the file and then notice cancellation before returning.
    createdPaths.add(candidate)
  })
  return (await pinBotInputFile(file, destination, signal)).attachmentPath
}
