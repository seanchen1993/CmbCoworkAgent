import assert from "node:assert/strict"
import type { CanvasDiagnostic } from "../../../src/shared/design-canvas"
import { diagnosticFocusMessage, filterDiagnostics, formatDiagnosticsReport } from "../src/components/ImportDiagnosticsPanel"

const items: CanvasDiagnostic[] = [
  { code: "A", severity: "error", message: "missing image", nodeId: "node-a", pageId: "page-a" },
  { code: "B", severity: "warning", message: "fallback font" },
  { code: "C", severity: "info", message: "normalized geometry" }
]
assert.equal(filterDiagnostics(items, "all").length, 3)
assert.deepEqual(filterDiagnostics(items, "error"), [items[0]])
assert.deepEqual(filterDiagnostics(items, "warning"), [items[1]])
assert.match(formatDiagnosticsReport(items), /\[ERROR\] A: missing image \(node node-a\) \(page page-a\)/)
assert.match(formatDiagnosticsReport(items), /fallback font/)
assert.equal(diagnosticFocusMessage(true), undefined)
assert.equal(diagnosticFocusMessage(false), "诊断关联的图层已不存在")
console.log("import-diagnostics: ok")
