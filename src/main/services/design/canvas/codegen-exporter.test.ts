import { parseCanvasPaint } from "../../../../shared/design-canvas-paint"
import { exportCodegenBaseline } from "../../../../../apps/design-canvas/src/codegen/export-baseline"
import type { Framework, Styling } from "../../../../shared/design-codegen"
import { expect, it } from "vitest"
import { SceneGraph } from "../../../../../apps/design-canvas/node_modules/@open-pencil/scene-graph/dist/index.js"
import { exportDesignTokens } from "../../../../../apps/design-canvas/node_modules/@open-pencil/core/dist/io/formats/design-tokens/index.js"
import { projectCodegenGraph } from "../../../../../apps/design-canvas/src/codegen/project-context"
import {
  ExportAssets,
  rewriteCodegenSource,
  rewriteMarkup
} from "../../../../../apps/design-canvas/src/codegen/source-assets"
import { loadSceneJson, exportSceneJson } from "../../../../../apps/design-canvas/src/scene-json"

it("excludes unrelated DTCG styles, variables, aliases, and modes before export", () => {
  const graph = new SceneGraph()
  const page = graph.addPage("Public")
  const other = graph.addPage("SENTINEL page")
  graph.createNode("RECTANGLE", other.id, { name: "SENTINEL layer" })
  const node = graph.createNode("RECTANGLE", page.id, {
    name: "Public",
    boundVariables: { width: "public" },
    variableModes: { collection: "contrast" }
  })
  graph.variableCollections.set("collection", {
    id: "collection",
    name: "Space",
    variableIds: ["public", "alias", "secret"],
    defaultModeId: "default",
    modes: [
      { modeId: "default", name: "Normal" },
      { modeId: "contrast", name: "Contrast" },
      { modeId: "secret", name: "SENTINEL mode" }
    ]
  })
  const add = (
    id: string,
    name: string,
    valuesByMode: { default: number | { aliasId: string }; contrast: number; secret: number }
  ) =>
    graph.variables.set(id, {
      id,
      name,
      valuesByMode,
      type: "FLOAT",
      collectionId: "collection",
      description: "",
      hiddenFromPublishing: false
    })
  add("alias", "base", { default: 10, contrast: 12, secret: 333 })
  add("public", "spacing", { default: { aliasId: "alias" }, contrast: 20, secret: 444 })
  add("secret", "SENTINEL variable", { default: 999, contrast: 888, secret: 777 })
  graph.createNode("TEXT", other.id, {
    name: "SENTINEL style",
    sharedStyleType: "TEXT",
    source: { id: "secret-style" } as never
  })
  const projected = projectCodegenGraph(graph, [node.id])
  expect([...projected.filteredTokens.variables.keys()]).toEqual(["public", "alias"])
  const output = JSON.stringify(exportDesignTokens(projected.filteredTokens))
  expect(output).toContain("spacing")
  expect(output).toContain("base")
  expect(output).not.toContain("SENTINEL")
  expect(output).not.toContain("secret")
  expect(output).not.toContain("333")
  expect(graph.variables.has("secret")).toBe(true)
})

it("restores binary images that would exceed the JSON scene cap", () => {
  const graph = new SceneGraph()
  const page = graph.addPage("Large image")
  const text = exportSceneJson(graph, page.id, 8)
  const image = new Uint8Array(9 * 1024 * 1024).fill(255)
  const loaded = loadSceneJson(text, new Map([["large", image]]))
  expect(text.length).toBeLessThan(100000)
  expect(loaded.graph.images.get("large")).toEqual(image)
  expect(image.length * 4).toBeGreaterThan(32 * 1024 * 1024)
}, 30_000)

it("keeps legacy inline images and rejects mixed or non-Uint8Array transport", () => {
  const graph = new SceneGraph()
  const page = graph.addPage("Legacy images")
  const scene = JSON.parse(exportSceneJson(graph, page.id, 0))
  scene.graph.images = {
    $canvasType: "map",
    entries: [["legacy", { $canvasType: "bytes", entries: [1, 2, 3] }]]
  }
  const json = JSON.stringify(scene)
  expect([...loadSceneJson(json).graph.images.get("legacy")!]).toEqual([1, 2, 3])
  expect(() => loadSceneJson(json, new Map([["external", new Uint8Array([4])]]))).toThrow(
    "Mixed scene image transports"
  )
  expect(() => loadSceneJson(exportSceneJson(graph, page.id, 0), new Map([
    ["invalid", new Uint16Array([1]) as unknown as Uint8Array]
  ]))).toThrow("Invalid canvas binary image")
})

