import { describe, expect, it, vi } from "vitest"
const handlers = vi.hoisted(() => new Map<string, (event: unknown, request: unknown) => unknown>())
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, callback: (event: unknown, request: unknown) => unknown) =>
      handlers.set(name, callback)
  },
  BrowserWindow: { fromWebContents: (sender: { owner?: unknown }) => sender.owner },
  app: { commandLine: { hasSwitch: () => true } }
}))
import { CANVAS_API, DESIGN_CANVAS_PROTOCOL, type CanvasEditorChange } from "../../shared/design-canvas"
import { DesignCanvasController, normalizeCanvasBounds, registerDesignCanvasHandlers } from "./design-canvas"
import { CanvasFigImporter } from "../services/design/canvas/fig-import"
import { CanvasPixsoImporter } from "../services/design/canvas/pixso-import"
import { CanvasDomImporter } from "../services/design/canvas/dom-import"
import { createCanvasThemeSnapshot } from "../../renderer/src/lib/design-canvas-theme"
import { getThemeDefinition } from "../../renderer/src/lib/theme-registry"

describe("canvas IPC", () => {
  function creationFixture() {
    const sender = { id: 9, mainFrame: {}, isDestroyed: () => false, on: vi.fn(), once: vi.fn(), send: vi.fn(),
      owner: { webContents: undefined as unknown, isDestroyed: () => false } }
    sender.owner.webContents = sender
    const system = { id: "system", name: "Library", description: "Theme", path: "/system" }
    const occupied = new Set<string>()
    const create = vi.fn().mockImplementation(async ({ groupId, requestId }) => {
      expect(occupied.has(groupId)).toBe(true)
      return { id: requestId, meta: { groupId } }
    })
    const controller = registerDesignCanvasHandlers({
      documents: { create, current: () => ({ head: { revision: 1 } }) } as never, host: {} as never, workspace: () => process.cwd(), canOpen: () => true,
      resolveDesignSystem: id => id === system.id ? system : undefined,
      readSessionGroup: () => "other",
      async withGroupCreation(id, work) {
        if (id !== "group" && id !== "other") throw new Error("分组不存在")
        occupied.add(id)
        try { return await work() } finally { occupied.delete(id) }
      }
    })
    const invoke = (channel: string, input: unknown) => handlers.get(channel)!({ sender, senderFrame: sender.mainFrame }, input)
    const options = { groupId: "group", initialSettings: { memoryEnabled: true }, preferredModelId: "model", designSystemId: "system" }
    return { create, invoke, controller, options, system, occupied }
  }

  it("validates the group and resolves blank canvas defaults without requiring a model", async () => {
    const { create, invoke, options, system } = creationFixture()
    const request = { ...options, requestId: "blank", workspaceParentPath: process.cwd() }
    await expect(invoke(CANVAS_API.create, { ...request, groupId: "gone" })).rejects.toThrow("不存在")
    await expect(invoke(CANVAS_API.create, { ...request, designSystemId: "gone" })).rejects.toThrow("设计系统不可用")
    expect(create).not.toHaveBeenCalled()
    await invoke(CANVAS_API.create, request)
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      groupId: "group", initialSettings: options.initialSettings, preferredModelId: "model",
      workspaceParentPath: request.workspaceParentPath, designSystem: system
    }))
    await invoke(CANVAS_API.create, { ...request, requestId: "offline", preferredModelId: undefined })
    expect(create.mock.lastCall?.[0].preferredModelId).toBeUndefined()
  })

  it.each(["fig", "pixso"])("binds the %s job to the group, settings, system and model at commit", async kind => {
    const { create, invoke, options, system } = creationFixture()
    const workspace = process.cwd()
    const decoded = { scene: "{}", pages: [], diagnostics: [] }
    const job = { owner: 9, defaultTitle: "Import", abort: new AbortController(), expiry: setTimeout(() => {}, 60_000).unref() }
    // Only the decoder is bypassed. Keep the actual job ownership, commit and receipt checks.
    const fig = vi.spyOn(CanvasFigImporter.prototype, "stageFigImport").mockImplementation(async function (this: CanvasFigImporter) {
      this["jobs"].set("job", { ...job, workspace, decoded })
      return null
    })
    const pixso = vi.spyOn(CanvasPixsoImporter.prototype, "stage").mockImplementation(async function (this: CanvasPixsoImporter) {
      this["jobs"].set("job", { ...job, target: { mode: "new" }, data: { workspace, decoded },
        pages: [{ id: "page", hasRoots: true }] })
      return null
    })
    try {
      await invoke(kind === "fig" ? CANVAS_API.stageImport : CANVAS_API.stagePixsoImport, { requestId: "job", mode: "new" })
      const channel = kind === "fig" ? CANVAS_API.commitImport : CANVAS_API.commitPixsoImport
      const commit = (extra = {}) => invoke(channel, { ...options, mode: "new", jobId: "job", commandId: "confirm", ...extra })
      await expect(commit({ groupId: "missing" })).rejects.toThrow("不存在")
      const result = await commit()
      expect(await commit()).toEqual(result)
      for (const patch of [{ groupId: "other" }, { initialSettings: {} }, { preferredModelId: "new" }, { designSystemId: null }])
        await expect(commit(patch)).rejects.toThrow("已绑定")
      expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        groupId: options.groupId, initialSettings: options.initialSettings, preferredModelId: "model",
        designSystem: system, workspaceParentPath: workspace
      }))
    } finally {
      clearTimeout(job.expiry)
      fig.mockRestore()
      pixso.mockRestore()
    }
  })

  it("holds one group through all DOM split batches and resumes only unfinished batches with the same target", async () => {
    const { create, invoke, controller, options, system, occupied } = creationFixture()
    const timer = setTimeout(() => {}, 60_000).unref()
    const stage = vi.spyOn(CanvasDomImporter.prototype, "stage").mockImplementation(async function (this: CanvasDomImporter) {
      const abort = new AbortController()
      const ready = { compiled: { scene: {} as never, images: {}, diagnostics: [], artboardId: "board" } }
      this["jobs"].set("split", { owner: 9, workspace: process.cwd(), title: "Page", source: "url", timer, abort, ready })
      const batch = async () => {
        expect(occupied.has("group")).toBe(true)
        return ready
      }
      this["selectedBoards"] = async () => ({ signal: abort.signal, batches: [batch, batch] })
      return { status: "cancelled" as const }
    })
    try {
      await invoke(CANVAS_API.stageDomImport, { requestId: "split", targetSessionId: "ds_source", source: { type: "url" } })
      const submit = (patch = {}) => invoke(CANVAS_API.commitDomImport, {
        ...options, jobId: "split", commandId: "commit", mode: "new", selections: [{ jobId: "split", ids: ["a", "b"] }], ...patch
      })
      await expect(submit({ groupId: "gone" })).rejects.toThrow("不存在")
      create.mockResolvedValueOnce({ id: "first", meta: { groupId: "group" } })
        .mockRejectedValueOnce(new Error("disk busy"))
      await expect(submit()).rejects.toThrow("已保存 1 份")
      expect(occupied.size).toBe(0)
      await expect(submit({ groupId: "other" })).rejects.toThrow("保持原选择")
      await expect(submit({ initialSettings: {} })).rejects.toThrow("保持原选择")
      const result = await submit()
      expect(result).toMatchObject({ status: "created", session: { id: "first", meta: { groupId: "group" } },
        additionalSessions: [{ meta: { groupId: "group" } }] })
      expect(await submit()).toEqual(result)
      await expect(submit({ groupId: "other" })).rejects.toThrow("参数不同")
      expect(create).toHaveBeenCalledTimes(3)
      expect(create.mock.calls[1][0].requestId).toBe(create.mock.calls[2][0].requestId)
      for (const [input] of create.mock.calls) {
        expect(input).toMatchObject({ groupId: options.groupId, preferredModelId: "model",
          initialSettings: options.initialSettings, designSystem: system })
      }
    } finally {
      clearTimeout(timer)
      stage.mockRestore()
      await controller.shutdownDomImports()
    }
  })

  it("creates another canvas only for split inserts that run out of space", async () => {
    const create = vi.fn().mockResolvedValue({ id: "ds_new" })
    const workspace = process.cwd()
    const controller = registerDesignCanvasHandlers({
      documents: { create, current: () => ({ head: { revision: 1 } }) } as never,
      host: {} as never,
      workspace: () => workspace,
      readSessionGroup: () => "source-group",
      withGroupCreation: (_id, work) => work(),
      canOpen: (owner, id) => owner === 9 && id === "ds_allowed"
    })
    const sender = {
      id: 9, mainFrame: {}, isDestroyed: () => false,
      owner: { webContents: undefined as unknown, isDestroyed: () => false }
    }
    sender.owner.webContents = sender
    const insert = vi.spyOn(controller, "insertImportedArtboards")
      .mockRejectedValueOnce(new Error("画布视图不可用"))
      .mockRejectedValueOnce(new Error("画布节点数量超出限制"))
      .mockRejectedValueOnce(new Error("当前页面没有可放置画板的位置"))
    const commit = vi.spyOn(CanvasDomImporter.prototype, "commit").mockImplementation(
      async (_owner, _request, work) => work({
        compiled: { scene: {} as never, images: {}, diagnostics: [], artboardId: "artboard" },
        source: "url", workspace, title: "Page", batchIndex: 0, batchCount: 1
      }, new AbortController().signal)
    )
    try {
      const submit = (split: boolean) => handlers.get(CANVAS_API.commitDomImport)!(
        { sender, senderFrame: sender.mainFrame },
        { mode: "insert", sessionId: "ds_allowed", jobId: "job", commandId: "command",
          selections: split ? [{ jobId: "job", ids: ["b0"] }] : undefined }
      )
      await expect(submit(true)).rejects.toThrow("画布视图不可用")
      await expect(submit(false)).rejects.toThrow("画布节点数量超出限制")
      expect(create).not.toHaveBeenCalled()
      await expect(submit(true)).resolves.toEqual({ status: "created", session: { id: "ds_new" } })
      expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ groupId: "source-group" }))
    } finally {
      commit.mockRestore()
      insert.mockRestore()
    }
  })

  it("clamps native bounds after applying browser zoom", () => {
    expect(normalizeCanvasBounds({ x: -10, y: 2, width: 200, height: 105 }, 100, 100, 2)).toEqual({
      x: 0,
      y: 4,
      width: 100,
      height: 96
    })
    expect(() =>
      normalizeCanvasBounds({ x: Infinity, y: 0, width: 1, height: 1 }, 100, 100)
    ).toThrow()
  })

  it("fits an import once and keeps the latest theme, viewport and selection across recovery", async () => {
    const head = { source: "fig", revision: 0, cursor: 0, tip: 0 }
    const documents = {
      current: () => ({ head }),
      load: async () => ({ head, json: "{}" }),
      flush: async () => {},
      isReadOnly: () => false
    }
    const started = Promise.withResolvers<void>()
    const finishRecovery = Promise.withResolvers<{ editorEpoch: string }>()
    const recovered = Promise.withResolvers<void>()
    const window = {
      getContentBounds: () => ({ width: 800, height: 600 }),
      isDestroyed: () => false,
      once: vi.fn(),
      removeListener: vi.fn(),
      webContents: {
        isDestroyed: () => false,
        getZoomFactor: () => 1,
        send: (_channel: string, value: { status: string }) => {
          if (value.status === "committed") recovered.resolve()
        }
      }
    }
    const host = {
      attach: vi.fn<(owner: unknown, options: {
        onClosed: () => void
        onChange: (change: CanvasEditorChange) => void
      }) => Promise<{ editorEpoch: string }>>()
        .mockResolvedValueOnce({ editorEpoch: "first" })
        .mockImplementationOnce(() => {
          started.resolve()
          return finishRecovery.promise
        }),
      command: vi.fn(), detach: vi.fn(), setTheme: vi.fn(),
      setBounds: vi.fn(), setVisible: vi.fn()
    }
    const controller = new DesignCanvasController(documents as never, host as never)
    const initial = createCanvasThemeSnapshot(getThemeDefinition("codex-light"))
    const during = createCanvasThemeSnapshot(getThemeDefinition("codex-dark"))
    const latest = createCanvasThemeSnapshot(getThemeDefinition("ayu-dark"))
    const sessionId = "ds_recovery"
    const attachment = await controller.attach(window as never, sessionId,
      { x: 0, y: 0, width: 800, height: 600 }, 0, initial)
    if (attachment.status !== "ready") throw new Error(attachment.message)
    const lease = { sessionId, attachmentId: attachment.attachmentId }
    const selection = { pageId: "second-page", selectedNodeIds: ["nested-layer"] }
    const viewport = { x: 120, y: -64, zoom: 1.5 }
    const { onChange } = host.attach.mock.calls[0][1]
    onChange({ type: "image-selection", canReplace: false, selection })
    onChange({ type: "viewport", viewport })
    host.attach.mock.calls[0][1].onClosed()
    expect(controller.setTheme(window as never, { ...lease, sequence: 1, theme: during })).toEqual({ applied: true })
    await started.promise
    expect(host.attach.mock.calls[1][1]).toMatchObject({ theme: { sequence: 1, theme: during } })
    expect(controller.setTheme(window as never, { ...lease, sequence: 2, theme: latest })).toEqual({ applied: true })
    expect(controller.setTheme(window as never, { ...lease, sequence: 1, theme: during })).toEqual({ applied: false })
    finishRecovery.resolve({ editorEpoch: "recovered" })
    await recovered.promise
    expect(host.setTheme).toHaveBeenLastCalledWith({ sequence: 2, theme: latest })
    expect(host.command.mock.calls.map(([command]) => command.type)).toEqual([
      "load_scene_json", "set_read_only", "load_scene_json", "set_viewport", "set_read_only"
    ])
    expect(host.command.mock.calls[0][0].fitImport).toBe("page")
    expect(host.command.mock.calls[2][0]).toMatchObject({
      restoreSelection: selection,
      fitImport: undefined
    })
    expect(host.command.mock.calls[3][0]).toEqual({ type: "set_viewport", viewport })
    await controller.detach(window as never, lease)
  })

  it("passes exported binary images through applyBatch commits", async () => {
    const head = { source: "blank", revision: 0, cursor: 0, tip: 0 }
    const image = new Uint8Array([1, 2, 3])
    const snapshot = { json: "{}", images: { large: image } }
    const documents = {
      current: () => ({ head }),
      load: async () => ({ head, json: "{}", images: {} }),
      isReadOnly: () => false,
      flush: vi.fn(),
      batchReceipt: vi.fn(),
      commitCandidate: vi.fn().mockResolvedValue(1)
    }
    const host = {
      attach: vi.fn().mockResolvedValue({ editorEpoch: "epoch" }),
      command: vi.fn(async (command: { type: string }) => {
        if (command.type === "load_scene_json") return { pageId: "", selection: [] }
        if (command.type === "batch_edit") return { status: "committed", revision: 1, bindings: {} }
        if (command.type === "export_scene_json") return snapshot
        return {}
      }),
      detach: vi.fn(), setBounds: vi.fn(), setVisible: vi.fn(), webContents: undefined
    }
    const window = {
      getContentBounds: () => ({ width: 100, height: 100 }),
      getZoomFactor: () => 1,
      webContents: { getZoomFactor: () => 1, isDestroyed: () => false, send: vi.fn() },
      isDestroyed: () => false, once: vi.fn(), removeListener: vi.fn()
    }
    const controller = new DesignCanvasController(documents as never, host as never, undefined, true)
    const attached = await controller.attach(window as never, "ds_batch_images", { x: 0, y: 0, width: 100, height: 100 }, 0)
    if (attached.status !== "ready") throw new Error("Canvas did not attach")
    await controller.applyBatch(
      window as never,
      { sessionId: "ds_batch_images", attachmentId: attached.attachmentId },
      {
        protocol: DESIGN_CANVAS_PROTOCOL,
        commandId: "batch-images",
        baseRevision: 0,
        operations: [{ type: "create_shape", shape: "RECTANGLE", parentId: "page", binding: "shape", properties: {} }]
      }
    )
    expect(documents.commitCandidate).toHaveBeenCalledWith(
      "ds_batch_images",
      "batch-images",
      0,
      { json: "{}", images: snapshot.images },
      expect.any(Object)
    )
    await controller.detach(window as never, { sessionId: "ds_batch_images", attachmentId: attached.attachmentId })
  })

  it("changes insert fingerprints when imported image bytes change", async () => {
    const head = { source: "blank", revision: 0, cursor: 0, tip: 0 }
    const fingerprints: string[] = []
    const documents = {
      current: () => ({ head }),
      load: async () => ({ head, json: "{}", images: {} }),
      isReadOnly: () => false,
      flush: vi.fn(),
      assertEditable: vi.fn(),
      insertArtboard: vi.fn(async (...args: unknown[]) => {
        fingerprints.push(args[3] as string)
        return { status: "inserted", revision: 1 }
      })
    }
    const host = {
      attach: vi.fn().mockResolvedValue({ editorEpoch: "epoch" }),
      command: vi.fn(async (command: { type: string }) => {
        if (command.type === "load_scene_json") return { pageId: "", selection: [] }
        if (command.type === "flush_edit") return { editing: false, saving: false }
        if (command.type === "lock_dom_insert") return { editing: false, saving: false }
        return {}
      }),
      detach: vi.fn(), setBounds: vi.fn(), setVisible: vi.fn(), webContents: undefined
    }
    const window = {
      getContentBounds: () => ({ width: 100, height: 100 }),
      webContents: { getZoomFactor: () => 1, isDestroyed: () => false, send: vi.fn() },
      isDestroyed: () => false, once: vi.fn(), removeListener: vi.fn()
    }
    const controller = new DesignCanvasController(documents as never, host as never, undefined, true)
    const attached = await controller.attach(window as never, "ds_insert_fingerprint", { x: 0, y: 0, width: 100, height: 100 }, 0)
    if (attached.status !== "ready") throw new Error("Canvas did not attach")
    const request = {
      mode: "insert" as const,
      sessionId: "ds_insert_fingerprint",
      attachmentId: attached.attachmentId,
      jobId: "job",
      commandId: "command",
      baseRevision: 0
    }
    const scene = {} as never
    await controller.insertImportedArtboards(window as never, request, {
      scene, images: { image: new Uint8Array([1]) }, diagnostics: [], artboardId: "board"
    }, new AbortController().signal)
    await controller.insertImportedArtboards(window as never, { ...request, commandId: "command-2" }, {
      scene, images: { image: new Uint8Array([2]) }, diagnostics: [], artboardId: "board"
    }, new AbortController().signal)
    expect(fingerprints[0]).not.toBe(fingerprints[1])
    await controller.detach(window as never, { sessionId: "ds_insert_fingerprint", attachmentId: attached.attachmentId })
  })

  it("allows authorized Canvas access with the Linux launch flag and checks IPC ownership", async () => {
    const documents = {
      current: vi.fn().mockReturnValue({ head: { source: "blank" } }),
      isReadOnly: () => false,
      create: vi.fn().mockResolvedValue({ id: "ds_created" }),
      load: vi.fn().mockResolvedValue({ head: { revision: 3, cursor: 0, tip: 0 }, json: "{}" })
    }
    const host = {
      detach: vi.fn(),
      attach: vi.fn().mockResolvedValue({ editorEpoch: "epoch" }),
      command: vi.fn(),
      setBounds: vi.fn(),
      setTheme: vi.fn(),
      setVisible: vi.fn()
    }
    registerDesignCanvasHandlers({
      documents: documents as never,
      host: host as never,
      workspace: () => "/local",
      readSessionGroup: () => null,
      withGroupCreation: (_id, work) => work(),
      resolveDesignSystem: (id) => id === "fixture-system"
        ? { id, name: "Fixture", description: "", category: "Test", path: "/systems/fixture" }
        : undefined,
      canOpen: (owner, id) => owner === 9 && id === "ds_allowed",
      onPreviewModeRequest: (sessionId, mode, window) => window.webContents.send("design:canvas-preview-mode", { sessionId, mode })
    })
    const attach = handlers.get(CANVAS_API.attach)!
    const sender = {
      mainFrame: {},
      once: vi.fn(),
      on: vi.fn(),
      isDestroyed: () => false,
      getZoomFactor: () => 1,
      send: vi.fn(),
      id: 9,
      owner: {
        webContents: undefined as unknown, isDestroyed: () => false, once: vi.fn(), removeListener: vi.fn(),
        getContentBounds: () => ({ width: 100, height: 100 })
      }
    }
    sender.owner.webContents = sender
    expect(() => attach({ sender, senderFrame: {} }, { sessionId: "ds_allowed" })).toThrow(
      "无效窗口"
    )
    expect(() =>
      attach({ sender, senderFrame: sender.mainFrame }, { sessionId: "ds_other" })
    ).toThrow("未打开")
    const senderEvent = { sender, senderFrame: sender.mainFrame }
    const bounds = { x: 0, y: 0, width: 100, height: 100 }
    const light = createCanvasThemeSnapshot(getThemeDefinition("codex-light"))
    const dark = createCanvasThemeSnapshot(getThemeDefinition("codex-dark"))
    const requestBase = { sessionId: "ds_allowed", bounds, viewportSeq: 1 }
    await expect(attach(senderEvent, { ...requestBase, theme: { ...light, colorScheme: "system" } }))
      .rejects.toThrow("画布主题无效")
    const result = await attach(senderEvent, { ...requestBase, theme: light }) as { attachmentId: string }
    expect(result).toMatchObject({ status: "ready", revision: 3 })
    expect(host.attach).toHaveBeenCalledExactlyOnceWith(sender.owner, {
      bounds,
      theme: { sequence: 0, theme: light },
      onChange: expect.any(Function),
      onClosed: expect.any(Function),
      onRequestPreviewMode: expect.any(Function)
    })
    host.attach.mock.calls[0][1].onRequestPreviewMode("preview")
    expect(sender.send).toHaveBeenCalledWith("design:canvas-preview-mode", { sessionId: "ds_allowed", mode: "preview" })
    const setTheme = handlers.get(CANVAS_API.setTheme)!
    const themeRequest = { sessionId: "ds_allowed", attachmentId: result.attachmentId, sequence: 2, theme: dark }
    expect(() => setTheme({ sender, senderFrame: {} }, themeRequest)).toThrow("无效窗口")
    expect(() => setTheme(senderEvent, { ...themeRequest, sessionId: "ds_other" })).toThrow("未打开")
    expect(setTheme(senderEvent, { ...themeRequest, attachmentId: "stale" })).toEqual({ applied: false })
    expect(setTheme(senderEvent, { ...themeRequest, sequence: 2 ** 53 })).toEqual({ applied: false })
    expect(setTheme(senderEvent, { ...themeRequest, theme: { ...dark, tokens: { ...dark.tokens, extra: "#000000" } } }))
      .toEqual({ applied: false })
    expect(setTheme(senderEvent, themeRequest)).toEqual({ applied: true })
    expect(setTheme(senderEvent, { ...themeRequest, sequence: 1, theme: light })).toEqual({ applied: false })
    expect(host.setTheme).toHaveBeenCalledExactlyOnceWith({ sequence: 2, theme: dark })
    expect(documents.load).toHaveBeenCalledWith("ds_allowed")
    const viewport = handlers.get(CANVAS_API.setViewport)!
    const update = { sessionId: "ds_allowed", attachmentId: result.attachmentId,
      bounds, visible: true, viewportSeq: 2 }
    expect(viewport({ sender, senderFrame: sender.mainFrame }, update)).toEqual({ applied: true })
    expect(viewport({ sender, senderFrame: sender.mainFrame }, update)).toEqual({ applied: false })
    const stage = handlers.get(CANVAS_API.stageDomImport)!
    expect(() => stage({ sender, senderFrame: {} }, { source: { type: "url" } })).toThrow("无效窗口")
    const request = { requestId: "dom-job", source: { type: "url", url: "https://intranet.test/" } }
    const importer = vi.spyOn(CanvasDomImporter.prototype, "stage").mockResolvedValue({ status: "cancelled" })
    try {
      await expect(stage({ sender, senderFrame: sender.mainFrame }, request)).resolves.toEqual({ status: "cancelled" })
      expect(importer).toHaveBeenCalledWith(sender.owner, request, "/local", expect.any(Function), undefined)
    } finally {
      importer.mockRestore()
    }
    expect(() => stage({ sender, senderFrame: sender.mainFrame }, {
      requestId: "conversion", source: { type: "html-session", sessionId: "ds_other" }
    })).toThrow("未打开")
    const commit = handlers.get(CANVAS_API.commitDomImport)!
    expect(() => commit({ sender, senderFrame: sender.mainFrame }, { mode: "insert", sessionId: "ds_other" }))
      .toThrow("未打开")
    const signal = new AbortController().signal
    const domCommit = vi.spyOn(CanvasDomImporter.prototype, "commit").mockImplementation(
      async (_owner, _request, work) => work({
        compiled: { scene: {} as never, images: {}, diagnostics: [], artboardId: "artboard" },
        source: "url", workspace: "/local", title: "Page", preview: new Uint8Array(), batchIndex: 0, batchCount: 1
      }, signal)
    )
    try {
      const event = { sender, senderFrame: sender.mainFrame }
      const newRequest = { mode: "new", jobId: "dom-job", commandId: "dom-job", designSystemId: "fixture-system" }
      await expect(commit(event, newRequest)).resolves.toMatchObject({ status: "created" })
      expect(documents.create).toHaveBeenCalledWith(expect.objectContaining({
        source: "url", workspace: "/local", signal,
        designSystem: expect.objectContaining({ id: "fixture-system" })
      }))
      await expect(commit(event, { ...newRequest, designSystemId: "removed" })).rejects.toThrow("设计系统不可用")
      expect(documents.create).toHaveBeenCalledOnce()
    } finally {
      domCommit.mockRestore()
    }
  })
})
