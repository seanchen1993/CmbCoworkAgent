import type { EditorCommandId } from "@open-pencil/vue/editor/commands"
import { commandLabels, customCommandLabels } from "./canvas-i18n"

export const canvasMenuGroups = [
  {
    label: "编辑",
    items: ["edit.undo", "edit.redo", "selection.duplicate", "selection.delete"]
  },
  {
    label: "选择",
    items: [
      "selection.selectAll",
      "selection.selectInverse",
      "selection.selectChildren",
      "selection.selectParent"
    ]
  },
  {
    label: "对象",
    items: [
      "selection.createComponent",
      "selection.createComponentSet",
      "selection.createInstance",
      "selection.detachInstance",
      "selection.goToMainComponent",
      "selection.group",
      "selection.ungroup",
      "selection.frameSelection",
      "selection.wrapInSection",
      "selection.wrapInAutoLayout",
      "selection.toggleMask",
      "selection.toggleVisibility",
      "selection.toggleLock",
      "selection.booleanUnion",
      "selection.booleanSubtract",
      "selection.booleanIntersect",
      "selection.booleanExclude",
      "selection.flatten",
      "selection.outlineStroke"
    ]
  },
  {
    label: "排列",
    items: [
      "selection.bringForward",
      "selection.bringToFront",
      "selection.sendBackward",
      "selection.sendToBack",
      "selection.distributeHorizontal",
      "selection.distributeVertical",
      "selection.tidyUp",
      "selection.flipHorizontal",
      "selection.flipVertical"
    ]
  }
] as const satisfies readonly { label: string; items: readonly EditorCommandId[] }[]

export const canvasViewMenuLabels = {
  showRulers: "标尺",
  showPixelGrid: "像素网格",
  showSizeLabels: "尺寸标签",
  showMinimap: "缩略图",
  showOutline: "轮廓视图",
  measurementHint: "按住 Alt/Option 可测量间距"
} as const

export { commandLabels, customCommandLabels }
