import "@open-pencil/core/runtime-assets/install"
import { headlessRenderNodes, headlessRenderThumbnail } from "@open-pencil/core/io/formats/raster"
import { getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"
import { getPageBackgrounds } from "@open-pencil/core/figma-api"
import { isCanvasGradientType } from "../../../src/shared/design-canvas-paint"
import type { CanvasDecodeResult } from "../../../src/shared/design-canvas"
import type { CanvasDecoderRequest } from "../../../src/shared/design-canvas-decoder-ipc"
import { PIXSO_LIMITS, type PixsoDecoderInput } from "../../../src/shared/design-canvas-pixso-ipc"
import { decodeFig } from "./decode-fig"
import { firstImportPage } from "./import-viewport"
import { diagnoseFonts } from "./offline-fonts"
import { restorePixsoScene } from "./pixso-scene-engine"
import { exportSceneBundle } from "./scene-json"
import { anchorPageGradient } from "./engine-extensions/page-gradient"

declare global {
  interface Window {
    canvasDecoder: {
      run(
        epoch: string,
        decode: (request: CanvasDecoderRequest) => Promise<CanvasDecodeResult>
      ): void
    }
  }
}

async function decodePixso(input: PixsoDecoderInput): Promise<CanvasDecodeResult> {
  const { graph, diagnostics } = restorePixsoScene(input.json, input.title, input.images)
  const page = firstImportPage(graph)
  for (const canvas of graph.getPages()) {
    if (getPageBackgrounds(canvas).some(paint => isCanvasGradientType(paint.type))) anchorPageGradient(graph, canvas)
  }
  const bundle = exportSceneBundle(graph, page.id, 0, {
    maxBytes: PIXSO_LIMITS.scene,
    errorMessage: "Pixso 画布超过 64 MiB"
  })
  const pages = graph.getPages()
  const hasGradient = (canvas: typeof page) => getPageBackgrounds(canvas).some(paint => isCanvasGradientType(paint.type))
  const previewPage = page.childIds.length ? page : pages.find(hasGradient)
  let preview: Uint8Array | undefined
  try {
    diagnostics.push(...(await diagnoseFonts(graph)))
    const roots = previewPage ? graph.getChildren(previewPage.id) : []
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity
    for (const root of roots) {
      const box = getAxisAlignedWorldBounds(root, graph)
      minX = Math.min(minX, box.x)
      minY = Math.min(minY, box.y)
      maxX = Math.max(maxX, box.x + box.width)
      maxY = Math.max(maxY, box.y + box.height)
    }
    const scale = Math.min(1, 1000 / Math.max(maxX - minX, maxY - minY, 1))
    if (previewPage) {
      const options = { format: "PNG" as const, scale,
        includePageBackground: hasGradient(previewPage) }
      const png = previewPage.childIds.length
        ? await headlessRenderNodes(graph, previewPage.id, previewPage.childIds, options)
        : await headlessRenderThumbnail(graph, previewPage.id, 1000, 700)
      if (png && png.byteLength <= 8 * 1024 * 1024) preview = png
    }
  } catch {
    diagnostics.push({
      code: "pixso-preview",
      severity: "info",
      message: "无法生成 Pixso 导入预览"
    })
  }
  return {
    scene: bundle.json,
    images: bundle.images,
    preview,
    diagnostics: diagnostics.slice(0, PIXSO_LIMITS.diagnostics),
    pages: pages.map(({ id, name }) => ({
      id, name, frames: graph.getChildren(id).map(({ id: rootId, name: rootName }) => ({ id: rootId, name: rootName }))
    }))
  }
}

window.canvasDecoder.run(new URL(location.href).searchParams.get("epoch") ?? "", (request) =>
  request.kind === "fig" ? decodeFig(request.bytes) : decodePixso(request)
)
