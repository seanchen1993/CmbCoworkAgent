import { describe, expect, it, vi } from "vitest"
import { DesignSessionClient } from "../components/design/session-client"
import {
  createDesignState,
  type DesignSessionApi,
  type DesignSessionChange,
  type DesignSessionSnapshot
} from "../../../shared/managed-design-session"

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
    expect(h.api.rename).toHaveBeenCalledWith({ id: "ds_a", title: "新稿名", expectedTitle: "旧稿名" })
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
