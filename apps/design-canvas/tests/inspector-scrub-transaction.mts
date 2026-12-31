import assert from "node:assert/strict"
import { createScrubTransaction } from "../src/components/inspector/inspector-edit"
const node = { id: "n", x: 10 }
const graph = { nodes: new Map([[node.id, node]]), getNode: () => node, updateNode: (_id: string, changes: Record<string, number>) => Object.assign(node, changes), closest: () => undefined }
const editor = { graph, state: { selectedIds: new Set(["n"]), currentPageId: "page" }, runLayoutForNode: () => undefined, requestRender: () => undefined, select: (ids: string[]) => { editor.state.selectedIds = new Set(ids) } }
let edits = 0
const adapter = { editor, ui: { readOnly: false, saving: false, replacing: false }, isLayerLocked: () => false, runEdit: (_label: string, fn: () => void) => { edits++; fn() } } as never
let tx = createScrubTransaction({ adapter, nodeId: "n", fields: { x: 10 }, label: "调整 X" })
tx.begin(); tx.preview(1); tx.commit(); assert.equal(node.x, 10); assert.equal(edits, 0)
tx = createScrubTransaction({ adapter, nodeId: "n", fields: { x: 10 }, label: "调整 X" })
tx.begin(); tx.preview(10); assert.equal(node.x, 15); assert.equal(edits, 0); tx.commit(); assert.equal(node.x, 15); assert.equal(edits, 1)
tx = createScrubTransaction({ adapter, nodeId: "n", fields: { x: 15 }, label: "调整 X" })
tx.begin(); tx.preview(10); assert.equal(node.x, 20); tx.cancel(); assert.equal(node.x, 15)
tx = createScrubTransaction({ adapter, nodeId: "n", fields: { opacity: 0.5 }, label: "调整不透明度", step: 0.005, min: 0, max: 1 })
tx.begin(); tx.preview(200); assert.equal(node.opacity, 1); tx.cancel(); assert.equal(node.opacity, 0.5)
console.log("inspector-scrub-transaction: ok")
