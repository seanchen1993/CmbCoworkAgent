import { describe, expect, it, vi } from "vitest"
import { DesignSessionClient } from "../components/design/session-client"
import {
  createDesignState,
  type DesignGroupApi,
  type DesignSessionApi,
  type DesignSessionChange,
  type DesignSessionSnapshot
} from "../../../shared/managed-design-session"
import type { DesignGoalProjection } from "../../../shared/design-goal"

function snapshot(seq: number, text: string, id = "ds_a"): DesignSessionSnapshot {
  return {
    id,
    seq,
    meta: { id, title: text, createdAt: 1, updatedAt: seq },
    state: { ...createDesignState(), messages: [{ id: "m1", role: "assistant", content: text }] },
    workspacePath: "/workspace",
    activeRunId: null,
    lastSeenSeq: 0
  }
}
function fixture() {
  let listener: (change: DesignSessionChange) => void = () => undefined
  const api: DesignSessionApi = {
    list: vi.fn(async () => []),
    migrate: vi.fn(async () => []),
    create: vi.fn(async () => snapshot(1, "创建")),
    open: vi.fn(async () => snapshot(1, "快照")),
    close: vi.fn(async () => undefined),
    patch: vi.fn(async () => snapshot(2, "修改")),
    start: vi.fn(async () => snapshot(3, "生成")),
    setWorkspace: vi.fn(async () => snapshot(2, "工作目录")),
    retry: vi.fn(async () => snapshot(4, "重试")),
    stop: vi.fn(async () => snapshot(4, "停止")),
    delete: vi.fn(async () => undefined),
    markRead: vi.fn(async () => undefined),
    onChange: vi.fn((callback) => {
      listener = callback
      return () => undefined
    })
  }
  const client = new DesignSessionClient(api)
  const emit = (s: DesignSessionSnapshot) =>
    listener({ id: s.id, seq: s.seq, meta: s.meta, snapshot: s })
  return { api, client, emit, change: (event: DesignSessionChange) => listener(event) }
}

