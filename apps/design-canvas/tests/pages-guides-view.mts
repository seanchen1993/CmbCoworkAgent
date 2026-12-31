import assert from "node:assert/strict"
import { createDefaultEditorState, createDocumentGraph, createEditor } from "@open-pencil/core"
import { canDeletePage, duplicatePageName } from "../src/components/LayersPanel"
import { readShowRulers } from "../src/components/ThemedCanvasSurface"
import { viewToggleLabel } from "../src/components/ViewMenu"

const graph = createDocumentGraph("design", "light")
const editor = createEditor({ graph, state: createDefaultEditorState(graph.getPages()[0].id) })
try {
  const first = graph.getPages()[0]
  const added = editor.recordEdit({ label: "add page", ownStep: true }, () => editor.addPage("Second"))
  assert.equal(graph.getPages().length, 2)
  editor.renamePage(added, "Renamed")
  assert.equal(graph.getNode(added)?.name, "Renamed")
  const page = graph.getNode(added)!
  const child = graph.createNode("RECTANGLE", page.id, { name: "Child" })
  const originalIds = new Set([page.id, child.id])
  const duplicate = editor.recordEdit({ label: "duplicate page", ownStep: true }, () => {
    const copy = editor.addPage(duplicatePageName(page.name, graph.getPages().map((item) => item.name)))
    const cloned = graph.createNode("RECTANGLE", copy, { name: child.name })
    return { copy, cloned }
  })
  assert.ok(duplicate)
  assert.equal(graph.getPages().length, 3)
  assert.equal(graph.getNode(duplicate!.copy)?.name, "Renamed 副本")
  assert.ok(!originalIds.has(duplicate!.copy) && !originalIds.has(duplicate!.cloned))
  assert.equal(canDeletePage(2), true)
  assert.equal(canDeletePage(1), false)
  editor.deletePage(first.id)
  assert.equal(graph.getPages().length, 2)
  editor.deletePage(graph.getPages()[0].id)
  editor.deletePage(graph.getPages()[0].id)
  assert.equal(graph.getPages().length, 1)
  const state = { showRulers: true, showPixelGrid: true, showSizeLabels: true }
  assert.equal(readShowRulers(state), true)
  state.showRulers = false
  assert.equal(readShowRulers(state), false)
  state.showPixelGrid = false
  state.showSizeLabels = false
  assert.equal(state.showPixelGrid, false)
  assert.equal(state.showSizeLabels, false)
  assert.equal(viewToggleLabel("showRulers"), "标尺")
  assert.equal(viewToggleLabel("showPixelGrid"), "像素网格")
  const owner = graph.getPages()[0]
  const guide = editor.addGuide(owner.id, "x", 120)
  assert.ok(guide)
  assert.equal(owner.guides.length, 1)
  assert.equal(editor.removeGuide(owner.id, guide!), true)
  assert.equal(owner.guides.length, 0)
  editor.addGuide(owner.id, "x", 10)
  editor.addGuide(owner.id, "y", 20)
  editor.recordEdit({ label: "clear guides", ownStep: true }, () => graph.updateNode(owner.id, { guides: [] }))
  assert.equal(owner.guides.length, 0)
  editor.undoAction()
  assert.equal(owner.guides.length, 2)
  editor.redoAction()
  assert.equal(owner.guides.length, 0)
  console.log("pages-guides-view: ok")
} finally {
  editor.dispose()
}
