import { BotClientRegistry } from "../../../shared/bots/client-registry"
import { useAttachmentConfirmation } from "./attachment-confirmation"
import { createHash, webcrypto } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { NativeSqliteAdapter } from "../../../main/db/native-sqlite-adapter"
import { BotStore } from "../../../main/bots/store"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BotDraftSender, queueBotChatDraft } from "./bot-draft-sender"
import { getQueuedBotMessageInput, getQueuedModelContent } from "./queued-message-content"
import { canonicalBotMessageInput } from "../../../shared/bots/message-mentions"
import {
  BOT_REQUEST_RECEIPT_RETENTION_MS,
  type BotClient,
  type BotMessageMention,
  type BotRequestReceipt,
  type BotTask
} from "../../../shared/bots/contracts"
import type { QueuedMessage } from "../types"
import { formatSkillUseBlock } from "../../../shared/skill-use-block"

afterEach(() => vi.unstubAllGlobals())

describe("new-chat queue ownership", () => {
  function queue(error: string | null = null) {
    vi.stubGlobal("crypto", webcrypto)
    let queued: QueuedMessage | undefined
    return {
      get: () => queued,
      addQueuedMessage: vi.fn<Parameters<typeof queueBotChatDraft>[0]["addQueuedMessage"]>(
        (draft, persist) => {
          queued = draft
          persist?.(error)
        }
      ),
      deleteQueuedMessage: vi.fn<Parameters<typeof queueBotChatDraft>[0]["deleteQueuedMessage"]>(
        () => {
          queued = undefined
        }
      )
    }
  }
  it("persists only the new text and retained attachment without reading or clearing the target draft", () => {
    const q = queue()
    const attachment = {
      filename: "核验.csv",
      filePath: "shared/a/核验.csv",
      content: "amount\n43",
      mimeType: "text/csv",
      size: 9,
      truncated: false
    }
    const draft = queueBotChatDraft(q, " 核对附件 ", [attachment])
    expect(q.get()).toBe(draft)
    expect(draft.text).toBe("核对附件")
    expect(getQueuedModelContent(draft, "bot")).toContain('path="shared/a/核验.csv"')
    expect(getQueuedModelContent(draft, "bot")).toContain("amount\n43")
    expect(draft.botReplyTo).toBeUndefined()
    expect(q.deleteQueuedMessage).not.toHaveBeenCalled()
  })
  it("rolls back the newly queued item when persistence fails", () => {
    const q = queue("storage full")
    expect(() => queueBotChatDraft(q, "只发送本条", [])).toThrow("storage full")
    expect(q.get()).toBeUndefined()
    expect(q.deleteQueuedMessage).toHaveBeenCalledExactlyOnceWith(expect.any(String))
  })
  it.each(["", " ", "x".repeat(64_001), "bad\0input"])(
    "rejects invalid new content before persisting: %#",
    (text) => {
      const q = queue()
      expect(() => queueBotChatDraft(q, text, [])).toThrow("超出发送限制")
      expect(q.addQueuedMessage).not.toHaveBeenCalled()
    }
  )
})

function fixture() {
  vi.stubGlobal("crypto", webcrypto)
  const date = new Date(1000)
  let draft: QueuedMessage | undefined = {
    id: "request-1",
    text: "请核对附件",
    attachmentModelBlocks: "\n<file path='/retained/核验.csv'>38.55</file>",
    attachmentDisplayPrefix: "📎 核验.csv",
    builtinBrowser: true,
    skillBlock: "<skill>Reviewed skill</skill>",
    created_at: date,
    updated_at: date
  }
  let saved = JSON.stringify(draft)
  let persistenceError: string | null = null
  const queue: ConstructorParameters<typeof BotDraftSender>[2] = {
    getQueuedMessage: () => draft,
    updateQueuedMessage: (_id, patch, onPersist) => {
      draft = draft
        ? { ...draft, ...patch, updated_at: new Date(draft.updated_at.getTime() + 1) }
        : undefined
      if (!persistenceError) saved = JSON.stringify(draft)
      onPersist?.(persistenceError)
    },
    deleteQueuedMessage: (_id, onPersist) => {
      draft = undefined
      if (!persistenceError) saved = ""
      onPersist?.(persistenceError)
    }
  }
  const report = vi.fn()
  const changed = vi.fn()
  let accepted = false
  const client = {
    send: vi.fn(async (input) => {
      accepted = true
      return { ...input, id: "task-1", state: "queued" } as BotTask
    }),
    requestReceipts: vi.fn(async (_botId, checks) =>
      checks.map(({ requestId }) => ({
        requestId,
        state: accepted ? ("accepted" as const) : ("absent" as const)
      }))
    )
  }
  const sender = () => new BotDraftSender(client, "bot-1", queue, report, changed, () => 2000)
  return {
    client,
    sender,
    report,
    changed,
    queue,
    draft: () => draft!,
    saved: () => saved,
    setPersistenceError: (error: string | null) => {
      persistenceError = error
    },
    patch: (patch: Partial<QueuedMessage>) => queue.updateQueuedMessage("request-1", patch),
    reload: () => {
      if (!saved) {
        draft = undefined
        return
      }
      const parsed = JSON.parse(saved)
      draft = {
        ...parsed,
        created_at: new Date(parsed.created_at),
        updated_at: new Date(parsed.updated_at),
        ...(parsed.handoffRequestedAt
          ? { handoffRequestedAt: new Date(parsed.handoffRequestedAt) }
          : {})
      }
    }
  }
}

