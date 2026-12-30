import type {
  DraftExcerpt,
  DraftSearchIndex,
  DraftSearchRequest,
  DraftSearchResult
} from "../shared/file-jobs"

const maxChars = 2 * 1024 * 1024
const maxMarks = 4096
const maxLabel = 64
const maxQuery = 128
const contextChars = 1024

function split(text: string, at: number) {
  return (
    at > 0 &&
    at < text.length &&
    (/[\uD800-\uDBFF]/.test(text[at - 1]) || (text[at - 1] === "\r" && text[at] === "\n"))
  )
}

/** The worker only retains one contiguous prefix. Gaps would make adjacent
 * records appear to match across omitted material. Boundary samples are separate. */
export class DraftSearchBuilder {
  private text = ""
  private marks: DraftSearchIndex["marks"] = []
  partial = false

  append(value: string) {
    if (this.partial || !value) return
    const remaining = maxChars - this.text.length
    if (value.length > remaining) {
      this.partial = true
      value = value.slice(0, remaining)
    }
    this.text += value
  }

  begin(location: string) {
    if (this.partial) return
    if (this.marks.length >= maxMarks || !location || location.length > maxLabel) {
      this.partial = true
      return
    }
    if (this.marks.length) this.append("\n")
    if (!this.partial) this.marks.push([this.text.length, location])
  }

  finish(incomplete: boolean): DraftSearchIndex | undefined {
    let text = this.text
    if (this.partial && /[\uD800-\uDBFF\r]$/.test(text)) text = text.slice(0, -1)
    if (!text.trim()) return
    return {
      text,
      marks: this.marks.filter(([offset]) => offset < text.length),
      partial: this.partial || incomplete
    }
  }
}

export function boundedSearchIndex(index: DraftSearchIndex) {
  return (
    typeof index.text === "string" &&
    index.text.length > 0 &&
    index.text.length <= maxChars &&
    typeof index.partial === "boolean" &&
    Array.isArray(index.marks) &&
    index.marks.length <= maxMarks &&
    index.marks.every(
      (mark, i) =>
        Array.isArray(mark) &&
        mark.length === 2 &&
        Number.isSafeInteger(mark[0]) &&
        mark[0] >= 0 &&
        mark[0] < index.text.length &&
        (i ? mark[0] > index.marks[i - 1][0] : mark[0] === 0) &&
        typeof mark[1] === "string" &&
        mark[1].length > 0 &&
        mark[1].length <= maxLabel
    )
  )
}

/** Keep a conservative allowance for each pair, its label and the array slot. */
export function searchBytes(index: DraftSearchIndex) {
  return 256 + index.text.length * 2 + index.marks.length * (128 + 2 * maxLabel)
}

function location(index: DraftSearchIndex, start: number, end: number) {
  const { text, marks } = index
  let where: string
  if (marks.length) {
    const first = marks.findLast(([at]) => at <= start)![1]
    const last = marks.findLast(([at]) => at < end)![1]
    where = first === last ? first : first + " 至 " + last
  } else {
    let first = 1,
      last = 1
    for (let i = 0; i < end - 1; i++) {
      const unit = text.charCodeAt(i)
      if (unit === 10 || (unit === 13 && text.charCodeAt(i + 1) !== 10)) {
        last++
        if (i < start) first++
      }
    }
    where = "第 " + (first === last ? first : first + "–" + last) + " 行"
  }
  return where + " · 提取文本第 " + (start + 1) + "–" + end + " 字符"
}

export function resolveDraftSearch(
  excerpt: DraftExcerpt,
  { start, end }: { start: number; end: number }
) {
  const index = excerpt.search
  if (
    !index ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= end ||
    end > index.text.length ||
    end - start > 6144 ||
    split(index.text, start) ||
    split(index.text, end)
  )
    return
  // V8 can retain the backing string of a slice. A queued selection or replay
  // must not keep the entire index alive after its grant has been released.
  const text = Buffer.from(index.text.slice(start, end), "utf16le").toString("utf16le")
  if (!text.trim()) return
  return { text, location: location(index, start, end) }
}

/** Literal, bounded navigation. Only one context window is released per user action. */
export function searchDraft(
  index: DraftSearchIndex,
  request: DraftSearchRequest
): DraftSearchResult | null {
  const { query, backward, cursor } = request ?? {}
  const { text, partial } = index
  const length = text.length
  if (
    typeof query !== "string" ||
    query.length > maxQuery ||
    !query.trim() ||
    /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(query) ||
    typeof backward !== "boolean" ||
    (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > length))
  )
    return null
  const before = (cursor ?? length) - query.length
  let start = backward
    ? before < 0
      ? -1
      : text.lastIndexOf(query, before)
    : text.indexOf(query, cursor ?? 0)
  if (start < 0 && cursor !== undefined)
    start = backward ? text.lastIndexOf(query) : text.indexOf(query)
  if (start < 0) return { length, partial }
  const end = start + query.length
  if (split(text, start) || split(text, end)) return null
  let offset = Math.max(0, start - contextChars)
  let stop = Math.min(length, end + contextChars)
  if (split(text, offset)) offset--
  if (split(text, stop)) stop++
  return {
    length,
    partial,
    hit: {
      start,
      end,
      location: location(index, start, end),
      offset,
      content: text.slice(offset, stop)
    }
  }
}
