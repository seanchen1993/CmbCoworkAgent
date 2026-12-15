import { describe, expect, it, vi } from "vitest"
import { modelAttachmentTextBudget } from "./attachment-text-budget"

vi.mock("./registry", () => ({
  getModelConfigByRef(id: string) {
    if (id === "unavailable") throw new Error()
    if (id === "unknown") return null
    return { maxTokens: Number(id), maxOutputTokens: 2048, imageInputLimits: { estimatedTokensPerImage: 128 } }
  }
}))

describe("attachment text context sizing", () => {
  const endpoint = { modelId: "64000", capability: "vision" as const }

  it("accounts for output, safety, prior input, prompt and effective pixels", () => {
    expect(modelAttachmentTextBudget(endpoint, 0)).toBe(46_713)
    expect(modelAttachmentTextBudget(endpoint, 20, 3000, 20_000)).toBe(35_392)
    expect(modelAttachmentTextBudget({ ...endpoint, capability: "text" }, 20, 3000, 20_000)).toBe(37_952)
    expect(modelAttachmentTextBudget(endpoint, 256)).toBe(24_000)
    expect(modelAttachmentTextBudget(endpoint, 0, 20, 80_000)).toBe(0)
    expect(modelAttachmentTextBudget(endpoint, 0, 20, 0, 16_000)).toBe(10_752)
    expect(modelAttachmentTextBudget({ ...endpoint, modelId: "500000" }, 0)).toBe(96_000)
  })

  it("retains the original extraction limit without a reliable context declaration", () => {
    for (const modelId of ["", "unknown", "unavailable", "2000"]) {
      expect(modelAttachmentTextBudget({ ...endpoint, modelId }, 1)).toBe(24_000)
    }
    expect(modelAttachmentTextBudget({ ...endpoint, capability: "catalog-unavailable" }, 0)).toBe(24_000)
  })
})
