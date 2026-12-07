import { randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron"
import {
  canvasBatchFingerprint,
  CANVAS_API,
  type CanvasAccessFailure,
  type CanvasAttachment,
  type CanvasCommand,
  type CanvasInspection,
  type CanvasInspectionValue,
  type CanvasAvailabilityStatus,
  type CanvasBatchRequest,
  type CanvasBatchResult,
  type CanvasBounds,
  type CanvasEditorChange,
  type CanvasDomImportCommit,
  type CanvasDomImportRequest,
  type CanvasDomInsertResult,
  type CanvasSessionStatus,
  type CanvasViewportState
} from "../../shared/design-canvas"
import { canvasHash } from "../services/design/canvas/document-store"
import type { CanvasDocumentService } from "../services/design/canvas/document-service"
import {
  getDesignCanvasEditorHost,
  type DesignCanvasEditorHost
} from "../services/design/canvas/editor-host"
import { CanvasFigImporter, type decodeFigInView } from "../services/design/canvas/fig-import"

import { CanvasDomImporter } from "../services/design/canvas/dom-import"
import { runDomCompiler } from "../services/design/canvas/dom-compiler-host"
import type { HtmlSessionSource } from "../services/design/canvas/html-session-input"
import type { DesignPackageService } from "../services/design/design-package"
import type { DesignSessionSnapshot } from "../../shared/managed-design-session"
import type { CompiledDomScene } from "../services/design/canvas/dom-to-scene"

interface CanvasLease extends CanvasAttachment {
  window: BrowserWindow
  seq: number
  visible: boolean
  bounds: CanvasBounds
  ready: boolean
  closing: boolean
  pending: Promise<unknown>
  lifetime: AbortController
  viewportTimer?: ReturnType<typeof setTimeout>
  viewport?: CanvasViewportState
  previewAttempt?: number
  removeCloseListener?: () => void
}

export function normalizeCanvasBounds(
  bounds: CanvasBounds,
  width: number,
  height: number,
  zoom = 1
): CanvasBounds {
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite))
    throw new Error("画布视口坐标无效")
  const x = Math.min(width, Math.max(0, Math.round(bounds.x * zoom)))
  const y = Math.min(height, Math.max(0, Math.round(bounds.y * zoom)))
  const right = Math.min(width, Math.max(x, Math.round((bounds.x + bounds.width) * zoom)))
  const bottom = Math.min(height, Math.max(y, Math.round((bounds.y + bounds.height) * zoom)))
  return { x, y, width: right - x, height: bottom - y }
}

function senderWindow(
  event: IpcMainInvokeEvent,
  allowed?: (window: BrowserWindow) => boolean
): BrowserWindow {
  const window = BrowserWindow.fromWebContents(event.sender)
  if (
    !window ||
    window.isDestroyed() ||
    window.webContents !== event.sender ||
    event.senderFrame !== event.sender.mainFrame ||
    (allowed && !allowed(window))
  )
    throw new Error("画布请求来自无效窗口")
  return window
}

export class DesignCanvasController {
  private lease?: CanvasLease
  private transition: Promise<unknown> = Promise.resolve()

  constructor(
    readonly documents: CanvasDocumentService,
    private readonly host: DesignCanvasEditorHost = getDesignCanvasEditorHost(),
    private readonly viewState?: {
      patch?: (id: string, state: CanvasViewportState) => void
      read?: (id: string) => CanvasViewportState | undefined
    }
  ) {}

  private duringTransition<T>(task: () => Promise<T>) {
    const result = this.transition.then(task)
    this.transition = result.catch(() => undefined)
    return result
  }

  private status(
    lease: CanvasLease,
    status: CanvasSessionStatus["status"],
    revision?: number,
    message?: string
  ) {
    if (!lease.window.isDestroyed() && !lease.window.webContents.isDestroyed())
      lease.window.webContents.send(CANVAS_API.status, {
        sessionId: lease.sessionId,
        attachmentId: lease.attachmentId,
        status,
        revision,
        message
      } satisfies CanvasSessionStatus)
  }

