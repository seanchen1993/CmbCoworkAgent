import {
  layerComponents,
  layerMarkup,
  tokenStylesheet,
  type DesignElement
} from "@open-pencil/dom-css/export"
import { exportDesignTokens } from "@open-pencil/core/io/formats/design-tokens"
import { headlessRenderNodes } from "@open-pencil/core/io/formats/raster"
import { renderNodesToSVG } from "@open-pencil/core/io/formats/svg"
import { compile } from "tailwindcss"
import theme from "tailwindcss/theme.css?raw"
import utilities from "tailwindcss/utilities.css?raw"
import preflight from "tailwindcss/preflight.css?raw"
import type { SceneGraph } from "@open-pencil/scene-graph"
import type {
  BaselineFile,
  BaselineResult,
  Dependency,
  Diagnostic
} from "../../../../src/shared/design-codegen"
import type { CanvasCodegenRequest } from "../../../../src/shared/design-canvas-codegen-ipc"
import { validateCodegenPaths } from "../../../../src/shared/design-codegen-paths"
import { collectCodegenNodes, type projectCodegenGraph } from "./project-context"
import { needsGradientRaster, projectGradientRaster } from "./gradient-paints"
import { ExportAssets, rewriteCodegenSource, rewriteMarkup } from "./source-assets"

export async function renderCodegenPng(graph: SceneGraph, pageId: string, roots: string[]) {
  const scale = Math.min(
    1,
    1400 /
      Math.max(
        ...roots.map((id) => {
          const node = graph.getNode(id)!
          return Math.max(node.width, node.height)
        }),
        1
      )
  )
  return headlessRenderNodes(graph, pageId, roots, { format: "PNG", scale })
}

const vectorTypes = new Set(["VECTOR", "BOOLEAN_OPERATION", "STAR", "POLYGON"])
const base64 = (bytes: Uint8Array) => {
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += 0x4000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x4000)))
  }
  return btoa(chunks.join(""))
}

