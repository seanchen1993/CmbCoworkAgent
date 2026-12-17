import { parse, type DefaultTreeAdapterMap } from "parse5"
import * as css from "css-tree"
import type { CanvasAssetRef, SerializedCanvasScene } from "../../../shared/design-canvas"
import { designSourceDigest } from "./requirement-baseline"

export const REQUIREMENT_DESIGN_LIMITS = {
  pages: 12,
  inputBytes: 32 * 1024 * 1024,
  nodes: 150_000,
  timeMs: 20_000,
  contextBytes: 12 * 1024,
  // Leave room for line numbers in bounded read_file output.
  chunkBytes: 20 * 1024,
  evidenceBytes: 64 * 1024 * 1024,
  references: 2,
  referenceBytes: 2 * 1024 * 1024
} as const

export class RequirementDiffLimit extends Error {}

export function requirementDiffTimeout() {
  return new RequirementDiffLimit(`设计差异计算超过 ${REQUIREMENT_DESIGN_LIMITS.timeMs / 1000} 秒`)
}

export function assertRequirementInputSize(bytes: number) {
  if (bytes > REQUIREMENT_DESIGN_LIMITS.inputBytes)
    throw new RequirementDiffLimit(`单个设计版本的分析内容超过 ${REQUIREMENT_DESIGN_LIMITS.inputBytes / 1024 / 1024} MiB`)
}

export function createRequirementDiffBudget(signal?: AbortSignal) {
  const deadline = Date.now() + REQUIREMENT_DESIGN_LIMITS.timeMs
  let nodes = 0
  let bytes = 0
  return {
    check(nodeCount = 0, byteCount = 0) {
      signal?.throwIfAborted()
      nodes += nodeCount
      bytes += byteCount
      if (nodes > REQUIREMENT_DESIGN_LIMITS.nodes)
        throw new RequirementDiffLimit(`单个设计版本的节点数超过 ${REQUIREMENT_DESIGN_LIMITS.nodes} 个`)
      assertRequirementInputSize(bytes)
      if (Date.now() > deadline) throw requirementDiffTimeout()
    }
  }
}

type Budget = ReturnType<typeof createRequirementDiffBudget>
type SemanticNode = {
  key: string
  path: string
  kind: "dom" | "css" | "script" | "asset" | "canvas"
  value: string
}

export type DesignRequirementChange = {
  changeId: string
  type: "add" | "remove" | "modify" | "move"
  kind: SemanticNode["kind"]
  path: string
  previousPath?: string
  before?: string
  after?: string
}

export interface HtmlRequirementInput {
  html: string
  variant?: "a" | "b" | null
  frames?: ReadonlyMap<string, string>
  frameReferences?: ReadonlyMap<string, string>
  styleSheets?: ReadonlyMap<string, string>
  assets?: ReadonlyMap<string, string>
}

export interface CanvasRequirementInput {
  scene: SerializedCanvasScene
  pageId: string
  assets?: Readonly<Record<string, CanvasAssetRef>>
}

export interface RequirementDesignDocument {
  nodes: SemanticNode[]
  contentHash: string
}

type Tree = DefaultTreeAdapterMap
type HtmlNode = Tree["node"]

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1))
  })
}

export function summarizeRequirementInlineResources(source: string): string {
  return source.replace(/data:([a-z0-9.+/-]+);base64,([a-z0-9+/_=-]{64,})/gi,
    (_reference, mimeType: string, payload: string) =>
      `inline-resource:${mimeType.toLowerCase()};${designSourceDigest(payload)}`)
}

const CSS_BATCH_CHARS = 256 * 1024

function canonicalCss(text: string, context: "stylesheet" | "declarationList", budget: Budget): string {
  // A stylesheet is one diff node. Keep the transient parser tree small by
  // splitting at complete top-level rules, never inside strings or @media.
  function normalize(source: string): string {
    budget.check()
    let value: string
    try {
      value = css.generate(css.parse(source, { context }))
    } catch {
      value = source.trim()
    }
    budget.check()
    return summarizeRequirementInlineResources(value)
  }
  if (context === "declarationList" || text.length <= CSS_BATCH_CHARS) return normalize(text)
  const parts: string[] = []
  let start = 0
  let depth = 0
  css.tokenize(text, (type, _offset, end) => {
    if (type === css.tokenTypes.LeftCurlyBracket) depth++
    if (type !== css.tokenTypes.RightCurlyBracket || depth === 0) return
    depth--
    if (depth === 0 && end - start >= CSS_BATCH_CHARS) {
      parts.push(normalize(text.slice(start, end)))
      start = end
    }
  })
  if (start < text.length) parts.push(normalize(text.slice(start)))
  return parts.join("")
}