describe("design view reconnect", () => {
  it("keeps durable canvas metadata separate from the lightweight viewport patch", async () => {
    const h = fixture()
    const canvas = { revision: 2, previewRevision: 1, source: "fig" as const }
    await h.client.initialize([])
    h.client.ingest({
      ...snapshot(1, "矢量画布"),
      meta: { ...snapshot(1, "矢量画布").meta, kind: "canvas", canvas },
      state: { ...createDesignState(), canvas }
    })
    const viewport = { x: -200, y: 56, zoom: 1.5 }
    h.change({ id: "ds_a", seq: 2, baseSeq: 1, meta: h.client.get("ds_a")!.meta, uiPatch: { canvasViewport: viewport } })
    expect(h.client.get("ds_a")?.state).toMatchObject({ canvas, canvasViewport: viewport, html: "" })
    expect(h.client.list()[0].kind).toBe("canvas")
  })

  it("updates the live snapshot and gallery on rename and forwards the expected title", async () => {
    const h = fixture()
    h.api.rename = vi.fn(async () => snapshot(2, "新稿名"))
    await h.client.initialize([])
    h.client.ingest(snapshot(1, "旧稿名"))
    await h.client.rename("ds_a", "新稿名", "旧稿名")
    expect(h.api.open).toHaveBeenCalledWith("ds_a", { preserveWorkspace: true })
    expect(h.api.rename).toHaveBeenCalledWith({ id: "ds_a", title: "新稿名", expectedTitle: "旧稿名" })
    expect(h.api.close).toHaveBeenCalledWith("ds_a")
    expect(h.api.markRead).not.toHaveBeenCalled()
    expect(h.client.get("ds_a")?.meta.title).toBe("新稿名")
    expect(h.client.list()[0].title).toBe("新稿名")
    h.emit(snapshot(1, "旧稿名"))
    expect(h.client.get("ds_a")?.meta.title).toBe("新稿名")
  })

  it("coalesces typing including clearing a draft, and flushes before closing a session", async () => {
    vi.useFakeTimers()
    try {
      const h = fixture()
      await h.client.initialize([])
      const first = h.client.patch("ds_a", { inputValue: "草" })
      await vi.advanceTimersByTimeAsync(200)
      const second = h.client.patch("ds_a", { inputValue: "草稿" })
      await vi.advanceTimersByTimeAsync(200)
      const cleared = h.client.patch("ds_a", { inputValue: "" })
      await vi.advanceTimersByTimeAsync(299)
      expect(h.api.patch).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await Promise.all([first, second, cleared])
      expect(h.api.patch).toHaveBeenCalledExactlyOnceWith("ds_a", { inputValue: "" })

      const a = h.client.patch("ds_a", { inputValue: "切换前的草稿" })
      const b = h.client.patch("ds_b", { inputValue: "另一个会话" })
      h.client.close("ds_a")
      await a
      expect(h.api.patch).toHaveBeenCalledTimes(2)
      expect(h.api.patch).toHaveBeenLastCalledWith("ds_a", { inputValue: "切换前的草稿" })
      await h.client.flush("ds_b")
      await b
      expect(h.api.patch).toHaveBeenLastCalledWith("ds_b", { inputValue: "另一个会话" })
      await vi.advanceTimersByTimeAsync(300)
      expect(h.api.patch).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not replay a delayed input draft after sending and clearing the composer", async () => {
    const h = fixture()
    await h.client.initialize([])
    const draft = h.client.patch("ds_a", { inputValue: "发送内容" })
    await h.client.patch("ds_a", {
      inputValue: "",
      messages: [{ role: "user", content: "发送内容" }]
    })
    await draft
    expect(vi.mocked(h.api.patch).mock.calls.map((call) => call[1].inputValue)).toEqual(["发送内容", ""])
  })

  it("abandons an unsent start when navigation invalidates its queued origin", async () => {
    const h = fixture()
    await h.client.initialize([])
    const blockedPatch = Promise.withResolvers<DesignSessionSnapshot>()
    vi.mocked(h.api.patch).mockReturnValueOnce(blockedPatch.promise)
    const draft = h.client.patch("ds_a", { inputValue: "留在原会话" })
    let current = true
    const start = h.client.start({ designSessionId: "ds_a", requestId: "request", kind: "agent",
      prompt: "留在原会话", clearComposerOnStart: true }, () => current)
    current = false
    blockedPatch.resolve(snapshot(2, "留在原会话"))
    await draft
    await expect(start).resolves.toBeUndefined()
    expect(h.api.start).not.toHaveBeenCalled()
    expect(h.api.patch).toHaveBeenCalledExactlyOnceWith("ds_a", { inputValue: "留在原会话" })
  })

  it("flushes navigation edits after a start event without waiting for its IPC reply", async () => {
    const h = fixture()
    await h.client.initialize([])
    await h.client.open("ds_a")
    const reply = Promise.withResolvers<DesignSessionSnapshot>()
    const started = snapshot(3, "生成中")
    started.activeRunId = "run"
    started.state.messages = [{ id: "request", role: "user", content: "发送内容" }]
    vi.mocked(h.api.start).mockImplementationOnce(() => {
      h.emit(started)
      return reply.promise
    })
    const submitted = h.client.patch("ds_a", { inputValue: "发送内容" })
    const starting = h.client.start({
      designSessionId: "ds_a",
      requestId: "request",
      kind: "agent",
      prompt: "发送内容",
      clearComposerOnStart: true
    })
    await submitted
    await h.client.flushEdits("ds_a")
    expect(h.client.get("ds_a")?.activeRunId).toBe("run")
    expect(h.client.get("ds_a")?.state.inputValue).toBe("")
    expect(h.api.patch).toHaveBeenCalledExactlyOnceWith("ds_a", { inputValue: "发送内容" })

    const saving = Promise.withResolvers<DesignSessionChange>()
    h.api.patchUi = vi.fn(() => saving.promise)
    const draft = h.client.patch("ds_a", { inputValue: "下一条草稿" })
    const saved = vi.fn()
    const leaving = h.client.flushEdits("ds_a").then(saved)
    const idle = vi.fn()
    const fullFlush = h.client.flush("ds_a").then(idle)
    await Promise.resolve()
    expect(h.api.patchUi).toHaveBeenCalledExactlyOnceWith("ds_a", { inputValue: "下一条草稿" })
    expect(saved).not.toHaveBeenCalled()
    saving.resolve({ id: "ds_a", seq: 4, baseSeq: 3, meta: started.meta, uiPatch: { inputValue: "下一条草稿" } })
    await Promise.all([leaving, draft])
    expect(saved).toHaveBeenCalledOnce()
    expect(idle).not.toHaveBeenCalled()
    h.client.close("ds_a")
    reply.resolve(started)
    await Promise.all([starting, fullFlush])
    expect(idle).toHaveBeenCalledOnce()
    expect(h.client.get("ds_a")?.state.inputValue).toBe("下一条草稿")
    expect(h.api.patchUi).toHaveBeenCalledOnce()
  })

  it("keeps a new draft saved before a delayed start clears the submitted input", async () => {
    const h = fixture()
    await h.client.initialize([])
    await h.client.open("ds_a")
    const reply = Promise.withResolvers<DesignSessionSnapshot>()
    vi.mocked(h.api.start).mockReturnValueOnce(reply.promise)
    h.api.patchUi = vi.fn(async (id, uiPatch) => {
      const { seq, meta } = h.client.get(id)!
      return { id, seq: seq + 1, baseSeq: seq, meta, uiPatch }
    })
    const starting = h.client.start({
      designSessionId: "ds_a", requestId: "r", kind: "agent", prompt: "已提交", clearComposerOnStart: true
    })
    await Promise.resolve()
    const draft = h.client.patch("ds_a", { inputValue: "新草稿" })
    await h.client.flushEdits("ds_a")
    await draft
    expect(h.client.get("ds_a")?.state.inputValue).toBe("新草稿")
    h.client.close("ds_a")
    const started = snapshot(3, "生成中")
    started.state.messages = [{ id: "r", role: "user", content: "已提交" }]
    reply.resolve(started)
    await starting
    await h.client.flush("ds_a")
    expect(h.client.get("ds_a")?.state.inputValue).toBe("新草稿")
    expect(h.api.patchUi).toHaveBeenCalledTimes(2)
  })

  it.each(["retry", "confirmBrief"] as const)("saves local UI while %s is pending", async (method) => {
    const h = fixture()
    const reply = Promise.withResolvers<DesignSessionSnapshot>()
    h.api[method] = vi.fn(() => reply.promise)
    const running = method === "retry"
      ? h.client.retry("ds_a", "r")
      : h.client.confirmBrief({ sessionId: "ds_a", requestId: "r", skip: true })
    const scroll = h.client.patch("ds_a", { iframeScrollY: 42 })
    await h.client.flushEdits("ds_a")
    await scroll
    expect(h.api.patch).toHaveBeenCalledExactlyOnceWith("ds_a", { iframeScrollY: 42 })
    reply.resolve(snapshot(3, "生成中"))
    await running
  })

  it("notifies once for an IPC reply matching an event and accepts same-seq full open replies", async () => {
    const h = fixture()
    await h.client.initialize([])
    const notify = vi.fn()
    h.client.subscribe(notify)
    h.emit(snapshot(1, "已有内容"))
    h.emit(snapshot(1, "已有内容"))
    expect(notify).toHaveBeenCalledOnce()
    h.change({ id: "ds_a", seq: 2, meta: snapshot(2, "后台元数据").meta })
    vi.mocked(h.api.open).mockResolvedValue(snapshot(2, "完整内容"))
    await h.client.open("ds_a")
    expect(h.client.get("ds_a")!.state.messages[0].content).toBe("完整内容")
    expect(notify).toHaveBeenCalledTimes(3)
  })

  it("accepts a same-seq goal projection push without polling IPC", async () => {
    const h = fixture()
    await h.client.initialize([])
    h.client.ingest(snapshot(1, "设计"))
    const projection = { state: null, events: [], latestCheckpoint: null } as DesignGoalProjection
    h.change({
      id: "ds_a",
      seq: 1,
      meta: h.client.get("ds_a")!.meta,
      snapshot: { ...h.client.get("ds_a")!, goal: projection }
    })
    expect(h.client.get("ds_a")?.goal).toEqual(projection)
    expect(h.api.open).not.toHaveBeenCalled()
  })

  it("keeps parallel metadata updates in place and moves a session only on a new submission", async () => {
    const h = fixture()
    await h.client.initialize([])
    const a = snapshot(1, "A", "ds_a")
    a.meta.lastSubmittedAt = 10
    const b = snapshot(1, "B", "ds_b")
    b.meta.lastSubmittedAt = 20
    h.emit(a)
    h.emit(b)
    for (const [seq, id] of [[2, "ds_a"], [3, "ds_b"], [4, "ds_a"]] as const) {
      const next = snapshot(seq, "持续输出", id)
      h.change({ id, seq, meta: next.meta }) // Also covers legacy metadata without the new field.
      expect(h.client.list().map((entry) => entry.id)).toEqual(["ds_b", "ds_a"])
    }
    a.seq = 5
    a.meta.lastSubmittedAt = 30
    h.emit(a)
    expect(h.client.list().map((entry) => entry.id)).toEqual(["ds_a", "ds_b"])
  })

  it("preserves a live submission and deletion when an older list reply arrives during initialization", async () => {
    const h = fixture()
    let reply!: (index: DesignSessionSnapshot["meta"][]) => void
    vi.mocked(h.api.list).mockImplementation(() => new Promise((resolve) => { reply = resolve }))
    const initializing = h.client.initialize([])
    const a = snapshot(2, "刚提交", "ds_a")
    a.meta.lastSubmittedAt = 30
    h.emit(a)
    const b = snapshot(1, "已删除", "ds_b")
    h.change({ id: b.id, seq: 2, meta: b.meta, deleted: true })
    reply([{ ...a.meta, lastSubmittedAt: 10 }, { ...b.meta, lastSubmittedAt: 20 }])
    await initializing
    expect(h.client.list().map((entry) => entry.id)).toEqual(["ds_a"])
    expect(h.client.list()[0].lastSubmittedAt).toBe(30)
  })

  it("reuses draft HTML for metadata-only updates and fetches a full snapshot after a missing revision", async () => {
    const h = fixture()
    await h.client.initialize([])
    await h.client.open("ds_a")
    const first = snapshot(2, "骨架")
    first.state.draftPreview = {
      runId: "run",
      revision: 1,
      html: "<html>large-draft</html>",
      draftPath: "/draft.html",
      phase: "scaffold",
      status: "building",
      sections: [],
      completedSections: [],
      totalSections: 0,
      tweaks: null,
      createdAt: 1,
      updatedAt: 1
    }
    h.emit(first)
    const metadata = structuredClone(first)
    metadata.seq = 3
    metadata.state.draftPreview!.html = ""
    h.change({
      id: "ds_a",
      seq: 3,
      meta: metadata.meta,
      snapshot: metadata,
      draftHtmlOmitted: true
    })
    expect(h.client.get("ds_a")!.state.draftPreview!.html).toBe("<html>large-draft</html>")
    const full = structuredClone(first)
    full.seq = 5
    full.state.draftPreview!.revision = 2
    full.state.draftPreview!.html = "<html>updated</html>"
    vi.mocked(h.api.open).mockResolvedValue(full)
    const missing = structuredClone(full)
    missing.seq = 4
    missing.state.draftPreview!.html = ""
    h.change({ id: "ds_a", seq: 4, meta: missing.meta, snapshot: missing, draftHtmlOmitted: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(h.client.get("ds_a")!.state.draftPreview!.html).toBe("<html>updated</html>")
  })

  it("registers the stream before fetching a snapshot and keeps events newer than the reply", async () => {
    const h = fixture()
    await h.client.initialize([])
    let reply!: (s: DesignSessionSnapshot) => void
    vi.mocked(h.api.open).mockImplementation(
      () =>
        new Promise((resolve) => {
          reply = resolve
        })
    )
    const opening = h.client.open("ds_a")
    await Promise.resolve()
    h.emit(snapshot(3, "打开期间产生的新消息"))
    reply(snapshot(2, "较旧快照"))
    await opening
    expect(h.client.get("ds_a")!.state.messages[0].content).toBe("打开期间产生的新消息")
    expect(h.api.onChange).toHaveBeenCalledOnce()
  })

  it("does not fetch an already open session twice", async () => {
    const h = fixture()
    await h.client.initialize([])
    await h.client.open("ds_a")
    await h.client.open("ds_a")
    expect(h.api.open).toHaveBeenCalledOnce()
    await h.client.open("ds_a", true)
    expect(h.api.open).toHaveBeenCalledTimes(2)
  })

  it("detaches without stopping and restores messages accumulated while absent", async () => {
    const h = fixture()
    await h.client.initialize([])
    await h.client.open("ds_a")
    const render = vi.fn()
    const unsubscribe = h.client.subscribe(render)
    unsubscribe()
    h.client.close("ds_a")
    h.change({ id: "ds_a", seq: 8, meta: snapshot(8, "后台完成").meta })
    vi.mocked(h.api.open).mockResolvedValue(snapshot(8, "离开期间的消息与结果"))
    await h.client.open("ds_a")
    expect(h.client.get("ds_a")!.state.messages[0].content).toBe("离开期间的消息与结果")
    expect(render).not.toHaveBeenCalled()
    expect(h.api.stop).not.toHaveBeenCalled()
    expect(h.client.list()[0].title).toBe("离开期间的消息与结果")
  })

  it("serializes user input persistence before starting model execution", async () => {
    const h = fixture()
    await h.client.initialize([])
    let save!: () => void
    vi.mocked(h.api.patch).mockImplementation(
      () =>
        new Promise((resolve) => {
          save = () => resolve(snapshot(2, "用户消息"))
        })
    )
    const saving = h.client.patch("ds_a", { messages: [{ role: "user", content: "用户消息" }] })
    const starting = h.client.start({
      designSessionId: "ds_a",
      requestId: "r",
      kind: "agent",
      prompt: "生成"
    })
    await Promise.resolve()
    expect(h.api.start).not.toHaveBeenCalled()
    save()
    await saving
    await starting
    expect(h.api.start).toHaveBeenCalledOnce()
  })

  it("does not execute a queued run when saving its user input fails", async () => {
    const h = fixture()
    await h.client.initialize([])
    vi.mocked(h.api.patch).mockRejectedValue(new Error("保存失败"))
    const saving = h.client.patch("ds_a", { inputValue: "草稿" })
    const starting = h.client.start({
      designSessionId: "ds_a",
      requestId: "r",
      kind: "agent",
      prompt: "生成"
    })
    await expect(saving).rejects.toThrow("保存失败")
    await expect(starting).rejects.toThrow("保存失败")
    expect(h.api.start).not.toHaveBeenCalled()
  })

  it("ignores late snapshots and metadata after a deletion", async () => {
    const h = fixture()
    await h.client.initialize([])
    h.emit(snapshot(3, "旧记录"))
    h.change({ id: "ds_a", seq: 5, meta: snapshot(5, "").meta, deleted: true })
    h.emit(snapshot(4, "迟到记录"))
    expect(h.client.get("ds_a")).toBeUndefined()
    expect(h.client.list()).toHaveLength(0)
  })

  it("does not let an older open reply detach a newer subscription", async () => {
    const h = fixture()
    await h.client.initialize([])
    let first!: (s: DesignSessionSnapshot) => void
    vi.mocked(h.api.open).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          first = resolve
        })
    )
    const old = h.client.open("ds_a")
    await Promise.resolve()
    h.client.close("ds_a")
    vi.mocked(h.api.open).mockResolvedValue(snapshot(5, "新打开"))
    await h.client.open("ds_a")
    first(snapshot(1, "旧打开"))
    await old
    expect(h.api.close).toHaveBeenCalledTimes(1)
    expect(h.client.get("ds_a")!.seq).toBe(5)
  })
})

