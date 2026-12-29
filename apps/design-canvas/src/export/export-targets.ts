import { headlessRenderNodes } from "@open-pencil/core/io/formats/raster"
import { renderNodesToSVG } from "@open-pencil/core/io/formats/svg"
import type { ExportSetting, SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import { exportBounds } from "@open-pencil/core/io/formats/raster"

export type CanvasExportRequest = {
  target: "node" | "selection" | "frame" | "page" | "batch"
  nodeIds: string[]
  format: "PNG" | "JPG" | "WEBP" | "SVG"
  scale?: 1 | 2 | 3
  width?: number
  height?: number
  suffix?: string
  contentsOnly?: boolean
  respectNodeSettings?: boolean
  sliceIds?: string[]
  sliceRegions?: readonly CanvasSliceExportRegion[]
}

export type CanvasSliceExportRegion = {
  id: string
  name: string
  x: number
  y: number
  width: number
  height: number
  scale: 1 | 2 | 3
  format: "PNG" | "JPG" | "WEBP" | "SVG"
  nodeIds: string[]
}

export type CanvasExportTarget = {
  nodeId: string
  pageId: string
  nodeIds: string[]
  name: string
  setting: ExportSetting
  filename: string
}

export type CanvasExportFile = {
  filename: string
  format: CanvasExportRequest["format"]
  bytes: Uint8Array
  nodeId: string
}

export type CanvasExportRenderer = {
  renderRaster?: (graph: SceneGraph, pageId: string, nodeIds: string[], options: {
    scale: number
    format: "PNG" | "JPG" | "WEBP"
    width?: number
    height?: number
    contentsOnly: boolean
    background?: "white"
  }) => Promise<Uint8Array | null> | Uint8Array | null
  renderSVG?: (graph: SceneGraph, pageId: string, nodeIds: string[], options: {
    contentsOnly: boolean
  }) => Promise<string | Uint8Array | null> | string | Uint8Array | null
}

const extension = (format: CanvasExportRequest["format"]) => format.toLowerCase()
const safeName = (name: string) => {
  const value = name.trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").replace(/\s+/g, " ")
  return value || "untitled"
}

export function deduplicateExportFilenames(names: readonly string[]): string[] {
  const used = new Set<string>()
  return names.map((name) => {
    const dot = name.lastIndexOf(".")
    const stem = dot > 0 ? name.slice(0, dot) : name
    const suffix = dot > 0 ? name.slice(dot) : ""
    let candidate = name
    let index = 2
    while (used.has(candidate.toLowerCase())) candidate = `${stem}-${index++}${suffix}`
    used.add(candidate.toLowerCase())
    return candidate
  })
}

function pageFor(graph: SceneGraph, node: SceneNode): SceneNode | undefined {
  const pageId = graph.pageOf(node.id)
  return pageId ? graph.getNode(pageId) : undefined
}

function requestedIds(graph: SceneGraph, request: CanvasExportRequest): string[] {
  const ids = [...new Set(request.nodeIds)].filter((id) => Boolean(graph.getNode(id)))
  if (request.target !== "page") return ids
  const page = graph.getNode(ids[0] ?? "") ?? graph.getPages()[0]
  return page ? [page.id] : []
}

function exportNodeIds(graph: SceneGraph, node: SceneNode, request: CanvasExportRequest): string[] {
  if (request.target === "page" || node.type === "CANVAS") return [...node.childIds]
  if (request.target === "selection") return requestedIds(graph, request)
  if (request.target === "batch") return [node.id]
  return [node.id]
}

export function resolveExportDimensions(
  graph: SceneGraph,
  nodeIds: readonly string[],
  setting: Pick<ExportSetting, "scale" | "size">,
  request: Pick<CanvasExportRequest, "scale" | "width" | "height">
): { scale: number; width?: number; height?: number } {
  const bounds = exportBounds(graph, [...nodeIds])
  const scale = request.scale ?? setting.scale ?? 1
  const width = request.width ?? (setting.size?.type === "WIDTH" ? setting.size.value : undefined)
  const height = request.height ?? (setting.size?.type === "HEIGHT" ? setting.size.value : undefined)
  if (!bounds && (!width && !height)) {
    const fallbackWidth = Math.max(1, ...nodeIds.map((id) => graph.getNode(id)?.width ?? 1))
    const fallbackHeight = Math.max(1, ...nodeIds.map((id) => graph.getNode(id)?.height ?? 1))
    return { scale, width: Math.max(1, Math.round(fallbackWidth * scale)), height: Math.max(1, Math.round(fallbackHeight * scale)) }
  }
  if (width && height) return { scale, width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) }
  const boundsWidth = bounds ? bounds.maxX - bounds.minX : Math.max(1, ...nodeIds.map((id) => graph.getNode(id)?.width ?? 1))
  const boundsHeight = bounds ? bounds.maxY - bounds.minY : Math.max(1, ...nodeIds.map((id) => graph.getNode(id)?.height ?? 1))
  const aspect = boundsWidth > 0 && boundsHeight > 0 ? boundsWidth / boundsHeight : 1
  if (width) return { scale, width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(width / aspect)) }
  if (height) return { scale, width: Math.max(1, Math.round(height * aspect)), height: Math.max(1, Math.round(height)) }
  return { scale, width: Math.max(1, Math.round(boundsWidth * scale)), height: Math.max(1, Math.round(boundsHeight * scale)) }
}

export function assertExportTargets(targets: readonly CanvasExportTarget[]): void {
  if (!targets.length) throw new Error("没有可导出的图层")
}

