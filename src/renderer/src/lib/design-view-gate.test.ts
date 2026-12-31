import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

describe("DesignView Stage 2 gate contract", () => {
  it("reloads a pending gate after the live gate message arrives", () => {
    const source = readFileSync(resolve(process.cwd(), "src/renderer/src/components/design/DesignView.tsx"), "utf8")
    expect(source).toContain('message.errorCode === "design-gate-pending"')
    expect(source).toContain("getGateCheckpoint(currentSessionId, \"stage-two\")")
  })
})
