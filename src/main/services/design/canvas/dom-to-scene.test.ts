import { existsSync } from "node:fs"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { CanvasBounds, SerializedCanvasScene } from "../../../../shared/design-canvas"
import { canvasCaptureFetch, publicCaptureMessage, validateCanvasWebUrl } from "./dom-origin"
import { compileDomToScene, DOM_SCENE_LIMITS, mergeCanvasRoots, mergeDomArtboard, type DomSceneEngine } from "./dom-to-scene"

function stubEngine() {
  const nodes = new Map<string, CanvasBounds>()
  const update = vi.fn((id: string, props: Partial<CanvasBounds>) => {
    nodes.set(id, { ...nodes.get(id)!, ...props })
  })
  const engine: DomSceneEngine = {
    create: () => ({
      pageId: "page",
      create: (_type, _parent, props) => {
        const id = "node" + nodes.size
        nodes.set(id, props as unknown as CanvasBounds)
        return id
      },
      update,
      get: (id) => nodes.get(id)!,
      snapshotLayout: (id) => [...nodes].filter(([key]) => key >= id).map(([id, bounds]) => ({ id, bounds, fields: { ...bounds } })),
      layout: (id) => nodes.set(id, { ...nodes.get(id)!, width: 1 }),
      image: vi.fn(),
      svg: vi.fn(),
      serialize: () => ({
        scene: {
          version: 1,
          pageId: "page",
          revision: 0,
          graph: {
            nodes: { $canvasType: "map", entries: [...nodes] },
            images: { $canvasType: "map", entries: [] }
          }
        },
        images: {}
      })
    }),
    validate: vi.fn(),
    occupied: () => []
  }
  return { engine, update }
}
const bounds = { x: 0, y: 0, width: 100, height: 100 }

describe("DOM scene compiler", () => {
  it("restores measured geometry when engine flex layout diverges", () => {
    const { engine, update } = stubEngine()
    const compiled = compileDomToScene(
      {
        title: "Page",
        bounds,
        children: [
          {
            kind: "box",
            name: "flex",
            bounds,
            style: {
              display: "flex",
              flexDirection: "row",
              justifyContent: "normal",
              alignItems: "normal"
            },
            children: [
              {
                kind: "text",
                name: "Text",
                text: "Text",
                bounds: { ...bounds, width: 20 },
                style: {}
              }
            ]
          }
        ]
      },
      {},
      engine
    )
    expect(update).toHaveBeenCalledWith(
      "node1",
      expect.objectContaining({ layoutMode: "NONE" })
    )
    expect(update).toHaveBeenCalledWith(
      "node2",
      expect.objectContaining({ layoutPositioning: "ABSOLUTE" })
    )
    expect(compiled.diagnostics).toEqual([
      expect.objectContaining({ code: "layout_fallback", nodeId: "node1" })
    ])
    expect(compiled.summary).toMatchObject({ editableTexts: 1, frames: 1, layoutFallbacks: 1 })
  })

  it("emits a single styled text layer in the nearest retained frame", () => {
    const { engine } = stubEngine()
    const compiled = compileDomToScene({ title: "Page", bounds, children: [{
      kind: "box", name: "nav", tag: "nav", bounds: { ...bounds, x: 10, y: 10 }, style: {}, children: [{
        kind: "box", name: "div", tag: "div", bounds: { ...bounds, x: 20, y: 20 }, style: { display: "block" }, children: [
          { kind: "text", name: "订单", text: "订单 ", bounds: { x: 25, y: 30, width: 32, height: 16 }, style: {} },
          { kind: "text", name: "🌍", text: "🌍", bounds: { x: 57, y: 30, width: 16, height: 16 }, style: { fontWeight: "700" } }
        ]
      }]
    }] }, {}, engine)
    expect(compiled.scene.graph.nodes).toMatchObject({ entries: [
      ["node0", expect.any(Object)], ["node1", expect.objectContaining({ name: "主导航" })],
      ["node2", expect.objectContaining({ text: "订单 🌍", x: 15, y: 20, width: 48, height: 16, textAutoResize: "NONE",
        styleRuns: [{ start: 3, length: 2, style: { fontWeight: 700 } }] })]
    ] })
    expect(compiled.summary).toMatchObject({ editableTexts: 1, collapsedWrappers: 1 })
  })

  it("rejects a snapshot over the node budget", () => {
    const { engine } = stubEngine()
    expect(() =>
      compileDomToScene(
        {
          title: "Page",
          bounds,
          children: Array.from({ length: DOM_SCENE_LIMITS.nodes + 1 }, () => ({
            kind: "box" as const,
            name: "box",
            bounds,
            style: {}
          }))
        },
        {},
        engine
      )
    ).toThrow("数量")
  })

  it("preserves the editable import when optional definitions exceed the scene budget", () => {
    const { engine } = stubEngine()
    engine.create = (title) => {
      const builder = stubEngine().engine.create(title)
      let installed = false
      return { ...builder, readTokenFields: () => [], installTokens: () => {
        installed = true
        return { variables: 1, variableBindings: 0 }
      }, serialize: () => installed ? { ...builder.serialize(), scene: {
        ...builder.serialize().scene,
        graph: { ...builder.serialize().scene.graph,
          nodes: { $canvasType: "map", entries: new Array(DOM_SCENE_LIMITS.sceneNodes + 1) }
        }
      } } : builder.serialize() }
    }
    const result = compileDomToScene({ title: "Page", bounds, children: [],
      customProperties: [{ name: "--color-card", value: "#aabbcc" }] }, {}, engine)
    expect(result.summary.variables).toBe(0)
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "dom_enrichment_budget" }))
  })

  it.skipIf(!existsSync(resolve("apps/design-canvas/node_modules/@open-pencil/scene-graph")))(
    "round-trips and lays out with the packaged OpenPencil engine",
    async () => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--import",
        "tsx",
        "apps/design-canvas/tests/dom-scene-engine.mts"
      ])
      expect(stdout).toContain("round-trip and Taffy geometry passed")
      expect(stdout).toContain("Grid spans, flex fill, crop, rotation and clipping passed")
      expect(stdout).toContain("component overrides, token bindings and pixel-exact render/merge passed")
    },
    15_000
  )
})