describe("Bot sends through the original durable draft queue", () => {
  it.each([0, 1])("does not renew consent for a changed route under the same model ID (%i omitted)", async omittedImages => {
    const f = fixture()
    const scope = { version: 1, mode: "text", modelId: "same", capability: "text", omittedImages,
      routeFingerprint: "a".repeat(64) } as const
    const prior = { userText: f.draft().text, recipients: [{ botId: "bot-1", scope }],
      allowTextOnly: omittedImages > 0 }
    f.patch({ botInputFileIds: ["input-" + crypto.randomUUID()], botAttachmentSubmission: prior })
    f.reload()
    const preflightAttachments = vi.fn().mockResolvedValue([
      { botId: "bot-1", scope: { ...scope, routeFingerprint: "b".repeat(64) } }
    ])
    const sender = new BotDraftSender({ ...f.client, preflightAttachments },
      "bot-1", f.queue, f.report, f.changed)
    await sender.send(f.draft())
    expect(f.client.send).not.toHaveBeenCalled()
    expect(f.report).toHaveBeenLastCalledWith(expect.stringContaining("账号配置已变化"))
    expect(f.draft().botAttachmentSubmission).toEqual(prior)
    expect(f.draft().handoffRequestedAt).toBeUndefined()
  })

  it("rechecks reordered D4 files in visual order while sending the original receipt IDs", async () => {
    const f = fixture()
    const first = "input-" + crypto.randomUUID(), second = "input-" + crypto.randomUUID()
    const scope = { version: 1, mode: "text", modelId: "text-only", capability: "text", omittedImages: 0,
      textPlan: { chars: 5, partial: false, digest: "a".repeat(64) } } as const
    const recipients = [{ botId: "bot-1", scope }]
    const selections = [{ inputId: second, selection: {
      entry: "bot-private" as const, text: "tail" as const, figures: []
    } }]
    f.patch({ botInputFileIds: [first, second], botAttachmentSubmission: {
      userText: f.draft().text, recipients, selections, parts: [
        { type: "attachment", attachmentId: second }, { type: "text", text: f.draft().text },
        { type: "attachment", attachmentId: first }
      ]
    } })
    const preflightAttachments = vi.fn().mockResolvedValue(recipients)
    const send = vi.fn().mockResolvedValue({ id: "t", state: "queued", origin: { kind: "user" } })
    const sender = new BotDraftSender({ send, preflightAttachments, requestReceipts: vi.fn() },
      "bot-1", f.queue, f.report, f.changed)
    await sender.send(f.draft())
    expect(preflightAttachments.mock.calls[0][0].inputIds).toEqual([second, first])
    expect(preflightAttachments.mock.calls[0][0].selections).toEqual(selections)
    expect(send.mock.calls[0][0].attachmentSubmission.selections).toEqual(selections)
    expect(send.mock.calls[0][0].inputFileIds).toEqual([first, second])
  })
  it("keeps the original zero-image submission when a restarted transport has an unknown result", async () => {
    const f = fixture()
    const scope = { version: 1, mode: "text", modelId: "text-only", capability: "text", omittedImages: 20 } as const
    const submission = { userText: "核对附件", recipients: [{ botId: "bot-1", scope }] }
    f.patch({ botInputFileIds: ["input-85a20833-5f39-4c99-bace-77f20d5d2955"], botAttachmentSubmission: submission })
    const send = vi.fn<BotClient["send"]>(async input => ({
      ...input, id: "t", state: "queued", origin: { kind: "user", imageAdmission: "pending", inputFileIds: input.inputFileIds,
        attachmentSubmission: input.attachmentSubmission, attachmentDelivery: scope }
    }) as BotTask)
    const requestReceipts = vi.fn<BotClient["requestReceipts"]>(async (_bot, checks) =>
      checks.map(check => ({ requestId: check.requestId, state: "unknown" as const })))
    const preflightAttachments = vi.fn().mockResolvedValue(submission.recipients)
    const sender = () => new BotDraftSender({ send, requestReceipts, preflightAttachments }, "bot-1", f.queue, f.report, f.changed)
    await sender().send(f.draft())
    expect(send.mock.calls[0][0].attachmentSubmission).toEqual(submission)
    f.reload()
    await sender().send(f.draft())
    await sender().discard(f.draft())
    expect(send).toHaveBeenCalledTimes(1)
    expect(preflightAttachments).toHaveBeenCalledTimes(1)
    expect(f.draft().id).toBe("request-1")
    expect(f.report).toHaveBeenLastCalledWith(expect.stringContaining("待核对"))
  })

  it("retains an exact host-queued visual request until it is admitted or explicitly withdrawn", async () => {
    const f = fixture()
    let state: BotRequestReceipt["state"] = "queued"
    const snapshotId = "input-85a20833-5f39-4c99-bace-77f20d5d2955"
    f.patch({ botInputFileIds: [snapshotId] })
    const send = vi.fn<BotClient["send"]>(async input => ({
      ...input, id: "task", state: "queued",
      origin: { kind: "user", imageAdmission: "pending", inputFileIds: input.inputFileIds }
    }) as BotTask)
    const requestReceipts = vi.fn<BotClient["requestReceipts"]>(async (_botId, checks) =>
      checks.map(({ requestId }) => ({ requestId, state })))
    const cancelQueuedImageInput = vi.fn(async () => false)
    const sender = () => new BotDraftSender({ send, requestReceipts, cancelQueuedImageInput },
      "bot-1", f.queue, f.report, f.changed, () => 2000)
    await sender().send(f.draft())
    expect(f.draft().handoffRequestedAt).toBeInstanceOf(Date)
    expect(f.draft().botInputFileIds).toEqual([snapshotId])

    f.reload()
    const restored = sender()
    await restored.reconcile([f.draft()])
    expect(restored.visualAdmissions.get(f.draft().id)).toBe("queued")
    await restored.send(f.draft())
    expect(send).toHaveBeenCalledOnce()
    await restored.discard(f.draft())
    expect(f.draft().id).toBe("request-1")
    expect(f.report).toHaveBeenLastCalledWith(expect.stringContaining("已离开队列"))
    expect(cancelQueuedImageInput).toHaveBeenCalledWith("bot-1", {
      requestId: "request-1", messageHash: expect.stringMatching(/^[a-f0-9]{64}$/)
    }, undefined)

    state = "withdrawn"
    cancelQueuedImageInput.mockResolvedValue(true)
    await restored.discard(f.draft())
    expect(f.draft()).toBeUndefined()
    expect(restored.visualAdmissions.size).toBe(0)
  })

  it.each(["admit", "delete immediately after reload"] as const)(
    "settles a visual skill draft in the originating chat when the destination work will %s",
    async action => {
      const f = fixture()
      const botId = "bot-1", workId = "existing-work"
      const skill = { name: "review", path: "/skills/review/SKILL.md" }
      f.patch({
        botExplicitSkill: skill, botSkillTarget: { kind: "work", workId },
        botInputFileIds: ["input-85a20833-5f39-4c99-bace-77f20d5d2955"]
      })
      const send = vi.fn<BotClient["send"]>(async input => ({
        ...input, id: "task", workId, state: "queued",
        origin: { kind: "user", imageAdmission: "pending", inputFileIds: input.inputFileIds, explicitSkill: skill }
      }) as BotTask)
      let state: BotRequestReceipt["state"] = "queued"
      const requestReceipts = vi.fn<BotClient["requestReceipts"]>(async (bot, checks, scope) => {
        expect([bot, scope]).toEqual([botId, workId])
        return checks.map(({ requestId }) => ({ requestId, state }))
      })
      const cancelQueuedImageInput = vi.fn<NonNullable<BotClient["cancelQueuedImageInput"]>>(async () => true)
      const client = { send, requestReceipts, cancelQueuedImageInput }
      const route = new BotDraftSender(client, botId, f.queue, f.report, f.changed,
        () => 2000, { botId, workId }, "main-thread")
      await route.send(f.draft())
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        explicitSkill: skill, skillDraftFromMain: true, skillDraftSourceThreadId: "main-thread"
      }))
      expect(f.draft().botHandoffTarget).toEqual({ botId, workId })
      f.reload()
      const source = new BotDraftSender(client, botId, f.queue, f.report, f.changed, () => 2000)
      const requestId = f.draft().id
      if (action === "admit") {
        await source.reconcile([f.draft()])
        expect(source.visualAdmissions.get(requestId)).toBe("queued")
        state = "accepted"
        await source.reconcile([f.draft()])
        expect(cancelQueuedImageInput).not.toHaveBeenCalled()
      } else {
        expect(source.visualAdmissions.size).toBe(0)
        await source.discard(f.draft())
        const check = { requestId, messageHash: expect.stringMatching(/^[a-f0-9]{64}$/) }
        expect(requestReceipts).toHaveBeenCalledExactlyOnceWith(botId, [check], workId)
        expect(cancelQueuedImageInput).toHaveBeenCalledExactlyOnceWith(botId, check, workId)
      }
      expect(f.draft()).toBeUndefined()
      expect(source.visualAdmissions.size).toBe(0)
      expect(send).toHaveBeenCalledOnce()
    }
  )

  it("keeps a visual draft when immediately deleted after reload and main reports active admission", async () => {
    const f = fixture()
    f.patch({ handoffRequestedAt: new Date(1000), botInputFileIds: ["input-85a20833-5f39-4c99-bace-77f20d5d2955"] })
    const requestReceipts = vi.fn<BotClient["requestReceipts"]>(async (_bot, checks) =>
      checks.map(({ requestId }) => ({ requestId, state: "admitting" })))
    const cancelQueuedImageInput = vi.fn(async () => false)
    const sender = new BotDraftSender({ ...f.client, requestReceipts, cancelQueuedImageInput },
      "bot-1", f.queue, f.report, f.changed, () => 2000)
    await sender.discard(f.draft())
    expect(f.draft()).toBeDefined()
    expect(sender.visualAdmissions.get(f.draft().id)).toBe("admitting")
    expect(cancelQueuedImageInput).not.toHaveBeenCalled()
    expect(f.report).toHaveBeenLastCalledWith(expect.stringContaining("可停止当前运行"))
  })

  it("rechecks a visual receipt if admission changes during an older queued status read", async () => {
    const f = fixture()
    f.patch({ handoffRequestedAt: new Date(1500) })
    let release!: (receipts: BotRequestReceipt[]) => void
    const requestReceipts = vi.fn<BotClient["requestReceipts"]>()
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      .mockResolvedValue([{ requestId: "request-1", state: "accepted" }])
    const sender = new BotDraftSender({ ...f.client, requestReceipts }, "bot-1", f.queue, f.report, f.changed)
    const reconciling = sender.reconcile([f.draft()])
    await vi.waitFor(() => expect(requestReceipts).toHaveBeenCalledOnce())
    const admitted = sender.reconcile([f.draft()])
    release([{ requestId: "request-1", state: "queued" }])
    await Promise.all([reconciling, admitted])
    expect(requestReceipts).toHaveBeenCalledTimes(2)
    expect(f.draft()).toBeUndefined()
  })

  it.each(["imageDelivery", "chatImages"] as const)("retains an ordinary %s record instead of replaying it as Bot text", async property => {
    const f = fixture()
    const sidecar = property === "imageDelivery"
      ? { imageDelivery: { workspacePath: "/original", incarnation: "uuid:original", source: "" } }
      : { chatImages: [{ id: "image", filename: "invoice.png", slot: 0 }] }
    f.patch({ ...sidecar, handoffRequestedAt: new Date(1500) })
    const draft = f.draft()
    const sender = f.sender()
    await sender.send(draft)
    await sender.reconcile([draft])
    expect(f.client.send).not.toHaveBeenCalled()
    expect(f.client.requestReceipts).not.toHaveBeenCalled()
    expect(f.draft()).toBe(draft)
    expect(f.report).toHaveBeenLastCalledWith(expect.stringContaining("返回原会话"))
  })
  it("clears a failed-send notice when transcript hydration confirms and removes the draft", async () => {
    const f = fixture(),
      sender = f.sender()
    f.client.send.mockRejectedValue(new Error("lost acknowledgement"))
    f.client.requestReceipts.mockRejectedValue(new Error("receipt unavailable"))
    await sender.send(f.draft())
    expect(f.report).toHaveBeenLastCalledWith(expect.stringContaining("原消息已保留"))
    f.queue.deleteQueuedMessage(f.draft().id)
    await sender.reconcile([])
    expect(f.report).toHaveBeenLastCalledWith(null)
    expect(f.client.send).toHaveBeenCalledTimes(1)
  })
  it("ignores a late send failure after its draft is confirmed in the transcript", async () => {
    const f = fixture(),
      sender = f.sender()
    let reject!: (error: Error) => void
    f.client.send.mockImplementation(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail
        })
    )
    f.client.requestReceipts.mockRejectedValue(new Error("receipt unavailable"))
    const pending = sender.send(f.draft())
    await vi.waitFor(() => expect(f.client.send).toHaveBeenCalledTimes(1))
    f.queue.deleteQueuedMessage(f.draft().id)
    reject(new Error("lost acknowledgement"))
    await pending
    expect(f.report.mock.calls.every(([message]) => message === null)).toBe(true)
  })
  it("allows removing a failed draft after reload, without retrying or deleting a received run", async () => {
    const f = fixture()
    f.client.send.mockRejectedValue(new Error("群聊不存在"))
    await f.sender().send(f.draft())
    expect(f.draft().handoffRequestedAt).toBeInstanceOf(Date)
    f.reload()
    f.sender().discard(f.draft())
    expect(f.draft()).toBeUndefined()
    expect(f.saved()).toBe("")
    expect(f.client.send).toHaveBeenCalledTimes(1)
    expect(f.report).toHaveBeenLastCalledWith(null)
    f.reload()
    expect(f.draft()).toBeUndefined()
  })
  it("blocks deletion only while sending, and ignores stale delete callbacks after a draft edit", async () => {
    const f = fixture()
    let reject!: (error: Error) => void
    f.client.send.mockImplementation(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail
        })
    )
    const sender = f.sender()
    const promise = sender.send(f.draft())
    await vi.waitFor(() => expect(f.client.send).toHaveBeenCalledTimes(1))
    sender.discard(f.draft())
    expect(f.draft()).toBeDefined()
    reject(new Error("Transport failed"))
    await promise
    const stale = f.draft()
    f.patch({ text: "New draft content" })
    sender.discard(stale)
    expect(f.draft().text).toBe("New draft content")
    sender.discard(f.draft())
    expect(f.draft()).toBeUndefined()
  })
  it("reports a local deletion failure so a retained draft is not silently lost", () => {
    const f = fixture()
    f.setPersistenceError("storage full")
    f.sender().discard(f.draft())
    expect(f.report).toHaveBeenLastCalledWith("待发消息删除失败，请重试。")
    f.reload()
    expect(f.draft()).toBeDefined()
  })
  it("does not restore an error when a deleted draft's background receipt check fails later", async () => {
    const f = fixture()
    f.patch({ handoffRequestedAt: new Date(1000) })
    let reject!: (error: Error) => void
    f.client.requestReceipts.mockImplementation(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail
        })
    )
    const sender = f.sender()
    const checking = sender.reconcile([f.draft()])
    await vi.waitFor(() => expect(f.client.requestReceipts).toHaveBeenCalledTimes(1))
    sender.discard(f.draft())
    reject(new Error("Offline"))
    await checking
    expect(f.draft()).toBeUndefined()
    expect(f.report).toHaveBeenLastCalledWith(null)
    expect(f.client.send).not.toHaveBeenCalled()
  })
  it.each(["stop", "target changed"] as const)(
    "does not commit a skill send superseded during catalog validation (%s)", async change => {
      const f = fixture()
      const selection = { name: "review", path: "/skills/review/SKILL.md" }
      f.patch({ botExplicitSkill: selection, botSkillTarget: { kind: "main" },
        skillBlock: formatSkillUseBlock(selection) })
      const sender = f.sender()
      let complete!: (valid: boolean) => void
      const validate = vi.fn(() => new Promise<boolean>(resolve => { complete = resolve }))
      const submission = sender.send(f.draft(), validate)
      expect(validate).toHaveBeenCalledExactlyOnceWith(selection)

      if (change === "stop") sender.stopPreparing()
      else f.patch({ botSkillTarget: { kind: "work", workId: "other-task" } })
      const retained = f.draft()
      complete(true)
      await submission

      expect(f.client.send).not.toHaveBeenCalled()
      expect(f.draft()).toBe(retained)
      expect(f.draft().handoffRequestedAt).toBeUndefined()
    }
  )

  it("restores the separate legacy skill selection on explicit resend using the original draft ID", async () => {
    const f = fixture()
    const selection = { name: "review", path: "/skills/review/SKILL.md" }
    const block = formatSkillUseBlock(selection)
    f.patch({ skillBlock: block })
    const original = f.draft()
    const restored = await f.sender().restoreLegacySkill(original)
    expect(restored).toMatchObject({ ...original, botExplicitSkill: selection, updated_at: expect.any(Date) })
    expect(restored?.skillBlock).toBe(block)
    await f.sender().send(restored!)
    expect(f.client.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      requestId: original.id, explicitSkill: selection
    }))
    expect(f.client.send.mock.calls[0][0].message).not.toContain("CMBDEVCLAW-SKILL-USE-V1")
  })
  it.each(["accepted", "conflict", "offline", "absent"] as const)(
    "checks the unchanged handed-off legacy fingerprint before restoring its selection (%s)", async state => {
      const f = fixture()
      f.patch({ skillBlock: formatSkillUseBlock({ name: "review", path: "/skills/review/SKILL.md" }),
        handoffRequestedAt: new Date(1000) })
      const original = f.draft(), input = getQueuedBotMessageInput(original)
      const messageHash = createHash("sha256").update(canonicalBotMessageInput(
        input.message, input.mentions, input.inputFileIds, input.explicitSkill)).digest("hex")
      f.client.requestReceipts.mockImplementationOnce(async () => {
        expect(f.draft()).toBe(original)
        if (state === "offline") throw new Error("offline")
        return [{ requestId: original.id, state }]
      })
      const restore = f.sender().restoreLegacySkill(original)
      if (state === "conflict" || state === "offline") {
        await expect(restore).rejects.toThrow()
        expect(f.draft()).toBe(original)
      } else {
        const restored = await restore
        if (state === "accepted") expect(f.draft()).toBeUndefined()
        else expect(restored).toMatchObject({ id: original.id, botExplicitSkill: { name: "review" } })
      }
      expect(f.client.requestReceipts).toHaveBeenCalledExactlyOnceWith("bot-1", [{ requestId: original.id, messageHash }])
      expect(f.client.send).not.toHaveBeenCalled()
    })
  it("keeps marker-like body text and malformed separate skill fields as the original draft", async () => {
    const f = fixture()
    const marker = formatSkillUseBlock({ name: "review", path: "/skills/review/SKILL.md" })
    for (const skillBlock of [undefined, "<skill>Reviewed skill</skill>", `extra body\n${marker}`]) {
      f.patch({ text: marker, skillBlock })
      const original = f.draft()
      await expect(f.sender().restoreLegacySkill(original)).rejects.toThrow("原技能选择无法核对")
      expect(f.draft()).toBe(original)
    }
  })
  it("keeps the old draft when sending is stopped during its original receipt lookup", async () => {
    const f = fixture()
    f.patch({ skillBlock: formatSkillUseBlock({ name: "review", path: "/skills/review/SKILL.md" }),
      handoffRequestedAt: new Date(1000) })
    const original = f.draft(), sender = f.sender()
    f.client.requestReceipts.mockImplementationOnce(async () => {
      sender.stopPreparing()
      return [{ requestId: original.id, state: "absent" as const }]
    })
    await expect(sender.restoreLegacySkill(original)).resolves.toBeUndefined()
    expect(f.draft()).toBe(original)
    expect(f.client.send).not.toHaveBeenCalled()
  })
  it.each(["reconcile", "discard"])("preserves the accepted attachment task after a lost response and reload (%s)", async action => {
    const f = fixture()
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new BotStore(db)
      const bot = store.create({ name: "Inputs", instructions: "", color: "#ea2845", modelRef: null })
      const attachment = store.retainInputFile(bot.id, {
        filename: "design.md", filePath: "/retained/design.md", content: "VERSION ONE",
        mimeType: "text/markdown", size: 11, truncated: false
      }, "/snapshot/design.md")
      f.patch({ botInputFileIds: [attachment.botInputId!] })
      const client = {
        send: vi.fn(async (input) => {
          store.enqueue(input)
          throw new Error("Response lost")
        }),
        requestReceipts: vi.fn(async (id, checks) => store.requestReceipts(id, checks))
      }
      client.requestReceipts.mockRejectedValueOnce(new Error("Transport offline"))
      const sender = () => new BotDraftSender(client, bot.id, f.queue, f.report, f.changed)
      await sender().send(f.draft())
      expect(f.draft().botInputFileIds).toEqual([attachment.botInputId])
      f.reload()
      if (action === "discard") {
        client.requestReceipts.mockRejectedValue(new Error("Still offline"))
        await sender().discard(f.draft())
      } else {
        await sender().reconcile([f.draft()])
      }
      f.reload()
      expect(f.draft()).toBeUndefined()
      expect(client.send).toHaveBeenCalledTimes(1)
      expect(store.recentTasks()).toHaveLength(1)
      const [task] = store.recentTasks()
      expect(task.state).toBe("queued")
      expect(task.origin).toMatchObject({ inputFileIds: [attachment.botInputId] })
      store.transition(task.id, "running")
      store.settle(task.id, "completed", null, "已处理附件。")
      expect(store.getTask(task.id).state).toBe("completed")
    } finally { db.close() }
  })

  it("does not acknowledge a draft whose attachment selection changed during its send", async () => {
    const f = fixture(), first = "input-11111111-1111-1111-1111-111111111111",
      second = "input-22222222-2222-2222-2222-222222222222"
    f.patch({ botInputFileIds: [first] })
    f.client.send.mockImplementationOnce(async input => {
      f.patch({ botInputFileIds: [second] })
      return { ...input, origin: { kind: "user", inputFileIds: [first] } } as BotTask
    })
    await f.sender().send(f.draft())
    expect(f.draft().botInputFileIds).toEqual([second])
    expect(f.client.send).toHaveBeenCalledTimes(1)
  })
  it("submits only the persisted work target and sends the skill identity outside prose", async () => {
    const f = fixture()
    const explicitSkill = { name: "review", path: "/registered/review/SKILL.md" }
    f.patch({ botExplicitSkill: explicitSkill, botSkillTarget: { kind: "work", workId: "work-1" } })
    await f.sender().send(f.draft())
    expect(f.client.send).not.toHaveBeenCalled()
    f.client.send.mockImplementationOnce(async input => ({
      ...input, origin: { kind: "user", explicitSkill }
    } as BotTask))
    const sender = new BotDraftSender(f.client, "bot-1", f.queue, f.report, f.changed, () => 2000,
      { botId: "bot-1", workId: "work-1" }, "bot-main")
    await sender.send(f.draft())
    expect(f.client.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ explicitSkill,
      skillDraftFromMain: true, skillDraftSourceThreadId: "bot-main" }))
    expect(f.client.send.mock.calls[0][0].message).not.toContain("<skill>")
    expect(f.draft()).toBeUndefined()
  })
  it("does not turn a task-local skill retry into a main-chat assignment", async () => {
    const f = fixture()
    f.patch({ botExplicitSkill: { name: "review", path: "/registered/review/SKILL.md" },
      botSkillTarget: { kind: "work", workId: "work-1" } })
    const original = f.draft()
    const sender = new BotDraftSender(f.client, "bot-1", f.queue, f.report, f.changed, () => 2000,
      { botId: "bot-1", workId: "work-1" })
    await sender.send(original)
    expect(f.client.send).not.toHaveBeenCalled()
    expect(f.draft()).toBe(original)
    expect(f.report).toHaveBeenCalledWith(expect.stringContaining("缺少原主对话"))
  })
  it.each([false, true])(
    "retains selected IDs after restart, hashes metadata and leaves a changed identity draft unacknowledged, groups=%s",
    async (groups) => {
      const f = fixture()
      const mentions: BotMessageMention[] = [
        { start: 0, end: 2, botId: "selected", label: "A" },
        ...(groups
          ? [
              {
                start: 9,
                end: 11,
                kind: "group" as const,
                groupId: "same-name-group-a",
                label: "A"
              },
              {
                start: 12,
                end: 14,
                kind: "group" as const,
                groupId: "same-name-group-b",
                label: "A"
              }
            ]
          : [])
      ]
      const changed = mentions.map((mention) =>
        groups
          ? mention.kind === "group" && mention.groupId === "same-name-group-b"
            ? { ...mention, groupId: "different-group" }
            : mention
          : { start: mention.start, end: mention.end, botId: "different", label: mention.label }
      )
      f.patch({
        text: groups ? "@A check @A @A" : "@A check",
        botMentions: mentions,
        handoffRequestedAt: new Date(1000)
      })
      f.reload()
      const expected = f.draft(),
        input = getQueuedBotMessageInput(expected)
      f.client.send.mockImplementationOnce(async (sent) => {
        expect(sent.mentions).toEqual(input.mentions)
        f.patch({ botMentions: changed })
        return {
          ...sent,
          id: "accepted",
          origin: { kind: "user", mentions: sent.mentions }
        } as BotTask
      })
      await f.sender().send(expected)
      expect(f.draft().botMentions).toEqual(changed)
      expect(f.saved()).not.toBe("")
      const bytes = new TextEncoder().encode(
        canonicalBotMessageInput(input.message, input.mentions)
      )
      const expectedHash = Buffer.from(await webcrypto.subtle.digest("SHA-256", bytes)).toString(
        "hex"
      )
      expect(f.client.requestReceipts).toHaveBeenCalledWith("bot-1", [
        { requestId: expected.id, messageHash: expectedHash }
      ])
      expect(expectedHash).not.toBe(
        Buffer.from(
          await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(input.message))
        ).toString("hex")
      )
    }
  )
  it("never retargets a retained Bot handoff after unlink/delete/reassociation, including after its receipt retention", async () => {
    const f = fixture(),
      old = { botId: "original-bot", workId: "original-work" }
    f.patch({ botHandoffTarget: old, handoffRequestedAt: new Date(1000) })
    f.reload()
    const sender = new BotDraftSender(
      f.client,
      "new-bot",
      f.queue,
      f.report,
      f.changed,
      () => 1000 + BOT_REQUEST_RECEIPT_RETENTION_MS + 1,
      { botId: "new-bot", workId: "new-work" }
    )
    await sender.send(f.draft())
    expect(f.client.send).not.toHaveBeenCalled()
    expect(f.client.requestReceipts).not.toHaveBeenCalled()
    expect(f.draft().botHandoffTarget).toEqual(old)
    expect(f.report.mock.calls.some(([message]) => String(message).includes("此前的 Bot"))).toBe(
      true
    )
    const original = new BotDraftSender(
      f.client,
      "original-bot",
      f.queue,
      f.report,
      f.changed,
      () => 1000 + BOT_REQUEST_RECEIPT_RETENTION_MS + 1,
      old
    )
    await original.send(f.draft())
    expect(f.client.requestReceipts).toHaveBeenCalledTimes(1)
    expect(f.client.send).not.toHaveBeenCalled()
    expect(f.draft().handoffRequestedAt).toEqual(new Date(1000))
    expect(f.report.mock.calls.some(([message]) => String(message).includes("保留期"))).toBe(true)
  })

  it("keeps a stale fresh user quote editable before the actual Store would refuse admission", async () => {
    const f = fixture()
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const reply = { id: "original", ordinal: 7, role: "user" as const, text: "Original body" }
      const store = new BotStore(db, () => 1000, undefined, (_thread, id) => id === reply.id ? reply : null)
      const bot = store.create({ name: "A", instructions: "", color: "#ea2845", modelRef: null })
      const old = store.enqueue({ botId: bot.id, requestId: reply.id, message: reply.text })
      store.transition(old.id, "running")
      store.beginInputPreparation(old.id)
      store.recordPreparedInput(old.id, "Allowed body")
      store.transition(old.id, "completed")
      f.patch({ botReplyTo: reply })
      const draft = f.draft()
      const client = {
        send: vi.fn(async (input) => store.enqueue(input)),
        messageReply: vi.fn(async (botId: string, messageId: string) => store.messageReply(botId, messageId)),
        requestReceipts: vi.fn(async (id, checks) => store.requestReceipts(id, checks))
      }
      const sender = new BotDraftSender(client, bot.id, f.queue, f.report, f.changed)
      await sender.send(draft)
      expect(client.send).not.toHaveBeenCalled()
      expect(client.requestReceipts).not.toHaveBeenCalled()
      expect(f.draft()).toBe(draft)
      expect(f.report).toHaveBeenLastCalledWith(expect.stringContaining("取消回复"))
      f.patch({ botReplyTo: undefined })
      await sender.send(f.draft())
      expect(client.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        requestId: draft.id, message: getQueuedModelContent({ ...draft, botReplyTo: undefined }, "bot")
      }))
    } finally { db.close() }
  })

  it.each(["accepted", "absent"] as const)("reconciles a previously handed off user quote before any source read (%s)", async state => {
    const f = fixture()
    const reply = { id: "original", ordinal: 7, role: "user" as const, text: "Old source body" }
    f.patch({ botReplyTo: reply, handoffRequestedAt: new Date(1000) })
    f.client.requestReceipts.mockResolvedValueOnce([{ requestId: f.draft().id, state }])
    const messageReply = vi.fn().mockRejectedValue(new Error("Source no longer available"))
    const sender = new BotDraftSender({ ...f.client, messageReply }, "bot-1", f.queue, f.report, f.changed, () => 2000)
    const draft = f.draft()
    await sender.send(draft)
    expect(f.client.requestReceipts).toHaveBeenCalledOnce()
    expect(messageReply).not.toHaveBeenCalled()
    if (state === "accepted") expect(f.client.send).not.toHaveBeenCalled()
    else expect(f.client.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      requestId: draft.id, replyToId: reply.id, message: getQueuedModelContent(draft, "bot")
    }))
    expect(f.saved()).toBe("")
  })

  it("does not send a user quote query's old draft after a newer edit", async () => {
    const f = fixture()
    const reply = { id: "original", ordinal: 7, role: "user" as const, text: "Allowed body" }
    f.patch({ botReplyTo: reply })
    let finish!: (value: typeof reply) => void
    const messageReply = vi.fn(() => new Promise<typeof reply>(resolve => { finish = resolve }))
    const sender = new BotDraftSender({ ...f.client, messageReply }, "bot-1", f.queue, f.report, f.changed)
    const pending = sender.send(f.draft())
    expect(messageReply).toHaveBeenCalledOnce()
    f.patch({ text: "Newer draft", botReplyTo: undefined })
    finish(reply)
    await pending
    expect(f.client.send).not.toHaveBeenCalled()
    expect(f.draft()).toMatchObject({ text: "Newer draft", botReplyTo: undefined })
    expect(f.draft().handoffRequestedAt).toBeUndefined()
  })

  it("retains the exact quote and payload across response loss and reload", async () => {
    const f = fixture()
    const reply = { id: "original", ordinal: 7, role: "assistant" as const, text: "合计 41" }
    f.patch({ botReplyTo: reply })
    const original = getQueuedModelContent(f.draft(), "bot")
    f.client.send.mockRejectedValueOnce(new Error("transport interrupted"))
    await f.sender().send(f.draft())
    expect(f.client.send.mock.calls[0][0]).toMatchObject({
      replyToId: reply.id,
      message: original,
      requestId: "request-1"
    })
    f.reload()
    expect(f.draft().botReplyTo).toEqual(reply)
    await f.sender().send(f.draft())
    expect(f.client.send.mock.calls[1][0]).toEqual(f.client.send.mock.calls[0][0])
    expect(f.saved()).toBe("")
  })

  it("does not dispatch a delayed retry after the user stops while receipt reconciliation is in flight", async () => {
    const f = fixture()
    f.patch({ handoffRequestedAt: new Date(1000) })
    let resolve!: (value: Array<{ requestId: string; state: "absent" }>) => void
    f.client.requestReceipts.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    const sender = f.sender()
    const pending = sender.send(f.draft())
    await vi.waitFor(() => expect(f.client.requestReceipts).toHaveBeenCalledTimes(1))
    sender.stopPreparing()
    resolve([{ requestId: "request-1", state: "absent" }])
    await pending
    expect(f.client.send).not.toHaveBeenCalled()
    expect(f.draft().text).toBe("请核对附件")
    await sender.send(f.draft())
    expect(f.client.send).toHaveBeenCalledTimes(1)
  })
  it("retries a real SQLite inbox after response loss and renderer reload without creating another task", async () => {
    const f = fixture()
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new BotStore(db)
      const bot = store.create({ name: "A", instructions: "", color: "#ea2845", modelRef: null })
      const client: ConstructorParameters<typeof BotDraftSender>[0] = {
        send: vi.fn(async (input) => {
          store.enqueue(input)
          throw new Error("Response lost after commit")
        }),
        requestReceipts: vi
          .fn(async (id, checks) => store.requestReceipts(id, checks))
          .mockRejectedValueOnce(new Error("Receipt connection also lost"))
      }
      const sender = new BotDraftSender(client, bot.id, f.queue, f.report, f.changed)
      await sender.send(f.draft())
      expect(f.draft().handoffRequestedAt).toBeInstanceOf(Date)
      const rows = db.exec("SELECT request_id,message FROM bot_tasks")[0]
      expect(rows.values).toHaveLength(1)
      f.reload()
      await new BotDraftSender(client, bot.id, f.queue, f.report, f.changed).send(f.draft())
      expect(f.draft()).toBeUndefined()
      expect(db.exec("SELECT request_id FROM bot_tasks")[0].values).toHaveLength(1)
      expect(client.send).toHaveBeenCalledTimes(1)
      expect(client.requestReceipts).toHaveBeenCalledTimes(2)
    } finally {
      db.close()
    }
  })
  it("reconciles a lost project send receipt through the registered client without resending", async () => {
    const f = fixture()
    const registry = new BotClientRegistry()
    registry.register({ ...f.client, hostId: "local" } as unknown as BotClient)
    const client = registry.get("local")
    const draft = f.draft()
    f.client.send.mockImplementationOnce(async () => {
      f.client.requestReceipts.mockResolvedValue([{ requestId: draft.id, state: "accepted" }])
      throw new Error("Response lost")
    })
    const sender = new BotDraftSender(client, "bot-1", f.queue, f.report, f.changed,
      () => 2000, undefined, undefined, input => client.send(input, "pay"))
    await sender.send(draft)
    expect(f.client.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: draft.id }), "pay")
    expect(f.client.requestReceipts).toHaveBeenCalled()
    expect(f.draft()).toBeUndefined()
  })

  it("reconciles a committed request whose transport response was lost without resending or flattening attachments", async () => {
    const f = fixture()
    const original = f.draft()
    const message = getQueuedModelContent(original, "bot")
    f.client.send.mockImplementationOnce(async () => {
      f.client.requestReceipts.mockResolvedValue([{ requestId: original.id, state: "accepted" }])
      throw new Error("Response lost")
    })
    await f.sender().send(original)
    expect(f.client.send).toHaveBeenCalledExactlyOnceWith({
      botId: "bot-1",
      requestId: original.id,
      message
    })
    expect(f.saved()).toBe("")
    expect(f.draft()).toBeUndefined()
    expect(f.report).not.toHaveBeenCalledWith(expect.stringContaining("原消息和附件"))
  })
  it("keeps the nonce and structured payload through failure, reload and a user retry", async () => {
    const f = fixture()
    const original = f.draft()
    f.client.send.mockRejectedValueOnce(new Error("Disconnected"))
    await f.sender().send(original)
    expect(f.draft()).toMatchObject({
      id: original.id,
      text: original.text,
      attachmentModelBlocks: original.attachmentModelBlocks,
      attachmentDisplayPrefix: original.attachmentDisplayPrefix,
      skillBlock: original.skillBlock,
      builtinBrowser: true
    })
    expect(f.draft().handoffRequestedAt).toBeInstanceOf(Date)
    f.reload()
    const reopened = f.sender()
    await reopened.reconcile([f.draft()])
    expect(f.client.send).toHaveBeenCalledTimes(1)
    await reopened.send(f.draft())
    expect(f.client.send).toHaveBeenCalledTimes(2)
    expect(f.client.send.mock.calls[1][0]).toEqual(f.client.send.mock.calls[0][0])
    expect(f.saved()).toBe("")
  })
  it("clears an accepted pending draft after reload without starting a second execution", async () => {
    const f = fixture()
    f.client.send.mockImplementationOnce(async () => {
      f.client.requestReceipts.mockRejectedValueOnce(new Error("Receipt offline"))
      throw new Error("Lost response")
    })
    await f.sender().send(f.draft())
    f.reload()
    f.client.requestReceipts.mockResolvedValue([{ requestId: "request-1", state: "accepted" }])
    await f.sender().reconcile([f.draft()])
    expect(f.client.send).toHaveBeenCalledTimes(1)
    expect(f.saved()).toBe("")
  })
  it("does not dispatch if saving the handoff fails and can recover after quota is restored", async () => {
    const f = fixture()
    f.setPersistenceError("Quota exceeded")
    await f.sender().send(f.draft())
    expect(f.client.send).not.toHaveBeenCalled()
    expect(f.draft().text).toBe("请核对附件")
    f.setPersistenceError(null)
    await f.sender().send(f.draft())
    expect(f.client.send).toHaveBeenCalledTimes(1)
  })
  it("rejects conflicting receipts, invalid payloads and expired unknown requests without blindly replaying", async () => {
    const f = fixture()
    f.patch({ handoffRequestedAt: new Date(1000) })
    f.client.requestReceipts.mockResolvedValue([{ requestId: "request-1", state: "conflict" }])
    await f.sender().send(f.draft())
    expect(f.client.send).not.toHaveBeenCalled()
    f.client.requestReceipts.mockResolvedValue([{ requestId: "request-1", state: "absent" }])
    f.patch({ handoffRequestedAt: new Date(2000 - BOT_REQUEST_RECEIPT_RETENTION_MS) })
    await f.sender().send(f.draft())
    expect(f.client.send).not.toHaveBeenCalled()
    f.patch({ handoffRequestedAt: undefined, text: "x".repeat(64001) })
    await f.sender().send(f.draft())
    expect(f.client.send).not.toHaveBeenCalled()
    expect(f.draft().handoffRequestedAt).toBeUndefined()
  })
  it("coalesces concurrent retries and does not delete a newer edit after an old ACK", async () => {
    const f = fixture()
    let resolve!: (task: BotTask) => void
    f.client.send.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    const sender = f.sender()
    const first = sender.send(f.draft())
    await vi.waitFor(() => expect(f.client.send).toHaveBeenCalledTimes(1))
    await sender.send(f.draft())
    f.patch({ text: "Newer edit" })
    resolve({ ...f.client.send.mock.calls[0][0], id: "task", state: "queued" } as BotTask)
    await first
    expect(f.client.send).toHaveBeenCalledTimes(1)
    expect(f.draft().text).toBe("Newer edit")
    expect(sender.sending.size).toBe(0)
    expect(f.changed).toHaveBeenCalledTimes(2)
  })
})

