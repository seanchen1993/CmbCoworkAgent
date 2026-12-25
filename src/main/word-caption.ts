// Recognize candidate labels near drawings, not arbitrary numbers in paragraph text.
// Keep the original spelling for display and use the same key for lookup and counting.
const label =
  /(?:[图圖]|(?<![\p{L}\d])(?:figure|fig\.?|illustration|abbildung|abb\.?|figura)(?![a-z]))[^\S\r\n]*(?:\d+(?:[^\S\r\n]*[-－–.．][^\S\r\n]*\d+)*(?!\d|[^\S\r\n]*[-－–.．][^\S\r\n]*\d)|[〇零一二三四五六七八九十百千]+|[a-z](?![a-z\d]))/iu
const prefix = new RegExp("^[^\\S\\r\\n]*" + label.source, "imu")

export function captionStart(text: string) {
  return text.search(prefix)
}

export function captionLabels(text: string) {
  return text.matchAll(new RegExp(label.source, "giu"))
}

export function captionKey(text: string, exact = false) {
  const value = text.trim()
  const match = label.exec(value)
  if (!match || match.index !== 0 || (exact && match[0].length !== value.length)) return
  return match[0]
    .toLowerCase()
    .replace(/\s+/gu, "")
    .replace(/^圖/u, "图")
    .replace(/^fig(?:ure|\.)?(?=\d|[a-z]$)/, "figure")
    .replace(/[－–]/gu, "-")
    .replace(/．/gu, ".")
}
