import { useCanvasInput as bindCanvasInput } from "@open-pencil/vue/canvas"
import { useCanvas as bindCanvasSurface } from "@open-pencil/vue/canvas/surface"
import { useTextEdit as bindCanvasTextEdit } from "@open-pencil/vue/canvas/text-edit"
import { toolCursor } from "@open-pencil/vue/editor/tool-cursor"
import { defineComponent, h, shallowRef, type PropType } from "vue"
import type { createOpenPencilAdapter } from "../openpencil-adapter"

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
