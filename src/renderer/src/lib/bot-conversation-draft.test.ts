import type { BotWorkReference } from "../../../shared/bots/work-reference"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BotMessageMention, BotMessageReply } from "../../../shared/bots/contracts"
import type { BotWorkConversationResolution } from "../../../shared/bots/conversation"
import type { BotOrdinaryThreadRef } from "../../../shared/bots/thread-history"
import type { QueuedMessage, SkillMetadata, Thread } from "../types"
import type { FileAttachment } from "../../../shared/file-attachment"
import { buildAttachmentMessageParts } from "../../../shared/attachment-message-parts"
import { compileAttachmentMessageV2 } from "../../../shared/attachment-message-v2"
import { botInputFileIds } from "../../../shared/bots/input-files"
import {
  resolveAtFileAttachments,
  toMentionedWorkspaceFile,
  type MentionedWorkspaceFile
} from "@/features/mentions/atFileAttachments"
import { queueBotChatDraft } from "./bot-draft-sender"
import { getQueuedBotMessageInput, getQueuedModelContent } from "./queued-message-content"
import { completeBotConversationTransition } from "./bot-conversation-transition"
import { applyCommittedThreadDeletion, useAppStore } from "./store"
import {
  bindBotConversationDraft,
  bindOrdinaryImageDraft,
  bindDetachedBotThreadDraft,
  hasBotThreadDraft,
  loadBotConversationDraft,
  preserveLinkComposerDraft,
  preserveUnlinkComposerDraft,
  restoreBotConversationDraft,
  referenceBotConversationDraft,
  saveBotConversationDraft,
  pruneBotConversationDrafts
} from "./bot-conversation-draft"
import { botThreadDraftKey, clearBotWorkDrafts, FILE_JOB_DRAFT_PREFIX, projectBotDraftId } from "./bot-draft-storage"
import { ComposerFileJobs, holdsFileJob, matchesDraftJob } from "./composer-file-jobs"
import { imageComposerSource } from "./image-outbox"
import { InlineComposerSession } from "./inline-composer-session"
import { parseFileBytes } from "../../../main/file-parser"
import { findEnabledSkillSelection } from "./skill-ids"
import type { ThreadDraftSkill } from "./thread-context"

type Context = Parameters<typeof bindBotConversationDraft>[0]
const file: FileAttachment = {
  filename: "核验.csv",
  filePath: "/retained/核验.csv",
  content: "amount\n38.55",
  mimeType: "text/csv",
  size: 12,
  truncated: false
}
const skill: SkillMetadata = {
  name: "核验数据",
  path: "/skills/check-data/SKILL.md",
  source: "user",
  version: "1",
  description: "Validate the data",
  id: "check-data"
}
const skillIdentity = { name: skill.name, path: skill.path }
const fixture = () => {
  let state = {
    workspacePath: null as string | null,
    draftInput: "",
    draftInline: undefined as import("./inline-composer").InlineDraft | undefined,
    draftBotMentions: undefined as BotMessageMention[] | undefined,
    draftAttachments: [] as FileAttachment[],
    draftMentionedWorkspaceFiles: [] as MentionedWorkspaceFile[],
    draftBotWorkReference: null as BotWorkReference | null,
    draftBotReplyTo: null as BotMessageReply | null,
    draftSkill: null as ThreadDraftSkill | null,
    draftBuiltinBrowser: false,
    queuedMessages: [] as QueuedMessage[],
    messages: []
  }
  const listeners = new Set<() => void>()
  const publish = (patch: Partial<typeof state>) => {
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }
  const actions = {
    setDraftBotInput: (draftInput: string, draftBotMentions: BotMessageMention[]) => publish({ draftInput, draftBotMentions }),
    setDraftBotWorkReference: (draftBotWorkReference: BotWorkReference | null, contents?: Partial<typeof state>) =>
      publish({ ...contents, draftBotWorkReference }),
    setDraftBotReplyTo: (draftBotReplyTo: BotMessageReply | null) => publish({ draftBotReplyTo }),
    setDraftInput: (draftInput: string, _cursor?: unknown, attachments?: FileAttachment[], draftInline?: import("./inline-composer").InlineDraft) =>
      publish({ draftInput, draftInline, ...(attachments ? { draftAttachments: attachments } : {}) }),
    setDraftAttachments: (draftAttachments: FileAttachment[]) => publish({ draftAttachments }),
    setDraftSkill: (draftSkill: ThreadDraftSkill | null) => publish({ draftSkill }),
    setDraftBuiltinBrowser: (draftBuiltinBrowser: boolean) => publish({ draftBuiltinBrowser }),
    setDraftMentionedWorkspaceFiles: (draftMentionedWorkspaceFiles: MentionedWorkspaceFile[]) =>
      publish({ draftMentionedWorkspaceFiles })
  }
  return {
    state: () => state,
    publish,
    actions,
    listeners,
    context: {
      initializeThread: vi.fn(),
      getThreadState: () => state,
      getThreadActions: () => actions,
      subscribeToThreadState: (_: string, listener: () => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
    } as unknown as Context
  }
}

let values: Map<string, string>
beforeEach(() => {
  values = new Map()
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
    removeItem: (key: string) => values.delete(key),
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
      return values.size
    }
  })
})
afterEach(() => vi.unstubAllGlobals())

