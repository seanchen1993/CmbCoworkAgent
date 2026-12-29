import { describe, expect, it } from "vitest"
import { KEEP_ALL_PAGES_OPTION, createStageMinusOneGate, createStageTwoGate, validateStageTwoSelection } from "./design-question-gates"

describe("design question gates", () => {
  it("provides exactly three Stage -1 modes", () => {
    expect(createStageMinusOneGate().questions[0].options).toHaveLength(3)
  })
  it("requires a non-empty Stage 2 selection and supports explicit keep-all", () => {
    expect(createStageTwoGate(["a", "b"])?.questions[0].options.at(-1)?.label).toBe("保留全部")
    expect(() => validateStageTwoSelection([], ["a", "b"])).toThrow()
    expect(validateStageTwoSelection([KEEP_ALL_PAGES_OPTION], ["a", "b"])).toEqual(["a", "b"])
  })
})