it("merges lightweight UI broadcasts and replies once and reopens when its base is missing", async () => {
  const h = fixture()
  await h.client.initialize([])
  await h.client.open("ds_a")
  const cached = h.client.get("ds_a")!
  const listener = vi.fn()
  h.client.subscribe(listener)
  const delta: DesignSessionChange = { id: "ds_a", baseSeq: cached.seq, seq: cached.seq + 1, meta: cached.meta, uiPatch: { zoom: 75 } }
  h.api.patchUi = vi.fn(async () => { h.change(delta); return delta })
  await h.client.patch("ds_a", { zoom: 75 })
  expect(h.api.patch).not.toHaveBeenCalled()
  expect(h.client.get("ds_a")?.state.zoom).toBe(75)
  expect(h.client.get("ds_a")?.state.messages).toBe(cached.state.messages)
  expect(listener).toHaveBeenCalledTimes(1)
  h.change({ ...delta, baseSeq: 9, seq: 10 })
  await Promise.resolve()
  expect(h.api.open).toHaveBeenCalledTimes(2)
})

it("serializes page-image chips as IDs and user metadata only", async () => {
  const { designPageAssetRequest } = await import("../components/design/session-client")
  const assetId = "a".repeat(64)
  const asset = { assetId, relativeSrc: "./assets/user/logo-aaaaaaaaaaaa.png", filename: "标志.png", mimeType: "image/png" as const,
    width: 120, height: 40, bytes: 345, role: "brand-logo" as const, note: "导航栏" }
  expect(designPageAssetRequest([asset, asset])).toEqual({
    pageAssetIds: [assetId], pageAssetNotes: { [assetId]: { role: "brand-logo", note: "导航栏" } }
  })
  expect(designPageAssetRequest([])).toEqual({})
})


