import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

for (const file of ["DesignSystemPanel.ts", "ComponentsPanel.ts", "LayersPanel.ts", "GuideControls.ts"]) {
  const source = readFileSync(new URL(`../src/components/${file}`, import.meta.url), "utf8")
  assert.doesNotMatch(source, /window\.prompt/)
  assert.match(source, /CanvasInputDialog/)
  assert.match(source, /dialog\.value \? dialog\.value\.submit\(values\) : false/)
  assert.doesNotMatch(source, /dialog\.value\?\.submit\(values\) \?\? false/)
}
const dialog = readFileSync(new URL("../src/components/CanvasInputDialog.ts", import.meta.url), "utf8")
assert.match(dialog, /role: "dialog"/)
assert.match(dialog, /确定/)
console.log("canvas-input-dialog: ok")
