import { askAboutAttachments, useAttachmentConfirmation } from "./attachment-confirmation"
import { describe, expect, it, vi } from "vitest"
import { reviewBotDocumentDelivery, ordinarySubmissionFile, hasPartialDirectText, attachmentUserText, authorizeAttachmentDelivery, deliveryScope, deliveryReceiptLabel, describeDelivery, describeRecipientDelivery, confirmTextDelivery, presentDraftDelivery,
  inspectAttachmentDelivery, reviewAttachmentChange, sameDeliveryScope } from "./attachment-preflight"
import { summarizeAttachmentFiles, type AttachmentDeliveryScope } from "../../../shared/attachment-delivery"

const text: AttachmentDeliveryScope = { version: 1, mode: "text", capability: "text", modelId: "m", omittedImages: 20 }
const recipient = [{ botId: "b", scope: text }]

it("reports final text loss with or without a preview, but not a readable original or user selection", () => {
  const file = { filename: "long.txt", filePath: "", size: 500, content: "prefix", mimeType: "text/plain", truncated: true }
  expect(hasPartialDirectText(file)).toBe(true)
  expect(hasPartialDirectText({ ...file, fairText: true, draftTextToken: "same-preview" })).toBe(true)
  expect(hasPartialDirectText({ ...file, truncated: false })).toBe(false)
  expect(hasPartialDirectText({ ...file, inlineKey: "original" })).toBe(false)
  expect(hasPartialDirectText({ ...file, draftImageOnly: true })).toBe(false)
  expect(hasPartialDirectText({ ...file, fileInfoOnly: true })).toBe(false)
  expect(hasPartialDirectText({ ...file, selection: { entry: "ordinary", text: "none", figures: [] } })).toBe(false)
})