describe("ordinary composer workspace changes", () => {
  const row: Thread = { thread_id: "switch", created_at: new Date(1), updated_at: new Date(1), status: "idle" }
  const id = "10000000-2000-4000-8000-000000000126"
  const selected = { ...file, attachmentId: id, draftJobId: id, draftJobWorkspace: "/a" }
  const mention = toMentionedWorkspaceFile({
    id: "/a.txt", displayPath: "a.txt", workspaceFilePath: "/a.txt", filename: "a.txt"
  }, "/a")
  const anchor = { type: "attachment" as const, attachmentId: id }
  const open = (session: ReturnType<typeof fixture>, workspacePath: string, jobs?: ComposerFileJobs) => {
    session.publish({ workspacePath })
    const inline = new InlineComposerSession()
    const previous = session.state().draftInline
    if (previous) inline.restore(previous) // ChatContainer layout effect runs before draft binding.
    const errors: string[] = []
    const stop = bindOrdinaryImageDraft(session.context, row, workspacePath,
      error => { if (error) errors.push(error) }, jobs, inline)
    return { inline, stop, errors }
  }

  it.each(["ordinary", "project", "feature"] as const)("preserves the signed %s draft origin across reload", entry => {
    const session = fixture()
    const original = open(session, "/a")
    const candidate = { ...selected, sourceSeal: "e".repeat(64), draftTextToken: crypto.randomUUID(),
      previewOrigin: "a".repeat(64), selectionEntry: entry,
      fairText: true as const, truncated: true, content: "short preview" }
    session.actions.setDraftInput("", undefined, [candidate], original.inline.edit("", 0, 0, [anchor]))
    original.stop()
    const cold = fixture()
    const restored = open(cold, "/a")
    expect(cold.state().draftAttachments).toEqual([candidate])
    restored.stop()
  })

  it.each(["ordinary", "project", "feature"] as const)(
    "restores only an empty %s preview card and blocks transfer to a Bot", entry => {
      const session = fixture()
      const original = open(session, "/a")
      const candidate = {
        ...selected, sourceSeal: "e".repeat(64), draftTextToken: crypto.randomUUID(),
        previewOrigin: "b".repeat(64), fairText: true as const, deferredDocument: true as const, filePath: "", content: "",
        textSource: { firstAuthorOffset: null }, selectionEntry: entry,
        selection: { entry, text: "auto" as const, figures: [] }
      }
      const layout = original.inline.edit("", 0, 0, [anchor])
      for (const text of ["none", { start: 2, end: 12 }] as const) {
        const selected = { ...candidate, selection: { entry, text, figures: [] } }
        session.actions.setDraftInput("", undefined, [selected], layout)
        expect([...values.values()].map(value => JSON.parse(value).attachments[0])).toEqual([selected])
      }
      const draft = { ...candidate, deferredFigures: [{ id: "private-pixels" }], ticket: "private-ticket" }
      session.actions.setDraftInput("", undefined, [draft], layout)
      original.stop()
      expect(original.errors).toEqual([])
      expect([...values.values()].join("")).not.toMatch(/private-pixels|private-ticket/)
      const cold = fixture()
      const restored = open(cold, "/a")
      expect(cold.state().draftAttachments).toEqual([candidate])
      expect(restored.inline.parts("")).toEqual([anchor])
      expect(() => preserveLinkComposerDraft(cold.context, {
        kind: "local_thread", threadId: row.thread_id, incarnation: { token: null, legacyCreatedAt: 1 }
      }, "/a")).toThrow("无法转交给 Bot")
      restored.stop()
    }
  )

  it("clears the remounted file-only editor when an earlier instance consumes the same draft", () => {
    const session = fixture()
    const original = open(session, "/a")
    session.actions.setDraftInput("", undefined, [selected], original.inline.edit("", 0, 0, [anchor]))
    original.stop()
    const reopened = open(session, "/a")
    expect(reopened.inline.parts("")).toEqual([anchor])
    original.inline.clear()
    session.actions.setDraftInput("")
    session.actions.setDraftAttachments([])
    expect(values.size).toBe(0)
    expect(reopened.inline.semanticParts("")).toBeUndefined()
    const attachmentId = crypto.randomUUID()
    const next = { ...selected, attachmentId, draftJobId: attachmentId, content: "new file" }
    const draft = reopened.inline.edit("", 0, 0, [{ type: "attachment", attachmentId }])
    session.actions.setDraftInput("", undefined, [next], draft)
    expect(compileAttachmentMessageV2(reopened.inline.parts(""), session.state().draftAttachments).message)
      .toContain("new file")
    reopened.stop()
    const cold = open(fixture(), "/a")
    expect(cold.inline.parts("")).toEqual([{ type: "attachment", attachmentId }])
    cold.stop()
  })

  it.each([true, false])("keeps both ordered drafts across A → B → A and restart (mounted=%s)", mounted => {
    const session = fixture()
    const a = open(session, "/a")
    const first = a.inline.edit("left-right", 4, 4, [anchor])
    session.actions.setDraftInput("left-right", undefined, [selected], first)
    session.actions.setDraftMentionedWorkspaceFiles([mention])
    session.actions.setDraftSkill(skill)
    a.inline.rememberSelection("left-right", 1, 6)
    const original = [...values.values()][0]
    if (!mounted) a.stop()
    const b = open(session, "/b")
    a.stop()
    expect(session.state()).toMatchObject({ draftInput: "", draftAttachments: [], draftInline: undefined,
      draftMentionedWorkspaceFiles: [], draftSkill: null })
    expect(b.inline.semanticParts("left-right")).toBeUndefined()
    const attachmentId = crypto.randomUUID()
    const other = { ...file, attachmentId, draftJobId: attachmentId, draftJobWorkspace: "/b", content: "second" }
    const second = b.inline.edit("left-right", 5, 5, [{ type: "attachment", attachmentId }])
    session.actions.setDraftInput("left-right", undefined, [other], second)
    expect(compileAttachmentMessageV2(b.inline.parts("left-right"), session.state().draftAttachments).message)
      .toContain("left-\n\n核验.csv\nsecond\n\nright")
    expect([...values.values()]).toContain(original)
    const returned = open(session, "/a")
    b.stop()
    expect(session.state()).toMatchObject({ draftInput: "left-right", draftAttachments: [selected],
      draftMentionedWorkspaceFiles: [mention], draftSkill: { ...skillIdentity, restored: true } })
    expect(returned.inline.current("left-right")).toEqual({ ...first, start: 1, end: 6 })
    returned.stop()
    expect(session.listeners.size).toBe(0)
    expect([...a.errors, ...b.errors, ...returned.errors]).toEqual([])
    const cold = fixture()
    const reopened = open(cold, "/b")
    expect(cold.state().draftAttachments).toEqual([other])
    expect(reopened.inline.current("left-right")).toEqual(second)
    reopened.stop()
  })

  it("carries plain text between empty directories without persisting it", () => {
    const session = fixture()
    const stop = bindOrdinaryImageDraft(session.context, row, null, vi.fn())
    session.actions.setDraftInput("choose a directory")
    const a = open(session, "/a")
    stop()
    expect(session.state().draftInput).toBe("choose a directory")
    a.stop()
    const b = open(session, "/b")
    expect(session.state().draftInput).toBe("choose a directory")
    expect(values.size).toBe(0)
    b.stop()
  })

  it("restores the last selection on remount only for matching parts", () => {
    const session = fixture(), a = open(session, "/a")
    const initial = a.inline.edit("left-right", 4, 4, [anchor])
    session.actions.setDraftInput("left-right", undefined, [selected], initial)
    a.inline.rememberSelection("left-right", 1, 8)
    a.stop()
    const same = open(session, "/a/")
    expect(same.inline.current("left-right")).toEqual({ ...initial, start: 1, end: 8 })
    same.stop()
    const changed = new InlineComposerSession().edit("left-right", 5, 5, [anchor])
    session.actions.setDraftInput("left-right", undefined, [selected], changed)
    const replaced = open(session, "/a")
    expect(replaced.inline.current("left-right")).toEqual(changed)
    replaced.stop()
  })

  it("isolates an invisible pending anchor and retains an unsaved plain draft in the other directory", () => {
    const session = fixture()
    const jobs = new ComposerFileJobs("switch-a")
    const a = open(session, "/a", jobs)
    jobs.restoreUnready(id, "待重选.csv")
    const only = a.inline.edit("", 0, 0, [anchor])
    session.actions.setDraftInput("", undefined, [], only)
    const b = open(session, "/b")
    expect(session.state().draftInline).toBeUndefined()
    expect(b.inline.parts("")).toEqual([{ type: "text", text: "" }])
    expect(a.inline.onSelectionChange).toBeUndefined()
    jobs.dispose()
    a.stop()
    session.actions.setDraftInput("plain in B")
    const pending = new ComposerFileJobs("switch-a")
    const returned = open(session, "/a", pending)
    b.stop()
    expect(session.state().draftInput).toBe("")
    expect(returned.inline.current("")).toEqual(only)
    expect(pending.snapshot()).toMatchObject([{ id, state: "failed" }])
    const back = open(session, "/b")
    returned.stop()
    pending.dispose()
    expect(session.state().draftInput).toBe("plain in B")
    expect(back.inline.semanticParts("plain in B")).toBeUndefined()
    back.stop()
    const cold = fixture(), restarted = new ComposerFileJobs("switch-a")
    const recovered = open(cold, "/a", restarted)
    expect(recovered.inline.current("")).toEqual(only)
    expect(restarted.hasUnresolved()).toBe(true)
    recovered.stop()
    restarted.dispose()
  })

  it("retries a failed save on returning without exposing the failed draft in another workspace", () => {
    const session = fixture(), a = open(session, "/a")
    const initial = a.inline.edit("a", 1, 1, [anchor])
    session.actions.setDraftInput("a", undefined, [selected], initial)
    vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw Error("Quota") })
    session.actions.setDraftInput("ab", undefined, [selected], a.inline.edit("a", 1, 1, [{ type: "text", text: "b" }]))
    expect(a.errors[0]).toContain("暂未保存")
    const b = open(session, "/b")
    expect(session.state().draftAttachments).toEqual([])
    a.stop()
    const returned = open(session, "/a")
    b.stop()
    expect(session.state().draftInput).toBe("ab")
    returned.stop()
    const cold = fixture(), reopened = open(cold, "/a")
    expect(cold.state().draftInput).toBe("ab")
    expect(reopened.inline.parts("ab")).toEqual([{ type: "text", text: "a" }, anchor, { type: "text", text: "b" }])
    reopened.stop()
  })

  it.each([false, true])("migrates only structured numbering and recognizes old outbox receipts (queued=%s)", queued => {
    const first = fixture(), original = open(first, "/a")
    const plain = "😀[附件 1]-right"
    const legacy = "😀[附件 1][附件 1]-right"
    const draft = original.inline.edit(plain, 8, 8, [anchor])
    first.actions.setDraftInput(plain, undefined, [selected], draft)
    original.stop()
    const [key, raw] = [...values.entries()][0]
    const stored = JSON.parse(raw)
    values.set(key, JSON.stringify({ ...stored, text: legacy, inline: { ...draft, start: 11, end: legacy.length } }))
    const cold = fixture()
    const source = imageComposerSource({ ...first.state(), draftInput: legacy }, original.inline.parts(plain))
    if (queued) cold.publish({ queuedMessages: [{ id: crypto.randomUUID(), text: plain,
      created_at: new Date(), updated_at: new Date(), imageDelivery: { workspacePath: "/a", incarnation: "legacy:1", source } }] })
    const reopened = open(cold, "/a")
    if (queued) {
      expect(cold.state()).toMatchObject({ draftInput: "", draftAttachments: [], draftInline: undefined })
      expect(values.has(key)).toBe(false)
      expect(reopened.inline.semanticParts(plain)).toBeUndefined()
    } else {
      expect(cold.state().draftInput).toBe(plain)
      const inline = { ...draft, start: 8, end: plain.length }
      expect(reopened.inline.current(plain)).toEqual(inline)
      expect(JSON.parse(values.get(key)!)).toMatchObject({ text: plain, inline })
    }
    reopened.stop()
  })
})

it("recovers folded text and its UTF-16 selection from one workspace-bound record", async () => {
  const { InlineComposerSession } = await import("./inline-composer-session")
  const { inlineDisplay } = await import("./inline-composer")
  const row: Thread = { thread_id: "inline-paste", created_at: new Date(1), updated_at: new Date(1), status: "idle" }
  const open = (root: string) => {
    const session = fixture()
    session.publish({ workspacePath: root })
    const inline = new InlineComposerSession()
    const close = bindOrdinaryImageDraft(session.context, row, root, error => expect(error).toBeNull(), undefined, inline)
    return { session, inline, close }
  }
  const first = open("/work"), pasted = "界".repeat(1600)
  const next = first.inline.edit("😀", 2, 2, [{ type: "paste", text: pasted }])
  const value = inlineDisplay(next.parts)
  first.session.publish({ draftInput: value })
  first.inline.rememberSelection(value, 1, 2)
  expect(values.size).toBe(1)
  first.close()
  const foreign = open("/other")
  expect(foreign.session.state().draftInput).toBe("")
  foreign.close()
  const cold = open("/work")
  expect(cold.session.state().draftInput).toBe(value)
  expect(cold.inline.current(value)).toMatchObject({ start: 1, end: 2 })
  expect(cold.inline.parts(value)).toEqual([{ type: "text", text: "😀" + pasted }])
  cold.close()
})

it("restores cold ordinary image drafts only to their incarnation and workspace and clears a consumed draft", () => {
  const row: Thread = { thread_id: "img-thread", created_at: new Date(1), updated_at: new Date(1), status: "idle" }
  const image = { filename: "pic.png", filePath: "", content: "", size: 10, mimeType: "image/webp",
    truncated: false, image: { filename: "pic.png", width: 2, height: 2, draftWorkspace: "/original",
      id: "10000000-2000-4000-8000-000000000123" } }
  function open(thread: Thread, root: string) {
    const session = fixture()
    session.publish({ workspacePath: root })
    const errors: string[] = []
    const close = bindOrdinaryImageDraft(session.context, thread, root, error => { if (error) errors.push(error) })
    return { session, close, errors }
  }
  const original = open(row, "/original")
  const images = [1, 2, 3, 4].map(index => ({ ...image, image: { ...image.image, id: `10000000-2000-4000-8000-00000000012${index}` } }))
  const report = { ...file, filename: "signed.docx", textSource: { firstAuthorOffset: 0 }, sourceSeal: "main-issued-proof",
    embeddedImageCount: 1, embeddedImages: [image.image] }
  const scan = { ...report, filename: "scan.docx", content: "", truncated: true, previewOrigin: "c".repeat(64),
    fairText: true as const, selectionEntry: "ordinary" as const, draftImageOnly: true as const,
    selection: { entry: "ordinary" as const, text: "auto" as const, figures: [1] },
    draftTextToken: crypto.randomUUID(), attachmentId: crypto.randomUUID(),
    textSource: { firstAuthorOffset: null }, embeddedImages: [{ ...image.image, id: crypto.randomUUID() }] }
  original.session.publish({ draftInput: "compare", draftAttachments: [report, scan, ...images] })
  original.close()
  expect(values.size).toBe(1)
  expect(original.errors).toEqual([])
  const detached = open(row, "/different")
  expect(detached.session.state().draftAttachments).toEqual([])
  detached.close()
  const recreated = open({ ...row, created_at: new Date(2) }, "/original")
  expect(recreated.session.state().draftAttachments).toEqual([])
  recreated.close()
  const recovered = open(row, "/original")
  expect(recovered.session.state().draftAttachments).toEqual([report, scan, ...images])
  expect(recovered.session.state().draftInput).toBe("compare")
  recovered.session.publish({ draftAttachments: [], draftInput: "" })
  expect(values.size).toBe(0)
  recovered.close()
})

