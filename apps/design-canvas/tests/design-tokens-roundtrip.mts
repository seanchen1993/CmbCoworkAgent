import assert from "node:assert/strict"
import { parseDesignTokenInput } from "../src/components/DesignSystemPanel"

const source = { color: { primary: { "$type": "color", "$value": "#3366ff" } } }
assert.deepEqual(parseDesignTokenInput(JSON.stringify(source)), source)
assert.throws(() => parseDesignTokenInput("{"), /JSON/)
assert.throws(() => parseDesignTokenInput("[]"), /对象/)
console.log("design-tokens-roundtrip: ok")
