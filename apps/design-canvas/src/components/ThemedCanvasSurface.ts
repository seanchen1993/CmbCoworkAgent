import { useCanvasInput as bindCanvasInput } from "@open-pencil/vue/canvas"
import { useCanvas as bindCanvasSurface } from "@open-pencil/vue/canvas/surface"
import { useTextEdit as bindCanvasTextEdit } from "@open-pencil/vue/canvas/text-edit"
import { useEditorCommands } from "@open-pencil/vue/editor/commands"
import { useEditorKeyboard } from "@open-pencil/vue/editor/keyboard"
import { toolCursor } from "@open-pencil/vue/editor/tool-cursor"
import { defineComponent, h, shallowRef, type PropType } from "vue"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { createManagedShortcutPolicy } from "../canvas-shortcut-policy"
import { runCanvasCommand } from "../canvas-command-registry"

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