it.each(["before selecting a file", "while the only file is pending"])("recovers a question typed %s without a ready attachment", when => {
  const row: Thread = { thread_id: "pending-job", created_at: new Date(1), updated_at: new Date(1), status: "idle" }
  let pending = false
  const listeners = new Set<() => void>()
  const jobs = { hasUnresolved: () => pending, subscribe: (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  } }
  const changed = (blocked: boolean) => { pending = blocked; for (const listener of listeners) listener() }
  const open = (workspace: string, thread = row) => {
    const session = fixture()
    session.publish({ workspacePath: workspace })
    const close = bindOrdinaryImageDraft(session.context, thread, workspace, () => {}, jobs)
    return { session, close }
  }
  const draft = open("/work")
  if (when === "before selecting a file") draft.session.publish({ draftInput: "Compare these findings" })
  changed(true)
  if (when !== "before selecting a file") draft.session.publish({ draftInput: "Compare these findings" })
  expect(draft.session.state().draftAttachments).toEqual([])
  draft.close()
  const other = open("/elsewhere")
  expect(other.session.state().draftInput).toBe("")
  other.close()
  const reopened = open("/work")
  expect(reopened.session.state().draftInput).toBe("Compare these findings")
  changed(true) // A cancelled row stays visible and blocks sending until removed or reselected.
  changed(false)
  expect(reopened.session.state().draftInput).toBe("Compare these findings")
  expect([...values.entries()].some(([key, value]) => key.includes("/work") && value.includes("Compare these findings"))).toBe(false)
  reopened.session.publish({ draftInput: "" })
  reopened.close()
  const fresh = open("/work")
  expect(fresh.session.state().draftInput).toBe("")
  fresh.close()
})

it("restores a ready text job with its selection ID and workspace identity after renderer restart", () => {
  const row: Thread = { thread_id: "job-draft", created_at: new Date(1), updated_at: new Date(1), status: "idle" }
  const selected = { ...file, draftJobId: "10000000-2000-4000-8000-000000000125", draftJobAttempt: 2,
    draftWorkspaceJob: "/work/report.txt", draftJobWorkspace: "/work", previewImageBytes: [] }
  const first = fixture()
  first.publish({ workspacePath: "/work" })
  const close = bindOrdinaryImageDraft(first.context, row, "/work", () => {})
  first.publish({ draftAttachments: [selected] })
  close()
  const reopened = fixture()
  reopened.publish({ workspacePath: "/work" })
  const finish = bindOrdinaryImageDraft(reopened.context, row, "/work", () => {})
  expect(reopened.state().draftAttachments).toEqual([selected])
  reopened.publish({ draftAttachments: [] })
  expect(values.size).toBe(0)
  finish()
  reopened.publish({ workspacePath: "/different", draftAttachments: [selected] })
  const switched = bindOrdinaryImageDraft(reopened.context, row, "/different", () => {})
  expect(reopened.state().draftAttachments).toEqual([])
  switched()
})

it("recovers a crash after the complete outbox was saved but before its image composer was cleared", () => {
  const row: Thread = { thread_id: "interrupted", created_at: new Date(1), updated_at: new Date(1), status: "idle" }
  const image: FileAttachment = { filename: "figure.png", filePath: "", content: "", size: 10,
    mimeType: "image/webp", truncated: false, image: { filename: "figure.png", width: 2, height: 2, draftWorkspace: "/work",
      id: "10000000-2000-4000-8000-000000000123" } }
  const original = fixture()
  original.publish({ workspacePath: "/work" })
  const close = bindOrdinaryImageDraft(original.context, row, "/work", () => {})
  original.publish({ draftInput: "问题", draftAttachments: [image] })
  const source = imageComposerSource(original.state())
  close()
  const durable = { id: "1880a326-a5f0-4869-a8cc-89ec9fee814b", text: "问题",
    created_at: new Date(), updated_at: new Date(), chatImages: [{ id: image.image!.id, filename: image.filename, slot: 0 }],
    imageDelivery: { workspacePath: "/work", incarnation: "legacy:1", source } }
  const restored = fixture()
  restored.publish({ workspacePath: "/work", queuedMessages: [durable] })
  const unsubscribe = bindOrdinaryImageDraft(restored.context, row, "/work", () => {})
  expect(restored.state().draftInput).toBe("")
  expect(restored.state().draftAttachments).toEqual([])
  expect(restored.state().queuedMessages).toEqual([durable])
  expect(values.size).toBe(0)
  unsubscribe()
})

