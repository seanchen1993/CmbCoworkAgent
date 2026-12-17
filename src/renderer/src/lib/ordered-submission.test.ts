import { describe, expect, it } from "vitest"
import type { FileInfo } from "../types"
import { planAttachmentDelivery } from "../../../shared/attachment-delivery"
import { compileAttachmentMessageV2 } from "../../../shared/attachment-message-v2"
import { parseBotMessageMentions } from "../../../shared/bots/message-mentions"
import { parseBotAttachmentPreflight, parseSendBotMessage } from "../../../shared/bots/validation"
import type { FileAttachment } from "../../../shared/file-attachment"
import { validateOrdinaryAttachmentInputs } from "../../../shared/ordinary-attachment-delivery"
import { resolveAtFileAttachments, splitWorkspaceTokens, workspaceMentionDraftView } from "../features/mentions/atFileAttachments"
import { botEditorParts } from "./bot-editor-document"
import { attachmentUserText } from "./attachment-preflight"
import { botPreflightFiles, botSubmissionParts, projectBotMentions } from "./bot-editor-layout"
import { replaceSubmissionText, resolveSubmissionParts } from "./ordered-submission"
import { getQueuedBotMessageInput, getQueuedBotWorkCreationInput } from "./queued-message-content"

const file = (id: string, path: string): FileAttachment => ({
  attachmentId: id, filePath: path, filename: "notes.txt", content: "author",
  mimeType: "text/plain", size: 6, truncated: false
})

const photo = {
  ...file("photo", ""), filename: "photo.png", draftWorkspaceJob: "/work/photo.png",
  content: "", mimeType: "image/png", image: { id: "image", filename: "photo.png", width: 1, height: 1 }
}
const workspaceFiles = ["photo.png", "a.txt", "b/notes.txt", "report 1.docx"].map(path =>
  ({ path, name: path, is_dir: false, size: 6 } as FileInfo))
const read = async (): Promise<never> => { throw new Error("unexpected second read") }
const workspace = { workspacePath: "/work", workspaceFiles, mentionedFiles: [], maxAttachments: 10,
  maxTotalChars: 24000, readWorkspaceFile: read }

