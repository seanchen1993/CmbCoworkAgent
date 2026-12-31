import { useAttachmentConfirmation } from "./attachment-confirmation"
import { rememberQaImport } from "./attachment-qa"
import { insertGroupMention } from "./bot-group-mentions"
import { loadBotEditorLayout, saveBotEditorLayout } from "./bot-editor-layout"
import { groupEditorContent } from "./bot-editor-document"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BotClient, BotGroup } from "../../../shared/bots/contracts"
import { groupDraftKey, imDraftKey, sendGroupDraft, sendImGroupDraft, useBotGroupDrafts } from "./bot-group-drafts"
import type { FileAttachment } from "../../../shared/file-attachment"
import { buildAttachmentMessageParts } from "../../../shared/attachment-message-parts"

const group = { id: "review", memberIds: ["a", "b"] } as BotGroup
const key = groupDraftKey("local", group.id)
let values: Map<string, string>
beforeEach(() => {
  useBotGroupDrafts.setState({ drafts: {} })
  values = new Map()
  // Both draft persistence and composer lifecycle require browser storage;
  // Node's optional localStorage is not a usable browser fixture.
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
      return values.size
    }
  })
})
afterEach(() => vi.unstubAllGlobals())

it("holds direct new-chat group sends while a restored group attachment still needs reselection", async () => {
  const key = groupDraftKey("local", group.id)
  localStorage.setItem("attachment-jobs:v1:bot-group:" + key,
    JSON.stringify([{ id: "old", attempt: 1, filename: "pending.txt", state: "reading" }]))
  const client = { hostId: "local", sendGroup: vi.fn() } as unknown as BotClient
  useBotGroupDrafts.getState().edit(key, { text: "new message", targets: ["a"] })
  await sendGroupDraft(client, group)
  expect(client.sendGroup).not.toHaveBeenCalled()
  expect(useBotGroupDrafts.getState().drafts[key].error).toContain("待处理")
})