  private valid(window: BrowserWindow, request: CanvasAttachment) {
    return this.lease?.window === window &&
      this.lease.sessionId === request?.sessionId &&
      this.lease.attachmentId === request?.attachmentId
      ? this.lease
      : undefined
  }

  private show(lease: CanvasLease) {
    if (this.lease !== lease || lease.window.isDestroyed()) return
    this.host.setBounds(lease.bounds)
    this.host.setVisible(
      lease.ready && lease.visible && lease.bounds.width > 0 && lease.bounds.height > 0
    )
  }

  private async load(lease: CanvasLease, message?: string) {
    const { head, json } = await this.documents.load(lease.sessionId)
    await this.host.command({
      type: "load_scene_json",
      json,
      durable: true,
      canUndo: head.cursor > 0,
      canRedo: head.cursor < head.tip,
      message
    })
    return head
  }

  private async init(lease: CanvasLease) {
    const ready = await this.host.attach(lease.window, {
      bounds: lease.bounds,
      onChange: (change) => this.onChange(lease, change),
      onClosed: () => this.recover(lease)
    })
    const head = await this.load(lease)
    if (lease.lifetime.signal.aborted) lease.lifetime = new AbortController()
    const viewport = this.viewState?.read?.(lease.sessionId)
    if (viewport) await this.host.command({ type: "set_viewport", viewport })
    lease.ready = true
    this.show(lease)
    this.schedulePreview(lease, head.revision)
    return { ready, head }
  }

  attach(
    window: BrowserWindow,
    sessionId: string,
    bounds: CanvasBounds,
    viewportSeq: number
  ): Promise<CanvasAvailabilityStatus> {
    return this.duringTransition(async () => {
      this.documents.current(sessionId)
      if (
        this.lease?.window !== undefined &&
        this.lease.window !== window &&
        !this.lease.window.isDestroyed()
      )
        return { status: "unavailable", message: "画布正在另一个窗口编辑" }
      if (this.lease) await this.release(this.lease)
      const { width, height } = window.getContentBounds()
      const lease: CanvasLease = {
        sessionId,
        window,
        attachmentId: randomUUID(),
        seq: viewportSeq,
        bounds: normalizeCanvasBounds(bounds, width, height, window.webContents.getZoomFactor()),
        ready: false,
        closing: false,
        visible: false,
        pending: Promise.resolve(),
        lifetime: new AbortController()
      }
      this.lease = lease
      const close = () => {
        void this.detach(window, lease).catch(() => undefined)
      }
      lease.removeCloseListener = () => window.removeListener("closed", close)
      window.once("closed", close)
      try {
        const { ready, head } = await this.init(lease)
        return {
          status: "ready",
          attachmentId: lease.attachmentId,
          editorEpoch: ready.editorEpoch,
          revision: head.revision
        }
      } catch (error) {
        await this.release(lease, false)
        return { status: "unavailable", message: String(error) }
      } finally {
        if (this.lease !== lease) window.removeListener("closed", close)
      }
    })
  }

  setViewport(
    window: BrowserWindow,
    update: CanvasAttachment & { viewportSeq: number; bounds: CanvasBounds; visible: boolean }
  ) {
    const lease = this.valid(window, update)
    if (
      !lease ||
      !Number.isSafeInteger(update.viewportSeq) ||
      lease.seq >= update.viewportSeq ||
      typeof update.visible !== "boolean"
    )
      return
    const { width, height } = window.getContentBounds()
    lease.bounds = normalizeCanvasBounds(
      update.bounds,
      width,
      height,
      window.webContents.getZoomFactor()
    )
    lease.seq = update.viewportSeq
    lease.visible = update.visible
    this.show(lease)
  }

  private serialize<T>(lease: CanvasLease, task: () => Promise<T>) {
    const result = lease.pending.then(task)
    lease.pending = result.catch(() => undefined)
    return result
  }

  private async sync(lease: CanvasLease) {
    if (lease.ready && this.host.webContents) {
      const state = await this.host.command({ type: "flush_edit" })
      if ("editing" in state && state.editing) throw new Error("请先完成当前画布操作")
    }
    await lease.pending
    await this.documents.flush(lease.sessionId)
  }

  async flush(window: BrowserWindow, request: CanvasAttachment) {
    const lease = this.valid(window, request)
    if (lease) await this.sync(lease)
  }

