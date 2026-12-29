import assert from "node:assert/strict"
import { componentActionAvailability, instanceOverrideCount } from "../src/components/ComponentsPanel"

assert.deepEqual(componentActionAvailability({ type: "INSTANCE" } as never), { create: true, detach: true, main: true, variant: true })
assert.equal(componentActionAvailability({ type: "RECTANGLE" } as never).detach, false)
assert.equal(instanceOverrideCount({ instanceOverrides: { self: new Map([["fills", true]]), descendants: new Map([["child", new Map([["text", true]])]]) } }), 2)
assert.equal(instanceOverrideCount(undefined), 0)
console.log("components-variants: ok")
