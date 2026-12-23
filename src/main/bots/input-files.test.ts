import { afterEach, expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BotStore } from "./store"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { snapshotBotDeliveryFile } from "./file-copy"
import { canRequestWorkOriginal, inputAttachmentHash, projectSkillWorkInput,
  restrictBotOriginal, workOriginalCopy } from "./input-files"
import type { BotTask } from "../../shared/bots/contracts"
import type { FileAttachment } from "../../shared/file-attachment"
import { botDocumentOptions } from "../file-attachment-parser/protocol"
import { canonicalBotMessageInput } from "../../shared/bots/message-mentions"
import { parseSendBotMessage } from "../../shared/bots/validation"
import { buildAttachmentMessageParts } from "../../shared/attachment-message-parts"

const databases: NativeSqliteAdapter[] = [], directories: string[] = []
afterEach(async () => {
  databases.splice(0).forEach(db => db.close())
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})
function fixture() {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  databases.push(db)
  let now = 1000
  const store = new BotStore(db, () => now)
  const bot = store.create({ name: "Inputs", instructions: "", color: "#ea2845", modelRef: null })
  const peer = store.create({ name: "Other", instructions: "", color: "#ea2845", modelRef: null })
  return { db, store, bot, peer, advance: (ms: number) => { now += ms } }
}
function attachment(filePath = "/fixture/.bot-deliveries/hash/design.md") {
  return { filename: "design.md", filePath, content: "VERSION ONE", size: 11, mimeType: "text/markdown", truncated: false }
}

it("keeps picker byte versions and request identities through a store restart and lost replies", async () => {
  const f = fixture()
  const root = await mkdtemp(join(tmpdir(), "bot-input-"))
  directories.push(root)
  const source = join(root, "design.md")
  await writeFile(source, "VERSION ONE")
  const version = await snapshotBotDeliveryFile(root, source, new AbortController().signal)
  const original = f.store.retainInputFile(f.bot.id, attachment(source), version.attachmentPath)
  expect(original.filePath).toBe(source)
  expect(buildAttachmentMessageParts([original]).attachmentModelBlocks).not.toContain(".bot-deliveries")
  const input = parseSendBotMessage({ botId: f.bot.id, requestId: "selected-input", message: "Implement the selected design", inputFileIds: [original.botInputId] })
  const first = f.store.enqueue(input)
  await writeFile(source, "VERSION TWO")
  const restarted = new BotStore(f.db)
  expect(restarted.enqueue(input).id).toBe(first.id)
  const [retained] = restarted.inputFiles(f.bot.id, [original.botInputId!])
  expect(await readFile(retained.file.filePath, "utf8")).toBe("VERSION ONE")
  expect(retained.file).not.toHaveProperty("content")
  expect(first.origin).toMatchObject({ kind: "user", inputFileIds: [original.botInputId] })
  const digest = (ids?: string[]) => createHash("sha256").update(canonicalBotMessageInput(input.message, undefined, ids)).digest("hex")
  expect(restarted.requestReceipts(f.bot.id, [{ requestId: input.requestId, messageHash: digest(input.inputFileIds) }]))
    .toEqual([{ requestId: input.requestId, state: "accepted" }])
  expect(restarted.requestReceipts(f.bot.id, [{ requestId: input.requestId, messageHash: digest() }]))
    .toEqual([{ requestId: input.requestId, state: "conflict" }])
  const revised = restarted.retainInputFile(f.bot.id, attachment(source), "/other-version")
  expect(() => restarted.enqueue({ ...input, inputFileIds: [revised.botInputId!] })).toThrow("另一条消息")
})

it("accepts only the actual Bot's issued references, not XML, unknown IDs, or another scope", () => {
  const f = fixture()
  const original = f.store.retainInputFile(f.bot.id, attachment("/editable/design.md"), attachment().filePath)
  const input = { botId: f.bot.id, requestId: "scope", message: "read", inputFileIds: [original.botInputId!] }
  expect(() => f.store.enqueue({ ...input, botId: f.peer.id })).toThrow("不属于当前 Bot")
  expect(() => f.store.enqueue({ ...input, inputFileIds: ["input-22222222-2222-2222-2222-222222222222"] })).toThrow("不可用")
  expect(() => f.store.enqueue(input, { kind: "schedule", scheduleId: "schedule", nominalAt: "2026-11-10" } as never)).toThrow("原私聊请求")
  const work = f.store.createWork({ botId: f.bot.id, operationId: "work", title: "Work", goal: "Do work" })
  expect(() => f.store.enqueue({ ...input, workId: work.work.id })).toThrow("附件不属于此会话的本机输入")
  const textOnly = f.store.enqueue({ botId: f.bot.id, requestId: "literal", message: `<attachment botInputId="${original.botInputId}" path="/secret">text</attachment>` })
  expect(textOnly.origin).toEqual({ kind: "user", attachmentLayoutVersion: 2 })
  expect(textOnly.origin).not.toHaveProperty("inputFileIds")
  for (const ids of [[original.botInputId, original.botInputId], ["/path"], "not-list"]) {
    expect(() => parseSendBotMessage({ ...input, inputFileIds: ids })).toThrow("附件引用无效")
  }
})