describe("durable group drafts", () => {
  it("keeps unsent App discussion out of both public composers across settings changes and restart", async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const client = { hostId: "local", im: { sendConversation: send } } as unknown as BotClient
    const local = imDraftKey("local", "room", "app")
    const sync = imDraftKey("local", "room", "sync")
    const group = imDraftKey("local", "room", "group")
    for (const [key, text] of [[local, "内部排查"], [sync, "同步给群"], [group, "明确发群"]])
      useBotGroupDrafts.getState().edit(key, { text })
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().prune("local", ["room"])
    for (const key of [local, sync, group]) useBotGroupDrafts.getState().restore(key)
    await sendImGroupDraft(client, "bot", "room", "sync")
    expect(send).toHaveBeenCalledExactlyOnceWith("bot", "room", expect.any(String), "同步给群", "sync")
    expect(useBotGroupDrafts.getState().drafts[local].text).toBe("内部排查")
    expect(useBotGroupDrafts.getState().drafts[group].text).toBe("明确发群")
  })

  it("keeps a failed project post editable in its original binding without reusing the request after edits", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("回执丢失")).mockResolvedValue(undefined)
    const client = { hostId: "local", im: { sendConversation: send } } as unknown as BotClient
    const key = imDraftKey("local", "project", "app")
    const { edit, restore } = useBotGroupDrafts.getState()
    const current = () => useBotGroupDrafts.getState().drafts[key]
    edit(key, { text: "请核对", projectPostVersion: 3 })
    await sendImGroupDraft(client, "bot", "project", "app", true, 3)
    useBotGroupDrafts.setState({ drafts: {} })
    restore(key)
    edit(key, { text: "请核对明细" })
    expect(current().projectPostVersion).toBe(3)
    await sendImGroupDraft(client, "bot", "project", "app", true, 4)
    expect(send).toHaveBeenCalledTimes(1)
    await sendImGroupDraft(client, "bot", "project", "app", true, 3)
    expect(send.mock.calls[1][2]).not.toBe(send.mock.calls[0][2])
    expect(send.mock.calls[1][3]).toBe("请核对明细")
    expect(current().projectPostVersion).toBeUndefined()
    expect(current().text).toBe("")
  })

  it("retries a one-off public post to the original audience, then resumes App discussion", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("回执丢失")).mockResolvedValue(undefined)
    const client = { hostId: "local", im: { sendConversation: send } } as unknown as BotClient
    const draftKey = imDraftKey("local", "room", "app")
    useBotGroupDrafts.getState().edit(draftKey, { text: "请补充账单" })
    await sendImGroupDraft(client, "bot", "room", "app", true)
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(draftKey)
    await sendImGroupDraft(client, "bot", "room", "app")
    expect(send.mock.calls[0]).toHaveLength(4)
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
    useBotGroupDrafts.getState().edit(draftKey, { text: "继续核对" })
    await sendImGroupDraft(client, "bot", "room", "app")
    expect(send).toHaveBeenLastCalledWith("bot", "room", expect.any(String), "继续核对", "app")
  })

  it("retries the same App post after a lost receipt without changing the other group's draft", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("回执未收到")).mockResolvedValue(undefined)
    const client = {hostId:"local", im:{sendConversation:send}} as unknown as BotClient
    const a = groupDraftKey("local","group-a"), b = groupDraftKey("local","group-b")
    useBotGroupDrafts.getState().edit(a, { text:"群 A 的补充" })
    useBotGroupDrafts.getState().edit(b, { text:"群 B 的草稿" })
    await sendImGroupDraft(client, "bot", "group-a")
    const first = send.mock.calls[0]
    expect(useBotGroupDrafts.getState().drafts[a].text).toBe(first[3])
    useBotGroupDrafts.setState({ drafts:{} })
    for (const key of [a,b]) useBotGroupDrafts.getState().restore(key)
    await sendImGroupDraft(client, "bot", "group-a")
    expect(send.mock.calls[1]).toEqual(first)
    expect(useBotGroupDrafts.getState().drafts[a].text).toBe("")
    expect(useBotGroupDrafts.getState().drafts[b].text).toBe("群 B 的草稿")
  })

  const file: FileAttachment = {
    filename: "source.csv",
    filePath: "/group/shared/source.csv",
    content: "amount\n38.55",
    mimeType: "text/csv",
    size: 12,
    truncated: false
  }
  it.each([true, false])("freezes same-name files through ACK loss and recovery (manual figure %s)", async manual => {
    const notes = [1, 2].map(i => ({
      ...file, filename: "same.docx", filePath: "", attachmentId: crypto.randomUUID(), fairText: true as const,
      botInputId: "input-" + crypto.randomUUID(), embeddedImageCount: 18, selectionEntry: "bot-group" as const,
      botInlineReader: "reader-owner" as const,
      selection: { entry: "bot-group" as const, text: !manual || i === 1 ? "auto" as const : "none" as const,
        figures: !manual || i === 1 ? [] : [12] }
    }))
    vi.stubGlobal("window", { api: { file: { attachmentQa: {} } } })
    const token = crypto.randomUUID()
    rememberQaImport(notes[0], { token, attachmentId: notes[0].attachmentId, attempt: 1 }, {
      kind: "bot", botId: "a", groupId: group.id, fairText: true, entry: "bot-group"
    })
    const selections = notes.map((item, i) => ({ inputId: item.botInputId,
      selection: !manual && i === 0 ? { ...item.selection, inline: true } : item.selection }))
    const recipients = [{ botId: "a", scope: { version: 1, mode: "images", modelId: "v", capability: "vision",
      routeFingerprint: "a".repeat(64), omittedImages: 0 } }]
    const sendGroup = vi.fn().mockRejectedValueOnce(Error("ACK lost")).mockResolvedValue(undefined)
    const preflightAttachments = vi.fn().mockResolvedValue(recipients)
    const client = { hostId: "local", sendGroup, preflightAttachments } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "read", attachments: notes, targets: ["a"] })
    await sendGroupDraft(client, group)
    expect(preflightAttachments.mock.calls[0][0].selections).toEqual(selections)
    const frozen = sendGroup.mock.calls[0][0]
    expect(frozen.attachmentSubmission.selections).toEqual(selections)
    expect([...values.values()].join("")).not.toContain(token)
    expect(frozen.attachmentSubmission.recipients).toEqual(recipients)
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[1][0]).toEqual(frozen)
    expect(preflightAttachments).toHaveBeenCalledOnce()
  })

  it.each(["bot-group", "bot-new"] as const)("confirms differing %s plans once before the first group send", async entry => {
    vi.stubGlobal("window", { api: { attachmentOnDemand: true, disabledAttachmentD41: false,
      file: { attachmentQa: {} } } })
    const note = { ...file, filename: "mixed.docx", filePath: "", content: "", attachmentId: crypto.randomUUID(),
      botInputId: "input-" + crypto.randomUUID(), botInlineReader: "test-reader", fairText: true as const,
      deferredDocument: true as const, botDocumentVersion: 2 as const, selectionEntry: entry,
      selection: { entry, text: "auto" as const, figures: [] } }
    rememberQaImport(note, { token: crypto.randomUUID(), attachmentId: note.attachmentId, attempt: 1 },
      { kind: "bot", botId: "a", groupId: group.id, fairText: true, entry })
    const plans = ["按需读取正文", "按需读取正文和图片"].map((selectionLocation, i) => ({
      botId: group.memberIds[i], scope: { version: 1, mode: "text", capability: "text",
        modelId: "private-model-key", omittedImages: 0 },
      fileSummaries: [{ filename: note.filename, kind: "document", mode: "text", imageCount: 0,
        textCoverage: "on-demand", selectionLocation, position: 1 }]
    }))
    const sendGroup = vi.fn()
    const preflightAttachments = vi.fn().mockResolvedValue(plans)
    const client = { hostId: "local", sendGroup, preflightAttachments } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "q", attachments: [note] })
    const pending = () => useAttachmentConfirmation.getState().pending
    for (const approve of [false, true]) {
      const sending = sendGroupDraft(client, group, undefined, undefined, entry, id => "成员" + id)
      await vi.waitFor(() => expect(pending()).not.toBeNull())
      expect(sendGroup).not.toHaveBeenCalled()
      expect(pending()?.groups.map(lines => lines.at(-1))).toEqual([
        "附件 1 · mixed.docx — 按需读取正文", "附件 1 · mixed.docx — 按需读取正文和图片"
      ])
      expect(JSON.stringify(pending())).not.toContain("private-model-key")
      pending()!.answer(approve)
      await sending
      expect(pending()).toBeNull()
      expect(sendGroup).toHaveBeenCalledTimes(Number(approve))
    }
    expect(sendGroup.mock.calls[0][0].attachmentSubmission.selections).toEqual([
      { inputId: note.botInputId, selection: { ...note.selection, inline: true } }
    ])
    expect(sendGroup.mock.calls[0][0].text).toBe("q")
    expect(preflightAttachments).toHaveBeenCalledTimes(2)
    useBotGroupDrafts.getState().edit(key, { text: "again", attachments: [note] })
    expect([...values.values()].join("")).not.toContain(note.botInlineReader)
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    await sendGroupDraft(client, group)
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({
      attachments: [{ deferredDocument: true, botDocumentVersion: 2 }], error: expect.stringContaining("重新添加")
    })
    expect(preflightAttachments).toHaveBeenCalledTimes(2)
  })

  it("drops an obsolete ninth-file error and sends eight directories plus direct text without a model-only prompt", async () => {
    vi.stubGlobal("window", { api: { attachmentOnDemand: true, disabledAttachmentD41: false,
      file: { attachmentQa: {} } } })
    const entry = "bot-group" as const
    const notes = Array.from({ length: 10 }, (_, index) => {
      const note = { ...file, filename: "doc" + (index + 1) + ".txt", size: index === 9 ? 8 : 18_000,
        filePath: "", content: "", attachmentId: crypto.randomUUID(), botInputId: "input-" + crypto.randomUUID(),
        botInlineReader: "owner", fairText: true as const, deferredDocument: true as const,
        botDocumentVersion: 2 as const, selectionEntry: entry,
        selection: { entry, text: "auto" as const, figures: [] } }
      rememberQaImport(note, { token: crypto.randomUUID(), attachmentId: note.attachmentId, attempt: 1 },
        { kind: "bot", botId: "a", groupId: group.id, fairText: true, entry })
      return note
    })
    const sendGroup = vi.fn()
    const preflightAttachments = vi.fn(async ({ inputIds }) => {
      if (inputIds.includes(notes[8].botInputId)) throw Error("doc9.txt 超出每批 8 份自动读取文档的上限")
      return group.memberIds.map((botId, index) => ({
        botId, scope: { version: 1, mode: "text", capability: index ? "text" : "vision",
          modelId: index ? "qa-text" : "image-history", omittedImages: 0 },
        fileSummaries: notes.filter(note => inputIds.includes(note.botInputId)).map((note, i) => ({
          filename: note.filename, kind: "document", mode: "text", imageCount: 0, position: i + 1,
          textCoverage: i === 8 ? "full" : "on-demand", selectionLocation: i === 8 ? "已提取正文" : "按需读取正文"
        }))
      }))
    })
    const client = { hostId: "local", sendGroup, preflightAttachments } as unknown as BotClient
    const state = () => useBotGroupDrafts.getState()
    state().edit(key, { text: "read", attachments: notes.slice(0, 9) })
    await sendGroupDraft(client, group)
    expect(state().drafts[key].error).toContain("doc9.txt")
    expect(sendGroup).not.toHaveBeenCalled()
    state().edit(key, { attachments: notes.slice(0, 8) })
    expect(state().drafts[key].error).toBeNull()
    state().edit(key, { attachments: [...notes.slice(0, 8), notes[9]] })
    await sendGroupDraft(client, group)
    expect(sendGroup).toHaveBeenCalledOnce()
    expect(sendGroup.mock.calls[0][0].attachmentSubmission.selections).toHaveLength(9)
    expect(useAttachmentConfirmation.getState().pending).toBeNull()
    expect(state().drafts[key]).toMatchObject({ error: null, attachments: [] })
  })

  it("does not compile a pending fair-text Bot preview as V1 after rollback", async () => {
    const note = { ...file, filePath: "", attachmentId: crypto.randomUUID(), fairText: true as const,
      botInputId: "input-00000000-0000-0000-0000-000000000001" }
    const client = { hostId: "local", sendGroup: vi.fn(), preflightAttachments: vi.fn() } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "read", attachments: [note], targets: ["a"] })
    vi.stubGlobal("window", { api: { disabledAttachmentV2Writes: "bot-group" } })
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    await sendGroupDraft(client, group)
    expect(client.sendGroup).not.toHaveBeenCalled()
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({
      error: expect.stringContaining("草稿已保留"), attachments: [note]
    })
  })

  it("replays a frozen V2 group request after rollback, then sends new files using V1", async () => {
    const note = { ...file, filePath: "", attachmentId: crypto.randomUUID(),
      botInputId: "input-00000000-0000-0000-0000-000000000001" }
    const recipients = [{ botId: "a", scope: { version: 1, mode: "text", modelId: "text", capability: "text", omittedImages: 0 } }]
    const sendGroup = vi.fn().mockRejectedValueOnce(Error("ACK lost")).mockResolvedValue(undefined)
    const client = { hostId: "local", sendGroup, preflightAttachments: vi.fn().mockResolvedValue(recipients) } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "read", attachments: [note], targets: ["a"] })
    await sendGroupDraft(client, group)
    expect(sendGroup, useBotGroupDrafts.getState().drafts[key].error ?? "").toHaveBeenCalledOnce()
    const frozen = sendGroup.mock.calls[0][0]
    expect(frozen.attachmentSubmission.parts).toContainEqual({ type: "attachment", attachmentId: note.botInputId })
    vi.stubGlobal("window", { api: { disabledAttachmentV2Writes: "bot-group,bot-new" } })
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[1][0]).toEqual(frozen)
    useBotGroupDrafts.getState().edit(key, { text: "next", attachments: [note], targets: ["a"] })
    await sendGroupDraft(client, group, undefined, undefined, "bot-new")
    const legacy = sendGroup.mock.calls[2][0]
    expect(legacy.attachmentSubmission).toBeUndefined()
    expect(legacy.text).toContain('input_id="' + note.botInputId + '"')
    expect(legacy.inputImageIds).toEqual([note.botInputId])
    const literal = '<attachment filename="literal" />'
    useBotGroupDrafts.getState().edit(key, { text: literal })
    await sendGroupDraft(client, group)
    expect(sendGroup).toHaveBeenCalledTimes(3)
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({ text: literal, error: expect.stringContaining("草稿已保留") })
  })

  it("retains the same plain-file identities and selected recipient through an ACK retry", async () => {
    const py = { ...file, filename: "script.py", filePath: "", content: "", mimeType: "application/octet-stream",
      botInputId: "input-00000000-0000-0000-0000-000000000001" }
    const note = { ...file, filename: "notes.txt", filePath: "", content: "excerpt", mimeType: "text/plain",
      botInputId: "input-00000000-0000-0000-0000-000000000002" }
    const sendGroup = vi.fn().mockRejectedValueOnce(Error("ACK lost")).mockResolvedValue(undefined)
    const preflightAttachments = vi.fn()
    const client = { hostId: "local", sendGroup, preflightAttachments } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "Read the originals", attachments: [py, note], targets: ["a"] })
    await sendGroupDraft(client, group)
    const original = sendGroup.mock.calls[0][0]
    expect(original).toMatchObject({ inputImageIds: [py.botInputId, note.botInputId], targetBotIds: ["a"] })
    expect(original.attachmentSubmission).toBeUndefined()
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[1][0]).toEqual(original)
    expect(preflightAttachments).not.toHaveBeenCalled()
  })

  it("restores the frozen ordered group image receipts and targets after ACK loss", async () => {
    const sendGroup = vi.fn().mockRejectedValueOnce(new Error("ACK lost")).mockResolvedValue(undefined)
    const recipients = [{ botId: "a", scope: { version: 1, mode: "images", modelId: "vision", capability: "vision", omittedImages: 0 } }]
    const preflightAttachments = vi.fn().mockResolvedValueOnce(recipients)
    const client = { hostId: "local", sendGroup, preflightAttachments } as unknown as BotClient
    const images = [1, 2, 3, 4].map(i => ({
      ...file, filename: "same.png", filePath: "", mimeType: "image/png",
      botInputId: `input-00000000-0000-0000-0000-00000000000${i}`
    }))
    useBotGroupDrafts.getState().edit(key, { text: "compare", attachments: images, targets: ["a"] })
    await sendGroupDraft(client, group)
    const sent = sendGroup.mock.calls[0][0]
    expect(sent).toMatchObject({ inputImageIds: images.map(image => image.botInputId), targetBotIds: ["a"],
      attachmentSubmission: { userText: "compare", recipients } })
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[1][0]).toEqual(sent)
    expect(preflightAttachments).toHaveBeenCalledTimes(1)
  })

  it("persists pathless retained group documents, a direct image and text across ACK loss", async () => {
    const first = { ...file, filename: "same.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      filePath: "", content: "第一份图注", textSource: { firstAuthorOffset: 0 }, embeddedImageCount: 1,
      botInputId: "input-00000000-0000-0000-0000-000000000001" }
    const files = [
      { ...file, filename: "text-only.html", filePath: "", mimeType: "text/html", botInputId: "input-00000000-0000-0000-0000-000000000002" },
      first,
      { ...file, filename: "independent.png", filePath: "", mimeType: "image/png", content: "",
        botInputId: "input-00000000-0000-0000-0000-000000000003" },
      { ...first, content: "第二份图注", embeddedImageCount: 20, botInputId: "input-00000000-0000-0000-0000-000000000004" }
    ]
    const recipients = [{ botId: "a", scope: { version: 1, mode: "images", modelId: "vision", capability: "vision", omittedImages: 0 } }]
    const sendGroup = vi.fn().mockRejectedValueOnce(Error("lost ACK")).mockResolvedValue(undefined)
    const preflightAttachments = vi.fn().mockResolvedValue(recipients)
    const client = { hostId: "local", sendGroup, preflightAttachments } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "Compare both group reports.", attachments: files, targets: ["a"] })
    expect(useBotGroupDrafts.getState().drafts[key].storageError).toBeNull()
    await sendGroupDraft(client, group)
    const sent = sendGroup.mock.calls[0][0]
    expect(sent.inputImageIds).toEqual(files.map(file => file.botInputId))
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    expect(useBotGroupDrafts.getState().drafts[key].attachments).toEqual(files)
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[1][0]).toEqual(sent)
    expect(preflightAttachments).toHaveBeenCalledTimes(1)
  })

  it.each([undefined, "invalid-id"])("requires a valid retained input ID for a pathless group document (%s)", botInputId => {
    const input = { ...file, filePath: "", botInputId }
    useBotGroupDrafts.getState().edit(key, { attachments: [input] })
    expect(useBotGroupDrafts.getState().drafts[key].storageError).toContain("暂未保存")
    expect(values.size).toBe(0)
  })

  it("retains all members and files until mixed direct-image delivery is explicitly confirmed", async () => {
    const image = { ...file, filename: "chart.png", filePath: "", mimeType: "image/png",
      botInputId: "input-00000000-0000-0000-0000-000000000001" }
    const recipients = [
      { botId: "a", scope: { version: 1, mode: "images", modelId: "vision", capability: "vision", omittedImages: 0 } },
      { botId: "b", scope: { version: 1, mode: "text", modelId: "text", capability: "text", omittedImages: 1 } }
    ]
    const sendGroup = vi.fn().mockResolvedValue(undefined)
    const preflightAttachments = vi.fn(async (input) => {
      if (!input.allowTextOnly) throw Error("请确认")
      return recipients.map(target => ({ ...target, fileSummaries: [{ position: 1, kind: "image",
        mode: target.botId === "a" ? "images" : "omitted", filename: "chart.png", imageCount: 1 }] }))
    })
    const client = { hostId: "local", sendGroup, preflightAttachments } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "compare", attachments: [image],
      targets: ["a", "b"], replyTo: { id: "source", ordinal: 1, text: "quote", authorBotId: "c" } })
    const groupWithQuote = { ...group, memberIds: ["a", "b", "c"] }
    await sendGroupDraft(client, groupWithQuote, () => false)
    expect(sendGroup).not.toHaveBeenCalled()
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({ text: "compare", attachments: [image], request: null })
    const confirmation = vi.fn(() => true)
    await sendGroupDraft(client, groupWithQuote, confirmation)
    expect(confirmation).toHaveBeenCalledWith([expect.objectContaining({ fileSummaries: [expect.objectContaining({ mode: "images" })] }),
      expect.objectContaining({ fileSummaries: [expect.objectContaining({ mode: "omitted" })] })])
    expect(sendGroup.mock.calls[0][0].attachmentSubmission.recipients).toEqual(recipients)
    expect(sendGroup.mock.calls[0][0]).toMatchObject({
      targetBotIds: ["a", "b"], replyToId: "source", attachmentSubmission: { userText: "compare", allowTextOnly: true, recipients }
    })
  })

  it("checks an uncertain parent's ID before a changed visual draft can create another submission", async () => {
    const first = { ...file, filename: "old.png", mimeType: "image/png", botInputId: "input-00000000-0000-0000-0000-000000000001" }
    const later = { ...first, filename: "new.png", botInputId: "input-00000000-0000-0000-0000-000000000002" }
    const recipients = [{ botId: "a", scope: { version: 1, mode: "images", modelId: "v", capability: "vision", omittedImages: 0 } }]
    const preflightAttachments = vi.fn().mockResolvedValue(recipients)
    const queryGroupAttachmentSubmission = vi.fn().mockResolvedValue("accepted")
    const sendGroup = vi.fn().mockRejectedValueOnce(Error("ack lost")).mockResolvedValue(undefined)
    const client = { hostId: "local", sendGroup, preflightAttachments, queryGroupAttachmentSubmission } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "first", attachments: [first], targets: ["a"] })
    await sendGroupDraft(client, group)
    const original = sendGroup.mock.calls[0][0]
    useBotGroupDrafts.getState().edit(key, { text: "later", attachments: [first, later] })
    expect(useBotGroupDrafts.getState().drafts[key].error).toBe("ack lost")
    await sendGroupDraft(client, group)
    expect(queryGroupAttachmentSubmission).toHaveBeenCalledWith(group.id, original.requestId)
    expect(sendGroup.mock.calls[1][0]).toEqual(original)
    expect(preflightAttachments).toHaveBeenCalledTimes(1)
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({ text: "later", attachments: [later], request: null })
  })

  it("discards stale preflight results when the selected recipients change", async () => {
    const image = { ...file, filename: "chart.png", mimeType: "image/png", botInputId: "input-00000000-0000-0000-0000-000000000001" }
    let finish!: (value: unknown[]) => void
    const sendGroup = vi.fn()
    const client = { hostId: "local", sendGroup, preflightAttachments: () => new Promise(resolve => { finish = resolve }) } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "review", attachments: [image], targets: ["a"] })
    const pending = sendGroupDraft(client, group)
    useBotGroupDrafts.getState().edit(key, { targets: ["b"] })
    finish([{ botId: "a", scope: { version: 1, mode: "images", capability: "vision", modelId: "v", omittedImages: 0 } }])
    await pending
    expect(sendGroup).not.toHaveBeenCalled()
    expect(useBotGroupDrafts.getState().drafts[key].request).toBeNull()
  })

  it("restores reply metadata and retries the same quote without dropping text, files or recipients", async () => {
    const sendGroup = vi
      .fn()
      .mockRejectedValueOnce(new Error("Response lost"))
      .mockResolvedValue(undefined)
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    const replyTo = { id: "prior-message", ordinal: 12, text: "Original result", authorBotId: "a" }
    useBotGroupDrafts
      .getState()
      .edit(key, { text: "Check this", attachments: [file], targets: ["b"], replyTo })
    await sendGroupDraft(client, group)
    const sent = sendGroup.mock.calls[0][0]
    expect(sent).toMatchObject({ replyToId: replyTo.id, targetBotIds: ["b"] })
    expect(sent.text).not.toContain(replyTo.text)
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    expect(useBotGroupDrafts.getState().drafts[key].replyTo).toEqual(replyTo)
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[1][0]).toEqual(sent)
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({
      text: "",
      attachments: [],
      replyTo: null,
      request: null
    })
  })
  it("restores an explicit recipient with another member's quote and attachment without adding the author", async () => {
    const sendGroup = vi.fn().mockResolvedValue(undefined)
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    const replyTo = { id: "b-result", ordinal: 12, text: "B's result", authorBotId: "b" }
    const selected = insertGroupMention("@", { start: 0, end: 1 }, [], "a", "甲")
    useBotGroupDrafts.getState().edit(key, {
      text: selected.text + "核对原件",
      mentions: selected.mentions,
      attachments: [file],
      replyTo
    })
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    await sendGroupDraft(client, group)
    expect(sendGroup).toHaveBeenCalledOnce()
    expect(sendGroup.mock.calls[0][0]).toMatchObject({
      targetBotIds: ["a"],
      mentions: selected.mentions,
      replyToId: replyTo.id
    })
    expect(sendGroup.mock.calls[0][0].text).toContain(file.content)
  })
  it("cancels only the reply target and preserves a newer draft after an in-flight send", async () => {
    let settle!: () => void
    const sendGroup = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve
        })
    )
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    const replyTo = { id: "prior-message", ordinal: 12, text: "Original result", authorBotId: "a" }
    useBotGroupDrafts
      .getState()
      .edit(key, { text: "Keep this draft", attachments: [file], replyTo })
    useBotGroupDrafts.getState().edit(key, { replyTo: null })
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({
      text: "Keep this draft",
      attachments: [file],
      replyTo: null
    })
    useBotGroupDrafts.getState().edit(key, { replyTo })
    const pending = sendGroupDraft(client, group)
    const nextReply = { id: "another-message", ordinal: 13, text: "New result", authorBotId: "b" }
    useBotGroupDrafts.getState().edit(key, { text: "Next draft", replyTo: nextReply })
    settle()
    await pending
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({
      text: "Next draft",
      replyTo: nextReply,
      request: null
    })
  })
  it("restores text, retained attachments and recipients, then retries uncertain delivery with the original ID", async () => {
    const sendGroup = vi
      .fn()
      .mockRejectedValueOnce(new Error("Response lost"))
      .mockResolvedValue(undefined)
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    useBotGroupDrafts
      .getState()
      .edit(key, { text: "核对原文件", attachments: [file], targets: ["b"] })
    await sendGroupDraft(client, group)
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({
      text: "核对原文件",
      attachments: [file],
      targets: ["b"],
      sending: false,
      request: { id: sendGroup.mock.calls[0][0].requestId }
    })
    expect(sendGroup).toHaveBeenCalledTimes(1)
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[1][0]).toEqual(sendGroup.mock.calls[0][0])
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({
      text: "",
      attachments: [],
      request: null
    })
  })
  it("restores mention IDs and dispatches only the chosen same-name member", async () => {
    const sendGroup = vi.fn().mockResolvedValue(undefined)
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    const chosen = insertGroupMention("@", { start: 0, end: 1 }, [], "b", "同名 Bot")
    useBotGroupDrafts
      .getState()
      .edit(key, { text: chosen.text + "核对", mentions: chosen.mentions })
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[0][0].targetBotIds).toEqual(["b"])
    expect(useBotGroupDrafts.getState().drafts[key].mentions).toEqual([])
  })
  it("does not redirect a selected removed member to the remaining group", async () => {
    const sendGroup = vi.fn()
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    const chosen = insertGroupMention("@", { start: 0, end: 1 }, [], "gone", "已离群")
    useBotGroupDrafts.getState().edit(key, { text: chosen.text, mentions: chosen.mentions })
    await sendGroupDraft(client, group)
    expect(sendGroup).not.toHaveBeenCalled()
    expect(useBotGroupDrafts.getState().drafts[key].error).toContain("不在本群")
  })
  it("persists normalized mention ranges with attachments and retries after remount without duplicate dispatch", async () => {
    const sendGroup = vi
      .fn()
      .mockRejectedValueOnce(new Error("lost response"))
      .mockResolvedValue(undefined)
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    const chosen = insertGroupMention("  @", { start: 2, end: 3 }, [], "b", "甲")
    useBotGroupDrafts
      .getState()
      .edit(key, { text: chosen.text + "核对", mentions: chosen.mentions, attachments: [file] })
    await sendGroupDraft(client, group)
    const sent = sendGroup.mock.calls[0][0]
    expect(sent.text.startsWith("@甲 核对")).toBe(true)
    expect(sent.mentions).toEqual([{ start: 0, end: 2, botId: "b", label: "甲" }])
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[1][0]).toEqual(sent)
  })
  it.each(["ranges-first", "identity-first"])(
    "retries an already persisted uncertain mention request with %s fields using its original ID",
    async (order) => {
      const sendGroup = vi
        .fn()
        .mockRejectedValueOnce(new Error("lost response"))
        .mockResolvedValue(undefined)
      const client = { hostId: "local", sendGroup } as unknown as BotClient
      const chosen = insertGroupMention("  @", { start: 2, end: 3 }, [], "b", "甲")
      useBotGroupDrafts
        .getState()
        .edit(key, { text: chosen.text + "核对", mentions: chosen.mentions, attachments: [file] })
      await sendGroupDraft(client, group)
      const sent = sendGroup.mock.calls[0][0]
      const storageKey = [...values.keys()][0]
      const saved = JSON.parse(values.get(storageKey)!)
      saved.request.mentions = JSON.stringify([
        order === "ranges-first"
          ? { start: 0, end: 2, botId: "b", label: "甲" }
          : { botId: "b", label: "甲", start: 0, end: 2 }
      ])
      values.set(storageKey, JSON.stringify(saved))
      useBotGroupDrafts.setState({ drafts: {} })
      useBotGroupDrafts.getState().restore(key)
      await sendGroupDraft(client, group)
      expect(sendGroup).toHaveBeenCalledTimes(2)
      expect(sendGroup.mock.calls[1][0]).toEqual(sent)
    }
  )
  it("creates a new request when the selected mention range changes within identical text", async () => {
    const sendGroup = vi
      .fn()
      .mockRejectedValueOnce(new Error("lost response"))
      .mockResolvedValue(undefined)
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, {
      text: "@甲 @甲 核对",
      mentions: [{ start: 0, end: 2, botId: "b", label: "甲" }]
    })
    await sendGroupDraft(client, group)
    useBotGroupDrafts.getState().edit(key, {
      mentions: [{ start: 3, end: 5, botId: "b", label: "甲" }]
    })
    await sendGroupDraft(client, group)
    const [first, second] = sendGroup.mock.calls.map(([input]) => input)
    expect(second.text).toBe(first.text)
    expect(second.targetBotIds).toEqual(first.targetBotIds)
    expect(second.mentions).toEqual([{ start: 3, end: 5, botId: "b", label: "甲" }])
    expect(second.requestId).not.toBe(first.requestId)
  })
  it("upgrades existing v1 drafts without losing attachments or retry identity", () => {
    useBotGroupDrafts.getState().edit(key, { text: "旧草稿", attachments: [file] })
    const storageKey = [...values.keys()][0]
    const old = JSON.parse(values.get(storageKey)!)
    delete old.mentions
    values.set(storageKey, JSON.stringify(old))
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({
      text: "旧草稿",
      attachments: [file],
      mentions: []
    })
  })
  it("retries a pre-upgrade unacknowledged mention with its original payload and request ID", async () => {
    const sendGroup = vi
      .fn()
      .mockRejectedValueOnce(new Error("lost response"))
      .mockResolvedValue(undefined)
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    const chosen = insertGroupMention("@", { start: 0, end: 1 }, [], "b", "甲")
    useBotGroupDrafts
      .getState()
      .edit(key, { text: chosen.text + "核对", mentions: chosen.mentions })
    await sendGroupDraft(client, group)
    const storageKey = [...values.keys()][0]
    const legacy = JSON.parse(values.get(storageKey)!)
    delete legacy.request.mentions
    values.set(storageKey, JSON.stringify(legacy))
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[1][0].requestId).toBe(sendGroup.mock.calls[0][0].requestId)
    expect(sendGroup.mock.calls[1][0].mentions).toBeUndefined()
    expect(sendGroup.mock.calls[1][0].targetBotIds).toEqual(["b"])
  })
  it("retains an invalid saved retry record without silently creating another request", async () => {
    const sendGroup = vi.fn().mockRejectedValue(new Error("Lost acknowledgement"))
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "Original work" })
    await sendGroupDraft(client, group)
    const originalId = sendGroup.mock.calls[0][0].requestId
    const storageKey = [...values.keys()][0]
    const saved = JSON.parse(values.get(storageKey)!)
    saved.request.targets = "not JSON"
    values.set(storageKey, JSON.stringify(saved))
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    await sendGroupDraft(client, group)
    expect(sendGroup).toHaveBeenCalledOnce()
    expect(useBotGroupDrafts.getState().drafts[key].request?.id).toBe(originalId)
    expect(useBotGroupDrafts.getState().drafts[key].error).not.toBeNull()
    expect(useBotGroupDrafts.getState().drafts[key].text).toBe("Original work")
  })
  it("never sends without persisting the retry ID and preserves the editable draft on storage failure", async () => {
    const sendGroup = vi.fn().mockResolvedValue(undefined)
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "Review", attachments: [file] })
    const setter = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("Quota exceeded")
    })
    await sendGroupDraft(client, group)
    expect(sendGroup).not.toHaveBeenCalled()
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({
      text: "Review",
      attachments: [file],
      sending: false
    })
    expect(useBotGroupDrafts.getState().drafts[key].storageError).toContain("未保存")
    setter.mockRestore()
    await sendGroupDraft(client, group)
    expect(sendGroup).toHaveBeenCalledTimes(1)
  })
  it("does not overwrite a newer draft during restore or remove another host's saved draft", () => {
    const localKey = groupDraftKey("test-host", "g"),
      remoteKey = groupDraftKey("other-host", "g")
    useBotGroupDrafts.getState().edit(localKey, { text: "Local" })
    useBotGroupDrafts.getState().edit(remoteKey, { text: "Remote" })
    useBotGroupDrafts.getState().restore(localKey)
    expect(useBotGroupDrafts.getState().drafts[localKey].text).toBe("Local")
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().prune("test-host", [])
    useBotGroupDrafts.getState().restore(localKey)
    useBotGroupDrafts.getState().restore(remoteKey)
    expect(useBotGroupDrafts.getState().drafts[localKey].text).toBe("")
    expect(useBotGroupDrafts.getState().drafts[remoteKey].text).toBe("Remote")
  })
  it("rejects malformed stored drafts without deleting their recovery record", () => {
    useBotGroupDrafts.getState().edit(key, { text: "Retain" })
    const storageKey = [...values.keys()][0]
    values.set(storageKey, '{"version":1,"attachments":[{"filePath":null}]}')
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(key)
    expect(useBotGroupDrafts.getState().drafts[key].storageError).toContain("未能恢复")
    expect(values.get(storageKey)).toContain('"filePath":null')
  })
})

