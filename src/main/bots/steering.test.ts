import { DatabaseSync } from "node:sqlite"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { snapshotBotDeliveryFile } from "./file-copy"
import { createGroupInputReader } from "./group-delivery"
import { compileBotParts } from "./input-images"
import { botReaderOwner } from "./attachment-delivery"
import * as storage from "../storage"
import * as indexer from "../desktop-reader/indexer"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "./store"
import { LocalBotHost, type BotRunLease, type BotRunPort } from "./host"
import { buildBotPrompt, buildBotTurnContext } from "./prompt"
import { buildAttachmentMessageParts } from "../../shared/attachment-message-parts"
import type { BotTask } from "../../shared/bots/contracts"
import type { FileAttachment } from "../../shared/file-attachment"

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean()
})
function fixture() {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(db)
  const bot = store.create({
    name: "Synthetic",
    instructions: "",
    color: "#ea2845",
    modelRef: null
  })
  let finish!: (value: { state: "completed" | "superseded"; result: string }) => void
  const pending = new Promise<{ state: "completed" | "superseded"; result: string }>((resolve) => {
    finish = resolve
  })
  const injections = new Map<string, () => boolean>()
  const steer = vi.fn<NonNullable<BotRunLease["steer"]>>(async (task, inject) => {
    injections.set(task.id, inject)
    return true
  })
  let first = true
  let waiting!: (value: boolean) => void
  const yieldToUser = vi.fn()
  const dismissQuestion = vi.fn()
  const skipIntroductionQuestion = vi.fn<NonNullable<BotRunLease["skipIntroductionQuestion"]>>(() => false)
  const acquire = vi.fn<BotRunPort["acquire"]>(() => {
    if (!first) return null
    first = false
    return {
      execute: (_signal, onWaiting) => {
        waiting = onWaiting
        return pending
      },
      steer,
      yieldToUser,
      dismissQuestion,
      skipIntroductionQuestion,
      release: vi.fn()
    }
  })
  const onSettled = vi.fn<NonNullable<BotRunPort["onSettled"]>>()
  const host = new LocalBotHost(store, { acquire, onAvailable: () => () => {}, onSettled })
  cleanups.push(async () => {
    finish({ state: "completed", result: "Done" })
    await host.stop()
    db.close()
  })
  return {
    db,
    store,
    bot,
    host,
    steer,
    injections,
    finish,
    acquire,
    onSettled,
    yieldToUser,
    dismissQuestion,
    skipIntroductionQuestion,
    wait: (value: boolean) => waiting(value)
  }
}

