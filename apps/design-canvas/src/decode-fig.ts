import { checkCanvasImagePixels } from "../../../src/shared/design-canvas-image"
import "@open-pencil/core/runtime-assets/install"
import { parseFigFile, readerDiagnostics } from "@open-pencil/core/io/formats/fig"
import { headlessRenderNodes } from "@open-pencil/core/io/formats/raster"
import type { CanvasDecodeResult } from "../../../src/shared/design-canvas"
import { prepareOfflineFonts, diagnoseFonts } from "./offline-fonts"
import { exportSceneJson } from "./scene-json"

declare global {
  interface Window {
    canvasDecoder: {
      run(epoch: string, decode: (bytes: Uint8Array) => Promise<CanvasDecodeResult>): void
    }
  }
}

window.canvasDecoder.run(new URL(location.href).searchParams.get("epoch") ?? "", async (bytes) => {
  const graph = await parseFigFile(Uint8Array.from(bytes).buffer, { populate: "all" })
  for (const image of graph.images.values()) checkCanvasImagePixels(image)
  if (graph.nodes.size > 50_000) throw new Error("设计稿超过 50,000 个节点")
  const pending: Array<[string, number]> = [[graph.rootId, 0]]
  const seen = new Set<string>()
  while (pending.length) {
    const [id, depth] = pending.pop()!
    if (depth > 128 || seen.has(id)) throw new Error("设计稿层级过深或包含循环")
    seen.add(id)
    const node = graph.getNode(id)
    if (!node) throw new Error("设计稿层级不完整")
    for (const child of node.childIds) pending.push([child, depth + 1])
  }

  const pages = graph.getPages()
  if (!pages.length) throw new Error("设计稿没有可编辑页面")
  const diagnostics: CanvasDecodeResult["diagnostics"] = readerDiagnostics(graph)
    .slice(0, 100)
    .map((value) => ({
      code: "fig-reader",
      severity: "warning",
      message: typeof value === "string" ? value : JSON.stringify(value).slice(0, 1000)
    }))
  await prepareOfflineFonts()
  diagnostics.push(...(await diagnoseFonts(graph)))
  let preview: Uint8Array | undefined
  const page = pages[0]
  if (page.childIds.length) {
    try {
      const png = await headlessRenderNodes(graph, page.id, page.childIds, {
        format: "PNG",
        scale: 0.25
      })
      if (png && png.byteLength <= 8 * 1024 * 1024) preview = png
    } catch {
      diagnostics.push({
        code: "preview-unavailable",
        severity: "info",
        message: "此文件未能生成预览"
      })
    }
  }
  return {
    scene: exportSceneJson(graph, page.id, 0),
    preview,
    diagnostics,
    pages: pages.map(({ id, name, childIds }) => ({
      id,
      name,
      frames: childIds.flatMap((childId) => {
        const frame = graph.getNode(childId)
        return frame && ["FRAME", "SECTION", "COMPONENT", "COMPONENT_SET"].includes(frame.type)
          ? [{ id: frame.id, name: frame.name }]
          : []
      })
    }))
  }
})
