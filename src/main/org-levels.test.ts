import { describe, expect, it } from "vitest"
import { deriveUpperOrgLv1FromPath } from "./org-levels"

describe("deriveUpperOrgLv1FromPath", () => {
  it("uses the leaf organization for paths outside information technology", () => {
    expect(deriveUpperOrgLv1FromPath("总行/零售客群部/系统平台产品团队")).toBe("系统平台产品团队")
    expect(deriveUpperOrgLv1FromPath("系统平台产品团队")).toBe("系统平台产品团队")
  })
})
