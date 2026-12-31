import { useCanvasInput as bindCanvasInput } from "@open-pencil/vue/canvas"
import { useCanvas as bindCanvasSurface } from "@open-pencil/vue/canvas/surface"
import { useTextEdit as bindCanvasTextEdit } from "@open-pencil/vue/canvas/text-edit"
import { useEditorCommands } from "@open-pencil/vue/editor/commands"
import { useEditorKeyboard } from "@open-pencil/vue/editor/keyboard"
import { toolCursor } from "@open-pencil/vue/editor/tool-cursor"
import { defineComponent, h, onMounted, onScopeDispose, shallowRef, type PropType } from "vue"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { createManagedShortcutPolicy } from "../canvas-shortcut-policy"
import { runCanvasCommand } from "../canvas-command-registry"

export function readShowRulers(state: { showRulers?: boolean }): boolean {
  return Boolean(state.showRulers)
}

export const ThemedCanvasSurface = defineComponent({
  props: {
    adapter: {
      type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>,
      required: true
    }
  },
  emits: ["ready", "failed"],
  setup({ adapter }, { emit }) {
    const { editor, getRenderState } = adapter
    const { runCommand: runOpenPencilCommand } = useEditorCommands()
    const keyboard = createManagedShortcutPolicy(
      adapter,
      editor,
      (id) => runCanvasCommand(adapter, id, runOpenPencilCommand)
    )
    useEditorKeyboard({
      shortcuts: keyboard.shortcuts,
      ignore: keyboard.ignore,
      active: keyboard.active
    })
    const canvasRef = shallowRef<HTMLCanvasElement | null>(null)
    const { hitTestSectionTitle, hitTestComponentLabel, hitTestFrameTitle } = bindCanvasSurface(
      canvasRef,
      editor,
      {
        get showRulers() {
          return Boolean((editor.state as { showRulers?: boolean }).showRulers)
        },
        getRenderState,
        onViewportResize: adapter.importViewport.resize,
        onReady: () => emit("ready"),
        onFailed: (error) => emit("failed", error)
      }
    )
    const { cursorOverride } = bindCanvasInput(
      canvasRef,
      editor,
      hitTestSectionTitle,
      hitTestComponentLabel,
      hitTestFrameTitle
    )
    bindCanvasTextEdit(canvasRef, editor)
    const blockLockedGuideGesture = (event: Event) => {
      if (!adapter.view.guidesLocked) return
      const canvas = canvasRef.value
      if (!canvas) return
      const pointer = event as PointerEvent
      const inRulerStrip = readShowRulers(editor.state as { showRulers?: boolean }) && "clientX" in event && "clientY" in event &&
        (pointer.clientX - canvas.getBoundingClientRect().left < 20 || pointer.clientY - canvas.getBoundingClientRect().top < 20)
      const guideHovered = Boolean(editor.state.guides.hovered)
      if (guideHovered || inRulerStrip) {
        if (editor.state.guides.selected) editor.setSelectedGuide(null)
        editor.setGuidePreview(null)
        editor.setHoveredGuide(null)
        event.preventDefault()
        event.stopPropagation()
      }
    }
    const blockLockedGuideDelete = (event: KeyboardEvent) => {
      if (adapter.view.guidesLocked && editor.state.guides.selected && (event.key === "Delete" || event.key === "Backspace")) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    onMounted(() => {
      const canvas = canvasRef.value
      canvas?.addEventListener("pointerdown", blockLockedGuideGesture, true)
      canvas?.addEventListener("keydown", blockLockedGuideDelete, true)
    })
    onScopeDispose(() => {
      const canvas = canvasRef.value
      canvas?.removeEventListener("pointerdown", blockLockedGuideGesture, true)
      canvas?.removeEventListener("keydown", blockLockedGuideDelete, true)
    })
    return () =>
      h("canvas", {
        ref: canvasRef,
        class: "design-canvas",
        "aria-label": "设计画布",
        "aria-description": editor.state.gradientEdit ? "渐变手柄已开启" : undefined,
        style: { cursor: toolCursor(editor.state.activeTool, cursorOverride.value) }
      })
  }
})