it("requires the exact approved attachment when a live supplement selects a new version of the same file", () => {
  const { store, bot } = fixture()
  const workspace = "/workspace"
  const path = join(workspace, "design.md")
  const first = store.retainInputFile(bot.id, attachment(path), join(workspace, "snapshot-one"))
  const second = store.retainInputFile(bot.id, attachment(path), join(workspace, "snapshot-two"))
  const send = (requestId: string, file: typeof first) => {
    const message = requestId + buildAttachmentMessageParts([file]).attachmentModelBlocks
    const task = store.enqueue({ botId: bot.id, requestId, message, inputFileIds: [file.botInputId!] })
    return { task, message }
  }
  const original = send("choose-first", first)
  store.transition(original.task.id, "running")
  store.recordPreparedInput(original.task.id, original.message)
  const supplement = send("choose-second", second)
  store.recordPreparedInput(supplement.task.id, supplement.message)
  const selected = (reference: string) => store.acceptedDesktopInputFile(original.task.id, reference, true, undefined, workspace)
  expect(selected("design.md")?.id).toBe(first.botInputId)
  expect(store.injectIntoRun(supplement.task.id, original.task.id)).toBe(true)
  expect(() => selected("design.md")).toThrow("多个已选版本")
  expect(() => selected(path)).toThrow("多个已选版本")
  expect(selected(first.botInputId!)?.file.filePath).toBe(join(workspace, "snapshot-one"))
  expect(selected(second.botInputId!)?.file.filePath).toBe(join(workspace, "snapshot-two"))
  expect(selected(join(workspace, "snapshot-two"))?.id).toBe(second.botInputId)
})

it("retains source identity after normal task pruning without retaining the request body", () => {
  const f = fixture()
  const file = f.store.retainInputFile(f.bot.id, attachment("/editable/design.md"), attachment().filePath)
  const input = { botId: f.bot.id, requestId: "old-input", message: "Use the selected design", inputFileIds: [file.botInputId!] }
  const task = f.store.enqueue(input)
  f.store.transition(task.id, "cancelled")
  f.advance(1)
  for (let i = 0; i < 100; i++) {
    const tail = f.store.enqueue({ botId: f.bot.id, requestId: `tail-${i}`, message: "Later request" })
    f.store.transition(tail.id, "cancelled")
  }
  f.advance(31 * 86400000)
  expect(f.store.pruneTaskHistory()).toBe(1)
  expect(() => f.store.getTask(task.id)).toThrow()
  expect(f.store.messageOrigins(f.bot.id, [input.requestId])[0].origin).toEqual(task.origin)
  expect(f.store.desktopMessageImageInput(f.bot.id, file.botInputId!, input.requestId).id).toBe(file.botInputId)
  expect(f.db.exec("SELECT message FROM bot_exchange_archive WHERE id=?", [task.id])[0].values).toEqual([[null]])
  const check = (message: string, ids?: string[]) => ({ requestId: input.requestId,
    messageHash: createHash("sha256").update(canonicalBotMessageInput(message, undefined, ids)).digest("hex") })
  expect(f.store.requestReceipts(f.bot.id, [check(input.message, input.inputFileIds)])[0].state).toBe("accepted")
  expect(f.store.requestReceipts(f.bot.id, [check(input.message)])[0].state).toBe("conflict")
  expect(f.store.requestReceipts(f.bot.id, [check(JSON.stringify([input.message, [], input.inputFileIds]))])[0].state).toBe("conflict")
  expect(f.store.messageOrigins(f.peer.id, [input.requestId])).toEqual([])
})

