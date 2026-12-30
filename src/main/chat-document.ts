import { decodeDocumentText } from "./text-decoding"
import { chatOfficeExtension, isSupportedAttachmentExtension } from "../shared/file-attachment"

// A chat file is data, never a URL, program or archive to be opened by the host.
const binaryExtension = /^\.(?:pdf|ppt[xm]?|pps[xm]?|doc|docm|xlsm|od[ptsg]|epub|zip|rar|7z|gz|bz2|xz|tar|jar|war|exe|dll|msi|dmg|iso|bin|wasm|class|o|obj|so|dylib|db|sqlite3?|png|jpe?g|webp|bmp|gif|tiff?|heic|avif|ico|psd|mp[34]|m4[av]|mov|wav|avi|flac|ogg|webm|mkv|ttf|woff2?|otf|lnk)$/i
// File signatures and non-printing byte ranges necessarily contain literal control codes.
// eslint-disable-next-line no-control-regex
const binaryHeader = /^(?:%PDF-|PK[\x03\x05\x07][\x04\x06\x08]|MZ[\x00-\x1f\x90]|\x7fELF|\xd0\xcf\x11\xe0|\x89PNG|\xff\xd8\xff|GIF8[79]a|RIFF....(?:WEBP|WAVE|AVI )|Rar!|\x1f\x8b|7z\xbc\xaf|SQLite format 3\x00|ID3[\x02-\x04])/

function hasBinaryHeader(bytes: Uint8Array, ext: string) {
  return binaryExtension.test(ext) ||
    binaryHeader.test(Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 16)).toString("latin1"))
}

/** Classify only obvious non-documents. Leave container validation and text decoding to a reader. */
export function infoOnlyChatFile(bytes: Uint8Array, ext: string) {
  if (!bytes.length) return true
  if ([".pdf", ".pptx", ".xlsx", ".docx", ".xls"].includes(chatOfficeExtension(ext))) return false
  if (ext === ".xlsb") return Buffer.from(bytes.subarray(0, 4)).toString("hex") !== "504b0304"
  if (ext === ".doc" || ext === ".ppt")
    return Buffer.from(bytes.subarray(0, 8)).toString("hex") !== "d0cf11e0a1b11ae1"
  if (hasBinaryHeader(bytes, ext)) return true
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))
    return false
  return bytes.subarray(0, 16).some(
    (byte) => byte < 9 || byte === 11 || (byte >= 14 && byte < 32) || byte === 127
  )
}

/** Reject binary data before HTML or Excel can coerce it into apparent author text. */
export function assertTextOrWorkbook(bytes: Buffer, ext: string, checkCancelled?: () => void) {
  const header = bytes.toString("latin1", 0, 16)
  if (ext === ".xls" && (header.startsWith("PK\x03\x04") || header.startsWith("\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"))) return
  if (readChatDocument(bytes, ext, true, 1, checkCancelled) === null)
    throw new Error("文件内容与扩展名不符，请检查文件格式或恢复原文件名。")
}

/** Validate even the tail beyond the excerpt. Keep only the prefix and one decoder chunk. */
export function readChatDocument(
  bytes: Buffer, ext: string, knownText: boolean, limit: number, checkCancelled?: () => void,
  retainLimit = limit, onText?: (value: string) => void
): string | null | undefined {
  if (!bytes.length || hasBinaryHeader(bytes, ext)) return null
  const allowChinese = (knownText || isSupportedAttachmentExtension(ext) || /^\.(?:py|js|jsx|ts|tsx|vue|sql|java|c|cpp|h|cs|go|rs|ini|conf|properties|sh|ps1|toml|css|php|rb|kt|swift)$/i.test(ext))
  return decodeDocumentText(bytes, knownText, allowChinese, limit, checkCancelled, retainLimit, onText)
}
