import assert from "node:assert/strict"
import type { Effect } from "@open-pencil/scene-graph"
import { createDefaultEffect, effectTypeOptions, progressiveBlurPatch, switchEffectType } from "../src/components/inspector/EffectsEditor"

assert.ok(effectTypeOptions.includes("FOREGROUND_BLUR"))
const base = { ...createDefaultEffect("LAYER_BLUR"), customUnknown: "kept" } as Effect & { customUnknown: string }
const glass = switchEffectType(base, "GLASS") as Effect & { customUnknown: string }
assert.equal(glass.glass?.depth, 8)
assert.equal(glass.progressive, undefined)
assert.equal(glass.customUnknown, "kept")
const blur = switchEffectType(glass, "FOREGROUND_BLUR")
assert.equal(blur.progressive?.endOffset.x, 1)
assert.equal(progressiveBlurPatch(blur, { startRadius: 4 }).progressive?.startRadius, 4)
const noise = switchEffectType(blur, "NOISE")
assert.equal(noise.noise?.noiseType, "MONOTONE")
assert.equal(noise.progressive, undefined)
console.log("effects-advanced: ok")
