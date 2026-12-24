import assert from "node:assert/strict"
import { commandEnabled, commandLabel, runCanvasCommand } from "../src/canvas-command-registry"
const calls: string[] = []
const adapter = { ui: { saving: false, readOnly: false, replacing: false, canUndo: true, canRedo: true }, history: (action: string) => calls.push(action) } as never
let ran = ""
assert.equal(commandLabel("selection.group"), "编组")
assert.equal(commandLabel("selection.booleanUnion"), "联集")
assert.equal(commandEnabled(adapter, "edit.undo"), true)
assert.equal(runCanvasCommand(adapter, "edit.undo", (id) => { ran = id }), true)
assert.equal(runCanvasCommand(adapter, "edit.redo", (id) => { ran = id }), true)
assert.deepEqual(calls, ["undo", "redo"])
assert.equal(runCanvasCommand(adapter, "selection.delete", (id) => { ran = id }), true)
assert.equal(ran, "selection.delete")
adapter.ui.saving = true
assert.equal(runCanvasCommand(adapter, "selection.delete", () => { throw new Error("blocked") }), false)
assert.equal(runCanvasCommand(adapter, "view.zoomFit", (id) => { ran = id }), true)
assert.equal(ran, "view.zoomFit")
console.log("canvas-command-registry: ok")