it("reconciles an A2 work rejection, preserves attachments, and re-preflights a changed model under a new ID", async () => {
  const f = fixture()
  const destination = { botId: "bot-1", workId: "work-1" }
  const input = "input-00000000-0000-0000-0000-000000000001"
  const scope = { version: 1, mode: "text", modelId: "old", capability: "text", omittedImages: 1 } as const
  f.patch({ botHandoffTarget: { ...destination, runId: "finished-run" }, handoffRequestedAt: new Date(1200),
    botInputFileIds: [input], botAttachmentSubmission: { userText: f.draft().text, allowTextOnly: true,
      recipients: [{ botId: destination.botId, scope }] } })
  const before = f.draft()
  const vision = { ...scope, mode: "images", capability: "vision", modelId: "new", omittedImages: 0 } as const
  const next = { botId: destination.botId, scope: vision }
  const client = { send: vi.fn(async input => ({ ...input, id: "task-reissued", state: "queued",
      origin: { kind: "user", inputFileIds: input.inputFileIds, attachmentSubmission: input.attachmentSubmission } } as BotTask)),
    requestReceipts: vi.fn(async () => [{ requestId: before.id, state: "rejected" as const }]),
    preflightAttachments: vi.fn(async () => [{ ...next, fileSummaries: [] }]) }
  const sender = new BotDraftSender(client, destination.botId, f.queue, f.report, f.changed, () => 2000, destination)
  await sender.reconcile([before])
  f.reload()
  const updated = f.draft()
  expect(updated.id).not.toBe(before.id)
  expect(updated.botHandoffTarget).toEqual(destination)
  expect(updated.handoffRequestedAt).toBeUndefined()
  expect(updated.botInputFileIds).toEqual([input])
  expect(updated.text).toBe(before.text)
  expect(client.send).not.toHaveBeenCalled()
  const lines: string[] = []
  const release = useAttachmentConfirmation.subscribe(({ pending }) => {
    if (!pending) return
    lines.push(...pending.groups.flat())
    pending.answer(true)
  })
  try { await sender.send(updated) } finally { release() }
  expect(lines.join(" ")).toContain("正文和图片")
  expect(client.preflightAttachments).toHaveBeenCalledWith({ ...destination, userText: updated.text, allowTextOnly: false, inputIds: [input] })
  expect(client.send).toHaveBeenCalledOnce()
  const request = client.send.mock.calls[0][0]
  expect(request.requestId).toBe(updated.id)
  expect(request.supplementRunId).toBeUndefined()
  expect(request.attachmentSubmission).toEqual({ userText: updated.text, allowTextOnly: false, recipients: [next] })
})

