import { isUtf8 } from "node:buffer"
import * as chardet from "jschardet"
import * as iconv from "iconv-lite"

// ---------------------------------------------------------------------------
// Encoding detection (reuses jschardet + iconv-lite from local-sandbox)
// ---------------------------------------------------------------------------

/** Sample first 8KB for encoding detection (sufficient for accuracy, avoids scanning entire file) */
const ENCODING_SAMPLE_SIZE = 8192

export function detectEncoding(buffer: Buffer): string {
  const sample = buffer.length > ENCODING_SAMPLE_SIZE ? buffer.subarray(0, ENCODING_SAMPLE_SIZE) : buffer
  const detected = chardet.detect(sample)
  if (detected && detected.encoding && iconv.encodingExists(detected.encoding)) {
    if (detected.encoding.toLowerCase() === "ascii") return "utf-8"
    return detected.encoding
  }
  return "utf-8"
}

export function decodeTextFileAutoEncoding(buffer: Buffer, limit: number, checkCancelled?: () => void) {
  // One additional character distinguishes an exact fit from a truncated excerpt.
  // Stateful encodings and partial multibyte sequences are handled by the decoder.
  const decoder = iconv.getDecoder(detectEncoding(buffer))
  const chunkBytes = 32 * 1024
  let prefix = ""
  for (let start = 0; start < buffer.length; start += chunkBytes) {
    checkCancelled?.()
    prefix += decoder.write(buffer.subarray(start, start + chunkBytes))
    if (prefix.length > limit) return prefix
  }
  return prefix + (decoder.end() ?? "")
}

// eslint-disable-next-line no-control-regex
const controls = /[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/

// A byte-only policy shared by independent local preview and model input.
// Never infer an encoding from an ASCII-only sample at the start of a file.
export function decodeDocumentText(
  bytes: Buffer, knownText: boolean, allowChinese: boolean, limit: number,
  checkCancelled?: () => void, retainLimit = limit, onText?: (value: string) => void
): string | null | undefined {
  const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" :
    bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : undefined
  // Select a decoder before publishing any passage (the first non-ASCII byte
  // can be megabytes into the document). Never reinterpret a broken UTF BOM.
  const chinese = !bom && bytes.toString("hex", 0, 3) !== "efbbbf" && allowChinese && !isUtf8(bytes)
  const decoder = new TextDecoder(bom ?? (chinese ? "gb18030" : "utf-8"), { fatal: true })
  // A dangling UTF-8 sequence (e.g. F0 9F) may also be a single valid GBK
  // ideograph. Do not certify that ambiguity as a complete legacy document.
  let han = 0
  let prefix = ""
  const chunk = 32 * 1024
  for (let pos = 0; pos < bytes.length; pos += chunk) {
    checkCancelled?.()
    const block = bytes.subarray(pos, pos + chunk)
    let text: string
    try {
      text = decoder.decode(block, { stream: pos + chunk < bytes.length })
    } catch {
      // Only the old text formats can opt into the existing legacy encoding detector.
      if (bom || !knownText) return null
      for (let start = pos; start < bytes.length; start += chunk) {
        checkCancelled?.()
        // eslint-disable-next-line no-control-regex
        if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(bytes.toString("latin1", start, start + chunk))) return null
      }
      return undefined
    }
    if (controls.test(text)) return null
    if (chinese && han < 2) {
      for (const ch of text) if (/\p{Script=Han}/u.test(ch) && ++han === 2) break
    }
    onText?.(text)
    if (prefix.length <= retainLimit) prefix += text
  }
  if (chinese && han < 2) return knownText ? undefined : null
  return prefix.trim() || prefix.length > limit ? prefix : null
}
