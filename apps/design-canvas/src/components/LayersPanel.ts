import type { SceneNode } from "@open-pencil/scene-graph"
import { newGuideId } from "@open-pencil/scene-graph/guides"
import { defineComponent, h, nextTick, onScopeDispose, reactive, ref, watch, type PropType, type VNode } from "vue"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { describeLayer, layerIcon } from "./layer-presentation"
import { CanvasIcon } from "./icons/CanvasIcon"
import { CanvasInputDialog, type CanvasInputDialogField } from "./CanvasInputDialog"

function stopPropagation(event: Event) { event.stopPropagation() }

type DropMode = "inside" | "before" | "after" | ""

export function canDeletePage(pageCount: number): boolean { return pageCount > 1 }
export function duplicatePageName(name: string, existing: readonly string[]): string {
  const base = `${name || "页面"} 副本`
  if (!existing.includes(base)) return base
  let index = 2
  while (existing.includes(`${base} ${index}`)) index++
  return `${base} ${index}`
}

export const LayersPanel = defineComponent({
  props: {
    adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true },
    collapsed: Boolean
  },
  setup(props) {
    const { adapter } = props
    const { editor, ui } = adapter
    const panel = ref<HTMLElement | null>(null)
    const collapsed = reactive(new Map<string, Set<string>>())
    const renaming = ref("")
    const dialog = ref<{ title: string; fields: CanvasInputDialogField[]; submit: (values: Record<string, string>) => string | boolean | void } | null>(null)
    const openDialog = (title: string, fields: CanvasInputDialogField[], submit: (values: Record<string, string>) => string | boolean | void) => { dialog.value = { title, fields, submit } }
    const closeDialog = () => { dialog.value = null }
    const search = ref("")
    const drag = reactive<{ id: string; target: string; mode: DropMode }>({ id: "", target: "", mode: "" })
    let revealSequence = 0
    let pendingReveal: { sequence: number; pageId: string; layerId: string } | undefined

    const canEdit = (id: string) => !ui.saving && !ui.readOnly && !ui.replacing && !adapter.isLayerLocked(id)
    const pageEditBlocked = () => ui.saving || ui.readOnly || ui.replacing
    const addPage = () => {
      if (pageEditBlocked()) return
      adapter.runEdit("新增页面", () => editor.addPage(`Page ${editor.getPages().length + 1}`))
    }
    const renameCurrentPage = () => {
      const page = editor.graph.getNode(editor.state.currentPageId)
      if (!page || pageEditBlocked()) return
      openDialog("重命名页面", [{ key: "name", label: "页面名称", value: page.name }], ({ name }) => {
        const trimmed = name.trim()
        if (!trimmed) return "页面名称不能为空"
        if (trimmed !== page.name) adapter.runEdit("重命名页面", () => editor.renamePage(page.id, trimmed))
      })
    }
    const deleteCurrentPage = () => {
      const pages = editor.getPages()
      if (!canDeletePage(pages.length) || pageEditBlocked()) return
      adapter.runEdit("删除页面", () => editor.deletePage(editor.state.currentPageId))
    }
    const duplicateCurrentPage = () => {
      const page = editor.graph.getNode(editor.state.currentPageId)
      if (!page || pageEditBlocked()) return
      const snapshot = editor.snapshotPage(page.id)
      const name = duplicatePageName(page.name, editor.getPages().map((item) => item.name))
      const duplicateId = adapter.runEdit("复制页面", () => {
        const newPageId = editor.addPage(name)
        const pageSnapshot = snapshot.nodes.get(page.id)
        if (pageSnapshot) {
          const { id: _id, parentId: _parentId, childIds: _childIds, name: _name, guides: pageGuides, ...pageProperties } = structuredClone(pageSnapshot)
          editor.graph.updateNode(newPageId, {
            ...pageProperties,
            name,
            guides: pageGuides.map((guide) => ({ ...guide, id: newGuideId() }))
          })
        }
        const cloneChildren = (parentId: string, childIds: readonly string[]) => {
          for (const childId of childIds) {
            const child = snapshot.nodes.get(childId)
            if (!child) continue
            const { id: _id, parentId: _parentId, childIds: nested, guides, ...properties } = structuredClone(child)
            const created = editor.graph.createNode(child.type, parentId, { ...properties, childIds: [], guides: guides.map((guide) => ({ ...guide, id: newGuideId() })) })
            cloneChildren(created.id, nested)
          }
        }
        cloneChildren(newPageId, pageSnapshot?.childIds ?? [])
        return newPageId
      })
      if (duplicateId) void editor.switchPage(duplicateId)
    }
    const toggleCollapsed = (id: string) => {
      const pageId = editor.state.currentPageId
      const ids = collapsed.get(pageId) ?? new Set<string>()
      if (ids.has(id)) ids.delete(id); else ids.add(id)
      collapsed.set(pageId, ids)
    }
    const layerButton = (id: string) => panel.value?.querySelector<HTMLButtonElement>(`.layer-name[data-layer-id="${CSS.escape(id)}"]`)
    const revealSelection = () => {
      const reveal = pendingReveal
      if (!reveal || props.collapsed) return
      void nextTick(() => {
        const sidebar = panel.value
        if (props.collapsed || pendingReveal?.sequence !== reveal.sequence || !sidebar || editor.state.currentPageId !== reveal.pageId || !editor.state.selectedIds.has(reveal.layerId)) return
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
    const matches = (id: string): boolean => {
      const query = search.value.trim().toLowerCase()
      if (!query) return true
      const node = editor.graph.getNode(id)
      if (!node) return false
      const path: string[] = []
      let current: SceneNode | undefined = node
      while (current) {
        path.unshift(current.name || "未命名图层")
        current = current.parentId ? editor.graph.getNode(current.parentId) : undefined
      }
      return path.join("/").toLowerCase().includes(query) || node.childIds.some(matches)
    }
    const moveLayer = (id: string, targetId: string, mode: DropMode) => {
      if (!id || !targetId || !mode || id === targetId || !canEdit(id)) return
      const node = editor.graph.getNode(id)
      const target = editor.graph.getNode(targetId)
      if (!node || !target || target.type === "CANVAS" || editor.graph.isDescendant(targetId, id)) return
      const parentId = mode === "inside" ? target.id : target.parentId
      const parent = parentId ? editor.graph.getNode(parentId) : undefined
      if (!parent || !editor.graph.isContainer(parent.id) || adapter.isLayerLocked(parent.id)) return
      let index = parent.childIds.length
      if (mode !== "inside") {
        index = parent.childIds.indexOf(target.id) + (mode === "after" ? 1 : 0)
        if (node.parentId === parent.id && parent.childIds.indexOf(node.id) < index) index -= 1
      }
      adapter.mutate([{ type: "move_node", nodeId: id, parentId: parent.id, index }])
    }
    const listeners = [
      editor.onEditorEvent("graph:replaced", (graph) => {
        renaming.value = ""; pendingReveal = undefined
        for (const [pageId, ids] of collapsed) {
          if (graph.getNode(pageId)?.type !== "CANVAS") { collapsed.delete(pageId); continue }
          for (const id of ids) if (graph.pageOf(id) !== pageId) ids.delete(id)
        }
      }),
      editor.onEditorEvent("node:deleted", (id) => {
        collapsed.delete(id); for (const ids of collapsed.values()) ids.delete(id)
        if (renaming.value === id || pendingReveal?.layerId === id || pendingReveal?.pageId === id) { renaming.value = ""; pendingReveal = undefined }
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
        for (const id of added) {
          let parentId = editor.graph.getNode(id)?.parentId
          while (parentId && parentId !== pageId) { folded?.delete(parentId); parentId = editor.graph.getNode(parentId)?.parentId }
        }
        pendingReveal = { sequence, pageId, layerId: added[added.length - 1] }; revealSelection()
      })
    ]
    onScopeDispose(() => listeners.forEach((off) => off()))
    watch(() => ui.documentVersion, () => { collapsed.clear(); renaming.value = ""; pendingReveal = undefined }, { flush: "sync" })
    watch(() => editor.state.currentPageId, () => { renaming.value = ""; pendingReveal = undefined }, { flush: "sync" })
    watch(() => props.collapsed, (hidden) => { if (hidden) renaming.value = ""; else revealSelection() })

    function layer(id: string, depth: number, parent: SceneNode, parentLocked: boolean): VNode | null {
      const node = editor.graph.getNode(id)
      if (!node || depth > 128 || !matches(id)) return null
      const expanded = !collapsed.get(editor.state.currentPageId)?.has(id)
      const selected = editor.state.selectedIds.has(id)
      const presentation = describeLayer(node, parent)
      const locked = parentLocked || node.locked
      const editsDisabled = ui.saving || ui.readOnly || ui.replacing || locked
      const action = (label: string, icon: "visible" | "hidden" | "lock" | "unlock" | "more" | "chevronDown" | "chevronRight" | "trash" | "close", click: () => void, disabled = false, isCaret = false) => h("button", {
        type: "button", class: isCaret ? "layer-caret" : "layer-action", title: label, "aria-label": label,
        "aria-expanded": isCaret ? expanded : undefined, disabled, onPointerdown: stopPropagation,
        onClick: (event: MouseEvent) => { event.stopPropagation(); click() }
      }, h(CanvasIcon, { name: icon, size: 14, strokeWidth: 1.35 }))
      return h("li", { key: id }, [
        h("div", {
          class: ["layer-row", selected && "layer-selected", drag.target === id && `layer-drop-${drag.mode}`],
          style: { "--layer-indent": `${Math.min(depth, 6) * 9}px` }, draggable: canEdit(id),
          onDragstart: (event: DragEvent) => { if (!canEdit(id)) return; drag.id = id; event.dataTransfer?.setData("text/plain", id); if (event.dataTransfer) event.dataTransfer.effectAllowed = "move" },
          onDragend: () => { drag.id = ""; drag.target = ""; drag.mode = "" },
          onDragover: (event: DragEvent) => {
            const sourceId = drag.id || event.dataTransfer?.getData("text/plain") || ""
            if (!sourceId || !editor.graph.getNode(sourceId) || sourceId === id || editor.graph.isDescendant(id, sourceId) || !canEdit(sourceId)) return
            event.preventDefault()
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
            const ratio = rect.height ? (event.clientY - rect.top) / rect.height : 0.5
            drag.target = id
            drag.mode = editor.graph.isContainer(id)
              ? ratio < 0.25 ? "before" : ratio > 0.75 ? "after" : "inside"
              : ratio < 0.5 ? "before" : "after"
          },
          onDragleave: (event: DragEvent) => { if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) { drag.target = ""; drag.mode = "" } },
          onDrop: (event: DragEvent) => { event.preventDefault(); const sourceId = drag.id || event.dataTransfer?.getData("text/plain") || ""; if (sourceId && drag.mode) moveLayer(sourceId, id, drag.mode); drag.id = ""; drag.target = ""; drag.mode = "" },
          onContextmenu: (event: MouseEvent) => { if (!selected) adapter.selectLayer(id, event.shiftKey) }
        }, [
          node.childIds.length ? action(expanded ? "折叠图层" : "展开图层", expanded ? "chevronDown" : "chevronRight", () => toggleCollapsed(id), false, true) : h("span", { class: "layer-caret-placeholder" }),
          renaming.value === id ? h("input", {
            class: "layer-rename", "aria-label": "图层名称", value: node.name, onPointerdown: stopPropagation, onClick: stopPropagation,
            onBlur: (event: FocusEvent) => { renaming.value = ""; const name = (event.target as HTMLInputElement).value.trim(); if (canEdit(id) && name && name !== node.name) adapter.mutate([{ type: "update_node", nodeId: id, properties: { name } }]) },
            onKeydown: (event: KeyboardEvent) => { if (event.isComposing || !["Enter", "Escape"].includes(event.key)) return; event.preventDefault(); event.stopPropagation(); const input = event.target as HTMLInputElement; if (event.key === "Escape") input.value = node.name; input.blur(); void nextTick(() => layerButton(id)?.focus({ preventScroll: true })) }
          }) : h("button", {
            type: "button", class: "layer-name", "data-layer-id": id, title: `${node.name || "未命名图层"} · ${presentation.description}`, "aria-label": `${node.name || "未命名图层"} · ${presentation.description}`, "aria-pressed": selected,
            onClick: (event: MouseEvent) => adapter.selectLayer(id, event.shiftKey), onDblclick: () => { if (!editsDisabled) { renaming.value = id; void nextTick(() => panel.value?.querySelector<HTMLInputElement>(".layer-rename")?.focus({ preventScroll: true })) } }
          }, [layerIcon(presentation.icon), presentation.layout && layerIcon(presentation.layout.icon), presentation.guides && layerIcon(presentation.guides.icon), h("span", { class: "layer-label" }, node.name)]),
          action(node.visible ? "隐藏图层" : "显示图层", node.visible ? "visible" : "hidden", () => adapter.mutate([{ type: "update_node", nodeId: id, properties: { visible: !node.visible } }]), editsDisabled),
          action(node.locked ? "解锁图层" : "锁定图层", node.locked ? "lock" : "unlock", () => adapter.mutate([{ type: "update_node", nodeId: id, properties: { locked: !node.locked } }]), ui.saving || ui.readOnly || ui.replacing || parentLocked),
          selected ? action("删除图层", "trash", () => adapter.mutate([{ type: "delete_node", nodeId: id }]), editsDisabled) : null
        ]),
        node.childIds.length && expanded ? h("ul", node.childIds.map((child) => layer(child, depth + 1, node, locked))) : null
      ])
    }
    return () => {
      void ui.version
      const pages = editor.getPages(); const page = editor.graph.getNode(editor.state.currentPageId)
      return h("aside", { ref: panel, id: "canvas-layers-panel", class: "editor-sidebar editor-layers", "aria-label": "图层树", hidden: props.collapsed }, [
        h("div", { class: "page-picker-row" }, [h("label", { class: "page-picker" }, ["页面", h("select", { value: editor.state.currentPageId, disabled: ui.saving || ui.replacing, onChange: (event: Event) => { const picker = event.target as HTMLSelectElement; void editor.switchPage(picker.value).catch((error) => { picker.value = editor.state.currentPageId; ui.message = String(error) }) } }, pages.map(({ id, name }) => h("option", { key: id, value: id }, name)))]), h("div", { class: "page-actions", role: "group", "aria-label": "页面操作" }, [
          h("button", { type: "button", title: "新增页面", "aria-label": "新增页面", disabled: pageEditBlocked(), onClick: addPage }, "+"),
          h("button", { type: "button", title: "复制页面", "aria-label": "复制页面", disabled: pageEditBlocked(), onClick: duplicateCurrentPage }, "⧉"),
          h("button", { type: "button", title: "重命名页面", "aria-label": "重命名页面", disabled: pageEditBlocked(), onClick: renameCurrentPage }, "改"),
          h("button", { type: "button", title: "删除页面", "aria-label": "删除页面", disabled: pageEditBlocked() || !canDeletePage(pages.length), onClick: deleteCurrentPage }, "−")
        ])]),
        h("div", { class: "layers-heading" }, [h("h2", "图层"), search.value && h("span", { class: "layer-search-count" }, "筛选中")]),
        h("label", { class: "layer-search" }, [h("span", { class: "sr-only" }, "搜索图层"), h(CanvasIcon, { name: "search", size: 14 }), h("input", { type: "search", value: search.value, placeholder: "搜索图层", "aria-label": "搜索图层", onInput: (event: Event) => { search.value = (event.target as HTMLInputElement).value } }), search.value ? h("button", { type: "button", title: "清除搜索", "aria-label": "清除搜索", onClick: () => { search.value = "" } }, h(CanvasIcon, { name: "close", size: 14 })) : null]),
        page?.childIds.length ? h("ul", page.childIds.map((id) => layer(id, 0, page, page.locked))) : h("p", { class: "editor-empty" }, search.value ? "没有匹配的图层" : "绘制一个图层开始设计"),
        h(CanvasInputDialog, { open: Boolean(dialog.value), title: dialog.value?.title ?? "", fields: dialog.value?.fields ?? [], onSubmit: (values: Record<string, string>) => dialog.value ? dialog.value.submit(values) : false, onCancel: closeDialog })
      ])
    }
  }
})