it("freezes the endpoint without altering legacy receipt shapes", async () => {
  const original = { ...text, routeFingerprint: "a".repeat(64) }
  const changed = { ...original, routeFingerprint: "b".repeat(64) }
  expect(deliveryScope(original)).toStrictEqual(original)
  expect(deliveryScope(text)).toStrictEqual(text)
  expect(sameDeliveryScope(original, changed)).toBe(false)
  expect(sameDeliveryScope(text, original)).toBe(false)
  await expect(presentDraftDelivery([{ botId: "b", scope: original }],
    [{ botId: "b", scope: changed }], vi.fn())).rejects.toThrow("账号配置已变化")
})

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
  it("compares delivery rather than model identities and asks about first-send metadata once", async () => {
    const file = { filename: "source.txt", position: 1, kind: "document" as const, mode: "text" as const,
      imageCount: 0, textCoverage: "on-demand" as const, selectionLocation: "按需读取正文" }
    const recipients = ["one", "two"].map(botId => ({ botId, scope: {
      ...text, omittedImages: 0, modelId: botId, routeFingerprint: botId.repeat(10)
    }, fileSummaries: [file] }))
    await reviewBotDocumentDelivery(recipients, id => id, true)
    expect(useAttachmentConfirmation.getState().pending).toBeNull()
    const mixed = recipients.map(member => ({ ...member,
      fileSummaries: [file, { ...file, filename: "unknown.bin", position: 2, mode: "info" as const }] }))
    const review = reviewBotDocumentDelivery(mixed, id => id, true)
    const pending = useAttachmentConfirmation.getState().pending!
    expect(pending.groups).toHaveLength(2)
    expect(pending.groups[1][2]).toContain("只发送文件名和大小")
    pending.answer(false)
    await expect(review).rejects.toThrow("未发送")
    expect(useAttachmentConfirmation.getState().pending).toBeNull()
  })

  it("never copies host-only replay passages into a queued preflight receipt", () => {
    const textPlan = { digest: "a".repeat(64), chars: 15, partial: true }
    const result = deliveryScope({ ...text, textPlan: { ...textPlan, selections: [{
      inputId: "input-" + crypto.randomUUID(),
      selection: { entry: "bot-private", text: "tail", figures: [] },
      passage: { text: "HOST_ONLY_TEXT", location: "第 9 行" }
    }] } })
    expect(result.textPlan).toEqual(textPlan)
  })
  it("shows a single non-blocking partial text notice before preview settles", () => {
    const actual = [{ botId: "b", fileSummaries: [{ position: 1, filename: "a.txt",
      kind: "document" as const, mode: "text" as const, imageCount: 0, textCoverage: "partial" as const }], scope: { ...text, omittedImages: 0,
      textPlan: { chars: 42, partial: true, digest: "b".repeat(64) } } }]
    const warn = vi.fn()
    presentDraftDelivery(undefined, actual, warn)
    presentDraftDelivery(actual, actual, warn)
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("附件 1 · a.txt — 仅发送部分正文"))
  })
  it("retains the per-recipient D4 projection across a cold group retry and notices changed content", async () => {
    const { loadGroupDraft, saveGroupDraft } = await import("./bot-group-draft-storage")
    let saved = ""
    vi.stubGlobal("localStorage", { setItem: (_key: string, value: string) => { saved = value }, getItem: () => saved })
    try {
      const scope = deliveryScope({ ...text, textPlan: { chars: 42, partial: true, digest: "a".repeat(64) } })
      expect(describeDelivery(scope)).toContain("附件正文未完整发送")
      expect(sameDeliveryScope(scope, { ...scope, textPlan: { ...scope.textPlan!, digest: "b".repeat(64) } })).toBe(false)
      expect(saveGroupDraft("key", {
        revision: 1, text: "question", targets: ["b"], attachments: [],
        request: { revision: 1, id: "request", text: "question", targets: '["b"]',
          attachmentSubmission: { userText: "question", recipients: [{ botId: "b", scope }] } }
      })).toBeNull()
      expect(loadGroupDraft("key").draft?.request?.attachmentSubmission?.recipients[0].scope).toEqual(scope)
    } finally { vi.unstubAllGlobals() }
  })
  it("uses projected text rather than the replay budget for empty and mixed file summaries", () => {
    const scope = { ...text, omittedImages: 0, textPlan: { chars: 1, partial: true, digest: "a".repeat(64) } }
    const empty = { position: 1, filename: "emoji.txt", kind: "document", mode: "text",
      imageCount: 0, textCoverage: "none" } as const
    const recipient = { botId: "b", scope, fileSummaries: [empty] }
    expect(describeRecipientDelivery(recipient)).toEqual(["m：未发送附件正文", "附件 1 · emoji.txt — 未发送附件正文"])
    const second = { ...empty, position: 2, filename: "short.txt", textCoverage: "full" as const }
    expect(describeRecipientDelivery({ ...recipient, fileSummaries: [empty, second] })[0]).toBe("m：仅发送部分正文")
  })
  it("uses readable recipient labels without changing the signed filename", () => {
    const filename = "memo\u202etxt.docx"
    const fileSummaries = summarizeAttachmentFiles([
      { filename, mimeType: "application/docx", filePath: "", size: 1, truncated: false, content: "a" }
    ], text)
    const lines = describeRecipientDelivery({ botId: "b", scope: text, fileSummaries })
    expect(lines[1]).toContain("附件 1 · memotxt.docx")
    expect(fileSummaries[0].filename).toBe(filename)
  })

  it("distinguishes partial, full and empty same-name excerpts for a single recipient", () => {
    const doc = { filename: "same.txt", mimeType: "text/plain", filePath: "", size: 90,
      truncated: true, content: "12345678" }
    const scope = { ...text, omittedImages: 0, textPlan: { chars: 10, partial: true, digest: "a".repeat(64) } }
    const files = [doc, { ...doc, size: 2, content: "ab", truncated: false }, { ...doc, content: "" }]
    const fileSummaries = summarizeAttachmentFiles(files, scope)
    expect(describeRecipientDelivery({ botId: "b", scope, fileSummaries })).toEqual([
      "m：仅发送部分正文", "附件 1 · same.txt — 仅发送部分正文",
      "附件 2 · same.txt — 发送全部已提取正文", "附件 3 · same.txt — 未发送附件正文"
    ])
  })
  it("does not call an omitted ordinary or project document image-only after its text budget runs out", () => {
    const doc = { filename: "mixed.docx", mimeType: "application/docx", filePath: "", size: 30,
      truncated: true, content: "", embeddedImageCount: 1, textSource: { firstAuthorOffset: null } }
    const scope = { ...text, omittedImages: 1 }
    const fileSummaries = summarizeAttachmentFiles([doc], scope)
    const lines = describeRecipientDelivery({ botId: "", scope, fileSummaries })
    expect(lines[1]).toBe("附件 1 · mixed.docx — 不发送正文，省略 1 张图")
    expect(fileSummaries[0].mode).toBe("omitted")
  })
  it("preserves itemized image decisions for a document with no text in a partial delivery", () => {
    const doc = { filename: "empty.docx", mimeType: "application/docx", filePath: "", size: 30,
      truncated: true, content: "", embeddedImageCount: 1, textSource: { firstAuthorOffset: null } }
    const partial = { ...text, omittedImages: 1, textPlan: { chars: 1, partial: true, digest: "a".repeat(64) } }
    const line = (scope: AttachmentDeliveryScope) => describeRecipientDelivery({
      botId: "b", scope, fileSummaries: summarizeAttachmentFiles([doc], scope)
    })[1]
    expect(line(partial)).toContain("不发送正文，省略 1 张图")
    doc.truncated = false
    expect(line(partial)).toContain("文档只有图片，不发送（共 1 张）")
    expect(line({ ...partial, mode: "images", capability: "vision", omittedImages: 0 }))
      .toContain("未发送附件正文，发送 1 张图")
  })
  it("does not hide a sent DOCX excerpt lacking proof of authorship", async () => {
    const { excerptFile } = await import("../../../shared/bots/attachment-excerpts")
    const { compileAttachmentMessageV2 } = await import("../../../shared/attachment-message-v2")
    const { hasAuthoredAttachmentText } = await import("../../../shared/attachment-delivery")
    const doc = { ...excerptFile({ position: 1, filename: "report.docx", mimeType: "application/docx",
      size: 12, truncated: false, content: "CONFIDENTIAL" }), attachmentId: "excerpt-1" }
    const empty = { ...doc, filename: "empty.txt", originalUnavailable: undefined, content: "", attachmentId: "b" }
    const scope = { ...text, omittedImages: 0, textPlan: { chars: 0, partial: true, digest: "a".repeat(64) } }
    const files = [doc, empty]
    const lines = describeRecipientDelivery({ botId: "b", scope, fileSummaries: summarizeAttachmentFiles(files, scope) })
    expect(hasAuthoredAttachmentText(doc)).toBe(false)
    expect(lines[0]).toContain("仅发送部分正文")
    expect(lines[1]).toContain("仅发送已保存的文字摘要")
    expect(lines[2]).toContain("未发送附件正文")
    const parts = files.map(file => ({ type: "attachment" as const, attachmentId: file.attachmentId }))
    expect(compileAttachmentMessageV2(parts, files, true).message).toContain("CONFIDENTIAL")
  })
  it("does not claim a model limitation for a plain text attachment", () => {
    expect(describeDelivery({ ...text, omittedImages: 0, capability: "vision" })).toBe("文字和可读附件")
  })

  it("requires consent before sending text-only to an undeclared endpoint", async () => {
    const check = vi.fn(async (allow: boolean) => {
      if (!allow) throw new Error("模型未声明图片能力")
      return recipient
    })
    const cancel = vi.fn(() => false)
    await expect(authorizeAttachmentDelivery(check, cancel)).rejects.toThrow("已保留草稿")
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
    const lines: string[] = []
    const release = useAttachmentConfirmation.subscribe(({ pending }) => {
      if (!pending) return
      lines.push(...pending.groups.flat())
      pending.answer(true)
    })
    try {
      const planned = await authorizeAttachmentDelivery(async yes => {
        if (!yes) throw Error("confirm mixed delivery")
        return recipients
      }, value => confirmTextDelivery(value, id => id.toUpperCase()))
      expect(planned).toEqual({ allowTextOnly: true, recipients: [{ botId: "a", scope: vision }, { botId: "b", scope: textScope }] })
      expect(lines.slice(0, 4)).toEqual(["A：正文和图片", "附件 1 · same.docx — 发送文档内容和 2 张图",
        "附件 2 · chart.png — 发送独立图片", "附件 3 · same.docx — 发送文档内容和 4 张图"])
      expect(lines.slice(4, 8)).toEqual(["B：" + describeDelivery(textScope),
        "附件 1 · same.docx — 仅发送正文和表格，省略 2 张图", "附件 2 · chart.png — 不发送这张图片",
        "附件 3 · same.docx — 文档只有图片，不发送（共 4 张）"])
      expect(describeRecipientDelivery(recipient[0])).toEqual(["m：" + describeDelivery(text)])
    } finally { release() }
  })

  it("requires a fresh decision when a displayed image plan changes and keeps concurrent requests separate", async () => {
    const prior = [{ botId: "b", scope: { ...text, mode: "images", capability: "vision", omittedImages: 0 } }] as const
    const pending = () => useAttachmentConfirmation.getState().pending
    await reviewAttachmentChange(recipient, recipient)
    expect(pending()).toBeNull()
    for (const before of [prior, undefined]) {
      const review = reviewAttachmentChange(before, recipient)
      const dialog = pending()!
      expect(dialog.groups.flat().join(" ")).toContain("省略 20 张图")
      await expect(askAboutAttachments(dialog)).resolves.toBe(false)
      expect(pending()).toBe(dialog)
      dialog.answer(false)
      await expect(review).rejects.toThrow("已保留草稿")
    }
    const next = reviewAttachmentChange(prior, recipient)
    pending()!.answer(true)
    await next
    expect(pending()).toBeNull()
  })

  it("distinguishes an unsent budget failure, HTTP refusal, uncertain handoff, and endpoint confirmation", () => {
    expect(deliveryReceiptLabel("stopped-unconfirmed")).toBe("已停止，未收到投递确认")
    expect(deliveryReceiptLabel("stopped-unsent")).toBe("已停止，未发送")
    expect((["not-attempted", "rejected", "pending", "confirmed"] as const).map(deliveryReceiptLabel))
      .toEqual(["未发送", "发送被拒绝", "正在确认发送结果", "已发送"])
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
    expect(describeDelivery(text)).toBe("不支持图片，省略 20 张图")
    expect(describeDelivery({ ...text, capability: "catalog-unavailable" })).toContain("目录暂不可读")
    expect(describeDelivery({ ...text, capability: "undeclared" })).toContain("未声明")
    await expect(inspectAttachmentDelivery(async () => recipient)).resolves.toEqual({ recipients: recipient, allowTextOnly: false })
  })
})