describe("drafts that remain with an unlinked native thread", () => {
  const ref: BotOrdinaryThreadRef = {
    kind: "local_thread", threadId: "unlinked-original", incarnation: { token: "original-token", legacyCreatedAt: 10 }
  }
  const link = {
    bot: { id: "owner", hostId: "local" },
    work: { id: "old-work", botId: "owner", threadId: ref.threadId, audienceKey: "desktop",
      conversation: { ref, origin: "existing", state: "bound" } }
  } as BotWorkConversationResolution
  const row: Thread = { thread_id: ref.threadId, status: "idle", created_at: new Date(10),
    updated_at: new Date(11), metadata: { cmb_thread_incarnation: "original-token" } }
  const quote: BotMessageReply = { id: "ref", ordinal: 2, role: "assistant", text: "原结论" }
  const attachment = { ...file, botInputId: "input-10000000-2000-4000-8000-000000000000" }
  const workspaceFile: MentionedWorkspaceFile = {
    id: "source.txt", displayPath: "source.txt", workspaceFilePath: "source.txt",
    absolutePath: "/work/source.txt", workspaceKey: "/work", filename: "source.txt"
  }
  const payload = { draftInput: "继续核对", draftAttachments: [attachment],
    draftMentionedWorkspaceFiles: [workspaceFile], draftBotReplyTo: quote }

  const linkRequest = { id: "natural-link", action: "link" as const, threadId: ref.threadId,
    incarnation: ref.incarnation }

  it.each([true, false])("recovers a detached mixed draft against the ordinary receipt (accepted=%s)", async accepted => {
    const { inlineDisplay } = await import("./inline-composer")
    const workspacePath = "/work"
    const scoped = { ...row, metadata: { ...row.metadata, workspacePath } }
    const original = fixture()
    original.publish(payload)
    preserveLinkComposerDraft(original.context, ref, workspacePath)
    const open = () => {
      const ordinary = fixture()
      ordinary.publish({ workspacePath })
      const close = bindDetachedBotThreadDraft(ordinary.context, ref.threadId, scoped,
        error => expect(error).toBeNull(), vi.fn())!
      return { ...ordinary, close }
    }
    const first = open()
    const image = { filename: "图.png", width: 2, height: 2, draftWorkspace: workspacePath, id: crypto.randomUUID() }
    const id = crypto.randomUUID()
    const direct = { ...file, filename: image.filename, filePath: "", content: "", mimeType: "image/webp", image,
      draftJobId: id, draftJobAttempt: 2, attachmentId: id }
    const report = { ...file, filename: "report.docx", sourceSeal: "proof", embeddedImageCount: 1,
      embeddedImages: [{ ...image, id: crypto.randomUUID() }], attachmentId: crypto.randomUUID(),
      figureAnchors: [{ index: 0, start: 0, end: 3 }] }
    const inline = { version: 2 as const, parts: [{ type: "text" as const, text: payload.draftInput },
      { type: "attachment" as const, attachmentId: report.attachmentId },
      { type: "attachment" as const, attachmentId: id }], start: 0, end: 1 }
    first.actions.setDraftInput(inlineDisplay(inline.parts), undefined, [attachment, report, direct], inline)
    expect(() => preserveLinkComposerDraft(first.context, ref, workspacePath)).toThrow("包含图片")
    first.close()
    const cold = fixture()
    const previous = values.get(botThreadDraftKey(ref.threadId))
    const wrong = vi.fn()
    expect(bindDetachedBotThreadDraft(cold.context, ref.threadId, row, wrong, vi.fn())).toBeUndefined()
    expect(wrong).toHaveBeenCalledWith(expect.stringContaining("其他工作区"))
    expect(cold.state().draftAttachments).toEqual([])
    expect(() => preserveLinkComposerDraft(cold.context, ref, "/other")).toThrow("其他工作区")
    expect(() => preserveLinkComposerDraft(cold.context, ref, workspacePath)).toThrow("包含图片")
    expect(values.get(botThreadDraftKey(ref.threadId))).toBe(previous)

    const scope = { kind: "thread" as const, threadId: ref.threadId, workspacePath }
    const key = JSON.stringify(["default", ref.threadId, workspacePath, scope, ref.incarnation])
    const ticket = { attachmentId: id, attempt: 2, token: "cold-ack" }
    values.set(FILE_JOB_DRAFT_PREFIX + key, JSON.stringify([{ id, attempt: 2, filename: image.filename,
      state: "saving", receiptScope: scope, receiptToken: ticket.token }]))
    const lookup = vi.fn(async () => accepted ? [id] : [])
    const cancel = vi.fn(async () => undefined)
    vi.stubGlobal("window", { api: { file: { acceptedJobIds: lookup, cancelJob: cancel } } })
    const reopened = open()
    expect(reopened.state()).toMatchObject({ draftAttachments: [attachment, report, direct], draftInline: inline,
      draftBotReplyTo: quote, draftMentionedWorkspaceFiles: [workspaceFile] })
    const jobs = new ComposerFileJobs(key)
    jobs.configure({ key, scope, holds: proof => holdsFileJob(reopened.state().draftAttachments, proof),
      budget: () => ({ bytes: 0, count: 0, images: 0, chars: 0 }), publish: vi.fn(),
      retract: (job, attempt) => reopened.actions.setDraftAttachments(reopened.state().draftAttachments
        .filter(item => !matchesDraftJob(item, job, attempt))) })
    await jobs.recoverHandoffs()
    expect(lookup).toHaveBeenCalledWith(scope, [ticket])
    expect(jobs.snapshot()[0].state).toBe(accepted ? "ready" : "failed")
    expect(cancel).toHaveBeenCalledTimes(accepted ? 0 : 1)
    jobs.dispose()
    reopened.close()
    const after = open()
    expect(after.state().draftAttachments).toEqual(accepted ? [attachment, report, direct] : [attachment, report])
    after.actions.setDraftInput(payload.draftInput, undefined, [attachment])
    after.close()
    const last = open()
    expect(last.state()).toMatchObject(payload)
    last.close()
  })

  it("propagates detached save failures synchronously and rolls back ordinary text ownership on relink", () => {
    const original = fixture()
    original.publish(payload)
    preserveLinkComposerDraft(original.context, ref)
    const ordinary = fixture()
    const saveError = vi.fn()
    const close = bindDetachedBotThreadDraft(ordinary.context, ref.threadId, row, saveError, vi.fn())!
    const fixed = { ...file, attachmentId: crypto.randomUUID(), draftJobId: crypto.randomUUID(), draftJobAttempt: 1 }
    const textFile = { ...fixed, draftTextToken: crypto.randomUUID(), fairText: true as const, previewOrigin: "c".repeat(64),
      selectionEntry: "ordinary" as const, selection: { entry: "ordinary" as const, text: "auto" as const, figures: [] },
      sourceSeal: "a".repeat(64) }
    vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw Error("Quota") })
    ordinary.actions.setDraftAttachments([attachment, textFile])
    expect(saveError).toHaveBeenLastCalledWith(expect.stringContaining("暂未保存"))
    ordinary.actions.setDraftAttachments([attachment])
    expect(saveError).toHaveBeenLastCalledWith(null)
    ordinary.actions.setDraftAttachments([attachment, textFile])
    close()
    const key = botThreadDraftKey(ref.threadId)
    const before = values.get(key)
    const scope = { kind: "thread", threadId: ref.threadId, workspacePath: null }
    for (const surface of ["default", "requirement-session", "harness-project", "harness-feature-session"]) {
      const jobs = FILE_JOB_DRAFT_PREFIX + JSON.stringify([surface, ref.threadId, null, scope, ref.incarnation])
      values.set(jobs, JSON.stringify([{ id: textFile.draftJobId, filename: file.filename,
        attempt: 1, state: "saving", receiptToken: "pending" }]))
      expect(() => preserveLinkComposerDraft(fixture().context, ref, null)).toThrow("未确认的附件")
      expect(values.get(key)).toBe(before)
      values.delete(jobs)
    }
    const rollback = preserveLinkComposerDraft(fixture().context, ref, null)
    expect(JSON.parse(values.get(key)!).draft.attachments[1].originalUnavailable).toBe(true)
    rollback?.()
    expect(values.get(key)).toBe(before)
    preserveLinkComposerDraft(fixture().context, ref, null)
    const linked = fixture()
    const stop = bindBotConversationDraft(linked.context, "local", "owner", ref.threadId,
      error => expect(error).toBeNull(), "new-work", ref)
    expect(linked.state().draftAttachments).toEqual([attachment, { ...fixed, originalUnavailable: true }])
    stop()
  })

  it("rejects linking a selected passage instead of transferring its original draft text", () => {
    const original = fixture()
    original.publish({ draftInput: "read", draftAttachments: [
      { ...file, selectionEntry: "ordinary", selection: { entry: "ordinary", text: "tail", figures: [] } }
    ] })
    expect(() => preserveLinkComposerDraft(original.context, ref)).toThrow("无法转交")
  })

  it.each(["\\", "\r", "\n"])("links a POSIX name containing %j as a path-free excerpt", async separator => {
    const { botDraftExcerpts, parseBotExcerpts } = await import("../../../shared/bots/attachment-excerpts")
    const filename = "报告" + separator + ".txt"
    const original = { ...file, filename, filePath: "/private/" + filename, mimeType: "text/plain" }
    const source = fixture()
    source.publish({ draftInput: "inspect", draftAttachments: [original] })
    preserveLinkComposerDraft(source.context, ref)
    const linked = fixture()
    const stop = bindBotConversationDraft(linked.context, "local", "owner", ref.threadId,
      error => expect(error).toBeNull(), "old-work", ref)
    try {
      const { excerpts } = botDraftExcerpts(linked.state().draftAttachments)
      expect(excerpts).toMatchObject([{ filename: "报告_.txt", content: original.content }])
      expect(excerpts![0]).not.toHaveProperty("filePath")
      expect(parseBotExcerpts(excerpts)).toEqual({ excerpts })
      expect(original.filename).toBe(filename)
      expect(() => parseBotExcerpts([{ ...excerpts![0], filename: original.filename }])).toThrow("摘要")
    } finally {
      stop()
    }
  })

  it("transfers only genuine anchors through link and cold detach and keeps typed labels literal", async () => {
    const { inlineDisplay } = await import("./inline-composer")
    const { loadBotEditorLayout } = await import("./bot-editor-layout")
    const id = "10000000-2000-4000-8000-000000000126"
    const part = { type: "attachment" as const, attachmentId: id }
    const inline = { version: 2 as const, parts: [{ type: "text" as const, text: "😀[附件 1]" }, part,
      { type: "paste" as const, text: "尾部".repeat(600) }], start: 0, end: 0 }
    const source = fixture()
    source.publish({ draftInput: inlineDisplay(inline.parts), draftInline: inline,
      draftAttachments: [{ ...file, attachmentId: id }] })
    preserveLinkComposerDraft(source.context, ref)
    const linked = fixture()
    const stop = bindBotConversationDraft(linked.context, "local", "owner", ref.threadId, error => expect(error).toBeNull(), "old-work", ref)
    const plain = "😀[附件 1]" + "尾部".repeat(600)
    expect(linked.state().draftInput).toBe(plain)
    expect(loadBotEditorLayout("private:" + ref.threadId, plain)?.parts).toContainEqual(part)
    expect(linked.state().draftAttachments[0].originalUnavailable).toBe(true)
    stop()
    const detached = fixture()
    const close = bindDetachedBotThreadDraft(detached.context, ref.threadId, row, error => expect(error).toBeNull(), () => {})!
    expect(detached.state().draftInline?.parts).toEqual(inline.parts)
    expect(detached.state().draftInput).toBe(inlineDisplay(inline.parts))
    close()
  })

  it("parks a cold ordinary draft for the matching workspace before a Bot association", async () => {
    const { InlineComposerSession } = await import("./inline-composer-session")
    const { inlineDisplay } = await import("./inline-composer")
    const source = fixture()
    source.publish({ workspacePath: "/project" })
    const session = new InlineComposerSession()
    const close = bindOrdinaryImageDraft(source.context, row, "/project", error => expect(error).toBeNull(), undefined, session)
    const id = "10000000-2000-4000-8000-000000000127"
    const draft = session.edit("AB", 1, 1, [{ type: "attachment", attachmentId: id }])
    source.publish({ draftInput: inlineDisplay(draft.parts), draftInline: draft, draftAttachments: [{ ...file, attachmentId: id }] })
    close()
    expect(preserveLinkComposerDraft(fixture().context, ref, "/other")).toBeUndefined()
    const rollback = preserveLinkComposerDraft(fixture().context, ref, "/project")
    expect(rollback).toBeTypeOf("function")
    rollback?.()
    expect(hasBotThreadDraft(ref.threadId)).toBe(false)
    preserveLinkComposerDraft(fixture().context, ref, "/project")
    const bot = fixture()
    const release = bindBotConversationDraft(bot.context, "local", "owner", ref.threadId, error => expect(error).toBeNull(), "old-work", ref)
    expect(bot.state().draftInput).toBe("AB")
    expect(bot.state().draftAttachments.map(item => item.attachmentId)).toEqual([id])
    release()
  })

  it("keeps the last readable record when folded pastes exceed the draft limit", async () => {
    const { inlineDisplay } = await import("./inline-composer")
    const input = fixture()
    const inline = new InlineComposerSession()
    const errors = vi.fn()
    const close = bindOrdinaryImageDraft(input.context, row, null, errors, undefined, inline)
    for (let i = 0; i < 6; i++) {
      const text = input.state().draftInput
      const draft = inline.edit(text, text.length, text.length, [
        { type: "paste", text: "界".repeat(175_000) }
      ])
      input.publish({ draftInput: inlineDisplay(draft.parts), draftInline: draft })
      if (i < 5) expect(errors).toHaveBeenLastCalledWith(null)
    }
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining("草稿过大"))
    expect(input.state().draftInline?.parts).toHaveLength(6)
    close()
    const cold = fixture()
    const stop = bindOrdinaryImageDraft(cold.context, row, null, error => expect(error).toBeNull())
    expect(cold.state().draftInline?.parts).toHaveLength(5)
    stop()
  })

  function associationFixture() {
    const original = fixture()
    const queuedMessages: QueuedMessage[] = []
    const get = vi.fn<(threadId: string) => Promise<Thread | null>>(async () => row)
    const finish = vi.fn<(id: string, error?: string) => Promise<void>>(async () => {})
    const refresh = vi.fn(async () => {})
    vi.stubGlobal("window", { api: { threads: { get } } })
    const actions = { ...original.actions, setQueueAutoDrainSuppressed: vi.fn() }
    const context = {
      ...original.context,
      getThreadState: () => ({ ...original.state(), queuedMessages }),
      getThreadActions: () => actions
    } as unknown as Parameters<typeof completeBotConversationTransition>[0]
    return { original, context, get, finish, refresh,
      complete: (signal?: AbortSignal) => completeBotConversationTransition(context, linkRequest, finish, refresh, signal) }
  }

  it.each(["hot", "cold", "lost reply"])("never revives a consumed ordinary draft on unlink (%s)", async mode => {
    const { clearBotEditorLayout } = await import("./bot-editor-layout")
    const f = associationFixture()
    const id = "10000000-2000-4000-8000-000000000128"
    const stage = (session: ReturnType<typeof fixture>, root: string | null, context = session.context) => {
      session.publish({ workspacePath: root })
      const inline = new InlineComposerSession()
      const stop = bindOrdinaryImageDraft(context, row, root, error => expect(error).toBeNull(), undefined, inline)
      const layout = inline.edit("AB", 1, 1, [{ type: "attachment", attachmentId: id }])
      session.publish({ draftInput: "AB", draftInline: layout, draftAttachments: [{ ...file, attachmentId: id }] })
      return stop
    }
    stage(fixture(), "/unrelated")()
    const unrelated = [...values]
    const close = mode === "hot" ? stage(f.original, null, f.context) : stage(fixture(), null)
    const before = [...values]
    if (mode !== "hot") close()
    f.finish.mockRejectedValueOnce(new Error("rejected"))
    await expect(f.complete()).rejects.toThrow("rejected")
    expect([...values]).toEqual(before)
    if (mode === "lost reply") {
      f.get.mockResolvedValueOnce(row).mockResolvedValueOnce({
        ...row, metadata: { ...row.metadata, botLocalConversation: true }
      })
      f.finish.mockRejectedValueOnce(new Error("lost"))
      await expect(f.complete()).rejects.toThrow("lost")
    } else await f.complete()
    close()
    const bot = fixture()
    const release = bindBotConversationDraft(bot.context, "local", "owner", ref.threadId,
      error => expect(error).toBeNull(), "old-work", ref)
    expect(bot.state().draftAttachments[0].attachmentId).toBe(id)
    clearBotEditorLayout("private:" + ref.threadId)
    bot.actions.setDraftInput("", undefined, [])
    preserveUnlinkComposerDraft(bot.context, link)
    release()
    expect([...values]).toEqual(unrelated)
    const reopened = fixture()
    const stop = bindOrdinaryImageDraft(reopened.context, row, null, error => expect(error).toBeNull())
    expect(reopened.state()).toMatchObject({ draftInput: "", draftAttachments: [] })
    stop()
  })

  it("parks a resident ordinary composer before committing a natural link and restores it after a cold start", async () => {
    const f = associationFixture()
    f.original.publish({ ...payload, draftSkill: skill })
    f.finish.mockImplementationOnce(async () => {
      expect(hasBotThreadDraft(ref.threadId)).toBe(true)
      expect(f.original.listeners.size).toBe(0)
    })
    await f.complete()
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(linkRequest.id)
    expect(f.get).toHaveBeenCalledExactlyOnceWith(ref.threadId)
    const cold = fixture()
    const unbind = bindBotConversationDraft(cold.context, "local", "owner", ref.threadId, vi.fn(), "old-work", ref)
    expect(cold.state()).toMatchObject({ ...payload, draftSkill: { ...skillIdentity, restored: true }, messages: [] })
    unbind()

    preserveUnlinkComposerDraft(fixture().context, link)
    const ordinary = fixture()
    const stop = bindDetachedBotThreadDraft(ordinary.context, ref.threadId, row, vi.fn(), vi.fn())!
    expect(ordinary.state()).toMatchObject({ ...payload, draftSkill: { ...skillIdentity, restored: true }, messages: [] })
    stop()
  })

  it("retains the browser choice and its send payload through cold association and unlink", async () => {
    const f = associationFixture()
    f.original.publish({ draftInput: "打开原网页", draftBuiltinBrowser: true })
    await f.complete()
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(linkRequest.id)

    const cold = fixture()
    const unbind = bindBotConversationDraft(cold.context, "local", "owner", ref.threadId, vi.fn(), "old-work", ref)
    expect(cold.state()).toMatchObject({ draftInput: "打开原网页", draftBuiltinBrowser: true, draftSkill: null })
    unbind()

    preserveUnlinkComposerDraft(fixture().context, link)
    const ordinary = fixture()
    const stop = bindDetachedBotThreadDraft(ordinary.context, ref.threadId, row, vi.fn(), vi.fn())!
    expect(ordinary.state()).toMatchObject({ draftInput: "打开原网页", draftBuiltinBrowser: true, draftSkill: null })
    const { draftInput: text, draftBuiltinBrowser: builtinBrowser } = ordinary.state()
    const queued: QueuedMessage = { id: "unsent", text, builtinBrowser, created_at: new Date(1), updated_at: new Date(1) }
    expect(getQueuedModelContent(queued)).toContain("<builtin-browser-instructions>")
    expect(getQueuedModelContent(queued)).toContain("打开原网页")
    stop()
  })

  it("preserves a browser-only composer and clears it when the detached chip is removed", async () => {
    const f = associationFixture()
    f.original.actions.setDraftBuiltinBrowser(true)
    await f.complete()
    expect(hasBotThreadDraft(ref.threadId)).toBe(true)

    const cold = fixture()
    const leave = bindBotConversationDraft(cold.context, "local", "owner", ref.threadId, vi.fn(), "old-work", ref)
    expect(cold.state()).toMatchObject({ draftInput: "", draftBuiltinBrowser: true })
    leave()

    const detached = fixture()
    const consumed = vi.fn()
    const unbind = bindDetachedBotThreadDraft(detached.context, ref.threadId, row, vi.fn(), consumed)!
    expect(detached.state().draftBuiltinBrowser).toBe(true)
    expect(consumed).not.toHaveBeenCalled()
    detached.actions.setDraftBuiltinBrowser(false)
    expect(consumed).toHaveBeenCalledOnce()
    expect(hasBotThreadDraft(ref.threadId)).toBe(false)
    unbind()
  })

  it.each(["txt", "csv"])("preserves the ordinary parser's full truncated %s attachment through association", async extension => {
    const bytes = new TextEncoder().encode("field,value\n".repeat(10_000)).buffer
    const attachment = await parseFileBytes(`reading.${extension}`, bytes, 96_000)
    expect(attachment.truncated).toBe(true)
    expect(attachment.content.length).toBeGreaterThan(95_900)
    expect(attachment.content.length).toBeLessThanOrEqual(96_000)
    const f = associationFixture()
    f.original.publish({ draftInput: "Use this attachment", draftAttachments: [attachment], draftSkill: skill })
    await f.complete()
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(linkRequest.id)
    const textOnly = { ...attachment, originalUnavailable: true as const }
    expect(f.original.state().draftAttachments).toEqual([textOnly])
    const cold = fixture()
    const unbind = bindBotConversationDraft(cold.context, "local", "owner", ref.threadId, vi.fn(), "old-work", ref)
    expect(cold.state()).toMatchObject({ draftInput: "Use this attachment", draftAttachments: [textOnly],
      draftSkill: { ...skillIdentity, restored: true } })
    unbind()
    const stored = [...values.values()]
    cold.actions.setDraftAttachments([{ ...attachment, content: "x".repeat(96_001) }])
    expect(saveBotConversationDraft(cold.context, "local", "owner", ref.threadId, "old-work")).toContain("暂未保存")
    expect([...values.values()]).toEqual(stored)
  })

  it("marks only unretained files and keeps their text without treating an old path as a Bot attachment", async () => {
    const f = associationFixture()
    f.original.publish({ ...payload, draftAttachments: [file, attachment] })
    await f.complete()
    const attachments = f.original.state().draftAttachments
    expect(attachments[0]).toEqual({ ...file, originalUnavailable: true })
    expect(attachments[1]).toBe(attachment)
    expect(botInputFileIds(attachments)).toEqual([attachment.botInputId])
    expect(buildAttachmentMessageParts(attachments)).toEqual(buildAttachmentMessageParts([file, attachment]))

    const { attachmentModelBlocks, attachmentDisplayPrefix } = buildAttachmentMessageParts(attachments, true)
    const [plainTextBlock, retainedBlock] = attachmentModelBlocks.trim().split("\n\n<attachment")
    expect(plainTextBlock).toContain("Only extracted text is available. The original file version was not retained.")
    expect(plainTextBlock).toContain(file.content)
    expect(plainTextBlock).not.toContain(file.filePath)
    expect(retainedBlock).toContain(`input_id="${attachment.botInputId}"`)
    expect(retainedBlock).toContain(`path="${attachment.filePath}"`)
    expect(attachmentDisplayPrefix).toBe(buildAttachmentMessageParts([file, attachment]).attachmentDisplayPrefix)

    const draft = queueBotChatDraft({
      addQueuedMessage: (_draft, persisted) => persisted?.(null),
      deleteQueuedMessage: vi.fn()
    }, "Read this", attachments)
    expect(getQueuedBotMessageInput(draft)).toEqual({
      message: `Read this${attachmentModelBlocks}`,
      inputFileIds: [attachment.botInputId]
    })
  })

  it("leaves empty or stale associations and cancelled checks out of draft storage", async () => {
    const empty = associationFixture()
    await empty.complete()
    expect(empty.finish).toHaveBeenCalledExactlyOnceWith(linkRequest.id)
    expect(values.size).toBe(0)

    const stale = associationFixture()
    stale.original.publish({ ...payload, draftSkill: skill })
    stale.get.mockResolvedValueOnce({ ...row, metadata: { cmb_thread_incarnation: "replacement" } })
    await stale.complete()
    expect(stale.finish).toHaveBeenCalledExactlyOnceWith(linkRequest.id, expect.stringContaining("身份已变化"))
    expect(values.size).toBe(0)

    const cancelled = associationFixture()
    cancelled.original.publish({ ...payload, draftSkill: skill })
    const controller = new AbortController()
    cancelled.get.mockImplementationOnce(async () => {
      controller.abort()
      return row
    })
    await cancelled.complete(controller.signal)
    expect(cancelled.finish).not.toHaveBeenCalled()
    expect(cancelled.original.state()).toMatchObject({ ...payload, draftSkill: skill })
    expect(values.size).toBe(0)
  })

  it("restores the prior record on a rejected link and keeps it on a committed link with a lost response", async () => {
    const f = associationFixture()
    const key = botThreadDraftKey(ref.threadId)
    const unrelatedKey = botThreadDraftKey("another-thread")
    values.set(unrelatedKey, "unrelated record")
    const previous = fixture()
    const unbind = bindBotConversationDraft(previous.context, "local", "owner", ref.threadId, vi.fn(), "old-work", ref)
    previous.publish({ draftInput: "Previous text" })
    unbind()
    const stored = values.get(key)
    const original = { ...payload, draftSkill: skill, draftAttachments: [file, attachment] }
    f.original.publish(original)
    f.finish.mockRejectedValueOnce(new Error("原目录已失效"))
    await expect(f.complete()).rejects.toThrow("原目录已失效")
    expect(values.get(key)).toBe(stored)
    expect(values.get(unrelatedKey)).toBe("unrelated record")
    expect(f.original.state()).toMatchObject(original)

    f.get.mockResolvedValueOnce(row).mockResolvedValueOnce({
      ...row, metadata: { ...row.metadata, botLocalConversation: true }
    })
    f.finish.mockRejectedValueOnce(new Error("关联回执未送达"))
    await expect(f.complete()).rejects.toThrow("关联回执未送达")
    expect(JSON.parse(values.get(key)!).draft).toMatchObject({ text: payload.draftInput, skill: skillIdentity,
      attachments: [{ ...file, originalUnavailable: true }, attachment] })
    expect(f.original.state().draftAttachments).toEqual([{ ...file, originalUnavailable: true }, attachment])
    expect(values.get(unrelatedKey)).toBe("unrelated record")
  })

  it("declines association if the composer cannot be stored", async () => {
    const f = associationFixture()
    f.original.publish({ ...payload, draftSkill: skill })
    vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw new Error("Quota exceeded") })
    await f.complete()
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(linkRequest.id, expect.stringContaining("草稿暂未保存"))
    expect(f.refresh).not.toHaveBeenCalled()
    expect(f.original.state()).toMatchObject({ ...payload, draftSkill: skill })
  })

  it("leaves a different incarnation's record and edits made during a failed association untouched", async () => {
    const f = associationFixture()
    f.original.publish({ ...payload, draftSkill: skill })
    const key = botThreadDraftKey(ref.threadId)
    const otherIncarnation = JSON.stringify({ incarnation: { token: "other", legacyCreatedAt: 10 },
      draft: { version: 2, text: "Other conversation", attachments: [] } })
    values.set(key, otherIncarnation)
    await f.complete()
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(linkRequest.id, expect.stringContaining("其他会话身份"))
    expect(values.get(key)).toBe(otherIncarnation)

    values.delete(key)
    f.finish.mockImplementationOnce(async () => {
      const current = JSON.parse(values.get(key)!)
      values.set(key, JSON.stringify({ ...current, draft: { ...current.draft, text: "Newer draft" } }))
      throw new Error("关联未完成")
    })
    await expect(f.complete()).rejects.toThrow("关联未完成")
    expect(JSON.parse(values.get(key)!).draft.text).toBe("Newer draft")
  })

  it("requires cancelling a restored reply before sending a new ordinary excerpt after unlink", () => {
    const original = fixture()
    const unbind = bindBotConversationDraft(original.context, "local", "owner", ref.threadId,
      error => expect(error).toBeNull(), "old-work", ref)
    original.publish({ draftInput: "检查末段", draftBotReplyTo: quote })
    unbind()
    preserveUnlinkComposerDraft(fixture().context, link)

    const ordinary = fixture()
    const close = bindDetachedBotThreadDraft(ordinary.context, ref.threadId, row,
      error => expect(error).toBeNull(), vi.fn())!
    const attachmentId = crypto.randomUUID()
    ordinary.actions.setDraftAttachments([{ ...file, attachmentId, fairText: true,
      sourceSeal: "a".repeat(64), draftTextToken: crypto.randomUUID(), selectionEntry: "ordinary",
      selection: { entry: "ordinary", text: "tail", figures: [] } }])
    const restored = (): QueuedMessage => {
      const { draftInput: text, draftAttachments: files, draftBotReplyTo } = ordinary.state()
      return { id: "new", text, created_at: new Date(1), updated_at: new Date(1),
        botReplyTo: draftBotReplyTo ?? undefined, attachmentInputs: {
          userText: text, files, allowTextOnly: false,
          partsV2: [{ type: "text", text }, { type: "attachment", attachmentId }]
        } }
    }
    expect(restored().botReplyTo).toEqual(quote)
    expect(() => getQueuedModelContent(restored())).toThrow("移除引用")
    const side = { ...restored(), botReplyTo: undefined, attachmentSideReferences: [{ text: quote.text }] }
    expect(() => getQueuedModelContent(side, "workbench", "verified")).toThrow("移除引用")
    expect(getQueuedModelContent(side, "bot", "verified")).toContain(quote.text)
    ordinary.actions.setDraftBotReplyTo(null)
    close()
    const cold = fixture()
    const stop = bindDetachedBotThreadDraft(cold.context, ref.threadId, row,
      error => expect(error).toBeNull(), vi.fn())!
    expect(cold.state().draftBotReplyTo).toBeNull()
    expect(cold.state().draftAttachments[0].selection?.text).toBe("tail")
    expect(getQueuedModelContent(restored())).toBe("检查末段\n\n核验.csv\namount\n38.55")
    stop()
  })

  it("keeps the exact unsent selection and other composer fields across cold unlink", () => {
    const original = fixture()
    const unbind = bindBotConversationDraft(original.context, "local", "owner", ref.threadId, vi.fn(), "old-work", ref)
    original.publish({ ...payload, draftSkill: skill })
    unbind()
    const parked = fixture()
    preserveUnlinkComposerDraft(parked.context, link)
    const ordinary = fixture()
    const consumed = vi.fn()
    const stop = bindDetachedBotThreadDraft(ordinary.context, ref.threadId, row, vi.fn(), consumed)!
    expect(ordinary.state()).toMatchObject({ ...payload, draftSkill: { ...skillIdentity, restored: true } })
    const saved = JSON.parse(values.get(botThreadDraftKey(ref.threadId))!)
    expect(saved.draft.skill).toEqual(skillIdentity)

    const replacement = { ...skill, path: "/other/check-data/SKILL.md" }
    expect(findEnabledSkillSelection(ordinary.state().draftSkill!, [replacement], new Set())).toBeUndefined()
    expect(findEnabledSkillSelection(ordinary.state().draftSkill!, [skill], new Set(["check-data"]))).toBeUndefined()
    expect(consumed).not.toHaveBeenCalled()
    expect(ordinary.state().draftSkill).toEqual({ ...skillIdentity, restored: true })
    expect(JSON.parse(values.get(botThreadDraftKey(ref.threadId))!).draft.skill).toEqual(skillIdentity)

    const current = { ...skill, description: "Current skill metadata" }
    expect(findEnabledSkillSelection(ordinary.state().draftSkill!, [replacement, current], new Set())).toBe(current)
    ordinary.actions.setDraftSkill(null)
    expect(JSON.parse(values.get(botThreadDraftKey(ref.threadId))!).draft).not.toHaveProperty("skill")
    expect(ordinary.state()).toMatchObject(payload)
    stop()
  })

  it("migrates a cold work draft and restores it in the same native thread without dispatching", () => {
    const previous = fixture()
    previous.publish(payload)
    expect(saveBotConversationDraft(previous.context, "local", "owner", ref.threadId, "old-work")).toBeNull()
    const cold = fixture()
    preserveUnlinkComposerDraft(cold.context, link)
    preserveUnlinkComposerDraft(cold.context, link)
    expect(cold.state().draftInput).toBe("")
    expect(loadBotConversationDraft("local", "owner", "old-work").draft).toBeUndefined()
    expect(hasBotThreadDraft(ref.threadId)).toBe(true)
    expect(values.size).toBe(1)
    const ordinary = fixture()
    expect(bindDetachedBotThreadDraft(ordinary.context, ref.threadId, {
      ...row, metadata: { ...row.metadata, botWorkId: "old-work" }
    }, vi.fn(), vi.fn())).toBeUndefined()
    expect(bindDetachedBotThreadDraft(ordinary.context, ref.threadId, {
      ...row, metadata: { cmb_thread_incarnation: "replacement-token" }
    }, vi.fn(), vi.fn())).toBeUndefined()
    const consumed = vi.fn()
    const unbind = bindDetachedBotThreadDraft(ordinary.context, ref.threadId, row, vi.fn(), consumed)!
    expect(ordinary.state()).toMatchObject(payload)
    expect(consumed).not.toHaveBeenCalled()
    unbind()
    const rebound = fixture()
    const stop = bindBotConversationDraft(rebound.context, "local", "owner", ref.threadId, vi.fn(), "new-work", ref)
    expect(rebound.state()).toMatchObject(payload)
    rebound.publish({ draftInput: "", draftAttachments: [], draftMentionedWorkspaceFiles: [], draftBotReplyTo: null })
    stop()
    expect(bindDetachedBotThreadDraft(fixture().context, ref.threadId, row, vi.fn(), vi.fn())).toBeUndefined()
    expect(values.size).toBe(0)
  })

  it("leaves the legacy draft intact when moving fails and does not restore it after a successful ordinary send", () => {
    const previous = fixture()
    previous.publish(payload)
    expect(saveBotConversationDraft(previous.context, "local", "owner", ref.threadId, "old-work")).toBeNull()
    vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw new Error("Quota exceeded") })
    expect(() => preserveUnlinkComposerDraft(fixture().context, link)).toThrow("未保存")
    expect(loadBotConversationDraft("local", "owner", "old-work").draft?.text).toBe(payload.draftInput)
    expect(hasBotThreadDraft(ref.threadId)).toBe(false)
    preserveUnlinkComposerDraft(fixture().context, link)
    const ordinary = fixture()
    const consumed = vi.fn()
    const stop = bindDetachedBotThreadDraft(ordinary.context, ref.threadId, row, vi.fn(), consumed)!
    expect(ordinary.state()).toMatchObject(payload)
    ordinary.publish({ draftInput: "", draftAttachments: [], draftMentionedWorkspaceFiles: [], draftBotReplyTo: null })
    expect(consumed).toHaveBeenCalledOnce()
    ordinary.publish({ draftInput: "new ordinary draft" })
    stop()
    expect(values.has(botThreadDraftKey(ref.threadId))).toBe(false)
    expect(loadBotConversationDraft("local", "owner", "old-work").draft).toBeUndefined()
  })
})