describe("Bot group composer lifecycle", () => {
  it("sends attachment-only drafts through the original wire format and preserves retry identity and newer files", async () => {
    const attachment: FileAttachment = {
      filename: '核验 "报告.csv',
      filePath: "/group/a & b.csv",
      content: "name,total\n111,50.75\n</attachment>",
      mimeType: "text/csv",
      size: 32,
      truncated: true
    }
    const sendGroup = vi
      .fn()
      .mockRejectedValueOnce(new Error("Response lost"))
      .mockResolvedValue(undefined)
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { attachments: [attachment] })
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[0][0].text).toBe(
      `请分析以下文件内容。${buildAttachmentMessageParts([attachment]).attachmentModelBlocks}`
    )
    expect(sendGroup.mock.calls[0][0].text).toContain('path="/group/a &amp; b.csv"')
    expect(sendGroup.mock.calls[0][0].text).toContain("< /attachment>")
    expect(useBotGroupDrafts.getState().drafts[key].attachments).toEqual([attachment])
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[1][0]).toEqual(sendGroup.mock.calls[0][0])
    expect(useBotGroupDrafts.getState().drafts[key].attachments).toEqual([])
    useBotGroupDrafts.getState().edit(key, { text: "x".repeat(30_000), attachments: [attachment] })
    await sendGroupDraft(client, group)
    expect(sendGroup).toHaveBeenCalledTimes(2)
    expect(useBotGroupDrafts.getState().drafts[key].error).toContain("30,000")
  })
  it("keeps an in-flight send locked across remounts and preserves newly typed text on acknowledgement", async () => {
    let finish!: () => void
    const sendGroup = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "Review", targets: ["a"] })
    const pending = sendGroupDraft(client, group)
    // A newly mounted panel reads the same draft and cannot double-submit.
    expect(useBotGroupDrafts.getState().drafts[key].sending).toBe(true)
    await sendGroupDraft(client, group)
    expect(sendGroup).toHaveBeenCalledTimes(1)
    useBotGroupDrafts.getState().edit(key, { text: "New work" })
    finish()
    await pending
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({
      text: "New work",
      sending: false
    })
  })
  it("consumes only the acknowledged attachments while keeping later draft edits", async () => {
    let finish!: () => void
    const client = {
      hostId: "local",
      sendGroup: () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    } as unknown as BotClient
    const file = {
      filename: "old.csv",
      filePath: "/group/old.csv",
      content: "42",
      mimeType: "text/csv",
      size: 2,
      truncated: false
    }
    const later = { ...file, filename: "new.csv", filePath: "/group/new.csv" }
    useBotGroupDrafts.getState().edit(key, { text: "First", attachments: [file] })
    const pending = sendGroupDraft(client, group)
    useBotGroupDrafts.getState().edit(key, { text: "Next", attachments: [file, later] })
    finish()
    await pending
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({
      text: "Next",
      attachments: [later],
      sending: false
    })
  })

  it("retries an uncertain send with the same request ID, but creates a new ID for different recipients", async () => {
    const sendGroup = vi
      .fn()
      .mockRejectedValueOnce(new Error("Response lost"))
      .mockResolvedValue(undefined)
    const client = { hostId: "local", sendGroup } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "Review", targets: ["b", "a", "removed"] })
    await sendGroupDraft(client, group)
    expect(useBotGroupDrafts.getState().drafts[key]).toMatchObject({
      text: "Review",
      error: "Response lost"
    })
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[1][0]).toEqual(sendGroup.mock.calls[0][0])
    expect(sendGroup.mock.calls[0][0].targetBotIds).toEqual(["a", "b"])
    expect(useBotGroupDrafts.getState().drafts[key].text).toBe("")
    useBotGroupDrafts.getState().edit(key, { text: "Review", targets: ["a"] })
    await sendGroupDraft(client, group)
    expect(sendGroup.mock.calls[2][0].requestId).not.toBe(sendGroup.mock.calls[0][0].requestId)
  })

  it("does not clear a replacement draft with identical text or recreate deleted group state", async () => {
    let finish!: () => void
    const client = {
      hostId: "local",
      sendGroup: () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    } as unknown as BotClient
    useBotGroupDrafts.getState().edit(key, { text: "Review" })
    const first = sendGroupDraft(client, group)
    useBotGroupDrafts.getState().edit(key, { text: "" })
    useBotGroupDrafts.getState().edit(key, { text: "Review" })
    const layout = { doc: groupEditorContent("Review", []), parts: [{ type: "text" as const, text: "Review" }],
      text: "Review", mentions: [], from: 2, to: 2 }
    saveBotEditorLayout(key, layout)
    finish()
    await first
    expect(loadBotEditorLayout(key, "Review")).toMatchObject({ from: 2 })
    expect(useBotGroupDrafts.getState().drafts[key].text).toBe("Review")
    const second = sendGroupDraft(client, group)
    const remoteKey = groupDraftKey("remote", group.id)
    useBotGroupDrafts.getState().edit(remoteKey, { text: "Remote draft" })
    useBotGroupDrafts.getState().prune("local", [])
    finish()
    await second
    expect(useBotGroupDrafts.getState().drafts[key]).toBeUndefined()
    expect(useBotGroupDrafts.getState().drafts[remoteKey].text).toBe("Remote draft")
    expect(loadBotEditorLayout(key, "Review")).toBeUndefined()
  })
})

