import { describe, expect, it } from "vitest"
import { imageInputLimitsToForm, parseImageInputLimitsForm } from "./image-input-limits-form"

describe("image limit advanced form", () => {
  it("round trips every optional declaration without adding limits to empty fields", () => {
    expect(parseImageInputLimitsForm(imageInputLimitsToForm())).toEqual({ limits: undefined })
    const limits = {
      maxImages: 7,
      maxImageBytes: 2000000,
      maxRequestBytes: 8000000,
      estimatedTokensPerImage: 8192
    }
    expect(parseImageInputLimitsForm(imageInputLimitsToForm(limits))).toEqual({ limits })
    expect(parseImageInputLimitsForm(imageInputLimitsToForm({ maxImages: 2 }))).toEqual({
      limits: { maxImages: 2 }
    })
  })

  it.each(["0", "-1", "1.5", "Infinity", "1e3", "3 images", "9007199254740992"])(
    "reports invalid entered limits instead of saving them: %s",
    (value) => {
      for (const key of Object.keys(imageInputLimitsToForm())) {
        expect(
          parseImageInputLimitsForm({ ...imageInputLimitsToForm(), [key]: value }).error
        ).toContain("必须为正安全整数")
      }
    }
  )

  it("allows clearing or surrounding whitespace", () => {
    expect(parseImageInputLimitsForm({ ...imageInputLimitsToForm(), maxImages: "  " })).toEqual({
      limits: undefined
    })
    expect(parseImageInputLimitsForm({ ...imageInputLimitsToForm(), maxImages: " 4 " })).toEqual({
      limits: { maxImages: 4 }
    })
  })
})
