import type { SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import { instanceOverrideFields, recordInstanceOverride } from "@open-pencil/scene-graph/instances"
import type { createOpenPencilAdapter } from "../../openpencil-adapter"

type Adapter = ReturnType<typeof createOpenPencilAdapter>

export function applyInstanceSafeNodeChanges(
  graph: SceneGraph,
  nodeId: string,
  changes: Partial<SceneNode>
): boolean {
  const node = graph.getNode(nodeId)
  if (!node || !Object.keys(changes).length) return false
  const overridden = instanceOverrideFields(node, changes)
  graph.updateNode(nodeId, changes)
  recordInstanceOverride(graph, nodeId, overridden)
  return true
}

export function runInspectorEdit<T>(adapter: Adapter, label: string, edit: () => T): T | undefined {
  const { editor, ui } = adapter
  if (ui.readOnly || ui.saving || ui.replacing || editor.state.editingTextId) return undefined
  for (const id of editor.state.selectedIds) if (adapter.isLayerLocked(id)) return undefined
  return adapter.runEdit(label, edit)
}

export function resizeWithAspectRatio(width: number, height: number, axis: "width" | "height", value: number): { width: number; height: number } {
  if (axis === "width") return { width: value, height: width > 0 ? value * height / width : height }
  return { height: value, width: height > 0 ? value * width / height : width }
}

export function independentCornerPatch(radius: number, enabled: boolean): Partial<SceneNode> {
  return enabled ? { independentCorners: true, topLeftRadius: radius, topRightRadius: radius, bottomRightRadius: radius, bottomLeftRadius: radius } : { independentCorners: false }
}

export interface ScrubModifiers { shiftKey?: boolean; altKey?: boolean }

export interface ScrubTransaction<T extends Record<string, number>> {
  begin(): void
  preview(dx: number, modifiers?: ScrubModifiers): void
  commit(): void
  cancel(): void
  dispose(): void
}

export function createScrubTransaction<T extends Record<string, number>>(options: {
  adapter: Adapter
  nodeId: string
  fields: T
  label: string
  step?: number
  min?: number
  max?: number
  onPreview?: (values: T) => void
}): ScrubTransaction<T> {
  const { adapter, nodeId } = options
  const { editor } = adapter
  const original = { ...options.fields }
  let current = { ...original }
  let started = false
  let moved = false
  let disposed = false
  const selection = [...editor.state.selectedIds]
  const render = () => {
    editor.runLayoutForNode(editor.state.currentPageId)
    editor.requestRender()
  }
  const restore = () => {
    // Preview values are deliberately outside the history stack. Restoring them directly also
    // avoids creating instance overrides before the user commits the scrub.
    editor.graph.updateNode(nodeId, original)
    editor.select(selection)
    render()
  }
  const blocked = () => adapter.ui.readOnly || adapter.ui.saving || adapter.ui.replacing || adapter.isLayerLocked(nodeId)
  const transaction: ScrubTransaction<T> = {
    begin() {
      if (disposed || blocked()) return
      started = true
    },
    preview(dx, modifiers = {}) {
      if (!started || disposed || blocked()) {
        if (started && blocked()) transaction.cancel()
        return
      }
      if (Math.abs(dx) < 2) return
      moved = true
      const multiplier = modifiers.shiftKey ? 10 : modifiers.altKey ? 0.1 : 1
      const next = { ...original }
      for (const field of Object.keys(original) as Array<keyof T>) {
        const value = original[field] + dx * (options.step ?? 0.5) * multiplier
        const clamped = Math.round(Math.min(options.max ?? Infinity, Math.max(options.min ?? -Infinity, value)) * 100) / 100
        ;(next as Record<keyof T, number>)[field] = clamped
      }
      current = next
      editor.graph.updateNode(nodeId, next)
      render()
      options.onPreview?.(next)
    },
    commit() {
      if (!started || disposed) return
      if (!moved) {
        transaction.dispose()
        return
      }
      restore()
      const finalValues = { ...current }
      runInspectorEdit(adapter, options.label, () => {
        applyInstanceSafeNodeChanges(editor.graph, nodeId, finalValues)
        editor.select(selection)
      })
      transaction.dispose()
    },
    cancel() {
      if (!started || disposed) return
      restore()
      transaction.dispose()
    },
    dispose() {
      disposed = true
      started = false
    }
  }
  return transaction
}