  private async release(lease: CanvasLease, flush = true) {
    lease.lifetime.abort()
    if (flush) {
      try { await this.sync(lease) }
      catch (error) {
        if (this.lease === lease && lease.ready) lease.lifetime = new AbortController()
        throw error
      }
    } else await lease.pending
    lease.closing = true
    clearTimeout(lease.viewportTimer)
    lease.removeCloseListener?.()
    if (lease.viewport) this.persistViewport(lease)
    lease.ready = false
    if (this.lease === lease) this.lease = undefined
    await this.host.detach()
  }

  detach(window: BrowserWindow, request: CanvasAttachment) {
    return this.duringTransition(async () => {
      const lease = this.valid(window, request)
      if (lease) await this.release(lease, !window.isDestroyed())
    })
  }

  async flushSession(window: BrowserWindow, sessionId: string) {
    if (this.lease?.sessionId !== sessionId) return
    if (this.lease.window !== window) throw new Error("画布正在另一个窗口编辑")
    await this.sync(this.lease)
  }

  shutdown() {
    return this.duringTransition(async () => {
      const lease = this.lease
      if (!lease) return
      try {
        await this.sync(lease)
      } catch {
        await lease.pending
      }
      await this.release(lease, false)
    })
  }

  async closeSession(window: BrowserWindow, id: string) {
    const lease = this.lease
    if (lease?.sessionId !== id) return
    if (lease.window !== window) throw new Error("画布正在另一个窗口编辑")
    await this.detach(window, lease)
  }

  private persistViewport(lease: CanvasLease) {
    if (!lease.viewport) return
    const viewport = lease.viewport
    lease.viewport = undefined
    try {
      this.viewState?.patch?.(lease.sessionId, viewport)
    } catch (error) {
      console.warn("[Design Canvas] Viewport could not be saved", error)
    }
  }

  private recover(lease: CanvasLease) {
    if (this.lease !== lease || lease.closing || !lease.ready) return
    lease.ready = false
    lease.lifetime.abort()
    this.host.setVisible(false)
    this.status(lease, "recovering")
    void this.duringTransition(async () => {
      if (this.lease !== lease || lease.window.isDestroyed()) return
      await lease.pending
      await this.host.detach()
      try {
        const { head } = await this.init(lease)
        this.status(lease, "committed", head.revision)
      } catch (error) {
        await this.release(lease, false)
        this.status(lease, "unavailable", undefined, String(error))
      }
    })
  }

  private async acknowledge(lease: CanvasLease, message?: string) {
    if (!lease.ready || this.lease !== lease || !this.host.webContents) return
    const { head } = this.documents.current(lease.sessionId)
    await this.host.command({
      type: "ack_edit",
      revision: head.revision,
      canUndo: head.cursor > 0,
      canRedo: head.cursor < head.tip,
      message
    })
  }

  private onChange(lease: CanvasLease, change: CanvasEditorChange) {
    if (this.lease !== lease || !lease.ready) return
    if (change.type === "context-lost") {
      this.recover(lease)
      return
    }
    if (change.type === "dirty") {
      this.status(lease, "saving")
      return
    }
    if (change.type === "viewport") {
      const { x, y, zoom } = change.viewport ?? {}
      if (
        ![x, y, zoom].every(Number.isFinite) ||
        Math.abs(x) > 1e7 ||
        Math.abs(y) > 1e7 ||
        zoom < 0.01 ||
        zoom > 256
      )
        return
      lease.viewport = { x, y, zoom }
      clearTimeout(lease.viewportTimer)
      lease.viewportTimer = setTimeout(() => this.persistViewport(lease), 350)
      return
    }
    if (change.type !== "commit" && change.type !== "history") return
    void this.serialize(lease, async () => {
      try {
        const revision =
          change.type === "commit"
            ? await this.documents.commitCandidate(
                lease.sessionId,
                change.commandId,
                change.baseRevision,
                change.json
              )
            : await this.documents.history(
                lease.sessionId,
                change.action,
                change.commandId,
                change.baseRevision
              )
        if (lease.ready) {
          if (change.type === "history") await this.load(lease)
          else await this.acknowledge(lease)
        }
        this.status(lease, "committed", revision)
        this.schedulePreview(lease, revision)
      } catch (error) {
        this.status(lease, "error", undefined, "编辑未保存，已恢复到上次提交：" + String(error))
        if (lease.ready) await this.load(lease, "编辑未保存，已恢复到上次提交")
      }
    }).catch(() => this.recover(lease))
  }

