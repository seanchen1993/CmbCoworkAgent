import { createRenderer, nextTick } from "../../apps/design-canvas/node_modules/vue/dist/vue.cjs.js"
import { getPageBackgrounds } from "../../apps/design-canvas/node_modules/@open-pencil/core/dist/figma-api/index.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PaintEditor } from "../../apps/design-canvas/src/components/PaintEditor"
import { createOpenPencilAdapter } from "../../apps/design-canvas/src/openpencil-adapter"

vi.mock("../../apps/design-canvas/src/offline-fonts", () => ({
  diagnoseFonts: async () => [],
  prepareOfflineFonts: async () => []
}))

type Element = {
  tag: string
  text: string
  parent?: Element
  children: Element[]
  props: Record<string, unknown>
}

const createElement = (tag: string, text = ""): Element => ({ tag, text, children: [], props: {} })
const unlink = (element: Element) => {
  if (!element.parent) return
  const siblings = element.parent.children
  siblings.splice(siblings.indexOf(element), 1)
  element.parent = undefined
}
const ui = createRenderer<Element, Element>({
  createElement,
  createText: (value) => createElement("#text", value),
  createComment: (value) => createElement("#comment", value),
  insert(element, parent, anchor) {
    unlink(element)
    element.parent = parent
    parent.children.splice(
      anchor ? parent.children.indexOf(anchor) : parent.children.length,
      0,
      element
    )
  },
  remove: unlink,
  setText(element, value) {
    element.text = value
  },
  setElementText(element, value) {
    element.text = value
    element.children.length = 0
  },
  parentNode: (element) => element.parent ?? null,
  nextSibling(element) {
    const siblings = element.parent?.children
    return siblings?.[siblings.indexOf(element) + 1] ?? null
  },
  patchProp(element, key, _previous, value) {
    element.props[key] = value
  }
})
const all = (root: Element, tag: string): Element[] => [
  ...(root.tag === tag ? [root] : []),
  ...root.children.flatMap((child) => all(child, tag))
]
const fire = (element: Element, event: string, target?: object) =>
  (element.props[event] as (event: { target?: object }) => void)({ target })

describe("gradient property controls", () => {
  let adapter: ReturnType<typeof createOpenPencilAdapter>
  beforeEach(() => {
    vi.stubGlobal("cancelAnimationFrame", vi.fn())
    adapter = createOpenPencilAdapter()
  })
  afterEach(() => {
    adapter.dispose()
    vi.unstubAllGlobals()
  })

  it("adds a gradient beside an image and clears handles when switching to the Hand tool", async () => {
    const { editor } = adapter
    const node = editor.graph.createNode("RECTANGLE", editor.state.currentPageId, {
      width: 120,
      height: 55,
      fills: [
        {
          type: "IMAGE",
          opacity: 1,
          visible: true,
          color: { r: 1, g: 1, b: 1, a: 1 },
          imageHash: "asset"
        }
      ]
    })
    editor.select([node.id])
    const root = createElement("root")
    const app = ui.createApp(PaintEditor, { adapter, node, target: "fills" })
    app.mount(root)
    try {
      fire(all(root, "button").find((button) => button.text === "添加绘制")!, "onClick")
      await nextTick()
      fire(all(root, "select")[1], "onChange", { value: "GRADIENT_LINEAR" })
      await nextTick()
      expect(editor.graph.getNode(node.id)?.fills.map((fill) => fill.type)).toEqual([
        "IMAGE",
        "GRADIENT_LINEAR"
      ])
      fire(all(root, "button").find((button) => button.text === "添加色标")!, "onClick")
      await nextTick()
      expect(editor.graph.getNode(node.id)?.fills[1].gradientStops).toHaveLength(3)
      fire(all(root, "button").find((button) => button.text === "在画布上编辑")!, "onClick")
      expect(editor.state.gradientEdit).toMatchObject({ nodeId: node.id, paint: "fills", index: 1 })
      editor.setTool("HAND")
      expect(editor.state.gradientEdit).toBeNull()
      adapter.history("undo")
      expect(editor.graph.getNode(node.id)?.fills[1].gradientStops).toHaveLength(2)
    } finally {
      app.unmount()
    }
  })

  it("writes page gradients with a persistent rectangle in one undo step", async () => {
    const { editor } = adapter
    const page = editor.graph.getNode(editor.state.currentPageId)!
    const root = createElement("root")
    const app = ui.createApp(PaintEditor, { adapter, node: page, target: "page_background" })
    app.mount(root)
    try {
      fire(all(root, "select")[1], "onChange", { value: "GRADIENT_RADIAL" })
      await nextTick()
      const saved = editor.graph.getNode(page.id)!
      expect(getPageBackgrounds(saved)[0].type).toBe("GRADIENT_RADIAL")
      expect(saved.pluginData).toContainEqual(
        expect.objectContaining({ key: "page-gradient-rect" })
      )
      adapter.history("undo")
      expect(getPageBackgrounds(editor.graph.getNode(page.id)!)[0].type).toBe("SOLID")
    } finally {
      app.unmount()
    }
  })
})
