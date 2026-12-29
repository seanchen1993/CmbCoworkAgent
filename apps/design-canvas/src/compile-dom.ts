import "@open-pencil/core/runtime-assets/install"
import { headlessRenderNodes } from "@open-pencil/core/io/formats/raster"
import {
  compileDomToScene,
  mergeCanvasRoots,
  mergeDomArtboard
} from "../../../src/main/services/design/canvas/dom-to-scene"
import type {
  CanvasDomCompilerRequest,
  CanvasDomCompilerResult
} from "../../../src/shared/design-canvas-dom-ipc"
import { domSceneEngine } from "./dom-scene-engine"
import { diagnoseFonts } from "./offline-fonts"
import { loadSceneJson } from "./scene-json"
import { rasterizeDomSvgFallbacks } from "./dom-svg-raster"

declare global {
  interface Window {
    canvasDomCompiler: {
      run(
        epoch: string,
        compile: (request: CanvasDomCompilerRequest) => Promise<CanvasDomCompilerResult>
      ): void
    }
  }
}

window.canvasDomCompiler.run(
  new URL(location.href).searchParams.get("epoch") ?? "",
  async (request) => {
    if (request.type === "merge")
      return mergeDomArtboard(
        request.target,
        request.imported,
        request.commandId,
        domSceneEngine,
        request.targetImages
      )
    if (request.type === "merge-roots")
      return mergeCanvasRoots(
        request.target,
        request.imported,
        request.commandId,
        domSceneEngine,
        undefined,
        request.sourcePageId,
        undefined,
        request.targetImages
      )
    const inputs = request.boards?.map(board => board.snapshot) ?? [request.snapshot]
    for (const input of inputs) await rasterizeDomSvgFallbacks(input, request.assets)
    const compiled: CanvasDomCompilerResult = compileDomToScene(request.snapshot, request.assets, domSceneEngine, request.boards)
    const { graph, pageId, diagnostics } = loadSceneJson(
      JSON.stringify(compiled.scene),
      new Map(Object.entries(compiled.images))
    )
    compiled.diagnostics.push(...diagnostics)
    const scale = Math.min(
      1,
      1000 / Math.max(request.snapshot.bounds.width, request.snapshot.bounds.height, 1)
    )
    try {
      compiled.diagnostics.push(...(await diagnoseFonts(graph)))
      if (request.thumbnails && compiled.artboardIds) {
        const thumbnails: (Uint8Array | undefined)[] = []
        const start = performance.now()
        let total = 0
        for (const [i, id] of compiled.artboardIds.entries()) {
          if (performance.now() - start > 8000 || total > 4 * 1024 * 1024) break
          const { width, height } = inputs[i].bounds
          try {
            const png = await headlessRenderNodes(graph, pageId, [id], {
              format: "PNG", scale: Math.min(1, 360 / Math.max(width, height, 1))
            })
            total += png?.byteLength ?? 0
            thumbnails.push(png ?? undefined)
          } catch { thumbnails.push(undefined) }
        }
        compiled.thumbnails = thumbnails
      }
      const preview = await headlessRenderNodes(graph, pageId, [compiled.artboardId], {
        format: "PNG",
        scale
      })
      if (preview?.byteLength && preview.byteLength <= 8 * 1024 * 1024)
        return { ...compiled, preview, previewKind: "canvas" }
    } catch {
      // A sanitized offline capture is available if CanvasKit cannot render a preview.
    }
    compiled.diagnostics.push({
      code: "preview_fallback",
      severity: "info",
      message: request.screenshotAvailable ? "预览使用离线网页截图" : "画布预览暂不可用"
    })
    return { ...compiled, previewKind: request.screenshotAvailable ? "screenshot" : undefined }
  }
)
