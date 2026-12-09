import "@open-pencil/core/runtime-assets/install"
import { headlessRenderNodes } from "@open-pencil/core/io/formats/raster"
import { getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"
import type { CanvasDecodeResult } from "../../../src/shared/design-canvas"
import type { CanvasDecoderRequest } from "../../../src/shared/design-canvas-decoder-ipc"
import { PIXSO_LIMITS, type PixsoDecoderInput } from "../../../src/shared/design-canvas-pixso-ipc"
import { decodeFig } from "./decode-fig"
import { prepareOfflineFonts, diagnoseFonts } from "./offline-fonts"
import { restorePixsoScene } from "./pixso-scene-engine"
import { exportSceneJson } from "./scene-json"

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
  const { graph, page, diagnostics } = restorePixsoScene(input.json, input.title)
  const scene = exportSceneJson(graph, page.id, 0)
  if (new TextEncoder().encode(scene).length > PIXSO_LIMITS.scene)
    throw new Error("Pixso 画布超过 32 MiB")
  const roots = graph.getChildren(page.id)
  let preview: Uint8Array | undefined
  try {
    await prepareOfflineFonts()
    diagnostics.push(...(await diagnoseFonts(graph)))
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
    const png = await headlessRenderNodes(graph, page.id, page.childIds, { format: "PNG", scale })
    if (png && png.byteLength <= 8 * 1024 * 1024) preview = png
  } catch {
    diagnostics.push({
      code: "pixso-preview",
      severity: "info",
      message: "无法生成 Pixso 导入预览"
    })
  }
  return {
    scene,
    preview,
    diagnostics: diagnostics.slice(0, PIXSO_LIMITS.diagnostics),
    pages: [{ id: page.id, name: page.name, frames: roots.map(({ id, name }) => ({ id, name })) }]
  }
}

window.canvasDecoder.run(new URL(location.href).searchParams.get("epoch") ?? "", (request) =>
  request.kind === "fig" ? decodeFig(request.bytes) : decodePixso(request)
)
