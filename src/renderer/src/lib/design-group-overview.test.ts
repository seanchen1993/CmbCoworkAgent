import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

describe("DesignGroupOverview export cancellation contract", () => {
  it("does not mark a canceled native picker as a failed export", () => {
    const source = readFileSync(resolve(process.cwd(), "src/renderer/src/components/design/DesignGroupOverview.tsx"), "utf8")
    expect(source).toContain("!result.success && !result.canceled")
  })
})
