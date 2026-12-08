import { describe, expect, it } from "vitest"
import {
  normalizeImageInputLimits,
  resolveImageInputLimits,
  MAX_MODEL_REQUEST_IMAGE_BYTES,
  MAX_MODEL_REQUEST_BYTES
} from "./chat-image-budget"

describe("model image input limits", () => {
  it("keeps declarations optional while applying application protection", () => {
    expect(normalizeImageInputLimits(undefined)).toBeUndefined()
    expect(normalizeImageInputLimits({})).toBeUndefined()
    expect(resolveImageInputLimits(undefined)).toEqual({
      maxImages: 256,
      maxImageBytes: 2 * 1024 * 1024,
      maxRequestBytes: 32 * 1024 * 1024,
      estimatedTokensPerImage: 4096
    })
    expect(MAX_MODEL_REQUEST_IMAGE_BYTES).toBe(24 * 1024 * 1024)
    expect(MAX_MODEL_REQUEST_BYTES).toBe(32 * 1024 * 1024)
  })

  it.each([0, -1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "3", null])(
    "discards invalid declarations without losing other valid fields: %s",
    (value) => {
      expect(
        normalizeImageInputLimits({
          maxImages: value,
          maxImageBytes: value,
          maxRequestBytes: value,
          estimatedTokensPerImage: 8192,
          unknown: 3
        })
      ).toEqual({ estimatedTokensPerImage: 8192 })
      expect(normalizeImageInputLimits({ estimatedTokensPerImage: value })).toBeUndefined()
    }
  )

  it.each([null, [], true, "3", 3])("ignores non-object declarations: %s", (value) => {
    expect(normalizeImageInputLimits(value)).toBeUndefined()
  })

  it("honors smaller endpoint limits without weakening application protection", () => {
    expect(
      resolveImageInputLimits({
        maxImages: 2,
        maxImageBytes: 100,
        maxRequestBytes: 200,
        estimatedTokensPerImage: 8192
      })
    ).toEqual({
      maxImages: 2,
      maxImageBytes: 100,
      maxRequestBytes: 200,
      estimatedTokensPerImage: 8192
    })
    expect(
      resolveImageInputLimits({
        maxImages: 999,
        maxImageBytes: 99999999,
        maxRequestBytes: 99999999,
        estimatedTokensPerImage: 128
      })
    ).toEqual({
      maxImages: 256,
      maxImageBytes: 2 * 1024 * 1024,
      maxRequestBytes: 32 * 1024 * 1024,
      estimatedTokensPerImage: 128
    })
  })
})
