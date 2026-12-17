import { afterEach, expect, it, vi } from "vitest"
import { attachmentV2WriteEnabled, legacyLiteralAttachmentError, type AttachmentWriteEntry } from "./attachment-write-rollout"
import { getQueuedDisplayContent, getQueuedModelContent } from "./queued-message-content"
import type { QueuedMessage } from "../types"

afterEach(() => vi.unstubAllGlobals())

const entries: AttachmentWriteEntry[] = ["ordinary", "project", "feature", "bot-private", "bot-group", "bot-new"]

it.each(entries)("can roll back %s independently without changing other entry points", entry => {
  vi.stubGlobal("window", { api: { disabledAttachmentV2Writes: "  " + entry + "  " } })
  expect(entries.filter(name => !attachmentV2WriteEnabled(name))).toEqual([entry])
})

it("restores old and new queue bodies and previews after a full rollback", () => {
  vi.stubGlobal("window", { api: { disabledAttachmentV2Writes: "all" } })
  expect(entries.every(name => !attachmentV2WriteEnabled(name))).toBe(true)
  const file = { attachmentId: "receipt", filename: "keep.txt", filePath: "", content: "MIDDLE", mimeType: "text/plain", size: 6, truncated: false }
  const frozen: QueuedMessage = { id: "draft", text: "LEFTRIGHT", created_at: new Date(), updated_at: new Date(),
    attachmentInputs: { files: [file], userText: "LEFTRIGHT", allowTextOnly: false,
      partsV2: [{ type: "text", text: "LEFT" }, { type: "attachment", attachmentId: "receipt" }, { type: "text", text: "RIGHT" }] } }
  const restored = JSON.parse(JSON.stringify(frozen))
  expect(getQueuedModelContent(restored)).toMatch(/LEFT[\s\S]*MIDDLE[\s\S]*RIGHT/)
  expect(getQueuedDisplayContent(restored)).toMatch(/LEFT[\s\S]*keep\.txt[\s\S]*RIGHT/)
  const legacy = { ...restored, attachmentInputs: undefined, attachmentModelBlocks: "legacy block", attachmentDisplayPrefix: "legacy preview" }
  expect(getQueuedModelContent(legacy)).toBe("LEFTRIGHTlegacy block")
  expect(getQueuedDisplayContent(legacy)).toBe("legacy preview\n\nLEFTRIGHT")
})

it("protects only literal text that would become a legacy attachment", () => {
  expect(legacyLiteralAttachmentError('quote <attachment filename="fake"/>')).toContain("草稿已保留")
  expect(legacyLiteralAttachmentError("mention <attachment> or [附件 1]")).toBeUndefined()
  vi.stubGlobal("window", { api: {} })
  expect(entries.every(attachmentV2WriteEnabled)).toBe(true)
})
