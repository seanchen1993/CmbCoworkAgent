import { describe, expect, it } from "vitest"
import {
  attachmentSourceBudgetError, MAX_ATTACHMENT_TOTAL_BYTES, MAX_ATTACHMENT_FILE_BYTES
} from "./file-attachment"

describe("attachment source allocation budget", () => {
  it("admits four small images and checks the complete source batch before reading it", () => {
    expect(attachmentSourceBudgetError(Array.from({ length: 4 }, () => ({ size: 1024 })))).toBeUndefined()
    expect(attachmentSourceBudgetError([{ size: MAX_ATTACHMENT_TOTAL_BYTES }])).toBeUndefined()
    expect(attachmentSourceBudgetError([{ size: MAX_ATTACHMENT_TOTAL_BYTES }], 1)).toContain("32 MiB")
    expect(attachmentSourceBudgetError(Array.from({ length: 7 }, () => ({ size: MAX_ATTACHMENT_FILE_BYTES })))).toContain("32 MiB")
  })

  it("rejects invalid restored sizes and an already exhausted budget", () => {
    for (const size of [-1, NaN, Infinity, 1.5])
      expect(attachmentSourceBudgetError([{ size }])).toContain("无效")
    expect(attachmentSourceBudgetError([], MAX_ATTACHMENT_TOTAL_BYTES + 1)).toContain("32 MiB")
  })
})