describe("private Bot drafts in the original ThreadContext", () => {
  it("saves browser selection changes and keeps a restored skill and browser mutually exclusive", () => {
    const original = fixture()
    const stop = bindBotConversationDraft(original.context, "local", "owner", "main-thread", vi.fn())
    original.actions.setDraftBuiltinBrowser(true)
    expect(loadBotConversationDraft("local", "owner").draft).toMatchObject({ text: "", builtinBrowser: true })
    stop()

    const returned = fixture()
    const leave = bindBotConversationDraft(returned.context, "local", "owner", "main-thread", vi.fn())
    expect(returned.state().draftBuiltinBrowser).toBe(true)
    // The composer selects a skill before clearing the previous browser chip.
    returned.actions.setDraftSkill(skill)
    const stored = loadBotConversationDraft("local", "owner").draft
    expect(stored?.skill).toEqual(skillIdentity)
    expect(stored).not.toHaveProperty("builtinBrowser")
    returned.actions.setDraftBuiltinBrowser(false)
    leave()

    const reopened = fixture()
    restoreBotConversationDraft(reopened.context, "local", "owner", "main-thread")
    expect(reopened.state()).toMatchObject({ draftSkill: { ...skillIdentity, restored: true }, draftBuiltinBrowser: false })
    reopened.actions.setDraftSkill(null)
    reopened.actions.setDraftBuiltinBrowser(true)
    const unbind = bindBotConversationDraft(reopened.context, "local", "owner", "main-thread", vi.fn())
    expect(loadBotConversationDraft("local", "owner").draft?.builtinBrowser).toBe(true)
    reopened.actions.setDraftBuiltinBrowser(false)
    expect(loadBotConversationDraft("local", "owner").draft).toBeUndefined()
    unbind()
  })

  it("does not restore an older draft over a resident browser-only composer", () => {
    const older = fixture()
    older.publish({ draftInput: "older text", draftSkill: skill })
    expect(saveBotConversationDraft(older.context, "local", "owner", "main-thread")).toBeNull()

    const resident = fixture()
    resident.actions.setDraftBuiltinBrowser(true)
    const unbind = bindBotConversationDraft(resident.context, "local", "owner", "main-thread", vi.fn())
    expect(resident.state()).toMatchObject({ draftInput: "", draftBuiltinBrowser: true, draftSkill: null })
    expect(loadBotConversationDraft("local", "owner").draft).toMatchObject({ text: "", builtinBrowser: true })
    unbind()
  })

  it("persists and restores a skill-only draft after the Bot conversation reopens", () => {
    const original = fixture()
    const stop = bindBotConversationDraft(original.context, "local", "owner", "main-thread", vi.fn())
    original.actions.setDraftSkill(skill)
    expect(loadBotConversationDraft("local", "owner").draft?.skill).toEqual(skillIdentity)
    stop()

    const reopened = fixture()
    const unbind = bindBotConversationDraft(reopened.context, "local", "owner", "main-thread", vi.fn())
    expect(reopened.state()).toMatchObject({ draftInput: "", draftSkill: { ...skillIdentity, restored: true } })
    reopened.actions.setDraftSkill(null)
    expect(loadBotConversationDraft("local", "owner").draft).toBeUndefined()
    unbind()
  })

  it("restores the origin draft after switching to a peer's approval conversation and back", () => {
    const original = fixture()
    const leaveOrigin = bindBotConversationDraft(original.context, "local", "origin-bot", "origin-thread", vi.fn())
    original.actions.setDraftInput("未发送的补充说明")
    original.actions.setDraftAttachments([file])
    leaveOrigin()

    const peer = fixture()
    const leavePeer = bindBotConversationDraft(peer.context, "local", "peer-bot", "peer-thread", vi.fn())
    expect(peer.state()).toMatchObject({ draftInput: "", draftAttachments: [] })
    peer.actions.setDraftInput("同伴会话中的草稿")
    leavePeer()

    const returned = fixture()
    const unbind = bindBotConversationDraft(returned.context, "local", "origin-bot", "origin-thread", vi.fn())
    expect(returned.state()).toMatchObject({ draftInput: "未发送的补充说明", draftAttachments: [file] })
    unbind()
  })

  it("keeps a work draft when its thread cleanup publishes an empty state", () => {
    const f = fixture()
    const threadId = "retired-work-thread"
    vi.stubGlobal("window", { localStorage: globalThis.localStorage })
    const unbind = bindBotConversationDraft(f.context, "local", "a", threadId, vi.fn(), "work")
    f.publish({ draftInput: "keep until work deletion commits" })
    applyCommittedThreadDeletion(threadId)
    f.publish({ draftInput: "" })
    expect(loadBotConversationDraft("local", "a", "work").draft?.text).toBe(
      "keep until work deletion commits"
    )
    unbind()
  })

  it("clears only the work draft acknowledged by the workbench delete handler", async () => {
    const botId = "owner", workId = "target", threadId = "workbench-deletion-target"
    const f = fixture()
    f.publish({ draftInput: "Private draft", draftAttachments: [file] })
    saveBotConversationDraft(f.context, "local", botId, threadId, workId)
    saveBotConversationDraft(f.context, "local", botId, "other-work-thread", "other-work")
    saveBotConversationDraft(f.context, "local", botId, "bot-thread")
    const deleteThread = vi.fn(async () => ({ deletedWork: { botId, workId } }))
    vi.stubGlobal("window", { localStorage: globalThis.localStorage, api: { threads: { delete: deleteThread } } })

    await useAppStore.getState().deleteThread(threadId)

    expect(deleteThread).toHaveBeenCalledExactlyOnceWith(threadId, undefined)
    expect(loadBotConversationDraft("local", botId, workId)).toEqual({})
    expect(loadBotConversationDraft("local", botId, "other-work").draft?.attachments).toEqual([file])
    expect(loadBotConversationDraft("local", botId).draft?.text).toBe("Private draft")
  })

  it("preserves picker references through an unsent draft restart and subsequent queue submission", () => {
    const first = fixture(), selected = { ...file, botInputId: "input-11111111-1111-1111-1111-111111111111" }
    first.actions.setDraftInput("Use this design")
    first.actions.setDraftAttachments([selected])
    expect(saveBotConversationDraft(first.context, "local", "a", "thread-a")).toBeNull()
    const cold = fixture()
    expect(restoreBotConversationDraft(cold.context, "local", "a", "thread-a")).toBeNull()
    expect(botInputFileIds(cold.state().draftAttachments)).toEqual([selected.botInputId])
    const queued = queueBotChatDraft({
      addQueuedMessage: (_draft, persisted) => persisted?.(null),
      deleteQueuedMessage: vi.fn()
    }, cold.state().draftInput, cold.state().draftAttachments)
    expect(getQueuedBotMessageInput(queued).inputFileIds).toEqual([selected.botInputId])
    const beforeInvalid = [...values.values()]
    cold.actions.setDraftAttachments([{ ...selected, botInputId: "invalid" }])
    expect(saveBotConversationDraft(cold.context, "local", "a", "thread-a")).toContain("暂未保存")
    expect([...values.values()]).toEqual(beforeInvalid)
  })
  it("restores legacy mention drafts as unchanged plain text without input identity bindings", () => {
    const key = 'cmb-bot-conversation-draft-v1:["local","a","work"]'
    const text = "@FI-1024-CLEAN-DS"
    values.set(
      key,
      JSON.stringify({
        version: 1,
        text,
        attachments: [],
        mentions: [
          { start: 0, end: text.length, botId: "old-selected-peer", label: "FI-1024-CLEAN-DS" }
        ]
      })
    )
    const f = fixture()
    expect(restoreBotConversationDraft(f.context, "local", "a", "thread", "work")).toBeNull()
    expect(f.state().draftInput).toBe(text)
    expect(f.state().draftBotMentions).toBeUndefined()
    expect(saveBotConversationDraft(f.context, "local", "a", "thread", "work")).toBeNull()
    expect(JSON.parse(values.get(key)!)).not.toHaveProperty("mentions")
  })
  it("retains reply-only drafts, attachments and cancellation through the existing observer", () => {
    const f = fixture()
    const unbind = bindBotConversationDraft(f.context, "local", "a", "t", vi.fn())
    const reply: BotMessageReply = { id: "m1", ordinal: 5, role: "assistant", text: "合计 41" }
    f.actions.setDraftBotReplyTo(reply)
    const cold = fixture()
    restoreBotConversationDraft(cold.context, "local", "a", "t")
    expect(cold.state().draftBotReplyTo).toEqual(reply)
    f.actions.setDraftInput("核对附件")
    f.actions.setDraftAttachments([file])
    f.actions.setDraftBotReplyTo(null)
    const restored = fixture()
    restoreBotConversationDraft(restored.context, "local", "a", "t")
    expect(restored.state()).toMatchObject({
      draftInput: "核对附件",
      draftAttachments: [file],
      draftBotReplyTo: null
    })
    unbind()
  })
  it("keeps main and work drafts, references and retained attachments separate across pruning and remount", () => {
    const main = fixture(),
      work = fixture()
    main.actions.setDraftInput("Main draft")
    work.actions.setDraftInput("Work draft")
    work.actions.setDraftAttachments([file])
    saveBotConversationDraft(main.context, "local", "a", "main")
    saveBotConversationDraft(work.context, "local", "a", "work-thread", "work-id")
    pruneBotConversationDrafts("local", ["a"])
    const restoredMain = fixture(),
      restoredWork = fixture()
    restoreBotConversationDraft(restoredMain.context, "local", "a", "main")
    restoreBotConversationDraft(restoredWork.context, "local", "a", "work-thread", "work-id")
    expect(restoredMain.state()).toMatchObject({ draftInput: "Main draft", draftAttachments: [] })
    expect(restoredWork.state()).toMatchObject({
      draftInput: "Work draft",
      draftAttachments: [file]
    })
    const another = fixture()
    restoreBotConversationDraft(another.context, "local", "a", "other-thread", "other-id")
    expect(another.state().draftInput).toBe("")
  })
  it("restores a work's selected @file across navigation and snapshots it only on send", async () => {
    const first = fixture()
    const workspacePath = "/workspace"
    const selection = toMentionedWorkspaceFile({
      id: "/核验.csv",
      displayPath: "核验.csv",
      workspaceFilePath: "/核验.csv",
      filename: "核验.csv"
    }, workspacePath)
    const leave = bindBotConversationDraft(first.context, "local", "a", "work-thread", vi.fn(), "work-id")
    first.actions.setDraftMentionedWorkspaceFiles([selection])
    expect(loadBotConversationDraft("local", "a", "work-id").draft).toMatchObject({
      text: "",
      attachments: [],
      workspaceFiles: [selection]
    })
    first.actions.setDraftInput("核对合计")
    leave()

    const main = fixture()
    restoreBotConversationDraft(main.context, "local", "a", "main-thread")
    expect(main.state().draftMentionedWorkspaceFiles).toEqual([])
    const returned = fixture()
    const stop = bindBotConversationDraft(returned.context, "local", "a", "work-thread", vi.fn(), "work-id")
    expect(returned.state()).toMatchObject({
      draftInput: "核对合计",
      draftAttachments: [],
      draftMentionedWorkspaceFiles: [selection]
    })

    const snapshot = { ...file, botInputId: "input-11111111-1111-1111-1111-111111111111" }
    const readWorkspaceAttachment = vi.fn(async () => snapshot)
    const resolve = (root: string) => resolveAtFileAttachments({
      rawMessage: returned.state().draftInput,
      attachments: returned.state().draftAttachments,
      mentionedFiles: returned.state().draftMentionedWorkspaceFiles,
      workspacePath: root,
      workspaceFiles: [],
      maxAttachments: 3,
      maxTotalChars: 24_000,
      readWorkspaceFile: vi.fn(),
      readWorkspaceAttachment
    })
    await expect(resolve("/other-workspace")).rejects.toThrow("工作区已变更")
    expect(readWorkspaceAttachment).not.toHaveBeenCalled()
    await expect(resolve(workspacePath)).resolves.toMatchObject({ attachments: [snapshot] })
    expect(readWorkspaceAttachment).toHaveBeenCalledExactlyOnceWith("/核验.csv", 24_000)

    returned.actions.setDraftInput("")
    returned.actions.setDraftMentionedWorkspaceFiles([])
    expect(loadBotConversationDraft("local", "a", "work-id")).toEqual({})
    stop()
  })
  it("initializes the original queue and history before any restored composer action", () => {
    const f = fixture()
    f.actions.setDraftInput("Saved")
    saveBotConversationDraft(f.context, "local", "a", "t")
    const cold = fixture()
    const order: string[] = []
    cold.context.initializeThread = () => {
      order.push("initialize")
    }
    const write = cold.actions.setDraftInput
    cold.actions.setDraftInput = (text) => {
      order.push("draft")
      write(text)
    }
    restoreBotConversationDraft(cold.context, "local", "a", "t")
    expect(order).toEqual(["initialize", "draft"])
    expect(cold.state().draftInput).toBe("Saved")
  })
  it("restores unsent text and retained files after a cold reload, then removes consumed content", () => {
    const first = fixture()
    const stop = bindBotConversationDraft(first.context, "local", "a", "thread-a", vi.fn())
    first.actions.setDraftInput("核对这份文件")
    first.actions.setDraftAttachments([file])
    const writes = vi.mocked(localStorage.setItem).mock.calls.length
    first.publish({ messages: [] })
    first.publish({ messages: [] })
    expect(localStorage.setItem).toHaveBeenCalledTimes(writes)
    stop()
    expect(first.listeners.size).toBe(0)
    const cold = fixture()
    const unsubscribe = bindBotConversationDraft(cold.context, "local", "a", "thread-a", vi.fn())
    expect(cold.state()).toMatchObject({ draftInput: "核对这份文件", draftAttachments: [file] })
    cold.actions.setDraftInput("")
    cold.actions.setDraftAttachments([])
    unsubscribe()
    const afterSend = fixture()
    restoreBotConversationDraft(afterSend.context, "local", "a", "thread-a")
    expect(afterSend.state()).toMatchObject({ draftInput: "", draftAttachments: [] })
  })

  it("lets new chat restore before merging and keeps hosts, private Bots and in-memory edits separate", () => {
    const original = fixture()
    original.actions.setDraftInput("Old")
    original.actions.setDraftAttachments([file])
    saveBotConversationDraft(original.context, "local", "a", "t")
    const newChat = fixture()
    restoreBotConversationDraft(newChat.context, "local", "a", "t")
    newChat.actions.setDraftInput(newChat.state().draftInput + "\nNew")
    saveBotConversationDraft(newChat.context, "local", "a", "t")
    const cold = fixture()
    restoreBotConversationDraft(cold.context, "local", "a", "t")
    expect(cold.state()).toMatchObject({ draftInput: "Old\nNew", draftAttachments: [file] })
    cold.actions.setDraftInput("Newer local edit")
    restoreBotConversationDraft(cold.context, "local", "a", "t")
    expect(cold.state().draftInput).toBe("Newer local edit")
    for (const [host, bot] of [
      ["remote", "a"],
      ["local", "b"]
    ]) {
      const other = fixture()
      restoreBotConversationDraft(other.context, host, bot, "t")
      expect(other.state().draftInput).toBe("")
    }
  })

  it("preserves malformed recovery records through mounting, stream updates and unmounting", () => {
    const storageKey = 'cmb-bot-conversation-draft-v1:["local","a"]'
    values.set(storageKey, '{"version":1,"attachments":[{"filePath":null}]}')
    const context = fixture(),
      onError = vi.fn()
    const stop = bindBotConversationDraft(context.context, "local", "a", "t", onError)
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("未能恢复"))
    context.publish({ messages: [] })
    stop()
    expect(values.get(storageKey)).toContain('"filePath":null')
  })

  it("reports quota failure without losing current text or files and retries when the conversation reopens", () => {
    const current = fixture(),
      onError = vi.fn()
    const stop = bindBotConversationDraft(current.context, "local", "a", "t", onError)
    const setter = vi.mocked(localStorage.setItem)
    setter.mockImplementation(() => {
      throw new Error("Quota exceeded")
    })
    current.actions.setDraftInput("Keep")
    current.actions.setDraftAttachments([file])
    expect(current.state()).toMatchObject({ draftInput: "Keep", draftAttachments: [file] })
    expect(onError).toHaveBeenLastCalledWith(expect.stringContaining("未保存"))
    stop()
    setter.mockImplementation((key, value) => {
      values.set(key, value)
    })
    const cleanup = bindBotConversationDraft(current.context, "local", "a", "t", onError)
    expect(onError).toHaveBeenLastCalledWith(null)
    cleanup()
    const cold = fixture()
    restoreBotConversationDraft(cold.context, "local", "a", "t")
    expect(cold.state()).toMatchObject({ draftInput: "Keep", draftAttachments: [file] })
  })

  it("prunes deleted Bot drafts without deleting another host or group record, and unbound updates cannot revive them", () => {
    const removed = fixture()
    const stop = bindBotConversationDraft(removed.context, "prune-local", "removed", "t", vi.fn())
    removed.actions.setDraftInput("Discarded synthetic draft")
    const other = fixture()
    other.actions.setDraftInput("Retained")
    saveBotConversationDraft(other.context, "other-host", "removed", "t")
    const groupKey = 'cmb-bot-group-draft-v1:["prune-local","group"]'
    values.set(groupKey, "group record")
    stop()
    pruneBotConversationDrafts("prune-local", [])
    removed.publish({ messages: [] })
    expect([...values.keys()]).not.toContain(
      'cmb-bot-conversation-draft-v1:["prune-local","removed"]'
    )
    expect(values.has('cmb-bot-conversation-draft-v1:["other-host","removed"]')).toBe(true)
    expect(values.get(groupKey)).toBe("group record")
  })
})


