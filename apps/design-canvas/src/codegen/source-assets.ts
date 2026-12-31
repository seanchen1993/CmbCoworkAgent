import { parse } from "@babel/parser"
import { parse as parseSfc } from "@vue/compiler-sfc"
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5"
import valueParser from "postcss-value-parser"
import { CodegenError, type AssetRef, type Dependency } from "../../../../src/shared/design-codegen"
import { codegenImageMime, validateCodegenSvg } from "../../../../src/shared/design-codegen-media"

const MAX_IMAGE = 16 * 1024 * 1024
const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/svg+xml": "svg"
}

export async function codegenDigest(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes))))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}

export class ExportAssets {
  readonly files = new Map<string, { ref: AssetRef; bytes: Uint8Array }>()
  private total = 0

  async add(bytes: Uint8Array, declared?: string): Promise<AssetRef> {
    if (!bytes.length || bytes.length > MAX_IMAGE)
      throw new CodegenError("LIMIT_EXCEEDED", "Exported image exceeds the byte budget")
    const mimeType = declared === "image/svg+xml" ? declared : codegenImageMime(bytes)
    if (!mimeType || (declared && mimeType !== declared))
      throw new Error("Exported image MIME mismatch")
    if (mimeType === "image/svg+xml")
      validateCodegenSvg(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    const sha256 = await codegenDigest(bytes)
    const prior = this.files.get(sha256)
    if (prior) return prior.ref
    this.total += bytes.length
    if (this.total > 64 * 1024 * 1024)
      throw new CodegenError("LIMIT_EXCEEDED", "Exported assets exceed the byte budget")
    const ref = {
      assetId: sha256,
      sha256,
      mimeType,
      byteLength: bytes.length,
      suggestedPath: `assets/${sha256}.${IMAGE_EXT[mimeType]}`
    }
    this.files.set(sha256, { ref, bytes })
    return ref
  }

  async unpack(url: string): Promise<string | undefined> {
    if (!url.startsWith("data:")) return
    const match = /^data:(image\/[a-z+.-]+)(;charset=utf-8)?(;base64)?,/i.exec(url)
    if (!match) throw new Error("Unsupported embedded image URL")
    const encoded = url.slice(match[0].length)
    if (encoded.length > Math.ceil(MAX_IMAGE / 3) * 4)
      throw new CodegenError("LIMIT_EXCEEDED", "Embedded image is too large")
    const bytes = match[3]
      ? Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))
      : new TextEncoder().encode(decodeURIComponent(encoded))
    return (await this.add(bytes, match[1].toLowerCase())).suggestedPath
  }
}

type Edit = { start: number; end: number; text: string }
type AssetPath = (value: string) => Promise<string | undefined>

function patch(text: string, edits: Edit[]) {
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end)
  }
  return text
}

async function rewriteCss(text: string, asset: AssetPath) {
  const css = valueParser(text)
  const urls: Array<Extract<valueParser.Node, { type: "function" }>> = []
  css.walk((node) => {
    if (node.type === "function" && node.value.toLowerCase() === "url") urls.push(node)
  })
  for (const url of urls) {
    const inner = url.nodes[0]
    const replacement = inner && (await asset(inner.value))
    if (replacement)
      url.nodes = [
        {
          type: "string",
          quote: '"',
          value: replacement,
          sourceIndex: inner.sourceIndex,
          sourceEndIndex: inner.sourceEndIndex
        }
      ]
  }
  return css.toString()
}

type SyntaxNode = {
  type: string
  start?: number
  end?: number
  value?: string
  [key: string]: unknown
}
function walkSyntax(node: unknown, visit: (node: SyntaxNode) => void) {
  if (Array.isArray(node)) return node.forEach((child) => walkSyntax(child, visit))
  if (!node || typeof node !== "object" || !("type" in node) || typeof node.type !== "string")
    return
  visit(node as SyntaxNode)
  for (const [key, child] of Object.entries(node)) {
    if (key !== "loc" && key !== "comments") walkSyntax(child, visit)
  }
}

