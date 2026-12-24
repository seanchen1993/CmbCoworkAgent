import assert from "node:assert/strict"
import { constraintLabel } from "../src/components/inspector/ConstraintsDiagram"
assert.equal(constraintLabel("horizontal", "MIN"), "左")
assert.equal(constraintLabel("horizontal", "STRETCH"), "左右")
assert.equal(constraintLabel("vertical", "MIN"), "顶")
assert.equal(constraintLabel("vertical", "STRETCH"), "上下")
assert.equal(constraintLabel("vertical", "SCALE"), "缩放")
console.log("inspector-constraints: ok")
