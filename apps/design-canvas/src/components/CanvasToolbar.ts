import { defineComponent, h, type PropType } from "vue"
import type { Tool } from "@open-pencil/core"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

const tools: Array<{ id: Tool; label: string }> = [
  { id: "SELECT", label: "选择" },
  { id: "HAND", label: "抓手" },
  { id: "FRAME", label: "画板" },
  { id: "RECTANGLE", label: "矩形" },
  { id: "ELLIPSE", label: "椭圆" },
  { id: "LINE", label: "直线" },
  { id: "TEXT", label: "文字" }
]

export const CanvasToolbar = defineComponent({
  props: {
    adapter: {
      type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>,
      required: true
    }
  },
  setup({ adapter }) {
    const { editor, ui } = adapter
    return () =>
      h("div", { class: "editor-toolbar", role: "toolbar", "aria-label": "画布工具" }, [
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
                onClick: () => editor.setTool(id)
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
          : null
      ])
  }
})