it.each(["v1", "v2"])("grants only the selected group task its original source and complete paginated text (%s)", async version => {
  const f = fixture()
  const dir = await mkdtemp(join(tmpdir(), "bot-group-input-access-"))
  try {
    const c = f.store.create({ name: "C", instructions: "", color: "#123456", modelRef: null })
    const group = f.store.saveGroup({ name: "Office", memberIds: [f.bot.id, c.id] })
    f.db.run("INSERT INTO bot_group_messages(id,group_id,author_bot_id,text,targets_json,created_at) VALUES(?,?,?,'Earlier','[]',1)",
      ["quote-c", group.id, c.id])
    const originals = ["print('private source')", "A".repeat(11998) + "作者" + "B".repeat(3000) + " END"]
    const files: FileAttachment[] = []
    const storage = join(dir, "owner")
    await mkdir(storage)
    for (const [index, filename] of ["report.py", "long.txt"].entries()) {
      const path = join(dir, filename)
      await writeFile(path, originals[index])
      const snapshot = await snapshotBotDeliveryFile(storage, path, new AbortController().signal, dir)
      const [file] = f.store.retainImageSelection(f.bot.id, group.id, undefined, [{
        path: snapshot.attachmentPath, attachment: { filePath: "", filename, content: index ? "excerpt" : "",
          mimeType: index ? "text/plain" : "application/octet-stream", size: snapshot.size, truncated: !!index } }])
      files.push(file)
    }
    const ids = files.map(f => f.botInputId!)
    const input = { groupId: group.id, requestId: "group-originals", targetBotIds: [f.bot.id], replyToId: "quote-c",
      text: "Review originals" + buildAttachmentMessageParts(files).attachmentModelBlocks }
    expect(() => f.host.sendGroup(input)).toThrow("缺少原件授权")
    const userText = "Review originals"
    const parts = [{ type: "text" as const, text: userText },
      ...ids.map(attachmentId => ({ type: "attachment" as const, attachmentId }))]
    f.store.attachmentEndpoint = () => ({ capability: "text", modelId: "text" })
    const ordered = version === "v2"
    f.host.sendGroup({ ...input, inputImageIds: ids, ...(ordered ? { text: userText,
      attachmentSubmission: { parts, userText, recipients: f.store.preflightAttachments({
        groupId: group.id, targetBotIds: input.targetBotIds, inputIds: ids, userText
      }) } } : {}) })
    const row = f.store.groupMessages(group.id).find(m => m.id === input.requestId)!
    expect(row.text).toContain("📎 report.py")
    expect(row.text).not.toContain("excerpt")
    expect(row.text).not.toContain(ids[0])
    expect(row.hasInputImages).toBeUndefined()
    if (!ordered) expect(row.attachmentDeliveries).toBeUndefined()
    const a = f.store.pendingConversationTasks(f.bot.id, group.id)[0]
    const notified = f.store.pendingConversationTasks(c.id, group.id)[0]
    expect(notified.origin.kind).toBe("discussion")
    expect(notified.message).not.toContain("excerpt")
    expect(notified.message).not.toContain(ids[1])
    await vi.waitFor(() => expect(f.store.getTask(a.id).state).toBe("running"))
    const compiled = ordered ? compileBotParts(a, parts, f.host.inputFilesForTask(a.id)) : undefined
    const reader = createGroupInputReader(a.id, () => f.host, new AbortController().signal, compiled?.toolReferences)
    const selectors = ordered ? reader.description.match(/document-\d+/g)! : ids
    if (ordered) {
      expect(selectors).toEqual(["document-1", "document-2"])
      expect(compiled!.message).not.toContain(ids[0])
      expect(reader.description).not.toContain(ids[1])
    }
    const read = async (inputId: string, offset = 0) => JSON.parse(await reader.invoke({ inputId, offset, encoding: "utf8" }))
    await expect(read(selectors[0])).rejects.toThrow("读取授权")
    f.host.recordGroupInputAccess(a.id, compiled?.message ?? a.message)
    await expect(read(selectors[0])).resolves.toMatchObject({ content: originals[0], nextOffset: null })
    const first = await read(selectors[1]), last = await read(selectors[1], first.nextOffset)
    expect(first.content + last.content).toBe(originals[1])
    expect(last.nextOffset).toBeNull()
    f.host.recordGroupInputAccess(a.id, buildAttachmentMessageParts([files[0]]).attachmentModelBlocks)
    await expect(read(selectors[1])).rejects.toThrow("读取授权")
    await expect(f.host.readGroupInput(notified.id, ids[0], 0, "base64")).rejects.toThrow("授权")
    f.store.saveGroup({ ...group, memberIds: [c.id] }, group)
    f.store.saveGroup(group, f.store.getGroup(group.id))
    await expect(read(selectors[0])).rejects.toThrow("授权")
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it.each(["vision", "text"] as const)("gates the original illustrated document by the recipient's %s scope", async capability => {
  const f = fixture()
  const dir = await mkdtemp(join(tmpdir(), "bot-group-document-access-"))
  try {
    const group = f.store.saveGroup({ name: "Reports", memberIds: [f.bot.id] })
    f.store.attachmentEndpoint = () => ({ capability, modelId: "model-" + capability })
    const filename = "long.html"
    const path = join(dir, filename), storage = join(dir, "owner")
    await mkdir(storage)
    const original = "<p>excerpt</p><img src='data:image/png;base64,AA=='><p>" + "A".repeat(13000) + "final row</p>"
    await writeFile(path, original)
    const snapshot = await snapshotBotDeliveryFile(storage, path, new AbortController().signal, dir)
    const [file] = f.store.retainImageSelection(f.bot.id, group.id, undefined, [{ path: snapshot.attachmentPath,
      attachment: { filename, filePath: "", mimeType: "text/html", size: snapshot.size, truncated: true,
        content: "excerpt", embeddedImageCount: 1, textSource: { firstAuthorOffset: 0 } } }])
    const scope = { groupId: group.id, targetBotIds: [f.bot.id], inputIds: [file.botInputId!], userText: "Read final row" }
    f.host.sendGroup({ groupId: group.id, requestId: "illustrated", targetBotIds: scope.targetBotIds,
      inputImageIds: scope.inputIds, text: scope.userText + buildAttachmentMessageParts([file], true).attachmentModelBlocks,
      attachmentSubmission: { userText: scope.userText, recipients: f.store.preflightAttachments(scope) } })
    const task = f.store.pendingConversationTasks(f.bot.id, group.id)[0]
    await vi.waitFor(() => expect(f.store.getTask(task.id).state).toBe("running"))
    const compiled = compileBotParts(task, [{ type: "attachment", attachmentId: file.botInputId! }],
      f.host.inputFilesForTask(task.id))
    expect(compiled.toolReferences.description.includes("document-1")).toBe(capability === "vision")
    f.host.recordGroupInputAccess(task.id, task.message)
    const read = (offset: number) => f.host.readGroupInput(task.id, file.botInputId!, offset, "utf8")
    if (capability === "vision") {
      const first = await read(0)
      const last = await read(first.nextOffset!)
      expect(first.content + last.content).toBe(original)
      expect(last.content).toContain("final row")
    } else {
      await expect(read(0)).rejects.toThrow("授权")
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it.each(["vision", "text"] as const)("keeps automatic group reads private to the admitted %s recipient", async capability => {
  const f = fixture()
  const dir = await mkdtemp(join(tmpdir(), "bot-inline-reader-"))
  const profile = vi.spyOn(storage, "getUserInfo").mockReturnValue(null)
  const index = vi.spyOn(indexer, "indexDesktopDocuments")
  try {
    const other = f.store.create({ name: "Peer", instructions: "", color: "#123456", modelRef: null })
    const group = f.store.saveGroup({ name: "Reports", memberIds: [f.bot.id, other.id] })
    const modelId = "model-" + capability, routeFingerprint = "1".repeat(64)
    f.store.attachmentEndpoint = () => ({ capability, modelId, routeFingerprint })
    f.store.attachmentTextBudget = () => 1000
    const original = "<p>Title</p><p>Hidden tail</p>"
    const filename = "report.html", path = join(dir, filename), root = join(dir, "private")
    await mkdir(root)
    await writeFile(path, original)
    const signal = new AbortController().signal
    const snapshot = await snapshotBotDeliveryFile(root, path, signal, dir)
    const inputId = "input-" + crypto.randomUUID(), entry = "bot-group" as const
    f.store.retainGroupImage(group.id, { filename, filePath: "", mimeType: "text/html",
      size: snapshot.size, content: "Title", fairText: true, truncated: true, selectionEntry: entry,
      botDocumentVersion: 1, botInlineReader: botReaderOwner()!(inputId),
      embeddedImageCount: 1, embeddedImageSources: [0], textSource: { firstAuthorOffset: 0 }
    }, snapshot.attachmentPath!, inputId)
    const selections = [{ inputId, selection: { entry, text: "auto" as const, figures: [], inline: true as const } }]
    const userText = "Read the tail", inputIds = [inputId], targetBotIds = [f.bot.id]
    const parts = [{ type: "text" as const, text: userText },
      { type: "attachment" as const, attachmentId: inputId }]
    const recipients = f.store.preflightAttachments({ groupId: group.id, userText, targetBotIds, inputIds, selections })
    f.host.sendGroup({ groupId: group.id, requestId: "read", text: userText, targetBotIds,
      inputImageIds: inputIds, attachmentSubmission: { parts, recipients, selections, userText } })
    const task = f.store.pendingConversationTasks(f.bot.id, group.id)[0]
    await vi.waitFor(() => expect(f.store.getTask(task.id).state).toBe("running"))
    const compiled = compileBotParts(task, parts, f.host.inputFilesForTask(task.id))
    expect(compiled.chatImages).toHaveLength(0)
    expect(compiled.message).not.toContain("Hidden tail")
    f.host.recordGroupInputAccess(task.id, userText)
    expect(f.host.inlineDocuments(task.id)).toBeUndefined()
    f.host.recordGroupInputAccess(task.id, "changed: " + compiled.message, false)
    expect(f.host.inlineDocuments(task.id)).toBeUndefined()
    f.host.recordGroupInputAccess(task.id, compiled.message, true)
    expect(f.host.hasDocumentHistory(task.id)).toBe(true)
    const reader = f.host.inlineDocuments(task.id)!
    expect(reader).toMatchObject({ source: "bot", modelId, routeFingerprint,
      vision: capability === "vision", files: [{ name: filename, position: 1, imageCount: 1 }] })
    await expect(f.host.readGroupInput(task.id, inputId, 0, "utf8")).rejects.toThrow("授权")
    index.mockImplementation(async ([file]) => {
      expect(Buffer.from(file.bytes).toString()).toBe(original)
      return { commitment: "fake", missing: [], documents: [{ name: file.name, sha256: "0".repeat(64),
        revision: crypto.randomUUID(), completeTail: true, textComplete: true, assertCurrent: () => signal.throwIfAborted(),
        passages: [{ number: 1, location: "end", read: async () => "Hidden tail" }],
        figures: [{ number: 1, size: 12, readWebp: async () => Buffer.from("RIFF0000WEBP") }] }] }
    })
    await writeFile(path, "Edited source")
    expect((await reader.read({ position: 1, op: "tail" }, signal)).text).toContain("Hidden tail")
    const image = reader.read({ position: 1, op: "image", figureId: 1 }, signal)
    if (capability === "vision") expect((await image).image).toContain("data:image/webp")
    else await expect(image).rejects.toThrow()
    expect(index).toHaveBeenCalledTimes(1)
    f.store.saveGroup({ ...group, memberIds: [other.id] }, group)
    f.store.saveGroup(group, f.store.getGroup(group.id))
    expect(() => reader.assertCurrent()).toThrow()
    await expect(reader.read({ position: 1, op: "tail" }, signal)).rejects.toThrow()
  } finally {
    profile.mockRestore()
    index.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

async function running(f: ReturnType<typeof fixture>) {
  const root = f.host.send({ botId: f.bot.id, requestId: "root", message: "Original goal" })
  await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("running"))
  f.host.onSteeringReady(root.id)
  return root
}

it("keeps project messages on their own knowledge grant when the same Bot returns as owner", async () => {
  const f = fixture()
  const replacement = f.store.create({ name: "Replacement", instructions: "", modelRef: null, color: "#ea2845" })
  f.store.setProjectConfig("pay", f.bot.id)
  const threadId = f.store.ensureProjectMainThread("pay", () => {}).mainThreadId!
  const enqueue = (requestId: string) => f.store.enqueue({ botId: f.bot.id, requestId, message: requestId },
    { kind: "user" }, undefined, threadId)
  const old = enqueue("old")
  f.host.resume()
  await vi.waitFor(() => expect(f.store.getTask(old.id).state).toBe("running"))
  const oldQueued = enqueue("old-queued")
  f.host.onSteeringReady(old.id)
  expect(f.injections.has(oldQueued.id)).toBe(true)

  f.store.setProjectConfig("pay", replacement.id)
  f.store.setProjectConfig("pay", f.bot.id)
  expect(f.store.ensureProjectMainThread("pay", () => {}).mainThreadId).toBe(threadId)
  const fresh = enqueue("fresh")
  f.host.onSteeringReady(old.id)
  expect(f.injections.has(fresh.id)).toBe(false)
  expect(f.store.injectIntoRun(fresh.id, old.id)).toBe(false)
  expect(f.store.getTask(fresh.id)).toMatchObject({ state: "queued" })

  f.finish({ state: "completed", result: "Old turn finished" })
  await vi.waitFor(() => expect(f.store.getTask(old.id).state).toBe("completed"))
  f.store.transition(fresh.id, "running")
  expect(f.store.injectIntoRun(oldQueued.id, fresh.id)).toBe(false)
  expect(f.store.getTask(oldQueued.id).state).toBe("queued")
  const supplement = enqueue("fresh-supplement")
  expect(f.store.injectIntoRun(supplement.id, fresh.id)).toBe(true)
  expect(f.store.getTask(supplement.id).injectedInto).toBe(fresh.id)
})

describe("independent work uses beta's interactive inbox", () => {
  it.each(["running", "waiting", "cancelled"] as const)(
    "keeps forwarded input behind an owned command receipt (%s), without yielding or replaying",
    async (mode) => {
      const f = fixture()
      const source = f.store.enqueue({ botId: f.bot.id, requestId: "create", message: "Start a work" })
      f.store.transition(source.id, "running")
      const { task, work } = f.store.createWork(
        { botId: f.bot.id, operationId: "work", title: "Work", goal: "Original" },
        { taskId: source.id, callId: "create", key: "create" }
      )
      f.store.settle(source.id, "completed", null, "Started")
      f.store.transition(task.id, "running")
      f.store.settle(task.id, "completed", null, "Command started")
      const receipt = f.store.enqueue(
        { botId: f.bot.id, workId: work.id, requestId: "command-result", message: "Command completed" },
        { kind: "notification", notificationKind: "command", key: "command" }
      )
      const acquireReceipt = f.acquire.getMockImplementation()!
      f.acquire.mockImplementation((bot, candidate, work) => candidate.id === receipt.id
        ? acquireReceipt(bot, candidate, work) : null)
      f.host.resume()
      await vi.waitFor(() => expect(f.store.getTask(receipt.id).state).toBe("running"))
      f.host.onSteeringReady(receipt.id)
      if (mode !== "running") f.wait(true)
      let incoming!: BotTask
      f.acquire.mockImplementation((_bot, source) => source.requestId === "main" ? ({
        execute: async () => {
          incoming = f.host.sendWork({ taskId: source.id, callId: "forward", key: "forward" }, work.id, "Keep the new context")
          return { state: "completed", result: "Forwarded" }
        },
        release: vi.fn()
      }) : null)
      f.host.send({ botId: f.bot.id, requestId: "main", message: "Add context to the existing task" })
      await vi.waitFor(() => expect(incoming).toBeDefined())
      expect(incoming.origin).toMatchObject({ kind: "work", dispatch: "follow_up" })
      expect(f.store.getTask(incoming.id).state).toBe("queued")
      expect(f.store.getTask(receipt.id).state).toBe(mode === "running" ? "running" : "waiting_user")
      expect(f.yieldToUser).not.toHaveBeenCalled()
      expect(f.dismissQuestion).not.toHaveBeenCalled()
      expect(f.steer).not.toHaveBeenCalled()
      if (mode === "cancelled") f.host.cancel(incoming.id)
      const execute = vi.fn(async () => ({ state: "completed" as const, result: "Context handled" }))
      f.acquire.mockImplementation((_bot, candidate) => candidate.id === incoming.id
        ? { execute, release: vi.fn() }
        : null)
      if (mode !== "running") f.wait(false)
      expect(execute).not.toHaveBeenCalled()
      f.finish({ state: "completed", result: "Receipt processed" })
      await vi.waitFor(() => expect(f.store.getTask(receipt.id).state).toBe("completed"))
      await vi.waitFor(() => expect(f.store.getTask(incoming.id).state).toBe(mode === "cancelled" ? "cancelled" : "completed"))
      expect(execute).toHaveBeenCalledTimes(mode === "cancelled" ? 0 : 1)
      expect(f.yieldToUser).not.toHaveBeenCalled()
    }
  )

  it("offers a deferred work supplement once after its interaction ends, without a second execution", async () => {
    const f = fixture()
    const { task: owner, work } = f.store.createWork({ botId: f.bot.id, operationId: "work", title: "Work", goal: "Original" })
    await vi.waitFor(() => expect(f.store.getTask(owner.id).state).toBe("running"))
    f.host.onSteeringReady(owner.id)
    f.wait(true)
    f.steer.mockResolvedValueOnce(false)
    const incoming = f.host.send({ botId: f.bot.id, workId: work.id, requestId: "supplement", message: "Context" })
    await vi.waitFor(() => expect(f.steer).toHaveBeenCalledOnce())
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(f.store.getTask(incoming.id).state).toBe("queued")
    f.wait(false)
    await vi.waitFor(() => expect(f.steer).toHaveBeenCalledTimes(2))
    expect(f.injections.get(incoming.id)!()).toBe(true)
    expect(f.injections.get(incoming.id)!()).toBe(true)
    f.finish({ state: "completed", result: "Both handled" })
    await vi.waitFor(() => expect(f.store.getTask(incoming.id).state).toBe("completed"))
    expect(f.acquire.mock.calls.filter(([, t]) => t.workId === work.id)).toHaveLength(1)
    expect(f.store.recentTasks().filter(t => t.origin.kind === "work_result")).toHaveLength(1)
  })

  it.each(["direct", "forwarded"] as const)(
    "injects the actual %s instruction into the same work and reports the consumed context",
    async (kind) => {
      const f = fixture()
      const source = f.store.enqueue({
        botId: f.bot.id,
        requestId: "create",
        message: "Write a plan"
      })
      f.store.transition(source.id, "running")
      const { work, task } = f.store.createWork(
        { botId: f.bot.id, operationId: "create", title: "Plan", goal: "Write a plan" },
        { taskId: source.id, callId: "create", key: "create" },
        { kind: "directory", path: "/synthetic/plan-workspace" }
      )
      f.store.settle(source.id, "completed", null, "Started")
      await vi.waitFor(() => expect(f.store.getTask(task.id).state).toBe("running"))
      f.host.onSteeringReady(task.id)
      f.wait(true)
      const revision = "Change the time to four; keep the directory"
      // bot_work_send executes the Bot's prepared instruction, not the source
      // main-chat wording. Keep both distinct so a raw-text fallback is caught.
      const preparedRevision = "Update the plan to 4 pm in the existing work directory."
      const instruction = kind === "direct" ? revision : preparedRevision
      let child!: BotTask
      if (kind === "direct") {
        child = f.host.send({
          botId: f.bot.id,
          workId: work.id,
          requestId: "revision",
          message: revision
        })
      } else {
        f.acquire.mockImplementationOnce((_bot, main) => ({
          execute: async () => {
            child = f.host.sendWork(
              { taskId: main.id, callId: "forward", key: "forward" },
              work.id,
              preparedRevision
            )
            return { state: "completed", result: "Forwarded" }
          },
          release: vi.fn()
        }))
        f.host.send({ botId: f.bot.id, requestId: "main", message: revision })
        await vi.waitFor(() => expect(child).toBeDefined())
      }
      expect(child.message).toBe(instruction)
      expect(f.steer).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: child.id, workId: work.id, message: instruction }),
        expect.any(Function),
        expect.any(Function)
      )
      if (kind === "forwarded") {
        expect(child.origin).toMatchObject({
          kind: "work",
          dispatch: "follow_up",
          sourceMessageIds: ["main"]
        })
        expect(f.store.recentTasks().find((item) => item.requestId === "main")).toMatchObject({
          message: revision
        })
      }
      expect(f.injections.has(child.id)).toBe(true)
      expect(f.injections.get(child.id)!()).toBe(true)
      expect(f.store.getTask(child.id).state).toBe("running")
      expect(f.store.getTask(child.id).threadId).toBe(work.threadId)
      f.finish({ state: "completed", result: "Plan at four" })
      await vi.waitFor(() => expect(f.store.getTask(child.id).state).toBe("completed"))
      const reports = f.store.recentTasks().filter((item) => item.origin.kind === "work_result")
      expect(reports).toHaveLength(1)
      expect(reports[0].threadId).toBe(f.bot.threadId)
      expect(JSON.parse(reports[0].message)).toMatchObject({
        workId: work.id,
        executionState: "completed",
        requestContext: {
          messages: [
            { text: "Write a plan", truncated: false },
            { text: instruction, truncated: false }
          ],
          messagesOmitted: false
        },
        result: "Plan at four",
        businessState: "active",
        pendingExecution: false
      })
      if (kind === "forwarded") expect(reports[0].message).not.toContain(revision)
      expect(f.store.listWorks(f.bot.id).items).toHaveLength(1)
      expect(f.store.getWork(f.bot.id, work.id).workspace).toEqual(work.workspace)
      expect(f.acquire.mock.calls.filter(([, run]) => run.workId === work.id)).toHaveLength(1)
    }
  )
  it("does not inject the main conversation or another task into an active work", async () => {
    const f = fixture()
    const { work, task } = f.store.createWork({
      botId: f.bot.id,
      operationId: "one",
      title: "One",
      goal: "First"
    })
    await vi.waitFor(() => expect(f.store.getTask(task.id).state).toBe("running"))
    f.host.onSteeringReady(task.id)
    f.host.send({ botId: f.bot.id, requestId: "main", message: "Main only" })
    const other = f.store.createWork({
      botId: f.bot.id,
      operationId: "two",
      title: "Two",
      goal: "Second"
    })
    f.host.send({
      botId: f.bot.id,
      workId: other.work.id,
      requestId: "other",
      message: "Other only"
    })
    expect(f.steer).not.toHaveBeenCalled()
    const own = f.host.send({
      botId: f.bot.id,
      workId: work.id,
      requestId: "own",
      message: "This work"
    })
    expect(f.injections.get(own.id)!()).toBe(true)
  })
  it.each(["rejected", "consumed", "queued"] as const)(
    "does not prepare a %s forwarded addition again when its work command is replayed",
    async (outcome) => {
      const f = fixture()
      const { work, task: owner } = f.store.createWork({
        botId: f.bot.id, operationId: "work", title: "Report", goal: "Write the report"
      })
      await vi.waitFor(() => expect(f.store.getTask(owner.id).state).toBe("running"))
      f.host.onSteeringReady(owner.id)
      f.wait(true)
      f.steer.mockImplementationOnce(async (entry, inject) => {
        if (outcome === "rejected") return { rejected: true }
        f.injections.set(entry.id, inject)
        return outcome === "consumed" ? inject() : true
      })
      // Re-preparation is not harmless: another Hook decision must not discard
      // an already accepted message waiting for the next model boundary.
      f.steer.mockResolvedValueOnce({ rejected: true })
      let child!: BotTask
      let replay!: BotTask
      f.acquire.mockImplementationOnce((_bot, source) => ({
        execute: async () => {
          const key = { taskId: source.id, callId: "call-1", key: "same-request" }
          child = f.host.sendWork(key, work.id, "Add a table")
          await vi.waitFor(() => expect(f.store.getTask(child.id).state)
            .toBe(outcome === "rejected" ? "failed" : outcome === "consumed" ? "running" : "queued"))
          await new Promise<void>((resolve) => setImmediate(resolve))
          replay = f.host.sendWork({ ...key, callId: "call-2" }, work.id, "Add a table")
          return { state: "completed", result: "Forwarded" }
        },
        release: vi.fn()
      }))
      const main = f.host.send({ botId: f.bot.id, requestId: "forward", message: "Ask the report task to add a table" })
      await vi.waitFor(() => expect(f.store.getTask(main.id).state).toBe("completed"))
      expect(replay).toMatchObject({ id: child.id, state: "queued" }) // stable admission receipt
      expect(f.steer).toHaveBeenCalledTimes(1)
      expect(f.store.getTask(owner.id).state).toBe("waiting_user")
      expect(f.store.getTask(child.id).state).toBe(outcome === "rejected" ? "failed" : outcome === "consumed" ? "running" : "queued")
      if (outcome === "queued") {
        expect(f.injections.get(child.id)!()).toBe(true)
        expect(f.store.getTask(child.id).state).toBe("running")
      }
      expect(f.onSettled.mock.calls.filter(([entry]) => entry.id === child.id))
        .toHaveLength(outcome === "rejected" ? 1 : 0)
    }
  )
})

describe("Bot messages during a user run", () => {
  it.each(["user", "work", "group"] as const)("queues frozen image and zero-image %s submissions on independent leases", async surface => {
    const f = fixture()
    const group = surface === "group" ? f.store.saveGroup({ name: "Review", memberIds: [f.bot.id] }) : undefined
    const work = surface === "work" ? f.store.createWork({ botId: f.bot.id, operationId: "create", title: "Test", goal: "Original" }) : undefined
    if (group) f.host.sendGroup({ groupId: group.id, requestId: "parent", text: "Original", targetBotIds: [f.bot.id] })
    const root = group ? f.store.pendingConversationTasks(f.bot.id, group.id)[0] : work?.task ?? await running(f)
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("running"))
    f.host.onSteeringReady(root.id)
    const report = { filename: "report.docx", filePath: "", content: "written", mimeType: "application/docx",
      size: 100, truncated: false, embeddedImageCount: 2, textSource: { firstAuthorOffset: 0 } }
    const file = group ? f.store.retainGroupImage(group.id, report, "/held") : f.store.retainInputFile(f.bot.id, report, "/held", work?.work.id)
    const inputIds = [file.botInputId!], body = buildAttachmentMessageParts([file]).attachmentModelBlocks.trim()
    for (const capability of ["vision", "text"] as const) {
      f.store.attachmentEndpoint = () => ({ modelId: capability, capability })
      const recipients = f.store.preflightAttachments({ botId: group ? undefined : f.bot.id, groupId: group?.id,
        targetBotIds: [f.bot.id], workId: work?.work.id, userText: "", inputIds })
      const attachmentSubmission = { userText: "", recipients }
      if (group) f.host.sendGroup({ groupId: group.id, requestId: capability, text: body, targetBotIds: [f.bot.id],
        inputImageIds: inputIds, attachmentSubmission })
      else f.host.send({ botId: f.bot.id, workId: work?.work.id, requestId: capability, message: body, inputFileIds: inputIds, attachmentSubmission })
    }
    const queued = f.store.pendingTasksForThread(root.threadId).filter(task => task.state === "queued")
    expect(queued).toHaveLength(2)
    // The format is allowed to evolve. The independent lease follows the persisted scope.
    for (const task of queued) f.db.run("UPDATE bot_tasks SET message='future structured input' WHERE id=?", [task.id])
    f.host.onSteeringReady(root.id)
    expect(f.steer).not.toHaveBeenCalled()
    expect(f.yieldToUser).not.toHaveBeenCalled()
    expect(f.store.getTask(root.id).state).toBe("running")
    expect(queued.map(task => task.requestId)).not.toContain(root.requestId)
  })
  it("reoffers a temporarily unready addition within the same live run", async () => {
    const f = fixture(), root = await running(f)
    f.steer.mockResolvedValueOnce(false)
    const child = f.host.send({ botId: f.bot.id, requestId: "not-ready", message: "Include the appendix" })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.store.getTask(child.id).state).toBe("queued")
    f.host.onSteeringReady(root.id)
    expect(f.steer).toHaveBeenCalledTimes(2)
    expect(f.injections.get(child.id)!()).toBe(true)
    f.finish({ state: "completed", result: "Included the appendix" })
    await vi.waitFor(() => expect(f.store.getTask(child.id).state).toBe("completed"))
  })
  it.each(["user", "work"] as const)(
    "settles a Hook-rejected %s addition once without restarting it or stopping the owner",
    async (kind) => {
      const f = fixture()
      const root = kind === "work"
        ? f.store.createWork({ botId: f.bot.id, operationId: "work", title: "Report", goal: "Write a report" }).task
        : f.host.send({ botId: f.bot.id, requestId: "root", message: "Write a report" })
      await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("running"))
      f.host.onSteeringReady(root.id)
      const reason = "输入检查未通过，未执行这条补充消息。"
      f.steer.mockResolvedValueOnce({ rejected: true })
      const input = { botId: f.bot.id, workId: root.workId, requestId: "blocked", message: "Rejected addition" }
      const rejected = f.host.send(input)
      await vi.waitFor(() => expect(f.store.getTask(rejected.id)).toMatchObject({ state: "failed", error: reason }))
      expect(f.store.getTask(root.id).state).toBe("running")
      expect(f.injections.has(rejected.id)).toBe(false)
      expect(f.host.send(input)).toMatchObject({ id: rejected.id, state: "failed" })
      f.host.onSteeringReady(root.id)
      expect(f.steer).toHaveBeenCalledTimes(1)

      const accepted = f.host.send({ botId: f.bot.id, workId: root.workId, requestId: "allowed", message: "Include the approved appendix" })
      expect(f.injections.get(accepted.id)!()).toBe(true)
      f.finish({ state: "completed", result: "Report with approved appendix" })
      await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("completed"))
      expect(f.store.getTask(accepted.id).state).toBe("completed")
      expect(f.store.getTask(rejected.id).state).toBe("failed")
      expect(f.acquire.mock.calls.some(([, entry]) => entry.id === rejected.id)).toBe(false)
      expect(f.onSettled.mock.calls.filter(([entry]) => entry.id === rejected.id)).toEqual([
        [expect.objectContaining({ id: rejected.id }), "failed", reason]
      ])
      if (kind === "work") {
        const receipts = f.store.recentTasks().filter((entry) => entry.origin.kind === "work_result")
        expect(receipts.filter((entry) => entry.origin.kind === "work_result" && entry.origin.executionTaskId === rejected.id))
          .toHaveLength(1)
        const rejection = receipts.find((entry) => entry.origin.kind === "work_result" && entry.origin.executionTaskId === rejected.id)!
        expect(JSON.parse(rejection.message)).toMatchObject({
          executionState: "failed", result: reason,
          requestContext: { messages: [], messagesOmitted: true }
        })
        expect(rejection.message).not.toContain(input.message)
      }
    }
  )

  it("does not turn a withdrawn addition into a failure when its Hook returns late", async () => {
    const f = fixture(), root = await running(f)
    let reject!: (value: { rejected: true }) => void
    f.steer.mockImplementationOnce(() => new Promise((resolve) => { reject = resolve }))
    const child = f.host.send({ botId: f.bot.id, requestId: "withdraw", message: "Withdraw me" })
    f.host.cancel(child.id)
    reject({ rejected: true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.store.getTask(child.id).state).toBe("cancelled")
    expect(f.store.getTask(root.id).state).toBe("running")
    expect(f.onSettled).not.toHaveBeenCalled()
  })

  it("ignores a late refusal from an expired owner instead of settling another run's inbox", async () => {
    const f = fixture(), root = await running(f)
    let reject!: (value: { rejected: true }) => void
    f.steer.mockImplementationOnce(() => new Promise((resolve) => { reject = resolve }))
    const child = f.host.send({ botId: f.bot.id, requestId: "late", message: "Prepare under the next live run" })
    f.finish({ state: "completed", result: "Done" })
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("completed"))
    reject({ rejected: true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.store.getTask(child.id).state).toBe("queued")
    expect(f.onSettled.mock.calls.some(([entry]) => entry.id === child.id)).toBe(false)
  })

  it("preserves every unconsumed inbox message when its model round is superseded", async () => {
    const f = fixture(),
      root = await running(f)
    f.steer.mockResolvedValue(false)
    const first = f.host.send({
      botId: f.bot.id,
      requestId: "correction-1",
      message: "Keep the original goal and add tests"
    })
    const second = f.host.send({
      botId: f.bot.id,
      requestId: "correction-2",
      message: "Also deliver the files"
    })
    await vi.waitFor(() => expect(f.steer).toHaveBeenCalledTimes(2))
    f.finish({ state: "superseded", result: "" })
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("superseded"))
    expect(f.store.getTask(root.id).message).toBe("Original goal")
    for (const inbox of [first, second]) {
      expect(f.store.getTask(inbox.id)).toMatchObject({
        state: "queued",
        message: inbox.message,
        requestId: inbox.requestId
      })
    }
    expect(f.store.nextQueued([])?.id).toBe(first.id)
  })
  it("delivers the first direct request into a running introduction with durable ownership", async () => {
    const f = fixture()
    f.host.introduce(f.bot.id)
    await vi.waitFor(() => expect(f.acquire).toHaveBeenCalledOnce())
    const intro = f.acquire.mock.calls[0][1]
    // This prompt is already built when the welcome question starts waiting;
    // the injected request must not need another runtime to receive its routing contract.
    const prompt = buildBotPrompt(f.bot, intro, "/private") + (await import("../agent/bot-communication-prompt")).BOT_COMMUNICATION_PROMPT
    expect(buildBotTurnContext(intro)).toContain("If a real user message arrives, prioritize it immediately")
    expect(prompt).toContain("use bot_skill_dispatch, including for revisions to an existing task")
    expect(prompt).toContain("Send other revisions to the original task with bot_work_send")
    f.host.onSteeringReady(intro.id)
    f.wait(true)
    const child = f.host.send({ botId: f.bot.id, requestId: "first-user", message: "Fix the CSV project in /projects/export, test and deliver it" })
    expect(f.injections.get(child.id)!()).toBe(true)
    f.finish({ state: "completed", result: "Actual result" })
    await vi.waitFor(() => expect(f.store.getTask(child.id).state).toBe("completed"))
    expect(f.acquire).toHaveBeenCalledOnce()
  })
  it.each(["text", "skill", "attachment"])("starts the first message as its own turn after skipping the welcome (%s)", async (kind) => {
    const f = fixture()
    f.host.introduce(f.bot.id)
    await vi.waitFor(() => expect(f.acquire).toHaveBeenCalledOnce())
    const intro = f.acquire.mock.calls[0][1]
    f.host.onSteeringReady(intro.id)
    f.wait(true)
    f.skipIntroductionQuestion.mockImplementation((stillPending) => {
      expect(stillPending()).toBe(true)
      f.wait(false)
      f.finish({ state: "superseded", result: "" })
      return true
    })
    const execute = vi.fn(async () => ({ state: "completed" as const, result: "实际消息已处理" }))
    f.acquire.mockImplementation((_bot, task) => ({
      execute: () => {
        if (kind === "attachment") f.host.acceptDesktopImageInput(task.id)
        return execute()
      },
      release: vi.fn()
    }))
    const explicitSkill = kind === "skill" ? { name: "review", path: "/registered/review/SKILL.md" } : undefined
    const userText = "帮我检查这份报告"
    let inputFileIds: string[] | undefined
    let attachmentSubmission
    if (kind === "attachment") {
      f.store.attachmentEndpoint = () => ({ modelId: "text", capability: "text" })
      const file = f.store.retainInputFile(f.bot.id, {
        filename: "orders.csv", filePath: "", content: "id,count\nA,3", mimeType: "text/csv",
        size: 12, truncated: false, textSource: { firstAuthorOffset: 0 }
      }, "/held")
      inputFileIds = [file.botInputId!]
      const parts = [{ type: "text" as const, text: userText }, { type: "attachment" as const, attachmentId: file.botInputId! }]
      attachmentSubmission = { userText, parts, recipients: f.store.preflightAttachments({
        botId: f.bot.id, targetBotIds: [f.bot.id], userText, inputIds: inputFileIds
      }) }
    }
    const input = await f.host.sendDesktopMessage({
      botId: f.bot.id, requestId: "first-user", message: userText, explicitSkill, inputFileIds, attachmentSubmission
    })

    await vi.waitFor(() => expect(f.store.getTask(input.id).state).toBe("completed"))
    expect(f.store.getTask(intro.id).state).toBe("superseded")
    expect(f.store.getTask(input.id).injectedInto).toBeUndefined()
    expect(f.store.getTask(input.id).origin).toMatchObject({
      kind: "user", ...(explicitSkill ? { explicitSkill } : {}),
      ...(inputFileIds ? { inputFileIds, attachmentDelivery: expect.any(Object) } : {})
    })
    expect(f.skipIntroductionQuestion).toHaveBeenCalledOnce()
    expect(f.steer).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledOnce()
  })
  it("offers early arrivals when the original runtime is ready without polling", async () => {
    const f = fixture()
    const root = f.host.send({ botId: f.bot.id, requestId: "root", message: "Original goal" })
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("running"))
    const child = f.host.send({ botId: f.bot.id, requestId: "early", message: "Include tests" })
    expect(f.steer).not.toHaveBeenCalled()
    f.host.onSteeringReady(root.id)
    expect(f.injections.get(child.id)!()).toBe(true)
  })
  it("uses one graph, claims only at injection and settles both receipts with the actual final preview", async () => {
    const f = fixture(),
      root = await running(f)
    const child = f.host.send({ botId: f.bot.id, requestId: "addition", message: "Include tests" })
    expect(f.store.getTask(child.id).state).toBe("queued")
    expect(f.injections.get(child.id)!()).toBe(true)
    expect(f.injections.get(child.id)!()).toBe(true) // original transcript flush may retry
    expect(f.store.getTask(child.id).state).toBe("running")
    f.finish({ state: "completed", result: "Report with tests" })
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("completed"))
    expect(f.store.getTask(child.id).state).toBe("completed")
    expect(f.acquire).toHaveBeenCalledTimes(1)
    expect(f.store.activities().find((a) => a.id === f.bot.id)?.preview).toBe("Report with tests")
  })

  it("leaves an unconsumed message in the durable inbox for a later run", async () => {
    const f = fixture(),
      root = await running(f)
    const child = f.host.send({ botId: f.bot.id, requestId: "late", message: "Follow up" })
    f.finish({ state: "completed", result: "Done" })
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("completed"))
    expect(f.store.getTask(child.id).state).toBe("queued")
    expect(f.injections.get(child.id)!()).toBe(false)
  })

  it("withdraws a queued message before injection without stopping its parent", async () => {
    const f = fixture(),
      root = await running(f)
    const child = f.host.send({ botId: f.bot.id, requestId: "withdraw", message: "Withdraw me" })
    f.host.cancel(child.id)
    expect(f.injections.get(child.id)!()).toBe(false)
    expect(f.store.getTask(root.id).state).toBe("running")
  })

  it("cancels the owning graph when stopping an already injected task", async () => {
    const f = fixture(),
      root = await running(f)
    const child = f.host.send({ botId: f.bot.id, requestId: "stop", message: "Correction" })
    expect(f.injections.get(child.id)!()).toBe(true)
    f.host.cancel(child.id)
    f.finish({ state: "completed", result: "Late result" })
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("cancelled"))
    expect(f.store.getTask(child.id).state).toBe("cancelled")
    expect(f.injections.get(child.id)!()).toBe(false)
  })

  it("does not offer another Bot's message to an existing run", async () => {
    const f = fixture()
    await running(f)
    const other = f.store.create({
      name: "Other",
      instructions: "",
      color: "#ea2845",
      modelRef: null
    })
    f.host.send({ botId: other.id, requestId: "foreign", message: "Private" })
    expect(f.steer).not.toHaveBeenCalled()
  })

  it("marks consumed work interrupted on crash without replaying it", async () => {
    const f = fixture(),
      root = await running(f)
    const child = f.host.send({ botId: f.bot.id, requestId: "crash", message: "Correction" })
    expect(f.injections.get(child.id)!()).toBe(true)
    // Simulate durable recovery only after the original host is quiescent; retain active records.
    f.finish({ state: "completed", result: "Done" })
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("completed"))
    f.db.run("UPDATE bot_tasks SET state='running' WHERE id IN (?,?)", [root.id, child.id])
    const recovered = new BotStore(f.db)
    recovered.recover()
    expect(recovered.getTask(child.id).state).toBe("interrupted")
    expect(recovered.nextQueued([])).toBeNull()
  })

  it("rejects foreign settlement atomically", async () => {
    const f = fixture(),
      root = await running(f)
    const other = f.store.create({
      name: "Other",
      instructions: "",
      color: "#ea2845",
      modelRef: null
    })
    const child = f.store.enqueue({ botId: other.id, requestId: "foreign", message: "Private" })
    f.store.transition(child.id, "running")
    expect(() => f.store.settleRun(root.id, [child.id], "completed", null, "Done")).toThrow(
      "当前会话"
    )
    expect(f.store.getTask(root.id).state).toBe("running")
    expect(f.store.getTask(child.id).state).toBe("running")
  })
})