function finishDocument(nodes: SemanticNode[]): RequirementDesignDocument {
  nodes.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const hashInput = nodes.map(({ path, kind, value }) => [path, kind, value])
  return { nodes, contentHash: designSourceDigest(canonicalJson(hashInput)) }
}

const HOST_ATTRIBUTES = new Set([
  "data-design-node", "data-design-host-runtime", "data-design-artifact-revision",
  "data-design-editor", "data-design-variation", "data-ed-id"
])

const INLINE_TEXT_TAGS = new Set([
  "a", "abbr", "b", "code", "em", "i", "label", "small", "span", "strong", "sub", "sup", "u"
])

function inlineNeighbor(node: HtmlNode | undefined): boolean {
  return !!node && ("value" in node && node.value.trim() !== "" ||
    "tagName" in node && INLINE_TEXT_TAGS.has(node.tagName))
}

export function summarizeRequirementScript(source: string) {
  const events = new Set<string>()
  for (const match of source.matchAll(/\baddEventListener\s*\(\s*["']([a-z][a-z0-9-]{0,31})["']/gi)) {
    events.add(match[1].toLowerCase())
    if (events.size >= 32) break
  }
  return { sha256: designSourceDigest(source.trim()), bytes: Buffer.byteLength(source), events: [...events].sort() }
}

export function indexRequirementHtml(input: HtmlRequirementInput, budget = createRequirementDiffBudget()): RequirementDesignDocument {
  const nodes: SemanticNode[] = []
  const inactive = input.variant === "a" ? "variation-b" : input.variant === "b" ? "variation-a" : ""
  function indexDocument(source: string, documentPath: string): void {
    budget.check(0, Buffer.byteLength(source))
    const parsed = parse(source, { scriptingEnabled: false })
    const queue: Array<{ children: HtmlNode[]; parent: string; preformatted: boolean }> = [
      { children: parsed.childNodes, parent: documentPath, preformatted: false }
    ]
    while (queue.length) {
      const { children, parent, preformatted } = queue.pop()!
      let position = 0
      for (const [index, node] of children.entries()) {
        budget.check(1)
        if ("value" in node && node.nodeName === "#text") {
          let value = node.value
          if (!preformatted) {
            value = value.replace(/[\t\n\r\f ]+/g, " ")
            if (!inlineNeighbor(children[index - 1])) value = value.trimStart()
            if (!inlineNeighbor(children[index + 1])) value = value.trimEnd()
          }
          if (value) {
            const locator = `${parent}/text[${position++}]`
            nodes.push({ key: locator, path: locator, kind: "dom", value })
          }
          continue
        }
        if (!("tagName" in node)) continue
        const attrs = new Map(node.attrs.map(({ name, value }) => [name, value]))
        if ((inactive && attrs.get("id") === inactive) ||
            attrs.has("data-design-host-runtime") || attrs.has("data-design-edit-data-runtime") ||
            attrs.has("data-design-capture-runtime") || attrs.has("data-design-tweaks-runtime") ||
            attrs.has("data-design-legacy-tweaks") ||
            (node.tagName === "style" && attrs.has("data-design-variation"))) continue
        const locator = `${parent}/${node.tagName}[${position++}]`
        const authorId = attrs.get("id")
        const stable = authorId || attrs.get("data-design-node")
        const key = stable ? `${documentPath}#${node.tagName}:${stable}` : locator
        const childText = node.childNodes.flatMap(child => "value" in child ? [child.value] : []).join("")
        if (node.tagName === "style") {
          nodes.push({ key, path: locator, kind: "css", value: canonicalCss(childText, "stylesheet", budget) })
          continue
        }
        const frameId = attrs.get("data-design-capture-frame")
        const attributes = Object.fromEntries([...attrs].filter(([name]) => !HOST_ATTRIBUTES.has(name))
          .map(([name, value]) => [name, name === "style" ? value : summarizeRequirementInlineResources(value)]))
        if (attributes.src && node.tagName === "iframe") {
          attributes.src = frameId || input.frameReferences?.get(`${documentPath}\0${attributes.src}`) || attributes.src
        }
        if (attributes.style) attributes.style = canonicalCss(attributes.style, "declarationList", budget)
        if (node.tagName === "script") {
          nodes.push({ key, path: locator, kind: "script",
            value: canonicalJson({ attributes, ...summarizeRequirementScript(childText) }) })
          continue
        }
        nodes.push({ key, path: locator, kind: "dom", value: canonicalJson({ tag: node.tagName, attributes }) })
        const nested = "content" in node ? (node as Tree["template"]).content.childNodes : node.childNodes
        if (nested.length) queue.push({ children: nested, parent: locator,
          preformatted: preformatted || ["pre", "textarea"].includes(node.tagName) })
      }
    }
  }
  indexDocument(input.html, "document")
  for (const [id, html] of input.frames ?? []) indexDocument(html, `frame:${id}`)
  for (const [file, stylesheet] of input.styleSheets ?? []) {
    budget.check(1, Buffer.byteLength(stylesheet))
    const key = `stylesheet:${file}`
    nodes.push({ key, path: key, kind: "css", value: canonicalCss(stylesheet, "stylesheet", budget) })
  }
  for (const [file, hash] of input.assets ?? []) {
    budget.check(1, Buffer.byteLength(hash))
    const key = `asset:${file}`
    nodes.push({ key, path: key, kind: /\.(?:js|mjs|cjs|jsx)$/i.test(file) ? "script" : "asset", value: hash })
  }
  return finishDocument(nodes)
}

type SceneNode = { type?: string; childIds?: string[] } & Record<string, unknown>

export function indexRequirementCanvas(input: CanvasRequirementInput, budget = createRequirementDiffBudget()): RequirementDesignDocument {
  const field = input.scene.graph.nodes as { entries?: [string, SceneNode][] } | undefined
  const images = input.scene.graph.images as { entries?: [string, { entries: number[] }][] } | undefined
  const assets = new Map(Object.entries(input.assets ?? {}).map(([id, asset]) => [id, asset.sha256]))
  for (const [id, image] of images?.entries ?? []) {
    budget.check(1, image.entries.length)
    assets.set(id, designSourceDigest(Uint8Array.from(image.entries)).slice(7))
  }
  budget.check(field?.entries?.length ?? 0)
  const byId = new Map(field?.entries ?? [])
  if (byId.get(input.pageId)?.type !== "CANVAS") throw new Error("找不到已保存的画布页面")
  const visited = new Set<string>()
  const nodes: SemanticNode[] = []
  const queue = [{ id: input.pageId, path: "page" }]
  while (queue.length) {
    const { id, path } = queue.pop()!
    if (visited.has(id)) throw new Error("画布页面的图层关系无效")
    visited.add(id)
    const node = byId.get(id)
    if (!node) throw new Error("画布页面缺少图层")
    const { childIds, ...visible } = node
    delete visible.id
    delete visible.parentId
    const value = JSON.stringify(visible, (key, item: unknown) => {
      if (typeof item === "string" && /(?:image|hash)/i.test(key) && assets.has(item)) return assets.get(item)
      return item
    })
    // The graph entry count above already includes this layer.
    budget.check(0, Buffer.byteLength(value))
    nodes.push({ key: `node:${id}`, path, kind: "canvas", value: canonicalJson(JSON.parse(value)) })
    for (const [index, child] of (childIds ?? []).entries()) queue.push({ id: child, path: `${path}/${index}` })
  }
  return finishDocument(nodes)
}

function uniqueKeys(nodes: SemanticNode[]): Map<string, SemanticNode> {
  const map = new Map<string, SemanticNode>()
  const duplicates = new Set<string>()
  for (const node of nodes) {
    if (map.has(node.key)) duplicates.add(node.key)
    map.set(node.key, node)
  }
  for (const key of duplicates) map.delete(key)
  return map
}

function parentPath(node: SemanticNode): string {
  if (node.kind === "asset" || node.path.startsWith("stylesheet:") || node.path.startsWith("asset:")) return ""
  const end = node.path.lastIndexOf("/")
  return end < 0 ? "" : node.path.slice(0, end)
}

function siblingPosition(node: SemanticNode): number {
  const match = /(?:\[(\d+)\]|\/(\d+))$/.exec(node.path)
  return match ? Number(match[1] ?? match[2]) : 0
}

function documentStructure(nodes: SemanticNode[], budget: Budget) {
  const children = new Map<string, SemanticNode[]>()
  for (const node of nodes) {
    budget.check()
    const key = parentPath(node)
    const siblings = children.get(key)
    if (siblings) siblings.push(node)
    else children.set(key, [node])
  }
  for (const siblings of children.values()) siblings.sort((a, b) => siblingPosition(a) - siblingPosition(b))
  const signatures = new Map<SemanticNode, string>()
  // A parent's path sorts before every descendant. Building in reverse includes
  // unchanged subtrees even when a sibling insertion shifts every source offset.
  for (let index = nodes.length - 1; index >= 0; index--) {
    budget.check()
    const node = nodes[index]
    signatures.set(node, designSourceDigest(canonicalJson([
      node.kind, node.value, (children.get(node.path) ?? []).map(child => signatures.get(child))
    ])))
  }
  return { children, signatures }
}

export function compareRequirementDocuments(
  before: RequirementDesignDocument,
  after: RequirementDesignDocument,
  budget = createRequirementDiffBudget()
): DesignRequirementChange[] {
  budget.check()
  if (before.contentHash === after.contentHash) return []
  const previous = documentStructure(before.nodes, budget)
  const current = documentStructure(after.nodes, budget)
  const nextKeys = uniqueKeys(after.nodes)
  const previousKeys = uniqueKeys(before.nodes)
  const used = new Set<SemanticNode>()
  const matches = new Map<SemanticNode, SemanticNode>()
  const mappedPaths = new Map<string, string>()
  function match(old: SemanticNode, next: SemanticNode) {
    used.add(next)
    matches.set(old, next)
    mappedPaths.set(old.path, next.path)
  }

  // Author/editor identities survive structural changes; positional keys do not.
  for (const old of before.nodes) {
    budget.check()
    const next = old.key !== old.path && previousKeys.has(old.key) ? nextKeys.get(old.key) : undefined
    if (next && old.kind === next.kind) match(old, next)
  }
  const nextByPath = new Map(after.nodes.map(node => [node.path, node]))
  // Match unchanged subtrees in place first. This resolves repeated labels
  // without turning insertion of a new label into edits to all later labels.
  for (const old of before.nodes) {
    budget.check()
    const next = nextByPath.get(old.path)
    if (next && !matches.has(old) && !used.has(next) && previous.signatures.get(old) === current.signatures.get(next))
      match(old, next)
  }
  const bySignature = new Map<string, SemanticNode>()
  const repeated = new Set<string>()
  for (const next of after.nodes) {
    if (used.has(next)) continue
    const signature = current.signatures.get(next)!
    if (bySignature.has(signature)) repeated.add(signature)
    bySignature.set(signature, next)
  }
  for (const old of before.nodes) {
    budget.check()
    if (matches.has(old)) continue
    const signature = previous.signatures.get(old)!
    const next = repeated.has(signature) ? undefined : bySignature.get(signature)
    if (next && !used.has(next)) match(old, next)
  }
  for (const old of before.nodes) {
    budget.check()
    if (matches.has(old)) continue
    const parent = parentPath(old)
    const nextParent = mappedPaths.get(parent) ?? parent
    const next = nextByPath.get(nextParent + old.path.slice(parent.length))
    if (next && !used.has(next) && old.kind === next.kind) match(old, next)
  }

  const moved = new Set<SemanticNode>()
  for (const [parent, siblings] of previous.children) {
    budget.check()
    if (!parent) continue
    const nextParent = mappedPaths.get(parent) ?? parent
    const ordered = siblings.flatMap(old => {
      const next = matches.get(old)
      if (!next) return []
      if (parentPath(next) !== nextParent) {
        moved.add(old)
        return []
      }
      return [{ old, next }]
    })
    const nextOrder = ordered.slice().sort((a, b) => siblingPosition(a.next) - siblingPosition(b.next))
    ordered.forEach(({ old }, index) => {
      if (nextOrder[index].old !== old) moved.add(old)
    })
  }

  const changes: DesignRequirementChange[] = []
  function change(type: DesignRequirementChange["type"], old?: SemanticNode, next?: SemanticNode) {
    const node = (next ?? old)!
    changes.push({
      changeId: designSourceDigest(canonicalJson([type, node.kind, old?.path, next?.path, old?.value, next?.value])).slice(7, 31),
      type, kind: node.kind, path: node.path,
      ...(old && { before: old.value }),
      ...(next && { after: next.value }),
      ...(old && next && old.path !== next.path && { previousPath: old.path })
    })
  }
  for (const old of before.nodes) {
    budget.check()
    const next = matches.get(old)
    if (!next) change("remove", old)
    else if (old.value !== next.value) change("modify", old, next)
    else if (moved.has(old)) change("move", old, next)
  }
  for (const next of after.nodes) if (!used.has(next)) change("add", undefined, next)
  return changes
}