it("warns once when Enter beats the slide preview, without blocking normal image delivery", async () => {
  const warn = vi.fn()
  const recipient = (filename: string) => ({
    botId: "b", scope: { ...text, mode: "images" as const, capability: "vision" as const, omittedImages: 0 },
    fileSummaries: [{ position: 1, filename, kind: "document" as const, mode: "images" as const, imageCount: 1 }]
  })
  const slides = [recipient("slides.PPTX"), { ...recipient("second.ppsm"), botId: "c" }]
  await presentDraftDelivery(undefined, slides, warn)
  await presentDraftDelivery(slides, slides, warn)
  await presentDraftDelivery(undefined, [recipient("letter.docx")], warn)
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("裁剪"))
  expect(useAttachmentConfirmation.getState().pending).toBeNull()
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

it("suppresses a prefix warning only for the particular readable document and recipient", async () => {
  const scope = { ...text, omittedImages: 0, routeFingerprint: "a".repeat(64),
    textPlan: { chars: 2, digest: "b".repeat(64), partial: true } }
  const file = { filename: "same.txt", content: "ab", filePath: "", mimeType: "text/plain",
    size: 10, truncated: true, selection: { entry: "bot-private" as const, text: "auto" as const,
      figures: [], inline: true as const } }
  const warn = vi.fn()
  const readable = { ...file, onDemand: true as const }
  const good = { botId: "one", scope, fileSummaries: summarizeAttachmentFiles([readable], scope) }
  await presentDraftDelivery(undefined, [good], warn)
  expect(warn).not.toHaveBeenCalled()
  const mixed = { botId: "two", scope, fileSummaries: summarizeAttachmentFiles([
    readable, file], scope) }
  await presentDraftDelivery(undefined, [good, mixed], warn)
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("附件 2 · same.txt — 仅发送部分正文"))
  expect(warn.mock.calls[0][0]).not.toContain("附件 1 · same.txt — 仅发送部分正文")
})
