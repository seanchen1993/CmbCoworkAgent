import assert from "node:assert/strict"
import { alignmentCellToProps, applySizingMode } from "../src/components/inspector/AutoLayoutEditor"
const node = { primaryAxisSizing: "FIXED" as const, counterAxisSizing: "FIXED" as const, layoutGrow: 0, layoutAlignSelf: "AUTO" as const }
assert.deepEqual(applySizingMode(node, "primary", "FILL"), { primaryAxisSizing: "FIXED", layoutGrow: 1 })
assert.deepEqual(applySizingMode(node, "counter", "FILL"), { counterAxisSizing: "FIXED", layoutAlignSelf: "STRETCH" })
assert.deepEqual(alignmentCellToProps(1, 2), { primaryAxisAlign: "MAX", counterAxisAlign: "CENTER" })
assert.deepEqual(alignmentCellToProps(0, 2, "VERTICAL"), { primaryAxisAlign: "MIN", counterAxisAlign: "MAX" })
assert.deepEqual(alignmentCellToProps(2, 0, "VERTICAL"), { primaryAxisAlign: "MAX", counterAxisAlign: "MIN" })
assert.equal("FILL", "FILL")
console.log("inspector-layout: ok")