it("serializes settings with the latest server revision before starting a run", async () => {
  const h = fixture()
  await h.client.initialize([])
  h.client.ingest(snapshot(1, "快照"))
  const calls: number[] = []
  h.api.patchSettings = vi.fn(async ({ expectedRevision, patch }) => {
    calls.push(expectedRevision)
    return {
      ...snapshot(expectedRevision + 2, "设置"),
      settingsRevision: expectedRevision + 1,
      settings: { memoryEnabled: true, outputStyle: "default", ...patch }
    }
  })
  const first = h.client.patchSettings("ds_a", { memoryEnabled: true })
  const second = h.client.patchSettings("ds_a", { outputStyle: "learning" })
  await Promise.all([first, second])
  expect(calls).toEqual([0, 1])
  expect(h.client.get("ds_a")?.settings).toEqual({ memoryEnabled: true, outputStyle: "learning" })
})

describe("design group directory", () => {
  const group = {
    id: "g", title: "分组", createdAt: 1, updatedAt: 2, sortOrder: 1, pinned: false,
    defaultDesignSystemId: null, defaultWorkspaceParentPath: null, defaultModelId: null,
    defaultRequirementContext: null, defaultOutputMode: "html" as const,
    childCount: 0, runningCount: 0, approvalCount: 0, unreadCount: 0, lastActivityAt: 2
  }
  type Directory = Awaited<ReturnType<NonNullable<DesignSessionApi["listGroups"]>>>
  function grouped() {
    const h = fixture()
    let groups!: (event: Directory) => void
    h.api.onGroupsChanged = vi.fn(callback => { groups = callback; return () => {} })
    h.api.listGroups = vi.fn(async () => ({ revision: 1, groups: [group] }))
    return { ...h, groups: (event: Directory) => groups(event) }
  }

  it("subscribes to both streams before either fetch, then migrates without reviving deleted records", async () => {
    const h = grouped()
    const deferred = Promise.withResolvers<Directory>()
    vi.mocked(h.api.listGroups!).mockReturnValue(deferred.promise)
    const seed = snapshot(1, "legacy")
    vi.mocked(h.api.migrate).mockResolvedValue([seed.meta])
    const init = h.client.initialize([seed])
    for (const subscribe of [h.api.onGroupsChanged, h.api.onChange]) {
      expect(subscribe).toHaveBeenCalledBefore(vi.mocked(h.api.list))
      expect(subscribe).toHaveBeenCalledBefore(vi.mocked(h.api.listGroups!))
    }
    const live = { revision: 3, groups: [{ ...group, title: "改名" }] }
    const listener = vi.fn()
    h.client.onGroupsChanged(listener)
    h.groups(live)
    h.groups(live)
    h.change({ id: seed.id, seq: 2, meta: seed.meta, deleted: true })
    deferred.resolve({ revision: 1, groups: [group] })
    await init
    expect(listener).toHaveBeenCalledOnce()
    expect(h.api.migrate).toHaveBeenCalledWith([seed])
    expect(h.client.listGroups()[0].title).toBe("改名")
    expect(h.client.list()).toEqual([])
  })

  it("keeps live rows when migration returns an earlier directory after hydration", async () => {
    const h = grouped()
    const old = snapshot(1, "旧记录")
    const legacy = snapshot(1, "迁移记录", "ds_b")
    vi.mocked(h.api.list).mockImplementation(async () => {
      h.emit(snapshot(5, "实时更新"))
      return [old.meta]
    })
    vi.mocked(h.api.migrate).mockResolvedValue([old.meta, legacy.meta])
    await h.client.initialize([legacy])
    expect(h.client.list().map(item => item.title)).toEqual(["实时更新", "迁移记录"])
  })

  it("retries a failed subscription even if a just-created snapshot is cached", async () => {
    const h = grouped()
    await h.client.initialize([])
    const seed = snapshot(1, "新设计")
    h.client.ingest(seed)
    vi.mocked(h.api.open).mockRejectedValueOnce(new Error("读取失败"))
    await expect(h.client.open(seed.id)).rejects.toThrow("读取失败")
    await h.client.open(seed.id)
    expect(h.api.open).toHaveBeenCalledTimes(2)
  })

  it("merges matching metadata without touching state, and derives live counts from the index", async () => {
    const h = grouped()
    await h.client.initialize([])
    const original = await h.client.open("ds_a")
    const change: DesignSessionChange = { id: original.id, seq: 2, baseSeq: 1, metadataOnly: true,
      meta: { ...original.meta, groupId: "g", generationState: "waiting_approval", pinned: true, unread: true } }
    const listener = vi.fn()
    h.client.subscribe(listener)
    h.change(change)
    h.change(change)
    expect(listener).toHaveBeenCalledOnce()
    expect(h.client.get(original.id)?.state).toBe(original.state)
    expect(h.client.listGroups()[0]).toMatchObject({ childCount: 1, approvalCount: 1, unreadCount: 1, runningCount: 0 })
    h.change({ ...change, seq: 3, baseSeq: 2, lastSeenSeq: 2,
      meta: { ...change.meta, unread: false, generationState: "generating" } })
    expect(h.client.get(original.id)).toMatchObject({ seq: 3, lastSeenSeq: 2, meta: { pinned: true } })
    expect(h.client.listGroups()[0]).toMatchObject({ runningCount: 1, unreadCount: 0, approvalCount: 0 })
    expect(h.api.open).toHaveBeenCalledOnce()
  })

  it("updates the index on a metadata gap and refetches only the active snapshot", async () => {
    const h = grouped()
    await h.client.initialize([])
    const original = await h.client.open("ds_a")
    const latest = snapshot(6, "完整状态")
    latest.meta.groupId = "g"
    const next = Promise.withResolvers<DesignSessionSnapshot>()
    vi.mocked(h.api.open).mockReturnValueOnce(next.promise)
    h.change({ id: original.id, seq: 6, baseSeq: 5, metadataOnly: true, meta: latest.meta })
    expect(h.client.get(original.id)?.seq).toBe(1)
    expect(h.client.list()[0].groupId).toBe("g")
    h.change({ id: "ds_b", seq: 7, baseSeq: 6, metadataOnly: true, meta: { ...latest.meta, id: "ds_b" } })
    expect(h.api.open).toHaveBeenCalledTimes(2)
    next.resolve(latest)
    await next.promise
    expect(h.client.get(original.id)?.state).toBe(latest.state)
  })

  it("ignores late membership and rename replies, including a group deleted in another window", async () => {
    const h = grouped()
    await h.client.initialize([])
    const original = await h.client.open("ds_a")
    const move = Promise.withResolvers<typeof original.meta>()
    const rename = Promise.withResolvers<typeof group>()
    h.api.setSessionGroup = vi.fn(() => move.promise)
    h.api.renameGroup = vi.fn(() => rename.promise)
    const moved = h.client.setSessionGroup({ id: original.id, groupId: "g" })
    const renamed = h.client.renameGroup({ id: "g", title: "旧名称" })
    await Promise.resolve()
    expect(h.client.isPending("ds_a")).toBe(true)
    expect(h.client.isPending("g")).toBe(true)
    h.groups({ revision: 2, groups: [] })
    h.emit(snapshot(5, "较新状态"))
    move.resolve({ ...original.meta, groupId: "g" })
    rename.resolve(group)
    await Promise.all([moved, renamed])
    expect(h.client.isPending("ds_a")).toBe(false)
    expect(h.client.isPending("g")).toBe(false)
    expect(h.client.listGroups()).toEqual([])
    expect(h.client.list()[0].title).toBe("较新状态")
    expect(h.client.get("ds_a")?.meta.groupId).toBeFalsy()
    h.api.setSessionPinned = vi.fn(async () => { throw new Error("忙") })
    await expect(h.client.setSessionPinned({ id: "ds_a", pinned: true })).rejects.toThrow("忙")
    expect(h.client.isPending("ds_a")).toBe(false)
  })

  it("ignores malformed group refreshes without clearing rows or poisoning the revision", async () => {
    const h = grouped()
    await h.client.initialize([])
    h.groups({ revision: 2, groups: [group] })
    h.groups({ revision: 3, groups: undefined } as unknown as Directory)
    expect(h.client.listGroups()).toEqual([group])
    h.groups({ revision: 3, groups: [{ ...group, title: "新名称" }] })
    expect(h.client.listGroups()[0].title).toBe("新名称")
  })

  it("merges an updated route into the cached session snapshot", async () => {
    const h = fixture()
    await h.client.initialize([])
    const original = await h.client.open("ds_a")
    const route = { groupId: "g", routePath: "pages/new.html", sessionId: "ds_a", pageRole: "screen" as const, sourceEntryPath: "index.html", revision: 2, createdAt: 1, updatedAt: 2 }
    ;(h.api as DesignSessionApi & DesignGroupApi).updateSessionRoute = vi.fn(async () => route)
    await h.client.updateSessionRoute({ sessionId: original.id, routePath: route.routePath, expectedRevision: 1 })
    expect(h.client.get(original.id)?.route).toEqual(route)
  })

  it("forwards cascade progress and preserves failed children and the group for retry", async () => {
    const h = grouped()
    let progress!: Parameters<NonNullable<DesignSessionApi["onGroupDeleteProgress"]>>[0]
    h.api.onGroupDeleteProgress = callback => { progress = callback; return () => {} }
    const listener = vi.fn()
    const unsubscribe = h.client.onGroupDeleteProgress(listener)
    await h.client.initialize([])
    for (const id of ["ds_a", "ds_b"]) {
      const s = snapshot(1, id, id)
      s.meta.groupId = "g"
      h.emit(s)
    }
    h.api.removeGroup = vi.fn(async () => {
      progress({ requestId: "r", groupId: "g", sessionId: "ds_a", completed: 1, total: 2 })
      return { deletedIds: ["ds_a"], remainingIds: ["ds_b"], failures: [{ id: "ds_b", reason: "忙" }], groupDeleted: false }
    })
    const result = await h.client.removeGroup({ id: "g", requestId: "r", mode: "delete-children" })
    unsubscribe()
    expect(listener).toHaveBeenCalledOnce()
    h.emit(snapshot(9, "迟到", "ds_a"))
    expect(result.failures[0].id).toBe("ds_b")
    expect(h.client.list().map(item => item.id)).toEqual(["ds_b"])
    expect(h.client.listGroups()[0].childCount).toBe(1)
    expect(h.client.isPending("g")).toBe(false)
  })
})

