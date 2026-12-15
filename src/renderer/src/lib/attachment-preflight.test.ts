import { describe, expect, it, vi } from "vitest"
import { ordinarySubmissionFile, attachmentUserText, authorizeAttachmentDelivery, deliveryScope, deliveryReceiptLabel, describeDelivery, describeRecipientDelivery, confirmTextDelivery,
  inspectAttachmentDelivery, reviewAttachmentChange, sameDeliveryScope } from "./attachment-preflight"
import { summarizeAttachmentFiles, type AttachmentDeliveryScope } from "../../../shared/attachment-delivery"

const text: AttachmentDeliveryScope = { version: 1, mode: "text", capability: "text", modelId: "m", omittedImages: 20 }
const recipient = [{ botId: "b", scope: text }]

it("sends detached Bot text beside an ordinary image without carrying the Bot's original", async () => {
  const { validateOrdinaryAttachmentInputs } = await import("../../../shared/ordinary-attachment-delivery")
  const { compileAttachmentMessageV2 } = await import("../../../shared/attachment-message-v2")
  const source = { botInputId: "retained-id", attachmentId: "doc", filename: "existing.md",
    filePath: "/private/original", size: 13, truncated: false,
    content: 'Original file retained at "/private/original".\n\nOriginal text',
    mimeType: "text/plain", draftJobId: "private-job" }
  const image = { attachmentId: "img", filename: "photo.png", filePath: "", content: "",
    size: 42, mimeType: "image/webp", truncated: false,
    image: { id: crypto.randomUUID(), filename: "photo.png", width: 3, height: 4, draftWorkspace: "" } }
  const files = [source, image].map(ordinarySubmissionFile)
  const partsV2 = [{ type: "text" as const, text: "left" }, { type: "attachment" as const, attachmentId: "doc" },
    { type: "attachment" as const, attachmentId: "img" }]
  validateOrdinaryAttachmentInputs({ files, userText: "left", allowTextOnly: false, partsV2 })
  expect(files[1]).toBe(image)
  expect(JSON.stringify(files)).not.toMatch(/retained-id|private|botInputId/)
  expect(source.filePath).toBe("/private/original")
  expect(files[0].content).toBe("Original text")
  for (const prefix of ["Original file retained in your workspace: ", "Original file retained at "]) {
    const ref = prefix + JSON.stringify(source.filePath) + "."
    expect(ordinarySubmissionFile({ ...source, content: ref + "\n\nDetail" }).content).toBe("Detail")
    expect(() => ordinarySubmissionFile({ ...source, content: ref })).toThrow("没有可转交的正文")
    expect(() => ordinarySubmissionFile({ ...source, content: ref.slice(0, -4), truncated: true }))
      .toThrow("没有可转交的正文")
    // Remove a single proven reference. A matching example in authored text stays literal.
    expect(ordinarySubmissionFile({ ...source, content: ref + "\n\n" + ref }).content).toBe(ref)
  }
  expect(compileAttachmentMessageV2(partsV2, files).message).toMatch(/left[\s\S]*Original text[\s\S]*image:/)
  expect(() => ordinarySubmissionFile({ ...source, embeddedImageCount: 1 })).toThrow("重新添加")
  expect(() => ordinarySubmissionFile({ ...source, mimeType: "image/png" })).toThrow("重新添加")
})

