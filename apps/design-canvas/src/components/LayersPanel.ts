import type { SceneNode } from "@open-pencil/scene-graph"
import {
  defineComponent, h, nextTick, onScopeDispose, reactive, ref, watch, type PropType, type VNode
} from "vue"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { describeLayer, layerIcon } from "./layer-presentation"

function stopPropagation(event: Event) {
  event.stopPropagation()
}

export const LayersPanel = defineComponent({
  props: {
    adapter: {
      type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>,
      required: true
    },
    collapsed: Boolean
  },
  setup(props) {
    const { adapter } = props
    const { editor, ui } = adapter
    const panel = ref<HTMLElement | null>(null)
    const collapsed = reactive(new Map<string, Set<string>>())
    const renaming = ref("")
    let revealSequence = 0
    let pendingReveal: { sequence: number; pageId: string; layerId: string } | undefined

    function toggleCollapsed(id: string) {
      const pageId = editor.state.currentPageId
      const ids = collapsed.get(pageId)
      if (!ids) collapsed.set(pageId, new Set([id]))
      else if (ids.has(id)) ids.delete(id)
      else ids.add(id)
    }

    function layerButton(id: string) {
      return panel.value?.querySelector<HTMLButtonElement>(
        `.layer-name[data-layer-id="${CSS.escape(id)}"]`
      )
    }

    function revealSelection() {
      const reveal = pendingReveal
      if (!reveal || props.collapsed) return
      void nextTick(() => {
        const sidebar = panel.value
        if (props.collapsed || pendingReveal?.sequence !== reveal.sequence || !sidebar ||
            editor.state.currentPageId !== reveal.pageId || !editor.state.selectedIds.has(reveal.layerId)) return
        pendingReveal = undefined
        const button = layerButton(reveal.layerId)
        if (!button || !sidebar.clientHeight) return
        const top = sidebar.getBoundingClientRect().top + sidebar.clientTop
        const bottom = top + sidebar.clientHeight
        const rect = button.getBoundingClientRect()
        if (rect.top < top) sidebar.scrollTop += rect.top - top
        else if (rect.bottom > bottom) sidebar.scrollTop += rect.bottom - bottom
      })
    }

    watch(() => ui.documentVersion, () => {
      collapsed.clear()
      renaming.value = ""
      pendingReveal = undefined
    }, { flush: "sync" })
    watch(() => editor.state.currentPageId, () => {
      renaming.value = ""
      pendingReveal = undefined
    }, { flush: "sync" })
    watch(() => props.collapsed, (hidden) => {
      if (hidden) renaming.value = ""
      else revealSelection()
    })
    const listeners = [
      editor.onEditorEvent("graph:replaced", (graph) => {
        renaming.value = ""
        pendingReveal = undefined
        for (const [pageId, ids] of collapsed) {
          if (graph.getNode(pageId)?.type !== "CANVAS") {
            collapsed.delete(pageId)
            continue
          }
          for (const id of ids) if (graph.pageOf(id) !== pageId) ids.delete(id)
        }
      }),
      editor.onEditorEvent("node:deleted", (id) => {
        collapsed.delete(id)
        for (const ids of collapsed.values()) ids.delete(id)
        if (renaming.value === id) renaming.value = ""
        if (pendingReveal?.layerId === id || pendingReveal?.pageId === id) pendingReveal = undefined
      }),
      editor.onEditorEvent("selection:changed", (ids, previous) => {
        pendingReveal = undefined
        const sequence = ++revealSequence
        if (ui.replacing) return
        const pageId = editor.state.currentPageId
        const oldIds = new Set(previous)
        const added = ids.filter((id) => !oldIds.has(id) && editor.graph.pageOf(id) === pageId)
        if (!added.length) return
        const folded = collapsed.get(pageId)
        if (folded?.size) {
          for (const id of added) {
            let parentId = editor.graph.getNode(id)?.parentId
            while (parentId && parentId !== pageId && folded.size) {
              folded.delete(parentId)
              parentId = editor.graph.getNode(parentId)?.parentId
            }
          }
        }
        pendingReveal = { sequence, pageId, layerId: added[added.length - 1] }
        revealSelection()
      })
    ]
    onScopeDispose(() => listeners.forEach((off) => off()))

    function layer(id: string, depth: number, parent: SceneNode, parentLocked: boolean): VNode | null {
      const node = editor.graph.getNode(id)
      if (!node || depth > 128) return null
      const expanded = !collapsed.get(editor.state.currentPageId)?.has(id)
      const selected = editor.state.selectedIds.has(id)
      const presentation = describeLayer(node, parent)
      const label = `${node.name || "未命名图层"} · ${presentation.description}`
      const locked = parentLocked || node.locked
      const editsDisabled = ui.saving || ui.readOnly || locked
      const button = (label: string, symbol: string, click: () => void, disabled = false, expanded?: boolean) =>
        h(
          "button",
          {
            type: "button",
            class: expanded === undefined ? "layer-action" : "layer-caret",
            title: label,
            "aria-label": label,
            "aria-expanded": expanded,
            disabled,
            onPointerdown: stopPropagation,
            onClick: (event: MouseEvent) => {
              event.stopPropagation()
              click()
            }
          },
          symbol
        )
      return h("li", { key: id }, [
        h(
          "div",
          {
            class: ["layer-row", selected && "layer-selected"],
            style: { "--layer-indent": `${Math.min(depth, 6) * 9}px` }
          },
          [
            node.childIds.length
              ? button(
                  expanded ? "折叠图层" : "展开图层",
                  expanded ? "▾" : "▸",
                  () => toggleCollapsed(id),
                  false,
                  expanded
                )
              : null,
            renaming.value === id
              ? h("input", {
                  class: "layer-rename",
                  "aria-label": "图层名称",
                  value: node.name,
                  onPointerdown: stopPropagation,
                  onClick: stopPropagation,
                  onBlur: (event: FocusEvent) => {
                    renaming.value = ""
                    const name = (event.target as HTMLInputElement).value.trim()
                    if (!adapter.isLayerLocked(id) && name && name !== node.name)
                      adapter.mutate([{ type: "update_node", nodeId: id, properties: { name } }])
                  },
                  onKeydown: (event: KeyboardEvent) => {
                    if (event.isComposing || !["Enter", "Escape"].includes(event.key)) return
                    event.preventDefault()
                    event.stopPropagation()
                    const input = event.target as HTMLInputElement
                    if (event.key === "Escape") input.value = node.name
                    input.blur()
                    void nextTick(() => layerButton(id)?.focus({ preventScroll: true }))
                  }
                })
              : h(
                  "button",
                  {
                    type: "button",
                    class: "layer-name",
                    "data-layer-id": id,
                    title: label,
                    "aria-label": label,
                    "aria-pressed": selected,
                    onClick: (event: MouseEvent) => adapter.selectLayer(id, event.shiftKey),
                    onDblclick: () => {
                      if (editsDisabled) return
                      renaming.value = id
                      void nextTick(() =>
                        panel.value?.querySelector<HTMLInputElement>(".layer-rename")?.focus({ preventScroll: true })
                      )
                    }
                  },
                  [
                    layerIcon(presentation.icon),
                    presentation.layout && layerIcon(presentation.layout.icon),
                    presentation.guides && layerIcon(presentation.guides.icon),
                    h("span", { class: "layer-label" }, node.name)
                  ]
                ),
            button(
              node.visible ? "隐藏图层" : "显示图层",
              node.visible ? "◉" : "○",
              () =>
                adapter.mutate([
                  { type: "update_node", nodeId: id, properties: { visible: !node.visible } }
                ]),
              editsDisabled
            ),
            button(
              node.locked ? "解锁图层" : "锁定图层",
              node.locked ? "▣" : "□",
              () =>
                adapter.mutate([
                  { type: "update_node", nodeId: id, properties: { locked: !node.locked } }
                ]),
              ui.saving || ui.readOnly || parentLocked
            ),
            selected
              ? button(
                  "删除图层",
                  "×",
                  () => adapter.mutate([{ type: "delete_node", nodeId: id }]),
                  editsDisabled
                )
              : null
          ]
        ),
        node.childIds.length && expanded
          ? h(
              "ul",
              node.childIds.map((child) => layer(child, depth + 1, node, locked))
            )
          : null
      ])
    }
    return () => {
      void ui.version
      const pages = editor.getPages()
      const page = editor.graph.getNode(editor.state.currentPageId)
      return h("aside", {
        ref: panel,
        id: "canvas-layers-panel",
        class: "editor-sidebar editor-layers",
        "aria-label": "图层树",
        hidden: props.collapsed
      }, [
        h("label", { class: "page-picker" }, [
          "页面",
          h(
            "select",
            {
              value: editor.state.currentPageId,
              disabled: ui.saving,
              onChange: (event: Event) => {
                const picker = event.target as HTMLSelectElement
                void editor.switchPage(picker.value).catch((error) => {
                  picker.value = editor.state.currentPageId
                  ui.message = String(error)
                })
              }
            },
            pages.map(({ id, name }) => h("option", { value: id }, name))
          )
        ]),
        h("h2", "图层"),
        page?.childIds.length
          ? h(
              "ul",
              page.childIds.map((id) => layer(id, 0, page, page.locked))
            )
          : h("p", { class: "editor-empty" }, "绘制一个图层开始设计")
      ])
    }
  }
})