it("persists a selected identity with its draft, but rejects damaged identity/text bindings", () => {
  const f = fixture()
  const mentions = [{ start: 0, end: 2, botId: "peer", label: "乙" }]
  const unbind = bindBotConversationDraft(f.context, "local", "a", "thread", vi.fn())
  f.actions.setDraftBotInput("@乙 你好", mentions)
  f.actions.setDraftAttachments([file])
  const cold = fixture()
  expect(restoreBotConversationDraft(cold.context, "local", "a", "thread")).toBeNull()
  expect(cold.state()).toMatchObject({ draftInput: "@乙 你好", draftBotMentions: mentions, draftAttachments: [file] })
  const key = 'cmb-bot-conversation-draft-v1:["local","a"]'
  const saved = JSON.parse(values.get(key)!)
  values.set(key, JSON.stringify({ ...saved, text: "@甲 你好" }))
  const broken = fixture()
  expect(restoreBotConversationDraft(broken.context, "local", "a", "thread")).toBeTruthy()
  expect(broken.state().draftInput).toBe("")
  unbind()
})

it("keeps a task selection across navigation and removes only the selection on cancel", () => {
  const first = fixture()
  const ref = { botId: "b", workId: "w", parentThreadId: "parent", threadId: "task", title: "原检查" }
  const leave = bindBotConversationDraft(first.context, "local", "b", "parent", vi.fn())
  first.actions.setDraftBotWorkReference(ref)
  leave()
  const next = fixture()
  const stop = bindBotConversationDraft(next.context, "local", "b", "parent", vi.fn())
  expect(next.state().draftBotWorkReference).toEqual(ref)
  next.actions.setDraftInput("检查遗漏")
  next.actions.setDraftBotWorkReference(null)
  stop()
  const restored = loadBotConversationDraft("local", "b")
  expect(restored.draft?.workReference).toBeUndefined()
  expect(restored.draft?.text).toBe("检查遗漏")
})

