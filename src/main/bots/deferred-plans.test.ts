import { DatabaseSync } from "node:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BotAttachmentPreflight } from "../../shared/bots/contracts"
import { parseBotAttachmentPreflight, parseSendBotMessage } from "../../shared/bots/validation"
import type { FileAttachment } from "../../shared/file-attachment"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import * as storage from "../storage"
import * as documents from "../models/document-tools"
import { botReaderOwner, frozenBotInputs } from "./attachment-delivery"
import { desktopSendReceipt } from "./attachment-projection"
import { LocalBotHost } from "./host"
import * as imageImport from "./image-import"
import { compileBotParts } from "./input-images"
import { BotStore } from "./store"
import { registerBotDraft } from "./draft-session"
import * as projection from "./deferred-projection"
import * as search from "../local-document-search"
import * as restricted from "./restricted-input"
import { inputFileSnapshot, verifyInputFiles } from "./input-files"
import { prepareBotFileJob, sweepReleasedBotJobDirectory } from "./file-job-recovery"

const previous = process.env.CMB_ATTACHMENT_ON_DEMAND
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of cleanups.splice(0)) await stop()
  vi.restoreAllMocks()
  if (previous === undefined) delete process.env.CMB_ATTACHMENT_ON_DEMAND
  else process.env.CMB_ATTACHMENT_ON_DEMAND = previous
})