async function rewriteScript(
  text: string,
  asset: AssetPath,
  deps: Map<string, Dependency>,
  jsx: boolean
) {
  const ast = parse(text, {
    sourceType: "module",
    plugins: jsx ? ["typescript", "jsx"] : ["typescript"]
  })
  const literals: SyntaxNode[] = []
  walkSyntax(ast, (node) => {
    const source = (node.source ??
      (node.type === "CallExpression" && (node.callee as SyntaxNode)?.type === "Import"
        ? (node.arguments as SyntaxNode[])[0]
        : undefined)) as SyntaxNode | undefined
    if (source?.type === "StringLiteral" && source.value) {
      const pkg = /^(?:@[\w.-]+\/[\w.-]+|[\w][\w.-]*)(?=\/|$)/.exec(source.value)?.[0]
      if (pkg && !source.value.startsWith("@/")) {
        const kind = node.importKind === "type" || node.exportKind === "type" ? "build" : "runtime"
        if (deps.get(pkg)?.kind !== "runtime") deps.set(pkg, { name: pkg, kind })
      }
    }
    if (node.type === "StringLiteral" && typeof node.value === "string") literals.push(node)
    if (
      node.type === "TemplateElement" &&
      typeof (node.value as unknown as { cooked?: string }).cooked === "string"
    ) {
      literals.push({ ...node, value: (node.value as unknown as { cooked: string }).cooked })
    }
  })
  const edits: Edit[] = []
  for (const node of literals) {
    if (node.start == null || node.end == null || node.value === undefined) continue
    const value = node.value
    const replacement = value.startsWith("data:image/")
      ? await asset(value)
      : /url\s*\(/i.test(value)
        ? await rewriteCss(value, asset)
        : undefined
    if (replacement !== undefined && replacement !== value)
      edits.push({
        start: node.start,
        end: node.end,
        text: node.type === "TemplateElement" ? replacement : JSON.stringify(replacement)
      })
  }
  return patch(text, edits)
}

export async function rewriteMarkup(text: string, asset: AssetPath) {
  const document = parseFragment(text, { sourceCodeLocationInfo: true })
  const edits: Edit[] = []
  const classes = new Set<string>()
  const pending: DefaultTreeAdapterTypes.Node[] = [...document.childNodes]
  while (pending.length) {
    const node = pending.pop()!
    if ("childNodes" in node) pending.push(...node.childNodes)
    if ("content" in node)
      pending.push(...(node as DefaultTreeAdapterTypes.Template).content.childNodes)
    if (!("tagName" in node)) continue
    for (const attr of node.attrs) {
      const location =
        node.sourceCodeLocation?.attrs?.[attr.prefix ? attr.prefix + ":" + attr.name : attr.name]
      if (!location) continue
      if (attr.name === "class")
        attr.value
          .split(/\s+/)
          .filter(Boolean)
          .forEach((name) => classes.add(name))
      const replacement = ["src", "href", "poster"].includes(attr.name)
        ? await asset(attr.value)
        : attr.name === "style"
          ? await rewriteCss(attr.value, asset)
          : attr.name.startsWith(":")
            ? await rewriteScript("(" + attr.value + ")", asset, new Map(), false).then((value) =>
                value.slice(1, -1)
              )
            : undefined
      if (replacement !== undefined && replacement !== attr.value)
        edits.push({
          start: location.startOffset,
          end: location.endOffset,
          text: `${attr.prefix ? attr.prefix + ":" : ""}${attr.name}="${replacement.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`
        })
    }
  }
  return { text: patch(text, edits), classes: [...classes] }
}

export async function rewriteCodegenSource(
  path: string,
  text: string,
  assets: ExportAssets,
  deps: Map<string, Dependency>
) {
  const prefix = "../".repeat(path.split("/").length - 1)
  const asset: AssetPath = async (url) => {
    const result = await assets.unpack(url)
    return result && (prefix || "./") + result
  }
  if (path.endsWith(".vue")) {
    const { descriptor, errors } = parseSfc(text)
    if (errors.length) throw new Error("Invalid generated Vue file")
    const edits: Edit[] = []
    for (const script of [descriptor.script, descriptor.scriptSetup]) {
      if (script)
        edits.push({
          start: script.loc.start.offset,
          end: script.loc.end.offset,
          text: await rewriteScript(script.content, asset, deps, /jsx|tsx/.test(script.lang ?? ""))
        })
    }
    for (const style of descriptor.styles)
      edits.push({
        start: style.loc.start.offset,
        end: style.loc.end.offset,
        text: await rewriteCss(style.content, asset)
      })
    if (descriptor.template)
      edits.push({
        start: descriptor.template.loc.start.offset,
        end: descriptor.template.loc.end.offset,
        text: (await rewriteMarkup(descriptor.template.content, asset)).text
      })
    return patch(text, edits)
  }
  if (/\.[jt]sx?$/.test(path)) return rewriteScript(text, asset, deps, true)
  if (path.endsWith(".css")) return rewriteCss(text, asset)
  return text
}
