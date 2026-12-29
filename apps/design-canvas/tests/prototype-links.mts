import assert from "node:assert/strict"
import { resolvePrototypeTarget } from "../src/components/PrototypeLinks"

const node = { id: "session:local:frame" } as never
const graph = { getNode: (id: string) => id === node.id ? node : undefined }
assert.equal(resolvePrototypeTarget(graph, node.id).target, node.id)
assert.equal(resolvePrototypeTarget(graph, "session:local:missing").node, undefined)
console.log("prototype-links: ok")
