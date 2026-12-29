import assert from "node:assert/strict"
import { parseCanvasPaint } from "../../../src/shared/design-canvas-paint"
import { describePaint } from "../src/components/PaintEditor"

const image = {
  type: "IMAGE" as const,
  color: { r: 1, g: 1, b: 1, a: 1 },
  opacity: 0.8,
  visible: true,
  imageHash: "asset-hash",
  imageScaleMode: "CROP" as const,
  imageTransform: { m00: 0.8, m01: 0, m02: 0.1, m10: 0, m11: 0.8, m12: 0.1 },
  imageRotation: 90,
  filters: { exposure: 0.2, contrast: -0.1, saturation: 0.4 }
}
const described = describePaint(image)
assert.equal(described.type, "IMAGE")
if (described.type !== "IMAGE") throw new Error("expected image paint")
assert.equal(described.imageHash, image.imageHash)
assert.equal(described.imageScaleMode, image.imageScaleMode)
assert.deepEqual(described.imageTransform, image.imageTransform)
assert.equal(described.imageRotation, image.imageRotation)
assert.deepEqual(described.filters, image.filters)
assert.deepEqual(parseCanvasPaint(described), described)
assert.throws(() => parseCanvasPaint({ ...described, imageHash: "" }))
assert.throws(() => parseCanvasPaint({ ...described, filters: { exposure: 2 } }))
assert.throws(() => parseCanvasPaint({ ...described, imageRotation: 45 }))
console.log("inspector-image-fill-roundtrip: ok")