it("extracts and deduplicates image URLs in TSX, CSS, Vue, and HTML", async () => {
  const url =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQImWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=="
  const assets = new ExportAssets()
  const dependencies = new Map()
  const tsx = await rewriteCodegenSource(
    "deep/Example.tsx",
    `import { Shader } from "shaders/react"; export const Example = () => <img src="${url}" />`,
    assets,
    dependencies
  )
  const css = await rewriteCodegenSource(
    "example.css",
    `div { background: url("${url}") }`,
    assets,
    dependencies
  )
  const vue = await rewriteCodegenSource(
    "Example.vue",
    `<template><img :src="'${url}'" /></template><style scoped>div {background: url(${url})}</style>`,
    assets,
    dependencies
  )
  const html = await rewriteMarkup(`<img src="${url}">`, (value) => assets.unpack(value))
  expect(
    [tsx, css, vue, html.text].every(
      (output) => output.includes("assets/") && !output.includes("data:image")
    )
  ).toBe(true)
  expect(tsx).toContain("../assets/")
  expect(dependencies).toHaveProperty("size", 1)
  expect(dependencies.get("shaders")?.kind).toBe("runtime")
  expect(assets.files.size).toBe(1)
  await expect(assets.unpack(url.replace("image/png", "image/jpeg"))).rejects.toThrow(/MIME/)
})

it.each<[Framework, Styling]>([
  ["react", "css"],
  ["vue", "tailwind"],
  ["html", "css"],
  ["html", "tailwind"]
])("exports %s with %s through the installed OpenPencil adapter", async (framework, styling) => {
  const graph = new SceneGraph()
  const page = graph.getPages()[0]
  const artboard = graph.createNode("FRAME", page.id, {
    name: "Export Fixture",
    width: 240,
    height: 160
  })
  graph.createNode("TEXT", artboard.id, {
    name: "Title",
    text: "离线设计",
    width: 120,
    height: 28
  })
  const result = await exportCodegenBaseline(
    {
      jobId: "fixture",
      source: {
        pageId: page.id,
        revision: 1,
        sessionId: "fixture",
        snapshotSha256: "fixture",
        nodeIds: [artboard.id]
      },
      sceneJson: "",
      images: {},
      framework,
      styling
    },
    projectCodegenGraph(graph, [artboard.id]),
    new ExportAssets()
  )
  expect(result.entryPaths).toHaveLength(1)
  const entry = result.files.find((file) => result.entryPaths.includes(file.path))
  expect(entry?.content.type === "text" && entry.content.text).toContain("离线设计")
  expect(entry?.rootNodeIds).toEqual([artboard.id])
  if (framework === "html") {
    expect(result.files.find((file) => file.path === "styles.css")?.content).toMatchObject({
      type: "text"
    })
  }
})


it("emits native text and border gradients without flattening the exported DOM", async () => {
  const graph = new SceneGraph()
  const page = graph.getPages()[0]
  const gradient = parseCanvasPaint({
    type: "GRADIENT_LINEAR", gradientTransform: { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 },
    gradientStops: [
      { position: 0, color: { r: 1, g: 0, b: 0, a: 0.5 } },
      { position: 1, color: { r: 0, g: 0, b: 1, a: 1 } }
    ]
  })
  const box = graph.createNode("FRAME", page.id, {
    name: "Gradient frame", width: 240, height: 100, fills: [gradient],
    strokes: [{ ...gradient, weight: 2, align: "INSIDE" }]
  })
  graph.createNode("TEXT", box.id, { text: "可编辑标签", fills: [gradient], width: 140, height: 30 })
  const nodeIds = [box.id]
  const result = await exportCodegenBaseline({
    jobId: "job_gradient", framework: "html", styling: "css", sceneJson: "", images: {},
    source: { sessionId: "ds_gradient", revision: 0, pageId: page.id, nodeIds, snapshotSha256: "fixture" }
  }, projectCodegenGraph(graph, nodeIds), new ExportAssets())
  const output = result.files.flatMap(file => file.content.type === "text" ? [file.content.text] : []).join("\n")
  expect(output).toContain("可编辑标签")
  expect(output).toMatch(/background-clip:\s*text/)
  expect(output).toMatch(/border-image:\s*linear-gradient/)
  expect(result.diagnostics.find(item => item.code === "GRADIENT_PAINT_RASTERIZED")).toBeUndefined()
})
