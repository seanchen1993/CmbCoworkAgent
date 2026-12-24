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

export { commandLabels, customCommandLabels }
