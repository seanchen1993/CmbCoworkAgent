import { SceneGraph, type Fill, type SceneNode } from "@open-pencil/scene-graph"
import {
  CANVAS_MAX_ASSETS_BYTES,
  CANVAS_SCENE_BYTES,
  CANVAS_SCENE_NODES,
  cloneCanvasBinaryImages,
  restoreCanvasLayers,
  shareCanvasLayers
} from "../../../src/shared/design-canvas-scene"

import { canvasGradientStops, isCanvasGradientTransform, isCanvasGradientType } from "../../../src/shared/design-canvas-paint"
import type { CanvasBinaryImages, CanvasDiagnostic } from "../../../src/shared/design-canvas"
import { anchorPageGradient } from "./engine-extensions/page-gradient"

function repairGradients(node: SceneNode, diagnostics: CanvasDiagnostic[]) {
  const report = () => {
    if (diagnostics.length < 150) diagnostics.push({
      code: "invalid-gradient", severity: "warning", nodeId: node.id, message: "已跳过损坏的渐变绘制"
    })
  }
  const paints = <T extends Fill>(values: T[]): T[] => values.flatMap(paint => {
    if (!isCanvasGradientType(paint?.type)) return [paint]
    const stops = canvasGradientStops(paint.gradientStops)
    if (!stops || !isCanvasGradientTransform(paint.gradientTransform) || !Number.isFinite(paint.opacity) ||
      paint.opacity < 0 || paint.opacity > 1) {
      report()
      return []
    }
    return [{ ...paint, gradientStops: stops }]
  })
  if (Array.isArray(node.fills)) node.fills = paints(node.fills)
  if (Array.isArray(node.strokes)) node.strokes = paints(node.strokes)
  for (const run of node.styleRuns ?? []) {
    if (Array.isArray(run.style?.fills)) run.style.fills = paints(run.style.fills)
  }
  for (const region of node.vectorNetwork?.regions ?? []) {
    if (Array.isArray(region.fills)) region.fills = paints(region.fills)
  }
  const fields = node.type === "CANVAS" ? node.source?.fig?.rawNodeFields : undefined
  if (Array.isArray(fields?.backgroundPaints)) {
    fields.backgroundPaints = fields.backgroundPaints.flatMap(paint => {
      if (!isCanvasGradientType(paint?.type)) return paint && typeof paint.type === "string" ? [paint] : []
      const stops = canvasGradientStops(paint.stops)
      if (!stops || !isCanvasGradientTransform(paint.transform)) {
        report()
        return []
      }
      return [{ ...paint, stops }]
    })
  }
}

const exceedsLimit = (json: string, limit = CANVAS_SCENE_BYTES) =>
  json.length > limit ||
  (json.length > limit / 3 && new TextEncoder().encode(json).byteLength > limit)

function encode(_key: string, value: unknown, includeBytes = true): unknown {
  if (value instanceof Map) return { $canvasType: "map", entries: [...value] }
  if (value instanceof Set) return { $canvasType: "set", entries: [...value] }
  if (value instanceof Uint8Array)
    return { $canvasType: "bytes", entries: includeBytes ? Array.from(value) : [] }
  return value
}

function decode(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || !("$canvasType" in value)) return value
  const { $canvasType, entries } = value as { $canvasType: string; entries: unknown }
  if (!Array.isArray(entries)) throw new Error("Invalid encoded scene field")
  switch ($canvasType) {
    case "map":
      return new Map(entries)
    case "set":
      return new Set(entries)
    case "bytes":
      if (entries.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
        throw new Error("Invalid scene bytes")
      }
      return Uint8Array.from(entries)
    default:
      throw new Error("Unknown encoded scene field")
  }
}

type GraphFields = Pick<
  SceneGraph,
  | "rootId"
  | "nodes"
  | "images"
  | "variables"
  | "variableCollections"
  | "documentKind"
  | "documentColorSpace"
  | "enabledLibraries"
  | "figKiwiVersion"
  | "figSchemaDeflated"
>

export function exportSceneJson(
  graph: SceneGraph,
  pageId: string,
  revision: number,
  budget?: { maxBytes: number; errorMessage: string }
): string {
  const {
    rootId,
    nodes,
    variables,
    variableCollections,
    documentKind,
    documentColorSpace,
    enabledLibraries,
    figKiwiVersion,
    figSchemaDeflated
  } = graph
  const scene = {
    version: 1,
    revision,
    pageId,
    graph: {
      rootId,
      nodes,
      // Images travel as structured-clone Uint8Array values. Keeping this map
      // empty prevents decimal byte arrays from entering the structural JSON.
      images: new Map(),
      variables,
      variableCollections,
      documentKind,
      documentColorSpace,
      enabledLibraries,
      figKiwiVersion,
      figSchemaDeflated
    } satisfies GraphFields
  }
  let structural: string | undefined
  if (budget) {
    structural = JSON.stringify(scene, encode)
    if (exceedsLimit(structural, budget.maxBytes)) throw new Error(budget.errorMessage)
  }
  const web = !budget && [...nodes.keys()].some(id => id.startsWith("dom_"))
  const json = structural ?? JSON.stringify(scene, (key, value: unknown) => web && value === nodes
    ? { $canvasType: "map", entries: shareCanvasLayers([...nodes] as unknown as [string, Record<string, unknown>][], encode) }
    : encode(key, value))
  if (exceedsLimit(json)) throw new Error("画布文档超过 64 MiB 大小限制")
  return json
}

