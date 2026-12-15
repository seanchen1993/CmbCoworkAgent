import { describe, expect, it } from "vitest"
import { samplingFields, topKModelKwargs } from "./sampling-params"

describe("optional sampling fields", () => {
  it("omits unset settings independently", () => {
    expect(samplingFields({})).toEqual({})
    expect(samplingFields({ topP: 0.8 })).toEqual({ topP: 0.8 })
    expect(topKModelKwargs()).toEqual({})
    expect(topKModelKwargs(0)).toEqual({ top_k: 0 })
  })
})