export async function exportCodegenBaseline(
  input: CanvasCodegenRequest,
  projection: ReturnType<typeof projectCodegenGraph>,
  assets: ExportAssets
): Promise<BaselineResult> {
  const { source, framework = "html", styling = "css" } = input
  const graph = projection.renderGraph
  const diagnostics: Diagnostic[] = [...projection.diagnostics]
  const files: BaselineFile[] = []
  const entries: string[] = []
  const deps = new Map<string, Dependency>()
  const inlineVector = new Map<string, string>()
  const referencedPaths = new Set<string>()
  const emit = (
    path: string,
    text: string,
    rootNodeIds?: string[],
    elementNodeIds?: Array<string | null>
  ) => files.push({ path, rootNodeIds, elementNodeIds, content: { type: "text", text } })

  for (const node of collectCodegenNodes(graph, source.nodeIds)) {
    if (!node.visible || !graph.getNode(node.id)) continue
    const complex =
      (node.blendMode !== "NORMAL" && node.blendMode !== "PASS_THROUGH") ||
      node.childIds.some((id) => graph.getNode(id)?.isMask)
    if (!complex && !vectorTypes.has(node.type)) {
      await projectGradientRaster(graph, node, assets, diagnostics)
      continue
    }
    if (!complex && !needsGradientRaster(node)) {
      let warning = false
      const svg = renderNodesToSVG(graph, source.pageId, [node.id], {
        onWarning: () => {
          warning = true
        }
      })
      if (svg && !warning) {
        try {
          const bytes = new TextEncoder().encode(svg)
          await assets.add(bytes, "image/svg+xml")
          inlineVector.set(node.id, "data:image/svg+xml;base64," + base64(bytes))
          continue
        } catch {
          // Rasterize SVG features that cannot be safely delivered as an asset.
        }
      }
    }
    try {
      const png = await renderCodegenPng(graph, source.pageId, [node.id])
      if (!png) throw new Error("No raster output")
      const ref = await assets.add(png, "image/png")
      graph.images.set(ref.sha256, png)
      graph.nodes.set(node.id, {
        ...node,
        type: "RECTANGLE",
        childIds: [],
        effects: [],
        strokes: [],
        fills: [
          {
            type: "IMAGE",
            imageHash: ref.sha256,
            color: { r: 0, g: 0, b: 0, a: 1 },
            opacity: 1,
            visible: true,
            imageScaleMode: "FILL"
          }
        ]
      })
      diagnostics.push({
        code: "VECTOR_RASTERIZED",
        nodeId: node.id,
        severity: "warning",
        message: needsGradientRaster(node) ? "Rendered vector gradient as PNG to preserve its paint" : "Rendered complex layer as PNG"
      })
    } catch {
      diagnostics.push({
        code: "VECTOR_EXPORT_FAILED",
        nodeId: node.id,
        severity: "warning",
        message: "Could not render complex layer"
      })
    }
  }

  const options = {
    styling,
    vectorElement: (_graph: SceneGraph, node: { id: string }): DesignElement | null => {
      const src = inlineVector.get(node.id)
      return src ? { type: "element", tagName: "img", attrs: { src, alt: "" }, children: [] } : null
    }
  }

  const tokenFormat = input.tokenFormat ?? styling
  if (tokenFormat === "dtcg") {
    const result = exportDesignTokens(projection.filteredTokens)
    for (const file of result.files) emit(file.path, JSON.stringify(file.content, null, 2) + "\n")
    for (const issue of result.issues)
      diagnostics.push({
        code: "TOKEN_EXPORT_WARNING",
        severity: "warning",
        message: "Token export: " + issue.kind
      })
  }
  const tokenResult = await tokenStylesheet(projection.filteredTokens, {
    format: tokenFormat === "dtcg" ? styling : tokenFormat,
    include: (variable) => projection.filteredTokens.variables.has(variable.id)
  })
  const tokenCss = tokenResult.css
  if (tokenCss && framework !== "html") emit("tokens.css", tokenCss)
  for (const issue of tokenResult.issues)
    diagnostics.push({
      code: "TOKEN_EXPORT_WARNING",
      severity: "warning",
      message: issue.message
    })
  if (styling === "tailwind" && framework !== "html")
    deps.set("tailwindcss", {
      name: "tailwindcss",
      versionRange: "^4.0.0",
      kind: "build"
    })

  if (framework === "html") {
    const markup = await layerMarkup(graph, source.nodeIds, options)
    const names = new Map<string, string>()
    for (const file of markup.images) {
      const ref = await assets.add(
        typeof file.content === "string" ? new TextEncoder().encode(file.content) : file.content
      )
      names.set(file.path, ref.suggestedPath!)
      referencedPaths.add(ref.suggestedPath!)
    }
    const html = await rewriteMarkup(markup.html, async (url) => {
      const path = names.get(url) ?? (await assets.unpack(url))
      if (path) referencedPaths.add(path)
      return path && "./" + path
    })
    let css = markup.css + "\n" + tokenCss
    if (styling === "tailwind" || tokenFormat === "tailwind") {
      const contents: Record<string, string> = { theme, preflight, utilities }
      const result = await compile(
        '@import "theme"; @import "preflight"; @import "utilities";\n' + css,
        {
          loadStylesheet: async (name, base) => {
            if (!Object.hasOwn(contents, name)) throw new Error("Unavailable offline stylesheet")
            return { path: name, base, content: contents[name] }
          }
        }
      )
      css = result.build(html.classes)
    }
    emit(
      "index.html",
      '<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<title>Canvas export</title><link rel="stylesheet" href="./styles.css"></head><body>\n' +
        html.text +
        "\n</body></html>\n",
      source.nodeIds,
      [null, null, null, null, null, null, null, ...markup.layerIds]
    )
    emit("styles.css", await rewriteCodegenSource("styles.css", css, assets, deps), source.nodeIds)
    entries.push("index.html")
  } else {
    deps.set(framework, { name: framework, kind: "runtime" })
    const groups = await layerComponents(graph, source.nodeIds, framework, options)
    for (const [index, group] of groups.entries()) {
      const prefix = groups.length === 1 ? "" : `layer-${index + 1}/`
      const extension = framework === "react" ? "tsx" : "vue"
      const entry = `${group.name}.${extension}`
      if (
        !group.files.some(
          (file) => file.path === entry && /\bexport\b|<template\b/.test(file.content)
        )
      ) {
        throw new Error("OpenPencil component entry is missing")
      }
      entries.push(prefix + entry)
      for (const file of group.files) {
        const path = prefix + file.path
        let text = await rewriteCodegenSource(path, file.content, assets, deps)
        if (tokenCss && file.path === entry) {
          const tokenPath = prefix ? "../tokens.css" : "./tokens.css"
          text =
            framework === "react"
              ? `import "${tokenPath}"\n${text}`
              : text + `\n<style src="${tokenPath}"></style>\n`
        }
        emit(path, text, [group.layerId], file.layerIds)
      }
    }
  }
  for (const { ref } of assets.files.values()) {
    const path = ref.suggestedPath!
    if (
      referencedPaths.has(path) ||
      files.some((file) => file.content.type === "text" && file.content.text.includes(path))
    ) {
      files.push({ path, content: { type: "asset", assetId: ref.assetId } })
    }
  }
  if (!entries.length) throw new Error("No visible code generation entry")
  validateCodegenPaths(files.map((file) => file.path))
  return {
    source,
    framework,
    styling,
    entryPaths: entries,
    files,
    dependencies: [...deps.values()],
    assets: files.flatMap((file) =>
      file.content.type === "asset" ? [assets.files.get(file.content.assetId)!.ref] : []
    ),
    diagnostics
  }
}