it("keeps a rejected image draft editable under a fresh request identity", async () => {
  const f = fixture()
  const before = f.draft()
  const client = {
    send: async () => { throw new Error("没有可用视觉模型") },
    requestReceipts: async () => [{ requestId: before.id, state: "rejected" as const }]
  }
  const sender = new BotDraftSender(client, "bot-1", f.queue, f.report, f.changed)
  await sender.send(before)
  const after = f.draft()
  expect(after.id).not.toBe(before.id)
  expect(after.text).toBe(before.text)
  expect(after.handoffRequestedAt).toBeUndefined()
  expect(f.report).toHaveBeenCalledWith(expect.stringContaining("没有可用视觉模型"))
})

it("rechecks project user quotes in the original project, rejecting foreign task references", async () => {
  const f = fixture()
  const reply = { id: "old", ordinal: 2, role: "user" as const, text: "项目要求" }
  const messageReply = vi.fn().mockResolvedValue(reply)
  const sender = new BotDraftSender({ ...f.client, messageReply }, "bot-1", f.queue, f.report, f.changed,
    Date.now, undefined, undefined, undefined, "project")
  f.patch({ botReplyTo: reply, botWorkReference: { botId: "bot-1", workId: "w", threadId: "t", parentThreadId: "other", title: "检查" } })
  await sender.send(f.draft())
  expect(messageReply).not.toHaveBeenCalled()
  expect(f.client.send).not.toHaveBeenCalled()
  f.patch({ botWorkReference: undefined })
  await sender.send(f.draft())
  expect(messageReply).toHaveBeenCalledExactlyOnceWith("bot-1", reply.id, undefined, "project")
  expect(f.client.send).toHaveBeenCalledWith(expect.objectContaining({ replyToId: reply.id }))
})

it("retries a main-composer task reference with the original destination after reload", async () => {
  const f = fixture()
  const ref = { botId: "bot-1", workId: "w", threadId: "work-thread", parentThreadId: "main", title: "检查" }
  f.patch({ botWorkReference: ref })
  f.client.send.mockRejectedValueOnce(new Error("lost")).mockImplementationOnce(async input =>
    ({ ...input, threadId: ref.parentThreadId, origin: { kind: "user", workReference: ref }, state: "queued" }) as BotTask)
  await f.sender().send(f.draft())
  f.reload()
  expect(f.draft().botWorkReference).toEqual(ref)
  expect(f.draft().botHandoffTarget).toBeUndefined()
  await f.sender().send(f.draft())
  expect(f.client.send).toHaveBeenCalledTimes(2)
  expect(f.client.send.mock.calls[1][0]).toMatchObject({ workReference: ref, requestId: "request-1" })
  expect(f.client.send.mock.calls[1][0].workId).toBeUndefined()
  expect(f.client.requestReceipts).toHaveBeenCalledWith("bot-1", expect.any(Array))
  expect(f.draft()).toBeUndefined()
})
