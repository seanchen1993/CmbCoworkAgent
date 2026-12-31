import {
  attachmentSelectionSchema, ON_DEMAND_LOCATION, type AttachmentSelection
} from "../../shared/attachment-selection"
import type { BotInputFile } from "../../shared/bots/input-files"
import type { FileAttachment } from "../../shared/file-attachment"
import { card, projection, readSelectedImages, smallText } from "../deferred-projection"
import { inputFileSnapshot } from "./input-files"
import type { DocumentImage } from "../document-attachment-images"
import { selectedImageDigest } from "./restricted-input"

const invalid = "原附件或发送范围已变化，请重新选择文件。"

function verifiedDraft(input: BotInputFile, request: AttachmentSelection) {
  inputFileSnapshot(input)
  const file = input.attachment!
  const parsed = attachmentSelectionSchema.safeParse(request)
  if (!parsed.success || file.botDocumentVersion !== 2 || !file.deferredDocument ||
      !file.fairText || file.filePath || file.fileInfoOnly || file.botInputId !== input.id ||
      file.filename !== input.file.filename || file.size !== input.file.size ||
      parsed.data.entry !== file.selectionEntry || !parsed.data.entry.startsWith("bot-"))
    throw new Error(invalid)
  return { ...file, selection: parsed.data }
}

function bindInput(input: BotInputFile, file: FileAttachment): FileAttachment {
  return {
    ...file, fairText: true, botDocumentVersion: 2,
    botInputId: input.id, botInlineReader: input.attachment!.botInlineReader
  }
}

// Only called after checking the recipient and the authenticated inline grant.
// A complete short text that lost its fair share can use the same directory.
export function botDirectoryProjection(input: BotInputFile, selection: AttachmentSelection) {
  const file = verifiedDraft(input, selection)
  if (!file.botInlineReader || !selection.inline || selection.text !== "auto")
    throw new Error(invalid)
  return bindInput(input, { ...card(file), onDemand: true, selectionLocation: ON_DEMAND_LOCATION })
}

export async function prepareBotProjection(
  input: BotInputFile, selection: AttachmentSelection, direct: boolean,
  signal: AbortSignal, validate: () => void, capture?: (images: DocumentImage[]) => void,
  question?: string, budget?: number
): Promise<FileAttachment> {
  const check = () => { signal.throwIfAborted(); validate() }
  check()
  const file = verifiedDraft(input, selection)
  delete file.selection.inline
  const automatic = file.selection.text === "auto"
  if (automatic && file.selection.figures.length) throw new Error(invalid)
  const { readVerifiedBotInput } = await import("./image-import")
  check()
  const bytes = new Uint8Array(await readVerifiedBotInput(input, signal))
  check()
  const source = { bytes, signal, check }
  if (automatic) {
    const tiny = await smallText(file, source, direct ? question : undefined, budget, !direct)
    if (tiny) return bindInput(input, tiny)
    if (!direct) return botDirectoryProjection(input, selection)
  }
  const result = await projection(file, source, question, budget)
  check()
  const selected = bindInput(input, result.file)
  if (!file.selection.figures.length) return selected

  // The accepted slots are compact, but the snapshot always reopens by
  // original candidate index. A failed vector or corrupt pixel never shifts them.
  const images = await readSelectedImages(selected, result.count, source)
  const { decodeChatImage } = await import("../chat-image-decoder")
  const sizes: number[] = []
  for (const image of images) {
    check()
    // Decoding transfers the buffer. Retain just these authorized records until
    // the caller writes the restricted selection, never the full document.
    const decoded = await decodeChatImage("figure" + image.extension, image.bytes.slice(0), undefined, signal)
    check()
    sizes.push(decoded.normalizedBytes)
  }
  const projected = {
    ...selected,
    embeddedImageSources: images.map(image => image.sourceIndex),
    documentFigureNumbers: selected.documentFigureNumbers ?? file.selection.figures,
    previewImageBytes: sizes
  }
  const botSelectionDigest = selectedImageDigest(inputFileSnapshot(input).digest, projected, images)
  capture?.(images)
  return { ...projected, botSelectionDigest }
}
