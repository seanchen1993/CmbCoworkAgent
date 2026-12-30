import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  captureMessageImageHistory,
  captureOrdinaryImageDraft,
  stageOrdinaryDocument,
  stageWorkspaceChatImage
} from "./workspace-chat-image"

const { thread, owner, stage } = vi.hoisted(() => ({
  thread: vi.fn(), owner: vi.fn(), stage: vi.fn()
}))
vi.mock("./db", () => ({ getThreadCore: thread }))
vi.mock("./bots/conversation-link-authority", async importOriginal => ({
  ...await importOriginal<typeof import("./bots/conversation-link-authority")>(), findBotWorkThreadOwner: owner
}))
vi.mock("./chat-images", () => ({ stageChatImage: stage }))
vi.mock("./ordinary-attachment-delivery", () => ({
  ordinaryAttachmentEndpoint: (_thread: string, _scope: unknown, modelId: string) => () =>
    ({ modelId, capability: modelId === "vision" ? "vision" : "text" })
}))

describe("ordinary workspace image attachment", () => {
  let root: string
  const request = () => ({ threadId: "thread", workspacePath: root, filePath: "/chart.png" })
  const sender = vi.fn()
  beforeEach(async () => {
    vi.resetAllMocks()
    root = await mkdtemp(join(tmpdir(), "chat-workspace-"))
    await writeFile(join(root, "chart.png"), Buffer.from([2, 3, 4]))
    thread.mockReturnValue({ created_at: 1, metadata: JSON.stringify({ workspacePath: root }) })
  })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  it("checks the existing draft bytes before reading the next workspace document", async () => {
    const full = 100 * 1024 * 1024
    await writeFile(join(root, "extra.docx"), "bad")
    await expect(stageWorkspaceChatImage({ ...request(), filePath: "/extra.docx",
      existingBytes: full - 2 }, sender, {})).rejects.toThrow("100 MiB")
    await expect(stageWorkspaceChatImage({ ...request(), existingBytes: full - 3 }, sender, {}))
      .resolves.toMatchObject({ imageCount: 1 })
  })

  it.each(["archive.pdf", "slides.pptx"])("strips workspace paths and seals from opaque %s", async filename => {
    const scope = captureOrdinaryImageDraft("thread", root, sender)
    const card = await stageOrdinaryDocument("thread", {
      filename, content: "", filePath: join(root, filename), mimeType: "application/octet-stream",
      size: 3, truncated: false, fileInfoOnly: true, textSource: { firstAuthorOffset: null }
    }, scope)
    expect(card.filePath).toBe("")
    expect(card.sourceSeal).toBeUndefined()
    expect(stage).not.toHaveBeenCalled()
  })

  const projectScopes = [
    { harnessProjectSession: { projectId: "project", kind: "chat" } },
    { harnessFeature: { projectId: "project", slug: "feature" } }
  ]

  it.each([{}, ...projectScopes])("only inspects metadata while typing a document mention %j", async project => {
    thread.mockReturnValue({ created_at: 1, metadata: JSON.stringify({ workspacePath: root, ...project }) })
    await writeFile(join(root, "broken.docx"), "invalid")
    const mention = { ...request(), filePath: "/broken.docx" }
    vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
    try {
      await expect(stageWorkspaceChatImage(mention, sender, { modelId: "text" }))
        .resolves.toMatchObject({ deferredDocument: true, filename: "broken.docx", size: 7, chars: 0 })
      await expect(stageWorkspaceChatImage({ ...mention, existingBytes: 100 * 1024 * 1024 }, sender, {}))
        .rejects.toThrow("100 MiB")
      expect(stage).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each([{}, ...projectScopes])("inspects each authorized draft without publishing pixels %j", async project => {
    thread.mockReturnValue({ created_at: 1, metadata: JSON.stringify({ workspacePath: root, ...project }) })
    for (const modelId of ["text", "vision"]) {
      const result = await stageWorkspaceChatImage(request(), sender, { modelId })
      expect(result).toEqual({ filename: "chart.png", mimeType: "image/png", size: 3, chars: 0,
        firstAuthorOffset: null, imageCount: 1, endpoint: { modelId, capability: modelId } })
    }
    expect(stage).not.toHaveBeenCalled()
    thread.mockReturnValue({ created_at: 1, metadata: JSON.stringify({ workspacePath: root, remoteReadOnly: true }) })
    await expect(stageWorkspaceChatImage(request(), sender, { modelId: "vision" })).rejects.toThrow()
  })

  it.each(projectScopes)(
    "invalidates project scopes after ownership or incarnation changes %j",
    (project) => {
      const row = { created_at: 1, metadata: JSON.stringify({ workspacePath: root, ...project }) }
      thread.mockReturnValue(row)
      const draft = captureOrdinaryImageDraft("thread", root, sender)
      const history = captureMessageImageHistory("thread", root, sender)
      for (const changed of [
        { created_at: 2, metadata: row.metadata },
        { ...row, metadata: JSON.stringify({ workspacePath: root, ...project, botId: "bot" }) },
        {
          ...row,
          metadata: JSON.stringify({ workspacePath: root, ...project, remoteReadOnly: true })
        },
        undefined
      ]) {
        thread.mockReturnValue(changed)
        expect(() => draft.assertCurrent()).toThrow()
        expect(() => history.assertCurrent()).toThrow()
      }
      thread.mockReturnValue(row)
      owner.mockReturnValue({ id: "new-work" })
      expect(() => draft.assertCurrent()).toThrow()
      expect(() => history.assertCurrent()).toThrow()
    }
  )

  it.each(projectScopes)(
    "supports project image drafts, documents and history for %j",
    async (project) => {
      const row = { created_at: 1, metadata: JSON.stringify({ workspacePath: root, ...project }) }
      thread.mockReturnValue(row)
      stage.mockImplementation((_thread, _name, _bytes, guard) => {
        guard.beforePublish()
        return { image: { id: "staged" } }
      })
      const scope = captureOrdinaryImageDraft("thread", root, sender)
      expect(scope.assertCurrent()).toBe(row)
      expect(captureMessageImageHistory("thread", root, sender).assertCurrent()).toBe(row)
      await expect(stageWorkspaceChatImage(request(), sender)).resolves.toEqual({
        image: { id: "staged" }
      })
      const document = await stageOrdinaryDocument(
        "thread",
        {
          filename: "report.docx",
          content: "Project report",
          filePath: "report.docx",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          size: 3,
          truncated: false,
          documentImages: [{ index: 0, sourceIndex: 0, extension: ".png", bytes: new ArrayBuffer(3) }]
        },
        scope
      )
      expect(document.embeddedImages).toHaveLength(1)
      expect(document.embeddedImages?.[0].id).toBe("staged")
    }
  )

  it.each(projectScopes)("rejects restricted owners even with project metadata %j", (project) => {
    for (const restricted of [
      { botId: "bot" },
      { botGroupId: "group" },
      { remoteReadOnly: true },
      { imDeliveryContext: {} },
      { scheduledTaskId: "task" },
      { heartbeat: true },
      { partnerInputOnly: true },
      { threadType: "side" }
    ]) {
      thread.mockReturnValue({
        created_at: 1,
        metadata: JSON.stringify({ workspacePath: root, ...project, ...restricted })
      })
      expect(() => captureOrdinaryImageDraft("thread", root, sender)).toThrow()
      expect(() => captureMessageImageHistory("thread", root, sender)).toThrow()
    }
  })

  it.each(projectScopes)(
    "rejects project workspace changes during decoding for %j",
    async (project) => {
      thread.mockReturnValue({
        created_at: 1,
        metadata: JSON.stringify({ workspacePath: root, ...project })
      })
      stage.mockImplementation((_thread, _name, _bytes, guard) => {
        thread.mockReturnValue({
          created_at: 1,
          metadata: JSON.stringify({ workspacePath: tmpdir(), ...project })
        })
        guard.beforePublish()
      })
      await expect(stageWorkspaceChatImage(request(), sender)).rejects.toThrow("工作区已变更")
    }
  )

  it.each([
    { harnessProjectSession: {} },
    { harnessFeature: { projectId: "project", slug: "" } },
    { ...projectScopes[0], ...projectScopes[1] }
  ])("rejects invalid or ambiguous project metadata %j", (project) => {
    thread.mockReturnValue({
      created_at: 1,
      metadata: JSON.stringify({ workspacePath: root, ...project })
    })
    expect(() => captureOrdinaryImageDraft("thread", root, sender)).toThrow()
    expect(() => captureMessageImageHistory("thread", root, sender)).toThrow()
  })

  it("reads the authorized handle once and stages it in the original thread", async () => {
    stage.mockImplementation((_thread, _name, bytes: ArrayBuffer, guard) => {
      expect([...new Uint8Array(bytes)]).toEqual([2, 3, 4])
      guard.beforePublish()
      return { image: { id: "staged" } }
    })
    await expect(stageWorkspaceChatImage(request(), sender)).resolves.toEqual({ image: { id: "staged" } })
    expect(stage).toHaveBeenCalledWith("thread", "chart.png", expect.any(ArrayBuffer), expect.any(Object))
  })

  it("keeps the original sent image readable across desktop linking and isolates drafts and stale work", () => {
    const metadata = { workspacePath: root, cmb_thread_incarnation: "image-thread" }
    const originalRow = { created_at: 1, metadata: JSON.stringify(metadata) }
    thread.mockReturnValue(originalRow)
    const before = captureMessageImageHistory("thread", root, sender)
    const work = { id: "work", botId: "bot", threadId: "thread", audienceKey: "desktop",
      conversation: { state: "bound", origin: "existing",
        ref: { kind: "local_thread", threadId: "thread", incarnation: { token: "image-thread", legacyCreatedAt: 1 } } } }
    const bound = { ...metadata, botId: "bot", botWorkId: work.id, botHostId: "local",
      botAudienceKey: "desktop", botLocalConversation: true, botWorkOrigin: "existing" }
    thread.mockReturnValue({ created_at: 1, metadata: JSON.stringify(bound) })
    owner.mockReturnValue(work)
    const during = captureMessageImageHistory("thread", root, sender)
    expect(during.assertCurrent().created_at).toBe(1)
    expect(() => before.assertCurrent()).toThrow()
    expect(() => captureOrdinaryImageDraft("thread", root, sender)).toThrow()
    for (const patch of [{ source: { transport: "im" } }, { audienceKey: "im:group" },
      { conversation: { ...work.conversation, state: "detaching" } }]) {
      owner.mockReturnValueOnce({ ...work, ...patch })
      expect(() => during.assertCurrent()).toThrow()
    }
    thread.mockReturnValueOnce({ created_at: 1, metadata: JSON.stringify({ ...bound, botGroupId: "group" }) })
    expect(() => during.assertCurrent()).toThrow()
    thread.mockReturnValue(originalRow)
    owner.mockReturnValue(null)
    expect(() => during.assertCurrent()).toThrow()
    expect(captureMessageImageHistory("thread", root, sender).assertCurrent()).toBe(originalRow)
  })

  it("requires the current root and rejects paths beyond it", async () => {
    await expect(stageWorkspaceChatImage({ ...request(), workspacePath: tmpdir() }, sender)).rejects.toThrow()
    await expect(stageWorkspaceChatImage({ ...request(), filePath: "../other.png" }, sender)).rejects.toThrow()
    expect(stage).not.toHaveBeenCalled()
  })

  it("rejects Bot metadata, linked Bot tasks and source changes during decoding", async () => {
    thread.mockReturnValueOnce({ created_at: 1, metadata: JSON.stringify({ workspacePath: root, botId: "bot" }) })
    await expect(stageWorkspaceChatImage(request(), sender)).rejects.toThrow()
    owner.mockReturnValueOnce({ id: "work" })
    await expect(stageWorkspaceChatImage(request(), sender)).rejects.toThrow()
    expect(stage).not.toHaveBeenCalled()
    stage.mockImplementation((_thread, _name, _bytes, guard) => {
      thread.mockReturnValue({ created_at: 2, metadata: JSON.stringify({ workspacePath: root }) })
      guard.beforePublish()
    })
    await expect(stageWorkspaceChatImage(request(), sender)).rejects.toThrow("会话已变更")
  })
})
