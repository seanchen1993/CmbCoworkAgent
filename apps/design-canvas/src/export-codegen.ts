import "@open-pencil/core/runtime-assets/install"
import {
  CANVAS_CODEGEN_IMAGE_CHUNK,
  type CanvasCodegenBridge
} from "../../../src/shared/design-canvas-codegen-ipc"
import { loadSceneJson } from "./scene-json"
import { diagnoseFonts } from "./offline-fonts"
import { collectCodegenNodes, projectCodegenGraph } from "./codegen/project-context"
import { exportCodegenBaseline, renderCodegenPng } from "./codegen/export-baseline"
import { codegenDigest, ExportAssets } from "./codegen/source-assets"

declare global {
  interface Window {
    canvasCodegen: CanvasCodegenBridge
  }
}

window.canvasCodegen.run(
  new URL(location.href).searchParams.get("epoch") ?? "",
  async (request, read) => {
    const images = new Map<string, Uint8Array>()
    const { graph, revision, diagnostics } = loadSceneJson(request.sceneJson, images)
    const page = graph.getNode(request.source.pageId)
    if (revision !== request.source.revision || page?.type !== "CANVAS")
      throw new Error("Pinned source changed")
    const scope = new Set(collectCodegenNodes(graph, request.source.nodeIds).map((node) => node.id))
    if (request.nodeIds?.some((id) => !scope.has(id))) throw new Error("Unauthorized export root")
    const nodeIds = request.nodeIds ?? request.source.nodeIds
    const source = { ...request.source, nodeIds }
    // Retain only images from selected subtrees and the component/style closure, then transfer bytes.
    for (const [key] of Object.entries(request.images)) graph.images.set(key, new Uint8Array())
    const projection = projectCodegenGraph(graph, nodeIds)
    projection.diagnostics.push(...diagnostics.map(({ code, severity, message, nodeId }) => ({
      code, severity, message, nodeId
    })))
    const assets = new ExportAssets()
    const imageIds = new Map<string, string>()
    for (const key of projection.images) {
      const ref = request.images[key]
      const bytes = new Uint8Array(ref.bytes)
      for (let offset = 0; offset < bytes.length; offset += CANVAS_CODEGEN_IMAGE_CHUNK) {
        const chunk = await read(key, offset)
        if (chunk.length !== Math.min(CANVAS_CODEGEN_IMAGE_CHUNK, bytes.length - offset)) {
          throw new Error("Pinned image chunk length mismatch")
        }
        bytes.set(chunk, offset)
      }
      if ((await codegenDigest(bytes)) !== ref.sha256) throw new Error("Pinned image hash mismatch")
      projection.renderGraph.images.set(key, bytes)
      try {
        imageIds.set(key, (await assets.add(bytes)).assetId)
      } catch {
        projection.diagnostics.push({
          code: "ASSET_UNAVAILABLE",
          severity: "warning",
          message: "An image cannot be exported as a standalone asset"
        })
      }
    }
    for (const node of projection.nodes) {
      node.assetIds = projection.nodeImages.get(node.id)?.flatMap((key) => imageIds.get(key) ?? [])
    }
    const fontDiagnostics = await diagnoseFonts(projection.renderGraph)
    for (const diagnostic of fontDiagnostics) {
      projection.diagnostics.push({
        code: diagnostic.code === "missing-glyph" ? "MISSING_GLYPH" : "FONT_SUBSTITUTED",
        severity: diagnostic.severity,
        message: diagnostic.message,
        nodeId: diagnostic.nodeId
      })
    }
    let referenceAssetId: string | undefined
    try {
      const png = await renderCodegenPng(projection.renderGraph, source.pageId, nodeIds)
      if (png) referenceAssetId = (await assets.add(png, "image/png")).assetId
    } catch {
      projection.diagnostics.push({
        code: "REFERENCE_UNAVAILABLE",
        severity: "warning",
        message: "Reference image could not be rendered"
      })
    }
    const baseline =
      request.framework && (await exportCodegenBaseline({ ...request, source }, projection, assets))
    return {
      summary: {
        source,
        pageName: page.name,
        designSystemId: request.designSystemId,
        referenceAssetId,
        diagnostics: projection.diagnostics
      },
      nodes: projection.nodes,
      components: projection.components,
      tokens: projection.tokens,
      assets: [...assets.files.values()],
      baseline
    }
  }
)
