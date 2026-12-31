import type { Editor } from "@open-pencil/core"
import type { SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import { getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"
import { computeBounds } from "@open-pencil/scene-graph/geometry"
import type { CanvasBounds, CanvasImportFocus } from "../../../src/shared/design-canvas"

function visibleRoot(node: SceneNode) {
  return node.visible && node.opacity > 0 && (node.width > 0 || node.height > 0)
}

export function firstImportPage(graph: SceneGraph) {
  const pages = graph.getPages()
  return pages.find((page) => graph.getChildren(page.id).some(visibleRoot)) ?? pages[0]
}

function importBounds(editor: Editor, focus: CanvasImportFocus) {
  const { graph, state } = editor
  const ids = focus === "page" ? graph.getNode(state.currentPageId)?.childIds : focus.nodeIds
  const boxes: CanvasBounds[] = []
  for (const id of ids ?? []) {
    const node = graph.getNode(id)
    if (!node || node.parentId !== state.currentPageId || !visibleRoot(node)) continue
    const box = getAxisAlignedWorldBounds(node, graph)
    if ([box.x, box.y, box.width, box.height].every(Number.isFinite)) boxes.push(box)
  }
  return boxes.length ? computeBounds(boxes) : undefined
}

/** Keep the fit pending through the native view's initial resize, never through a user gesture. */
export function createImportViewport(editor: Editor) {
  let pending: CanvasBounds | undefined
  let frame: number | undefined
  let fitting = false

  function stopTimer() {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
  }

  function cancel() {
    stopTimer()
    pending = undefined
  }

  function fit() {
    if (!pending) return
    stopTimer()
    const { width, height } = editor.getViewportSize()
    const chrome = editor.getViewportChrome()
    const available = Math.min(
      width - chrome.left - chrome.right,
      height - chrome.top - chrome.bottom
    )
    // Electron uses a 1px placeholder while the workspace has no usable dimensions.
    if (available <= 1) return
    const margin = Math.min(32, available / 4)
    const { x, y, width: w, height: h } = pending
    fitting = true
    try {
      editor.zoomToBounds(x, y, x + w, y + h, {
        insets: { left: margin, right: margin, top: margin, bottom: margin },
        maxZoom: 1
      })
    } finally {
      fitting = false
    }
    // The surface reports ResizeObserver measurements on the next animation frame.
    // Only retire the request after a full visible frame without another measurement.
    if (typeof document !== "undefined" && !document.hidden) {
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (!document.hidden) cancel()
        })
      })
    }
  }

  return {
    cancel,
    fit,
    get fitting() {
      return fitting
    },
    focus(target: CanvasImportFocus) {
      pending = importBounds(editor, target)
      if (!pending && target === "page") editor.centerOn(0, 0, 1)
      else fit()
    },
    resize(width: number, height: number) {
      editor.setViewportSize(Math.max(1, width), Math.max(1, height))
      fit()
    }
  }
}
