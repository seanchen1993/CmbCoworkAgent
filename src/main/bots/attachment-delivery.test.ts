import { DatabaseSync } from "node:sqlite"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { initializeQaHistory, QaHistory, revokeQaHistory } from "../desktop-reader/history"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { LocalBotHost } from "./host"
import * as registry from "../models/registry"
import { resolveAttachmentEndpoint } from "../models/image-candidates"
import * as storage from "../storage"
import * as imageImport from "./image-import"
import { BotStore } from "./store"
import { BotWorkBoardLifecycle } from "./work-board-lifecycle"
import { botTaskParts, compileBotParts } from "./input-images"
import { canSteerBotTask } from "./continuation"
import { botReaderOwner, botSkillAttachmentLabel, privateAttachmentQuestion, projectTextBotAttachments } from "./attachment-delivery"
import { buildAttachmentMessageParts } from "../../shared/attachment-message-parts"
import { canonicalBotMessageInput } from "../../shared/bots/message-mentions"
import { parseBotAttachmentPreflight, parseSendBotMessage } from "../../shared/bots/validation"
import { botDraftExcerpts } from "../../shared/bots/attachment-excerpts"
import type { FileAttachment } from "../../shared/file-attachment"
import { draftExcerpts } from "../draft-excerpts"
import { captureThreadIncarnation } from "../services/thread-incarnation"
import { botHistoricalMessageReader, historicalMessageDocumentInputs, setBotHistoryInputSource } from "./history-input-projection"

const report: FileAttachment = { filename: "report.docx", size: 1234, truncated: false,
  filePath: "", mimeType: "application/docx", content: "销售表：42 【图 1】", embeddedImageCount: 20, previewImageBytes: Array(20).fill(70),
  textSource: { firstAuthorOffset: 0 } }

function fixture(clock?: () => number, path = ":memory:") {
  const db = new NativeSqliteAdapter(new DatabaseSync(path))
  const store = new BotStore(db, clock)
  const create = (name: string) => store.create({ name, instructions: "", color: "#112233", modelRef: null })
  const a = create("A"), b = create("B"), c = create("C")
  const group = store.saveGroup({ name: "Review", memberIds: [a.id, b.id, c.id] })
  store.attachmentEndpoint = bot => ({ modelId: "model-" + bot.name, capability: bot.id === a.id ? "vision" : "text" })
  const file = store.retainGroupImage(group.id, report, "/private/snapshot")
  const input = { groupId: group.id, inputIds: [file.botInputId!], userText: "", targetBotIds: [a.id, b.id] }
  const request = { groupId: group.id, requestId: "parent", targetBotIds: input.targetBotIds,
    inputImageIds: input.inputIds, text: buildAttachmentMessageParts([file]).attachmentModelBlocks.trim(),
    attachmentSubmission: { userText: "", recipients: store.preflightAttachments(input) }, replyToId: "quote" }
  db.run("INSERT INTO bot_group_messages(id,group_id,author_bot_id,text,targets_json,created_at) VALUES(?,?,?,'prior','[]',1)",
    ["quote", group.id, c.id])
  const deliveries = () => store.groupMessages(group.id).find(item => item.id === "parent")?.attachmentDeliveries ?? []
  const tasks = (botId: string) => (db.exec("SELECT id FROM bot_tasks WHERE bot_id=? AND json_extract(origin_json,'$.messageId')='parent' ORDER BY rowid", [botId])[0]?.values ?? [])
    .map(([id]) => store.getTask(String(id)))
  return { db, store, a, b, c, group, file, input, request, deliveries, tasks }
}

