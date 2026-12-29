import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
const source = readFileSync(new URL("../src/components/PaintEditor.ts", import.meta.url), "utf8")
assert.match(source, /class: "paint-editor"/)
assert.match(source, /h\("legend", title\[props\.target\]\)/)
assert.match(source, /添加绘制/)
for (const type of ["SOLID", "GRADIENT_LINEAR", "GRADIENT_RADIAL", "GRADIENT_ANGULAR", "GRADIENT_DIAMOND"]) assert.match(source, new RegExp(type))
assert.doesNotMatch(source, /绘制不透明度/)
assert.doesNotMatch(source, /移除绘制/)
console.log("inspector-paint-e2e-contract: ok")