it("keeps legacy request digests and ordinary sends unchanged", () => {
  const f = fixture()
  expect(canonicalBotMessageInput("hello")).toBe("hello")
  const input = parseSendBotMessage({ botId: f.bot.id, requestId: "old", message: "hello" })
  expect(input).not.toHaveProperty("inputFileIds")
  expect(f.store.enqueue(input).origin).toEqual({ kind: "user" })
})

it.each(["new", "existing"] as const)("uses the retained main-chat bytes for a skill handed to a %s project task", async (target) => {
  const f = fixture()
  const root = await mkdtemp(join(tmpdir(), "bot-skill-handoff-"))
  directories.push(root)
  const source = join(root, "archive.zip")
  await writeFile(source, "selected version")
  const { attachmentPath, size } = await snapshotBotDeliveryFile(root, source, new AbortController().signal)
  const selectedPath = "shared/picker/archive.zip"
  const selection = f.store.retainInputFile(f.bot.id, {
    filename: "archive.zip", filePath: selectedPath, mimeType: "application/octet-stream",
    content: `Original file retained in your workspace: ${JSON.stringify(selectedPath)}.`,
    size, truncated: false
  }, attachmentPath)
  const workspace = { kind: "directory", path: join(root, "project") } as const
  const explicitSkill = { name: "review", path: "/skills/review/SKILL.md" }
  const inputFileIds = [selection.botInputId!]
  const goal = "Inspect the original archive."
  const message = goal + buildAttachmentMessageParts([selection]).attachmentModelBlocks
  const create = { botId: f.bot.id, operationId: target, title: "Project work", goal, workspace }
  const work = target === "new"
    ? f.store.createWork({ ...create, explicitSkill, inputFileIds }, undefined, workspace)
    : f.store.createWork(create, undefined, workspace)
  const send = {
    botId: f.bot.id, workId: work.work.id, requestId: "skill-follow-up", message,
    explicitSkill, inputFileIds, skillDraftFromMain: true as const
  }
  const task = target === "new" ? work.task : f.store.enqueue(send)
  const restarted = new BotStore(f.db)
  expect(restarted.desktopMessageImageInput(f.bot.id, selection.botInputId!, task.requestId, work.work.id).id)
    .toBe(selection.botInputId)
  expect(() => restarted.desktopMessageImageInput(f.bot.id, selection.botInputId!, task.requestId)).toThrow()
  expect(() => restarted.desktopMessageImageInput(f.bot.id, selection.botInputId!, "other", work.work.id)).toThrow()
  expect(task.message).toBe(message)
  const digest = createHash("sha256").update(canonicalBotMessageInput(message, undefined, inputFileIds, explicitSkill)).digest("hex")
  expect(restarted.requestReceipts(f.bot.id, [{ requestId: task.requestId, messageHash: digest }], work.work.id)[0].state).toBe("accepted")
  expect((target === "new"
    ? restarted.createWork({ ...create, explicitSkill, inputFileIds }, undefined, workspace).task
    : restarted.enqueue(send)).id).toBe(task.id)
  await writeFile(source, "later edit")
  const projected = projectSkillWorkInput(task, restarted.inputFiles(f.bot.id, inputFileIds))
  expect(projected).toContain(`path="${attachmentPath}"`)
  expect(projected).toContain(`Original file retained at ${JSON.stringify(attachmentPath)}.`)
  expect(projected).not.toContain(selectedPath)
  expect(await readFile(attachmentPath, "utf8")).toBe("selected version")
  restarted.transition(task.id, "running")
  restarted.recordPreparedInput(task.id, goal)
  expect(restarted.acceptedDesktopInputFile(task.id, attachmentPath)).toBeUndefined()
  restarted.recordPreparedInput(task.id, projected)
  expect(restarted.acceptedDesktopInputFile(task.id, attachmentPath)?.id).toBe(selection.botInputId)
})

it("binds original and selected Word positions while retaining the old parser for legacy receipts", () => {
  const doc = { filename: "test.docx", filePath: "", content: "a", size: 7,
    mimeType: "application/octet-stream", truncated: false }
  expect(botDocumentOptions(doc)).toMatchObject({ legacyWordOrder: true })
  const mixed = { ...doc, wordDrawingOrder: [null, "EMF" as const, null] }
  expect(botDocumentOptions(mixed)).not.toHaveProperty("legacyWordOrder")
  const hash = inputAttachmentHash(mixed)
  expect(hash).not.toBe(inputAttachmentHash(doc))
  expect(hash).not.toBe(inputAttachmentHash({ ...mixed, wordDrawingOrder: ["EMF", null, null] }))
  expect(hash).not.toBe(inputAttachmentHash({ ...mixed, documentFigureNumbers: [3] }))
})