describe("window-local design drafts", () => {
  it("snapshots group defaults without binding a requirement workspace and creates once on Send", async () => {
    const { createDesignDraft, ensureDraftSession, hasDraftContent } = await import("../components/design/use-design-draft")
    const { designRequirementSummary } = await import("../../../shared/design-requirement-context")
    const h = fixture()
    const group = {
      id: "group-1", title: "账号", createdAt: 1, updatedAt: 1, sortOrder: 1, pinned: false,
      defaultDesignSystemId: null, defaultWorkspaceParentPath: "/parent",
      defaultModelId: "builtin:m", defaultOutputMode: "vector" as const,
      defaultRequirementContext: { requirementId: "R-1", title: "登录", summary: "使用验证码" }
    }
    const draft = createDesignDraft(group)
    group.defaultWorkspaceParentPath = "/changed"
    draft.state.inputValue = "绘制登录页"
    draft.settings = { memoryEnabled: true, outputStyle: "learning" }
    expect(hasDraftContent(draft)).toBe(true)
    expect(draft.candidateId).toBeUndefined()
    expect(h.api.create).not.toHaveBeenCalled()
    const summary = designRequirementSummary(draft.state.creationSelection)
    expect(summary).toContain("使用验证码")
    expect(summary).not.toContain("命名空间")
    const first = ensureDraftSession(draft, null, h.client)
    expect(ensureDraftSession(draft, null, h.client)).toBe(first)
    await first
    expect(h.api.create).toHaveBeenCalledOnce()
    const seed = vi.mocked(h.api.create).mock.calls[0][0]
    expect(seed).toMatchObject({
      id: draft.candidateId, groupId: group.id, workspaceParentPath: "/parent",
      initialSettings: draft.settings, meta: { kind: "prompt" },
      state: { selectedModelId: "builtin:m", outputMode: "vector", inputValue: "绘制登录页" }
    })
    expect(seed.requirementWorkspace).toBeUndefined()
    expect(h.api.start).not.toHaveBeenCalled()
  })

  it("reuses the candidate after an ambiguous create failure and keeps the unsent prompt", async () => {
    const { createDesignDraft, ensureDraftSession } = await import("../components/design/use-design-draft")
    const h = fixture()
    const draft = createDesignDraft()
    draft.state.inputValue = "保留内容"
    vi.mocked(h.api.create).mockRejectedValueOnce(new Error("连接中断"))
    await expect(ensureDraftSession(draft, null, h.client)).rejects.toThrow("连接中断")
    expect(draft.state.inputValue).toBe("保留内容")
    await ensureDraftSession(draft, null, h.client)
    const requests = vi.mocked(h.api.create).mock.calls
    expect(requests).toHaveLength(2)
    expect(requests[0][0].id).toBe(requests[1][0].id)
  })
})