describe("renderer attachment delivery decisions", () => {
  it("does not claim a model limitation for a plain text attachment", () => {
    expect(describeDelivery({ ...text, omittedImages: 0, capability: "vision" })).toBe("文字和可读附件")
  })

  it("requires consent before sending text-only to an undeclared endpoint", async () => {
    const check = vi.fn(async (allow: boolean) => {
      if (!allow) throw new Error("模型未声明图片能力")
      return recipient
    })
    const cancel = vi.fn(() => false)
    await expect(authorizeAttachmentDelivery(check, cancel)).rejects.toThrow("草稿已保留")
    expect(cancel).toHaveBeenCalledWith(recipient)
    await expect(authorizeAttachmentDelivery(check, () => true)).resolves.toEqual({ recipients: recipient, allowTextOnly: true })
    expect(check.mock.calls).toEqual([[false], [true], [false], [true]])
  })
  it("does not prompt for text documents already authorized, or offer an empty send", async () => {
    const confirm = vi.fn(() => true)
    await expect(authorizeAttachmentDelivery(async () => recipient, confirm)).resolves.toMatchObject({ allowTextOnly: false })
    await expect(authorizeAttachmentDelivery(async () => { throw Error("无正文") }, confirm)).rejects.toThrow("无正文")
    expect(confirm).not.toHaveBeenCalled()
  })
  it("shows each actual file decision per endpoint and freezes only the delivery scope", async () => {
    const doc = { filename: "same.docx", mimeType: "application/docx", filePath: "", size: 2, truncated: false,
      content: "Row 2", embeddedImageCount: 2, textSource: { firstAuthorOffset: 0 } }
    const files = [doc, { ...doc, filename: "chart.png", mimeType: "image/png", botInputId: "input-1",
      embeddedImageCount: 0, content: "" }, { ...doc, embeddedImageCount: 4, textSource: { firstAuthorOffset: null } }]
    const textScope = { ...text, omittedImages: 7 }
    const vision = { ...text, modelId: "vision", mode: "images", capability: "vision", omittedImages: 0 } as const
    const recipients = [{ botId: "a", scope: vision, fileSummaries: summarizeAttachmentFiles(files, vision) },
      { botId: "b", scope: textScope, fileSummaries: summarizeAttachmentFiles(files, textScope) }]
    const confirm = vi.fn(() => true)
    vi.stubGlobal("window", { confirm })
    try {
      const planned = await authorizeAttachmentDelivery(async yes => {
        if (!yes) throw Error("confirm mixed delivery")
        return recipients
      }, value => confirmTextDelivery(value, id => id.toUpperCase()))
      expect(planned).toEqual({ allowTextOnly: true, recipients: [{ botId: "a", scope: vision }, { botId: "b", scope: textScope }] })
      const lines = (confirm.mock.calls[0] as unknown as [string])[0].split("\n")
      expect(lines.slice(0, 4)).toEqual(["A：正文和图片", "附件 1 · same.docx — 发送文档内容和 2 张图",
        "附件 2 · chart.png — 发送独立图片", "附件 3 · same.docx — 发送文档内容和 4 张图"])
      expect(lines.slice(4, 8)).toEqual(["B：" + describeDelivery(textScope),
        "附件 1 · same.docx — 仅发送正文和表格，省略 2 张图", "附件 2 · chart.png — 完全跳过独立图片，省略 1 张图",
        "附件 3 · same.docx — 完全跳过纯图文档，省略 4 张图"])
      expect(describeRecipientDelivery(recipient[0])).toEqual(["m：" + describeDelivery(text)])
    } finally { vi.unstubAllGlobals() }
  })

  it("requires a fresh decision when a displayed image plan becomes text-only under the same model ID", () => {
    const prior = [{ botId: "b", scope: { ...text, mode: "images", capability: "vision", omittedImages: 0 } }] as const
    const confirm = vi.fn(() => false)
    vi.stubGlobal("window", { confirm })
    try {
      reviewAttachmentChange(recipient, recipient)
      expect(confirm).not.toHaveBeenCalled()
      expect(() => reviewAttachmentChange(prior, recipient)).toThrow("草稿已保留")
      expect(() => reviewAttachmentChange(undefined, recipient)).toThrow("草稿已保留")
      confirm.mockReturnValue(true)
      reviewAttachmentChange(prior, recipient)
      expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining("省略 20 张图"))
    } finally { vi.unstubAllGlobals() }
  })

  it("distinguishes an unsent budget failure, HTTP refusal, uncertain handoff, and endpoint confirmation", () => {
    expect(deliveryReceiptLabel("stopped-unconfirmed")).toBe("已停止，未收到投递确认")
    expect(deliveryReceiptLabel("stopped-unsent")).toBe("已停止，未发送")
    expect((["not-attempted", "rejected", "pending", "confirmed"] as const).map(deliveryReceiptLabel))
      .toEqual(["未向端点发送", "投递已拒绝", "投递范围待确认", "端点已确认"])
  })

  it("does not count resolved file labels or selected recipient names as authored text", () => {
    const tokens = [{start: 0, end: 5}, {start: 6, end: 8}]
    expect(attachmentUserText("@file @A", "file @A", tokens)).toBe("")
    expect(attachmentUserText("@file @A ?", "file @A ?", tokens)).toBe("file @A ?")
    expect(attachmentUserText("截图.png", "截图.png", [])).toBe("截图.png")
  })
  it("only freezes public scope fields and distinguishes unavailable and undeclared capability", async () => {
    const result = { ...text, textAttachmentBlocks: "\n\n<attachment>excerpt</attachment>" }
    expect(deliveryScope(result)).toEqual(text)
    expect(sameDeliveryScope(text, result)).toBe(true)
    expect(sameDeliveryScope(text, { ...text, capability: "undeclared" })).toBe(false)
    expect(describeDelivery(text)).toContain("0 张图")
    expect(describeDelivery({ ...text, capability: "catalog-unavailable" })).toContain("目录暂不可读")
    expect(describeDelivery({ ...text, capability: "undeclared" })).toContain("未声明")
    await expect(inspectAttachmentDelivery(async () => recipient)).resolves.toEqual({ recipients: recipient, allowTextOnly: false })
  })
})

it("warns about uncropped PowerPoint images only for visual recipients, including @file", () => {
  const file = { position: 1, filename: "Slides.PPTX", kind: "document" as const, imageCount: 1 }
  const describe = (mode: "images" | "text") => describeRecipientDelivery({
    botId: "b", scope: { ...text, mode, capability: mode === "images" ? "vision" : "text" },
    fileSummaries: [{ ...file, mode }]
  })[0]
  expect(describe("images")).toContain("裁剪")
  expect(describe("text")).not.toContain("裁剪")
})