export function resolveExportTargets(graph: SceneGraph, request: CanvasExportRequest): CanvasExportTarget[] {
  const ids = requestedIds(graph, request)
  if (request.sliceRegions?.length) {
    const pageId = graph.pageOf(ids[0] ?? "") ?? graph.getPages()[0]?.id
    const selected = request.sliceIds?.length ? request.sliceRegions.filter((slice) => request.sliceIds?.includes(slice.id)) : request.sliceRegions
    const preparedSlices = selected.map((slice) => ({
      nodeId: slice.nodeIds[0] ?? ids[0] ?? pageId ?? "",
      pageId: pageId ?? "",
      nodeIds: slice.nodeIds.filter((id) => Boolean(graph.getNode(id))),
      name: safeName(slice.name),
      setting: { scale: request.scale ?? slice.scale, format: request.format.toLowerCase() as ExportSetting["format"], suffix: request.suffix, contentsOnly: request.contentsOnly },
      filename: ""
    })).filter((slice) => slice.pageId && slice.nodeIds.length)
    const names = deduplicateExportFilenames(preparedSlices.map((slice) => `${slice.name}.${extension(request.format)}`))
    const resolvedSlices = preparedSlices.map((slice, index) => ({ ...slice, filename: names[index] }))
    assertExportTargets(resolvedSlices)
    return resolvedSlices
  }
  const nodes = ids.map((id) => graph.getNode(id)).filter((node): node is SceneNode => Boolean(node))
  const candidates = request.target === "selection" || request.target === "node"
    ? nodes.slice(0, 1)
    : request.target === "batch"
      ? nodes
      : nodes.filter((node) => request.target !== "frame" || node.type === "FRAME")
  const prepared: Array<Omit<CanvasExportTarget, "filename">> = []
  for (const node of candidates) {
    const page = pageFor(graph, node) ?? (node.type === "CANVAS" ? node : undefined)
    if (!page) continue
    const nodeIds = request.target === "selection" ? ids : exportNodeIds(graph, node, request)
    const persisted = node.exportSettings?.[0]
    const size = request.width
      ? { type: "WIDTH" as const, value: request.width }
      : request.height
        ? { type: "HEIGHT" as const, value: request.height }
        : undefined
    const savedFormat = persisted?.format?.toUpperCase() as CanvasExportRequest["format"] | undefined
    const setting: ExportSetting = {
      ...(persisted ?? { scale: 1, format: "png" as const }),
      format: (request.respectNodeSettings ? savedFormat ?? request.format : request.format).toLowerCase() as ExportSetting["format"],
      scale: request.scale ?? (request.respectNodeSettings ? persisted?.scale : undefined) ?? 1,
      ...(request.scale ? { scale: request.scale } : {}),
      ...(size ? { size } : {}),
      ...(request.suffix !== undefined ? { suffix: request.suffix } : {}),
      ...(request.contentsOnly !== undefined ? { contentsOnly: request.contentsOnly } : {})
    }
    prepared.push({ nodeId: node.id, pageId: page.id, nodeIds, name: safeName(node.name), setting })
  }
  const names = deduplicateExportFilenames(prepared.map((target) => {
    const suffix = target.setting.suffix ? `-${safeName(target.setting.suffix)}` : ""
    return `${target.name}${suffix}.${extension(target.setting.format.toUpperCase() as CanvasExportRequest["format"])}`
  }))
  const resolved = prepared.map((target, index) => ({ ...target, filename: names[index] }))
  assertExportTargets(resolved)
  return resolved
}

function asBytes(value: string | Uint8Array): Uint8Array {
  if (value instanceof Uint8Array) return value
  return new TextEncoder().encode(value)
}

export async function executeCanvasExport(
  graph: SceneGraph,
  request: CanvasExportRequest,
  renderer: CanvasExportRenderer = {}
): Promise<CanvasExportFile[]> {
  const targets = resolveExportTargets(graph, request)
  assertExportTargets(targets)
  const files: CanvasExportFile[] = []
  for (const target of targets) {
    const dimensions = resolveExportDimensions(graph, target.nodeIds, target.setting, request)
    const format = target.setting.format.toUpperCase() as CanvasExportRequest["format"]
    const bounds = exportBounds(graph, target.nodeIds)
    const renderScale = dimensions.width && bounds
      ? dimensions.width / Math.max(1, bounds.maxX - bounds.minX)
      : dimensions.height && bounds
        ? dimensions.height / Math.max(1, bounds.maxY - bounds.minY)
        : dimensions.scale
    let bytes: Uint8Array | null = null
    if (format === "SVG") {
      const value = renderer.renderSVG
        ? await renderer.renderSVG(graph, target.pageId, target.nodeIds, { contentsOnly: target.setting.contentsOnly !== false })
        : renderNodesToSVG(graph, target.pageId, target.nodeIds, { useAbsoluteBounds: target.setting.useAbsoluteBounds })
      if (value) bytes = asBytes(value)
    } else {
      bytes = renderer.renderRaster
        ? await renderer.renderRaster(graph, target.pageId, target.nodeIds, {
          scale: renderScale,
          format: format as "PNG" | "JPG" | "WEBP",
          width: dimensions.width,
          height: dimensions.height,
          contentsOnly: target.setting.contentsOnly !== false,
          ...(format === "JPG" ? { background: "white" as const } : {})
        })
        : await headlessRenderNodes(graph, target.pageId, target.nodeIds, {
          scale: renderScale,
          format: format as "PNG" | "JPG" | "WEBP",
          useAbsoluteBounds: target.setting.useAbsoluteBounds
        })
    }
    if (!bytes) throw new Error(`无法导出图层 ${target.name}`)
    files.push({ filename: target.filename, format, bytes, nodeId: target.nodeId })
  }
  return files
}
