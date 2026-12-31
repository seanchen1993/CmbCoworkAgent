import {
  createRenderer,
  h,
  nextTick,
  reactive
} from "../../apps/design-canvas/node_modules/vue/dist/vue.cjs.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CanvasToolbar } from "../../apps/design-canvas/src/components/CanvasToolbar"
import { LayersPanel } from "../../apps/design-canvas/src/components/LayersPanel"
import { PropertiesPanel } from "../../apps/design-canvas/src/components/PropertiesPanel"
import { createOpenPencilAdapter } from "../../apps/design-canvas/src/openpencil-adapter"
import {
  loadSidebarState,
  saveSidebarState,
  type Sidebar
} from "../../apps/design-canvas/src/sidebar-preferences"

vi.mock("../../apps/design-canvas/src/offline-fonts", () => ({
  diagnoseFonts: async () => [],
  loadOfflineFace: async () => [],
  prepareOfflineFonts: async () => []
}))

const storageKey = "design-canvas.sidebars.v1"

describe("canvas sidebar preferences", () => {
  it.each([
    [null, { layers: false, properties: false }],
    ["{", { layers: false, properties: false }],
    ['{"layers":true,"properties":"true"}', { layers: true, properties: false }],
    ['{"layers":1,"properties":true}', { layers: false, properties: true }],
    ['{"properties":true}', { layers: false, properties: true }]
  ])("loads independent boolean preferences from %s", (saved, expected) => {
    const getItem = vi.fn(() => saved)
    expect(loadSidebarState({ getItem })).toEqual(expected)
    expect(getItem).toHaveBeenCalledWith(storageKey)
  })

  it("saves both flags under the versioned key", () => {
    const setItem = vi.fn()
    saveSidebarState({ layers: false, properties: true }, { setItem })
    expect(setItem).toHaveBeenCalledWith(storageKey, '{"layers":false,"properties":true}')
  })

  it("recovers from denied storage access and writes", () => {
    const denied = () => {
      throw new DOMException("Storage denied", "SecurityError")
    }
    expect(loadSidebarState({ getItem: denied })).toEqual({ layers: false, properties: false })
    expect(() =>
      saveSidebarState({ layers: true, properties: false }, { setItem: denied })
    ).not.toThrow()
  })
})

class TestElement {
  parent?: TestElement
  children: TestElement[] = []
  props: Record<string, unknown> = {}
  clientTop = 0
  clientHeight = 100
  scrollTop = 0
  top = 0
  bottom = 28

  constructor(
    readonly tag: string,
    public text = ""
  ) {}

  querySelector(selector: string): TestElement | undefined {
    const id = /^\.layer-name\[data-layer-id="(.*?)"\]$/.exec(selector)?.[1]
    return find(this, (element) => element.props["data-layer-id"] === id && id !== undefined)
  }

  getBoundingClientRect() {
    return { top: this.top, bottom: this.bottom }
  }
}

function find(
  root: TestElement,
  predicate: (element: TestElement) => boolean
): TestElement | undefined {
  if (predicate(root)) return root
  for (const child of root.children) {
    const match = find(child, predicate)
    if (match) return match
  }
}

function unlink(element: TestElement) {
  const parent = element.parent
  if (!parent) return
  parent.children.splice(parent.children.indexOf(element), 1)
  element.parent = undefined
}