describe("group input during an existing question", () => {
  async function delegatedQuestion() {
    const f = fixture()
    const parentBot = f.store.create({
      name: "Parent",
      instructions: "",
      color: "#ea2845",
      modelRef: null
    })
    const group = f.store.saveGroup({ name: "Room", memberIds: [f.bot.id, parentBot.id] })
    const parent = f.store.enqueue(
      { botId: parentBot.id, requestId: "parent", message: "Ask the member" },
      { kind: "group", groupId: group.id, messageId: "parent" }
    )
    f.store.transition(parent.id, "running")
    const root = f.store.delegate(parent.id, f.bot.id, "Wait for the user's choice", "delegate")
    f.store.settle(parent.id, "completed", null, "Delegated")
    f.host.resume()
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("running"))
    f.host.onSteeringReady(root.id)
    return { ...f, root, group }
  }
  it("yields a waiting same-room delegation, preserving its owner and the new user's separate authority", async () => {
    const f = await delegatedQuestion()
    f.wait(true)
    const foreign = f.store.saveGroup({ name: "Other room", memberIds: [f.bot.id] })
    f.host.sendGroup({
      groupId: foreign.id,
      requestId: "foreign",
      text: "Other",
      targetBotIds: [f.bot.id]
    })
    expect(f.yieldToUser).not.toHaveBeenCalled()
    f.host.sendGroup({
      groupId: f.group.id,
      requestId: "new-topic",
      text: "New work",
      targetBotIds: [f.bot.id]
    })
    expect(f.yieldToUser).toHaveBeenCalledOnce()
    const pending = f.yieldToUser.mock.calls[0][0]
    expect(pending()).toBe(true)
    expect(f.steer).not.toHaveBeenCalled()
    expect(f.dismissQuestion).not.toHaveBeenCalled()
    expect(f.store.getTask(f.root.id)).toMatchObject({
      state: "waiting_user",
      origin: { kind: "bot", expectsReply: true }
    })
    const incoming = f.store
      .recentTasks()
      .find((t) => t.origin.kind === "group" && t.origin.messageId === "new-topic")!
    expect(incoming.state).toBe("queued")
    expect(() => f.store.injectIntoRun(incoming.id, f.root.id)).toThrow("当前执行轮次")
    f.host.cancel(incoming.id)
    expect(pending()).toBe(false)
    expect(f.store.getTask(f.root.id).state).toBe("waiting_user")
  })
  it("rechecks early group input only after the owned delegated question actually registers", async () => {
    const f = await delegatedQuestion()
    f.host.sendGroup({
      groupId: f.group.id,
      requestId: "early",
      text: "New work",
      targetBotIds: [f.bot.id]
    })
    expect(f.yieldToUser).not.toHaveBeenCalled()
    f.wait(true)
    const request = {
      requestId: "question",
      threadId: f.root.threadId,
      createdAt: "now",
      questions: []
    }
    f.host.recordGroupQuestion(f.root.id, { ...request, threadId: "foreign" })
    expect(f.yieldToUser).not.toHaveBeenCalled()
    f.host.recordGroupQuestion(f.root.id, request)
    expect(f.yieldToUser).toHaveBeenCalledOnce()
    expect(f.yieldToUser.mock.calls[0][0]()).toBe(true)
    f.host.recordGroupQuestion(f.root.id, request)
    expect(f.yieldToUser).toHaveBeenCalledOnce()
    expect(f.steer).not.toHaveBeenCalled()
  })
  it.each([true, false])(
    "dismisses an owned command-notification question without injecting new authority (addressed=%s)",
    async (addressed) => {
      const f = fixture()
      const other = f.store.create({
        name: "Other",
        instructions: "",
        color: "#ea2845",
        modelRef: null
      })
      const group = f.store.saveGroup({ name: "Room", memberIds: [f.bot.id, other.id] })
      const root = f.store.enqueue(
        { botId: f.bot.id, requestId: "command-result", message: "Background command completed" },
        { kind: "notification", notificationKind: "command", key: "command", groupId: group.id }
      )
      f.host.resume()
      await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("running"))
      f.wait(true)
      f.host.onSteeringReady(root.id)
      const foreign = f.store.saveGroup({ name: "Elsewhere", memberIds: [other.id] })
      f.host.sendGroup({
        groupId: foreign.id,
        requestId: "foreign",
        text: "Other",
        targetBotIds: [other.id]
      })
      expect(f.dismissQuestion).not.toHaveBeenCalled()
      const message = {
        groupId: group.id,
        requestId: "new-topic",
        text: "New work",
        targetBotIds: [addressed ? f.bot.id : other.id]
      }
      f.host.sendGroup(message)
      expect(f.dismissQuestion).toHaveBeenCalledOnce()
      f.host.sendGroup(message)
      expect(f.dismissQuestion).toHaveBeenCalledOnce()
      expect(f.steer).not.toHaveBeenCalled()
      expect(f.injections.size).toBe(0)
      const incoming = f.store
        .recentTasks()
        .find((t) => t.origin.kind === "group" && t.origin.messageId === message.requestId)!
      expect(incoming).toMatchObject({ state: "queued", origin: { kind: "group" } })
      expect(() => f.store.injectIntoRun(incoming.id, root.id)).toThrow("当前执行轮次")
      f.wait(false)
      f.finish({ state: "superseded", result: "" })
      await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("superseded"))
      expect(f.store.groupMessages(group.id).some((m) => m.id === `result-${root.id}`)).toBe(false)
      expect(f.store.getTask(incoming.id).state).toBe("queued")
    }
  )
  it("moves past only an unaddressed question in the same room, never on an exact retry", async () => {
    const f = fixture()
    const other = f.store.create({
      name: "Other",
      instructions: "",
      color: "#ea2845",
      modelRef: null
    })
    const group = f.store.saveGroup({ name: "Room", memberIds: [f.bot.id, other.id] })
    f.host.sendGroup({
      groupId: group.id,
      requestId: "root",
      text: "Ask",
      targetBotIds: [f.bot.id]
    })
    const root = f.store.recentTasks()[0]
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("running"))
    f.wait(true)
    f.host.onSteeringReady(root.id)
    const message = {
      groupId: group.id,
      requestId: "new-topic",
      text: "Another topic",
      targetBotIds: [other.id]
    }
    f.host.sendGroup(message)
    expect(f.dismissQuestion).toHaveBeenCalledOnce()
    f.host.sendGroup(message)
    expect(f.dismissQuestion).toHaveBeenCalledOnce()
    expect(() => f.host.sendGroup({ ...message, text: "Changed retry" })).toThrow()
    expect(f.dismissQuestion).toHaveBeenCalledOnce()
    const foreign = f.store.saveGroup({ name: "Other room", memberIds: [other.id] })
    f.host.sendGroup({ ...message, groupId: foreign.id, requestId: "foreign" })
    expect(f.dismissQuestion).toHaveBeenCalledOnce()
    expect(f.steer).not.toHaveBeenCalled()
    // The original input tool reports wait-end before the next model boundary.
    f.wait(false)
    f.finish({ state: "superseded", result: "" })
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("superseded"))
    expect(f.store.groupMessages(group.id).some((m) => m.id === `result-${root.id}`)).toBe(false)
    const addressed = f.store
      .recentTasks()
      .filter((t) => t.origin.kind === "group" && t.origin.messageId === message.requestId)
    expect(addressed).toHaveLength(1)
    expect(addressed[0]).toMatchObject({ botId: other.id, state: "queued" })
  })
  async function groupQuestion(ready = true) {
    const f = fixture()
    const group = f.store.saveGroup({ name: "Room", memberIds: [f.bot.id] })
    const send = (requestId: string, groupId = group.id) => {
      f.host.sendGroup({ groupId, requestId, text: requestId, targetBotIds: [f.bot.id] })
      return f.store
        .recentTasks()
        .find((task) => task.origin.kind === "group" && task.origin.messageId === requestId)!
    }
    const root = send("question-root")
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("running"))
    if (ready) f.host.onSteeringReady(root.id)
    f.wait(true)
    return { ...f, group, send, root }
  }

  it("publishes one refusal without consuming or dismissing the group's original question", async () => {
    const f = await groupQuestion()
    f.steer.mockResolvedValueOnce({ rejected: true })
    const rejected = f.send("blocked-answer")
    await vi.waitFor(() => expect(f.store.getTask(rejected.id).state).toBe("failed"))
    expect(f.store.getTask(f.root.id).state).toBe("waiting_user")
    expect(f.injections.has(rejected.id)).toBe(false)
    expect(f.dismissQuestion).not.toHaveBeenCalled()
    expect(f.store.groupMessages(f.group.id).filter((message) => message.id === `result-${rejected.id}`))
      .toEqual([expect.objectContaining({ text: "输入检查未通过，未执行这条补充消息。" })])
    f.send("blocked-answer")
    f.host.onSteeringReady(f.root.id)
    expect(f.steer).toHaveBeenCalledTimes(1)
    expect(f.store.groupMessages(f.group.id).filter((message) => message.id === `result-${rejected.id}`))
      .toHaveLength(1)
  })

  it("uses the original run, acknowledges each inbox once and publishes only its actual result", async () => {
    const f = await groupQuestion()
    const child = f.send("custom-answer")
    expect(f.store.getTask(child.id).state).toBe("queued")
    expect(f.injections.get(child.id)!()).toBe(true)
    f.send("custom-answer") // an accepted transport retry cannot reinject the message
    expect(f.steer).toHaveBeenCalledOnce()
    f.finish({ state: "completed", result: "The actual custom answer" })
    await vi.waitFor(() => expect(f.store.getTask(child.id).state).toBe("completed"))
    expect(f.store.getTask(f.root.id).state).toBe("completed")
    expect(f.acquire).toHaveBeenCalledOnce()
    expect(
      f.store.groupMessages(f.group.id).filter((message) => message.authorBotId)
    ).toMatchObject([{ text: "The actual custom answer" }])
  })

  it("offers an early answer when the original lease becomes ready without polling", async () => {
    const f = await groupQuestion(false)
    const child = f.send("early-answer")
    expect(f.steer).not.toHaveBeenCalled()
    f.host.onSteeringReady(f.root.id)
    expect(f.injections.get(child.id)!()).toBe(true)
  })

  it("does not yield a starting group conversation to unrelated private input", async () => {
    const f = await groupQuestion(false)
    f.host.send({ botId: f.bot.id, requestId: "private-first", message: "Private question" })
    expect(f.yieldToUser).not.toHaveBeenCalled()
    f.host.onSteeringReady(f.root.id)
    expect(f.yieldToUser).not.toHaveBeenCalled()
    expect(f.steer).not.toHaveBeenCalled()
    expect(f.store.getTask(f.root.id).state).toBe("waiting_user")
  })

  it("does not inject another room or a private message into this question", async () => {
    const f = await groupQuestion()
    const other = f.store.saveGroup({ name: "Other", memberIds: [f.bot.id] })
    const foreign = f.send("foreign-answer", other.id)
    const direct = f.host.send({ botId: f.bot.id, requestId: "private", message: "Private" })
    expect(f.steer).not.toHaveBeenCalled()
    expect(() => f.store.injectIntoRun(foreign.id, f.root.id)).toThrow("当前执行轮次")
    expect(() => f.store.injectIntoRun(direct.id, f.root.id)).toThrow("当前执行轮次")
    expect(f.store.getTask(foreign.id).state).toBe("queued")
    expect(f.store.getTask(direct.id).state).toBe("queued")
  })

  it("queues ordinary group corrections for safe injection and makes cancelled answers inert", async () => {
    const f = await groupQuestion()
    f.wait(false)
    const queued = f.send("ordinary-follow-up")
    expect(f.steer).toHaveBeenCalledOnce()
    f.wait(true)
    const child = f.send("withdraw-answer")
    f.host.cancel(child.id)
    expect(f.injections.get(child.id)!()).toBe(false)
    expect(f.store.getTask(f.root.id).state).toBe("waiting_user")
    expect(f.store.getTask(queued.id).state).toBe("queued")
  })
})

