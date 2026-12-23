import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { BotInputFile } from "../../shared/bots/input-files"
import {
  MAX_ATTACHMENT_EMBEDDED_BYTES, MAX_ATTACHMENT_IMAGE_BYTES, MAX_CHAT_IMAGE_REFERENCES,
  type FileAttachment
} from "../../shared/file-attachment"
import type { DocumentImage } from "../document-attachment-images"
import { botFigureRead } from "../file-attachment-parser/protocol"
import { openStableFileHandle, readStableFileHandleBounded } from "../services/stable-file-handle"
import { inputFileSnapshot } from "./input-files"

const invalid = "所选图片与提交版本不一致，请重新选择。"
const formats = [".png", ".jpg", ".webp", ".jpeg"]
const prefixBytes = 36
const recordBytes = 9
export const maximumSelectionBytes =
  prefixBytes + recordBytes * MAX_CHAT_IMAGE_REFERENCES + MAX_ATTACHMENT_EMBEDDED_BYTES

/** Exact on-disk length, charged before opening a selection file. */
export function selectionPayloadBytes(images: DocumentImage[] = []) {
  return images.length
    ? prefixBytes + images.reduce((sum, image) => sum + recordBytes + image.bytes.byteLength, 0)
    : 0
}

// Version, original digest, then only the selected records. No parser text,
// unselected objects, document directory, source name or path is written.
function records(digest: string, file: FileAttachment, images: DocumentImage[]) {
  const count = file.embeddedImageCount
  if (!count || images.length !== count || count > MAX_CHAT_IMAGE_REFERENCES) throw new Error(invalid)
  const { page } = botFigureRead(file, count)
  if (!page) throw new Error(invalid)
  const buffers = [Buffer.from("BSP1"), Buffer.from(digest, "hex")]
  let total = 0
  for (const [i, image] of images.entries()) {
    const format = formats.indexOf(image.extension)
    const size = image.bytes.byteLength
    total += size
    if (format < 0 || !size || size > MAX_ATTACHMENT_IMAGE_BYTES || total > MAX_ATTACHMENT_EMBEDDED_BYTES ||
        image.index !== page.sources[i] || image.sourceIndex !== page.sources[i]) throw new Error(invalid)
    const header = Buffer.alloc(recordBytes)
    header.writeUInt16BE(image.sourceIndex, 0)
    header.writeUInt16BE(file.documentFigureNumbers![i], 2)
    header.writeUInt8(format, 4)
    header.writeUInt32BE(size, 5)
    buffers.push(header, Buffer.from(image.bytes))
  }
  return buffers
}

export function selectedImageDigest(digest: string, file: FileAttachment, images: DocumentImage[]) {
  const hash = createHash("sha256")
  for (const part of records(digest, file, images)) hash.update(part)
  return hash.digest("hex")
}

/** A preflight candidate has a private directory until the receipt transaction
 * adopts its path. Release only drops the in-flight guard. The existing sweep
 * decides ownership against committed records, including shared work inputs. */
export async function prepareRestrictedInput(
  input: BotInputFile, file: FileAttachment, signal: AbortSignal, check: () => void,
  images: DocumentImage[] = []
) {
  const current = () => { signal.throwIfAborted(); check() }
  current()
  const { digest, restricted } = inputFileSnapshot(input)
  if (restricted || !input.attachment?.deferredDocument || file.botDocumentVersion !== 2 ||
      file.botInputId !== input.id || file.deferredDocument || file.onDemand ||
      !file.botInlineReader || file.botInlineReader !== input.attachment.botInlineReader || !file.selection ||
      file.selection.entry !== input.attachment.selectionEntry || file.selection.text === "auto")
    throw new Error(invalid)
  if (!file.selection.figures.length) {
    if (images.length || file.embeddedImageCount || file.botSelectionDigest) throw new Error(invalid)
    return { path: "selection:" + digest, release: () => {} }
  }
  const content = Buffer.concat(records(digest, file, images))
  const hash = createHash("sha256").update(content).digest("hex")
  if (hash !== file.botSelectionDigest) throw new Error(invalid)
  const { BotImageImportBatch } = await import("./image-import")
  current()
  const batch = new BotImageImportBatch()
  try {
    const root = await batch.createSelectionDirectory()
    const dir = join(root, ".bot-deliveries", digest)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, "selected-" + hash + ".bot-selection")
    current()
    await writeFile(path, content, { flag: "wx", mode: 0o600, signal })
    current()
    return { path, release: () => batch.releaseDirectories() }
  } catch (error) {
    await batch.close()
    throw error
  }
}

/** Verify the whole package and every ordinal before handing out any bytes.
 * Never reparse a document or resolve the original path on a restricted read. */
export async function readRestrictedImages(
  input: BotInputFile, signal?: AbortSignal, indices?: number[]
): Promise<DocumentImage[]> {
  const { path, directory, digest, restricted } = inputFileSnapshot(input)
  const file = input.attachment!
  const count = file.embeddedImageCount
  if (!count || !restricted || restricted === "text" || file.botSelectionDigest !== restricted ||
      file.deferredDocument || count > MAX_CHAT_IMAGE_REFERENCES) throw new Error(invalid)
  const { page } = botFigureRead(file, count)
  if (!page) throw new Error(invalid)
  const opened = await openStableFileHandle(directory, path)
  const data = await readStableFileHandleBounded(opened, maximumSelectionBytes, signal)
    .finally(() => opened.handle.close())
  signal?.throwIfAborted()
  if (createHash("sha256").update(data).digest("hex") !== restricted ||
      data.toString("ascii", 0, 4) !== "BSP1" || data.toString("hex", 4, prefixBytes) !== digest)
    throw new Error(invalid)
  const result: DocumentImage[] = []
  let offset = prefixBytes
  for (let index = 0; index < count; index++) {
    if (offset + recordBytes > data.length) throw new Error(invalid)
    const sourceIndex = data.readUInt16BE(offset)
    const number = data.readUInt16BE(offset + 2)
    const extension = formats[data[offset + 4]]
    const size = data.readUInt32BE(offset + 5)
    offset += recordBytes
    if (sourceIndex !== page.sources[index] || number !== file.documentFigureNumbers![index] ||
        !extension || !size || size > MAX_ATTACHMENT_IMAGE_BYTES || offset + size > data.length)
      throw new Error(invalid)
    if (!indices || indices.includes(index))
      result.push({ index, sourceIndex, extension, bytes: Uint8Array.from(data.subarray(offset, offset + size)).buffer })
    offset += size
  }
  if (offset !== data.length || offset - prefixBytes - count * recordBytes > MAX_ATTACHMENT_EMBEDDED_BYTES)
    throw new Error(invalid)
  return result
}