const encoded = <T>(entries: [string, T][] = []) => ({ $canvasType: "map", entries })

function importedDependencies(): SerializedCanvasScene {
  const layer = (id: string, type: string, parentId: string | null, childIds: string[], fields = {}) =>
    [id, { ...bounds, id, type, parentId, childIds, ...fields }] as [string, Record<string, unknown>]
  return { version: 1, revision: 0, pageId: "page", graph: { rootId: "root", images: encoded(), nodes: encoded([
    layer("root", "FRAME", null, ["page", "hidden"]),
    layer("page", "CANVAS", "root", ["board"], { variableModes: { collection: "night" } }),
    layer("board", "FRAME", "page", ["instance"]),
    layer("hidden", "CANVAS", "root", ["master", "nested"], { internalOnly: true }),
    layer("master", "COMPONENT", "hidden", ["definition", "nested-instance"], { componentPropertyDefinitions: [
      { id: "label", type: "TEXT", defaultValue: "Default" }
    ] }),
    layer("definition", "TEXT", "master", [], { componentPropertyReferences: [{ propertyId: "label", field: "TEXT" }] }),
    layer("nested-instance", "INSTANCE", "master", [], { componentId: "nested" }),
    layer("nested", "COMPONENT", "hidden", []),
    layer("instance", "INSTANCE", "board", ["copy"], { componentId: "master", componentPropertyAssignments: { label: "Custom" },
      instanceOverrides: { self: encoded<unknown>([["variableModes/collection", "night"], ["componentPropertyAssignments/label", "Custom"]]),
        descendants: encoded([["copy", encoded<unknown>([["sourceNodeId", "definition"], ["boundVariables/fontSize", "alias"]])]]) } }),
    layer("copy", "TEXT", "instance", [], { componentId: "definition", sourceNodeId: "definition", text: "Custom", fontSize: 14,
      boundVariables: { fontSize: "alias", "fills/0/color": "broken" } })
  ]), variableCollections: encoded([["collection", { id: "collection", name: "Theme", defaultModeId: "day",
    modes: [{ modeId: "day", name: "Day" }, { modeId: "night", name: "Night" }], variableIds: ["size", "alias", "broken"] }]]),
  variables: encoded<unknown>([
    ["size", { id: "size", name: "Font size", type: "FLOAT", collectionId: "collection", valuesByMode: { day: 14, night: 16 } }],
    ["alias", { id: "alias", name: "Body", type: "FLOAT", collectionId: "collection", valuesByMode: { day: { aliasId: "size" } } }],
    ["broken", { id: "broken", name: "Missing", type: "COLOR", collectionId: "collection", valuesByMode: { day: { aliasId: "missing" } } }]
  ]) } }
}

