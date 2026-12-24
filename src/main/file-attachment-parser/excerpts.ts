import { createHash } from "node:crypto"
import type { DraftExcerpt } from "../../shared/file-jobs"
import { DraftSearchBuilder } from "../draft-search"

// The boundary samples remain available independently of the bounded search index.
export const MAX_PASSAGE_CHARS = 6 * 1024
export const noLastPageText = "最后一页没有可核对的文字，请查看页面预览。"
export const longTailNotice = "末段过长，无法完整保留，请改选较短的范围。"

type WordNode = { type: string; children?: WordNode[]; value?: string }

/** Internal protected parser only. No callback can be supplied over the file-job protocol. */
export interface PassageObserver {
  readonly desktopIndex?: boolean
  visibleSheet?(): void
  startPage?(number: number): void
  append(value: string): void
  end(location: string, authored: boolean): void
}

/** Observe parser events before excerpt and preview clipping. A clipped final record
 * invalidates the tail instead of quietly promoting the preceding complete record. */
export class PassageCollector {
  workbook?: DraftExcerpt["workbook"]
  private readonly search?: DraftSearchBuilder
  private head?: DraftExcerpt["head"]
  private tail?: DraftExcerpt["tail"]
  private seen = false
  private reason?: string
  private record = ""
  private overflow = false
  private authored = false
  private line = 1
  private start = 1
  private quoted = false
  private pendingCR = false
  private pageLabel = ""
  private pageHasText = false

  constructor(
    private readonly csv = false,
    private readonly observer?: PassageObserver,
    enableSearch = !observer
  ) {
    if (enableSearch && !observer) this.search = new DraftSearchBuilder()
  }

  private append(value: string) {
    this.observer?.append(value)
    if (!this.authored && /\S/u.test(value)) this.authored = true
    if (this.overflow) return
    if (this.record.length + value.length > MAX_PASSAGE_CHARS) this.overflow = true
    else this.record += value
  }

  private end(location: string) {
    this.observer?.end(location, this.authored)
    if (this.authored) {
      const passage = this.overflow ? undefined : { text: this.record, location }
      if (!this.seen) this.head = passage
      this.seen = true
      this.tail = passage
      this.reason = this.overflow ? longTailNotice : undefined
      this.pageHasText = true
    }
    this.record = ""
    this.overflow = this.authored = false
  }

  private endLine() {
    if (this.authored) {
      const lines = this.line === this.start ? String(this.line) : this.start + "–" + this.line
      this.end(this.pageLabel + "第 " + lines + " 行")
    } else this.end("")
    this.start = ++this.line
  }

  write(value: string) {
    if (!value) return
    this.search?.append(value)
    if (this.pendingCR) {
      value = "\r" + value
      this.pendingCR = false
    }
    if (value.endsWith("\r")) {
      this.pendingCR = true
      value = value.slice(0, -1)
    }
    const separator = this.csv ? /"|\r\n?|\n/g : /\r\n?|\n/g
    let cursor = 0
    for (let hit; (hit = separator.exec(value)); ) {
      if (hit[0] === '"') this.quoted = !this.quoted
      else if (this.quoted) this.line++
      else {
        this.append(value.slice(cursor, hit.index))
        this.endLine()
        cursor = separator.lastIndex
      }
    }
    this.append(value.slice(cursor))
  }

  page(number: number, label: string) {
    this.endLine()
    this.observer?.startPage?.(number)
    this.line = this.start = 1
    this.pageHasText = false
    this.pageLabel = "第 " + number + " " + label + (label === "页" ? "文字层，" : "，")
    this.search?.begin(this.pageLabel.slice(0, -1))
  }

  // Sheet boundary rows alone do not represent the intervening visible cells.
  searchRow(record: string, location: string) {
    this.search?.begin(location)
    this.search?.append(record)
  }

  searchPartial() {
    if (this.search) this.search.partial = true
  }

  row(csv: string, location: string) {
    this.append(csv)
    this.end(location)
  }

  // Use the same body tree as the HTML conversion. Paragraphs in table cells
  // count in document order. Images, links' targets, notes and comments are not text runs.
  word(document: WordNode, checkCancelled?: () => void,
    onParagraph?: (number: number, prefix: string, pictures: number,
      beforeImage: string) => void, separateImages = false,
    drawingText?: ReadonlyMap<number, string>) {
    let drawing = 0
    let pictures = 0
    let beforeImage = ""
    let imageBoundary = false
    let prefix = ""
    let paragraph = 0
    const append = (value: string, caption = true) => {
      // Adjacent Word runs can split a word. A drawing between them cannot:
      // keep the same hard boundary for text, search and caption extraction.
      if (imageBoundary) {
        value = "\n" + value
        imageBoundary = false
      }
      if (caption && onParagraph && prefix.length < 160) {
        // Long indentation and tabs must not push a heading outside the sample.
        prefix += (prefix ? value : value.trimStart()).slice(0, 160 - prefix.length)
      }
      this.search?.append(value)
      this.append(value)
    }
    const visit = (node: WordNode, depth: number) => {
      if (depth > 256) throw new Error("Word 正文嵌套层级超过解析上限")
      if (node.type === "paragraph") {
        checkCancelled?.()
        paragraph++
        this.search?.begin("第 " + paragraph + " 段")
      }
      if (node.type === "image") {
        if (pictures++ === 0) beforeImage = prefix
        if (separateImages && this.authored) imageBoundary = true
        const text = drawingText?.get(drawing++)
        if (text) {
          // Text inside a picture is part of the passage, never its author caption.
          append(text, false)
          imageBoundary = true
        }
      }
      if (node.type === "text" && node.value) append(node.value)
      if (node.type === "tab") append("\t")
      if (node.type === "break") append("\n")
      if (node.children) for (const child of node.children) visit(child, depth + 1)
      if (node.type === "paragraph") {
        onParagraph?.(paragraph, prefix, pictures, beforeImage)
        beforeImage = ""
        imageBoundary = false
        prefix = ""
        pictures = 0
        this.end("第 " + paragraph + " 段")
      }
    }
    visit(document, 0)
    return document
  }

  finish(bytes: Buffer, unavailable?: string): DraftExcerpt {
    if (this.quoted && this.observer) throw new Error("表格引号未闭合，无法核对记录。")
    if (this.quoted) unavailable = "表格记录的引号未闭合，无法核对末行。"
    else this.endLine()
    if (!unavailable && this.pageLabel && !this.pageHasText)
      unavailable = noLastPageText
    const reason = unavailable || this.reason || (!this.tail ? "没有可定位的正文。" : undefined)
    const search = !this.quoted && this.search?.finish(!!unavailable)
    return {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      parserVersion: 1,
      ...(search ? { search } : {}),
      ...(this.workbook ? { workbook: this.workbook } : {}),
      ...(this.head ? { head: this.head } : {}),
      ...(this.tail && !reason ? { tail: this.tail } : {}),
      ...(reason ? { unavailable: reason } : {})
    }
  }
}
