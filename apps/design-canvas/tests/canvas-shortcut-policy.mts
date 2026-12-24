import assert from "node:assert/strict"
import { isMutatingShortcut, pixsoShortcutAliases } from "../src/canvas-shortcut-policy"
const key = (key: string, init: Record<string, boolean> = {}) => ({ key, code: key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init }) as KeyboardEvent
assert.equal(isMutatingShortcut(key("Space")), false)
assert.equal(isMutatingShortcut(key("0", { metaKey: true })), false)
assert.equal(isMutatingShortcut(key("Delete")), true)
assert.equal(isMutatingShortcut(key("g", { metaKey: true })), true)
assert.equal(isMutatingShortcut(key("v")), false)
assert.equal(isMutatingShortcut(key("h")), false)
assert.equal(isMutatingShortcut(key("l", { shiftKey: true })), true)
assert.deepEqual(pixsoShortcutAliases, [
  ["Mod+Shift+U", "selection.booleanUnion"],
  ["Mod+Shift+S", "selection.booleanSubtract"],
  ["Mod+Shift+I", "selection.booleanIntersect"],
  ["Mod+Shift+X", "selection.booleanExclude"],
  ["Mod+E", "selection.flatten"],
  ["Mod+Shift+O", "selection.outlineStroke"],
  ["Shift+L", "CONNECTOR"]
])
console.log("canvas-shortcut-policy: ok")
