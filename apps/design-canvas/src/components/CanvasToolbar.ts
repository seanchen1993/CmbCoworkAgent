import { defineComponent, h, onMounted, onScopeDispose, ref, type PropType } from "vue"
import type { Tool } from "@open-pencil/core"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import type { Sidebar, SidebarState } from "../sidebar-preferences"

const tools: Array<{ id: Tool; label: string }> = [
  { id: "FRAME", label: "画板" },
  { id: "RECTANGLE", label: "矩形" },
  { id: "ELLIPSE", label: "椭圆" },
  { id: "LINE", label: "直线" },
  { id: "TEXT", label: "文字" }
]

const toolProps = {
  adapter: {
    type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>,
    required: true
  },
  chooseTool: { type: Function as PropType<(id: Tool) => void>, required: true }
} as const

export const CanvasToolbar = defineComponent({
  props: {
    ...toolProps,
    sidebars: { type: Object as PropType<SidebarState>, required: true },
    toggleSidebar: { type: Function as PropType<(side: Sidebar, button: HTMLButtonElement) => void>, required: true }
  },
  setup(props) {
    const { adapter, chooseTool } = props
    const { editor, ui } = adapter
    function sidebarToggle(side: Sidebar, name: string) {
      const collapsed = props.sidebars[side]
      const label = (collapsed ? "展开" : "折叠") + name
      return h("button", {
        class: "editor-sidebar-toggle",
        type: "button",
        title: label,
        "aria-label": label,
        "aria-controls": `canvas-${side}-panel`,
        "aria-expanded": !collapsed,
        onClick: (event: MouseEvent) => props.toggleSidebar(side, event.currentTarget as HTMLButtonElement)
      }, [
        h("svg", {
          "aria-hidden": "true", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
          "stroke-width": "1.65", "stroke-linecap": "round", "stroke-linejoin": "round"
        }, [
          h("g", { transform: side === "properties" ? "translate(24 0) scale(-1 1)" : undefined }, [
            h("rect", { x: 3, y: 5, width: 18, height: 14, rx: 2 }),
            h("path", { d: collapsed ? "M9 5v14m4-10 3 3-3 3" : "M9 5v14m7-10-3 3 3 3" })
          ])
        ])
      ])
    }
    return () =>
      h("div", { class: "editor-toolbar", role: "toolbar", "aria-label": "画布工具" }, [
        sidebarToggle("layers", "页面和图层"),
        h("div", { class: "editor-toolbar-tools" }, [
          h(
            "div",
            { class: "toolbar-group", role: "group", "aria-label": "绘制工具" },
            tools.map(({ id, label }) =>
              h(
                "button",
                {
                  type: "button",
                  "data-tool": id,
                  "aria-pressed": editor.state.activeTool === id,
                  disabled: ui.saving || ui.readOnly,
                  onClick: () => chooseTool(id)
                },
                label
              )
            )
          ),
          h("span", { class: "toolbar-divider", "aria-hidden": "true" }),
          h("div", { class: "toolbar-group", role: "group", "aria-label": "缩放" }, [
            h(
              "button",
              {
                type: "button",
                onClick: () => editor.zoomToLevel(editor.state.zoom / 1.25),
                "aria-label": "缩小"
              },
              "−"
            ),
            h(
              "button",
              { type: "button", onClick: () => editor.zoomToFit(), title: "适应画布" },
              Math.round(editor.state.zoom * 100) + "%"
            ),
            h(
              "button",
              {
                type: "button",
                onClick: () => editor.zoomToLevel(editor.state.zoom * 1.25),
                "aria-label": "放大"
              },
              "+"
            )
          ]),
          h("span", { class: "toolbar-divider", "aria-hidden": "true" }),
          h("div", { class: "toolbar-group", role: "group", "aria-label": "编辑历史" }, [
            h(
              "button",
              {
                type: "button",
                disabled: ui.saving || ui.readOnly || !ui.canUndo,
                onClick: () => adapter.history("undo")
              },
              "撤销"
            ),
            h(
              "button",
              {
                type: "button",
                disabled: ui.saving || ui.readOnly || !ui.canRedo,
                onClick: () => adapter.history("redo")
              },
              "重做"
            )
          ]),
          ui.saving ? h("span", { role: "status" }, "保存中…") : null,
          ui.message
            ? h("span", { class: "editor-message", role: "status", title: ui.message }, ui.message)
            : null,
          ui.fontNotice.length
            ? h("div", { class: "editor-font-notice" }, [
                h("span", {
                  role: "status",
                  title: ui.fontNotice.join("、")
                }, "缺少字体，已使用替代字体：" + ui.fontNotice.join("、")),
                h("button", {
                  type: "button",
                  "aria-label": "关闭字体提示",
                  onClick: () => adapter.dismissFontNotice()
                }, "×")
              ])
            : null
        ]),
        sidebarToggle("properties", "属性")
      ])
  }
})

const navigationTools = [
  { id: "SELECT", label: "移动", key: "V", path: "M5 3l13 10-6.2.9 2.8 5.4-2.8 1.4-2.7-5.5L5 19z" },
  { id: "HAND", label: "抓手", key: "H", path: "M7.1 12.7V6.3a1.3 1.3 0 0 1 2.6 0v4-6a1.3 1.3 0 0 1 2.6 0v6-5a1.3 1.3 0 0 1 2.6 0v5.4-2.8a1.3 1.3 0 0 1 2.6 0v6.6a5.5 5.5 0 0 1-5.5 5.5h-.7a5.5 5.5 0 0 1-4.5-2.3l-2.9-4a1.5 1.5 0 0 1 2.3-1.9l.9.9z" }
] as const

export const CanvasToolDock = defineComponent({
  props: toolProps,
  setup({ adapter, chooseTool }) {
    const { editor } = adapter
    const dock = ref<HTMLElement | null>(null)
    let observer: ResizeObserver | undefined
    let originalBottom: number | undefined
    onMounted(() => {
      const element = dock.value
      const stage = element?.parentElement
      if (!element || !stage) return
      originalBottom = editor.getViewportChrome().bottom
      const report = () => {
        const bottom = Math.ceil(stage.getBoundingClientRect().bottom - element.getBoundingClientRect().top)
        if (bottom > 0) editor.setViewportChrome({ ...editor.getViewportChrome(), bottom })
      }
      report()
      observer = new ResizeObserver(report)
      observer.observe(element)
      observer.observe(stage)
    })
    onScopeDispose(() => {
      observer?.disconnect()
      if (originalBottom !== undefined)
        editor.setViewportChrome({ ...editor.getViewportChrome(), bottom: originalBottom })
    })
    return () => h("div", { ref: dock, class: "canvas-tool-dock", role: "toolbar", "aria-label": "移动与抓手" },
      navigationTools.map(({ id, label, key, path }) =>
        h("button", {
          key: id,
          class: "canvas-dock-tool",
          type: "button",
          "data-tool": id,
          "aria-label": label,
          "aria-keyshortcuts": key,
          "aria-pressed": editor.state.activeTool === id,
          onClick: () => chooseTool(id)
        }, [
          h("svg", {
            "aria-hidden": "true", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
            "stroke-width": 1.65, "stroke-linecap": "round", "stroke-linejoin": "round"
          }, [h("path", { d: path })]),
          h("span", { class: "canvas-dock-tooltip", "aria-hidden": "true" }, `${label} (${key})`)
        ])
      )
    )
  }
})
