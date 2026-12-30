import { displayedFigureNumber, MAX_CHAT_IMAGE_REFERENCES, type FileAttachment } from "./file-attachment"

/** Only positions issued by the parser can replace text. Never match authored labels by regex. */
export function draftDocumentParts(
  file: Pick<
    FileAttachment,
    "content" | "figureAnchors" | "wordDrawingOrder" | "documentFigureNumbers"
  >,
  figureCount: number
) {
  const parts: (string | number)[] = []
  const placed = new Set<number>()
  let cursor = 0
  for (const { index, start, end } of file.figureAnchors ?? []) {
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      // A saved body may outlive its image permission. Its validated marker still
      // belongs to the parser, even when there is no longer an image to load.
      index >= MAX_CHAT_IMAGE_REFERENCES ||
      placed.has(index) ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < cursor ||
      end <= start ||
      end > file.content.length ||
      file.content.slice(start, end) !== "【图 " + displayedFigureNumber(file, index) + "】"
    )
      continue
    if (start > cursor) parts.push(file.content.slice(cursor, start))
    parts.push(index)
    placed.add(index)
    cursor = end
  }
  if (cursor < file.content.length) parts.push(file.content.slice(cursor))
  const unplaced: number[] = []
  for (let i = 0; i < figureCount; i++) if (!placed.has(i)) unplaced.push(i)
  return { parts, unplaced }
}

/** Show a neutral marker only at verified parser slots. The textarea maps selections
 * back to the original UTF-16 offsets, so do not change the length of any slot. */
export function draftSearchDisplay(file: Parameters<typeof draftDocumentParts>[0]) {
  if (!file.figureAnchors?.length) return file.content
  const { parts } = draftDocumentParts(file, MAX_CHAT_IMAGE_REFERENCES)
  return parts.map(part => {
    if (typeof part === "string") return part
    const marker = "【图 " + displayedFigureNumber(file, part) + "】"
    // Keep padding inside the brackets so selecting through 】 covers the whole slot.
    return "【图片".padEnd(marker.length - 1, "\u2009") + "】"
  }).join("")
}

/** Recover rows from the parser's SheetJS CSV projection. Ambiguous or large tables stay text. */
export function draftTableRows(text: string, delimiter: "," | "\t", cellLimit: number) {
  if (text.length > 128_000) return null
  const rows: string[][] = []
  let row: string[] = []
  let quoted = false
  let start = 0
  for (let i = 0; i <= text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') i++
        else {
          quoted = false
          const next = text[i + 1]
          if (next !== undefined && next !== delimiter && next !== "\n" && next !== "\r")
            return null
        }
      }
    } else if (char === '"' && i === start) quoted = true
    else if (char === delimiter || char === "\n" || char === "\r" || i === text.length) {
      if (i === text.length && start === i && !row.length) break
      if (--cellLimit < 0 || row.length >= 128) return null
      const cell = text.slice(start, i)
      row.push(cell.startsWith('"') ? cell.slice(1, -1).replace(/""/g, '"') : cell)
      if (char !== delimiter) {
        rows.push(row)
        row = []
        if (char === "\r" && text[i + 1] === "\n") i++
      }
      start = i + 1
    }
  }
  return quoted ? null : rows
}
