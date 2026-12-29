import { describe, expect, it } from "vitest"
import { restoreCanvasLayers, shareCanvasLayers } from "./design-canvas-scene"

const layer = (index: number, type = "TEXT"): [string, Record<string, unknown>] => {
  const id = "dom_node_" + index
  return [
    id,
    {
      id,
      type,
      name: "标题",
      parentId: "root" + index,
      childIds: [],
      text: "第 " + index + " 页",
      x: index * 100,
      y: 40,
      visible: true,
      pluginData: [{ key: "target", value: "b" + index }],
      fills: [{ type: "SOLID", color: { r: 0, g: 0, b: 1, a: 1 }, opacity: 1 }],
      fontFamily: "Noto Sans SC",
      fontSize: 16,
      fontWeight: 500,
      lineHeight: 24,
      description: "layout data".repeat(100)
    }
  ]
}

describe("shared web layers", () => {
  it("stores common properties once and keeps state-specific placement, text and links independent", () => {
    const entries = Array.from({ length: 100 }, (_, i) => layer(i))
    const packed = shareCanvasLayers(entries)
    expect(JSON.stringify(packed).length).toBeLessThan(JSON.stringify(entries).length / 3)
    expect(packed[98][1]).toMatchObject({
      $canvasBase: "dom_node_0",
      x: 9800,
      text: "第 98 页",
      parentId: "root98",
      pluginData: [{ key: "target", value: "b98" }]
    })
    const unpacked = restoreCanvasLayers(JSON.parse(JSON.stringify(packed)))
    expect(unpacked).toEqual(entries)
    expect(unpacked[0][1].fills).not.toBe(unpacked[1][1].fills)
    unpacked[1][1].fontSize = 22
    const saved = shareCanvasLayers(unpacked)
    expect(saved[1][1].$canvasBase).toBeUndefined()
    expect(restoreCanvasLayers(saved)).toEqual(unpacked)
  })

  it("never shares templates across node types or different styles", () => {
    const different = layer(3)
    different[1].fontWeight = 700
    const entries = [layer(0), layer(1, "FRAME"), layer(2, "RECTANGLE"), different]
    expect(shareCanvasLayers(entries)).toEqual(entries)
    expect(restoreCanvasLayers(entries)).toBe(entries)
  })

  it("rejects invalid, recursive and oversized references before expanding them", () => {
    const entries = shareCanvasLayers([layer(0), layer(1), layer(2)])
    entries[2][1].$canvasBase = "dom_node_1"
    expect(() => restoreCanvasLayers(entries)).toThrow("引用无效")
    entries[2][1].$canvasBase = "missing"
    expect(() => restoreCanvasLayers(entries)).toThrow("引用无效")
    entries[2][1].$canvasBase = "dom_node_0"
    entries[0][1].description = "x".repeat(300_000)
    expect(() => restoreCanvasLayers(entries)).toThrow("展开后超出限制")
  })
})