const renderer = createRenderer<TestElement, TestElement>({
  createElement: (tag) => new TestElement(tag),
  createText: (value) => new TestElement("#text", value),
  createComment: (value) => new TestElement("#comment", value),
  insert(element, parent, anchor) {
    unlink(element)
    parent.children.splice(
      anchor ? parent.children.indexOf(anchor) : parent.children.length,
      0,
      element
    )
    element.parent = parent
  },
  remove: unlink,
  setText: (element, value) => {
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
  patchProp: (element, key, _previous, value) => {
    element.props[key] = value
  }
})

function click(element: TestElement) {
  const onClick = element.props.onClick as (event: {
    currentTarget: TestElement
    stopPropagation(): void
  }) => void
  onClick({ currentTarget: element, stopPropagation: vi.fn() })
}

describe("canvas sidebar components", () => {
  let adapter: ReturnType<typeof createOpenPencilAdapter>
  let app: ReturnType<typeof renderer.createApp>
  let root: TestElement
  let sidebars: { layers: boolean; properties: boolean }

  const byProp = (key: string, value: unknown) => {
    const element = find(root, (candidate) => candidate.props[key] === value)
    expect(element, `${key}=${String(value)}`).toBeDefined()
    return element!
  }

  beforeEach(() => {
    vi.stubGlobal("cancelAnimationFrame", vi.fn())
    vi.stubGlobal("CSS", { escape: (id: string) => id })
    adapter = createOpenPencilAdapter()
    sidebars = reactive({ layers: false, properties: false })
    root = new TestElement("root")
    app = renderer.createApp({
      render: () =>
        h("div", [
          h(CanvasToolbar, {
            adapter,
            sidebars,
            chooseTool: vi.fn(),
            toggleSidebar: (side: Sidebar) => {
              sidebars[side] = !sidebars[side]
            }
          }),
          h(LayersPanel, { adapter, collapsed: sidebars.layers }),
          h(PropertiesPanel, { adapter, collapsed: sidebars.properties })
        ])
    })
    app.mount(root)
  })

  afterEach(() => {
    app.unmount()
    adapter.dispose()
    vi.unstubAllGlobals()
  })

  it("keeps independent disclosures and mounted panels during save and read-only mode", async () => {
    const layers = byProp("id", "canvas-layers-panel")
    const properties = byProp("id", "canvas-properties-panel")
    const left = byProp("aria-controls", "canvas-layers-panel")
    const right = byProp("aria-controls", "canvas-properties-panel")
    const checkToggle = (button: TestElement, label: string, expanded: boolean) => {
      expect(button.tag).toBe("button")
      expect(button.props).toMatchObject({
        type: "button",
        title: label,
        "aria-label": label,
        "aria-expanded": expanded
      })
      expect(button.props["aria-pressed"]).toBeUndefined()
      expect(button.props.disabled).toBeFalsy()
    }

    expect(layers.props.hidden).toBe(false)
    expect(properties.props.hidden).toBe(false)
    adapter.ui.saving = true
    await nextTick()
    checkToggle(left, "折叠页面和图层", true)
    click(left)
    await nextTick()
    expect(layers.props.hidden).toBe(true)
    expect(properties.props.hidden).toBe(false)
    checkToggle(left, "展开页面和图层", false)

    adapter.ui.saving = false
    adapter.ui.readOnly = true
    await nextTick()
    checkToggle(right, "折叠属性", true)
    click(right)
    await nextTick()
    expect(layers.props.hidden).toBe(true)
    expect(properties.props.hidden).toBe(true)
    checkToggle(right, "展开属性", false)

    click(left)
    await nextTick()
    expect(byProp("id", "canvas-layers-panel")).toBe(layers)
    expect(layers.props.hidden).toBe(false)
    expect(byProp("id", "canvas-properties-panel")).toBe(properties)
    expect(properties.props.hidden).toBe(true)
  })

  it("unfolds newly selected ancestors while hidden and scrolls only after reopening", async () => {
    const { editor } = adapter
    const frame = editor.graph.createNode("FRAME", editor.state.currentPageId)
    const node = editor.graph.createNode("RECTANGLE", frame.id)
    adapter.ui.version++
    await nextTick()
    click(byProp("class", "layer-caret"))
    sidebars.layers = true
    await nextTick()
    editor.select([node.id])
    await nextTick()
    const selected = byProp("data-layer-id", node.id)
    selected.top = 180
    selected.bottom = 208
    const panel = byProp("id", "canvas-layers-panel")
    expect(panel.scrollTop).toBe(0)
    expect(byProp("class", "layer-caret").props["aria-expanded"]).toBe(true)

    sidebars.layers = false
    await nextTick()
    await nextTick()
    expect(panel.scrollTop).toBe(108)
  })

  it("discards a deferred reveal when the selection or document changes again", async () => {
    const { editor } = adapter
    const node = editor.graph.createNode("RECTANGLE", editor.state.currentPageId)
    const panel = byProp("id", "canvas-layers-panel")
    for (const invalidate of [
      () => editor.select([]),
      () => {
        adapter.ui.documentVersion++
      }
    ]) {
      sidebars.layers = true
      editor.select([])
      await nextTick()
      editor.select([node.id])
      await nextTick()
      const selected = byProp("data-layer-id", node.id)
      selected.top = 180
      selected.bottom = 208
      invalidate()
      sidebars.layers = false
      await nextTick()
      await nextTick()
      expect(panel.scrollTop).toBe(0)
    }
  })
})