describe("frozen Bot attachment delivery", () => {
  it.each(["private", "work", "mixed"] as const)("limits automatic reading to the admitted %s turn and its follow-ups", kind => {
    const { db, store, a, b } = fixture()
    const profile = vi.spyOn(storage, "getUserInfo").mockReturnValue(null)
    try {
      const endpoint = { modelId: "model", routeFingerprint: "a".repeat(64), capability: "text" as const }
      store.attachmentEndpoint = () => endpoint
      const workId = kind !== "private" ? store.createWork({
        botId: a.id, operationId: "setup", title: "Reports", goal: "Prepare"
      }).work.id : undefined
      const changeControl = (action: "take" | "return") => {
        store.changeWorkControl({ botId: a.id, operationId: action, action, workId: workId!,
          ...(action === "return" ? { confirmedTaskIds: store.workControlPending(a.id, workId!).items.map(item => item.taskId) } : {}),
          expectedVersion: store.getWork(a.id, workId!).version })
        store.finishWorkControlHandoffs(new Set())
      }
      if (workId) changeControl("take")
      const inputId = "input-" + crypto.randomUUID(), userText = "review"
      const entry = "bot-private" as const
      const file: FileAttachment = { ...report, fairText: true, selectionEntry: entry, botDocumentVersion: 1 }
      const selection = { entry, text: "auto" as const, figures: [], inline: true as const }
      const legacy = store.retainInputFile(a.id, file, "/private/legacy", workId).botInputId!
      const mixed = kind === "mixed"
      const excerpts = mixed ? [{ position: 2, filename: "archived.txt", mimeType: "text/plain",
        size: 9000, content: "saved prefix", truncated: true }] : undefined
      const input = { botId: a.id, workId, inputIds: [inputId], userText, selections: [{ inputId, selection }], excerpts }
      expect(() => store.preflightAttachments({ ...input, inputIds: [legacy],
        selections: [{ inputId: legacy, selection }] })).toThrow("重新添加")
      expect(() => parseBotAttachmentPreflight({ ...input, selections: [{
        inputId, selection: { ...selection, text: "tail" }
      }] })).toThrow()
      store.retainInputFile(a.id, { ...file, botInlineReader: botReaderOwner()!(inputId) },
        "/private/version", workId, inputId)
      const parts = [{ type: "attachment" as const, attachmentId: inputId },
        { type: "text" as const, text: userText }]
      if (mixed) parts.push({ type: "attachment", attachmentId: "excerpt-2" })
      const recipients = store.preflightAttachments(input)
      const task = store.enqueue(parseSendBotMessage({ botId: a.id, workId, requestId: "doc",
        message: userText, inputFileIds: [inputId],
        attachmentSubmission: { userText, parts, recipients, selections: input.selections, excerpts } }))
      store.transition(task.id, "running")
      store.beginInputPreparation(task.id)
      if (mixed) expect(() => store.recordPreparedInput(task.id, userText)).toThrow("冻结的附件摘要")
      else store.recordPreparedInput(task.id, userText)
      expect(store.inlineDocumentSources(task.id)).toBeUndefined()
      const compiled = compileBotParts(task, parts, store.inputFiles(a.id, [inputId]))
      store.recordPreparedInput(task.id, compiled.message)
      expect(store.inlineDocumentSources(task.id)?.[0]).toMatchObject({
        vision: false, incompleteBatch: mixed, documents: [{ position: 1, file: { attachment: { embeddedImageCount: 20 } } }]
      })
      expect(() => store.workInputFiles(task.id, [inputId])).toThrow()
      store.attachmentTransportEvent(task.id, "attempt")
      store.attachmentTransportEvent(task.id, "confirmed")
      store.transition(task.id, "completed")
      const other = store.enqueue({ botId: workId ? a.id : b.id, requestId: "other", message: "tail" })
      store.transition(other.id, "running")
      expect(store.inlineDocumentSources(other.id)).toBeUndefined()
      const next = store.enqueue({ botId: a.id, workId, requestId: "next", message: "tail" })
      store.transition(next.id, "running")
      const active = store.inlineDocumentSources(next.id)![0]
      expect(active.id).toBe(task.id)
      expect(active.incompleteBatch).toBe(mixed)
      expect(active.documents.map(d => d.position)).toEqual([1])
      profile.mockReturnValue({ sapId: "different" })
      expect(store.inlineDocumentSources(next.id)).toBeUndefined()
      profile.mockReturnValue(null)
      vi.stubEnv("CMB_ATTACHMENT_D41_DISABLED", "1")
      expect(store.inlineDocumentSources(next.id)).toBeUndefined()
      vi.stubEnv("CMB_ATTACHMENT_D41_DISABLED", "0")
      vi.stubEnv("CMB_ATTACHMENT_V2_DISABLED", entry)
      expect(store.inlineDocumentSources(next.id)).toBeUndefined()
      vi.unstubAllEnvs()
      if (workId) {
        changeControl("return")
        expect(store.inlineDocumentSources(next.id)).toBeUndefined()
      }
    } finally {
      vi.unstubAllEnvs()
      profile.mockRestore()
      db.close()
    }
  })
  it("revokes saved QA only after the Bot change commits and retries failed cross-DB cleanup", async () => {
    const { db, store, a, b, c, group } = fixture()
    const chat = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      chat.run("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
      initializeQaHistory(chat)
      const records = new QaHistory(chat, {
        thread: "group", domain: "test", group: group.id, bot: a.id, recipient: b.id
      })
      const id = await records.create(
        [{ name: "one.txt", bytes: Buffer.from("one") }],
        { model: "test", recipient: b.name, images: false },
        { route: "route", projection: "same", version: "one" }, "question", () => {}
      )
      let unavailable = false
      store.setQaCleanup(key => {
        if (unavailable) throw new Error("chat database busy")
        revokeQaHistory(chat, key)
      })
      const remove = () => store.saveGroup({ ...group, memberIds: [a.id, c.id] }, group)
      db.run(`CREATE TRIGGER fail_late BEFORE UPDATE OF revision ON bot_meta
        WHEN EXISTS(SELECT 1 FROM bot_qa_revocations)
        BEGIN SELECT RAISE(ABORT, 'late failure'); END;`)
      expect(remove).toThrow("late failure")
      expect(store.getGroup(group.id).memberIds).toContain(b.id)
      store.flushQaCleanup()
      expect(await records.restore(id, () => {})).toHaveLength(1)
      db.run("DROP TRIGGER fail_late")
      unavailable = true
      remove()
      expect(store.getGroup(group.id).memberIds).not.toContain(b.id)
      expect(() => store.flushQaCleanup()).toThrow("chat database busy")
      expect(records.list()).toHaveLength(1)
      const reopened = new BotStore(db)
      reopened.setQaCleanup(key => revokeQaHistory(chat, key))
      expect(records.list()).toEqual([])
      expect(db.exec("SELECT count(*) FROM bot_qa_revocations")[0].values[0][0]).toBe(0)
    } finally {
      chat.close()
      db.close()
    }
  })
  it("does not queue a fresh unbound route while the catalog is unavailable", () => {
    const { store, db, request, input, a, tasks } = fixture()
    try {
      store.attachmentEndpoint = () => ({ modelId: "custom:review", capability: "catalog-unavailable" })
      const recipients = store.preflightAttachments({ ...input, allowTextOnly: true })
      expect(() => store.sendGroup({ ...request,
        attachmentSubmission: { userText: "", allowTextOnly: true, recipients }
      })).toThrow("无法核实接收端")
      expect(tasks(a.id)).toHaveLength(0)
    } finally { db.close() }
  })

  it.each([{ baseUrl: "https://replacement.test" }, { apiKey: "replacement-key" }])(
    "rejects an edited same-name route at group submission and failed-recipient retry %#", change => {
      const { store, db, request, input, a, group, tasks } = fixture()
      const model: registry.ResolvedModelConfig = {
        id: "review", ref: "custom:review", model: "review", name: "review",
        source: "custom", inputModalities: ["text", "image"],
        baseUrl: "https://original.test", apiKey: "original-key"
      }
      const catalog = vi.spyOn(registry, "getModelConfigs").mockReturnValue([model])
      try {
        store.attachmentEndpoint = (_, __, images) => resolveAttachmentEndpoint(model.ref, true, images)
        const recipients = store.preflightAttachments(input)
        const fingerprint = recipients[0].scope.routeFingerprint
        expect(fingerprint).toMatch(/^[0-9a-f]{64}$/)
        expect(JSON.stringify(recipients)).not.toMatch(/original-key|original\.test/)
        const send = (routeFingerprint: string | undefined) => store.sendGroup({
          ...request, attachmentSubmission: { ...request.attachmentSubmission,
            recipients: recipients.map(({ botId, scope }) => ({ botId, scope: { ...scope, routeFingerprint } })) }
        })
        expect(() => send("invalid")).toThrow("附件发送范围无效")
        expect(() => send(undefined)).toThrow("重新核对")
        catalog.mockReturnValue([{ ...model, ...change }])
        const changed = store.preflightAttachments(input)[0].scope.routeFingerprint
        expect(changed).not.toBe(fingerprint)
        expect(() => send(fingerprint)).toThrow("重新核对")
        catalog.mockReturnValue([model])
        expect(send(fingerprint)).toBe(true)
        const task = tasks(a.id)[0]
        expect(task.origin).toMatchObject({ attachmentDelivery: { routeFingerprint: fingerprint } })
        store.transition(task.id, "failed")
        catalog.mockReturnValue([{ ...model, ...change }])
        expect(send(fingerprint)).toBe(false)
        expect(() => send(changed)).toThrow("标识已被使用")
        expect(() => store.retryGroupAttachment(group.id, request.requestId, a.id, 1)).toThrow("模型配置")
        expect(tasks(a.id)).toHaveLength(1)
        catalog.mockReturnValue([model])
        store.retryGroupAttachment(group.id, request.requestId, a.id, 1)
        expect(tasks(a.id)[1].origin).toMatchObject({ attachmentDelivery: { routeFingerprint: fingerprint } })
      } finally {
        catalog.mockRestore()
        db.close()
      }
    })

  it.each([false, true])("keeps unsent replay text out of desktop views (linked=%s)", async linked => {
    const { store, a, db } = fixture()
    const endpoint = store.attachmentEndpoint
    const host = new LocalBotHost(store, { onAvailable: () => () => {}, acquire: () => null })
    store.attachmentEndpoint = endpoint
    store.attachmentTextBudget = () => 256
    const changes: unknown[] = []
    host.subscribe(event => changes.push(event))
    const ticket = { token: crypto.randomUUID(), attempt: 1, attachmentId: "file" }
    try {
      const row = { created_at: 1, metadata: '{"cmb_thread_incarnation":"original"}' }
      const ref = { kind: "local_thread" as const, threadId: "linked", incarnation: captureThreadIncarnation(row) }
      const workId = linked ? store.conversations.prepare({ botId: a.id, operationId: "link",
        conversation: ref, title: "Native", goal: "Continue" }).id : undefined
      if (workId) store.conversations.bound(a.id, workId, ref)
      const makeDraft = () => {
        const file = store.retainInputFile(a.id, {
          filename: "notes.txt", filePath: "", content: "private head", size: 200_000, truncated: true,
          selectionEntry: "bot-private", fairText: true, textSource: { firstAuthorOffset: 0 }, mimeType: "text/plain"
        }, "/private/notes.txt", workId)
        draftExcerpts.remember({ owner: 2, authority: a.id, draft: a.id,
          ticket, entry: "bot-private", assertCurrent: () => undefined }, file, {
          parserVersion: 1, sha256: "f".repeat(64), tail: { text: "READ-unsent-secret", location: "第 850 行" }
        })
        const inputId = file.botInputId!, userText = "review"
        const selections = [{ inputId, selection: { entry: "bot-private" as const,
          text: "tail" as const, figures: [] } }]
        const input = { botId: a.id, workId, inputIds: [inputId], selections, userText }
        const recipients = store.preflightAttachments(input)
        const parts = [{ type: "attachment" as const, attachmentId: inputId },
          { type: "text" as const, text: userText }]
        return { inputId, input, userText, parts, selections, recipients }
      }
      const { inputId, input, userText, parts, selections, recipients } = makeDraft()
      const request = parseSendBotMessage({ botId: a.id, workId, requestId: "private", message: userText,
        ...(workId ? { explicitSkill: { name: "review", path: "/skills/review" } } : {}),
        inputFileIds: [inputId], attachmentSubmission: { parts, userText, selections, recipients } })
      const views: unknown[] = [recipients, store.preflightAttachments({ ...input, displayOnly: true })]
      expect(() => store.enqueue({ ...request, replyToId: "prior" })).toThrow("取消引用")
      const task = workId ? store.enqueue(request) : await host.sendDesktopMessage(request)
      if (!workId) {
        expect(task.origin).toMatchObject({ inputFileIds: [inputId], attachmentSubmission: request.attachmentSubmission })
        expect(changes.length).toBeGreaterThan(0)
        views.push(task, changes)
        const creation = { botId: a.id, operationId: "skill", goal: userText, title: "Report",
          explicitSkill: { name: "review", path: "/skills/review" }, inputFileIds: [inputId],
          attachmentSubmission: request.attachmentSubmission }
        expect(() => store.createWork(creation)).toThrow("失效")
        const fresh = makeDraft()
        const skill = { ...creation, inputFileIds: [fresh.inputId], attachmentSubmission: {
          userText, parts: fresh.parts, selections: fresh.selections, recipients: fresh.recipients } }
        const created = store.createWork(skill)
        expect(JSON.stringify(created.task.origin)).toContain("unsent-secret")
        const replay = await host.createWork(skill)
        expect(replay.task.id).toBe(created.task.id)
        views.push(replay)
      }
      draftExcerpts.releaseDocument(2, ticket)
      const raw = store.getTask(task.id)
      expect(JSON.stringify(raw.origin)).toContain("unsent-secret")
      const compiled = compileBotParts(raw, parts, store.inputFiles(a.id, [inputId]))
      expect(raw.state).toBe("queued")
      expect(compiled.message).toContain("READ-unsent-secret")
      expect(compiled.message).not.toContain("private head")
      const ids = [task.requestId]
      const origins = host.messageOrigins(a.id, ids, undefined, workId)
      expect(origins[0].origin).toMatchObject({ attachmentLayoutVersion: 2,
        attachmentDelivery: recipients[0].scope })
      views.push(origins, host.snapshot())
      if (workId) {
        setBotHistoryInputSource({ works: id => store.desktopDeliveryWorks(id), inputs: () => new Map(),
          origins: (id, incarnation, requests, nativeRow, purpose) =>
            store.historicalMessageOrigins(id, incarnation, requests, true, nativeRow, purpose),
          imageInputs: (botId, work, message, purpose) => store.desktopMessageImageInputs(botId, message, work, purpose) })
        const history = botHistoricalMessageReader(ref.threadId, () => row)!(ids).get(task.requestId)
        expect(history).toMatchObject({ attachmentDelivery: recipients[0].scope })
        expect(JSON.stringify(history)).not.toContain(inputId)
        expect(historicalMessageDocumentInputs(ref.threadId, row, task.requestId)[0])
          .toMatchObject({ id: inputId, selectionLocation: "第 850 行" })
        views.push(history)
      }
      expect(JSON.stringify(views)).not.toMatch(/unsent-secret|private head|allowedInputFileIds|"passage"/)
    } finally {
      setBotHistoryInputSource(undefined)
      draftExcerpts.releaseDocument(2, ticket)
      await host.stop()
      db.close()
    }
  })

  it.each(["bot-group", "bot-private", "bot-new"] as const)(
    "freezes a worksheet rectangle for %s and replays after draft release", entry => {
      const { store, group, a, b, db, tasks, input, request } = fixture()
      const ticket = { token: crypto.randomUUID(), attempt: 1, attachmentId: "sheet" }
      try {
        const file: FileAttachment = {
          filename: "report.xlsx", filePath: "", content: "PRIVATE-CANDIDATE",
          size: 200_000, truncated: true, selectionEntry: entry, fairText: true,
          textSource: { firstAuthorOffset: 0 }, mimeType: "application/xlsx"
        }
        const groupChat = entry === "bot-group"
        const retained = groupChat ? store.retainGroupImage(group.id, file, "/private/file")
          : store.retainInputFile(a.id, file, "/private/file")
        const authority = groupChat ? group.id : a.id
        draftExcerpts.remember({ owner: 2, authority, draft: authority, ticket, entry,
          assertCurrent: () => undefined }, retained, {
          parserVersion: 1, sha256: "f".repeat(64), workbook: { partial: false, sheets: [{
            sheet: 1, name: "Sales", bounds: "A1:B1", hiddenColumns: [], hiddenRows: [],
            merges: [], formulas: [], cells: { A1: "PRIVATE-CELL", B1: "ALLOWED-CELL" }
          }] }
        })
        const inputId = retained.botInputId!, userText = "read"
        const selections = [{ inputId, selection: { entry, text: { sheet: 1, range: "B1" }, figures: [] } }]
        const draft = { ...(groupChat ? input : { botId: a.id }), inputIds: [inputId], selections, userText }
        const recipients = store.preflightAttachments(parseBotAttachmentPreflight(draft))
        expect(JSON.stringify(recipients)).not.toMatch(/PRIVATE|ALLOWED-CELL/)
        for (const recipient of recipients) expect(recipient.fileSummaries?.[0].selectionLocation)
          .toBe('第 1 张表 "Sales" · B1')
        const parts = [{ type: "attachment" as const, attachmentId: inputId },
          { type: "text" as const, text: userText }]
        const attachmentSubmission = { parts, userText, selections, recipients }
        if (groupChat) store.sendGroup({ ...request, replyToId: undefined, text: userText,
          inputImageIds: [inputId], attachmentSubmission })
        const queued = groupChat ? [tasks(a.id)[0], tasks(b.id)[0]] :
          [store.enqueue(parseSendBotMessage({ botId: a.id, requestId: "sheet-message",
            message: userText, inputFileIds: [inputId], attachmentSubmission }))]
        draftExcerpts.releaseDocument(2, ticket)
        expect(() => store.preflightAttachments(draft)).toThrow("失效")
        const expanded = { ...draft, selections: [{ inputId, selection: { entry, text: "auto" as const, figures: [] } }] }
        expect(() => store.preflightAttachments(expanded)).toThrow()
        for (const task of queued) {
          const files = groupChat ? store.groupImagesForTask(task) : store.inputFiles(a.id, [inputId])
          const { message } = compileBotParts(store.getTask(task.id), parts, files)
          expect(message).toContain("ALLOWED-CELL")
          expect(message).toContain("B1")
          expect(message).not.toMatch(/PRIVATE|\/private/)
          if (groupChat) {
            store.recordGroupInputAccess(task, message)
            expect(() => store.groupOriginalForTask(task, inputId)).toThrow()
          }
        }
      } finally {
        draftExcerpts.releaseDocument(2, ticket)
        db.close()
      }
    })

  it("replays only the authorized tail after draft release and never grants the group original", () => {
    const f = fixture()
    const ticket = { token: crypto.randomUUID(), attempt: 1, attachmentId: "file" }
    try {
      const { store, group, a, b } = f
      const retained = store.retainGroupImage(group.id, {
        filename: "report.txt", filePath: "", content: "private head", size: 200_000, truncated: true,
        selectionEntry: "bot-group", fairText: true, textSource: { firstAuthorOffset: 0 }, mimeType: "text/plain"
      }, "/private/file")
      draftExcerpts.remember({ owner: 2, authority: group.id, draft: group.id,
        ticket, entry: "bot-group", assertCurrent: () => undefined }, retained, {
        parserVersion: 1, sha256: "f".repeat(64), tail: { text: "authorized tail", location: "第 850 行" }
      })
      const inputId = retained.botInputId!, userText = "read"
      const selections = [{ inputId, selection: { entry: "bot-group" as const,
        text: "tail" as const, figures: [] } }]
      const input = { ...f.input, inputIds: [inputId], selections, userText }
      expect(() => parseBotAttachmentPreflight({ ...input,
        selections: [{ ...selections[0], passage: { text: "injected", location: "here" } }] })).toThrow()
      const recipients = store.preflightAttachments(parseBotAttachmentPreflight(input))
      expect(recipients).toHaveLength(2)
      expect(JSON.stringify(recipients)).not.toContain("authorized tail")
      const parts = [{ type: "attachment" as const, attachmentId: inputId },
        { type: "text" as const, text: userText }]
      const request = { ...f.request, text: userText, inputImageIds: [inputId],
        attachmentSubmission: { parts, userText, selections, recipients } }
      expect(() => store.sendGroup(request)).toThrow("取消引用")
      store.sendGroup({ ...request, replyToId: undefined })
      f.db.run("INSERT INTO bot_group_messages(id,group_id,text,targets_json,created_at) VALUES(?,?,'later','[]',2)",
        ["other", group.id])
      expect(store.nextQueued([])?.message).toBe(userText)
      draftExcerpts.releaseDocument(2, ticket)
      expect(() => store.preflightAttachments(input)).toThrow("失效")
      expect(JSON.stringify(store.groupMessages(group.id))).not.toContain("authorized tail")
      expect(store.groupMessageImageInputs(group.id, "parent", "document")[0])
        .toMatchObject({ selectionLocation: "第 850 行" })
      for (const bot of [a, b]) {
        const task = f.tasks(bot.id)[0]
        expect(task.message).toBe(userText)
        const plain = { ...task, origin: { kind: "group" as const, groupId: group.id, messageId: "other" } }
        expect(canSteerBotTask(task, plain)).toBe(false)
        expect(canSteerBotTask(plain, plain)).toBe(true)
        const { message } = compileBotParts(task, parts, store.groupImagesForTask(task))
        expect(message).toContain("authorized tail")
        expect(message).not.toContain("private")
        store.recordGroupInputAccess(task, message)
        expect(() => store.groupOriginalForTask(task, inputId)).toThrow()
      }
      store.transition(f.tasks(b.id)[0].id, "failed")
      store.retryGroupAttachment(group.id, "parent", b.id, 1)
      expect(JSON.stringify(store.recentTasks(true))).not.toMatch(/authorized tail|allowedInputFileIds/)
      const retry = f.tasks(b.id)[1]
      const queuedRetry = store.nextQueued([f.tasks(a.id)[0].threadId])
      expect(queuedRetry).toMatchObject({ id: retry.id, message: userText })
      expect(compileBotParts(retry, parts, store.groupImagesForTask(retry)).message).toContain("authorized tail")
      expect(f.tasks(a.id)).toHaveLength(1)
    } finally {
      draftExcerpts.releaseDocument(2, ticket)
      f.db.close()
    }
  })
  it("does not transfer a private attachment after the confirmed endpoint changed", () => {
    const { store, a, db } = fixture()
    try {
      let route = "a".repeat(64)
      store.attachmentEndpoint = () => ({ modelId: "same", capability: "vision", routeFingerprint: route })
      const draft = store.retainInputFile(a.id, report, "/private/report")
      const inputIds = [draft.botInputId!], userText = "read"
      const recipients = store.preflightAttachments({ botId: a.id, inputIds, userText })
      const parts = [{ type: "text" as const, text: userText }, { type: "attachment" as const, attachmentId: inputIds[0] }]
      const send = () => store.enqueue(parseSendBotMessage({ botId: a.id, requestId: "private-route", message: userText,
        inputFileIds: inputIds, attachmentSubmission: { parts, recipients, userText } }))
      route = "b".repeat(64)
      expect(() => send()).toThrow("重新核对")
      expect(store.recentTasks()).toHaveLength(0)
      route = "a".repeat(64)
      expect(send().origin).toMatchObject({ attachmentDelivery: { routeFingerprint: route } })
    } finally { db.close() }
  })

  it("keeps project attachments on the original main thread through preflight, preview and skill dispatch", () => {
    const { store, a, db } = fixture()
    try {
      const bind = (projectId: string) => {
        store.setProjectConfig(projectId, a.id)
        return store.ensureProjectMainThread(projectId, () => {}).mainThreadId!
      }
      const projectMainThreadId = bind("alpha"), other = bind("beta")
      const [file] = store.retainImageSelection(a.id, undefined, undefined,
        [{ attachment: report, path: join(tmpdir(), ".bot-deliveries", "a".repeat(64), "report.docx") }], projectMainThreadId)
      const inputIds = [file.botInputId!], userText = "Review"
      const parts = [{ type: "text" as const, text: userText },
        { type: "attachment" as const, attachmentId: inputIds[0] }]
      const input = parseBotAttachmentPreflight({ botId: a.id, inputIds, userText, projectMainThreadId })
      const recipients = store.preflightAttachments(input)
      expect(recipients[0].scope.mode).toBe("images")
      const message = { botId: a.id, requestId: "project-doc", message: userText, inputFileIds: inputIds,
        attachmentSubmission: { userText, parts, recipients } }
      for (const otherThread of [undefined, other]) {
        expect(() => store.preflightAttachments({ ...input, projectMainThreadId: otherThread })).toThrow("会话")
        expect(() => store.enqueue(message, { kind: "user" }, undefined, otherThread)).toThrow("会话")
        expect(() => store.desktopMessageImageInputs(a.id, message.requestId, undefined, undefined, otherThread)).toThrow()
      }
      const privateFile = store.retainInputFile(a.id, report, "/snapshot/private")
      expect(() => store.preflightAttachments({ ...input, inputIds: [privateFile.botInputId!] })).toThrow("会话")
      const task = store.enqueue(message, { kind: "user" }, undefined, projectMainThreadId)
      expect(task.threadId).toBe(projectMainThreadId)
      expect(store.desktopMessageImageInputs(a.id, message.requestId, undefined, undefined, projectMainThreadId))
        .toMatchObject([{ id: inputIds[0], projectMainThreadId }])
      const workspace = { kind: "project" as const, projectId: "alpha" }
      const skill = { name: "review", path: "/skills/review" }
      const result = store.createWork({ botId: a.id, operationId: "project-skill", goal: userText, title: userText,
        projectMainThreadId, explicitSkill: skill, workspace, inputFileIds: inputIds, attachmentSubmission: message.attachmentSubmission },
        undefined, { ...workspace, projectName: "Alpha", path: tmpdir() })
      expect(result.work.parentThreadId).toBe(projectMainThreadId)
      expect(store.preflightAttachments({ ...input, workId: result.work.id })).toMatchObject(recipients)
      expect(store.desktopMessageImageInputs(a.id, result.task.requestId, result.work.id)).toMatchObject([{ id: inputIds[0] }])
      const existing = store.enqueue({ ...message, requestId: "existing-project-skill", workId: result.work.id,
        explicitSkill: skill, skillDraftFromMain: true, skillDraftSourceThreadId: projectMainThreadId })
      expect(existing.threadId).toBe(result.work.threadId)
      expect(store.desktopMessageImageInputs(a.id, existing.requestId, result.work.id)).toMatchObject([{ id: inputIds[0] }])
      expect(() => store.enqueue({ ...message, requestId: "project-work-direct", workId: result.work.id })).toThrow("会话")
      const otherWork = store.insertBoardDraft({ requestKey: "other", projectId: "beta", title: "Other", goal: "Review" })
      expect(() => store.preflightAttachments({ ...input, workId: otherWork.id })).toThrow("当前项目")
      const parent = store.enqueue({ ...message, requestId: "main-skill", explicitSkill: skill },
        { kind: "user" }, undefined, projectMainThreadId)
      store.transition(parent.id, "running")
      store.beginInputPreparation(parent.id)
      store.recordPreparedInput(parent.id, userText + store.inputFiles(a.id, inputIds).map(botSkillAttachmentLabel).join(""))
      const dispatched = store.createWork({ botId: a.id, operationId: "dispatch", title: userText, goal: userText, inputFileIds: inputIds },
        { taskId: parent.id, callId: "dispatch", key: "skill:main-skill" }, { ...workspace, projectName: "Alpha", path: tmpdir() })
      expect(dispatched.work.parentThreadId).toBe(projectMainThreadId)
      expect(dispatched.task.origin).toMatchObject({ kind: "work", attachmentDelivery: recipients[0].scope })
    } finally { db.close() }
  })
  it("uses all ten text units even when the other selected document has a figure only", () => {
    const f = fixture()
    try {
      const { store, group, b } = f
      const chart = store.retainGroupImage(group.id, { ...report, fairText: true, content: "【图 1】",
        textSource: { firstAuthorOffset: null }, figureAnchors: [{ index: 0, start: 0, end: 5 }],
        embeddedImageCount: 1, previewImageBytes: [70] },
        join(tmpdir(), ".bot-deliveries", "a".repeat(64), "report.docx")).botInputId!
      const text = store.retainGroupImage(group.id, { filename: "text.txt", mimeType: "text/plain",
        content: "1234567END", size: 10, textSource: { firstAuthorOffset: 0 }, fairText: true,
        truncated: false, filePath: "" }, "/private/text").botInputId!
      store.attachmentTextBudget = () => 10
      const inputIds = [chart, text], targetBotIds = [b.id]
      const recipients = store.preflightAttachments({ groupId: group.id, inputIds, userText: "read",
        targetBotIds, allowTextOnly: true })
      expect(recipients[0].scope.textPlan?.partial).toBe(false)
      expect(recipients[0].fileSummaries?.[0].mode).toBe("omitted")
      const parts = [...inputIds.map(attachmentId => ({ type: "attachment" as const, attachmentId })),
        { type: "text" as const, text: "read" }]
      store.sendGroup({ ...f.request, replyToId: undefined, text: "read", inputImageIds: inputIds,
        targetBotIds, attachmentSubmission: { userText: "read", parts, recipients, allowTextOnly: true } })
      const sent = store.groupMessages(group.id).find(m => m.id === f.request.requestId)!
      expect(store.groupMessageImageInputs(group.id, sent.id)).toMatchObject([{ id: chart, cardPosition: 0 }])
      expect(sent.inputFileNames).toEqual(["report.docx", "text.txt"])
      expect(sent.inputLabelStarts).toEqual([0, "📎 report.docx".length])
      expect(store.activities().find(item => item.id === group.id)?.preview).toBe("read")
      expect(JSON.stringify(sent)).not.toContain("/private")
      expect(store.groupMessages(group.id, undefined, false).find(m => m.id === sent.id)?.inputFileNames).toBeUndefined()
      const task = f.tasks(b.id)[0]
      store.attachmentTextBudget = () => 1
      const result = compileBotParts(task, botTaskParts(task)!, store.groupImagesForTask(task))
      expect(result.message).toContain("1234567END")
      expect(result.message).not.toContain("【图 1】")
    } finally { f.db.close() }
  })

  it("keeps a sent visual in the second same-name document slot without expanding image scope", () => {
    const { db, store, a } = fixture()
    try {
      const chart = store.retainInputFile(a.id, report, "/private/chart").botInputId!
      const text = store.retainInputFile(a.id, { ...report, content: "text only",
        embeddedImageCount: undefined, previewImageBytes: undefined }, "/private/text").botInputId!
      const userText = "read"
      const parts = [text, chart].map(attachmentId => ({ type: "attachment" as const, attachmentId }))
      const recipients = store.preflightAttachments({ botId: a.id, inputIds: [text, chart], userText })
      const task = store.enqueue({ botId: a.id, requestId: "same-name", message: userText,
        inputFileIds: [chart, text], attachmentSubmission: {
          userText, parts: [...parts, { type: "text", text: userText }], recipients
        } })
      expect(store.desktopMessageImageInputs(a.id, task.requestId)).toMatchObject([{ id: chart, cardPosition: 1 }])
      expect(store.desktopMessageImageInputs(a.id, task.requestId, undefined, "document").map(file => file.id))
        .toEqual([text, chart])
    } finally { db.close() }
  })

  it("reports no authored text when a replay budget cannot fit one complete emoji", () => {
    const { store, group, a, db } = fixture()
    try {
      const file = store.retainGroupImage(group.id, {
        filename: "emoji.txt", filePath: "", mimeType: "text/plain", size: 4, content: "🙂",
        textSource: { firstAuthorOffset: 0 }, fairText: true, truncated: false
      }, "/private/snapshot")
      for (const budget of [0, 1]) {
        store.attachmentTextBudget = () => budget
        const input = { groupId: group.id, targetBotIds: [a.id], inputIds: [file.botInputId!], userText: "hello" }
        const [recipient] = store.preflightAttachments(input)
        expect(recipient.scope.textPlan).toMatchObject({ chars: budget, partial: true })
        expect(recipient.fileSummaries?.[0].textCoverage).toBe("none")
        expect(() => store.preflightAttachments({ ...input, userText: "" })).toThrow("没有可发送")
      }
    } finally { db.close() }
  })

  it("freezes different V2 excerpts for two recipients and reuses them on group retry", () => {
    const f = fixture()
    try {
      const { store, a, b, group } = f
      const add = (content: string) => store.retainGroupImage(group.id, {
        filename: "same.txt", filePath: "", mimeType: "text/plain", size: content.length, content,
        textSource: { firstAuthorOffset: 0 }, fairText: true, truncated: false
      }, "/private/snapshot").botInputId!
      const long = add("A".repeat(89_995) + "FINAL"), short = add("B".repeat(2_000))
      const parts = [{ type: "attachment" as const, attachmentId: short },
        { type: "attachment" as const, attachmentId: long }, { type: "text" as const, text: "read" }]
      store.attachmentTextBudget = endpoint => endpoint.modelId === "model-A" ? 96_000 : 6_000
      const recipients = store.preflightAttachments({ ...f.input, userText: "read", inputIds: [short, long] })
      expect(recipients.find(r => r.botId === a.id)?.scope.textPlan).toMatchObject({ chars: 92_000, partial: false })
      expect(recipients.find(r => r.botId === b.id)?.scope.textPlan).toMatchObject({ chars: 6_000, partial: true })
      expect(recipients.find(r => r.botId === b.id)?.fileSummaries?.map(file => file.textCoverage))
        .toEqual(["full", "partial"])
      const request = { ...f.request, replyToId: undefined, text: "read", inputImageIds: [long, short],
        attachmentSubmission: { userText: "read", parts, recipients } }
      const changed = structuredClone(request)
      changed.attachmentSubmission.recipients[0].scope.textPlan!.digest = "a".repeat(64)
      expect(() => store.sendGroup(changed)).toThrow("范围已变化")
      expect(store.sendGroup(request)).toBe(true)
      expect(store.sendGroup(request)).toBe(false)
      expect(store.groupMessageImageInputs(group.id, request.requestId, "document").map(f => f.id)).toEqual([short, long])
      expect(store.groupMessages(group.id).find(m => m.id === request.requestId)?.inputFileNames)
        .toEqual(["same.txt", "same.txt"])
      expect(() => store.sendGroup(changed)).toThrow("标识已被使用")
      const compile = (task: ReturnType<BotStore["getTask"]>) =>
        compileBotParts(task, botTaskParts(task)!, store.groupImagesForTask(task)).message
      const first = f.tasks(a.id)[0], second = f.tasks(b.id)[0]
      expect(compile(first)).toContain("FINAL")
      const smaller = compile(second)
      expect(smaller).toContain("B".repeat(2_000))
      expect(smaller).toContain("A".repeat(4_000))
      expect(smaller).not.toContain("A".repeat(4_001))
      expect(smaller).not.toContain("FINAL")
      store.transition(first.id, "running")
      store.attachmentTransportEvent(first.id, "attempt")
      store.attachmentTransportEvent(first.id, "confirmed")
      store.publishGroupMessage(first.id, "new-post", "NEW_ROOM_ACTIVITY")
      store.transition(first.id, "completed")
      store.transition(second.id, "running")
      store.attachmentTransportEvent(second.id, "attempt")
      store.attachmentTransportEvent(second.id, "rejected", 400)
      store.transition(second.id, "failed")
      store.attachmentTextBudget = () => 96_000
      store.retryGroupAttachment(group.id, "parent", b.id, 1)
      const retry = f.tasks(b.id)[1]
      expect(compile(retry)).toBe(smaller)
      const started = store.nextQueued([])!
      expect(started.id).toBe(retry.id)
      expect(started.message).toContain("NEW_ROOM_ACTIVITY")
      expect(started.message.endsWith(retry.message)).toBe(true)
      expect(started.message.endsWith("read")).toBe(true)
      expect(compile(first)).toContain("FINAL")
      const invalid = store.groupImagesForTask(first)
      invalid[0].attachment!.content = "forged"
      expect(() => compileBotParts(first, parts, invalid)).toThrow("版本已变化")
    } finally { f.db.close() }
  })

  it.each(["workspace", "managed", "partial", "literal"])(
    "strips exactly one D3 reference before freezing a mixed private submission (%s)", variant => {
      const { store, a, db } = fixture()
      try {
        const path = "/private/.bot-deliveries/old.txt"
        const ref = variant === "workspace" ? `Original file retained in your workspace: "${path}".`
          : `Original file retained at "${path}".`
        const prefix = ref + "\n\n"
        const body = variant === "literal" ? prefix + "Old" : variant === "partial" ? "" : "Old"
        const raw = variant === "partial" ? ref.slice(0, -5) : prefix + body
        const old = store.retainInputFile(a.id, {
          filename: "old.txt", filePath: path, content: raw, mimeType: "text/plain", size: 200,
          textSource: { firstAuthorOffset: body ? prefix.length : null }, truncated: !body
        }, "/private/unchanged")
        const fresh = store.retainInputFile(a.id, {
          filename: "fresh.txt", filePath: "fresh.txt", content: "a".repeat(87) + "END", size: 90,
          textSource: { firstAuthorOffset: 0 }, mimeType: "text/plain", fairText: true, truncated: false
        }, "/private/new")
        const inputIds = [old.botInputId!, fresh.botInputId!]
        const originals = store.inputFiles(a.id, inputIds)
        const userText = "read"
        const parts = [{ type: "text" as const, text: userText },
          ...inputIds.map(attachmentId => ({ type: "attachment" as const, attachmentId }))]
        store.attachmentTextBudget = () => body.length + 90
        const recipients = store.preflightAttachments({ botId: a.id, inputIds, userText })
        expect(recipients[0].scope.textPlan).toMatchObject({ chars: body.length + 90, partial: !body })
        const task = store.enqueue({ botId: a.id, requestId: "mixed", message: userText,
          inputFileIds: inputIds, attachmentSubmission: { userText, recipients, parts } })
        const first = compileBotParts(task, parts, originals).message
        expect(first).toContain("END")
        if (body) expect(first).toContain(body)
        expect(first.split("Original file retained").length).toBe(variant === "literal" ? 2 : 1)
        if (variant !== "literal") expect(first).not.toContain(".bot-deliveries")
        store.attachmentTextBudget = () => 96_000
        const again = store.inputFiles(a.id, inputIds)
        expect(compileBotParts(store.getTask(task.id), parts, again).message).toBe(first)
        expect(again[0].attachment!.content).toBe(raw)
        expect(again[0].blockHash).toBe(originals[0].blockHash)
      } finally { db.close() }
    })

  it("reserves the full wire question when a private mention is present", () => {
    const { store, a, c, db } = fixture()
    try {
      const userText = "@C " + "X".repeat(2_200)
      const literal = 'Original file retained at "notes.txt".'
      const content = literal + " Should stay literal"
      const file = store.retainInputFile(a.id, {
        filename: "notes.txt", filePath: "notes.txt", content, mimeType: "text/plain",
        size: content.length, textSource: { firstAuthorOffset: 0 }, fairText: true, truncated: false
      }, "/private/snapshot")
      store.attachmentTextBudget = (_endpoint, _images, chars) => userText.length + literal.length - chars
      const id = file.botInputId!
      const parts = [{ type: "text" as const, text: userText }, { type: "attachment" as const, attachmentId: id }]
      const recipients = store.preflightAttachments({ botId: a.id, inputIds: [id], userText })
      const task = store.enqueue({ botId: a.id, requestId: "mention", message: userText, inputFileIds: [id],
        mentions: [{ start: 0, end: 2, botId: c.id, label: "C" }], attachmentSubmission: { userText, recipients, parts } })
      const compiled = compileBotParts(task, parts, store.inputFiles(a.id, [id]))
      expect(compiled.message).toContain(literal)
      expect(compiled.message).not.toContain("Should")
      expect(compiled.message).not.toContain("/private/")
    } finally { db.close() }
  })

  it("normalizes mixed legacy prefixes before the main skill hands off a frozen work input", () => {
    const { store, a, db } = fixture()
    try {
      const prefix = 'Original file retained at "old.txt".\n\n'
      const old = store.retainInputFile(a.id, {
        filename: "old.txt", filePath: "old.txt", content: prefix + prefix + "ABC", size: 100,
        mimeType: "text/plain", truncated: false, textSource: { firstAuthorOffset: prefix.length }
      }, "/private/old")
      const fresh = store.retainInputFile(a.id, {
        filename: "new.txt", filePath: "new.txt", content: "NEXT-HIDDEN", size: 11, mimeType: "text/plain",
        truncated: false, fairText: true, textSource: { firstAuthorOffset: 0 }
      }, "/private/new")
      const inputIds = [old.botInputId!, fresh.botInputId!], userText = "Review"
      const parts = [{ type: "text" as const, text: userText },
        ...inputIds.map(attachmentId => ({ type: "attachment" as const, attachmentId }))]
      store.attachmentTextBudget = () => prefix.length + 7
      const recipients = store.preflightAttachments({ botId: a.id, inputIds, userText })
      const parent = store.enqueue({ botId: a.id, requestId: "mixed-skill", message: userText,
        explicitSkill: { name: "review", path: "/skills/review" }, inputFileIds: inputIds,
        attachmentSubmission: { userText, parts, recipients } })
      store.transition(parent.id, "running")
      store.beginInputPreparation(parent.id)
      const originals = store.inputFiles(a.id, inputIds)
      store.recordPreparedInput(parent.id, userText + originals.map(botSkillAttachmentLabel).join(""))
      expect(store.workInputFiles(parent.id, inputIds.slice(0, 1))[0].attachment!.content).toBe(prefix + "ABC")
      const { task } = store.createWork({ botId: a.id, operationId: "dispatch", title: "Report",
        goal: "Review", inputFileIds: inputIds }, { taskId: parent.id, callId: "dispatch", key: "skill:mixed-skill" })
      if (task.origin.kind !== "work") throw new Error("Expected a work handoff")
      const inputs = store.inputFiles(a.id, task.origin.inputFileIds!)
      expect(inputs.map(f => f.attachment!.content)).toEqual([prefix + "ABC", "NEXT"])
      const compiled = compileBotParts(task, botTaskParts(task)!, inputs).message
      expect(compiled.split(prefix)).toHaveLength(2)
      expect(compiled).not.toMatch(/HIDDEN|private\//)
    } finally { db.close() }
  })

  it.each([false, true])("keeps selected skill content out of work previews and origins (follow-up=%s)", followUp => {
    const { db, store, a } = fixture()
    try {
      const original = store.retainInputFile(a.id, {
        filename: "notes.txt", filePath: "", content: "OLD\nPRIVATE-TAIL", mimeType: "text/plain",
        selectionEntry: "bot-private", botDocumentVersion: 1, size: 16, fairText: true,
        textSource: { firstAuthorOffset: 0 }, truncated: false
      }, "/private/snapshot")
      const inputId = original.botInputId!, userText = "Review"
      const selections = [{ inputId, selection: {
        entry: "bot-private" as const, text: { start: 4, end: 16 }, figures: []
      } }]
      const parts = [{ type: "attachment" as const, attachmentId: inputId },
        { type: "text" as const, text: userText }]
      const recipients = store.preflightAttachments({ botId: a.id, inputIds: [inputId], userText, selections })
      const parent = store.enqueue({ botId: a.id, requestId: "selected", message: userText,
        explicitSkill: { name: "review", path: "/skills/review" }, inputFileIds: [inputId],
        attachmentSubmission: { userText, parts, recipients, selections } })
      store.transition(parent.id, "running")
      store.beginInputPreparation(parent.id)
      store.recordPreparedInput(parent.id, botSkillAttachmentLabel(store.inputFiles(a.id, [inputId])[0]) + userText)
      const source = { taskId: parent.id, callId: "dispatch", key: "skill:selected" }
      const create = { botId: a.id, operationId: "review", title: "Document", goal: "Review" }
      const { task, work } = followUp
        ? store.continueSkillWork(source, store.createWork(create).work.id, "Continue")
        : store.createWork(create, source)
      if (task.origin.kind !== "work") throw new Error("missing work task")
      const files = store.inputFiles(a.id, task.origin.inputFileIds!)
      const compiled = compileBotParts(task, botTaskParts(task)!, files)
      expect(compiled.message).toContain("PRIVATE-TAIL")
      expect(compiled.message).not.toMatch(/OLD|private\/snapshot/)
      expect(compiled.displayMessage).toContain("notes.txt")
      const check = () => {
        const origins = store.messageOrigins(a.id, [task.requestId], undefined, work.id)
        expect(origins[0].origin).toMatchObject({ kind: "work", attachmentLayoutVersion: 2 })
        expect(origins[0].origin).not.toHaveProperty("attachmentParts")
        expect(origins[0].origin).not.toHaveProperty("inputFileIds")
        expect(JSON.stringify([store.recentTasks(true), origins, compiled.displayMessage, task.message]))
          .not.toMatch(/PRIVATE-TAIL|OLD|private\/snapshot/)
      }
      check()
      store.transition(task.id, "running")
      store.beginInputPreparation(task.id)
      store.recordPreparedInput(task.id, compiled.message)
      expect(store.getTask(task.id).origin).toMatchObject({ allowedInputFileIds: [] })
      expect(() => store.workInputFiles(task.id, [files[0].id])).toThrow()
      store.attachmentTransportEvent(task.id, "attempt")
      check()
      store.attachmentTransportEvent(task.id, "confirmed")
      store.transition(task.id, "completed")
      check()
    } finally { db.close() }
  })

  it("keeps the original candidate private and clips skill transfer to the confirmed text", () => {
    const { store, a, db } = fixture()
    try {
      const file = store.retainInputFile(a.id, {
        filename: "notes.txt", filePath: "notes.txt", content: "HEAD-HIDDEN", mimeType: "text/plain",
        size: 11, textSource: { firstAuthorOffset: 0 }, fairText: true, truncated: false
      }, "/private/snapshot")
      const id = file.botInputId!, question = "Review"
      const parts = [{ type: "text" as const, text: question }, { type: "attachment" as const, attachmentId: id }]
      const input = { botId: a.id, inputIds: [id], userText: question }
      store.attachmentTextBudget = () => 0
      expect(() => store.preflightAttachments({ ...input, userText: "" })).toThrow("没有可发送")
      expect(store.preflightAttachments(input)[0].scope.textPlan?.chars).toBe(0)
      store.attachmentTextBudget = () => 4
      const recipients = store.preflightAttachments(input)
      const explicitSkill = { name: "review", path: "/skills/review" }
      const request = { botId: a.id, requestId: "skill-private", message: question, explicitSkill,
        inputFileIds: [id], attachmentSubmission: { userText: question, parts, recipients } }
      const parsed = parseSendBotMessage(request)
      expect(parsed.attachmentSubmission?.recipients[0].scope.textPlan).toEqual(recipients[0].scope.textPlan)
      expect(() => store.enqueue({ ...parsed, attachmentSubmission: undefined })).toThrow("新版")
      store.attachmentTextBudget = () => 20
      expect(() => store.enqueue(parsed)).toThrow("范围已变化")
      store.attachmentTextBudget = () => 4
      const parent = store.enqueue(parsed)
      store.transition(parent.id, "running")
      store.beginInputPreparation(parent.id)
      const [sourceFile] = store.inputFiles(a.id, [id])
      store.recordPreparedInput(parent.id, question + botSkillAttachmentLabel(sourceFile))
      const source = { taskId: parent.id, callId: "dispatch", key: "skill:skill-private" }
      store.attachmentTextBudget = () => 96_000
      const { task } = store.createWork({ botId: a.id, operationId: "dispatch",
        title: "Report", goal: "Review the report", inputFileIds: [id] }, source)
      if (task.origin.kind !== "work") throw new Error("Expected a work handoff")
      const inputs = store.inputFiles(a.id, task.origin.inputFileIds!)
      expect(inputs[0].attachment!.content).toBe("HEAD")
      expect(compileBotParts(task, botTaskParts(task)!, inputs).message).not.toContain("HIDDEN")
      expect(store.inputFiles(a.id, [id])[0].attachment!.content).toBe("HEAD-HIDDEN")
    } finally { db.close() }
  })

  it.each([[true, false], [true, true], [false, false], [false, true]])(
    "checks the skill work goal after preparation (ordered=%s, rewritten=%s)", async (ordered, rewritten) => {
      const { db, store, a } = fixture()
      try {
        const file = { filename: "notes.txt", filePath: "", content: "approved notes",
          mimeType: "text/plain", size: 14, truncated: false }
        const id = store.retainInputFile(a.id, file,
          join(tmpdir(), ".bot-deliveries", "a".repeat(64), file.filename)).botInputId!
        const userText = "Review"
        const recipients = store.preflightAttachments({ botId: a.id, inputIds: [id], userText })
        const parts = [{ type: "text" as const, text: userText }, { type: "attachment" as const, attachmentId: id }]
        const workspace = { kind: "directory" as const, path: tmpdir() }
        const { work, task } = store.createWork({
          botId: a.id, operationId: "skill-work", title: "Notes", goal: userText, inputFileIds: [id],
          explicitSkill: { name: "review", path: "/skills/review" }, workspace,
          attachmentSubmission: { userText, recipients, ...(ordered ? { parts } : {}) }
        }, undefined, workspace)
        expect(task.message === userText).toBe(ordered)
        const { compileBotParts } = await import("./input-images")
        const { projectSkillWorkInput } = await import("./input-files")
        const files = store.inputFiles(a.id, [id])
        const compiled = ordered ? compileBotParts(task, parts, files) : undefined
        const prepared = compiled ? compiled.prefix + compiled.message : projectSkillWorkInput(task, files)
        expect(prepared).toContain(file.content)
        store.transition(task.id, "running")
        store.beginInputPreparation(task.id)
        store.recordPreparedInput(task.id, rewritten ? userText : prepared)
        expect(store.getTask(task.id).origin).toMatchObject({ allowedInputFileIds: rewritten ? [] : [id] })
        const [owner] = store.desktopDeliveryWorks(work.threadId)
        expect(owner.id).toBe(work.id)
        expect(Boolean(owner.omitResultTitle)).toBe(rewritten)
      } finally { db.close() }
    }
  )

  it("does not remove a browser prefix or reply example from the authored question", async () => {
    const { BOT_BROWSER_PROMPT_PREFIX: browser } = await import("../../shared/user-input-transport")
    const { formatBotMessageReply } = await import("../../shared/bots/message-reply")
    const { assertBotParts } = await import("./attachment-delivery")
    const reply = { id: "prior", ordinal: 1, role: "assistant" as const, text: "source" }
    const { db, store, a } = fixture()
    try {
      const id = store.retainInputFile(a.id, report,
        join(tmpdir(), ".bot-deliveries", "c".repeat(64), "report.docx")).botInputId!
      const files = store.inputFiles(a.id, [id])
      for (const userText of [browser + "ordinary", formatBotMessageReply("example", reply)]) {
        const parts = [{ type: "text" as const, text: userText }, { type: "attachment" as const, attachmentId: id }]
        const submission = { userText, parts, recipients: [] }
        for (const text of [userText, browser + userText, formatBotMessageReply(browser + userText, reply)])
          expect(() => assertBotParts(submission, files, text)).not.toThrow()
        expect(() => assertBotParts(submission, files, "changed")).toThrow("已变化")
        expect(() => assertBotParts(submission, [], userText)).toThrow("已变化")
      }
    } finally { db.close() }
  })

  it.each([1, 2])("admits a private visual report with %i trailing literal skill examples", async count => {
    const { db, store, a } = fixture()
    try {
      const { formatSkillUseBlock, parseSkillUseBlock } = await import("../../shared/skill-use-block")
      const { compileBotParts, botV2InputIds, literalBotSkillMarker } = await import("./input-images")
      const examples = ["demo", "other"].slice(0, count).map(name =>
        formatSkillUseBlock({ name, path: name + "/SKILL.md" }).trim())
      const userText = "解释示例\n" + examples.join("\n")
      const id = store.retainInputFile(a.id, report,
        join(tmpdir(), ".bot-deliveries", "c".repeat(64), "report.docx")).botInputId!
      const recipients = store.preflightAttachments({ botId: a.id, userText, inputIds: [id] })
      const parts = [{ type: "attachment" as const, attachmentId: id }, { type: "text" as const, text: userText }]
      const task = store.enqueue({ botId: a.id, requestId: "literal-skill", inputFileIds: [id],
        message: userText, attachmentSubmission: { userText, recipients, parts } })
      const files = store.inputFiles(a.id, [id])
      const { selectedMainBotSkill } = await import("../agent/bot-skill-dispatch")
      expect(selectedMainBotSkill(task)).toBeUndefined()
      if (task.origin.kind !== "user") throw new Error("Expected a private request")
      const choice = { name: "picked", path: "picked/SKILL.md" }
      expect(selectedMainBotSkill({ ...task, origin: { ...task.origin, explicitSkill: choice } }))
        .toMatchObject(choice)
      const compiled = compileBotParts(task, parts, files)
      expect(compiled.displayMessage).toContain(userText)
      expect(parseSkillUseBlock(compiled.message)).toBeNull()
      expect(compiled.message).toContain("&lt;CMBDEVCLAW-SKILL-USE-V1>")
      const runtimeBody = literalBotSkillMarker(compiled.message)
      expect(runtimeBody).toBe(compiled.message)
      expect(botV2InputIds(task, files, runtimeBody)).toEqual([id])
      expect(botV2InputIds(task, files, compiled.message.replace("&lt;", "<"))).toEqual([])
      store.transition(task.id, "running")
      store.recordPreparedInput(task.id, runtimeBody)
      expect(store.getTask(task.id).origin).toMatchObject({ allowedInputFileIds: [id] })
    } finally { db.close() }
  })

  it("keeps the verified quote and browser envelope while removing labels only from the edit", async () => {
    const { db, store, a } = fixture()
    try {
      const { formatBotMessageReply } = await import("../../shared/bots/message-reply")
      const { BOT_BROWSER_PROMPT_PREFIX: browser } = await import("../../shared/user-input-transport")
      const { attachmentEditText, attachmentDisplayBlock } = await import("../../shared/user-attachment-display")
      const reply = { id: "prior", ordinal: 2, role: "assistant" as const, text: "previous" }
      vi.spyOn(store, "messageReply").mockReturnValue(reply)
      const id = store.retainInputFile(a.id, report,
        join(tmpdir(), ".bot-deliveries", "a".repeat(64), "report.docx")).botInputId!
      const recipients = store.preflightAttachments({ botId: a.id, userText: "请看", inputIds: [id] })
      const parts = [{ type: "attachment" as const, attachmentId: id }, { type: "text" as const, text: "请看" }]
      const message = formatBotMessageReply(browser + "请看", reply)
      const task = store.enqueue({ botId: a.id, requestId: "quoted-files", inputFileIds: [id],
        message, replyToId: reply.id, attachmentSubmission: { userText: "请看", recipients, parts } })
      const { compileBotParts } = await import("./input-images")
      const compiled = compileBotParts(task, parts, store.inputFiles(a.id, [id]))
      const visible = compiled.displayMessage
      expect(visible).toBe(formatBotMessageReply(browser + "📎 report.docx请看", reply))
      expect(attachmentEditText([attachmentDisplayBlock(visible, compiled.labelRanges)])).toBe(message)
      store.transition(task.id, "running")
      store.recordPreparedInput(task.id, compiled.prefix + compiled.message)
      store.attachmentTransportEvent(task.id, "attempt")
      store.attachmentTransportEvent(task.id, "confirmed")
      const reader = new BotStore(db, Date.now, () => new Map([[task.requestId, visible]]))
      expect(reader.inputProjections(a.id, task.threadId, [task.requestId], undefined, "reply").get(task.requestId))
        .toBe(browser + "📎 report.docx请看")
    } finally { db.close() }
  })

  it("preserves reversed files around a selected private mention without making it authored text", async () => {
    const { db, store, a, b, c } = fixture()
    try {
      for (const bot of [a, b]) {
        const ids = ["one.docx", "two.docx"].map(filename =>
          store.retainInputFile(bot.id, { ...report, filename, textSource: { firstAuthorOffset: null } },
            join(tmpdir(), ".bot-deliveries", "b".repeat(64), filename)).botInputId!)
        const userText = "@C"
        const parts = [{ type: "attachment" as const, attachmentId: ids[1] },
          { type: "text" as const, text: userText }, { type: "attachment" as const, attachmentId: ids[0] }]
        const recipients = store.preflightAttachments({ botId: bot.id, inputIds: ids, userText, allowTextOnly: true })
        const submit = () => store.enqueue({ botId: bot.id, requestId: "inline-" + bot.id,
          message: userText, inputFileIds: ids, mentions: [{ start: 0, end: 2, botId: c.id, label: "C" }],
          attachmentSubmission: { userText, recipients, parts, allowTextOnly: true } })
        if (bot.id === b.id) {
          expect(submit).toThrow("没有可发送")
          continue
        }
        const task = submit()
        const { compileBotParts } = await import("./input-images")
        const compiled = compileBotParts(task, parts, store.inputFiles(bot.id, ids))
        expect(compiled.displayMessage).toBe("📎 two.docx@C📎 one.docx")
        expect(compiled.message).not.toContain("<attachment")
      }
    } finally { db.close() }
  })

  it("budgets large Bot excerpts per audience, honors the context setting and keeps retries frozen", async () => {
    const f = fixture()
    const { store, a, b, group } = f
    const large: registry.ResolvedModelConfig = { id: "large", name: "large", model: "large",
      source: "custom", ref: "custom:large", apiKey: "fixture", baseUrl: "https://example.test",
      inputModalities: ["text", "image"], maxTokens: 200_000, maxOutputTokens: 4_000 }
    const small: registry.ResolvedModelConfig = { ...large, id: "small", name: "small", model: "small",
      ref: "custom:small", inputModalities: ["text"], maxTokens: 40_000 }
    const catalog = vi.spyOn(registry, "getModelConfigs").mockReturnValue([large, small])
    const resolve = vi.spyOn(registry, "getModelConfigByRef").mockImplementation(ref =>
      ref === small.ref ? small : large)
    const fallback = vi.spyOn(registry, "getAvailableModelConfigOrDefault").mockReturnValue(large)
    const routing = vi.spyOn(storage, "getGlobalRoutingMode").mockReturnValue("auto")
    const limit = vi.spyOn(storage, "getStoredBotContextBudget").mockReturnValue(500_000)
    const host = new LocalBotHost(store, { onAvailable: () => () => {}, acquire: () => null })
    try {
      store.update({ ...b, expectedVersion: b.version, modelRef: small.ref })
      const privateBudget = (images = 0) => host.attachmentTextBudget(a.id, undefined, undefined, images)
      expect(privateBudget()).toBe(96_000)
      expect(privateBudget(20)).toBeLessThan(privateBudget())
      const tiny = { ...small, maxTokens: 4096, maxOutputTokens: 1024 }
      resolve.mockImplementation(ref => ref === small.ref ? tiny : large)
      expect(host.attachmentTextBudget(b.id, undefined, undefined, 0)).toBe(0)
      expect(host.attachmentTextBudget(a.id, group.id, undefined, 0)).toBe(96_000)
      resolve.mockImplementation(ref => ref === small.ref ? small : large)
      expect(host.attachmentTextBudget(a.id, group.id, undefined, 0)).toBe(25_952)
      expect(host.attachmentTextBudget(a.id, group.id, undefined, 0, 30_000)).toBe(96_000)
      expect(host.attachmentTextBudget(b.id, undefined, undefined, 0, 30_000)).toBe(0)
      expect(host.attachmentTextBudget(a.id, group.id, undefined, 0, 200_000)).toBe(0)
      const notes: FileAttachment = { filename: "report.txt", size: 50 * 1024 * 1024, truncated: true,
        filePath: "", mimeType: "text/plain", content: "文".repeat(40_000), textSource: { firstAuthorOffset: 0 } }
      const short = store.retainInputFile(a.id, { ...notes, content: "文".repeat(20_000) }, "/private/short")
      const smaller = { botId: a.id, userText: "读", inputIds: [short.botInputId!] }
      await expect(host.preflightAttachments(smaller)).resolves.toHaveLength(1)
      limit.mockReturnValue(16_000)
      await expect(host.preflightAttachments(smaller)).rejects.toThrow("A 当前模型")
      limit.mockReturnValue(500_000)
      const file = store.retainGroupImage(group.id, notes, "/private/large")
      const ids = [file.botInputId!]
      const input = { groupId: group.id, userText: "读", inputIds: ids, targetBotIds: [a.id] }
      await expect(host.preflightAttachments({ ...input, targetBotIds: [a.id, b.id] })).rejects.toThrow("B 当前模型")
      const recipients = await host.preflightAttachments(input)
      const parts = [{ type: "text" as const, text: input.userText }, { type: "attachment" as const, attachmentId: ids[0] }]
      const request = { ...f.request, replyToId: undefined, targetBotIds: [a.id], inputImageIds: ids,
        text: input.userText, attachmentSubmission: { userText: input.userText, recipients, parts } }
      limit.mockReturnValue(32_000)
      expect(privateBudget()).toBe(23_552)
      expect(() => store.sendGroup(request)).toThrow("A 当前模型")
      limit.mockReturnValue(500_000)
      expect(store.sendGroup(request)).toBe(true)
      limit.mockReturnValue(32_000)
      expect(store.sendGroup(request)).toBe(false)
      store.transition(f.tasks(a.id)[0].id, "failed")
      store.retryGroupAttachment(group.id, request.requestId, a.id, 1)
      expect(f.tasks(a.id)[1].origin).toMatchObject({ attachmentDelivery: recipients[0].scope })
      const own = store.retainInputFile(a.id, notes, "/private/large")
      await expect(host.preflightAttachments({ botId: a.id, userText: "读", inputIds: [own.botInputId!] }))
        .rejects.toThrow("A 当前模型")
    } finally {
      limit.mockRestore()
      routing.mockRestore()
      fallback.mockRestore()
      resolve.mockRestore()
      catalog.mockRestore()
      await host.stop()
      f.db.close()
    }
  })

  it("uses the model window for work uploads, preview and admission, including linked and project work", async () => {
    const { store, a, group, db } = fixture()
    const model: registry.ResolvedModelConfig = { id: "long", name: "long", model: "long",
      source: "custom", ref: "custom:long", apiKey: "fixture", baseUrl: "https://example.test",
      inputModalities: ["text", "image"], maxTokens: 1_000_000, maxOutputTokens: 4_000,
      imageInputLimits: { estimatedTokensPerImage: 16_000 } }
    const resolve = vi.spyOn(registry, "getModelConfigByRef").mockReturnValue(model)
    const limit = vi.spyOn(storage, "getStoredBotContextBudget").mockReturnValue(500_000)
    const readThread = vi.spyOn(await import("../db"), "getThreadCore").mockReturnValue(null)
    const host = new LocalBotHost(store, { onAvailable: () => () => {}, acquire: () => null })
    store.attachmentEndpoint = () => ({ modelId: model.ref, capability: "vision" })
    try {
      expect(host.attachmentTextBudget(a.id, undefined, undefined, 20)).toBe(77_952)
      expect(host.attachmentTextBudget(a.id, group.id, undefined, 20)).toBe(77_952)
      const native = store.createWork({ botId: a.id, operationId: "work", title: "Task", goal: "Review" }).work
      const ref = { kind: "local_thread" as const, threadId: "linked", incarnation: { token: "native", legacyCreatedAt: 1 } }
      const linked = store.conversations.prepare({ botId: a.id, operationId: "link", conversation: ref,
        title: "Linked", goal: "Review" })
      store.conversations.bound(a.id, linked.id, ref)
      store.setProjectConfig("alpha", a.id)
      store.ensureProjectMainThread("alpha", () => {})
      const draft = store.insertBoardDraft({ requestKey: "project", projectId: "alpha", title: "Project", goal: "Review" })
      const project = new BotWorkBoardLifecycle(store).startWork({ workId: draft.id,
        expectedVersion: draft.version, operationId: "start" })
      limit.mockClear()
      expect(host.attachmentTextBudget(a.id, undefined, native.id, 45)).toBe(73_952)
      for (const work of [native, linked, project]) {
        expect(host.attachmentTextBudget(a.id, undefined, work.id, 20)).toBe(96_000)
        const file = store.retainInputFile(a.id, { ...report, fairText: true, content: "x".repeat(90_000) },
          "/private/report", work.id)
        const input = { botId: a.id, workId: work.id, inputIds: [file.botInputId!], userText: "Read" }
        const preview = await host.preflightAttachments({ ...input, displayOnly: true })
        expect(preview[0].scope.textPlan).toMatchObject({ chars: 90_000, partial: false })
        const recipients = await host.preflightAttachments(input)
        expect(recipients).toEqual(preview)
        const task = store.enqueue({ botId: a.id, workId: work.id, requestId: "read-" + work.id,
          inputFileIds: input.inputIds, message: input.userText, attachmentSubmission: {
            userText: input.userText, recipients, parts: [{ type: "attachment", attachmentId: file.botInputId! },
              { type: "text", text: input.userText }]
          } })
        expect(task.origin).toMatchObject({ attachmentDelivery: preview[0].scope })
      }
      limit.mockReturnValue(16_000)
      const fixed = store.retainInputFile(a.id, { filename: "old.txt", filePath: "", mimeType: "text/plain",
        content: "x".repeat(15_000), size: 15_000, truncated: false }, "/private/old", native.id)
      const ids = [fixed.botInputId!], userText = "Read"
      const input = { botId: a.id, workId: native.id, inputFileIds: ids,
        message: userText + buildAttachmentMessageParts([fixed]).attachmentModelBlocks }
      const recipients = await host.preflightAttachments({ ...input, inputIds: ids, userText })
      store.enqueue({ ...input, requestId: "fixed", attachmentSubmission: { userText, recipients } })
      store.enqueue({ ...input, requestId: "legacy" })
      expect(limit).not.toHaveBeenCalled()
      resolve.mockReturnValue({ ...model, maxTokens: 20_000 })
      expect(() => store.enqueue({ ...input, requestId: "smaller-model" })).toThrow("A 当前模型")
    } finally {
      readThread.mockRestore()
      limit.mockRestore()
      resolve.mockRestore()
      await host.stop()
      db.close()
    }
  })

  it("keeps a main-chat skill draft's confirmed excerpt when creating work with a larger window", () => {
    const { store, a, db } = fixture()
    try {
      const file = store.retainInputFile(a.id, { filename: "notes.txt", filePath: "", mimeType: "text/plain",
        content: "HEAD-HIDDEN", size: 11, truncated: false, textSource: { firstAuthorOffset: 0 }, fairText: true },
        "/private/notes")
      const inputIds = [file.botInputId!], userText = "Read"
      const parts = [{ type: "text" as const, text: userText }, { type: "attachment" as const, attachmentId: inputIds[0] }]
      store.attachmentTextBudget = () => 4
      const recipients = store.preflightAttachments({ botId: a.id, inputIds, userText })
      const request = { botId: a.id, operationId: "skill-create", title: "Read", goal: userText,
        inputFileIds: inputIds, explicitSkill: { name: "review", path: "/skills/review" },
        attachmentSubmission: { userText, parts, recipients } }
      store.attachmentTextBudget = () => 3
      expect(() => store.createWork(request)).toThrow("范围已变化")
      store.attachmentTextBudget = (_endpoint, _images, _chars, workId) => workId ? 96_000 : 0
      const tampered = structuredClone(request)
      tampered.attachmentSubmission.recipients[0].scope.textPlan!.digest = "0".repeat(64)
      expect(() => store.createWork(tampered)).toThrow("范围已变化")
      const { task, work } = store.createWork(request)
      expect(task.origin).toMatchObject({ attachmentDelivery: recipients[0].scope })
      const compiled = compileBotParts(task, parts, store.inputFiles(a.id, inputIds))
      expect(compiled.message).toContain("HEAD")
      expect(compiled.message).not.toContain("HIDDEN")
      expect(store.createWork(request).task.id).toBe(task.id)
      // Existing work has its own preflight and must still reject a stale main-chat plan.
      expect(() => store.enqueue({ botId: a.id, workId: work.id, requestId: "followup", message: userText,
        inputFileIds: inputIds, explicitSkill: request.explicitSkill, skillDraftFromMain: true,
        skillDraftSourceThreadId: a.threadId, attachmentSubmission: request.attachmentSubmission })).toThrow("范围已变化")
    } finally { db.close() }
  })

  it("checks the combined size of all retained, independently authorized documents before delivery", () => {
    const f = fixture()
    try {
      const add = (size: number) => f.store.retainGroupImage(f.group.id, {
        filename: "report.txt", size, truncated: true, filePath: "", mimeType: "text/plain", content: "text"
      }, "/private/large").botInputId!
      const limit = 50 * 1024 * 1024
      const inputIds = [add(limit), add(limit)]
      expect(f.store.preflightAttachments({ ...f.input, inputIds })).toHaveLength(2)
      expect(() => f.store.preflightAttachments({ ...f.input, inputIds: [...inputIds, add(1)] })).toThrow("100 MiB")
      expect(() => f.store.preflightAttachments({ ...f.input, inputIds: [add(limit + 1)] })).toThrow("50 MiB")
    } finally { f.db.close() }
  })

  it("uses the default for TXT through skill dispatch and preserves each group's route on retry", async () => {
    const f = fixture()
    const { store, a, b, c } = f
    const text: registry.ResolvedModelConfig = { id: "plain", name: "plain", model: "plain",
      source: "custom", ref: "custom:plain", apiKey: "fixture", baseUrl: "https://example.test",
      inputModalities: ["text"] }
    const vision: registry.ResolvedModelConfig = { ...text, id: "vision", model: "vision",
      ref: "custom:vision", inputModalities: ["text", "image"] }
    const catalog = vi.spyOn(registry, "getModelConfigs").mockReturnValue([text, vision])
    const fallback = vi.spyOn(registry, "getAvailableModelConfigOrDefault").mockReturnValue(text)
    const routing = vi.spyOn(storage, "getGlobalRoutingMode").mockReturnValue("auto")
    const host = new LocalBotHost(store, { onAvailable: () => () => {}, acquire: () => null })
    try {
      store.update({ ...b, expectedVersion: b.version, modelRef: vision.ref })
      store.update({ ...c, expectedVersion: c.version, modelRef: text.ref })
      const notes: FileAttachment = { filename: "notes.txt", size: 5, truncated: false, filePath: "",
        mimeType: "text/plain", content: "notes", textSource: { firstAuthorOffset: 0 } }
      const privateFile = store.retainInputFile(a.id, notes, "/private/notes.txt")
      const ids = [privateFile.botInputId!], userText = "Review"
      const recipients = await host.preflightAttachments({ botId: a.id, userText, inputIds: ids })
      expect(recipients[0].scope).toMatchObject({ modelId: text.ref, mode: "text", omittedImages: 0 })
      const parent = store.enqueue({ botId: a.id, requestId: "private", inputFileIds: ids,
        explicitSkill: { name: "review", path: "/skills/review" }, attachmentSubmission: { userText, recipients },
        message: userText + buildAttachmentMessageParts([privateFile]).attachmentModelBlocks })
      store.transition(parent.id, "running")
      store.beginInputPreparation(parent.id)
      store.recordPreparedInput(parent.id, projectTextBotAttachments(parent, store.inputFiles(a.id, ids), true))
      const delegate = () => store.createWork({ botId: a.id, operationId: "delegate", title: "Notes",
        goal: "Inspect notes", inputFileIds: ids }, { taskId: parent.id, callId: "delegate", key: "skill:private" })
      catalog.mockReturnValue([{ ...text, apiKey: "other-account" }, vision])
      expect(delegate).toThrow("冻结范围")
      catalog.mockReturnValue([text, vision])
      const { task } = delegate()
      expect(task.origin).toMatchObject({ kind: "work", attachmentDelivery: recipients[0].scope })
      store.transition(parent.id, "completed")
      const groupFile = store.retainGroupImage(f.group.id, notes, "/group/notes.txt")
      const input = { groupId: f.group.id, inputIds: [groupFile.botInputId!], userText,
        targetBotIds: [a.id, b.id, c.id] }
      const plain = await host.preflightAttachments(input)
      const models = (rows: typeof plain) => Object.fromEntries(rows.map(row => [row.botId, row.scope.modelId]))
      expect(models(plain)).toEqual({ [a.id]: text.ref, [b.id]: vision.ref, [c.id]: text.ref })
      const mixed = await host.preflightAttachments({ ...input, inputIds: [...input.inputIds, ...f.input.inputIds] })
      expect(models(mixed)).toEqual({ [a.id]: vision.ref, [b.id]: vision.ref, [c.id]: text.ref })
      const send = () => store.sendGroup({ ...f.request, replyToId: undefined, targetBotIds: input.targetBotIds,
        text: userText + buildAttachmentMessageParts([groupFile]).attachmentModelBlocks,
        inputImageIds: input.inputIds, attachmentSubmission: { userText, recipients: plain } })
      fallback.mockReturnValue(vision)
      expect(send).toThrow("发送范围")
      fallback.mockReturnValue(text)
      expect(send()).toBe(true)
      const [initial] = f.tasks(a.id)
      expect(initial.origin).toMatchObject({ attachmentDelivery: { modelId: text.ref } })
      store.transition(initial.id, "failed")
      fallback.mockReturnValue(vision)
      store.retryGroupAttachment(f.group.id, "parent", a.id, 1)
      expect(f.tasks(a.id)[1].origin).toMatchObject({ attachmentDelivery: { modelId: text.ref } })
    } finally {
      catalog.mockRestore()
      fallback.mockRestore()
      routing.mockRestore()
      await host.stop()
      f.db.close()
    }
  })

  it("persists exact user-authored attachment syntax with no file grants, including quotes and retries", () => {
    const f = fixture()
    try {
      const text = "[附件 1] " + f.request.text
      const input = { literalAttachments: true as const, text, groupId: f.group.id, requestId: "literal-markup", targetBotIds: [f.a.id] }
      expect(f.store.sendGroup(input)).toBe(true)
      expect(f.store.sendGroup(input)).toBe(false)
      const original = f.store.groupMessages(f.group.id).find(m => m.id === input.requestId)
      expect(original).toMatchObject({ text, attachmentLayoutVersion: 2 })
      expect(original?.hasInputImages).toBeUndefined()
      f.store.sendGroup({ ...input, literalAttachments: undefined, requestId: "quoted-literal", replyToId: input.requestId, text: "quoted" })
      expect(f.store.groupMessages(f.group.id).find(m => m.id === "quoted-literal")?.replyTo)
        .toMatchObject({ text: text.slice(0, 1000), attachmentLayoutVersion: 2 })
    } finally { f.db.close() }
  })

  it("preserves the group recipient's mention range after an inline file and leading whitespace", () => {
    const f = fixture()
    try {
      const userText = "@A take a look"
      const mentions = [{ botId: f.a.id, label: "A", start: 0, end: 2 }]
      const targetBotIds = [f.a.id]
      const recipients = f.store.preflightAttachments({ ...f.input, targetBotIds, mentions, userText })
      const parts = [{ type: "text" as const, text: "  " }, { type: "attachment" as const, attachmentId: f.file.botInputId! },
        { type: "text" as const, text: userText }]
      const request = { ...f.request, requestId: "mention-layout", replyToId: undefined, text: userText,
        mentions, targetBotIds, attachmentSubmission: { userText, recipients, parts } }
      expect(f.store.sendGroup(request)).toBe(true)
      expect(f.store.sendGroup(request)).toBe(false)
      const row = f.store.groupMessages(f.group.id).find(m => m.id === request.requestId)!
      expect(row.text).toBe("  📎 " + f.file.filename + userText)
      expect(row.text.slice(row.mentions![0].start, row.mentions![0].end)).toBe("@A")
      expect(privateAttachmentQuestion("quote: " + userText, userText, [{ start: 7, end: 9 }])).toBe("take a look")
      expect(privateAttachmentQuestion(userText, userText)).toBe(userText)
      const follow = "@A 请核对附件 1 全文"
      f.store.sendGroup({ groupId: f.group.id, targetBotIds, requestId: "mention-next", text: follow, mentions })
      const next = f.store.pendingConversationTasks(f.a.id, f.group.id)
        .find(t => t.origin.kind === "group" && t.origin.messageId === "mention-next")!
      expect(next.origin).toMatchObject({ kind: "group", messageId: "mention-next" })
    } finally { f.db.close() }
  })

  it("quotes the visible V2 order only after the underlying private delivery is confirmed", async () => {
    const f = fixture()
    try {
      const file = f.store.retainInputFile(f.a.id, report,
        join(tmpdir(), ".bot-deliveries", "a".repeat(64), "report.docx"))
      const ids = [file.botInputId!]
      const recipients = f.store.preflightAttachments({ botId: f.a.id, inputIds: ids, userText: "前后" })
      const parts = [{ type: "text" as const, text: "前" }, { type: "attachment" as const, attachmentId: ids[0] },
        { type: "text" as const, text: "后" }]
      const task = f.store.enqueue({ botId: f.a.id, requestId: "ordered-quote", inputFileIds: ids,
        message: "前后", attachmentSubmission: { userText: "前后", recipients, parts } })
      const readDisplay = vi.fn(() => new Map([[task.requestId, "前📎 report.docx后"]]))
      const reader = new BotStore(f.db, Date.now, readDisplay)
      const read = (purpose?: "reply") =>
        reader.inputProjections(f.a.id, task.threadId, [task.requestId], undefined, purpose).get(task.requestId)
      expect(read("reply")).toBeNull()
      expect(readDisplay).not.toHaveBeenCalled()
      f.store.transition(task.id, "running")
      const { compileBotParts } = await import("./input-images")
      const prepared = compileBotParts(task, parts, f.store.inputFiles(f.a.id, ids)).message.trim()
      f.store.recordPreparedInput(task.id, prepared)
      f.store.attachmentTransportEvent(task.id, "attempt")
      f.store.attachmentTransportEvent(task.id, "confirmed")
      expect(read()).toBe(prepared)
      expect(read("reply")).toBe("前📎 report.docx后")
    } finally { f.db.close() }
  })

  it.each([false, true])("quotes only the Hook-approved replacement when it equals the wire text (%s)", sameWire => {
    const f = fixture()
    try {
      const file = f.store.retainInputFile(f.a.id, { filename: "notes.txt", size: 12, truncated: false,
        filePath: "", mimeType: "text/plain", content: "private body", textSource: { firstAuthorOffset: 0 } },
        join(tmpdir(), ".bot-deliveries", "b".repeat(64), "notes.txt"))
      const ids = [file.botInputId!]
      const original = "original denied question"
      const replacement = sameWire ? original : "approved replacement"
      const recipients = f.store.preflightAttachments({ botId: f.a.id, inputIds: ids, userText: original })
      const parts = [{ type: "text" as const, text: original }, { type: "attachment" as const, attachmentId: ids[0] }]
      const task = f.store.enqueue({ botId: f.a.id, requestId: "rewritten-layout", inputFileIds: ids,
        message: original, attachmentSubmission: { userText: original, recipients, parts } })
      f.store.transition(task.id, "running")
      f.store.recordPreparedInput(task.id, replacement)
      f.store.attachmentTransportEvent(task.id, "attempt")
      f.store.attachmentTransportEvent(task.id, "confirmed")
      const readDisplay = vi.fn(() => new Map([[task.requestId, original + "📎 notes.txt"]]))
      const reader = new BotStore(f.db, Date.now, readDisplay)
      expect(reader.inputProjections(f.a.id, task.threadId, [task.requestId], undefined, "reply").get(task.requestId))
        .toBe(replacement)
      expect(readDisplay).not.toHaveBeenCalled()
    } finally { f.db.close() }
  })

  it("binds V2 group positions to original receipts while preserving independent recipient scopes", () => {
    const f = fixture()
    try {
      const parts = [{ type: "text" as const, text: "前" },
        { type: "attachment" as const, attachmentId: f.file.botInputId! },
        { type: "text" as const, text: "后" }]
      const request = { ...f.request, text: "前后", attachmentSubmission: {
        ...f.request.attachmentSubmission, userText: "前后", parts
      } }
      expect(f.store.sendGroup(request)).toBe(true)
      expect(f.store.sendGroup(request)).toBe(false)
      expect(() => f.store.sendGroup({ ...request, attachmentSubmission: {
        ...request.attachmentSubmission, parts: [parts[1], parts[0], parts[2]]
      } })).toThrow()
    } finally { f.db.close() }
  })
  it.each(["private", "group"])("measures a pre-existing %s draft before its first text-only receipt", async surface => {
    const f = fixture()
    const endpoint = f.store.attachmentEndpoint
    const host = new LocalBotHost(f.store, { onAvailable: () => () => {}, acquire: () => null })
    f.store.attachmentEndpoint = endpoint
    const old = { ...report, previewImageBytes: undefined }
    const group = surface === "group"
    const file = group ? f.store.retainGroupImage(f.group.id, old, "/old/report.docx")
      : f.store.retainInputFile(f.b.id, old, "/old/report.docx")
    const ids = [file.botInputId!], userText = "Review"
    const input = { ...(group ? { groupId: f.group.id, targetBotIds: [f.b.id] } : { botId: f.b.id }),
      inputIds: ids, userText }
    const measure = vi.spyOn(imageImport, "measureBotDraftImages").mockImplementation(async (ids, lookup, remember) => {
      for (const id of ids) remember(lookup(id), Array(20).fill(70))
    })
    try {
      const display = await host.preflightAttachments({ ...input, displayOnly: true })
      expect(display[0].scope.mode).toBe("text")
      expect(measure).not.toHaveBeenCalled()
      const recipients = await host.preflightAttachments(input)
      expect(recipients[0].scope.mode).toBe("text")
      expect(measure).toHaveBeenCalledOnce()
      const stored = f.store.preflightAttachmentSources(input).files[0]
      expect(stored.attachment?.previewImageBytes).toEqual(Array(20).fill(70))
      const message = userText + buildAttachmentMessageParts([file]).attachmentModelBlocks
      const submit = () => group ? f.store.sendGroup({ groupId: f.group.id, targetBotIds: [f.b.id],
        text: message, inputImageIds: ids, requestId: "old-group", attachmentSubmission: { userText, recipients } })
        : f.store.enqueue({ botId: f.b.id, requestId: "old-private", message, inputFileIds: ids,
          attachmentSubmission: { userText, recipients } })
      f.store.rememberPreviewSizes(stored, Array(20).fill(1_429_752))
      expect(submit).toThrow("24 MiB")
      f.store.rememberPreviewSizes(stored, Array(20).fill(70))
      const accepted = submit()
      f.store.rememberPreviewSizes(stored, Array(20).fill(1_429_752))
      if (group) expect(submit()).toBe(false)
      else expect(submit()).toEqual(accepted)
    } finally {
      measure.mockRestore()
      await host.stop()
      f.db.close()
    }
  })

  it("persists mixed scopes, sends no raw file to the quoted author, and retries only the failed recipient", () => {
    const f = fixture()
    try {
      expect(f.store.queryGroupAttachmentSubmission(f.group.id, "parent")).toBe("absent")
      expect(f.store.sendGroup(f.request)).toBe(true)
      expect(f.store.queryGroupAttachmentSubmission(f.group.id, "parent")).toBe("accepted")
      const [a] = f.tasks(f.a.id), [b] = f.tasks(f.b.id), [c] = f.tasks(f.c.id)
      expect(f.deliveries()).toEqual(expect.arrayContaining([
        expect.objectContaining({ botId: f.a.id, status: "pending", scope: expect.objectContaining({ mode: "images" }) }),
        expect.objectContaining({ botId: f.b.id, status: "pending", scope: expect.objectContaining({ mode: "text", omittedImages: 20 }) })]))
      expect(f.deliveries()).toHaveLength(2)
      expect(c.origin.kind).toBe("discussion")
      expect(c.message).not.toContain(f.file.botInputId)
      expect(c.message).not.toContain("销售表")
      expect(f.store.groupImagesForTask(c)).toEqual([])
      expect(() => f.store.retryGroupAttachment(f.group.id, "parent", c.botId, 1)).toThrow()
      const admitted = projectTextBotAttachments(b, f.store.groupImagesForTask(b))
      expect(admitted).toContain("销售表：42 【图 1】")
      expect(admitted).toContain("20 张图片未发送")
      expect(admitted).not.toContain(f.file.botInputId)
      expect(admitted).not.toContain("/private/snapshot")
      const inputId = f.input.inputIds[0]
      f.store.recordGroupInputAccess(a, a.message)
      expect(f.store.groupOriginalForTask(f.store.getTask(a.id), inputId).id).toBe(inputId)
      f.store.recordGroupInputAccess(b, admitted)
      expect(() => f.store.groupOriginalForTask(f.store.getTask(b.id), inputId)).toThrow("授权")
      expect(() => f.store.groupOriginalForTask(c, inputId)).toThrow("授权")
      f.store.recordGroupInputAccess(a, "hook removed the selected document")
      expect(() => f.store.groupOriginalForTask(f.store.getTask(a.id), inputId)).toThrow("授权")
      for (const task of [a, b]) {
        f.store.transition(task.id, "running")
        f.store.attachmentTransportEvent(task.id, "attempt")
        expect(f.store.inputProjections(task.botId, task.threadId, [task.requestId, task.id, "unrelated"]))
          .toEqual(new Map([[task.requestId, null]]))
      }
      f.store.attachmentTransportEvent(a.id, "confirmed")
      f.store.transition(a.id, "completed")
      f.store.attachmentTransportEvent(b.id, "rejected", 400)
      f.store.transition(b.id, "failed")
      expect(f.deliveries().find(item => item.botId === a.botId)?.status).toBe("succeeded")
      expect(f.deliveries().find(item => item.botId === b.botId)?.status).toBe("failed")
      expect(() => f.store.retryGroupAttachment(f.group.id, "parent", a.botId, 1)).toThrow()
      f.store.retryGroupAttachment(f.group.id, "parent", b.botId, 1)
      expect(() => f.store.retryGroupAttachment(f.group.id, "parent", b.botId, 1)).toThrow()
      const retry = f.tasks(b.botId)[1]
      expect(f.store.groupImagesForTask(retry).map(file => file.id)).toEqual(f.input.inputIds)
      f.store.transition(retry.id, "running")
      f.store.attachmentTransportEvent(retry.id, "attempt")
      f.store.attachmentTransportEvent(retry.id, "confirmed")
      f.store.transition(retry.id, "completed")
      const restored = new BotStore(f.db)
      restored.recover()
      expect(restored.sendGroup(f.request)).toBe(false)
      expect(restored.groupMessages(f.group.id).find(item => item.id === "parent")?.attachmentDeliveries)
        .toEqual(expect.arrayContaining([expect.objectContaining({ botId: b.botId, status: "succeeded", attempt: 2 })]))
      expect(restored.inputProjections(b.botId, b.threadId, [b.requestId, retry.requestId]))
        .toEqual(new Map([[b.requestId, null]]))
      expect(restored.inputProjections(a.botId, a.threadId, [a.requestId])).toEqual(new Map())
      expect(f.tasks(a.botId)).toHaveLength(1)
      expect(f.tasks(c.botId)).toHaveLength(1)
      expect(f.store.groupMessageImageInputs(f.group.id, "parent")).toHaveLength(1)
    } finally { f.db.close() }
  })

  it.each([408, 500, undefined])("preserves uncertainty across restart after an unconfirmed attempt (%s)", status => {
    const f = fixture()
    try {
      f.store.sendGroup(f.request)
      const [task] = f.tasks(f.b.id)
      f.store.transition(task.id, "running")
      f.store.attachmentTransportEvent(task.id, "attempt")
      expect(() => f.store.attachmentTransportEvent(task.id, "attempt")).toThrow("停止重复发送")
      if (status) f.store.attachmentTransportEvent(task.id, "rejected", status)
      new BotStore(f.db).recover()
      expect(f.deliveries().find(item => item.botId === f.b.id)?.status).toBe("unknown")
      expect(() => f.store.retryGroupAttachment(f.group.id, "parent", f.b.id, 1)).toThrow()
      expect(f.store.sendGroup(f.request)).toBe(false)
      expect(f.tasks(f.b.id)).toHaveLength(1)
    } finally { f.db.close() }
  })

  it("validates active participants, scope identity, detached receipts and standalone mentions", () => {
    const f = fixture()
    try {
      const { request, store } = f
      const legacy = store.retainGroupImage(f.group.id, { ...report, filePath: "shared/report.docx" }, "/already-public")
      expect(() => store.preflightAttachments({ ...f.input, inputIds: [legacy.botInputId!] })).toThrow("群共享原件")
      expect(() => store.sendGroup({ ...request, inputImageIds: [legacy.botInputId!] })).toThrow("群共享原件")
      const recipients = request.attachmentSubmission.recipients.filter(r => r.botId !== f.a.id)
      expect(() => store.sendGroup({ ...request, attachmentSubmission: { userText: "", recipients } })).toThrow("收件人")
      expect(f.deliveries()).toEqual([])
      expect(() => store.sendGroup({ ...request, text: request.text + "\n\n<attachment path=\"unheld\"/>" })).toThrow("保留版本")
      const pure = store.retainGroupImage(f.group.id, { ...report, textSource: { firstAuthorOffset: null } }, "/pure")
      const input = parseBotAttachmentPreflight({ ...f.input, userText: "@B", targetBotIds: [f.b.id],
        mentions: [{ start: 0, end: 2, label: "B", botId: f.b.id }], inputIds: [pure.botInputId], allowTextOnly: true })
      expect(() => store.preflightAttachments(input)).toThrow("没有可发送")
      expect(() => store.preflightAttachments({ ...input, targetBotIds: ["missing"] })).toThrow("群成员")
      store.sendGroup(request)
      const [task] = f.tasks(f.b.id)
      store.transition(task.id, "failed")
      store.saveGroup({ ...f.group, memberIds: [f.a.id, f.c.id] }, f.group)
      expect(() => store.retryGroupAttachment(f.group.id, "parent", f.b.id, 1)).toThrow("原收件人")
      expect(() => store.groupImagesForTask(task)).toThrow("授权")
      store.saveGroup({ ...f.group, memberIds: [f.a.id, f.b.id, f.c.id] }, store.getGroup(f.group.id))
      expect(() => store.retryGroupAttachment(f.group.id, "parent", f.b.id, 1)).toThrow("原收件人")
      expect(() => store.groupImagesForTask(task)).toThrow("授权")
    } finally { f.db.close() }
  })

  it.each([
    ["vision", "confirmed"], ["text", "confirmed"], ["text", "not-attempted"],
    ["text", "unknown"], ["text", "rejected"]
  ] as const)("projects the %s skill worker's %s receipt on the original submission", (mode, outcome) => {
    let now = 1000
    const directory = mkdtempSync(join(tmpdir(), "skill-attachment-receipt-"))
    const path = join(directory, "bot.sqlite")
    const f = fixture(() => ++now, path)
    let connection = f.db
    try {
      const store = f.store, bot = mode === "vision" ? f.a : f.b
      const file = store.retainInputFile(bot.id, report, "/private/report.docx")
      const ids = [file.botInputId!], question = "Inspect the table."
      const recipients = store.preflightAttachments({ botId: bot.id, inputIds: ids, userText: question })
      const message = question + buildAttachmentMessageParts([file]).attachmentModelBlocks
      const explicitSkill = { name: "review", path: "/skills/review" }
      const attachmentSubmission = { userText: question, recipients }
      const parent = store.enqueue({ botId: bot.id, requestId: "skill-request", message, explicitSkill,
        attachmentSubmission, inputFileIds: ids })
      store.transition(parent.id, "running")
      store.beginInputPreparation(parent.id)
      const projected = projectTextBotAttachments(parent, store.inputFiles(bot.id, ids), true)
      expect(projected).toContain(question)
      expect(projected).not.toContain("销售表")
      expect(() => store.recordPreparedInput(parent.id, question)).toThrow("冻结附件")
      store.recordPreparedInput(parent.id, projected)
      expect(() => store.attachmentTransportEvent(parent.id, "attempt")).toThrow("技能路由")
      const assigned = mode === "vision" ? ids : []
      const source = { taskId: parent.id, callId: "dispatch", key: "skill:skill-request" }
      const input = { botId: bot.id, operationId: "dispatch", title: "Report", goal: "Review the report", inputFileIds: assigned }
      const selector = store.attachmentEndpoint!
      store.attachmentEndpoint = () => ({ modelId: "changed", capability: "vision" })
      expect(() => store.createWork(input, source)).toThrow("冻结范围")
      store.attachmentEndpoint = selector
      const { task } = store.createWork(input, source)
      expect(task.origin).toMatchObject({ kind: "work", sourceTaskId: parent.id, attachmentDelivery: recipients[0].scope })
      expect(task.message).toContain(question)
      expect(task.message).toContain("销售表")
      if (mode === "text") {
        expect(task.origin).not.toHaveProperty("inputFileIds")
        expect(task.message).toContain("20 张图片未发送")
        expect(task.message).not.toContain("/private")
      }
      store.transition(parent.id, "completed")
      const check = { requestId: parent.requestId, messageHash: createHash("sha256")
        .update(canonicalBotMessageInput(message, undefined, ids, explicitSkill, attachmentSubmission)).digest("hex") }
      expect(store.requestReceipts(bot.id, [check])[0].state).toBe("admitting")
      const visibleStatus = (reader: BotStore) =>
        reader.messageOrigins(bot.id, [parent.requestId])[0]?.attachmentDeliveryStatus
      expect(visibleStatus(store)).toBe("pending")
      store.transition(task.id, "running")
      if (outcome !== "not-attempted") {
        store.attachmentTransportEvent(task.id, "attempt")
        expect(visibleStatus(store)).toBe("pending")
      }
      if (outcome === "confirmed") store.attachmentTransportEvent(task.id, "confirmed")
      if (outcome === "rejected") store.attachmentTransportEvent(task.id, "rejected", 400)
      store.transition(task.id, outcome === "confirmed" ? "completed" : "failed")
      if (outcome === "confirmed")
        expect(store.getTask(task.id).origin).toMatchObject({ attachmentDeliveryConfirmed: true })
      expect(store.getTask(parent.id).attachmentDeliveryStatus).toBe(outcome)
      expect(visibleStatus(store)).toBe(outcome)
      connection.close()
      connection = new NativeSqliteAdapter(new DatabaseSync(path))
      const reopened = new BotStore(connection, () => ++now)
      expect(visibleStatus(reopened)).toBe(outcome)
      const receipt = outcome === "confirmed" ? "accepted" : outcome === "unknown" ? "unknown" : "rejected"
      expect(reopened.requestReceipts(bot.id, [check])[0].state).toBe(receipt)
      now += 32 * 86400000
      // Fill the 100-task recent window in one transaction before exercising the real archiver.
      connection.run(`WITH RECURSIVE later(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM later WHERE i<100)
        INSERT INTO bot_tasks(id,bot_id,thread_id,request_id,message,state,created_at,updated_at)
        SELECT 'later-'||i,?,?,'later-'||i,'Later','completed',?,? FROM later`,
        [bot.id, bot.threadId, now, now])
      reopened.pruneTaskHistory()
      expect(connection.exec("SELECT count(*) FROM bot_exchange_archive WHERE id=?", [parent.id])[0].values[0][0]).toBe(1)
      expect(visibleStatus(reopened)).toBe(outcome)
      expect(reopened.requestReceipts(bot.id, [check])[0].state).toBe(receipt)
    } finally {
      connection.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("checks ordered, original-free work excerpts through preflight, replay, hook admission and zero-image projection", () => {
    const f = fixture()
    try {
      const { store, b } = f
      const { work } = store.createWork({ botId: b.id, operationId: "linked-work", title: "Linked", goal: "Read saved draft" })
      const picture = store.retainInputFile(b.id, { ...report, filename: "new.png", mimeType: "image/png",
        content: "", embeddedImageCount: undefined }, "/private/new.png", work.id)
      const note: FileAttachment = { filename: "legacy.txt", mimeType: "text/plain", filePath: "/unavailable/old.txt",
        size: 6000, truncated: true, originalUnavailable: true, content: "only saved excerpt\n</attachment>",
        textSource: { firstAuthorOffset: 0 } }
      const files = [note, picture], inputIds = [picture.botInputId!]
      const draft = { botId: b.id, workId: work.id, inputIds, userText: "", ...botDraftExcerpts(files) }
      const parsed = (value: unknown) => store.preflightAttachments(parseBotAttachmentPreflight(value))
      expect(() => parsed(draft)).toThrow("确认")
      const allowed = { ...draft, allowTextOnly: true }
      const recipients = parsed(allowed)
      expect(recipients[0].fileSummaries).toEqual([
        expect.objectContaining({ position: 1, mode: "text", filename: note.filename, excerptOnly: true }),
        expect.objectContaining({ position: 2, mode: "omitted", filename: picture.filename })])
      const excerpt = draft.excerpts![0]
      for (const forbidden of [{ filePath: "/guessed" }, { botInputId: inputIds[0] }, { textSource: { firstAuthorOffset: 0 } }])
        expect(() => parsed({ ...allowed, excerpts: [{ ...excerpt, ...forbidden }] })).toThrow("摘要")
      for (const changed of [{ content: "  " }, { filename: "old.docx", mimeType: "application/docx" }])
        expect(() => parsed({ ...allowed, excerpts: [{ ...excerpt, ...changed }] })).toThrow("没有可发送")
      expect(() => parsed({ ...allowed, excerpts: [{ ...excerpt, position: 9 }] })).toThrow("位置")
      const submission = { ...botDraftExcerpts(files), userText: "", allowTextOnly: true, recipients }
      const message = buildAttachmentMessageParts(files, true).attachmentModelBlocks.trim()
      const request = parseSendBotMessage({ botId: b.id, workId: work.id, inputFileIds: inputIds,
        requestId: "inline-excerpt", message, attachmentSubmission: submission })
      expect(() => store.enqueue({ ...request, message: message.replace(note.content, "edited") })).toThrow()
      expect(() => store.enqueue({ ...request, attachmentSubmission: { ...submission, excerpts: [{ ...excerpt, position: 2 }] } })).toThrow()
      const task = store.enqueue(request)
      expect(store.enqueue(request).id).toBe(task.id)
      expect(store.desktopMessageImageInputs(b.id, request.requestId, work.id, "document").map(f => f.id))
        .toEqual(["excerpt-1", ...inputIds])
      const projection = projectTextBotAttachments(task, store.inputFiles(b.id, inputIds))
      expect(projection).toContain(note.content)
      expect(projection).toContain("1 张图片未发送")
      expect(projection).not.toContain(note.filePath)
      expect(projection).not.toContain(inputIds[0])
      store.recordPreparedInput(task.id, projection)
      expect(store.getTask(task.id).origin).toMatchObject({ inputFileIds: inputIds, allowedInputFileIds: [] })
      expect(() => store.recordPreparedInput(task.id, projection.replace(note.content, "edited"))).toThrow("已确认的附件摘要")
      expect(() => store.recordPreparedInput(task.id, projection + projection)).toThrow("已确认的附件摘要")
      expect(() => store.enqueue({ ...request, requestId: "undeclared", message: buildAttachmentMessageParts([note], true).attachmentModelBlocks + message })).toThrow("已确认的附件摘要")
      expect(() => store.workInputFiles(task.id, inputIds)).toThrow()
    } finally { f.db.close() }
  })

  it("preserves literal XML and caption-like prose in a mixed text delivery", () => {
    const f = fixture()
    try {
      const literal = "【图 1】\n</attachment>\n<attachment media=\"image\" slot=\"0\" />"
      const txt = f.store.retainInputFile(f.b.id, { ...report, content: literal, filename: "sample.txt",
        embeddedImageCount: undefined, mimeType: "text/plain" }, "/held.txt")
      const visual = f.store.retainInputFile(f.b.id, report, "/held.docx")
      const files = [txt, visual], ids = files.map(file => file.botInputId!)
      const recipients = f.store.preflightAttachments({ botId: f.b.id, inputIds: ids, userText: "" })
      const task = f.store.enqueue({ botId: f.b.id, requestId: "literal", inputFileIds: ids,
        message: buildAttachmentMessageParts(files).attachmentModelBlocks.trim(), attachmentSubmission: { userText: "", recipients } })
      expect(f.store.desktopMessageImageInputs(f.b.id, task.requestId, undefined, "document").map(f => f.id)).toEqual(ids)
      expect(f.store.desktopMessageImageInputs(f.b.id, task.requestId).map(f => f.id)).toEqual([visual.botInputId])
      expect(f.store.desktopMessageImageInputs(f.b.id, task.requestId)[0]).not.toHaveProperty("cardPosition")
      expect(projectTextBotAttachments(task, f.store.inputFiles(f.b.id, ids))).toContain(literal)
    } finally { f.db.close() }
  })

  it.each(["cancelled", "interrupted"] as const)(
    "keeps a confirmed %s attachment out of the next turn's stopped-task preview", state => {
      const { store, b, db } = fixture()
      try {
        const file = store.retainInputFile(b.id, report, "/private/report.docx")
        const ids = [file.botInputId!]
        const message = buildAttachmentMessageParts([file]).attachmentModelBlocks.trim()
        const recipients = store.preflightAttachments({ botId: b.id, inputIds: ids, userText: "" })
        const task = store.enqueue({ botId: b.id, requestId: "confirmed", inputFileIds: ids,
          message, attachmentSubmission: { userText: "", recipients } })
        store.transition(task.id, "running")
        store.recordPreparedInput(task.id, message)
        store.attachmentTransportEvent(task.id, "attempt")
        store.attachmentTransportEvent(task.id, "confirmed")
        store.transition(task.id, state)
        const next = store.enqueue({ botId: b.id, requestId: "followup", message: "hello" })
        expect(store.stoppedTaskContext(next.id)).toEqual([
          { taskId: task.id, state, source: "user", messagePreview: "" }
        ])
      } finally { db.close() }
    }
  )

  it.each(["unknown", "stopped-unsent", "stopped-unconfirmed", "rejected"] as const)(
    "separates private outbox ownership from the transport receipt after %s", outcome => {
    const f = fixture()
    try {
      const file = f.store.retainInputFile(f.b.id, report, "/private/report.docx")
      const ids = [file.botInputId!], message = buildAttachmentMessageParts([file]).attachmentModelBlocks.trim()
      const recipients = f.store.preflightAttachments({ botId: f.b.id, inputIds: ids, userText: "" })
      const attachmentSubmission = { userText: "", recipients }
      const request = { botId: f.b.id, requestId: "private", inputFileIds: ids, message, attachmentSubmission }
      const task = f.store.enqueue(request)
      const check = { requestId: task.requestId, messageHash: createHash("sha256")
        .update(canonicalBotMessageInput(message, undefined, ids, undefined, attachmentSubmission)).digest("hex") }
      f.store.transition(task.id, "running")
      f.store.recordPreparedInput(task.id, message)
      if (outcome !== "stopped-unsent") f.store.attachmentTransportEvent(task.id, "attempt")
      expect(f.store.requestReceipts(f.b.id, [check])[0].state).toBe("admitting")
      if (outcome === "rejected") f.store.attachmentTransportEvent(task.id, "rejected", 400)
      f.store.transition(task.id, outcome === "unknown" ? "outcome_unknown" : "cancelled")
      expect(f.store.getTask(task.id).attachmentDeliveryStatus).toBe(outcome)
      expect(f.store.requestReceipts(f.b.id, [check])[0].state)
        .toBe(outcome.startsWith("stopped-") ? "accepted" : outcome)
      expect(f.store.requestReceipts(f.a.id, [check])[0].state).toBe("conflict")
      if (outcome !== "unknown") {
        const next = f.store.enqueue({ botId: f.b.id, requestId: "next", message: "hello" })
        expect(f.store.stoppedTaskContext(next.id)).toEqual([
          { taskId: task.id, state: "cancelled", source: "user", messagePreview: "" }
        ])
      }
      expect(f.store.desktopMessageImageInputs(f.b.id, task.requestId)).toHaveLength(1)
      expect(f.store.enqueue(request).id).toBe(task.id)
      expect(() => f.store.enqueue({ ...request, attachmentSubmission: { ...attachmentSubmission,
        recipients: [{ botId: f.b.id, scope: { ...recipients[0].scope, mode: "images" } }] } })).toThrow("另一条")
    } finally { f.db.close() }
  })
})

it("checks V1 private and group text after deduplication using the actual recipients", () => {
  const { store, db, a, b, group } = fixture()
  try {
    const notes = { filename: "notes.txt", filePath: "", mimeType: "text/plain", truncated: false,
      content: "x".repeat(1024), size: 1024, textSource: { firstAuthorOffset: 0 } }
    const own = store.retainInputFile(a.id, notes, "/private/notes.txt")
    const shared = store.retainGroupImage(group.id, notes, "/private/snapshot-notes.txt")
    const send = () => store.enqueue({ botId: a.id, requestId: "private-legacy", inputFileIds: [own.botInputId!],
      message: "read" + buildAttachmentMessageParts([own]).attachmentModelBlocks })
    const broadcast = (targetBotIds: string[]) => store.sendGroup({ groupId: group.id, requestId: "legacy-group",
      inputImageIds: [shared.botInputId!], targetBotIds,
      text: "read" + buildAttachmentMessageParts([shared]).attachmentModelBlocks })
    store.attachmentTextBudget = () => 5
    expect(send).toThrow("A 当前模型")
    store.attachmentTextBudget = (endpoint, _images, chars) =>
      endpoint.modelId === "model-A" && chars === 4 ? 1024 : 5
    expect(() => broadcast([a.id, b.id])).toThrow("B 当前模型")
    const first = send()
    expect(broadcast([a.id])).toBe(true)
    store.attachmentTextBudget = () => 0
    expect(send().id).toBe(first.id)
    expect(broadcast([a.id])).toBe(false)
  } finally {
    db.close()
  }
})

describe("information-only cards", () => {
  const opaque: FileAttachment = { filename: "sample.pdf", mimeType: "application/octet-stream",
    size: 156, content: "", filePath: "", truncated: false, fileInfoOnly: true,
    textSource: { firstAuthorOffset: null } }

  it.each([true, false])("never grants private original access (ordered=%s)", async ordered => {
    const { db, store, a } = fixture()
    try {
      const { compileBotParts } = await import("./input-images")
      const path = join(tmpdir(), ".bot-deliveries", "d".repeat(64), "sample.pdf")
      const file = store.retainInputFile(a.id, opaque, path)
      const id = file.botInputId!
      const input = { botId: a.id, inputIds: [id] }
      expect(() => store.preflightAttachments({ ...input, userText: "" })).toThrow(/输入问题/)
      const userText = "which file?"
      const recipients = store.preflightAttachments({ ...input, userText })
      expect(recipients[0].fileSummaries?.[0].mode).toBe("info")
      const parts = [{ type: "attachment" as const, attachmentId: id }, { type: "text" as const, text: userText }]
      const message = userText + (ordered ? "" : buildAttachmentMessageParts([file]).attachmentModelBlocks)
      const task = store.enqueue({ botId: a.id, requestId: "opaque", inputFileIds: [id],
        message, attachmentSubmission: { userText, recipients, ...(ordered ? { parts } : {}) } })
      const files = store.inputFiles(a.id, [id])
      const compiled = compileBotParts(task, parts, files)
      const actual = ordered ? compiled.message : projectTextBotAttachments(task, files)
      expect(actual).toContain("156 字节")
      expect(actual).not.toContain(path)
      expect(compiled.toolReferences.resolve("document-1")).not.toBe(id)
      store.transition(task.id, "running")
      store.recordPreparedInput(task.id, actual)
      expect(store.getTask(task.id).origin).toMatchObject({ allowedInputFileIds: [] })
      expect(store.acceptedDesktopInputFile(task.id, id)).toBeUndefined()
      expect(store.acceptedDesktopInputFile(task.id, path)).toBeUndefined()
      expect(() => store.workInputFiles(task.id, [id])).toThrow()
    } finally { db.close() }
  })

  const paged = { ...report, filename: "sample.pdf", mimeType: "application/pdf",
    content: "Published page 【图 1】", embeddedImageCount: 1, embeddedImageSources: [0], previewImageBytes: [120] }
  it.each([true, false])("only authorizes internal figures for paged files (visual=%s)", async visual => {
    const { db, store, a } = fixture()
    try {
      const { compileBotParts } = await import("./input-images")
      const path = join(tmpdir(), ".bot-deliveries", "a".repeat(64), "sample.pdf")
      const document = visual ? paged : { ...paged, embeddedImageCount: undefined, embeddedImageSources: undefined, previewImageBytes: undefined }
      const id = store.retainInputFile(a.id, document, path).botInputId!
      const userText = "compare"
      const recipients = store.preflightAttachments({ botId: a.id, inputIds: [id], userText })
      const parts = [{ type: "attachment" as const, attachmentId: id }, { type: "text" as const, text: userText }]
      const task = store.enqueue({ botId: a.id, requestId: "paged", inputFileIds: [id],
        message: userText, attachmentSubmission: { userText, recipients, parts } })
      const compiled = compileBotParts(task, parts, store.inputFiles(a.id, [id]))
      expect(compiled.message).toContain("Published page")
      expect(compiled.message).not.toContain(path)
      expect(compiled.toolReferences.resolve("document-1")).not.toBe(id)
      store.transition(task.id, "running")
      store.recordPreparedInput(task.id, compiled.message)
      expect(store.getTask(task.id).origin).toMatchObject({ allowedInputFileIds: visual ? [id] : [] })
      for (const reference of [id, path]) expect(store.acceptedDesktopInputFile(task.id, reference)).toBeUndefined()
      expect(() => store.workInputFiles(task.id, [id])).toThrow()
    } finally { db.close() }
  })

  it.each([[opaque, false], [paged, false], [paged, true]] as const)(
    "uses only excerpts for a text skill for %j (ordered=%s)", (source, ordered) => {
    const { db, store, b: a } = fixture()
    try {
      const privateFile = store.retainInputFile(a.id, source,
        join(tmpdir(), ".bot-deliveries", "e".repeat(64), "opaque.pdf"))
      const ids = [privateFile.botInputId!], userText = "Review"
      const recipients = store.preflightAttachments({ botId: a.id, userText, inputIds: ids })
      const parts = [{ type: "text" as const, text: userText }, { type: "attachment" as const, attachmentId: ids[0] }]
      const parent = store.enqueue({ botId: a.id, requestId: "private", inputFileIds: ids,
        explicitSkill: { name: "review", path: "/skills/review" },
        attachmentSubmission: { userText, recipients, ...(ordered ? { parts } : {}) },
        message: ordered ? userText : userText + buildAttachmentMessageParts([privateFile]).attachmentModelBlocks })
      store.transition(parent.id, "running")
      store.beginInputPreparation(parent.id)
      const inputs = store.inputFiles(a.id, ids)
      const body = ordered ? userText + botSkillAttachmentLabel(inputs[0]) : projectTextBotAttachments(parent, inputs, true)
      expect(body).toContain("sample.pdf")
      store.recordPreparedInput(parent.id, body)
      expect(store.getTask(parent.id).origin).toMatchObject({ allowedInputFileIds: [] })
      expect(() => store.workInputFiles(parent.id, ids)).toThrow()
      const { task } = store.createWork({ botId: a.id, operationId: "delegate", title: "Notes",
        goal: "Inspect notes", inputFileIds: [] }, { taskId: parent.id, callId: "delegate", key: "skill:private" })
      if (task.origin.kind !== "work") throw new Error("missing worker")
      const inputsForWork = store.inputFiles(a.id, task.origin.inputFileIds ?? [])
      const delivered = ordered ? compileBotParts(task, botTaskParts(task)!, inputsForWork).message : task.message
      expect(delivered).toContain(source.fileInfoOnly ? "156 字节" : "Published page")
      if (!source.fileInfoOnly) expect(delivered).toContain("图片未发送")
      if (ordered) {
        expect(task.message).not.toContain("Published page")
        store.transition(task.id, "running")
        store.recordPreparedInput(task.id, delivered)
        expect(store.getTask(task.id).origin).toMatchObject({ allowedInputFileIds: [] })
        expect(store.acceptedDesktopInputFile(task.id, inputsForWork[0].id)).toBeUndefined()
      } else expect(task.origin).not.toHaveProperty("inputFileIds")
      expect(task.message).not.toContain(".bot-deliveries")
    } finally { db.close() }
  })

  it("keeps the legacy grant for the same name and MIME but denies the new card for every recipient", () => {
    const f = fixture()
    try {
      const legacy = { ...opaque, fileInfoOnly: undefined }
      const files = [opaque, legacy, paged].map((file, i) => f.store.retainGroupImage(f.group.id, file, "/private/" + i))
      const inputIds = files.map(file => file.botInputId!)
      const userText = "compare"
      const recipients = f.store.preflightAttachments({ ...f.input, inputIds, userText })
      const text = userText + buildAttachmentMessageParts(files).attachmentModelBlocks
      expect(f.store.sendGroup({ ...f.request, text, inputImageIds: inputIds, attachmentSubmission: { userText, recipients } })).toBe(true)
      for (const bot of [f.a, f.b]) {
        const [task] = f.tasks(bot.id)
        const body = projectTextBotAttachments(task, f.store.groupImagesForTask(task))
        f.store.recordGroupInputAccess(task, body)
        const current = f.store.getTask(task.id)
        expect(() => f.store.groupOriginalForTask(current, inputIds[0])).toThrow()
        expect(f.store.groupOriginalForTask(current, inputIds[1]).id).toBe(inputIds[1])
        expect(() => f.store.groupOriginalForTask(current, inputIds[2])).toThrow()
      }
      expect(f.store.groupImagesForTask(f.tasks(f.c.id)[0])).toEqual([])
    } finally { f.db.close() }
  })
})
