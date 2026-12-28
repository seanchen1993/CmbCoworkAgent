import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  clampToolbarMenuPosition,
  pixsoAllToolsMenu,
  pixsoBooleanMenu,
  pixsoChartMenu,
  pixsoEditObjectMenu,
  pixsoShapesMenu,
  pixsoTextMenu,
  pixsoToolbarGroups,
  pixsoShortcutHints
} from "../src/canvas-toolbar-model"
import { canvasIconRegistry } from "../src/components/icons/canvas-icon-registry"

assert.equal(pixsoToolbarGroups.layout[0].tool, "FRAME")
assert.equal(pixsoToolbarGroups.shapes[0].tool, "RECTANGLE")
assert.equal(pixsoToolbarGroups.text[0].tool, "TEXT")
assert.deepEqual(pixsoChartMenu.map((item) => item.chartType), ["bar", "line", "area", "pie", "donut"])
assert.equal(pixsoShapesMenu.find((item) => item.action === "image")?.shortcut, "Ctrl Shift K")
assert.deepEqual(pixsoBooleanMenu.map((item) => item.command), [
  "selection.booleanUnion",
  "selection.booleanSubtract",
  "selection.booleanIntersect",
  "selection.booleanExclude",
  "selection.flatten"
])
assert.deepEqual(pixsoEditObjectMenu.map((item) => item.command ?? item.action), [
  "node-edit",
  "selection.outlineStroke",
  "selection.duplicate"
])
assert.ok(pixsoAllToolsMenu.some((item) => item.tool === "CONNECTOR"))
assert.equal(pixsoShortcutHints["selection.booleanUnion"], "Ctrl Shift U")
for (const name of ["chevronDownSmall", "chevronLeft", "frameHash", "polygonTriangle", "arrow", "image", "textSerif", "componentDiamonds", "booleanCombine", "booleanUnion", "booleanSubtract", "booleanIntersect", "booleanExclude", "booleanFlatten", "editObject", "maskHalf", "cropContent", "chartBar", "chartLine", "chartArea", "chartPie", "chartDonut"] as const) {
  assert.ok(canvasIconRegistry[name], `${name} icon missing`)
}
assert.equal(canvasIconRegistry.frameHash, "M5 2v12M11 2v12M2 5h12M2 11h12")
assert.equal(canvasIconRegistry.booleanUnion[0].d, "M3 3h7v3h3v7H6v-3H3z")
assert.equal(canvasIconRegistry.maskHalf[1].d, "M8 2a6 6 0 1 0 0 12a6 6 0 1 0 0-12M8 2v12")
assert.equal(canvasIconRegistry.editObject[1].d, "M2.2 2.2h2.6v2.6H2.2zM11.2 2.2h2.6v2.6h-2.6zM2.2 11.2h2.6v2.6H2.2zM11.2 11.2h2.6v2.6h-2.6z")
const toolbarStyles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8")
assert.match(toolbarStyles, /\.editor-toolbar-tools[\s\S]*?display: flex/)
assert.doesNotMatch(toolbarStyles, /grid-template-columns: minmax\(0, 1fr\) auto minmax\(0, 1fr\)/)
assert.match(toolbarStyles, /pixso-text-button[\s\S]*?width: auto/)
assert.match(toolbarStyles, /pixso-toolbar-more[\s\S]*?display: inline-flex/)
assert.match(toolbarStyles, /pixso-toolbar-more-menu[\s\S]*?position: absolute/)
const toolbarSource = readFileSync(new URL("../src/components/CanvasToolbar.ts", import.meta.url), "utf8")
assert.match(toolbarSource, /morePanelButton\("设计系统", "designSystem"\)/)
assert.match(toolbarSource, /secondaryPanelButton\("设计系统", "designSystem"\)/)
assert.doesNotMatch(toolbarSource, /(?:more|secondary)PanelButton\("令牌", "designSystem"\)/)
assert.match(toolbarStyles, /prototype-controls\[data-rulers-visible="true"\][\s\S]*?top: 28px/)
assert.deepEqual(
  clampToolbarMenuPosition({ left: 980, top: 700, right: 1000, bottom: 720 }, { width: 1000, height: 760 }, { width: 240, height: 120 }),
  { left: 752, top: 574 }
)
console.log("canvas-toolbar: ok")
