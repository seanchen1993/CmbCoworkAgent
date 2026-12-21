// A chat file is data, never a URL, program or archive to be opened by the host.
const binaryExtension = /^\.(?:pdf|ppt[xm]?|pps[xm]?|doc|docm|xlsm|od[ptsg]|epub|zip|rar|7z|gz|bz2|xz|tar|jar|war|exe|dll|msi|dmg|iso|bin|wasm|class|o|obj|so|dylib|db|sqlite3?|png|jpe?g|webp|bmp|gif|tiff?|heic|avif|ico|psd|mp[34]|m4[av]|mov|wav|avi|flac|ogg|webm|mkv|ttf|woff2?|otf|lnk)$/i
// File signatures and non-printing byte ranges necessarily contain literal control codes.
// eslint-disable-next-line no-control-regex
const binaryHeader = /^(?:%PDF-|PK[\x03\x05\x07][\x04\x06\x08]|MZ[\x00-\x1f\x90]|\x7fELF|\xd0\xcf\x11\xe0|\x89PNG|\xff\xd8\xff|GIF8[79]a|RIFF....(?:WEBP|WAVE|AVI )|Rar!|\x1f\x8b|7z\xbc\xaf|SQLite format 3\x00|ID3[\x02-\x04])/
// eslint-disable-next-line no-control-regex
const controls = /[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/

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
  if (!bytes.length || binaryExtension.test(ext) || binaryHeader.test(bytes.toString("latin1", 0, 16))) return null
  const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" :
    bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : undefined
  const decoder = new TextDecoder(bom ?? "utf-8", { fatal: true })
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
    onText?.(text)
    if (prefix.length <= retainLimit) prefix += text
  }
  return prefix.trim() || prefix.length > limit ? prefix : null
}
