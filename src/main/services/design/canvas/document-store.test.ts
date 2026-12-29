import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { CanvasDocumentStore, canvasHash, parseCanvasScene } from "./document-store"
import { EMPTY_CANVAS_SCENE } from "./document-service"

describe("canvas file store", () => {
  let workspace: string
  const files = new CanvasDocumentStore()
  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "cmb-canvas-store-"))
  })
  afterEach(async () => {
    await rm(workspace, { force: true, recursive: true })
  })

  it("persists and reopens a UTF-8 revision above 32 MiB and bounds larger inputs", async () => {
    const scene = { ...EMPTY_CANVAS_SCENE, graph: { content: "画".repeat(11 * 1024 * 1024) } }
    const { sha256 } = await files.publish(workspace, "ds_large", 0, parseCanvasScene(JSON.stringify(scene)))
    const saved = await files.read(workspace, "ds_large", 0, sha256)
    expect((saved.scene.graph.content as string).length).toEqual(scene.graph.content.length)
    expect(() => parseCanvasScene("画".repeat(22 * 1024 * 1024))).toThrow("大小限制")
  }, 15_000)

  it("externalizes image bytes, recreates the scene and detects a damaged revision", async () => {
    const png = [137, 80, 78, 71, 13, 10, 26, 10]
    const scene = {
      ...EMPTY_CANVAS_SCENE,
      graph: {
        images: {
          $canvasType: "map",
          entries: [["sdk-image", { $canvasType: "bytes", entries: png }]]
        }
      }
    }
    const { sha256 } = await files.publish(workspace, "ds_store", 0, scene)
    const root = await files.root(workspace, "ds_store")
    const doc = await files.read(workspace, "ds_store", 0, sha256)
    const hash = canvasHash(Uint8Array.from(png))
    expect(doc.assets["sdk-image"]).toEqual({ sha256: hash, ext: "png", bytes: png.length })
    expect(JSON.stringify(doc.scene.graph.images)).toBe('{"$canvasType":"map","entries":[]}')
    expect(await readFile(join(root, "assets", hash + ".png"))).toEqual(Buffer.from(png))
    const hydrated = await files.hydrate(workspace, doc)
    expect(hydrated.scene.graph.images).toEqual({ $canvasType: "map", entries: [] })
    expect([...Object.entries(hydrated.images)[0][1]]).toEqual(png)
    await files.project(workspace, "ds_store", 0, sha256)
    expect((await lstat(join(root, "canvas.json"))).isFile()).toBe(true)
    await writeFile(join(root, "revisions", "0.json"), "{}")
    await expect(files.read(workspace, "ds_store", 0, sha256)).rejects.toThrow("校验失败")
  })

  it("persists gradient stops, matrix and page bounds without changing revision hashes", async () => {
    const paints = [{
      type: "GRADIENT_LINEAR", opacity: 0.8, visible: true,
      color: { r: 1, g: 0, b: 0, a: 1 },
      gradientTransform: { m00: 1.5, m01: 0.3, m02: -0.2, m10: 0, m11: 1, m12: 0 },
      gradientStops: [
        { position: 0.5, color: { r: 1, g: 0, b: 0, a: 0.45 } },
        { position: 0.5, color: { r: 0, g: 0, b: 1, a: 1 } }
      ]
    }]
    const scene = {
      ...EMPTY_CANVAS_SCENE,
      graph: { ...EMPTY_CANVAS_SCENE.graph, nodes: { $canvasType: "map", entries: [
        ["page", { type: "CANVAS", fills: paints, pluginData: [
          { pluginId: "cmb-design-canvas", key: "page-gradient-rect", value: '{"x":10,"y":20,"width":200,"height":100}' }
        ] }]
      ] } }
    }
    const { sha256 } = await files.publish(workspace, "ds_grad", 1, scene)
    const revision = await files.read(workspace, "ds_grad", 1, sha256)
    expect(revision.scene.graph.nodes).toEqual(scene.graph.nodes)
    expect(revision.scene.revision).toBe(1)
  })

  it("rejects unsafe session IDs and refuses to follow a workspace sidecar symlink", async () => {
    await expect(files.root(workspace, "ds_../escape", true)).rejects.toThrow("ID 无效")
    const elsewhere = await mkdtemp(join(tmpdir(), "cmb-canvas-link-"))
    try {
      await symlink(
        elsewhere,
        join(workspace, ".cmb-design"),
        process.platform === "win32" ? "junction" : "dir"
      )
      await expect(files.publish(workspace, "ds_unsafe", 0, EMPTY_CANVAS_SCENE)).rejects.toThrow(
        "符号链接"
      )
    } finally {
      await rm(elsewhere, { force: true, recursive: true })
    }
  })
})