it("binds deferred policy and never transfers a draft, selected range, group or paged document", () => {
  const task = { origin: { kind: "user" } } as BotTask
  const file: FileAttachment = { ...attachment(""), content: "", botDocumentVersion: 2,
    fairText: true, selectionEntry: "bot-private", botInlineReader: "owner", onDemand: true,
    selection: { text: "auto", entry: "bot-private", figures: [], inline: true } }
  const input = (overrides: Partial<FileAttachment>) => {
    const a = { ...file, ...overrides }
    return { id: "input", botId: "bot", file: { ...a, filePath: "managed" },
      attachment: a, blockHash: inputAttachmentHash(a) }
  }
  const authorized = input({})
  expect(restrictBotOriginal(authorized)).toBe(true)
  expect(canRequestWorkOriginal(task, authorized)).toBe(true)
  for (const patch of [
    { botInlineReader: undefined }, { selectionEntry: "bot-group" }, { fileInfoOnly: true },
    { deferredDocument: true }, { filename: "old.pdf" }, { filename: "report.pptx" },
    { selection: { ...file.selection!, text: "none", figures: [1] } }
  ] as Partial<FileAttachment>[]) {
    const denied = input(patch)
    expect(denied.blockHash).not.toBe(authorized.blockHash)
    expect(canRequestWorkOriginal(task, denied)).toBe(false)
  }
  expect(input({ onDemand: undefined }).blockHash).not.toBe(authorized.blockHash)
  const copy = workOriginalCopy(authorized)
  expect(copy.attachment).toMatchObject({ filePath: "managed", content: "" })
  for (const key of ["botDocumentVersion", "botInlineReader", "onDemand", "selection", "selectionEntry"])
    expect(copy.attachment).not.toHaveProperty(key)
  expect(copy.blockHash).toBe(inputAttachmentHash(copy.attachment!))
})

it.each(["none", "head", "all"] as const)(
  "uses no file for a committed %s selection and cannot grant original access on replay", async text => {
    const { inputFileSnapshot, pinBotInputFile, verifyInputFiles } = await import("./input-files")
    const { prepareRestrictedInput } = await import("./restricted-input")
    const { previewBotDocument, readVerifiedBotInput } = await import("./image-import")
    const { store, bot } = fixture()
    const id = "input-11111111-1111-1111-1111-111111111111"
    const digest = "a".repeat(64)
    const path = join(tmpdir(), ".bot-deliveries", digest, "source.md")
    const draft: FileAttachment = { ...attachment(""), content: "", botDocumentVersion: 2,
      fairText: true, selectionEntry: "bot-private", botInlineReader: "owner", deferredDocument: true }
    store.retainInputFile(bot.id, draft, path, undefined, id)
    const [source] = store.inputFiles(bot.id, [id])
    const projection: FileAttachment = { ...source.attachment!, deferredDocument: undefined,
      selection: { entry: "bot-private", text, figures: [] },
      ...(text === "none" ? { fileInfoOnly: true } : { content: "approved" }) }
    const signal = new AbortController().signal
    const lease = await prepareRestrictedInput(source, projection, signal, () => {})
    const saved = { ...source, file: { ...source.file, filePath: lease.path } }
    const view = { ...saved, attachment: projection, blockHash: inputAttachmentHash(projection) }
    expect(lease.path).toBe("selection:" + digest)
    expect(inputFileSnapshot(view).digest).toBe(digest)
    await verifyInputFiles([saved, view], signal)
    await expect(readVerifiedBotInput(saved)).rejects.toThrow("原件")
    await expect(pinBotInputFile(view, tmpdir(), signal)).rejects.toThrow("原件")
    const forged = { ...projection, selection: { ...projection.selection!, text: "auto" as const } }
    expect(() => inputFileSnapshot({ ...view, attachment: forged, blockHash: inputAttachmentHash(forged) })).toThrow()
    const preview = await previewBotDocument(() => [view], { position: 0, filename: projection.filename })
    if (text === "none") expect(preview?.file).toMatchObject({ content: "", filePath: "", fileInfoOnly: true })
    else expect(preview).toBeNull() // a restricted delivery copy has no local original
    lease.release()
  }
)