it("keeps a quoted Bot message with its IM draft across restore and retries, without folding it into the public text", async () => {
  const sendConversation = vi.fn().mockRejectedValueOnce(new Error("lost")).mockResolvedValue(undefined)
  const client = { hostId: "local", im: { sendConversation } } as unknown as BotClient
  const local = imDraftKey("local", "room", "app")
  const sync = imDraftKey("local", "room", "sync")
  const imReply = { bindingId: "room", bindingVersion: 2, threadId: "parent",
    reply: { id: "assistant:1", role: "assistant" as const, ordinal: 0, text: "私下讨论的内容" } }
  const workReference = { botId: "bot", workId: "work", title: "核对", threadId: "task",
    parentThreadId: "parent", group: { id: "room", version: 2 } }
  const { edit, restore } = useBotGroupDrafts.getState()
  const current = () => useBotGroupDrafts.getState().drafts[local]
  edit(local, { imReply })
  useBotGroupDrafts.setState({ drafts: {} })
  restore(local)
  restore(sync)
  expect(current().imReply).toEqual(imReply)
  expect(useBotGroupDrafts.getState().drafts[sync].imReply).toBeUndefined()
  edit(local, { workReference, text: "查一下进度" })
  await sendImGroupDraft(client, "bot", "room", "app", true)
  expect(sendConversation).toHaveBeenCalledWith("bot", "room", expect.any(String), "查一下进度", "group",
    undefined, workReference, imReply)
  useBotGroupDrafts.setState({ drafts: {} })
  restore(local)
  expect(current().imReply).toEqual(imReply)
  await sendImGroupDraft(client, "bot", "room", "app")
  expect(sendConversation.mock.calls[1]).toEqual(sendConversation.mock.calls[0])
  expect(current().imReply).toBeUndefined()
  expect(current().text).toBe("")
})