describe("design session export", () => {
  it("flushes edits before exporting without waiting for a pending run", async () => {
    const h = fixture()
    await h.client.initialize([])
    h.client.ingest(snapshot(1, "已有内容"))
    const order: string[] = []
    h.api.patch = vi.fn(async () => {
      order.push("patch")
      return snapshot(2, "已保存草稿")
    })
    h.api.exportSession = vi.fn(async () => {
      order.push("export")
      return { success: true, filePath: "/tmp/design.zip" }
    })
    h.client.patch("ds_a", { inputValue: "未发送草稿" })
    const exported = await h.client.exportSession("ds_a")
    expect(exported).toEqual({ success: true, filePath: "/tmp/design.zip" })
    expect(order).toEqual(["patch", "export"])

    const reply = Promise.withResolvers<DesignSessionSnapshot>()
    vi.mocked(h.api.start).mockReturnValueOnce(reply.promise)
    const running = h.client.start({
      designSessionId: "ds_a",
      requestId: "run-1",
      kind: "agent",
      prompt: "继续生成"
    })
    await Promise.resolve()
    await expect(h.client.exportSession("ds_a")).resolves.toMatchObject({ success: true })
    reply.resolve(snapshot(3, "生成完成"))
    await running
  })

  it("fails clearly when the preload bridge does not expose export", async () => {
    const h = fixture()
    await expect(h.client.exportSession("ds_a")).rejects.toThrow("当前应用不支持设计会话导出")
  })
})

