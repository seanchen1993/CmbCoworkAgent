import { defaultTreeAdapter, parse, Parser, Tokenizer, Token, type DefaultTreeAdapterMap } from "parse5"
import { MAX_ATTACHMENT_TOTAL_CHARS } from "../shared/file-attachment"

// Table expansion is a separate work limit and does not grow with the uploaded file.
const MAX_GENERATED_COLUMNS = 5 * 1024 * 1024

type Node = DefaultTreeAdapterMap["node"]
type Element = DefaultTreeAdapterMap["element"]
const hidden = new Set(["script", "style", "template", "noscript", "iframe", "object"])
const tableContainers = new Set(["table", "tbody", "thead", "tfoot", "tr"])
const paragraphs = new Set(["title", "p", "div", "section", "br", "tr", "pre", "li",
  "h1", "h2", "h3", "h4", "h5", "h6"])
const attribute = (element: Element, name: string) => element.attrs.find(attr => attr.name === name)?.value

// Parse only the bounded ASCII-compatible prefix used for encoding sniffing. parse5
// distinguishes actual metadata from comments, raw script text and template contents.
export function htmlEncodingDeclaration(prefix: string): string | undefined {
  const stack: Node[] = [parse(prefix)]
  while (stack.length) {
    const node = stack.pop()!
    if ("tagName" in node && node.tagName === "meta") {
      const charset = attribute(node, "charset")
      if (charset) return charset.trim()
      if (attribute(node, "http-equiv")?.toLowerCase() === "content-type") {
        const match = /\bcharset\s*=\s*["']?([\w-]+)/i.exec(attribute(node, "content") ?? "")
        if (match) return match[1]
      }
    }
    if ("childNodes" in node) stack.push(...node.childNodes.slice().reverse())
  }
  return undefined
}

function cellSpan(node: Element, name: string): number {
  const value = attribute(node, name)?.trim() ?? ""
  if (!/^\d+$/.test(value)) return 1
  const span = Number(value)
  if (name === "rowspan") return span === 0 ? Infinity : Math.min(span, 65534)
  return Math.max(1, span)
}

// parse5 7.3.0 normally builds a string by appending one code point at a time. A
// multi-MiB data URL or paragraph can exhaust the worker heap before the DOM is ready.
// Keep parse5 in charge of every state transition and character reference. Only batch
// ordinary contiguous characters in a single complete source without location tracking.
class AttachmentTokenizer extends Tokenizer {
  /* eslint-disable no-control-regex -- parse5 must handle NUL and whitespace individually. */
  private readonly textRun = /[^\x00-\x20<&\uD800-\uDFFF]+/y
  private readonly spaces = /[ \t\f]+/y
  private readonly valueRun = /[^\x00-\x20<&"'>\x60=\uD800-\uDFFF]+/y
  /* eslint-enable no-control-regex */

  private readRun(pattern: RegExp) {
    const input = this.preprocessor
    pattern.lastIndex = input.pos
    const match = pattern.exec(input.html)
    if (!match) return
    input.pos = pattern.lastIndex - 1
    return match[0]
  }

  protected override _appendCharToCurrentCharacterToken(type: Token.CharacterToken["type"], text: string) {
    // Preserve parse5's handling of line breaks, surrogates and entities while
    // preventing a single long run of such characters from building a giant rope.
    if (this.currentCharacterToken && this.currentCharacterToken.chars.length >= 64 * 1024) {
      this._emitCurrentCharacterToken(null)
      this.preprocessor.dropParsedChunk()
    }
    super._appendCharToCurrentCharacterToken(type, text)
  }

  protected override _stateData(cp: number) {
    const value = cp > 32 && cp < 0xd800 && this.readRun(this.textRun)
    if (value) this._emitChars(value)
    else if (cp === 32 || cp === 9 || cp === 12)
      this._appendCharToCurrentCharacterToken(Token.TokenType.WHITESPACE_CHARACTER, this.readRun(this.spaces)!)
    else super._stateData(cp)
  }

  private appendValue(cp: number) {
    const value = cp > 32 && cp < 0xd800 && this.readRun(this.valueRun)
    if (value) this.currentAttr.value += value
    return value
  }

  protected override _stateAttributeValueDoubleQuoted(cp: number) {
    if (!this.appendValue(cp)) super._stateAttributeValueDoubleQuoted(cp)
  }

  protected override _stateAttributeValueSingleQuoted(cp: number) {
    if (!this.appendValue(cp)) super._stateAttributeValueSingleQuoted(cp)
  }

  protected override _stateAttributeValueUnquoted(cp: number) {
    if (!this.appendValue(cp)) super._stateAttributeValueUnquoted(cp)
  }
}

// Only start matching at the beginning of a run. A trailing newline check at every
// space would otherwise require quadratic work for a long, unbroken indentation.
const foldLayout = (value: string) => value.replace(/(?<! ) +\n/g, "\n").replace(/\n{3,}/g, "\n\n")
const trimLayout = (value: string) => value.replace(/^[\r\n ]+|(?<![\r\n ])[\r\n ]+$/g, "")

function parseDocument(source: string, onClip?: () => void) {
  if (source.length <= 256 * 1024) return parse(source)
  // The default tree adapter concatenates a new string for every word and separator.
  // Once a single node already fills the largest possible normalized excerpt, skip
  // only its remaining text. Continue parsing every tag, including later figures.
  const nextCheck = new WeakMap<Node, number>()
  const parser = new Parser<DefaultTreeAdapterMap>({ treeAdapter: {
    ...defaultTreeAdapter,
    insertText(parent, text) {
      const node = parent.childNodes.at(-1)
      if (node && defaultTreeAdapter.isTextNode(node)) {
        const threshold = nextCheck.get(node) ?? MAX_ATTACHMENT_TOTAL_CHARS * 2
        if (!threshold) return
        if (node.value.length > threshold) {
          node.value = foldLayout(node.value)
          if (trimLayout(node.value).length > MAX_ATTACHMENT_TOTAL_CHARS && /\S/u.test(node.value)) {
            onClip?.()
            nextCheck.set(node, 0)
            return
          }
          nextCheck.set(node, node.value.length + MAX_ATTACHMENT_TOTAL_CHARS)
        }
      }
      defaultTreeAdapter.insertText(parent, text)
    }
  } })
  parser.tokenizer = new AttachmentTokenizer(parser.options, parser)
  parser.tokenizer.write(source, true)
  return parser.document
}

// Static extraction only. Never evaluate page scripts, stylesheets or URLs.
function explicitlyHidden(element: Element) {
  if (attribute(element, "hidden") !== undefined) return true
  const style = attribute(element, "style")?.replace(/\/\*[\s\S]*?(?:\*\/|$)/gu, "")
  return !!style && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|content-visibility\s*:\s*hidden)\b/iu.test(style)
}

export function extractHtmlText(source: string, image?: (src: string) => string,
  origin?: { firstAuthorOffset: number | null }, onClip?: () => void, visibleOnly = false): string {
  const doc = parseDocument(source, onClip)
  const html = doc.childNodes.find((node): node is Element => "tagName" in node && node.tagName === "html")
  if (!html || (visibleOnly && explicitlyHidden(html))) return ""
  const head = html.childNodes.find((node): node is Element => "tagName" in node && node.tagName === "head")
  const title = head?.childNodes.find((node): node is Element => "tagName" in node && node.tagName === "title")
  const body = html.childNodes.find((node): node is Element => "tagName" in node && node.tagName === "body")
  if (!body) return ""

  const stack: Array<Node | string> = [body]
  const parts: string[] = []
  const grids = new WeakMap<Node, { row: number; occupiedUntil: number[] }>()
  const separators = new WeakMap<Node, string>()
  let generatedColumns = 0
  let hasBodyText = false
  let authorPrefix: string | undefined
  const appendAuthor = (value: string) => {
    const start = value.search(/\S/u)
    if (origin && start >= 0 && authorPrefix === undefined)
      authorPrefix = parts.join("") + value.slice(0, start)
    parts.push(value)
    if (start >= 0) hasBodyText = true
  }
  while (stack.length) {
    const node = stack.pop()!
    if (typeof node === "string") {
      parts.push(node)
      continue
    }
    if ("value" in node) {
      if (node.parentNode && "tagName" in node.parentNode &&
        tableContainers.has(node.parentNode.tagName) &&
        !node.value.trim()) continue
      appendAuthor(node.value)
    }
    if (!("childNodes" in node)) continue
    const tag = "tagName" in node ? node.tagName : ""
    if (hidden.has(tag) || (visibleOnly && "tagName" in node && explicitlyHidden(node))) continue
    if (image && "tagName" in node && tag === "img") {
      parts.push(image(attribute(node, "src") ?? ""))
      const alternative = attribute(node, "alt")?.trim()
      if (alternative) { parts.push(" "); appendAuthor(alternative) }
      hasBodyText = true
    }
    if (image && (tag === "svg" || tag === "canvas")) {
      parts.push(image("data:unsupported"))
      hasBodyText = true
      continue
    }
    if (paragraphs.has(tag)) {
      parts.push("\n")
      stack.push("\n")
    }
    if (tag === "li") parts.push("- ")
    if (tag === "tr" && "parentNode" in node && node.parentNode) {
      const group = node.parentNode
      const grid = grids.get(group) ?? { row: 0, occupiedUntil: [] }
      grids.set(group, grid)
      let column = 0
      let previousStart = -1
      for (const cell of node.childNodes) {
        if (!("tagName" in cell) || (cell.tagName !== "td" && cell.tagName !== "th")) continue
        while (grid.occupiedUntil[column] > grid.row) column++
        const span = cellSpan(cell, "colspan")
        if (column + span > 1024) throw new Error("HTML 表格列数超过解析上限")
        generatedColumns += span + column - Math.max(0, previousStart)
        if (generatedColumns > MAX_GENERATED_COLUMNS) throw new Error("HTML 表格展开超过解析上限")
        separators.set(cell, "\t".repeat(column - Math.max(0, previousStart)))
        previousStart = column
        const end = grid.row + cellSpan(cell, "rowspan")
        for (let i = 0; i < span; i++) grid.occupiedUntil[column++] = end
      }
      grid.row++
    }
    const separator = separators.get(node)
    if (separator) parts.push(separator)
    for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i])
  }
  if (!hasBodyText) return ""
  const heading = visibleOnly && title && (explicitlyHidden(title) || (head && explicitlyHidden(head)))
    ? undefined : title?.childNodes
    .flatMap(node => "value" in node ? [node.value] : []).join("").trim()
  const normalize = (value: string) => trimLayout(foldLayout(value))
  // Normalizing through the first author character accounts for leading whitespace and layout
  // separators without testing rendered labels against the author's own text.
  if (origin) origin.firstAuthorOffset = heading ? 0 : authorPrefix === undefined ? null :
    normalize(authorPrefix + "x").length - 1
  return (heading ? heading + "\n" : "") + normalize(parts.join(""))
}