  history(
    window: BrowserWindow,
    request: CanvasAttachment & { action: "undo" | "redo"; commandId: string; baseRevision: number }
  ) {
    const lease = this.valid(window, request)
    if (!lease?.ready) throw new Error("画布视图不可用")
    return this.serialize(lease, async () => {
      const state = await this.host.command({ type: "get_state" })
      if ("editing" in state && (state.editing || state.saving)) throw new Error("画布正在编辑")
      const revision = await this.documents.history(
        lease.sessionId,
        request.action,
        request.commandId,
        request.baseRevision
      )
      await this.load(lease)
      this.schedulePreview(lease, revision)
      return revision
    })
  }

  async insertDomArtboard(window: BrowserWindow, request: Extract<CanvasDomImportCommit, { mode: "insert" }>,
    compiled: CompiledDomScene, signal: AbortSignal, compilerOptions?: Parameters<typeof runDomCompiler>[2]
  ): Promise<CanvasDomInsertResult> {
    const lease = this.valid(window, request)
    if (!lease?.ready || lease.closing) throw new Error("画布视图不可用")
    if (!Number.isSafeInteger(request.baseRevision) || request.baseRevision < 0) throw new Error("画布修订无效")
    const combined = AbortSignal.any([signal, lease.lifetime.signal])
    const flushed = await this.host.command({ type: "flush_edit" })
    if ("editing" in flushed && flushed.editing) return { status: "busy", revision: this.revision(lease.sessionId) }
    await lease.pending
    return this.serialize(lease, async () => {
      combined.throwIfAborted()
      if (!lease.ready || lease.closing || this.lease !== lease) throw new Error("画布视图不可用")
      const locked = await this.host.command({ type: "lock_dom_insert" })
      if (!("editing" in locked) || locked.editing || locked.saving)
        return { status: "busy", revision: this.revision(lease.sessionId) }
      try {
        const fingerprint = canvasHash(JSON.stringify(["dom-insert", request.jobId, compiled.scene]))
        const result = await this.documents.insertArtboard(lease.sessionId, request.commandId, request.baseRevision,
          fingerprint, combined, target => runDomCompiler({
            type: "merge", target: target.graph.rootId && locked.pageId ? { ...target, pageId: locked.pageId } : target,
            imported: compiled, commandId: request.commandId
          }, combined, compilerOptions), request.expectedWorkspacePath)
        if (result.status === "inserted" && lease.ready) {
          try {
            const viewport = lease.viewport ?? this.viewState?.read?.(lease.sessionId)
            const current = await this.load(lease)
            if (viewport) await this.host.command({ type: "set_viewport", viewport })
            this.status(lease, "committed", current.revision)
            this.schedulePreview(lease, current.revision)
          } catch { this.recover(lease) }
        }
        return result
      } finally {
        if (lease.ready && this.host.webContents) {
          await this.host.command({ type: "unlock_dom_insert" }).catch(() => this.recover(lease))
        }
      }
    })
  }

  private revision(sessionId: string) {
    try { return this.documents.current(sessionId).head.revision }
    catch { return 0 }
  }

  openAgentAccess(sessionId: string, owner?: BrowserWindow, attachmentId?: string) {
    const lease = this.lease
    if (!lease?.ready || lease.closing || lease.lifetime.signal.aborted || lease.sessionId !== sessionId ||
      (owner && lease.window !== owner) || (attachmentId && lease.attachmentId !== attachmentId)) return null
    const signal = lease.lifetime.signal
    return {
      attachmentId: lease.attachmentId,
      signal,
      inspect: (query: CanvasInspection, commandSignal: AbortSignal) =>
        this.readForAgent<CanvasInspectionValue>(lease, { type: "inspect_canvas", query }, AbortSignal.any([signal, commandSignal])),
      capture: (nodeId: string | undefined, commandSignal: AbortSignal) =>
        this.readForAgent<{ revision: number; bytes: Uint8Array }>(lease, { type: "capture_target_png", nodeId }, AbortSignal.any([signal, commandSignal])),
      applyBatch: (batch: CanvasBatchRequest, commandSignal: AbortSignal, runId: string) =>
        this.applyBatch(lease.window, lease, batch, { signal: AbortSignal.any([signal, commandSignal]), runId })
    }
  }