describe("design workspace navigation", () => {
  let mockedAppState = { sidebarCollapsed: false }

  it("waits for a committing creation, allows leaving a pending blank canvas and keeps the latest destination", async () => {
    mockedAppState = { sidebarCollapsed: false }
    vi.doMock("@/lib/store", () => ({
      useAppStore: Object.assign(vi.fn(), {
        getState: () => ({
          sidebarCollapsed: mockedAppState.sidebarCollapsed,
          setSidebarCollapsed: (collapsed: boolean) => { mockedAppState.sidebarCollapsed = collapsed }
        })
      })
    }))
    const controller = await import("../components/design/use-design-workspace-controller")
    vi.doUnmock("@/lib/store")
    const { guardDesignNavigation, beginDesignCreation, registerDesignGuard, useDesignWorkspaceController } = controller
    const go = vi.fn()
    const release = beginDesignCreation()!
    expect(beginDesignCreation()).toBeUndefined()
    const first = guardDesignNavigation(() => go("first"))
    const second = guardDesignNavigation(() => go("second"))
    expect(go).not.toHaveBeenCalled()
    release()
    expect(await first).toBe(false)
    expect(await second).toBe(true)
    expect(go).toHaveBeenCalledExactlyOnceWith("second")
    const draw = beginDesignCreation(false)!
    const drawEpoch = useDesignWorkspaceController.getState().epoch
    expect(await guardDesignNavigation(() => go("elsewhere"))).toBe(true)
    expect(useDesignWorkspaceController.getState().epoch).toBeGreaterThan(drawEpoch)
    draw()
    const unregister = registerDesignGuard(async () => { throw new Error("未保存") })
    expect(await guardDesignNavigation(() => go("blocked"))).toBe(false)
    expect(go).not.toHaveBeenCalledWith("blocked")
    expect(useDesignWorkspaceController.getState().error).toBe("未保存")
    unregister()
  })

  it("preserves a window-local draft while focusing search and collapsing the session list", async () => {
    mockedAppState.sidebarCollapsed = true
    const storage = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    })
    try {
      const { useDesignWorkspaceController: workspace, guardDesignNavigation } = await import(
        "../components/design/use-design-workspace-controller"
      )
      workspace.setState({ searchFocus: 0, sessionListCollapsed: false })
      const { target, focusDesignSearch, toggleSessionListCollapsed } = workspace.getState()
      expect(target.kind).toBe("draft")
      if (target.kind !== "draft") throw new Error("expected draft")
      target.draft.state.inputValue = "未发送"
      toggleSessionListCollapsed()
      expect(workspace.getState().sessionListCollapsed).toBe(true)
      focusDesignSearch()
      expect(workspace.getState()).toMatchObject({
        searchFocus: 1
      })
      expect(mockedAppState.sidebarCollapsed).toBe(false)
      toggleSessionListCollapsed()
      expect(workspace.getState().sessionListCollapsed).toBe(false)
      expect(target.draft.state.inputValue).toBe("未发送")
      await guardDesignNavigation(() => {})
      expect(workspace.getState().target).toBe(target)
      expect(target.draft.state.inputValue).toBe("未发送")
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