it.each(["message", "files", "workflow", "command"] as const)(
  "keeps the consumed group answer's %s handoff without reusing pre-answer posts",
  async (kind) => {
    const f = fixture()
    const peer = f.store.create({ name: "Reviewer", instructions: "", color: "#123456", modelRef: null })
    const group = f.store.saveGroup({ name: "Answer review", memberIds: [f.bot.id, peer.id] })
    f.host.sendGroup({ groupId: group.id, requestId: "old", text: "Create report", targetBotIds: [f.bot.id] })
    const root = f.store.recentTasks().find(t => t.origin.kind === "group")!
    await vi.waitFor(() => expect(f.store.getTask(root.id).state).toBe("running"))
    f.host.publishGroupMessage(root.id, "before", "@Reviewer BEFORE_ANSWER old idea")
    f.host.onSteeringReady(root.id)
    f.wait(true)
    f.host.sendGroup({ groupId: group.id, requestId: "answer", text: "PDF, then ask Reviewer", targetBotIds: [f.bot.id] })
    const answer = f.store.recentTasks().find(t => t.origin.kind === "group" && t.origin.messageId === "answer")!
    expect(f.injections.get(answer.id)!()).toBe(true)
    const run = { threadId: root.threadId, workspacePath: "/synthetic", runId: "report", startedAt: "2026-10-31T02:00:00Z" }
    if (kind === "workflow") f.store.acceptWorkflow(root.id, run)
    else if (kind === "command") f.store.acceptCommand(root.id, { id: "report-job", threadId: root.threadId, command: "report", cwd: "/synthetic", startedAt: 1 })
    else if (kind === "files") f.store.publishGroupFiles(root.id, "files", [{ filePath: "/synthetic/report.pdf", name: "report.pdf", size: 12 }], "@Reviewer AFTER_ANSWER review PDF")
    else f.host.publishGroupMessage(root.id, "after", "@Reviewer AFTER_ANSWER review PDF")
    f.finish({ state: "completed", result: "" })
    await vi.waitFor(() => expect(f.store.getTask(answer.id).state).toBe("completed"))
    if (kind === "workflow" || kind === "command") {
      if (kind === "workflow") f.host.enqueueNotification(f.bot.id, root.threadId, "workflow", run.runId, "Ready", group.id, run.startedAt)
      else f.store.settleCommand({ id: "report-job", threadId: root.threadId, exitCode: 0, output: "Ready", cancelled: false, truncated: false })
      const notice = f.store.recentTasks().find(t => t.origin.kind === "notification")!
      f.store.transition(notice.id, "running")
      f.store.publishGroupMessage(notice.id, "after", "@Reviewer AFTER_ANSWER review PDF")
      f.store.settle(notice.id, "completed", null, "", undefined, true)
      if (kind === "workflow") f.store.retireWorkflow(run)
    }
    f.store.advanceGroupDiscussions()
    const reviews = f.store.recentTasks().filter(t => t.botId === peer.id && t.state === "queued")
    expect(reviews).toHaveLength(1)
    expect(reviews[0].origin).toMatchObject({ kind: "discussion", messageId: "answer" })
    expect(reviews[0].message).toContain("AFTER_ANSWER")
    expect(reviews[0].message).not.toContain("BEFORE_ANSWER")
  }
)