it("keeps unsent text and attachments with the quoted task, room, binding version and publication mode", async () => {
  const local = imDraftKey("local", "room", "app")
  const a = { botId: "bot", workId: "a", threadId: "ta", title: "同名任务", parentThreadId: "p",
    group: { id: "room", version: 1 } }
  const b = { ...a, workId: "b", threadId: "tb" }
  const file = { filename: "A.csv", filePath: "/group/A.csv", mimeType: "text/csv",
    size: 1, content: "a", truncated: false, botInputId: "input-00000000-0000-4000-8000-000000000001" }
  const { edit, restore } = useBotGroupDrafts.getState()
  const current = () => useBotGroupDrafts.getState().drafts[local]
  edit(local, { text: "A 的附件", attachments: [file] })
  edit(local, { workReference: a })
  expect(current()).toMatchObject({ workReference: a, text: "A 的附件", attachments: [file] })
  edit(local, { workReference: b })
  expect(current()).toMatchObject({ workReference: b, text: "", attachments: [] })
  edit(local, { text: "B 的要求" })
  useBotGroupDrafts.setState({ drafts: {} })
  restore(local)
  expect(current()).toMatchObject({ workReference: b, text: "B 的要求", attachments: [] })
  const sync = imDraftKey("local", "room", "sync")
  edit(sync, { workReference: a })
  expect(useBotGroupDrafts.getState().drafts[sync]).toMatchObject({ text: "", attachments: [] })
  edit(local, { workReference: { ...a, group: { id: "room", version: 2 } } })
  expect(current()).toMatchObject({ text: "", attachments: [] })
  edit(local, { workReference: a })
  expect(current()).toMatchObject({ workReference: a, text: "A 的附件", attachments: [file] })
  edit(local, { workReference: b })
  const sendConversation = vi.fn().mockResolvedValue(undefined)
  await sendImGroupDraft({ hostId: "local", im: { sendConversation } } as unknown as BotClient, "bot", "room", "app")
  expect(sendConversation).toHaveBeenCalledWith("bot", "room", expect.any(String), "B 的要求", "app", undefined, b)
  edit(local, { workReference: a })
  expect(current()).toMatchObject({ workReference: a, text: "A 的附件", attachments: [file] })
  edit(local, { workReference: b })
  expect(current()).toMatchObject({ workReference: b, text: "", attachments: [] })
})

