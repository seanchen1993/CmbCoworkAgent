import { useEditorCommands } from "@open-pencil/vue/editor/commands"
import { defineComponent, h, onMounted, onScopeDispose, reactive, type PropType } from "vue"
import type { EditorCommandId } from "@open-pencil/vue/editor/commands"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import {
  commandEnabled,
  commandLabel,
  runCanvasCommand
} from "../canvas-command-registry"
import { canvasMenuGroups } from "../canvas-menu-labels"
import { CanvasIcon } from "./icons/CanvasIcon"

type ContextMenuState = { x: number; y: number; open: boolean }

const commandIcons: Partial<Record<EditorCommandId, "undo" | "redo" | "group" | "frameLayer" | "horizontal" | "vertical" | "lock" | "visible" | "more">> = {
  "edit.undo": "undo",
  "edit.redo": "redo",
  "selection.group": "group",
  "selection.ungroup": "group",
  "selection.frameSelection": "frameLayer",
  "selection.bringForward": "more",
  "selection.bringToFront": "more",
  "selection.sendBackward": "more",
  "selection.sendToBack": "more",
  "selection.distributeHorizontal": "horizontal",
  "selection.distributeVertical": "vertical",
  "selection.toggleLock": "lock",
  "selection.toggleVisibility": "visible"
}

export function isCanvasContextMenuTarget(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false
  if (target.closest("input, textarea, select") && !target.closest(".layer-row")) return false
  return Boolean(target.closest(".editor-stage, .layer-row, .editor-layers"))
}

export function preventCanvasContextMenu(event: MouseEvent): boolean {
  if (!isCanvasContextMenuTarget(event.target)) return false
  event.preventDefault()
  return true
}

export const CanvasContextMenu = defineComponent({
  name: "CanvasContextMenu",
  props: {
    adapter: {
      type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>,
      required: true
    }
  },
  setup(props) {
    const { adapter } = props
    const { ui } = adapter
    const { runCommand: runOpenPencilCommand, getCommand } = useEditorCommands()
    const menu = reactive<ContextMenuState>({ x: 0, y: 0, open: false })

    const close = () => { menu.open = false }
    const open = (event: MouseEvent) => {
      if (!isCanvasContextMenuTarget(event.target)) return
      event.preventDefault()
      menu.x = Math.max(4, Math.min(event.clientX, window.innerWidth - 292))
      menu.y = Math.max(4, Math.min(event.clientY, window.innerHeight - 360))
      menu.open = true
    }
    const isEnabled = (id: EditorCommandId) => {
      const command = getCommand(id)
      return commandEnabled(adapter, id, command.enabled.value)
    }
    const run = (id: EditorCommandId) => {
      close()
      runCanvasCommand(adapter, id, runOpenPencilCommand)
    }
    const onOutsidePointer = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element) || !target.closest(".canvas-context-menu")) close()
    }
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && menu.open) {
        event.preventDefault()
        close()
      }
    }
    const onViewportChange = (event?: Event) => {
      const target = event?.target
      if (target instanceof Element && target.closest(".canvas-context-menu")) return
      close()
    }
    onMounted(() => {
      window.addEventListener("contextmenu", open, true)
      window.addEventListener("pointerdown", onOutsidePointer, true)
      window.addEventListener("keydown", onKeydown, true)
      window.addEventListener("scroll", onViewportChange, true)
      window.addEventListener("resize", onViewportChange)
      window.addEventListener("blur", onViewportChange)
    })
    onScopeDispose(() => {
      window.removeEventListener("contextmenu", open, true)
      window.removeEventListener("pointerdown", onOutsidePointer, true)
      window.removeEventListener("keydown", onKeydown, true)
      window.removeEventListener("scroll", onViewportChange, true)
      window.removeEventListener("resize", onViewportChange)
      window.removeEventListener("blur", onViewportChange)
    })

    return () => {
      void ui.version
      if (!menu.open) return null
      return h("div", {
        class: "canvas-context-menu",
        role: "menu",
        "aria-label": "画布菜单",
        style: { left: `${menu.x}px`, top: `${menu.y}px` },
        onPointerdown: (event: PointerEvent) => event.stopPropagation()
      }, [...canvasMenuGroups.flatMap((group, groupIndex) => [
        groupIndex ? h("span", { class: "context-menu-separator", role: "separator" }) : null,
        h("div", { class: "context-menu-group-label" }, group.label),
        ...group.items.map((id) => h("button", {
          key: id,
          type: "button",
          role: "menuitem",
          disabled: !isEnabled(id),
          onClick: () => run(id)
        }, [
          h(CanvasIcon, { name: commandIcons[id] ?? "more", size: 15 }),
          h("span", { class: "context-menu-label" }, commandLabel(id)),
          h("kbd", { class: "context-menu-shortcut" }, shortcutHint(id))
        ]))
      ]), (() => {
        const text = [...adapter.editor.state.selectedIds].map((id) => adapter.editor.graph.getNode(id)).find((node) => node?.type === "TEXT")
        return text ? h("button", { type: "button", role: "menuitem", onClick: () => { close(); adapter.convertTextToOutline(text.id) } }, [h(CanvasIcon, { name: "more", size: 15 }), h("span", { class: "context-menu-label" }, "文字转轮廓")]) : null
      })()])
    }
  }
})

function shortcutHint(id: EditorCommandId): string {
  const hints: Partial<Record<EditorCommandId, string>> = {
    "edit.undo": "⌘Z",
    "edit.redo": "⇧⌘Z",
    "selection.duplicate": "⌘D",
    "selection.group": "⌘G",
    "selection.ungroup": "⇧⌘G",
    "selection.wrapInAutoLayout": "⇧A",
    "selection.bringForward": "⌘]",
    "selection.sendBackward": "⌘[",
    "selection.bringToFront": "⇧⌘]",
    "selection.sendToBack": "⇧⌘[",
    "selection.delete": "⌘⌫",
    "selection.selectAll": "⌘A",
    "selection.selectInverse": "⇧⌘A",
    "selection.frameSelection": "Enter",
    "selection.flipHorizontal": "⇧H",
    "selection.flipVertical": "⇧V"
  }
  return hints[id] ?? ""
}
