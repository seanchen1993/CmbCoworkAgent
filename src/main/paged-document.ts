import type { DocumentImages } from "./document-attachment-images"
import type { PassageCollector } from "./file-attachment-parser/excerpts"
import { MAX_ATTACHMENT_TOTAL_CHARS } from "../shared/file-attachment"

export const MAX_DOCUMENT_PAGES = 500
export const MAX_FIGURES = 32

/** Invalid or password-protected documents can still be attached as information cards. */
export class UnreadableDocument extends Error {}

export class PagedDocument {
  content = ""
  firstAuthorOffset: number | null = null
  truncated = false
  private figures = 0
  readonly notices = new Set<string>()

  constructor(
    readonly images: DocumentImages,
    readonly check: () => void,
    readonly preview: boolean,
    private readonly textLimit = MAX_ATTACHMENT_TOTAL_CHARS,
    private readonly passages?: PassageCollector
  ) {}

  page(number: number, label: string) {
    this.check()
    if (number > MAX_DOCUMENT_PAGES) {
      this.truncated = true
      this.notices.add("只解析前 500 页。")
      return false
    }
    this.append((this.content ? "\n" : "") + "【第 " + number + " " + label + "】\n")
    this.passages?.page(number, label)
    return true
  }

  append(value: string, authored = false, atomic = false) {
    if (authored || value === "\n") this.passages?.write(value)
    if (this.preview || this.truncated || !value) return
    // Keep ordinals stable beyond the text budget without accumulating all page text.
    const remaining = this.textLimit + 1 + MAX_FIGURES * 64 - this.content.length
    if (remaining <= 0 || (atomic && value.length > remaining)) {
      this.truncated = true
      return
    }
    if (authored && this.firstAuthorOffset === null) {
      const index = value.search(/\S/u)
      if (index >= 0) this.firstAuthorOffset = this.content.length + index
    }
    if (value.length > remaining) this.truncated = true
    const split = this.truncated && /[\uD800-\uDBFF]/.test(value[remaining - 1]) &&
      /[\uDC00-\uDFFF]/.test(value[remaining])
    this.content += value.slice(0, split ? remaining - 1 : remaining)
  }

  async figure(mime: string, read: () => Promise<Buffer>) {
    this.check()
    if (++this.figures > MAX_FIGURES) {
      this.images.omit("仅处理前 32 个图像候选")
      return
    }
    this.append(await this.images.addAsync(mime, read), false, true)
    this.check()
  }
}