it("pins a quoted follow-up to the original group task across retries and clears it after success", async () => {
  const sendConversation = vi.fn().mockRejectedValueOnce(new Error("lost")).mockResolvedValue(undefined)
  const send = vi.fn()
  const client = { hostId: "local", send, im: { sendConversation } } as unknown as BotClient
  const local = imDraftKey("local", "room", "sync")
  const workReference = { botId: "bot", workId: "work", threadId: "work-thread", title: "核对",
    parentThreadId: "main", group: { id: "room", version: 4 } }
  useBotGroupDrafts.getState().edit(local, { text: "继续", workReference })
  await sendImGroupDraft(client, "bot", "room", "sync")
  useBotGroupDrafts.setState({ drafts: {} })
  useBotGroupDrafts.getState().restore(local)
  useBotGroupDrafts.getState().edit(local, { workReference: { ...workReference, workId: "another" } })
  expect(useBotGroupDrafts.getState().drafts[local].workReference).toEqual(workReference)
  await sendImGroupDraft(client, "bot", "room", "sync")
  expect(sendConversation.mock.calls[0]).toEqual(["bot", "room", expect.any(String), "继续", "sync", undefined, workReference])
  expect(sendConversation.mock.calls[1]).toEqual(sendConversation.mock.calls[0])
  expect(useBotGroupDrafts.getState().drafts[local].workReference).toBeUndefined()
  useBotGroupDrafts.getState().edit(local, { text: "另一条", workReference: { ...workReference, group: { id: "other", version: 1 } } })
  await sendImGroupDraft(client, "bot", "room", "sync")
  expect(useBotGroupDrafts.getState().drafts[local].error).toBeTruthy()
  expect(sendConversation).toHaveBeenCalledTimes(2)
  expect(send).not.toHaveBeenCalled()
})

