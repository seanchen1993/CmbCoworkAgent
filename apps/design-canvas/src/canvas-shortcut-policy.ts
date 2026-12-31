import type { Editor } from "@open-pencil/core"
import type { EditorShortcut } from "@open-pencil/vue/editor/keyboard"
import type { HotkeyChord } from "@tanstack/hotkeys"
import type { createOpenPencilAdapter } from "./openpencil-adapter"
import { runCanvasCommand, type CanvasCommandId } from "./canvas-command-registry"

type CanvasAdapter = ReturnType<typeof createOpenPencilAdapter>

const textControlSelector = "input, textarea, select, [contenteditable]:not([contenteditable='false'])"
let pluginUiFocused = false

export function setCanvasPluginUiFocused(focused: boolean): void {
  pluginUiFocused = focused
}

export const pixsoShortcutAliases = [
  ["Mod+Shift+U", "selection.booleanUnion"],
  ["Mod+Shift+S", "selection.booleanSubtract"],
  ["Mod+Shift+I", "selection.booleanIntersect"],
  ["Mod+Shift+X", "selection.booleanExclude"],
  ["Mod+E", "selection.flatten"],
  ["Mod+Shift+O", "selection.outlineStroke"],
  ["Shift+L", "CONNECTOR"]
] as const
const pixsoCommandShortcutAliases: readonly (readonly [HotkeyChord, CanvasCommandId])[] = [
  ["Mod+Shift+U", "selection.booleanUnion"],
  ["Mod+Shift+S", "selection.booleanSubtract"],
  ["Mod+Shift+I", "selection.booleanIntersect"],
  ["Mod+Shift+X", "selection.booleanExclude"],
  ["Mod+E", "selection.flatten"],
  ["Mod+Shift+O", "selection.outlineStroke"]
]

function isTextControl(event: KeyboardEvent): boolean {
  return typeof Element !== "undefined" && event.target instanceof Element &&
    Boolean(event.target.closest(textControlSelector))
}

function isSafeViewportKey(event: KeyboardEvent): boolean {
  if (event.code === "Space") return true
  if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && ["v", "h"].includes(event.key.toLowerCase())) return true
  if (event.key === "+" || event.key === "-" || event.key === "=") return true
  if (event.key.toLowerCase() === "n" && (event.shiftKey || !event.metaKey && !event.ctrlKey && !event.altKey)) return true
  if (event.metaKey || event.ctrlKey) {
    return ["0", "1", "2", "=", "+", "-"].includes(event.key)
  }
  return false
}

export function isMutatingShortcut(event: KeyboardEvent): boolean {
  if (isSafeViewportKey(event)) return false
  const key = event.key.toLowerCase()
  if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
    return ["f", "a", "r", "o", "l", "p", "t", "c", "i"].includes(key) ||
      ["delete", "backspace", "enter", "escape"].includes(key)
  }
  return true
}

export function createManagedShortcutPolicy(
  adapter: CanvasAdapter,
  editor: Editor,
  runCommand: (id: CanvasCommandId) => boolean
) {
  const historyShortcut = (
    id: "edit.undo" | "edit.redo",
    keys: HotkeyChord | readonly HotkeyChord[]
  ): EditorShortcut => ({
    id: `managed-${id}`,
    keys,
    history: true,
    run: () => runCommand(id),
    preventDefault: () => true
  })

  const shortcuts: readonly EditorShortcut[] = [
    historyShortcut("edit.undo", "Mod+Z"),
    historyShortcut("edit.redo", ["Mod+Shift+Z", "Mod+Y", "Control+Y"]),
    ...pixsoCommandShortcutAliases.map(([keys, id]): EditorShortcut => ({
      id: `managed-${id}`,
      keys,
      run: () => runCommand(id),
      preventDefault: () => true
    })),
    {
      id: "managed-tool-connector",
      keys: "Shift+L",
      run: () => {
        if (adapter.ui.saving || adapter.ui.readOnly || adapter.ui.replacing || editor.state.editingTextId) return false
        editor.setTool("CONNECTOR")
        return true
      },
      preventDefault: () => true
    }
  ]

  const ignore = (event: KeyboardEvent): boolean => {
    if (isTextControl(event) || editor.state.editingTextId) return true
    if (pluginUiFocused && isMutatingShortcut(event)) return true
    if (!adapter.ui.saving && !adapter.ui.readOnly && !adapter.ui.replacing) return false
    return isMutatingShortcut(event)
  }

  return {
    shortcuts,
    ignore,
    active: () => !adapter.ui.replacing,
    runCommand: (id: CanvasCommandId) => runCanvasCommand(adapter, id, runCommand)
  }
}
