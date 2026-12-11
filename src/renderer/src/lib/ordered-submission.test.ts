import { describe, expect, it } from "vitest"
import type { FileAttachment } from "../../../shared/file-attachment"
import { replaceSubmissionText, resolveSubmissionParts } from "./ordered-submission"

const file = (id: string, path: string): FileAttachment => ({
  attachmentId: id, filePath: path, filename: "notes.txt", content: "author",
  mimeType: "text/plain", size: 6, truncated: false
})

describe("ordered submission", () => {
  it("binds a resolved mention at its edited position using the full path", () => {
    const text = "左 @b/notes.txt 右"
    const parts = resolveSubmissionParts([{ type: "text", text }], [
      file("mentioned", "/work/b/notes.txt"), file("old", "/work/a/notes.txt")
    ], text, [{ start: 1, end: text.indexOf(" 右"), text: " b/notes.txt" }], "/work")
    expect(parts).toEqual([
      { type: "text", text: "左 " }, { type: "attachment", attachmentId: "mentioned" },
      { type: "text", text: " 右" }, { type: "attachment", attachmentId: "old" }
    ])
  })

  it("trims both ends without moving interior references", () => {
    const photo = { type: "attachment", attachmentId: "photo" } as const
    expect(replaceSubmissionText([{ type: "text", text: "  左" }, photo,
      { type: "text", text: "右  " }], "左右")).toEqual([
      { type: "text", text: "左" }, photo, { type: "text", text: "右" }
    ])
  })

  it("preserves neighboring anchors when a queued text suffix changes", () => {
    const selection = { type: "attachment", attachmentId: "same-name" } as const
    expect(replaceSubmissionText([{ type: "text", text: "😄" }, selection,
      { type: "text", text: "old" }], "😄新")).toEqual([
      { type: "text", text: "😄" }, selection, { type: "text", text: "新" }
    ])
  })
})
