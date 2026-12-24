import assert from "node:assert/strict"
import { createDefaultEffect, switchEffectType, updateEffectAt } from "../src/components/inspector/EffectsEditor"
const types = ["DROP_SHADOW", "INNER_SHADOW", "LAYER_BLUR", "BACKGROUND_BLUR"] as const
for (const type of types) { const effect = createDefaultEffect(type); assert.equal(effect.type, type); assert.equal(effect.spread, 0); assert.equal(effect.color.a, .25); assert.equal(effect.visible, true) }
const base = createDefaultEffect("DROP_SHADOW")
const blur = switchEffectType({ ...base, radius: 20, spread: 4 }, "LAYER_BLUR")
assert.equal(blur.radius, 20); assert.equal(blur.spread, 4)
assert.equal(updateEffectAt([base], 0, { visible: false })[0].visible, false)
console.log("inspector-effects: ok")