function fixture(entry: "bot-private" | "bot-new" | "bot-group" = "bot-private") {
  process.env.CMB_ATTACHMENT_ON_DEMAND = "1"
  const profile = vi.spyOn(storage, "getUserInfo").mockReturnValue(null)
  const root = mkdtempSync(join(tmpdir(), "r3-bot-"))
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(db)
  const create = (name: string) =>
    store.create({ name, instructions: "", color: "#112233", modelRef: null })
  const text = create("text"),
    image = create("image"),
    direct = create("none")
  const group = store.saveGroup({ name: "Review", memberIds: [text.id, image.id, direct.id] })
  const reclaimImageInputs = vi.fn(async () => {})
  const host = new LocalBotHost(store, {
    onAvailable: () => () => {},
    acquire: () => null,
    reclaimImageInputs
  })
  const expired = new Set<string>()
  const registered = new Map<string, () => void>()
  const register = (id: string) => {
    registered.set(
      id,
      registerBotDraft(id, () => {
        if (expired.has(id)) throw new Error("expired or changed login")
      })
    )
  }
  cleanups.push(async () => {
    await host.stop()
    for (const release of registered.values()) release()
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  store.attachmentEndpoint = (bot) => ({
    modelId: bot.name,
    routeFingerprint: "a".repeat(64),
    capability: bot.name === "none" ? "text" : "vision"
  })
  store.attachmentTextBudget = () => 50000
  vi.spyOn(documents, "documentToolsFor").mockImplementation((id) =>
    id === "text" || id === "image" ? id : "none"
  )
  const add = (content: string, filename = "notes.txt", botId = text.id, workId?: string, selectionEntry = entry) => {
    const id = "input-" + randomUUID()
    const hash = createHash("sha256").update(content).digest("hex")
    const directory = join(root, ".bot-deliveries", hash)
    mkdirSync(directory, { recursive: true })
    const path = join(directory, filename)
    writeFileSync(path, content)
    const file: FileAttachment = {
      filename,
      filePath: "",
      size: Buffer.byteLength(content),
      content: "",
      truncated: false,
      textSource: { firstAuthorOffset: null },
      mimeType: "text/plain",
      fairText: true,
      botDocumentVersion: 2,
      selectionEntry,
      deferredDocument: true,
      botInlineReader: botReaderOwner()!(id)
    }
    if (entry === "bot-group") store.retainGroupImage(group.id, file, path, id)
    else store.retainInputFile(botId, file, path, workId, id)
    register(id)
    return id
  }
  function input(inputIds: string[], userText = "review"): BotAttachmentPreflight {
    return parseBotAttachmentPreflight({
      ...(entry === "bot-group"
        ? { groupId: group.id, targetBotIds: [text.id, image.id] }
        : { botId: text.id }),
      inputIds,
      userText,
      selections: inputIds.map((inputId) => ({
        inputId,
        selection: { entry, text: "auto", figures: [], inline: true }
      }))
    })
  }
  const parts = (request: BotAttachmentPreflight) => [
    ...request.inputIds.map((attachmentId) => ({ type: "attachment" as const, attachmentId })),
    { type: "text" as const, text: request.userText }
  ]
  async function prepare(request: BotAttachmentPreflight) {
    const recipients = await host.preflightAttachments(request)
    return {
      recipients,
      parts: parts(request),
      userText: request.userText,
      selections: request.selections
    }
  }
  async function send(request: BotAttachmentPreflight, requestId = "private") {
    const attachmentSubmission = await prepare(request)
    const message = parseSendBotMessage({
      botId: text.id,
      inputFileIds: [...request.inputIds].reverse(),
      requestId,
      message: request.userText || "📎 附件",
      attachmentSubmission
    })
    const task = store.enqueue(message)
    expect(store.enqueue(message).id).toBe(task.id)
    const files = store.inputFiles(text.id, message.inputFileIds!)
    const compiled = compileBotParts(task, attachmentSubmission.parts, files)
    store.transition(task.id, "running")
    store.beginInputPreparation(task.id)
    store.recordPreparedInput(task.id, compiled.message)
    return { task, message, files, compiled }
  }
  return {
    root,
    store,
    db,
    host,
    profile,
    text,
    image,
    direct,
    group,
    add,
    input,
    prepare,
    send,
    register,
    registered,
    expired,
    reclaimImageInputs
  }
}

const long = "sensitive".padEnd(16385, "A")

describe("per-recipient Bot deferred plans", () => {
  it.each(["bot-private", "bot-group"] as const)(
    "keeps document slots alongside an automatic information-only card in %s", async entry => {
      const f = fixture(entry)
      const doc = f.add(long)
      const group = entry === "bot-group"
      const info: FileAttachment = { filename: "bundle.zip", filePath: "", content: "", size: 12,
        truncated: false, mimeType: "application/zip", fileInfoOnly: true }
      const id = (group ? f.store.retainGroupImage(f.group.id, info, "/private/bundle.zip")
        : f.store.retainInputFile(f.text.id, info, "/private/bundle.zip")).botInputId!
      const request = f.input([doc])
      request.inputIds.unshift(id)
      let prior: string, follow: string
      if (group) {
        request.targetBotIds = [f.text.id]
        f.store.sendGroup({ groupId: f.group.id, requestId: "mixed", text: request.userText,
          targetBotIds: request.targetBotIds, inputImageIds: request.inputIds,
          attachmentSubmission: await f.prepare(request) })
        const task = f.store.pendingConversationTasks(f.text.id, f.group.id)[0]
        const compiled = compileBotParts(task, task.origin.kind === "group" ? task.origin.attachmentParts! : [], f.store.groupImagesForTask(task))
        prior = task.id
        f.store.transition(prior, "running")
        f.store.recordGroupInputAccess(task, compiled.message, true)
      } else prior = (await f.send(request)).task.id
      const expected = { incompleteBatch: false, currentSlots: 2,
        documents: [{ position: 2, file: { id: doc } }] }
      expect(f.store.inlineDocumentSources(prior)?.[0]).toMatchObject(expected)
      f.store.attachmentTransportEvent(prior, "attempt")
      f.store.attachmentTransportEvent(prior, "confirmed")
      f.store.transition(prior, "completed")
      if (group) {
        f.store.sendGroup({ groupId: f.group.id, requestId: "follow", text: "continue", targetBotIds: [f.text.id] })
        follow = f.store.pendingConversationTasks(f.text.id, f.group.id)[0].id
      } else follow = f.store.enqueue({ botId: f.text.id, requestId: "follow", message: "continue" }).id
      f.store.transition(follow, "running")
      expect(f.store.inlineDocumentSources(follow, true)?.[0]).toMatchObject(expected)
    }
  )

  it.each([false, true])("asks for the submitted document when the current user names a skill (info=%s)", async mixed => {
    const f = fixture()
    const id = f.add(long)
    const documents = mixed ? [id, f.add(long + "more", "more.txt")] : [id]
    const request = f.input([...documents], "use review")
    if (mixed) {
      const info = f.store.retainInputFile(f.text.id, { filename: "file.zip", filePath: "", content: "",
        size: 20, truncated: false, mimeType: "application/zip", fileInfoOnly: true }, "/private/file.zip")
      request.inputIds.unshift(info.botInputId!)
    }
    const { task, compiled } = await f.send(request)
    const run = f.store.getTask(task.id)
    expect(run.origin).toMatchObject({ allowedInputFileIds: [], attachmentDisplayAdmitted: true })
    vi.spyOn(f.host, "workToolSource").mockReturnValue(run)
    vi.spyOn(f.host, "skillDispatchSource").mockResolvedValue({
      taskId: run.id, callId: "assign", key: "skill:private",
      namedSkill: { name: "review", path: "/skills/review", requestId: run.requestId }
    })
    const saved = vi.spyOn(f.host, "createWork").mockRejectedValue(new Error("stop before approval"))
    const { createBotWorkTools } = await import("./work-tools")
    const dispatch = createBotWorkTools(run, () => f.host, new AbortController().signal,
      undefined, false, undefined, compiled.toolReferences).find(tool => tool.name === "bot_skill_dispatch")!
    const ask = (inputFileIds?: string[], workId?: string) =>
      dispatch.invoke({ type: "tool_call", id: "assign", name: dispatch.name,
        args: { title: "Review", skillName: "review", inputFileIds, workId } })
    await ask()
    expect(saved.mock.calls[0][0].inputFileIds).toEqual(documents)
    const document = mixed ? "document-2" : "document-1"
    await ask([mixed ? "document-3" : document])
    await ask([])
    await ask([mixed ? "document-1" : "other"])
    expect(saved.mock.calls.map(([input]) => input.inputFileIds)).toEqual([documents, [documents.at(-1)], []])
    vi.spyOn(f.host, "assertOrdinaryWorkToolTarget").mockImplementation(() => undefined)
    const follow = vi.spyOn(f.host, "continueSkillWorkWithFiles").mockRejectedValue(new Error("probe"))
    await ask([document], "earlier")
    expect(follow.mock.calls[0][3]).toEqual([id])
    expect(f.store.workTransferRequest(run.id, [id]).files[0].id).toBe(id)
    expect(() => f.store.workInputFiles(run.id, [id])).toThrow()
  })

  it("does not carry private document grants across an IM group binding on the same thread", async () => {
    const f = fixture()
    const { task } = await f.send(f.input([f.add(long)]))
    f.store.attachmentTransportEvent(task.id, "attempt")
    f.store.attachmentTransportEvent(task.id, "confirmed")
    f.store.transition(task.id, "completed")
    const turn = f.store.enqueue({ botId: f.text.id, message: "continue", requestId: "next" })
    f.store.transition(turn.id, "running")
    const sources = () => f.store.inlineDocumentSources(turn.id)
    expect(sources()?.[0].id).toBe(task.id)
    // Both desktop app and sync turns carry this binding with no mockSource.
    const bind = (id: string) => f.db.run(
      "UPDATE bot_tasks SET origin_json=json_set(origin_json,'$.appGroupBindingId','im-group') WHERE id=?", [id])
    bind(turn.id)
    expect(sources()).toBeUndefined()
    f.db.run("UPDATE bot_tasks SET origin_json=json_remove(origin_json,'$.appGroupBindingId') WHERE id=?", [turn.id])
    expect(sources()?.[0].id).toBe(task.id)
    bind(task.id)
    expect(sources()).toBeUndefined()
  })

  it("retains confirmed visual history without a program runner but checks the route on replay", async () => {
    const f = fixture()
    let available = true
    vi.mocked(documents.documentToolsFor).mockImplementation((_model, purpose) =>
      !available && purpose === "program" ? "none" : "image")
    const id = f.add(long, "history.docx")
    const { task } = await f.send(f.input([id]))
    f.store.attachmentTransportEvent(task.id, "attempt")
    f.store.attachmentTransportEvent(task.id, "confirmed")
    f.store.transition(task.id, "completed")
    available = false
    const follow = f.store.enqueue({ botId: f.text.id, message: "show image", requestId: "follow" })
    f.store.transition(follow.id, "running")
    expect(f.store.inlineDocumentSources(follow.id, true)?.[0]).toMatchObject({ vision: true, id: task.id })
    vi.mocked(documents.documentToolsFor).mockReturnValue("none")
    expect(f.store.inlineDocumentSources(follow.id, true)).toBeUndefined()
  })

  it.each(["photo", "direct text"])("keeps the approved worker directory alongside %s", async kind => {
    const f = fixture()
    const botId = f.text.id
    const photo = kind === "photo"
    f.store.attachmentEndpoint = (_bot, _work, images) => images
      ? { capability: "vision", modelId: "image", routeFingerprint: "c".repeat(64) }
      : { capability: "text", modelId: "text", routeFingerprint: "a".repeat(64) }
    const ids = Array.from({ length: photo ? 1 : 8 }, (_, i) => f.add(long + i, i + ".txt"))
    const request = f.input(ids)
    if (photo) {
      const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")
      const path = join(f.root, ".bot-deliveries", createHash("sha256").update(bytes).digest("hex"), "test.png")
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, bytes)
      const image = f.store.retainInputFile(botId, { filename: "test.png", filePath: "", content: "",
        size: bytes.length, mimeType: "image/png", truncated: false }, path)
      request.inputIds.unshift(image.botInputId!)
    } else {
      const tiny = f.add("short", "summary.txt")
      request.inputIds.push(tiny)
      request.selections!.push(...f.input([tiny]).selections!)
    }
    const { task } = await f.send(request)
    const inputFileIds = request.inputIds
    const { fingerprint } = f.store.workTransferRequest(task.id, inputFileIds)
    const { task: worker } = f.store.createWork({ botId, operationId: "w", title: "Verify", goal: "Verify", inputFileIds },
      { taskId: task.id, callId: "w", key: "w" }, undefined, undefined, fingerprint)
    f.store.transition(worker.id, "running")
    f.store.beginInputPreparation(worker.id)
    f.store.recordPreparedInput(worker.id, "Additional instruction\n" + worker.message)
    const batch = f.store.inlineDocumentSources(worker.id, true)?.[0]
    expect(batch?.modelId).toBe(photo ? "image" : "text")
    expect(batch?.documents.map(d => d.position)).toEqual(photo ? [2] : [1,2,3,4,5,6,7,8,9])
  })

  it("binds a transferred original only to the admitted worker, its owner and model route", async () => {
    const f = fixture()
    const botId = f.text.id
    const id = f.add(long)
    const { task } = await f.send(f.input([id]))
    const source = { taskId: task.id, callId: "create", key: "create" }
    const input = { botId, operationId: "create", title: "Analyse", goal: "Analyse", inputFileIds: [id] }
    expect(() => f.store.createWork(input, source)).toThrow()
    const { fingerprint } = f.store.workTransferRequest(task.id, [id])
    const { task: worker, work } = f.store.createWork(input, source, undefined, undefined, fingerprint)
    const read = () => f.store.inlineDocumentSources(worker.id, true)
    f.store.transition(worker.id, "running")
    f.store.beginInputPreparation(worker.id)
    expect(read()).toBeUndefined()
    f.store.recordPreparedInput(worker.id, worker.message)
    const original = read()
    expect(original?.[0].documents).toMatchObject([{ position: 1, file: { workId: work.id, file: { filename: "notes.txt" } } }])
    expect(original![0].documents[0].file.id).not.toBe(id)
    f.store.recordWorkModelBoundary(worker.id, "before-result", [])
    f.store.recover()
    f.store.transition(worker.id, "running")
    expect(read()).toEqual(original)
    f.profile.mockReturnValue({ sapId: "other" })
    expect(read()).toBeUndefined()
    f.profile.mockReturnValue(null)
    const route = f.store.attachmentEndpoint!
    f.store.attachmentEndpoint = (...args) => ({ ...route(...args), routeFingerprint: "b".repeat(64) })
    expect(read()).toBeUndefined()
    f.store.attachmentEndpoint = route
    expect(read()).toEqual(original)
    f.store.recordPreparedInput(worker.id, "removed by hook")
    expect(read()).toBeUndefined()
  })

  it("restores a taken-over work document from the same checkpoint and rejects changed grants", async () => {
    const f = fixture()
    const botId = f.text.id
    const { work, task } = f.store.createWork({ botId, operationId: "start", title: "Report", goal: "Draft" })
    f.store.transition(task.id, "running")
    f.store.transition(task.id, "completed")
    f.host.changeWorkControl({ botId, workId: work.id, operationId: "own", action: "take",
      expectedVersion: f.store.getWork(botId, work.id).version })
    const id = f.add(long, "original.txt", botId, work.id)
    const request = { ...f.input([id]), workId: work.id }
    const attachmentSubmission = await f.prepare(request)
    const turn = f.store.enqueue({ botId, workId: work.id, requestId: "read", message: request.userText,
      inputFileIds: [id], attachmentSubmission })
    f.store.transition(turn.id, "running")
    const compiled = compileBotParts(turn, attachmentSubmission.parts, f.store.inputFiles(botId, [id]))
    f.store.beginInputPreparation(turn.id)
    f.store.recordPreparedInput(turn.id, compiled.prefix + compiled.message)
    f.store.attachmentTransportEvent(turn.id, "attempt")
    f.store.attachmentTransportEvent(turn.id, "confirmed")
    const before = f.store.inlineDocumentSources(turn.id)
    expect(before?.[0].documents[0].file.id).toBe(id)
    f.store.recordWorkModelBoundary(turn.id, "before-next-model-step", [])
    f.store.recover()
    expect(f.store.taskCheckpoint(turn.id)).toBe("before-next-model-step")
    f.store.transition(turn.id, "running")
    expect(f.store.getTask(turn.id).origin).toMatchObject({ attachmentDisplayAdmitted: true,
      attachmentDeliveryConfirmed: true })
    expect(f.store.inlineDocumentSources(turn.id)).toEqual(before)
    f.profile.mockReturnValue({ sapId: "other" })
    expect(f.store.inlineDocumentSources(turn.id)).toBeUndefined()
    f.profile.mockReturnValue(null)
    f.store.transition(turn.id, "completed")
    for (const mode of ["bound", "no-access", "rewritten", "not-bound"]) {
      if (mode === "no-access") f.profile.mockReturnValue({ sapId: "other" })
      const next = f.store.enqueue({ botId, workId: work.id, requestId: "next-" + mode, message: "继续分析" })
      f.store.transition(next.id, "running")
      f.store.beginInputPreparation(next.id)
      f.store.recordPreparedInput(next.id, mode === "rewritten" ? "changed" : next.message)
      const source = mode === "bound" ? turn.id : undefined
      if (mode === "bound" || mode === "no-access")
        expect(f.store.inlineDocumentSources(next.id, true)?.[0].id).toBe(source)
      f.store.recordWorkModelBoundary(next.id, "follow-up", [])
      f.profile.mockReturnValue(null)
      f.store.recover()
      expect(f.store.taskCheckpoint(next.id)).toBe("follow-up")
      f.store.transition(next.id, "running")
      expect(f.store.inlineDocumentSources(next.id, true)?.[0].id, mode).toBe(source)
      f.store.transition(next.id, "completed")
    }
  })

  it.each(["bot-private", "bot-new"] as const)(
    "keeps confirmed %s document versions in the session and rechecks admission",
    async (entry) => {
      const f = fixture(entry)
      const first = f.add(long, "same.docx")
      const second = f.add(long + "revision", "same.docx")
      const { task } = await f.send(f.input([first]))
      const complete = (id: string) => {
        f.store.attachmentTransportEvent(id, "attempt")
        f.store.attachmentTransportEvent(id, "confirmed")
        f.store.transition(id, "completed")
      }
      complete(task.id)
      const { task: next } = await f.send(f.input([second]), "second")
      const ids = (id: string) =>
        f.store.inlineDocumentSources(id)?.flatMap(source => source.documents.map(d => d.file.id))
      const read = vi.spyOn(imageImport, "readVerifiedBotInput")
      expect(ids(next.id)).toEqual([second, first])
      complete(next.id)
      const follow = f.store.enqueue({ botId: f.text.id, message: "compare", requestId: "follow" })
      f.store.transition(follow.id, "running")
      expect(ids(follow.id)).toEqual([second, first])
      expect(read).not.toHaveBeenCalled()
      const update = (path: string, value: unknown) => f.db.run(
        "UPDATE bot_tasks SET origin_json=json_set(origin_json,?,json(?)) WHERE id=?",
        [path, JSON.stringify(value), task.id]
      )
      update("$.attachmentDelivery.routeFingerprint", "b".repeat(64))
      expect(ids(follow.id)).toEqual([second])
      update("$.attachmentDelivery.routeFingerprint", "a".repeat(64))
      update("$.attachmentDeliveryConfirmed", false)
      expect(ids(follow.id)).toEqual([second])
      update("$.attachmentDeliveryConfirmed", true)
      expect(ids(follow.id)).toEqual([second, first])
      f.db.run("UPDATE bot_tasks SET origin_json=json_remove(origin_json,'$.sessionDocument') WHERE id=?",
        [task.id])
      expect(ids(follow.id)).toEqual([second])
      update("$.sessionDocument", true)
      f.db.run("DELETE FROM bot_input_files WHERE id=?", [first])
      expect(ids(follow.id)).toEqual([second])
      f.db.run("UPDATE bot_tasks SET origin_json=json_remove(origin_json,'$.attachmentDisplayAdmitted') WHERE id=?",
        [next.id])
      expect(ids(follow.id)).toBeUndefined()
    }
  )

  function groupFixture() {
    const f = fixture("bot-group")
    async function submit(requestId: string, filename: string, targetBotIds: string[], entry: "bot-group" | "bot-new" = "bot-group") {
      const request = f.input([f.add(long, filename, f.text.id, undefined, entry)])
      request.selections![0].selection.entry = entry
      request.targetBotIds = targetBotIds
      const attachmentSubmission = await f.prepare(request)
      f.store.sendGroup({
        groupId: f.group.id, requestId, targetBotIds, inputImageIds: request.inputIds,
        text: request.userText, attachmentSubmission
      })
      return targetBotIds.map(bot => {
        const task = f.store.pendingConversationTasks(bot, f.group.id)[0]
        const files = f.store.groupImagesForTask(task)
        const compiled = compileBotParts(task, attachmentSubmission.parts, files)
        f.store.transition(task.id, "running")
        f.store.recordGroupInputAccess(task, compiled.message, true)
        return task.id
      })
    }
    return { f, submit }
  }

  it.each([true, false])("resumes a group follow-up with only the original recipient's documents (admitted=%s)", async admitted => {
    const { f, submit } = groupFixture()
    const [prior] = await submit("initial", "initial.docx", [f.text.id])
    f.store.attachmentTransportEvent(prior, "attempt")
    f.store.attachmentTransportEvent(prior, "confirmed")
    f.store.transition(prior, "completed")
    f.store.sendGroup({ groupId: f.group.id, requestId: "ask", text: "附件里有哪些内容？",
      targetBotIds: [f.text.id, f.image.id] })
    const [follow, other] = [f.text, f.image].map(bot => {
      const task = f.store.pendingConversationTasks(bot.id, f.group.id)[0]
      f.store.transition(task.id, "running")
      return task.id
    })
    // Rewritten user text never reaches the initial host binding.
    expect(f.store.inlineDocumentSources(other, true)).toBeUndefined()
    if (admitted) expect(f.store.inlineDocumentSources(follow, true)?.[0].id).toBe(prior)
    f.store.deferTask(follow, "after-first-response")
    expect(f.store.taskCheckpoint(follow)).toBe("after-first-response")
    expect(f.store.getTask(follow).origin).toHaveProperty("kind", "group")
    const request = f.input([f.add(long, "later.docx")])
    request.targetBotIds = [f.text.id]
    f.store.sendGroup({ groupId: f.group.id, requestId: "later", targetBotIds: [f.text.id],
      inputImageIds: request.inputIds, text: request.userText, attachmentSubmission: await f.prepare(request) })
    f.store.transition(follow, "running")
    expect(f.store.inlineDocumentSources(follow, true)?.map(batch => batch.id))
      .toEqual(admitted ? [prior] : undefined)
    f.db.run("UPDATE bot_group_attachment_attempts SET revoked=1 WHERE task_id=?", [prior])
    expect(() => f.store.inlineDocumentSources(follow, true)).toThrow("授权已失效")
  })

  it.each([true, false])("limits resumed group history to previously bound batches (included=%s)", async included => {
    const { f, submit } = groupFixture()
    const [first] = await submit("old", "first.docx", [f.text.id], "bot-new")
    f.store.attachmentTransportEvent(first, "attempt")
    f.store.attachmentTransportEvent(first, "confirmed")
    f.store.transition(first, "completed")
    const [current] = await submit("now", "second.docx", [f.text.id])
    const batches = () => f.store.inlineDocumentSources(current, true)?.map(batch => batch.id)
    const expected = included ? [current, first] : [current]
    try {
      if (!included) vi.stubEnv("CMB_ATTACHMENT_V2_DISABLED", "bot-new")
      expect(batches()).toEqual(expected)
      expect(desktopSendReceipt(f.store.getTask(current)).origin).not.toHaveProperty("documentBatchIds")
      f.store.deferTask(current, "after-input")
    } finally { vi.unstubAllEnvs() }
    f.store.transition(current, "running")
    expect(batches()).toEqual(expected)
    f.db.run("UPDATE bot_group_attachment_attempts SET revoked=1 WHERE task_id=?", [first])
    expect(batches()).toEqual([current])
  })

  it("only shares earlier group batches with their original confirmed recipient", async () => {
    const { f, submit } = groupFixture()
    const [prior] = await submit("first", "a.docx", [f.text.id])
    f.store.attachmentTransportEvent(prior, "attempt")
    f.store.attachmentTransportEvent(prior, "confirmed")
    f.store.transition(prior, "completed")
    const [current, peer] = await submit("second", "b.xlsx", [f.text.id, f.image.id])
    const batches = (id: string) => f.store.inlineDocumentSources(id)?.map(batch => batch.id)
    expect(batches(current)).toEqual([current, prior])
    expect(batches(peer)).toEqual([peer])
    f.db.run("UPDATE bot_group_attachment_attempts SET revoked=1 WHERE task_id=?", [prior])
    expect(batches(current)).toEqual([current])
    expect(batches(peer)).toEqual([peer])
  })

  it.each(["bot-private", "bot-new"] as const)(
    "admits %s once, in visual order, with no directory bytes",
    async (entry) => {
      const f = fixture(entry)
      const tiny = f.add("short".padEnd(16384, "B"))
      const doc = f.add(long)
      const request = f.input([tiny, doc], "")
      const read = vi.spyOn(imageImport, "readVerifiedBotInput")
      await f.host.preflightAttachments({ ...request, displayOnly: true })
      expect(read).not.toHaveBeenCalled()
      const { task, compiled, message, files } = await f.send(request)
      expect(read).toHaveBeenCalledTimes(2)
      expect(compiled.message).toContain("short")
      expect(compiled.message).toContain("用户仅附文件")
      expect(compiled.message).toContain("按需读取")
      expect(compiled.message).not.toContain("sensitive")
      expect(JSON.stringify(desktopSendReceipt(task))).not.toContain("short")
      expect(f.store.inlineDocumentSources(task.id)?.[0]).toMatchObject({
        vision: false,
        incompleteBatch: false, hasDirectText: true,
        documents: [{ position: 2, file: { id: doc } }], currentSlots: 2
      })
      expect(() => f.store.enqueue({ ...message, requestId: "reuse" })).toThrow("权限")
      expect(() => f.host.desktopAttachmentPreviewInput(f.text.id, doc)).toThrow("权限")
      expect(() => f.store.workInputFiles(task.id, [doc])).toThrow()
      const transfer = f.store.workTransferRequest(task.id, [doc])
      expect(transfer.files[0].attachment?.onDemand).toBeUndefined()
      const tampered = structuredClone(task)
      if (tampered.origin.kind !== "user") throw new Error()
      tampered.origin.attachmentDelivery!.textPlan!.selections![0].deferredProjection!.content =
        "tampered"
      expect(() => frozenBotInputs(tampered, files)).toThrow()
      f.store.attachmentTransportEvent(task.id, "attempt")
      f.store.attachmentTransportEvent(task.id, "confirmed")
      f.store.transition(task.id, "completed")
      const next = f.store.enqueue({ botId: f.text.id, message: "tail", requestId: "next" })
      f.store.transition(next.id, "running")
      expect(f.store.inlineDocumentSources(next.id)?.[0]?.id).toBe(task.id)
      f.profile.mockReturnValue({ sapId: "other" })
      expect(f.store.inlineDocumentSources(next.id)).toBeUndefined()
      f.profile.mockReturnValue(null)
      process.env.CMB_ATTACHMENT_ON_DEMAND = "0"
      expect(f.store.inlineDocumentSources(next.id)).toBeUndefined()
      expect(
        f.store.desktopMessageImageInputs(f.text.id, "private", undefined, "document")
      ).toHaveLength(2)
    }
  )

  it.each(["bot-private", "bot-new", "bot-group"] as const)(
    "rejects stale %s jobs even between preflight and admission, then removes only the revoked draft",
    async (entry) => {
      const f = fixture(entry)
      const id = f.add(long)
      const live = f.add("live")
      const request = f.input([id])
      const attachmentSubmission = await f.prepare(request)
      await f.host.releaseBotDraft(id)
      expect(f.reclaimImageInputs).not.toHaveBeenCalled()
      f.expired.add(id)
      const send = () =>
        entry === "bot-group"
          ? f.store.sendGroup({
              groupId: f.group.id,
              targetBotIds: request.targetBotIds!,
              inputImageIds: [id],
              requestId: "expired",
              text: request.userText,
              attachmentSubmission
            })
          : f.store.enqueue({
              botId: f.text.id,
              inputFileIds: [id],
              requestId: "expired",
              message: request.userText,
              attachmentSubmission
            })
      expect(send).toThrow("草稿已失效")
      expect(() => f.host.desktopAttachmentPreviewInput(f.text.id, id, request.groupId)).toThrow(
        "草稿已失效"
      )
      await expect(f.prepare(request)).rejects.toThrow("草稿已失效")
      f.registered.get(id)!()
      f.expired.delete(id)
      await expect(f.prepare(request)).rejects.toThrow("草稿已失效")
      await f.host.releaseBotDraft(id)
      expect(f.reclaimImageInputs).toHaveBeenCalledOnce()
      expect(() => f.store.preflightAttachmentSources(request)).toThrow()
      await expect(f.prepare(f.input([live]))).resolves.toBeDefined()
    }
  )

  it("removes orphaned picker rows at startup and protects live drafts, history and work receipts", async () => {
    const f = fixture()
    const orphan = f.add("orphan")
    const live = f.add("live")
    const work = f.add("pinned")
    const history = f.add(long)
    const { task, message } = await f.send(f.input([history]))
    for (const id of [orphan, history, work]) f.registered.get(id)!()
    f.db.run("INSERT INTO bot_work_commands(command_id,fingerprint,receipt) VALUES(?,?,?)", [
      "handoff",
      "receipt",
      JSON.stringify({ inputFileIds: [work] })
    ])
    await f.host.releaseBotDraft(history)
    expect(f.store.enqueue(message).id).toBe(task.id)
    const restarted = new BotStore(f.db)
    expect(restarted.releaseInactiveBotDrafts()).toBe(true)
    expect(() => restarted.inputFiles(f.text.id, [orphan])).toThrow()
    expect(restarted.inputFiles(f.text.id, [live, history, work])).toHaveLength(3)
    expect(restarted.releaseInactiveBotDrafts()).toBe(false)
    expect(restarted.discardUnacceptedFileJob(f.text.id, undefined, history)).toBe(false)
    f.db.run("UPDATE bot_input_files SET payload=json_remove(payload,'$.submitted') WHERE id=?", [
      history
    ])
    expect(restarted.releaseInactiveBotDrafts()).toBe(false)
    expect(restarted.inputFiles(f.text.id, [history])).toHaveLength(1)
  })

  it("allows preflight of a new Bot draft before adoption but requires adoption at commit", async () => {
    const f = fixture("bot-new")
    const id = f.add("new")
    f.registered.get(id)!()
    let accepted = false
    f.registered.set(
      id,
      registerBotDraft(id, (requireAccepted) => {
        if (requireAccepted && !accepted) throw new Error("pending")
      })
    )
    const request = f.input([id])
    const attachmentSubmission = await f.prepare(request)
    const input = {
      botId: f.text.id,
      inputFileIds: [id],
      requestId: "first",
      message: request.userText,
      attachmentSubmission
    }
    expect(() => f.store.enqueue(input)).toThrow("草稿已失效")
    accepted = true
    const sent = f.store.enqueue(input)
    expect(sent.requestId).toBe(input.requestId)
  })

  it("checks the skill grant before file IO but allows exact retries after release", async () => {
    const f = fixture()
    const id = f.add("small")
    const request = f.input([id])
    const input = {
      botId: f.text.id,
      inputFileIds: [id],
      requestId: "skill",
      message: request.userText,
      explicitSkill: { name: "review", path: "/skills/review" },
      attachmentSubmission: await f.prepare(request)
    }
    const task = f.store.enqueue(input)
    f.registered.get(id)!()
    const file = f.store.inputFiles(f.text.id, [id])[0]
    writeFileSync(file.file.filePath, "changed")
    await expect(f.host.sendDesktopMessage({ ...input, requestId: "new" })).rejects.toThrow(
      "草稿已失效"
    )
    await expect(f.host.sendDesktopMessage(input)).resolves.toMatchObject({ id: task.id })
    await expect(
      f.host.sendDesktopMessage({
        ...input,
        explicitSkill: { ...input.explicitSkill, name: "different" }
      })
    ).rejects.toThrow("请求标识")
  })

  it("fits local search to a direct recipient even below the small-file cutoff", async () => {
    const f = fixture()
    f.store.attachmentTextBudget = () => 2400
    const id = f.add("x".repeat(9000) + "\nVerdict 873", "notes.txt", f.direct.id)
    const lookup = vi.spyOn(search, "localDocumentSearch").mockResolvedValue("【末行】\nVerdict 873")
    const projected = vi.spyOn(projection, "prepareBotProjection")
    const request = { ...f.input([id], "Verdict"), botId: f.direct.id }
    await f.prepare(request)
    expect(lookup).toHaveBeenCalledWith("notes.txt", expect.anything(), "Verdict", 2400)
    const file = await projected.mock.results[0].value
    expect(file.content).toContain("Verdict 873")
    expect(file.content.length).toBeLessThanOrEqual(2400)
    expect(file.truncated).toBe(true)
  })

  it("requires whole text for direct routes and counts only actual directory entries", async () => {
    const f = fixture()
    const doc = f.add("small")
    const docs = Array.from({ length: 9 }, (_, index) => f.add(long, "file\u202e" + index + ".txt"))
    const eight = f.input([doc, ...docs.slice(0, 8)])
    const plan = (await f.prepare(eight)).recipients[0]
    expect(plan.fileSummaries?.filter((file) => file.textCoverage === "on-demand")).toHaveLength(8)
    expect(plan.scope.textPlan?.chars).toBe(5)
    await expect(f.prepare(f.input([doc, ...docs]))).rejects.toThrow("file8.txt")
    f.store.attachmentTextBudget = () => 4
    expect((await f.prepare(f.input([doc]))).recipients[0].scope.textPlan?.chars).toBe(0)
    await expect(f.prepare(eight)).rejects.toThrow("file7.txt")
    const direct = f.add("small", "not\u202ees.txt", f.direct.id)
    await expect(f.prepare({ ...f.input([direct]), botId: f.direct.id })).rejects.toThrow(
      "「notes.txt」正文超出"
    )
    f.store.attachmentTextBudget = () => 5
    expect(
      (await f.prepare({ ...f.input([direct]), botId: f.direct.id })).recipients[0]
        .fileSummaries?.[0].textCoverage
    ).toBe("full")
  })

  it("does not reopen a submitted partial input, even with the same filename and digest", async () => {
    const f = fixture()
    const id = f.add(long),
      duplicate = f.add(long)
    const request = f.input([id, duplicate])
    request.selections![0].selection = { entry: "bot-private", text: "tail", figures: [] }
    await expect(f.prepare(request)).rejects.toThrow("同一份文件")
    request.inputIds.pop()
    request.selections!.pop()
    const prepare = vi
      .spyOn(projection, "prepareBotProjection")
      .mockImplementation(async (file, selection) => ({
        ...file.attachment!,
        deferredDocument: undefined,
        selection,
        content: "allowed",
        truncated: true,
        textSource: { firstAuthorOffset: 0 }
      }))
    const { task, compiled, files } = await f.send(request)
    expect(files[0].file.filePath).toMatch(/^selection:[a-f0-9]{64}$/)
    await verifyInputFiles(files, new AbortController().signal)
    expect(prepare).toHaveBeenCalledOnce()
    expect(compiled.message).toContain("allowed")
    expect(compiled.message).not.toContain("sensitive")
    expect(f.store.inlineDocumentSources(task.id)).toBeUndefined()
    expect(() => f.store.workTransferRequest(task.id, [id])).toThrow()
    expect(
      f.store.desktopMessageImageInputs(f.text.id, "private", undefined, "document")[0].attachment
        ?.content
    ).toBe("allowed")
    await expect(f.prepare(f.input([id]))).rejects.toThrow("权限")
    const work = f.store.createWork(
      { botId: f.text.id, operationId: "no-file", title: "Notes", goal: "Create notes" },
      { taskId: task.id, callId: "create", key: "create" }
    )
    expect(work.task.message).not.toContain("allowed")
    expect(f.store.workInputContext(work.task.id)?.messages.map((m) => m.text)).toEqual([
      request.userText
    ])
  })

  it("binds a new desktop skill to its private preflight without inheriting directories", async () => {
    const f = fixture()
    const create = async (content: string) => {
      const id = f.add(content)
      const input = f.input([id])
      const attachmentSubmission = await f.prepare(input)
      return {
        botId: f.text.id,
        operationId: id,
        title: "Review",
        goal: input.userText,
        explicitSkill: { name: "review", path: "/skills/review" },
        inputFileIds: [id],
        attachmentSubmission
      }
    }
    const dir = await create(long)
    expect(() => f.store.createWork(dir)).toThrow("确认转交原文件")
    const input = await create("short")
    const route = f.store.attachmentEndpoint!
    f.store.attachmentEndpoint = (...args) => ({
      ...route(...args),
      routeFingerprint: args[1] ? "b".repeat(64) : "a".repeat(64)
    })
    expect(() => f.store.createWork(input)).toThrow("权限")
    f.store.attachmentEndpoint = route
    const { task } = f.store.createWork(input)
    expect(f.store.createWork(input).task.id).toBe(task.id)
    const files = f.store.inputFiles(f.text.id, input.inputFileIds)
    f.store.checkDeferredRoute(task, files)
    expect(compileBotParts(task, input.attachmentSubmission.parts, files).message).toContain(
      "short"
    )
  })

  it("keeps an explicit figure at its original ordinal through admission and history", async () => {
    const f = fixture()
    const id = f.add("selected image", "report.docx")
    const request = f.input([id])
    request.selections![0].selection = { entry: "bot-private", text: "none", figures: [3] }
    const images = [
      { index: 2, sourceIndex: 2, extension: ".png", bytes: Uint8Array.of(3, 1, 4).buffer }
    ]
    const prepare = vi
      .spyOn(projection, "prepareBotProjection")
      .mockImplementation(async (file, selection, _direct, _signal, _check, capture) => {
        capture?.(images)
        const selected = {
          ...file.attachment!,
          deferredDocument: undefined,
          selection,
          truncated: true,
          embeddedImageCount: 1,
          embeddedImageSources: [2],
          documentFigureNumbers: [4],
          previewImageBytes: [144]
        }
        const botSelectionDigest = restricted.selectedImageDigest(
          inputFileSnapshot(file).digest,
          selected,
          images
        )
        return { ...selected, botSelectionDigest }
      })
    vi.spyOn(
      imageImport.BotImageImportBatch.prototype,
      "createSelectionDirectory"
    ).mockImplementation(async () => mkdtempSync(join(f.root, "selection-")))
    const release = vi.spyOn(imageImport.BotImageImportBatch.prototype, "releaseDirectories")
    const route = f.store.attachmentEndpoint!
    f.store.attachmentEndpoint = (...args) => ({ ...route(...args), capability: "text" })
    await expect(f.prepare({ ...request, allowTextOnly: true })).rejects.toThrow("所选图片")
    expect(prepare).not.toHaveBeenCalled()
    f.store.attachmentEndpoint = route
    const { task, compiled, files } = await f.send(request)
    expect(files[0].file.filePath).toMatch(/selected-[a-f0-9]{64}\.bot-selection$/)
    const sent = f.store.desktopMessageImageInputs(f.text.id, "private")[0]
    await verifyInputFiles(files, new AbortController().signal)
    expect(await restricted.readRestrictedImages(sent)).toMatchObject([
      { index: 0, sourceIndex: 2, bytes: images[0].bytes }
    ])
    expect(release).toHaveBeenCalledOnce()
    expect(JSON.stringify(desktopSendReceipt(task))).not.toContain("botSelectionDigest")
    expect(compiled.chatImages).toHaveLength(1)
    expect(f.store.getTask(task.id).origin).toMatchObject({ allowedInputFileIds: [id] })
    expect(f.store.desktopMessageImageInputs(f.text.id, "private")).toMatchObject([
      { attachment: { embeddedImageSources: [2], documentFigureNumbers: [4] } }
    ])
    expect(() => f.store.workTransferRequest(task.id, [id])).toThrow()
    expect(f.store.inlineDocumentSources(task.id)).toBeUndefined()
    f.store.acceptDesktopImageInput(task.id)
    f.store.settle(task.id, "completed", null)
    const next = f.store.enqueue({ botId: f.text.id, requestId: "follow", message: "previous image" })
    f.store.transition(next.id, "running")
    f.store.recordPreparedInput(next.id, next.message)
    for (const requestId of [undefined, task.requestId]) {
      const prior = f.store.previousBotImageInput(next, requestId)
      expect(prior?.files.map(item => item.id)).toEqual([id])
      expect(prior?.files[0].attachment?.embeddedImageSources).toEqual([2])
    }
    writeFileSync(files[0].file.filePath, "wrong")
    await expect(verifyInputFiles(files, new AbortController().signal)).rejects.toThrow()
    await expect(restricted.readRestrictedImages(sent)).rejects.toThrow()
    f.db.run(
      "UPDATE bot_tasks SET origin_json=json_remove(origin_json,'$.attachmentDelivery.textPlan.selections')"
    )
    expect(() =>
      f.store.desktopMessageImageInputs(f.text.id, "private", undefined, "document")
    ).toThrow()
  })

  it("rolls back a failed publication and reclaims the original only after group commit", async () => {
    const f = fixture("bot-group")
    const bytes = new TextEncoder().encode("sensitive user data")
    f.db.run("CREATE TABLE file_job_pending(token TEXT PRIMARY KEY, bot_preparation TEXT)")
    f.db.run("INSERT INTO file_job_pending(token) VALUES('fixture')")
    const job = await prepareBotFileJob(
      "fixture",
      f.root,
      "report.txt",
      bytes.buffer,
      { privateInput: true, editable: false },
      new AbortController().signal,
      f.db
    )
    await job.publish(() => {})
    f.db.run("DELETE FROM file_job_pending")
    f.store.retainGroupImage(
      f.group.id,
      {
        filename: "report.txt",
        size: bytes.length,
        filePath: "",
        content: "",
        mimeType: "text/plain",
        textSource: { firstAuthorOffset: null },
        fairText: true,
        truncated: false,
        selectionEntry: "bot-group",
        botDocumentVersion: 2,
        deferredDocument: true,
        botInlineReader: botReaderOwner()!(job.inputId)
      },
      job.snapshot,
      job.inputId
    )
    f.register(job.inputId)
    const request = f.input([job.inputId])
    request.selections![0].selection = { entry: "bot-group", text: "none", figures: [] }
    const directory = basename(dirname(dirname(dirname(job.snapshot))))
    const clean: Promise<void>[] = []
    f.store.setDeferredCleanup(async () => {
      if (!f.store.fileJobPathRetained(job.snapshot)) {
        clean.push(sweepReleasedBotJobDirectory(f.root, directory))
        await clean.at(-1)
      }
    })
    const submit = async () =>
      f.store.sendGroup({
        groupId: f.group.id,
        requestId: "selection",
        targetBotIds: request.targetBotIds!,
        text: request.userText,
        inputImageIds: request.inputIds,
        attachmentSubmission: await f.prepare(request)
      })
    f.db.run(
      "CREATE TRIGGER fail_late BEFORE INSERT ON bot_group_messages BEGIN SELECT RAISE(ABORT,'late'); END"
    )
    await expect(submit()).rejects.toThrow("late")
    expect(existsSync(job.snapshot)).toBe(true)
    expect(f.store.fileJobPathRetained(job.snapshot)).toBe(true)
    f.db.run("DROP TRIGGER fail_late")
    expect(await submit()).toBe(true)
    await Promise.all(clean)
    expect(existsSync(job.snapshot)).toBe(false)
    expect(f.store.managedImageSnapshotPaths(f.root)).toEqual([])
    expect(f.store.groupMessages(f.group.id).find(m => m.id === "selection")?.inputFileInfoPositions)
      .toEqual([0])
    const files = f.store.groupMessageImageInputs(f.group.id, "selection", "document")
    expect(files[0].attachment).toMatchObject({ fileInfoOnly: true, content: "" })
    await verifyInputFiles(files, new AbortController().signal)
    const id = f.db.exec("SELECT id FROM bot_tasks WHERE bot_id=?", [f.text.id])[0].values[0][0]
    const task = f.store.getTask(String(id))
    const message = compileBotParts(
      task,
      [
        { type: "attachment", attachmentId: job.inputId },
        { type: "text", text: request.userText }
      ],
      f.store.groupImagesForTask(task)
    )
    expect(message.message).not.toContain("sensitive")
    f.store.transition(task.id, "failed")
    f.store.retryGroupAttachment(f.group.id, "selection", f.text.id, 1)
  })

  it("rejects stale receivers, mutated bytes, cancelled preflights and missing approval", async () => {
    const f = fixture()
    const id = f.add(long)
    const request = f.input([id])
    const resolve = () => f.store.preflightAttachmentSources(request)
    const aborted = AbortSignal.abort()
    await expect(f.store.prepareDeferredAttachments(request, aborted, resolve)).rejects.toThrow()
    expect(() => f.store.preflightAttachments(request)).toThrow()
    const route = f.store.attachmentEndpoint!
    const submission = await f.prepare(request)
    const message = {
      botId: f.text.id,
      inputFileIds: [id],
      requestId: "stale",
      message: request.userText,
      attachmentSubmission: submission
    }
    f.store.attachmentEndpoint = (...args) => ({
      ...route(...args),
      routeFingerprint: "b".repeat(64)
    })
    expect(() => f.store.enqueue(message)).toThrow()
    f.store.attachmentEndpoint = route
    expect(() =>
      f.store.enqueue({ ...message, explicitSkill: { name: "test", path: "/test" } })
    ).toThrow("技能")
    writeFileSync(resolve().files[0].file.filePath, "changed")
    await expect(f.prepare(request)).rejects.toThrow("原附件")
    expect(() => f.store.enqueue(message)).toThrow()
    expect(f.db.exec("SELECT id FROM bot_tasks")[0].values).toEqual([])
  })

  it("keeps V2 group labels readable and mentions aligned without renaming the original", async () => {
    const f = fixture("bot-group")
    const name = "memo\u202etxt.docx"
    const request = f.input([f.add(long, name)], "@text review")
    request.targetBotIds = [f.text.id]
    const attachmentSubmission = await f.prepare(request)
    const label = "📎 memotxt.docx"
    f.store.sendGroup({
      groupId: f.group.id,
      requestId: "safe-label",
      targetBotIds: request.targetBotIds,
      inputImageIds: request.inputIds,
      text: request.userText,
      mentions: [{ start: 0, end: 5, botId: f.text.id, label: "text" }],
      attachmentSubmission
    })
    expect(f.store.groupMessages(f.group.id).find(m => m.id === "safe-label")).toMatchObject({
      text: label + request.userText,
      inputFileNames: ["memotxt.docx"],
      inputLabelStarts: [0],
      mentions: [{ start: label.length, end: label.length + 5 }]
    })
    const id = f.db.exec("SELECT id FROM bot_tasks WHERE bot_id=?", [f.text.id])[0].values[0][0]
    const task = f.store.getTask(String(id))
    expect(f.store.groupImagesForTask(task)[0].file.filename).toBe(name)

    const old = "📎 " + name
    f.db.run("UPDATE bot_group_messages SET text=?, mentions_json=? WHERE id=?", [
      old + request.userText,
      JSON.stringify([{ start: old.length, end: old.length + 5, botId: f.text.id, label: "text" }]),
      "safe-label"
    ])
    expect(f.store.groupMessages(f.group.id).find(m => m.id === "safe-label")).toMatchObject({
      inputFileNames: [name],
      inputLabelStarts: [0]
    })
  })

  it("keeps group projections and retry rights separate across text, image and direct routes", async () => {
    const f = fixture("bot-group")
    const plain = await f.prepare(f.input([f.add(long)]))
    expect(plain.recipients.map((item) => item.fileSummaries?.[0].selectionLocation)).toEqual([
      "按需读取正文",
      "按需读取正文"
    ])
    const request = f.input([f.add(long, "report.docx")])
    request.targetBotIds!.push(f.direct.id)
    const real = projection.prepareBotProjection
    vi.spyOn(projection, "prepareBotProjection").mockImplementation(async (...args) => {
      const [file, selection, direct] = args
      if (!direct) return real(...args)
      return {
        ...file.attachment!,
        deferredDocument: undefined,
        selection: { ...selection, inline: undefined },
        content: long,
        textSource: { firstAuthorOffset: 0 }
      }
    })
    const attachmentSubmission = await f.prepare(request)
    expect(JSON.stringify(attachmentSubmission)).not.toContain("sensitive")
    expect(
      attachmentSubmission.recipients.map((item) => item.fileSummaries?.[0].selectionLocation)
    ).toEqual(expect.arrayContaining(["按需读取正文", "按需读取正文和图片"]))
    const send = () =>
      f.store.sendGroup({
        groupId: f.group.id,
        requestId: "group",
        targetBotIds: request.targetBotIds!,
        inputImageIds: request.inputIds,
        text: request.userText,
        attachmentSubmission
      })
    expect(send()).toBe(true)
    f.registered.get(request.inputIds[0])!()
    await f.host.releaseBotDraft(request.inputIds[0])
    expect(send()).toBe(false)
    f.db.run(
      "UPDATE bot_group_image_inputs SET payload=json_remove(payload,'$.submitted') WHERE id=?",
      [request.inputIds[0]]
    )
    expect(f.store.releaseInactiveBotDrafts()).toBe(false)
    const taskFor = (bot: string) =>
      f.store.getTask(
        String(
          f.db.exec("SELECT id FROM bot_tasks WHERE bot_id=? ORDER BY rowid DESC LIMIT 1", [bot])[0]
            .values[0][0]
        )
      )
    for (const bot of [f.text, f.image, f.direct]) {
      const task = taskFor(bot.id)
      const files = f.store.groupImagesForTask(task)
      const compiled = compileBotParts(task, attachmentSubmission.parts, files)
      expect(compiled.message.includes("sensitive")).toBe(bot === f.direct)
      f.store.transition(task.id, "running")
      f.store.recordGroupInputAccess(task, compiled.message, true)
      expect(f.store.inlineDocumentSources(task.id)?.[0]?.vision).toBe(
        bot === f.direct ? undefined : bot === f.image
      )
      expect(() =>
        f.store.groupOriginalForTask(f.store.getTask(task.id), request.inputIds[0])
      ).toThrow()
      f.store.attachmentTransportEvent(task.id, "attempt")
      f.store.attachmentTransportEvent(task.id, bot === f.direct ? "rejected" : "confirmed", 403)
      f.store.transition(task.id, bot === f.direct ? "failed" : "completed")
    }
    expect(JSON.stringify(f.store.groupMessages(f.group.id))).not.toContain("sensitive")
    expect(() => f.store.retryGroupAttachment(f.group.id, "group", f.image.id, 1)).toThrow()
    const original = taskFor(f.direct.id)
    f.store.retryGroupAttachment(f.group.id, "group", f.direct.id, 1)
    expect(taskFor(f.direct.id).id).not.toBe(original.id)
  })
})