  private readForAgent<T extends { revision: number }>(lease: CanvasLease, command: CanvasCommand, signal: AbortSignal) {
    return this.serialize(lease, async (): Promise<T | CanvasAccessFailure> => {
      const revision = this.revision(lease.sessionId)
      if (signal.aborted) return { status: "cancelled", revision }
      if (this.lease !== lease || !lease.ready || lease.closing) return { status: "unavailable", revision }
      try {
        const value = (await this.host.command(command, { signal })) as T | CanvasAccessFailure
        if ("status" in value) return { status: value.status, revision: this.revision(lease.sessionId) }
        if (this.revision(lease.sessionId) !== value.revision) return { status: "busy", revision: this.revision(lease.sessionId) }
        return value
      } catch (error) {
        if (signal.aborted) return { status: "cancelled", revision: this.revision(lease.sessionId) }
        if (!lease.ready || !this.host.webContents) return { status: "unavailable", revision }
        throw error
      }
    })
  }

  /** Internal entry point for programmatic editing and integration tests. */
  applyBatch(window: BrowserWindow, request: CanvasAttachment, batch: CanvasBatchRequest,
    options: { signal?: AbortSignal; runId?: string } = {}): Promise<CanvasBatchResult> {
    const lease = this.valid(window, request)
    if (!lease?.ready || lease.closing)
      return Promise.resolve({ status: "unavailable", revision: this.revision(request.sessionId) })
    const signal = options.signal
    return this.serialize(lease, async () => {
      const revision = this.revision(lease.sessionId)
      if (signal?.aborted) return { status: "cancelled", revision }
      if (this.lease !== lease || !lease.ready || lease.closing) return { status: "unavailable", revision }
      let candidate = false
      let durable: CanvasBatchResult | undefined
      try {
        const hash = canvasHash(canvasBatchFingerprint(batch))
        const replay = this.documents.batchReceipt(lease.sessionId, batch.commandId, hash)
        if (replay) return replay
        if (batch.baseRevision !== revision) return { status: "conflict", revision }
        const result = (await this.host.command({ type: "batch_edit", batch }, { signal })) as CanvasBatchResult
        if (result.status === "busy") return { status: "busy", revision: this.revision(lease.sessionId) }
        if (result.status !== "committed") return result
        candidate = true
        const snapshot = await this.host.command({ type: "export_scene_json" }, { signal })
        if (!("json" in snapshot)) throw new Error("画布未返回快照")
        await this.documents.commitCandidate(
          lease.sessionId, batch.commandId, batch.baseRevision, snapshot.json,
          { hash, result, ...options }
        )
        durable = result
        await this.acknowledge(lease)
        this.schedulePreview(lease, result.revision)
        return result
      } catch (error) {
        if (candidate && lease.ready && this.host.webContents) {
          await this.load(lease).catch(() => this.recover(lease))
        }
        if (durable) return durable
        const latest = this.revision(lease.sessionId)
        if (signal?.aborted) return { status: "cancelled", revision: latest }
        if (!lease.ready || !this.host.webContents) return { status: "unavailable", revision: latest }
        if (latest !== revision) return { status: "conflict", revision: latest }
        return { status: "rejected", revision: latest, message: error instanceof Error ? error.message : String(error) }
      }
    })
  }

  private schedulePreview(lease: CanvasLease, revision: number) {
    if (!lease.ready || !this.host.webContents || lease.previewAttempt === revision) return
    lease.previewAttempt = revision
    setTimeout(() => {
      if (!lease.ready || this.lease !== lease) return
      void this.serialize(lease, async () => {
        if (!lease.ready || this.lease !== lease) return
        const { head } = this.documents.current(lease.sessionId)
        if (head.previewRevision === revision || head.revision !== revision) return
        const result = await this.host.command({ type: "capture_png" }, { timeoutMs: 10_000 })
        if ("bytes" in result)
          await this.documents.savePreview(lease.sessionId, revision, result.bytes)
      }).catch(() => undefined)
    }, 250).unref()
  }
}

