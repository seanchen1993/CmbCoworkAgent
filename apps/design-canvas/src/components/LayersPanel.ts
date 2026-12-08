import { defineComponent, h, ref, type PropType, type VNode } from "vue"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

export const LayersPanel = defineComponent({
  props: {
    adapter: {
      type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>,
      required: true
    }
  },
  setup({ adapter }) {
    const { editor, ui } = adapter
    const collapsed = ref(new Set<string>())
    const renaming = ref("")
    function layer(id: string, depth: number): VNode | null {
      const node = editor.graph.getNode(id)
      if (!node || depth > 128) return null
      const expanded = !collapsed.value.has(id)
      const selected = editor.state.selectedIds.has(id)
      const button = (label: string, symbol: string, click: () => void, disabled = false) =>
        h(
          "button",
          { type: "button", title: label, "aria-label": label, disabled, onClick: click },
          symbol
        )
      return h("li", { key: id }, [
        h(
          "div",
          {
            class: ["layer-row", selected && "layer-selected"],
            style: { paddingInlineStart: depth * 9 + "px" }
          },
          [
            node.childIds.length
              ? button(expanded ? "折叠图层" : "展开图层", expanded ? "▾" : "▸", () =>
                  expanded ? collapsed.value.delete(id) : collapsed.value.add(id)
                )
              : h("span", { class: "layer-indent" }),
            renaming.value === id
              ? h("input", {
                  "aria-label": "图层名称",
                  value: node.name,
                  autofocus: true,
                  onBlur: (event: FocusEvent) => {
                    renaming.value = ""
                    const name = (event.target as HTMLInputElement).value.trim()
                    if (name && name !== node.name)
                      adapter.mutate([{ type: "update_node", nodeId: id, properties: { name } }])
                  },
                  onKeydown: (event: KeyboardEvent) => {
                    if (event.key === "Enter") (event.target as HTMLInputElement).blur()
                    if (event.key === "Escape") {
                      ;(event.target as HTMLInputElement).value = node.name
                      ;(event.target as HTMLInputElement).blur()
                    }
                  }
                })
              : h(
                  "button",
                  {
                    type: "button",
                    class: "layer-name",
                    title: node.name,
                    "aria-pressed": selected,
                    onClick: (event: MouseEvent) => editor.select([id], event.shiftKey),
                    onDblclick: () => {
                      if (!ui.readOnly && !node.locked) renaming.value = id
                    }
                  },
                  node.name
                ),
            button(
              node.visible ? "隐藏图层" : "显示图层",
              node.visible ? "◉" : "○",
              () =>
                adapter.mutate([
                  { type: "update_node", nodeId: id, properties: { visible: !node.visible } }
                ]),
              ui.saving || ui.readOnly || node.locked
            ),
            button(
              node.locked ? "解锁图层" : "锁定图层",
              node.locked ? "▣" : "□",
              () =>
                adapter.mutate([
                  { type: "update_node", nodeId: id, properties: { locked: !node.locked } }
                ]),
              ui.saving || ui.readOnly
            ),
            selected
              ? button(
                  "删除图层",
                  "×",
                  () => adapter.mutate([{ type: "delete_node", nodeId: id }]),
                  ui.saving || ui.readOnly || node.locked
                )
              : null
          ]
        ),
        node.childIds.length && expanded
          ? h(
              "ul",
              node.childIds.map((child) => layer(child, depth + 1))
            )
          : null
      ])
    }
    return () => {
      void ui.version
      const pages = editor.getPages()
      const page = editor.graph.getNode(editor.state.currentPageId)
      return h("aside", { class: "editor-sidebar editor-layers", "aria-label": "图层树" }, [
        h("label", { class: "page-picker" }, [
          "页面",
          h(
            "select",
            {
              value: editor.state.currentPageId,
              disabled: ui.saving,
              onChange: (event: Event) => {
                void editor.switchPage((event.target as HTMLSelectElement).value)
              }
            },
            pages.map(({ id, name }) => h("option", { value: id }, name))
          )
        ]),
        h("h2", "图层"),
        page?.childIds.length
          ? h(
              "ul",
              page.childIds.map((id) => layer(id, 0))
            )
          : h("p", { class: "editor-empty" }, "绘制一个图层开始设计")
      ])
    }
  }
})