it("never publishes an older unconfirmed direct send on a sync retry", async () => {
  const sendConversation = vi.fn()
  const client = { hostId: "local", im: { sendConversation } } as unknown as BotClient
  const local = imDraftKey("local", "room", "sync")
  const workReference = { botId: "bot", workId: "work", threadId: "task", title: "检查",
    parentThreadId: "main", group: { id: "room", version: 1 } }
  useBotGroupDrafts.getState().edit(local, { text: "仅给任务", workReference })
  const draft = useBotGroupDrafts.getState().drafts[local]
  useBotGroupDrafts.setState({ drafts: { [local]: { ...draft,
    request: { id: "legacy", text: draft.text, targets: "[]", revision: draft.revision, imIntent: "sync", workReference } } } })
  await sendImGroupDraft(client, "bot", "room", "sync")
  expect(sendConversation).not.toHaveBeenCalled()
  expect(useBotGroupDrafts.getState().drafts[local].error).toContain("旧版")
})

describe("Zhaohu member mentions", () => {
  const selected = {
    bindingId: "room", bindingVersion: 3,
    members: ["a", "b"].map(c => ({ memberRef: c.repeat(64), name: "李明", nickname: c, role: "member" as const }))
  }
  const references = selected.members.map(m => m.memberRef)
  const draftKey = imDraftKey("local", "room", "sync")
  const clientWith = (sendConversation: ReturnType<typeof vi.fn>) =>
    ({ hostId: "local", im: { sendConversation, searchGroupMembers: vi.fn() } }) as unknown as BotClient

  it("keeps same-name recipients across restart/retry without putting names or ids into the body", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("网络超时")).mockResolvedValue(undefined)
    const client = clientWith(send)
    useBotGroupDrafts.getState().edit(draftKey, { text: "请检查", imMembers: selected })
    await sendImGroupDraft(client, "bot", "room", "sync", false, 3)
    expect(JSON.parse(values.get("cmb-bot-group-draft-v1:" + draftKey)!)).toMatchObject({ version: 2 })
    expect(send).toHaveBeenCalledWith("bot", "room", expect.any(String), "请检查", "sync", undefined, undefined, undefined, references, ["李明", "李明"], 3)
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(draftKey)
    expect(useBotGroupDrafts.getState().drafts[draftKey].imMembers).toEqual(selected)
    await sendImGroupDraft(client, "bot", "room", "sync", false, 3)
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
    expect(useBotGroupDrafts.getState().drafts[draftKey].imMembers).toBeUndefined()
  })

  it("does not silently downgrade a mention after switching group, version or client", async () => {
    const send = vi.fn()
    const client = clientWith(send)
    for (const [id, version, intent] of [["room", 4, "sync"], ["other", 3, "sync"]] as const) {
      const target = imDraftKey(client.hostId, id, intent)
      useBotGroupDrafts.getState().edit(target, { text: "核对", imMembers: selected })
      await sendImGroupDraft(client, "bot", id, intent, false, version)
      expect(useBotGroupDrafts.getState().drafts[target].error).toBeTruthy()
    }
    const oldClient = { hostId: "local", im: { sendConversation: send } } as unknown as BotClient
    useBotGroupDrafts.getState().edit(draftKey, { text: "核对", imMembers: selected })
    await sendImGroupDraft(oldClient, "bot", "room", "sync", false, 3)
    expect(useBotGroupDrafts.getState().drafts[draftKey].error).toContain("不支持")
    expect(send).not.toHaveBeenCalled()
    useBotGroupDrafts.getState().edit(draftKey, { imMembers: undefined })
    await sendImGroupDraft(oldClient, "bot", "room", "sync", false, 3)
    expect(send).toHaveBeenCalledWith("bot", "room", expect.any(String), "核对", "sync")
  })

  it.each([false, true])("freezes the chosen audience independently of selected members on retry (publish=%s)", async publish => {
    const send = vi.fn().mockRejectedValueOnce(new Error("重试")).mockResolvedValue(undefined)
    const client = clientWith(send)
    const target = imDraftKey(client.hostId, "room", "app")
    useBotGroupDrafts.getState().edit(target, { text: "通知", imMembers: selected })
    await sendImGroupDraft(client, "bot", "room", "app", publish, 3)
    useBotGroupDrafts.setState({ drafts: {} })
    useBotGroupDrafts.getState().restore(target)
    await sendImGroupDraft(client, "bot", "room", "app", !publish, 3)
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
    expect(send.mock.calls[1]).toEqual(["bot", "room", expect.any(String), "通知", publish ? "group" : "app",
      undefined, undefined, undefined, references, ["李明", "李明"], 3])
    useBotGroupDrafts.getState().edit(target, { text: "新消息" })
    await sendImGroupDraft(client, "bot", "room", "app", false, 3)
    expect(send.mock.calls[2]).toEqual(["bot", "room", expect.any(String), "新消息", "app"])
  })
})