export function registerDesignCanvasHandlers(options: {
  documents: CanvasDocumentService
  resolveDesignSystem?: (id: string) => import("../../shared/design-system").DesignSystemInfo | undefined
  host?: DesignCanvasEditorHost
  isOwner?: (window: BrowserWindow) => boolean
  decoderOptions?: Parameters<typeof decodeFigInView>[2]
  workspace: () => string
  canOpen: (senderId: number, sessionId: string) => boolean
  canPreview?: (senderId: number) => boolean
  watch?: (sender: Electron.WebContents, id: string) => void
  patchViewport?: (id: string, state: CanvasViewportState) => void
  readViewport?: (id: string) => CanvasViewportState | undefined
  copyStagedEntry?: DesignPackageService["copyStagedEntry"]
  readHtmlSession?: (source: HtmlSessionSource) => DesignSessionSnapshot
}) {
  const controller = new DesignCanvasController(options.documents, options.host, {
    patch: options.patchViewport,
    read: options.readViewport
  })
  const importer = new CanvasFigImporter(options.documents, options.decoderOptions)
  const watchers = new WeakSet<Electron.WebContents>()
  const requireOpen = (event: IpcMainInvokeEvent, id: string) => {
    const window = senderWindow(event, options.isOwner)
    if (!options.canOpen(event.sender.id, id)) throw new Error("此窗口未打开画布会话")
    return window
  }
  ipcMain.handle(CANVAS_API.create, async (event, request) => {
    senderWindow(event, options.isOwner)
    const designSystem = request?.designSystemId ? options.resolveDesignSystem?.(request.designSystemId) : undefined
    if (request?.designSystemId && !designSystem) throw new Error("设计系统不可用")
    const snapshot = await options.documents.create({
      requestId: request?.requestId,
      workspace: request?.workspacePath ?? options.workspace(),
      designSystem
    })
    options.watch?.(event.sender, snapshot.id)
    return snapshot
  })
  ipcMain.handle(CANVAS_API.attach, (event, request) =>
    controller.attach(
      requireOpen(event, request?.sessionId),
      request.sessionId,
      request.bounds,
      request.viewportSeq
    )
  )
  ipcMain.handle(CANVAS_API.setViewport, (event, request) =>
    controller.setViewport(senderWindow(event, options.isOwner), request)
  )
  ipcMain.handle(CANVAS_API.flush, (event, request) =>
    controller.flush(senderWindow(event, options.isOwner), request)
  )
  ipcMain.handle(CANVAS_API.detach, (event, request) =>
    controller.detach(senderWindow(event, options.isOwner), request)
  )
  ipcMain.handle(CANVAS_API.history, (event, request) =>
    controller.history(senderWindow(event, options.isOwner), request)
  )
  ipcMain.handle(CANVAS_API.preview, async (event, request) => {
    senderWindow(event, options.isOwner)
    if (
      !options.canOpen(event.sender.id, request?.sessionId) &&
      !options.canPreview?.(event.sender.id)
    )
      throw new Error("此窗口未打开设计画廊")
    const result = await options.documents.preview(request?.sessionId, request?.revision)
    return result ? Uint8Array.from(result) : null
  })
  ipcMain.handle(CANVAS_API.stageImport, (event, request) => {
    const owner = senderWindow(event, options.isOwner)
    if (!watchers.has(event.sender)) {
      const id = event.sender.id
      watchers.add(event.sender)
      event.sender.once("destroyed", () => importer.cancelOwner(id))
    }
    return importer.stageFigImport(
      owner,
      request?.requestId,
      request?.workspacePath ?? options.workspace(),
      (phase) => {
        if (!event.sender.isDestroyed())
          event.sender.send(CANVAS_API.jobProgress, { jobId: request.requestId, phase })
      }
    )
  })
  ipcMain.handle(CANVAS_API.commitImport, async (event, request) => {
    senderWindow(event, options.isOwner)
    const snapshot = await importer.commitFigImport(
      event.sender.id,
      request?.jobId,
      request?.selectedIds,
      request?.commandId
    )
    options.watch?.(event.sender, snapshot.id)
    return snapshot
  })
  ipcMain.handle(CANVAS_API.cancelJob, (event, request) => {
    senderWindow(event, options.isOwner)
    importer.cancelJob(event.sender.id, request?.jobId)
  })
  const domImporter = new CanvasDomImporter({
    compiler: options.decoderOptions, copyStagedEntry: options.copyStagedEntry
  })
  const domWatchers = new WeakSet<Electron.WebContents>()
  const progressFor = (sender: Electron.WebContents, jobId: string) => (message: string) => {
    if (!sender.isDestroyed()) sender.send(CANVAS_API.domImportProgress, { jobId, message })
  }
  ipcMain.handle(CANVAS_API.stageDomImport, (event, request: CanvasDomImportRequest) => {
    const owner = senderWindow(event, options.isOwner)
    if (!domWatchers.has(event.sender)) {
      const id = event.sender.id
      domWatchers.add(event.sender)
      const cleanup = () => domImporter.cancelOwner(id)
      event.sender.once("destroyed", cleanup)
      event.sender.on("render-process-gone", cleanup)
      event.sender.on("did-start-navigation", (_event, _url, inPlace, main) => {
        if (main && !inPlace) cleanup()
      })
    }
    const source = request?.source
    let session: DesignSessionSnapshot | undefined
    if (source?.type === "html-session") {
      requireOpen(event, source.sessionId)
      session = options.readHtmlSession?.(source)
      if (!session?.workspacePath) throw new Error("当前设计工作目录不可用")
    }
    return domImporter.stage(owner, request, session?.workspacePath ?? request?.workspacePath ?? options.workspace(),
      progressFor(event.sender, request?.requestId), session)
  })
  ipcMain.handle(CANVAS_API.renderDomImport, (event, request: { jobId: string; entry: string }) => {
    senderWindow(event, options.isOwner)
    return domImporter.render(event.sender.id, request?.jobId, request?.entry, progressFor(event.sender, request?.jobId))
  })
  ipcMain.handle(CANVAS_API.cancelDomImport, (event, request: { jobId: string }) => {
    senderWindow(event, options.isOwner)
    domImporter.cancel(event.sender.id, request?.jobId)
  })
  ipcMain.handle(CANVAS_API.commitDomImport, (event, request: CanvasDomImportCommit) => {
    if (request?.mode === "insert") {
      const owner = requireOpen(event, request.sessionId)
      return domImporter.commit(event.sender.id, request, async (data, signal) => {
        const workspace = await realpath(data.workspace)
        if (request.expectedWorkspacePath && await realpath(request.expectedWorkspacePath) !== workspace)
          throw new Error("画布工作目录已切换，请重新导入")
        signal.throwIfAborted()
        return controller.insertDomArtboard(owner, { ...request, expectedWorkspacePath: workspace },
          data.compiled, signal, options.decoderOptions)
      })
    }
    senderWindow(event, options.isOwner)
    if (request?.mode !== "new") throw new Error("无效的画布导入方式")
    return domImporter.commit(event.sender.id, request, async (data, signal) => {
      signal.throwIfAborted()
      const designSystem = data.conversion ? data.designSystem
        : request.designSystemId ? options.resolveDesignSystem?.(request.designSystemId) : undefined
      if (!data.conversion && request.designSystemId && !designSystem) throw new Error("设计系统不可用")
      const snapshot = await options.documents.create({
        workspace: data.workspace, requestId: "dom_" + canvasHash(request.jobId + ":" + request.commandId),
        source: data.source, title: data.title, scene: JSON.stringify(data.compiled.scene),
        diagnostics: data.compiled.diagnostics, preview: data.preview, designSystem, signal
      })
      if (!event.sender.isDestroyed()) options.watch?.(event.sender, snapshot.id)
      return { status: "created" as const, session: snapshot }
    })
  })
  return Object.assign(controller, { shutdownDomImports: () => domImporter.shutdown() })
}