export function exportSceneBundle(
  graph: SceneGraph,
  pageId: string,
  revision: number,
  budget?: { maxBytes: number; errorMessage: string }
): { json: string; images: CanvasBinaryImages } {
  const images = cloneCanvasBinaryImages(Object.fromEntries(graph.images), CANVAS_MAX_ASSETS_BYTES)
  return { json: exportSceneJson(graph, pageId, revision, budget), images }
}

export function loadSceneJson(json: string, binaryImages?: ReadonlyMap<string, Uint8Array>): {
  graph: SceneGraph
  pageId: string
  revision: number
  diagnostics: CanvasDiagnostic[]
} {
  if (typeof json !== "string" || exceedsLimit(json))
    throw new Error("画布文档超过 64 MiB 大小限制")
  const data = JSON.parse(json, decode) as {
    version?: number
    revision: number
    pageId: string
    graph?: GraphFields
  }
  if (!data || data.version !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 0) {
    throw new Error("Unsupported scene document")
  }

  const source = data.graph
  if (
    !source ||
    !(source.nodes instanceof Map) ||
    source.nodes.size > CANVAS_SCENE_NODES ||
    !(source.images instanceof Map) ||
    !(source.variables instanceof Map) ||
    !(source.variableCollections instanceof Map) ||
    !(source.enabledLibraries instanceof Map) ||
    !["design", "board"].includes(source.documentKind) ||
    !["srgb", "display-p3"].includes(source.documentColorSpace) ||
    (source.figSchemaDeflated !== null && !(source.figSchemaDeflated instanceof Uint8Array))
  ) {
    throw new Error("Invalid scene graph")
  }
  const layers = [...source.nodes] as unknown as [string, Record<string, unknown>][]
  const restored = restoreCanvasLayers(layers, encode)
  if (restored !== layers) source.nodes = new Map(restored) as unknown as Map<string, SceneNode>
  const root = source.nodes.get(source.rootId)
  if (
    root?.type !== "FRAME" ||
    root.parentId !== null ||
    source.nodes.get(data.pageId)?.type !== "CANVAS"
  ) {
    throw new Error("Invalid scene root or page")
  }

  // Restore the engine indexes from the graph, never from the serialized input.
  const graph = new SceneGraph()
  const diagnostics: CanvasDiagnostic[] = []
  const seen = new Set<string>()
  const pending = [root.id]
  while (pending.length) {
    const current = pending.pop()!
    const node = source.nodes.get(current)
    if (!node || node.id !== current || seen.has(current) || !Array.isArray(node.childIds)) {
      throw new Error("Invalid or cyclic scene hierarchy")
    }
    seen.add(current)
    repairGradients(node, diagnostics)
    for (const childId of node.childIds) {
      if (source.nodes.get(childId)?.parentId !== current) throw new Error("Invalid scene parent")
      pending.push(childId)
    }
    if (node.type === "CONNECTOR") graph.connectorIds.add(current)
    if (node.type === "INSTANCE" && node.componentId) {
      const instances = graph.instanceIndex.get(node.componentId) ?? new Set<string>()
      instances.add(current)
      graph.instanceIndex.set(node.componentId, instances)
    }
  }
  if (seen.size !== source.nodes.size) throw new Error("Disconnected scene layers")

  graph.rootId = source.rootId
  graph.nodes = source.nodes
  if (binaryImages?.size && source.images.size) throw new Error("Mixed scene image transports")
  graph.images = binaryImages?.size
    ? new Map(Object.entries(cloneCanvasBinaryImages(Object.fromEntries(binaryImages))))
    : source.images
  graph.variables = source.variables
  graph.variableCollections = source.variableCollections
  graph.enabledLibraries = source.enabledLibraries
  graph.documentKind = source.documentKind
  graph.documentColorSpace = source.documentColorSpace
  graph.figKiwiVersion = source.figKiwiVersion
  graph.figSchemaDeflated = source.figSchemaDeflated
  for (const page of graph.getPages()) {
    const paints = page.source?.fig?.rawNodeFields?.backgroundPaints
    if (Array.isArray(paints) && paints.some(paint => isCanvasGradientType(paint?.type))) anchorPageGradient(graph, page)
  }
  return { graph, pageId: data.pageId, revision: data.revision, diagnostics }
}