it("parks text, files, mentions and skill atomically when switching quoted work in the parent", () => {
  const a = { botId: "b", workId: "a", parentThreadId: "parent", threadId: "ta", title: "同名任务" }
  const b = { ...a, workId: "b", threadId: "tb" }
  const first = fixture()
  const leave = bindBotConversationDraft(first.context, "local", "b", "parent", vi.fn())
  const mentions = [{ start: 0, end: 2, botId: "other", label: "乙" }]
  first.actions.setDraftBotInput("@乙 继续核对", mentions)
  first.actions.setDraftAttachments([file])
  first.actions.setDraftSkill(skill)
  expect(referenceBotConversationDraft(first.context, "local", a)).toBeNull()
  expect(first.state().draftSkill).toBe(skill)
  const changes: unknown[] = []
  first.listeners.add(() => changes.push(first.state()))
  expect(referenceBotConversationDraft(first.context, "local", b)).toBeNull()
  expect(changes).toHaveLength(1)
  expect(first.state()).toMatchObject({ draftBotWorkReference: b, draftInput: "", draftAttachments: [],
    draftSkill: null, draftBotMentions: undefined, draftBotReplyTo: null, draftMentionedWorkspaceFiles: [] })
  first.actions.setDraftInput("B 的补充")
  leave()
  const cold = fixture()
  expect(referenceBotConversationDraft(cold.context, "local", { ...a, title: "改名后" })).toBeNull()
  expect(cold.state()).toMatchObject({ draftInput: "@乙 继续核对", draftBotMentions: mentions, draftAttachments: [file],
    draftSkill: { ...skillIdentity, restored: true }, draftBotWorkReference: { title: "改名后" } })
  expect(referenceBotConversationDraft(cold.context, "local", b)).toBeNull()
  expect(cold.state()).toMatchObject({ draftInput: "B 的补充", draftAttachments: [], draftSkill: null })
  clearBotWorkDrafts("local", "b", a.workId)
  expect(referenceBotConversationDraft(cold.context, "local", a)).toBeNull()
  expect(cold.state()).toMatchObject({ draftInput: "", draftAttachments: [] })
  expect(referenceBotConversationDraft(cold.context, "local", b)).toBeNull()
  expect(cold.state().draftInput).toBe("B 的补充")
})