describe("ordered submission", () => {
  it.each(["botAttachment", "pastedText"])("never joins a workspace path across %s", async type => {
    const boundaries: number[] = []
    const parts = botEditorParts({ type: "doc", content: [{ type: "paragraph", content: [
      { type: "text", text: "ask @a" }, { type, attrs: { attachmentId: "mine", text: ".txt" } },
      { type: "text", text: type === "botAttachment" ? ".txt please" : " please" }
    ] }] }, boundaries)
    const rawMessage = parts.map(p => p.type === "text" ? p.text : "").join("")
    expect(rawMessage).toBe("ask @a.txt please")
    const protectedRanges = splitWorkspaceTokens(rawMessage, boundaries)
    expect(protectedRanges).toEqual([{ start: 4, end: 10 }])
    expect(workspaceMentionDraftView(rawMessage, protectedRanges, [], "/work", workspaceFiles, []).paths).toEqual([])
    const resolved = await resolveAtFileAttachments({ ...workspace, rawMessage, protectedRanges, attachments: [] })
    expect(resolved).toMatchObject({ textEdits: [], attachments: [], cleanedMessage: rawMessage })
  })

  it("orders same-name Bot preflight summaries without reassigning excerpt or receipt identities", () => {
    const files: FileAttachment[] = [{ ...file("a", "a"), botInputId: "one" }, { ...file("b", "b"), originalUnavailable: true },
      { ...file("c", "c"), botInputId: "two" }]
    const parts = ["two", "one", "excerpt-2"].map(attachmentId => ({ type: "attachment" as const, attachmentId }))
    expect(botPreflightFiles(files, parts).map(f => f.attachmentId)).toEqual(["c", "a", "b"])
    expect(botPreflightFiles(files).map(f => f.attachmentId)).toEqual(["a", "b", "c"])
  })

  it("binds a resolved mention at its edited position using the full path", async () => {
    const text = "左 @b/notes.txt 右"
    const resolved = await resolveAtFileAttachments({ ...workspace, rawMessage: text, attachments: [
      file("old", "/work/a/notes.txt"), file("mentioned", "/work/b/notes.txt")
    ] })
    const parts = resolveSubmissionParts([{ type: "text", text }], resolved.attachments, text, resolved.textEdits)
    expect(parts).toEqual([
      { type: "text", text: "左 " }, { type: "attachment", attachmentId: "mentioned" },
      { type: "text", text: " 右" }, { type: "attachment", attachmentId: "old" }
    ])
  })

  it("keeps a staged image with an empty path at the typed position across inline selections", async () => {
    const text = "left @photo.png right"
    const resolved = await resolveAtFileAttachments({ ...workspace, rawMessage: text,
      attachments: [photo, file("old", "/previous")], readWorkspaceImage: read })
    const parts = resolveSubmissionParts([
      { type: "text", text: "  left " }, { type: "attachment", attachmentId: "old" },
      { type: "text", text: "@photo.png right  " }
    ], resolved.attachments, text, resolved.textEdits)
    validateOrdinaryAttachmentInputs({ files: resolved.attachments, partsV2: parts,
      allowTextOnly: false, userText: "left  right" })
    expect(compileAttachmentMessageV2(parts, resolved.attachments).displayMessage)
      .toBe("  left 📎 notes.txt📎 photo.png right  ")
  })

  it("does not count selected Bot identities or repeated image tokens as a question", async () => {
    const rawMessage = "@photo.png @peer @photo.png"
    const mentions = [{ start: 11, end: 16, botId: "peer", label: "peer" }]
    const image = { ...photo, image: undefined, botInputId: "input-" + crypto.randomUUID() }
    const resolved = await resolveAtFileAttachments({ ...workspace, rawMessage,
      attachments: [image], readWorkspaceAttachment: read, protectedRanges: mentions })
    const userText = attachmentUserText(rawMessage, resolved.cleanedMessage, [...resolved.textEdits, ...mentions])
    expect(userText).toBe("")
    expect(() => planAttachmentDelivery(resolved.attachments, userText,
      { modelId: "text", capability: "text" }, true)).toThrow("没有可发送的正文")
    const selected = projectBotMentions(mentions, resolved.textEdits)
    expect(parseBotMessageMentions(resolved.cleanedMessage, selected)).toHaveLength(1)
  })

  it.each([false, true])("rejects file-only text fallback after deduplication (already inline: %s)", async inline => {
    const rawMessage = '@photo.png @"photo.png"'
    const preview = workspaceMentionDraftView(rawMessage, [], [], "/work", workspaceFiles, [photo])
    expect(preview.paths).toEqual([])
    expect(attachmentUserText(rawMessage, rawMessage, preview.textEdits)).toBe("")
    const resolved = await resolveAtFileAttachments({ ...workspace, rawMessage,
      attachments: [photo], readWorkspaceImage: read })
    const parts = resolveSubmissionParts([
      { type: "text", text: rawMessage },
      ...(inline ? [{ type: "attachment" as const, attachmentId: "photo" }] : [])
    ], resolved.attachments, rawMessage, resolved.textEdits)
    const userText = parts.map(p => p.type === "text" ? p.text : "").join("")
    expect(userText.trim()).toBe("")
    expect(compileAttachmentMessageV2(parts, resolved.attachments).displayMessage.trim()).toBe("📎 photo.png")
    expect(() => planAttachmentDelivery(resolved.attachments, userText,
      { modelId: "text", capability: "text" }, true)).toThrow("没有可发送的正文")
  })

  it.each([
    { raw: "ask @a.txt @peer", expected: "ask  @peer" },
    { raw: "使用 Bot 浏览器 bot_browser 工具：hi @a.txt @peer", expected: "使用 Bot 浏览器 bot_browser 工具：hi  @peer" },
    { raw: '@photo.png ask @peer @"report 1.docx" 😄 @peer @photo.png', expected: "ask @peer  😄 @peer" }
  ])("freezes the actual Bot text and selected identities for $raw", async ({ raw, expected }) => {
    const workId = raw.includes("docx") ? "work" : undefined
    const paths = workId ? ["report 1.docx", "photo.png"] : ["a.txt"]
    const attachments = paths.map((path, index) => ({
      ...file("draft-" + index, path === "photo.png" ? "" : "/snapshot/" + index),
      filename: path, draftWorkspaceJob: "/work/" + path, botInputId: "input-" + crypto.randomUUID(),
      ...(path === "photo.png" ? { mimeType: "image/png", content: "" } : {})
    }))
    const mentions = [...raw.matchAll(/@peer/g)].map(({ index }) =>
      ({ start: index, end: index + 5, label: "peer", botId: "peer-" + index }))
    const resolved = await resolveAtFileAttachments({ ...workspace, rawMessage: raw, attachments,
      readWorkspaceAttachment: read, protectedRanges: mentions })
    const parts = botSubmissionParts("private:test", "  " + raw, attachments, raw, resolved.textEdits)!
    const projected = parts.map(p => p.type === "text" ? p.text : "").join("")
    const userText = projected.trim()
    expect(userText).toBe(expected)
    const inputIds = attachments.map(file => file.botInputId)
    expect(parts.flatMap(p => p.type === "attachment" ? [p.attachmentId] : [])).toEqual([...inputIds].reverse())
    const botMentions = parseBotMessageMentions(userText, projectBotMentions(mentions, resolved.textEdits, projected))
    expect(botMentions.map(m => m.start)).toEqual([...expected.matchAll(/@peer/g)].map(m => m.index))
    expect(parseBotMessageMentions(resolved.cleanedMessage, projectBotMentions(mentions, resolved.textEdits)))
      .toHaveLength(mentions.length)
    const botId = "target"
    const preflight = parseBotAttachmentPreflight({ botId, workId, inputIds, userText })
    const scope = planAttachmentDelivery(attachments, preflight.userText, { modelId: "model", capability: "vision" })
    const draft = { id: "request", text: userText, botInputFileIds: inputIds, botMentions,
      botAttachmentSubmission: { userText, parts, recipients: [{ botId, scope }] },
      created_at: new Date(), updated_at: new Date() }
    const queued = workId ? getQueuedBotWorkCreationInput(draft) : getQueuedBotMessageInput(draft)
    const send = parseSendBotMessage({ ...queued, botId, workId, requestId: draft.id })
    expect(send.message).toBe(expected)
    expect(send.mentions).toEqual(botMentions)
    expect(send.attachmentSubmission?.parts).toEqual(parts)
    const botReplyTo = { id: "prior", ordinal: 1, role: "assistant" as const, text: "old" }
    for (const builtinBrowser of [false, true]) {
      const quoted = getQueuedBotMessageInput({ ...draft, botReplyTo, builtinBrowser })
      expect(quoted.message.endsWith(userText)).toBe(true)
      for (const mention of quoted.mentions ?? [])
        expect(quoted.message.slice(mention.start, mention.end)).toBe("@peer")
    }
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