describe("DOM artboard dependencies", () => {
  it("moves external and nested masters, instance references, variable modes and aliases without collisions", () => {
    const { engine } = stubEngine()
    const source = importedDependencies()
    const result = mergeDomArtboard(source, { scene: source, images: {}, diagnostics: [], artboardId: "board" }, "copy", engine)
    type Node = { id: string; type: string; parentId: string; childIds: string[]; componentId: string;
      sourceNodeId: string; variableModes: unknown; componentPropertyAssignments: unknown;
      componentPropertyDefinitions: { id: string }[]; instanceOverrides: { self: { entries: [string, unknown][] };
        descendants: { entries: [string, { entries: [string, unknown][] }][] } } }
    const nodes = new Map((result.scene.graph.nodes as ReturnType<typeof encoded<Node>>).entries)
    const artboard = nodes.get(result.artboardId)!
    const instance = nodes.get(artboard.childIds[0])!
    const master = nodes.get(instance.componentId)!
    const copy = nodes.get(instance.childIds[0])!
    const nested = nodes.get(nodes.get(master.childIds[1])!.componentId)!
    const property = master.componentPropertyDefinitions[0].id
    expect(master).toMatchObject({ type: "COMPONENT", parentId: "hidden" })
    expect(nested).toMatchObject({ type: "COMPONENT", parentId: "hidden" })
    expect(nested.id).not.toBe("nested")
    expect(property).not.toBe("label")
    expect(instance.componentPropertyAssignments).toEqual({ [property]: "Custom" })
    expect(copy.sourceNodeId).toBe(master.childIds[0])
    expect(copy.componentId).toBe(master.childIds[0])
    const { entries } = result.scene.graph.variables as ReturnType<typeof encoded<{ id: string; valuesByMode: Record<string, unknown> }>>
    const transferred = entries.filter(([id]) => id.startsWith("dom_copy_variable"))
    expect(transferred).toHaveLength(2)
    const [[size, values], [alias, aliasValue]] = transferred
    const night = Object.entries(values.valuesByMode).find(([, value]) => value === 16)![0]
    expect(Object.values(aliasValue.valuesByMode)).toEqual([{ aliasId: size }])
    expect(artboard.variableModes).toEqual({ dom_copy_collection_0: night })
    expect(copy).toMatchObject({ fontSize: 14, boundVariables: { fontSize: alias } })
    expect((copy as Node & { boundVariables: object }).boundVariables).not.toHaveProperty("fills/0/color")
    expect(instance.instanceOverrides.self.entries).toContainEqual(["variableModes/dom_copy_collection_0", night])
    expect(instance.instanceOverrides.descendants.entries).toEqual([[copy.id, encoded([
      ["sourceNodeId", master.childIds[0]], ["boundVariables/fontSize", alias]
    ])]])
    expect(mergeDomArtboard(source, { scene: source, images: {}, diagnostics: [], artboardId: "board" }, "copy", engine)).toEqual(result)
  })

  it("migrates valid variables and preserves the Pixso fallback on a partial page transfer", () => {
    const { engine } = stubEngine()
    engine.occupied = () => [bounds]
    const scene = importedDependencies()
    const merged = mergeCanvasRoots(scene, { scene, images: {}, diagnostics: [] }, "partial", engine)
    const layers = (merged.scene.graph.nodes as ReturnType<typeof encoded<Record<string, unknown>>>).entries
    const copy = layers.map(([, node]) => node).find(node => String(node.id).startsWith("pixso_partial_") && node.text === "Custom")
    expect(copy).toMatchObject({ fontSize: 14, boundVariables: { fontSize: "pixso_partial_variable_1" } })
    expect(copy?.boundVariables).not.toHaveProperty("fills/0/color")
    expect(layers.map(([, node]) => node).some(node => node.type === "INSTANCE" && String(node.id).startsWith("pixso_partial_"))).toBe(false)
    expect(merged.diagnostics).toContainEqual(expect.objectContaining({ code: "pixso-instance-dependency" }))

    const partial = { ...scene, graph: { ...scene.graph, variableCollections: encoded() } }
    const withoutCollection = mergeCanvasRoots(scene, { scene: partial, images: {}, diagnostics: [] }, "unbound", engine)
    const unboundLayers = (withoutCollection.scene.graph.nodes as ReturnType<typeof encoded<Record<string, unknown>>>).entries
    const unboundCopy = unboundLayers.map(([, node]) => node)
      .find(node => String(node.id).startsWith("pixso_unbound_") && node.text === "Custom")
    expect(unboundCopy).toMatchObject({ fontSize: 14, boundVariables: {} })
    expect(withoutCollection.scene.graph.variables).toEqual(scene.graph.variables)
  })
})

describe("canvas network URLs", () => {
  it("accepts an intranet URL and rejects credentials and other schemes", () => {
    expect(validateCanvasWebUrl("http://intranet:8080/a").origin).toBe("http://intranet:8080")
    expect(() => validateCanvasWebUrl("http://a:b@intranet/")).toThrow()
    expect(() => validateCanvasWebUrl("file:///tmp/page")).toThrow()
  })
  it("redacts URL credentials, query strings and fragments from diagnostics", () => {
    expect(publicCaptureMessage("fetch https://alice:pass@intranet/path?secret=token")).toBe(
      "fetch https://intranet/path"
    )
  })
  it("follows cross-origin redirects and validates every destination", async () => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://assets.test/image" } }))
      .mockResolvedValueOnce(new Response("image"))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://a:b@assets.test/image" } }))
    const checked = canvasCaptureFetch(fetch)
    await expect((await checked("http://intranet/image", {})).text()).resolves.toBe("image")
    expect(fetch).toHaveBeenNthCalledWith(2, "https://assets.test/image", { redirect: "manual" })
    await expect(checked("http://intranet/image", {})).rejects.toThrow("不含账号密码")
    expect(fetch).toHaveBeenCalledTimes(3)
  })
})