it("parks project references under their project thread without touching the same Bot's private drafts", () => {
  const a = { botId: "b", workId: "a", parentThreadId: "p", threadId: "ta", title: "A" }
  const b = { ...a, workId: "b", threadId: "tb", title: "B" }
  const personal = fixture()
  personal.actions.setDraftInput("个人草稿")
  saveBotConversationDraft(personal.context, "local", "b", "personal")
  const project = fixture()
  const key = projectBotDraftId("p")
  const leave = bindBotConversationDraft(project.context, "local", "b", "p", vi.fn(), key)
  expect(referenceBotConversationDraft(project.context, "local", a, "p")).toBeNull()
  expect(project.state().draftInput).toBe("")
  project.actions.setDraftInput("项目草稿 A")
  expect(referenceBotConversationDraft(project.context, "local", b, "p")).toBeNull()
  project.actions.setDraftInput("项目草稿 B")
  leave()
  pruneBotConversationDrafts("local", ["b"])
  expect(loadBotConversationDraft("local", "b", key).draft).toMatchObject({ text: "项目草稿 B", workReference: b })
  const cold = fixture()
  expect(referenceBotConversationDraft(cold.context, "local", a, "another")).toContain("所属项目")
  expect(referenceBotConversationDraft(cold.context, "local", a, "p")).toBeNull()
  expect(cold.state()).toMatchObject({ draftInput: "项目草稿 A", draftBotWorkReference: a })
  expect(loadBotConversationDraft("local", "b").draft).toMatchObject({ text: "个人草稿" })
})

it("does not clear the editor if parking a reference fails", () => {
  const current = fixture()
  const a = { botId: "b", workId: "a", parentThreadId: "parent", threadId: "ta", title: "任务 A" }
  current.actions.setDraftInput("不能丢失")
  expect(referenceBotConversationDraft(current.context, "local", a)).toBeNull()
  vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw new Error("quota") })
  expect(referenceBotConversationDraft(current.context, "local", { ...a, workId: "b" })).toContain("草稿")
  expect(current.state()).toMatchObject({ draftInput: "不能丢失", draftBotWorkReference: a })
})
