import type { CanvasBinaryImages, SerializedCanvasScene } from "./design-canvas"

export const CANVAS_SCENE_BYTES = 64 * 1024 * 1024
export const CANVAS_MAX_ASSETS_BYTES = 256 * 1024 * 1024
// Leave room for the revision header, image manifest, and subsequent edits.
export const CANVAS_IMPORT_BYTES = CANVAS_SCENE_BYTES - 4 * 1024 * 1024
export const CANVAS_SCENE_NODES = 50_000
const maxSharedBytes = 128 * 1024 * 1024
const maxTemplateBytes = 256 * 1024
const encoder = new TextEncoder()
const unsafeImageKeys = new Set(["__proto__", "constructor", "prototype"])

export function cloneCanvasBinaryImages(
  images: CanvasBinaryImages | undefined,
  maxBytes = CANVAS_MAX_ASSETS_BYTES
): CanvasBinaryImages {
  if (images === undefined) return {} as CanvasBinaryImages
  if (!images || typeof images !== "object" || Array.isArray(images))
    throw new Error("Invalid canvas binary images")
  const output = {} as CanvasBinaryImages
  let total = 0
  for (const [key, value] of Object.entries(images)) {
    if (
      !key ||
      key.length > 256 ||
      unsafeImageKeys.has(key) ||
      [...key].some((character) => character.charCodeAt(0) < 0x20) ||
      !(value instanceof Uint8Array)
    )
      throw new Error("Invalid canvas binary image")
    total += value.byteLength
    if (!Number.isSafeInteger(total) || total > maxBytes)
      throw new Error("画布资源超过大小限制")
    output[key] = Uint8Array.from(value)
  }
  return output
}

export function assertNoMixedCanvasImageTransports(
  hasInlineImages: boolean,
  images: CanvasBinaryImages | undefined
) {
  if (hasInlineImages && images && Object.keys(images).length)
    throw new Error("Mixed scene image transports")
}

export async function canvasBinaryImageFingerprint(images: CanvasBinaryImages | undefined) {
  const normalized = cloneCanvasBinaryImages(images)
  const entries: Array<[string, number, string]> = []
  for (const key of Object.keys(normalized).sort()) {
    const bytes = normalized[key]
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource)
    entries.push([
      key,
      bytes.byteLength,
      [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
    ])
  }
  return JSON.stringify(entries)
}

type Layer = Record<string, unknown>
type Entry = [string, Layer]
type Replacer = (key: string, value: unknown) => unknown
// Keep hierarchy, placement, text and references addressable in the saved document.
const localFields = new Set([
  "id",
  "type",
  "name",
  "visible",
  "parentId",
  "childIds",
  "x",
  "y",
  "width",
  "height",
  "text",
  "componentId",
  "pluginData",
  "source",
  "instanceOverrides",
  "componentPropertyAssignments"
])

function separate(node: Layer) {
  const local: Layer = Object.create(null)
  const shared: Layer = Object.create(null)
  for (const key of Object.keys(node)) {
    if (localFields.has(key)) local[key] = node[key]
    else shared[key] = node[key]
  }
  return { local, shared }
}

// Store the first full layer as a template. A reference is local to this one
// immutable revision. Editing and re-saving creates a fresh set of templates.
export function shareCanvasLayers(entries: Entry[], encode?: Replacer): Entry[] {
  const first = new Map<string, string>()
  let reused = 0
  let indexed = 0
  return entries.map(([id, node]) => {
    if (!id.startsWith("dom_") || node.type === "CANVAS" || node.$canvasBase !== undefined)
      return [id, node]
    const { local, shared } = separate(node)
    const payload = JSON.stringify(shared, encode)
    if (payload.length < 128 || payload.length > maxTemplateBytes) return [id, node]
    const key = String(node.type) + ":" + payload
    const base = first.get(key)
    if (base === undefined) {
      if (indexed < CANVAS_SCENE_BYTES) {
        first.set(key, id)
        indexed += key.length
      }
      return [id, node]
    }
    const size = encoder.encode(payload).length
    if (size > maxTemplateBytes || reused + size > maxSharedBytes) return [id, node]
    reused += size
    return [id, { ...local, $canvasBase: base }]
  })
}

// Validate the expansion budget before cloning any templates. No chains, cycles,
// cross-type references or inheritance of an ID, parent, child or prototype link.
export function restoreCanvasLayers(
  entries: Entry[],
  encode?: Replacer,
  validateOnly = false
): Entry[] {
  if (!entries.some(([, node]) => node?.$canvasBase !== undefined)) return entries
  if (entries.length > CANVAS_SCENE_NODES) throw new Error("画布节点数量超出限制")
  const originals = new Map<string, Layer>()
  const templates = new Map<string, { shared: Layer; bytes: number }>()
  let bytes = 0
  for (const [id, node] of entries) {
    const base = node.$canvasBase
    if (originals.has(id) || node.id !== id) throw new Error("画布图层标识无效")
    originals.set(id, node)
    if (base === undefined) continue
    const source = typeof base === "string" ? originals.get(base) : undefined
    if (
      typeof base !== "string" ||
      !source ||
      source.$canvasBase !== undefined ||
      source.type !== node.type ||
      !base.startsWith("dom_") ||
      !id.startsWith("dom_") ||
      Object.keys(node).some((key) => key !== "$canvasBase" && !localFields.has(key))
    )
      throw new Error("画布公共图层引用无效")
    let template = templates.get(base)
    if (!template) {
      const { shared } = separate(source)
      template = { shared, bytes: encoder.encode(JSON.stringify(shared, encode)).length }
      templates.set(base, template)
    }
    bytes += template.bytes
    if (template.bytes > maxTemplateBytes || bytes > maxSharedBytes)
      throw new Error("画布公共图层展开后超出限制")
  }
  if (validateOnly) return entries
  return entries.map(([id, node]) => {
    if (typeof node.$canvasBase !== "string") return [id, node]
    const { $canvasBase, ...own } = node
    return [id, { ...structuredClone(templates.get($canvasBase as string)!.shared), ...own }]
  })
}

export function mapCanvasSceneLayers(
  scene: SerializedCanvasScene,
  mode: "share" | "restore" | "validate"
) {
  const field = scene.graph.nodes as { entries?: Entry[]; $canvasType?: string } | undefined
  if (field?.$canvasType !== "map" || !Array.isArray(field.entries)) return scene
  const entries =
    mode === "share"
      ? shareCanvasLayers(field.entries)
      : restoreCanvasLayers(field.entries, undefined, mode === "validate")
  if (entries === field.entries) return scene
  return { ...scene, graph: { ...scene.graph, nodes: { ...field, entries } } }
}
