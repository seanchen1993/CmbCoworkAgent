import type { DesignSessionWorkspaces } from "../services/design/session-workspace"
import {
  CodegenError,
  type CodegenCanvasScope,
  type CodegenScope
} from "../../shared/design-codegen"
import { randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron"
import {
  canvasBatchFingerprint,
  CANVAS_API,
  DESIGN_CANVAS_PROTOCOL,
  isCanvasBatchSizeAllowed,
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
  type CanvasImagePickerResult,
  type CanvasImagePlacement,
  type CanvasImagePlacementTarget,
  type CanvasImportFocus,
  type CanvasLayerSelection,
  type CanvasOperation,
  type DesignCanvasCreateRequest,
  type CanvasFigImportCommit,
  type CanvasDomImportCommit,
  type CanvasDomImportRequest,
  type CanvasDomInsertResult,
  type CanvasSessionStatus,
  type CanvasRunTarget,
  type CanvasState,
  type CanvasViewportState
} from "../../shared/design-canvas"
import { inspectCanvasImage } from "../services/design/canvas/image-assets"
import { locateCanvasSpace } from "../services/design/canvas/canvas-space"
import { DESIGN_PAGE_ASSET_MAX_FILES } from "../../shared/design-assets"
import {
  CODEGEN_ARTBOARDS,
  canvasHash,
  parseCanvasScene
} from "../services/design/canvas/document-store"
import { canvasBinaryImageFingerprint } from "../../shared/design-canvas-scene"
import type { CanvasDocumentService } from "../services/design/canvas/document-service"
import {
  getDesignCanvasEditorHost,
  type DesignCanvasEditorHost
} from "../services/design/canvas/editor-host"
import { CanvasFigImporter, type decodeFigInView } from "../services/design/canvas/fig-import"

import { CanvasPixsoImporter } from "../services/design/canvas/pixso-import"
import type {
  CanvasPixsoImportRequest,
  CanvasPixsoImportCommit
} from "../../shared/design-canvas-pixso-ipc"
import { CanvasDomImporter } from "../services/design/canvas/dom-import"
import { designModeTelemetry } from "../services/design/design-mode-telemetry"
import { exceedsBoardBudget } from "../services/design/canvas/dom-batches"
import { runDomCompiler } from "../services/design/canvas/dom-compiler-host"
import type { HtmlSessionSource } from "../services/design/canvas/html-session-input"
import type { DesignPackageService } from "../services/design/design-package"
import type { DesignSessionSnapshot } from "../../shared/managed-design-session"
import type { CompiledDomScene } from "../services/design/canvas/dom-to-scene"
import { isCanvasInteractivePreviewRequest } from "../../shared/design-canvas-preview-ipc"

/** Flushes the active canvas before a plugin runtime is stopped or uninstalled. */
export async function flushCanvasForPlugin(host: DesignCanvasEditorHost = getDesignCanvasEditorHost()): Promise<void> {
  if (host.webContents && !host.webContents.isDestroyed()) await host.command({ type: "flush_edit" })
  const deadline = Date.now() + 16_000
  while (host.webContents && !host.webContents.isDestroyed() && Date.now() < deadline) {
    const state = await host.command({ type: "get_state" })
    if (!("saving" in state) || !state.saving) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  if (host.webContents && !host.webContents.isDestroyed()) throw new Error("画布未确认保存")
}
import {
  isCanvasThemeSequence,
  isCanvasThemeSnapshot,
  type CanvasThemeSnapshot,
  type CanvasThemeUpdate
} from "../../shared/design-canvas-theme"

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
  lastViewport?: CanvasViewportState
  layerSelection?: CanvasLayerSelection
  previewAttempt?: number
  displayedRevision?: number
  readOnly?: boolean
  removeCloseListener?: () => void
  theme?: CanvasThemeUpdate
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
    },
    private readonly execution = false,
    private readonly onUserMutation?: (sessionId: string, revision: number) => void,
    private readonly onPreviewModeRequest?: (
      sessionId: string,
      mode: "preview" | "editor",
      window: BrowserWindow
    ) => void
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

  private async load(
    lease: CanvasLease,
    options: { message?: string; fitImport?: CanvasImportFocus; preservePluginIncarnation?: boolean } = {}
  ) {
    const preserveView = lease.ready
    const { head, json, images, diagnostics } = await this.documents.load(lease.sessionId)
    const { message, fitImport } = options
    const initialImport = head.source !== "blank" && head.revision === 0
    const loaded = await this.host.command({
      type: "load_scene_json",
      json,
      images,
      diagnostics,
      durable: true,
      documentId: `${lease.sessionId}/${lease.attachmentId}`,
      canUndo: head.cursor > 0,
      canRedo: head.cursor < head.tip,
      message,
      preserveView,
      fitImport: fitImport === "page" && !initialImport ? undefined : fitImport,
      preservePluginIncarnation: options.preservePluginIncarnation,
      restoreSelection: !preserveView ? lease.layerSelection : undefined
    })
    if (!lease.ready && loaded && "selection" in loaded && Array.isArray(loaded.selection))
      lease.layerSelection = { pageId: loaded.pageId, selectedNodeIds: loaded.selection }
    lease.displayedRevision = head.revision
    return head
  }

  private async init(lease: CanvasLease) {
    const ready = await this.host.attach(lease.window, {
      bounds: lease.bounds,
      theme: lease.theme,
      onChange: (change) => this.onChange(lease, change),
      onClosed: () => this.recover(lease),
      onRequestPreviewMode: (mode) => this.onPreviewModeRequest?.(lease.sessionId, mode, lease.window)
    })
    const viewport = lease.lastViewport ?? this.viewState?.read?.(lease.sessionId)
    const head = await this.load(lease, {
      fitImport: !this.execution && !viewport && !lease.layerSelection ? "page" : undefined
    })
    if (lease.lifetime.signal.aborted) lease.lifetime = new AbortController()
    if (viewport) await this.host.command({ type: "set_viewport", viewport })
    lease.ready = true
    await this.updateReadOnly(lease)
    this.show(lease)
    this.schedulePreview(lease, head.revision)
    return { ready, head }
  }

  attach(
    window: BrowserWindow,
    sessionId: string,
    bounds: CanvasBounds,
    viewportSeq: number,
    theme?: CanvasThemeSnapshot
  ): Promise<CanvasAvailabilityStatus> {
    return this.duringTransition(async () => {
      if (theme !== undefined && (this.execution || !isCanvasThemeSnapshot(theme)))
        throw new Error("画布主题无效")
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
        theme: theme && { sequence: 0, theme },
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

  setTheme(window: BrowserWindow, update: CanvasAttachment & CanvasThemeUpdate) {
    const lease = this.valid(window, update)
    if (
      !lease?.theme ||
      lease.closing ||
      this.execution ||
      Object.keys(update).length !== 4 ||
      !isCanvasThemeSequence(update.sequence) ||
      update.sequence <= lease.theme.sequence ||
      !isCanvasThemeSnapshot(update.theme)
    )
      return { applied: false }
    lease.theme = { sequence: update.sequence, theme: update.theme }
    this.host.setTheme(lease.theme)
    return { applied: true }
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
      return { applied: false }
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
    return { applied: true }
  }

  private async updateReadOnly(
    lease: CanvasLease,
    value = this.documents.isReadOnly(lease.sessionId)
  ) {
    if (this.execution || lease.readOnly === value) return
    await this.host.command({ type: "set_read_only", value })
    lease.readOnly = value
  }

  refreshSession(id: string) {
    const lease = this.lease
    return lease?.sessionId === id ? this.refresh(lease.window, lease) : undefined
  }

  refresh(window: BrowserWindow, request: CanvasAttachment) {
    const lease = this.valid(window, request)
    if (!lease?.ready) return
    return this.serialize(lease, async () => {
      if (this.lease !== lease || !lease.ready) return
      const revision = this.revision(lease.sessionId)
      if (
        lease.displayedRevision !== revision &&
        (lease.readOnly || this.documents.isReadOnly(lease.sessionId))
      ) {
        await this.load(lease)
      }
      await this.updateReadOnly(lease)
    }).catch(() => this.recover(lease))
  }

  async prepareRun<T>(
    window: BrowserWindow,
    id: string,
    start: (target: CanvasRunTarget) => T | Promise<T>
  ): Promise<T> {
    const lease = this.lease
    if (!lease?.ready || lease.window !== window || lease.sessionId !== id)
      throw new Error("请等离线画布加载完成后再提交")
    this.documents.assertEditable(id)
    await this.sync(lease)
    return this.serialize(lease, async () => {
      this.documents.assertEditable(id)
      if (this.lease !== lease || !lease.ready) throw new Error("画布会话已切换")
      await this.updateReadOnly(lease, true)
      let finishSubmission: (() => boolean) | undefined
      try {
        await this.documents.flush(id)
        finishSubmission = this.documents.beginRunSubmission(id)
        const state = await this.readSettledCanvas(lease)
        return await start({
          startRevision: state.revision,
          pageId: state.pageId,
          selectedNodeIds: state.selection.slice(0, 100)
        })
      } finally {
        finishSubmission?.()
        if (this.lease === lease) await this.updateReadOnly(lease).catch(() => this.recover(lease))
      }
    })
  }

  private async readSettledCanvas(lease: CanvasLease) {
    const state = (await this.host.command({ type: "get_state" })) as CanvasState
    if (
      this.lease !== lease ||
      !lease.ready ||
      lease.lifetime.signal.aborted ||
      !("pageId" in state) ||
      state.editing ||
      state.saving ||
      state.revision !== lease.displayedRevision ||
      state.revision !== this.revision(lease.sessionId)
    ) {
      throw new CodegenError("UNAVAILABLE", "画布已变更，请重试", true)
    }
    return state
  }

  private async codegenLease(window: BrowserWindow, attachment: CanvasAttachment) {
    const lease = this.valid(window, attachment)
    if (!lease?.ready) throw new CodegenError("UNAVAILABLE", "画布尚未就绪，请重试", true)
    await this.sync(lease).catch(() => {
      throw new CodegenError("UNAVAILABLE", "请完成画布编辑后重试", true)
    })
    return lease
  }

  async describeCodegenScope(
    window: BrowserWindow,
    attachment: CanvasAttachment
  ): Promise<CodegenCanvasScope> {
    const lease = await this.codegenLease(window, attachment)
    return this.serialize(lease, async () => {
      const state = await this.readSettledCanvas(lease)
      return {
        pageId: state.pageId,
        revision: state.revision,
        selection: state.selection,
        artboards: state.nodes
          .filter(
            (node) =>
              node.parentId === state.pageId &&
              node.visible !== false &&
              CODEGEN_ARTBOARDS.has(node.type)
          )
          .map(({ id, name }) => ({ id, name }))
      }
    })
  }

  async captureCodegenSnapshot(
    window: BrowserWindow,
    input: CanvasAttachment & {
      scope: CodegenScope
      pageId: string
      revision: number
      workspace: string
    },
    directory: string,
    signal: AbortSignal
  ) {
    const lease = await this.codegenLease(window, input)
    const { pin } = await this.serialize(lease, async () => {
      signal.throwIfAborted()
      const state = await this.readSettledCanvas(lease)
      const selected = new Set(state.selection)
      if (
        state.pageId !== input.pageId ||
        state.revision !== input.revision ||
        (input.scope.kind === "selected-layers" &&
          (selected.size !== input.scope.nodeIds.length ||
            input.scope.nodeIds.some((id) => !selected.has(id))))
      ) {
        throw new CodegenError("UNAVAILABLE", "画布选区已变更，请重试", true)
      }
      return {
        pin: this.documents.pinCodegenSnapshot(
          input.sessionId,
          input,
          input.scope,
          directory,
          signal
        )
      }
    })
    return pin
  }

  async prepareBriefRun<T>(
    id: string,
    start: (target?: CanvasRunTarget) => T,
    owner?: BrowserWindow
  ): Promise<T> {
    if (owner) return this.prepareRun(owner, id, start)
    const lease = this.lease
    if (lease?.sessionId === id && lease.ready) return this.prepareRun(lease.window, id, start)
    await this.documents.flush(id)
    const finish = this.documents.beginRunSubmission(id)
    try {
      return start()
    } finally {
      finish()
    }
  }

  async setExecutionTarget(target: CanvasRunTarget) {
    await this.host.command({
      type: "set_target",
      pageId: target.pageId,
      selectedNodeIds: target.selectedNodeIds
    })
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
      try {
        await this.sync(lease)
      } catch (error) {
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
    await this.duringTransition(async () => {
      if (this.lease === lease) await this.release(lease, false)
    })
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
    lease.readOnly = undefined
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
    lease.displayedRevision = head.revision
  }

  private onChange(lease: CanvasLease, change: CanvasEditorChange) {
    if (this.lease !== lease || !lease.ready) return
    if (change.type === "context-lost") {
      this.recover(lease)
      return
    }
    if (change.type === "image-selection") {
      const selection = change.selection
      if (
        selection &&
        typeof selection.pageId === "string" &&
        selection.pageId.length <= 256 &&
        Array.isArray(selection.selectedNodeIds) &&
        selection.selectedNodeIds.length <= 50_000 &&
        selection.selectedNodeIds.every((id) => typeof id === "string" && id.length <= 256)
      )
        lease.layerSelection = selection
      if (!this.execution && !lease.window.isDestroyed())
        lease.window.webContents.send(CANVAS_API.status, {
          sessionId: lease.sessionId,
          attachmentId: lease.attachmentId,
          status: "image-selection",
          canReplaceImage: change.canReplace === true
        } satisfies CanvasSessionStatus)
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
      lease.lastViewport = lease.viewport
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
                { json: change.json, images: change.images }
              )
            : await this.documents.history(
                lease.sessionId,
                change.action,
                change.commandId,
                change.baseRevision
              )
        if (lease.ready) {
          if (change.type === "history") await this.load(lease, { preservePluginIncarnation: true })
          else await this.acknowledge(lease)
        }
        this.status(lease, "committed", revision)
        if (!this.execution) this.onUserMutation?.(lease.sessionId, revision)
        this.schedulePreview(lease, revision)
      } catch (error) {
        this.status(lease, "error", undefined, "编辑未保存，已恢复到上次提交：" + String(error))
        if (lease.ready) await this.load(lease, { message: "编辑未保存，已恢复到上次提交" })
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
      await this.load(lease, { preservePluginIncarnation: true })
      if (!this.execution) this.onUserMutation?.(lease.sessionId, revision)
      this.schedulePreview(lease, revision)
      return revision
    })
  }

  async insertImportedArtboards(
    window: BrowserWindow,
    request: Extract<CanvasDomImportCommit, { mode: "insert" }>,
    compiled: Pick<CompiledDomScene, "scene" | "images" | "diagnostics"> &
      Partial<Pick<CompiledDomScene, "artboardId">> & { sourcePageId?: string },
    signal: AbortSignal,
    compilerOptions?: Parameters<typeof runDomCompiler>[2]
  ): Promise<CanvasDomInsertResult> {
    const lease = this.valid(window, request)
    if (!lease?.ready || lease.closing) throw new Error("画布视图不可用")
    this.documents.assertEditable(lease.sessionId)
    if (!Number.isSafeInteger(request.baseRevision) || request.baseRevision < 0)
      throw new Error("画布修订无效")
    const combined = AbortSignal.any([signal, lease.lifetime.signal])
    const flushed = await this.host.command({ type: "flush_edit" })
    if ("editing" in flushed && flushed.editing)
      return { status: "busy", revision: this.revision(lease.sessionId) }
    await lease.pending
    return this.serialize(lease, async () => {
      combined.throwIfAborted()
      if (!lease.ready || lease.closing || this.lease !== lease) throw new Error("画布视图不可用")
      const locked = await this.host.command({ type: "lock_dom_insert" })
      if (!("editing" in locked) || locked.editing || locked.saving)
        return { status: "busy", revision: this.revision(lease.sessionId) }
      try {
        const fingerprint = canvasHash(
          JSON.stringify([
            compiled.artboardId ? "dom-insert" : "pixso-insert",
            request.jobId,
            compiled.scene,
            await canvasBinaryImageFingerprint(compiled.images),
            ...(compiled.sourcePageId === undefined ? [] : [compiled.sourcePageId])
          ])
        )
        // A replay returns its receipt without running the merge and must not move the view again.
        let insertedRootIds: string[] | undefined
        const result = await this.documents.insertArtboard(
          lease.sessionId,
          request.commandId,
          request.baseRevision,
          fingerprint,
          combined,
          async (current) => {
            const target =
              current.scene.graph.rootId && locked.pageId
                ? { ...current, scene: { ...current.scene, pageId: locked.pageId } }
                : current
            const merged = await runDomCompiler(
              compiled.artboardId
                ? {
                    type: "merge",
                    target: target.scene,
                    targetImages: current.images,
                    imported: { ...compiled, artboardId: compiled.artboardId },
                    commandId: request.commandId
                  }
                : {
                    type: "merge-roots",
                    target: target.scene,
                    targetImages: current.images,
                    imported: compiled,
                    commandId: request.commandId,
                    sourcePageId: compiled.sourcePageId
                  },
              combined,
              compilerOptions
            )
            insertedRootIds = merged.insertedRootIds
            return merged
          },
          request.expectedWorkspacePath
        )
        if (result.status === "inserted" && lease.ready) {
          try {
            const current = await this.load(lease, {
              fitImport: insertedRootIds ? { nodeIds: insertedRootIds } : undefined
            })
            this.status(lease, "committed", current.revision)
            this.schedulePreview(lease, current.revision)
          } catch {
            this.recover(lease)
          }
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
    try {
      return this.documents.current(sessionId).head.revision
    } catch {
      return 0
    }
  }

  openAgentAccess(sessionId: string, owner?: BrowserWindow, attachmentId?: string) {
    const lease = this.lease
    if (
      !lease?.ready ||
      lease.closing ||
      lease.lifetime.signal.aborted ||
      lease.sessionId !== sessionId ||
      (owner && lease.window !== owner) ||
      (attachmentId && lease.attachmentId !== attachmentId)
    )
      return null
    const signal = lease.lifetime.signal
    return {
      attachmentId: lease.attachmentId,
      signal,
      inspect: (query: CanvasInspection, commandSignal: AbortSignal) =>
        this.readForAgent<CanvasInspectionValue>(
          lease,
          { type: "inspect_canvas", query },
          AbortSignal.any([signal, commandSignal])
        ),
      capture: (nodeId: string | undefined, commandSignal: AbortSignal) =>
        this.readForAgent<{ revision: number; bytes: Uint8Array }>(
          lease,
          { type: "capture_target_png", nodeId },
          AbortSignal.any([signal, commandSignal])
        ),
      applyBatch: (batch: CanvasBatchRequest, commandSignal: AbortSignal, runId: string) =>
        this.applyBatch(lease.window, lease, batch, {
          signal: AbortSignal.any([signal, commandSignal]),
          runId
        })
    }
  }

  private readForAgent<T extends { revision: number }>(
    lease: CanvasLease,
    command: CanvasCommand,
    signal: AbortSignal
  ) {
    return this.serialize(lease, async (): Promise<T | CanvasAccessFailure> => {
      const revision = this.revision(lease.sessionId)
      if (signal.aborted) return { status: "cancelled", revision }
      if (this.lease !== lease || !lease.ready || lease.closing)
        return { status: "unavailable", revision }
      try {
        const value = (await this.host.command(command, { signal })) as T | CanvasAccessFailure
        if ("status" in value)
          return { status: value.status, revision: this.revision(lease.sessionId) }
        if (this.revision(lease.sessionId) !== value.revision)
          return { status: "busy", revision: this.revision(lease.sessionId) }
        return value
      } catch (error) {
        if (signal.aborted) return { status: "cancelled", revision: this.revision(lease.sessionId) }
        if (!lease.ready || !this.host.webContents) return { status: "unavailable", revision }
        throw error
      }
    })
  }

  async imagePlacement(
    window: BrowserWindow,
    request: CanvasAttachment,
    intent: "insert" | "replace"
  ): Promise<NonNullable<Extract<CanvasImagePickerResult, { status: "ready" }>["placement"]>> {
    const lease = this.valid(window, request)
    if (!lease?.ready) throw new Error("画布视图不可用")
    this.documents.assertEditable(request.sessionId)
    await this.sync(lease)
    const state = (await this.host.command({ type: "get_state" })) as CanvasState
    const selected =
      state.selection.length === 1
        ? state.nodes.find((node) => node.id === state.selection[0])
        : undefined
    let target: CanvasImagePlacementTarget = { kind: "insert" }
    if (intent === "replace") {
      if (!selected || selected.locked || (selected.imageFillIndex ?? -1) < 0)
        throw new Error("请选择一个可编辑且包含图片填充的图层")
      target = { kind: "replace", nodeId: selected.id, fillIndex: selected.imageFillIndex! }
    }
    return { baseRevision: state.revision, pageId: state.pageId, target }
  }

  async placeImage(
    window: BrowserWindow,
    request: CanvasImagePlacement
  ): Promise<CanvasBatchResult> {
    if (
      typeof request?.commandId !== "string" ||
      !/^[\w-]{1,128}$/.test(request.commandId) ||
      !Number.isSafeInteger(request.baseRevision) ||
      request.baseRevision < 0 ||
      typeof request.pageId !== "string" ||
      request.pageId.length > 256 ||
      typeof request.assetId !== "string" ||
      !/^[a-f0-9]{64}$/.test(request.assetId) ||
      (request.target?.kind !== "insert" &&
        (request.target?.kind !== "replace" ||
          typeof request.target.nodeId !== "string" ||
          request.target.nodeId.length > 256 ||
          !Number.isSafeInteger(request.target.fillIndex) ||
          request.target.fillIndex < 0))
    )
      throw new Error("画布图片命令无效")
    const lease = this.valid(window, request)
    const { sessionId, commandId, baseRevision, pageId, assetId, target } = request
    if (!lease?.ready) return { status: "unavailable", revision: this.revision(sessionId) }
    const fingerprint = canvasHash(
      JSON.stringify([
        "place-image",
        assetId,
        baseRevision,
        pageId,
        target.kind,
        ...(target.kind === "replace" ? [target.nodeId, target.fillIndex] : [])
      ])
    )
    const prior = this.documents.batchReceipt(sessionId, commandId, fingerprint)
    if (prior) return prior
    this.documents.assertEditable(sessionId)
    const [ref] = await this.documents.imageReferences(sessionId, [{ assetId }])
    const bytes = await this.documents.imageBytes(sessionId, assetId)
    const operations: CanvasOperation[] = []
    if (target.kind === "replace") {
      operations.push({
        type: "image_fill",
        nodeId: target.nodeId,
        bytes,
        fillIndex: target.fillIndex
      })
    } else {
      const info = await this.host.command({ type: "inspect_canvas", query: { kind: "state" } })
      if (!("pageId" in info) || info.pageId !== pageId || info.revision !== baseRevision)
        return { status: "conflict", revision: this.revision(sessionId) }
      const scale = Math.min(1, 800 / Math.max(ref.width, ref.height))
      const width = Math.max(1, Math.round(ref.width * scale))
      const height = Math.max(1, Math.round(ref.height * scale))
      const position = locateCanvasSpace(
        "occupiedBounds" in info ? (info.occupiedBounds ?? []) : [],
        width,
        height
      )
      if (!position)
        return { status: "rejected", revision: baseRevision, message: "当前画布没有足够空间" }
      operations.push(
        {
          type: "create_shape",
          shape: "RECTANGLE",
          parentId: pageId,
          binding: "image",
          properties: { name: ref.filename, width, height, ...position }
        },
        { type: "image_fill", nodeId: "$image", bytes }
      )
    }
    const result = await this.applyBatch(
      window,
      request,
      { protocol: DESIGN_CANVAS_PROTOCOL, commandId, baseRevision, operations },
      {
        fingerprint,
        check: async () => {
          const state = (await this.host.command({ type: "get_state" })) as CanvasState
          return (
            state.pageId === pageId &&
            (!("nodeId" in target) ||
              (state.selection.length === 1 && state.selection[0] === target.nodeId))
          )
        },
        selectBinding: target.kind === "insert" ? "image" : undefined
      }
    )
    return result
  }

  /** Internal entry point for programmatic editing and integration tests. */
  applyBatch(
    window: BrowserWindow,
    request: CanvasAttachment,
    batch: CanvasBatchRequest,
    options: {
      signal?: AbortSignal
      runId?: string
      fingerprint?: string
      check?: () => Promise<boolean>
      selectBinding?: string
    } = {}
  ): Promise<CanvasBatchResult> {
    const lease = this.valid(window, request)
    if (!lease?.ready || lease.closing)
      return Promise.resolve({ status: "unavailable", revision: this.revision(request.sessionId) })
    if (!isCanvasBatchSizeAllowed(batch))
      return Promise.resolve({
        status: "rejected",
        revision: this.revision(request.sessionId),
        message: "画布批次超限"
      })
    const signal = options.signal
    return this.serialize(lease, async () => {
      const revision = this.revision(lease.sessionId)
      if (signal?.aborted) return { status: "cancelled", revision }
      if (this.lease !== lease || !lease.ready || lease.closing)
        return { status: "unavailable", revision }
      if (!options.runId && this.documents.isReadOnly(lease.sessionId))
        return { status: "busy", revision }
      let candidate = false
      let durable: CanvasBatchResult | undefined
      try {
        const hash = options.fingerprint ?? canvasHash(canvasBatchFingerprint(batch))
        const replay = this.documents.batchReceipt(lease.sessionId, batch.commandId, hash)
        if (replay) return replay
        if (batch.baseRevision !== revision || (options.check && !(await options.check())))
          return { status: "conflict", revision }
        const result = (await this.host.command(
          { type: "batch_edit", batch },
          { signal }
        )) as CanvasBatchResult
        if (result.status === "busy")
          return { status: "busy", revision: this.revision(lease.sessionId) }
        if (result.status !== "committed") return result
        candidate = true
        const snapshot = await this.host.command({ type: "export_scene_json" }, { signal })
        if (!("json" in snapshot)) throw new Error("画布未返回快照")
        await this.documents.commitCandidate(
          lease.sessionId,
          batch.commandId,
          batch.baseRevision,
          { json: snapshot.json, images: snapshot.images },
          { hash, result, sectionId: batch.sectionId, ...options }
        )
        durable = result
        if (!options.runId && !this.execution) this.onUserMutation?.(lease.sessionId, result.revision)
        await this.acknowledge(lease)
        if (options.selectBinding && result.bindings[options.selectBinding]) {
          const state = (await this.host.command({ type: "get_state" })) as CanvasState
          await this.host.command({
            type: "set_target",
            pageId: state.pageId,
            selectedNodeIds: [result.bindings[options.selectBinding]]
          })
        }
        this.schedulePreview(lease, result.revision)
        return result
      } catch (error) {
        if (candidate && lease.ready && this.host.webContents) {
          await this.load(lease).catch(() => this.recover(lease))
        }
        if (durable) return durable
        const latest = this.revision(lease.sessionId)
        if (signal?.aborted) return { status: "cancelled", revision: latest }
        if (!lease.ready || !this.host.webContents)
          return { status: "unavailable", revision: latest }
        if (latest !== revision) return { status: "conflict", revision: latest }
        return {
          status: "rejected",
          revision: latest,
          message: error instanceof Error ? error.message : String(error)
        }
      }
    })
  }

  async saveExecutionPreview(id: string) {
    const lease = this.lease
    if (!this.execution || !lease?.ready || lease.sessionId !== id) return
    await this.serialize(lease, async () => {
      if (!lease.ready || this.lease !== lease) return
      const { head } = this.documents.current(id)
      if (head.previewRevision === head.revision) return
      const captured = await this.host.command({ type: "capture_png" }, { timeoutMs: 10_000 })
      if ("bytes" in captured) await this.documents.savePreview(id, head.revision, captured.bytes)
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
  withGroupCreation: <T>(groupId: string | null | undefined, work: () => Promise<T>) => Promise<T>
  readSessionGroup: (id: string) => string | null
  resolveDesignSystem?: (
    id: string
  ) => import("../../shared/design-system").DesignSystemInfo | undefined
  host?: DesignCanvasEditorHost
  isOwner?: (window: BrowserWindow) => boolean
  decoderOptions?: Parameters<typeof decodeFigInView>[2]
  workspace: () => string
  workspaces?: DesignSessionWorkspaces
  readWorkspace?: (id: string, revision?: number) => string
  canOpen: (senderId: number, sessionId: string) => boolean
  canPreview?: (senderId: number) => boolean
  watch?: (sender: Electron.WebContents, id: string) => void
  patchViewport?: (id: string, state: CanvasViewportState) => void
  readViewport?: (id: string) => CanvasViewportState | undefined
  copyStagedEntry?: DesignPackageService["copyStagedEntry"]
  readHtmlSession?: (source: HtmlSessionSource) => DesignSessionSnapshot
  onUserMutation?: (sessionId: string, revision: number) => void
  onPreviewModeRequest?: (
    sessionId: string,
    mode: "preview" | "editor",
    window: BrowserWindow
  ) => void
}) {
  const controller = new DesignCanvasController(options.documents, options.host, {
    patch: options.patchViewport,
    read: options.readViewport
  }, false, options.onUserMutation, options.onPreviewModeRequest)
  const emitCanvasImportFacts = (
    sessionIds: readonly string[],
    request: { jobId: string; commandId: string },
    importSource: string,
    importMode: "new_session" | "insert_existing",
    artifactKind: string
  ): void => {
    for (const sessionId of [...new Set(sessionIds)].filter(Boolean)) {
      const current = options.documents.current(sessionId)
      designModeTelemetry.importCompleted({
        designSessionId: sessionId,
        jobId: request.jobId,
        commandId: request.commandId,
        importSource,
        importMode,
        sessionKind: "canvas",
        sourceKind: importSource
      })
      designModeTelemetry.artifactCommitted({
        designSessionId: sessionId,
        artifactRevision: current.head.revision,
        artifactKind,
        sessionKind: "canvas",
        sourceKind: importSource
      })
    }
  }
  const { withGroupCreation } = options
  const importer = new CanvasFigImporter(
    options.documents,
    options.decoderOptions,
    options.resolveDesignSystem
  )
  const pixsoImporter = new CanvasPixsoImporter(options.decoderOptions)
  const watchers = new WeakSet<Electron.WebContents>()
  const watchImports = (sender: Electron.WebContents) => {
    if (watchers.has(sender)) return
    const id = sender.id
    watchers.add(sender)
    const cancel = () => {
      importer.cancelOwner(id)
      pixsoImporter.cancelOwner(id)
    }
    sender.once("destroyed", cancel)
    sender.on("render-process-gone", cancel)
    sender.on("did-start-navigation", (_event, _url, inPlace, main) => {
      if (main && !inPlace) cancel()
    })
  }
  const requireOpen = (event: IpcMainInvokeEvent, id: string) => {
    const window = senderWindow(event, options.isOwner)
    if (!options.canOpen(event.sender.id, id)) throw new Error("此窗口未打开画布会话")
    return window
  }
  ipcMain.handle(
    CANVAS_API.pickImageAssets,
    async (
      event,
      request: CanvasAttachment & { intent: string }
    ): Promise<CanvasImagePickerResult> => {
      const window = requireOpen(event, request?.sessionId)
      if (!["attach", "insert", "replace"].includes(request?.intent))
        throw new Error("无效的图片操作")
      const assertCurrent = () => {
        requireOpen(event, request.sessionId)
        options.documents.assertEditable(request.sessionId)
        if (
          !controller.openAgentAccess(request.sessionId, window, request.attachmentId) ||
          !request.attachmentId
        )
          throw new Error("画布会话已切换")
      }
      assertCurrent()
      const placement =
        request.intent === "attach"
          ? undefined
          : await controller.imagePlacement(
              window,
              request,
              request.intent === "insert" ? "insert" : "replace"
            )
      const { workspace } = options.documents.current(request.sessionId)
      const picked = await dialog.showOpenDialog(window, {
        properties: request.intent === "attach" ? ["openFile", "multiSelections"] : ["openFile"],
        filters: [{ name: "画布图片", extensions: ["png", "jpg", "jpeg", "webp"] }]
      })
      if (picked.canceled || picked.filePaths.length === 0) return { status: "cancelled" }
      if (picked.filePaths.length > (placement ? 1 : DESIGN_PAGE_ASSET_MAX_FILES))
        throw new Error(placement ? "请选择一张图片" : "最多选择 8 张图片")
      const images: Awaited<ReturnType<typeof inspectCanvasImage>>[] = []
      for (const file of picked.filePaths) {
        assertCurrent()
        images.push(await inspectCanvasImage(file))
      }
      const assets = await options.documents.installImages(request.sessionId, images, () => {
        assertCurrent()
        if (options.documents.current(request.sessionId).workspace !== workspace)
          throw new Error("画布工作区已变更")
      })
      return { status: "ready", assets, placement }
    }
  )
  ipcMain.handle(CANVAS_API.placeImage, (event, request: CanvasImagePlacement) =>
    controller.placeImage(requireOpen(event, request?.sessionId), request)
  )
  ipcMain.handle(CANVAS_API.create, async (event, request: DesignCanvasCreateRequest) => {
    senderWindow(event, options.isOwner)
    const designSystem = request?.designSystemId
      ? options.resolveDesignSystem?.(request.designSystemId)
      : undefined
    if (request?.designSystemId && !designSystem) throw new Error("设计系统不可用")
    const snapshot = await withGroupCreation(request?.groupId, () =>
      options.documents.create({
        requestId: request?.requestId,
        groupId: request?.groupId,
        initialSettings: request?.initialSettings,
        preferredModelId:
          typeof request?.preferredModelId === "string" ? request.preferredModelId : undefined,
        workspace:
          options.workspaces?.parent(request?.workspaceParentPath) ??
          request?.workspacePath ??
          options.workspace(),
        workspaceParentPath: request?.workspaceParentPath,
        designSystem
      })
    )
    options.watch?.(event.sender, snapshot.id)
    return snapshot
  })
  ipcMain.handle(CANVAS_API.attach, (event, request) =>
    controller.attach(
      requireOpen(event, request?.sessionId),
      request.sessionId,
      request.bounds,
      request.viewportSeq,
      request.theme
    )
  )
  ipcMain.handle(CANVAS_API.setViewport, (event, request) =>
    controller.setViewport(senderWindow(event, options.isOwner), request)
  )
  ipcMain.handle(CANVAS_API.setTheme, (event, request) =>
    controller.setTheme(requireOpen(event, request?.sessionId), request)
  )
  ipcMain.handle(CANVAS_API.refresh, (event, request) =>
    controller.refresh(requireOpen(event, request?.sessionId), request)
  )
  ipcMain.handle(CANVAS_API.flush, (event, request) =>
    controller.flush(senderWindow(event, options.isOwner), request)
  )
  ipcMain.handle(CANVAS_API.inspect, async (event, request: { sessionId: string; selection?: string[] }) => {
    senderWindow(event, options.isOwner)
    if (!options.canOpen(event.sender.id, request?.sessionId) && !options.canPreview?.(event.sender.id))
      throw new Error("此窗口未打开设计画布")
    return options.documents.readReadOnlySummary(request.sessionId, { selection: request.selection })
  })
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
  ipcMain.handle(CANVAS_API.interactivePreview, async (event, request) => {
    if (!isCanvasInteractivePreviewRequest(request)) throw new Error("交互预览请求无效")
    senderWindow(event, options.isOwner)
    if (
      !options.canOpen(event.sender.id, request?.sessionId) &&
      !options.canPreview?.(event.sender.id)
    )
      throw new Error("此窗口未打开设计画廊")
    return options.documents.interactivePreview(request?.sessionId, {
      revision: request?.revision,
      flowId: request?.flowId,
      mode: request?.mode,
      screenIds: request?.screenIds,
      overlayIds: request?.overlayIds
    })
  })
  ipcMain.handle(CANVAS_API.stageImport, (event, request) => {
    const owner = senderWindow(event, options.isOwner)
    watchImports(event.sender)
    return importer.stageFigImport(
      owner,
      request?.requestId,
      options.workspaces?.parent(request?.workspaceParentPath) ??
        request?.workspacePath ??
        options.workspace(),
      (phase) => {
        if (!event.sender.isDestroyed())
          event.sender.send(CANVAS_API.jobProgress, { jobId: request.requestId, phase })
      }
    )
  })
  ipcMain.handle(CANVAS_API.commitImport, async (event, request: CanvasFigImportCommit) => {
    senderWindow(event, options.isOwner)
    const snapshot = await withGroupCreation(request?.groupId, () =>
      importer.commitFigImport(event.sender.id, request)
    )
    emitCanvasImportFacts([snapshot.id], request, "fig", "new_session", "fig_import")
    if (!event.sender.isDestroyed()) options.watch?.(event.sender, snapshot.id)
    return snapshot
  })
  ipcMain.handle(CANVAS_API.stagePixsoImport, (event, request: CanvasPixsoImportRequest) => {
    if (request?.mode !== "new" && request?.mode !== "insert")
      throw new Error("无效的 Pixso 导入方式")
    const owner =
      request.mode === "insert"
        ? requireOpen(event, request.sessionId)
        : senderWindow(event, options.isOwner)
    const workspace =
      request.mode === "insert"
        ? options.documents.current(request.sessionId).workspace
        : (options.workspaces?.parent(request.workspaceParentPath) ??
          request.workspacePath ??
          options.workspace())
    const assertCurrent = () => {
      if (request.mode !== "insert") return
      if (
        !request.attachmentId ||
        !controller.openAgentAccess(request.sessionId, owner, request.attachmentId) ||
        options.documents.current(request.sessionId).workspace !== workspace
      )
        throw new Error("画布会话已切换")
      options.documents.assertEditable(request.sessionId)
    }
    assertCurrent()
    watchImports(event.sender)
    const target =
      request.mode === "insert"
        ? {
            mode: "insert" as const,
            sessionId: request.sessionId,
            attachmentId: request.attachmentId
          }
        : { mode: "new" as const }
    return pixsoImporter.stage(
      owner,
      request.requestId,
      workspace,
      target,
      (phase) => {
        if (!event.sender.isDestroyed())
          event.sender.send(CANVAS_API.jobProgress, { jobId: request.requestId, phase })
      },
      assertCurrent,
      request.file
    )
  })
  ipcMain.handle(CANVAS_API.commitPixsoImport, async (event, request: CanvasPixsoImportCommit) => {
    if (request?.mode !== "new" && request?.mode !== "insert")
      throw new Error("无效的 Pixso 导入方式")
    const owner =
      request.mode === "insert"
        ? requireOpen(event, request.sessionId)
        : senderWindow(event, options.isOwner)
    const commit = () =>
      pixsoImporter.commit(
        event.sender.id,
        request,
        async ({ workspace, title, decoded, sourcePageId }, signal) => {
          if (request.mode === "insert") {
            if (options.documents.current(request.sessionId).workspace !== workspace)
              throw new Error("画布工作目录已切换，请重新导入")
            return controller.insertImportedArtboards(
              owner,
              { ...request, expectedWorkspacePath: workspace },
              {
                scene: parseCanvasScene(decoded.scene),
                images: decoded.images ?? {},
                diagnostics: decoded.diagnostics,
                sourcePageId
              },
              signal,
              options.decoderOptions
            )
          }
          const designSystem =
            typeof request.designSystemId === "string" && request.designSystemId
              ? options.resolveDesignSystem?.(request.designSystemId)
              : undefined
          if (request.designSystemId && !designSystem) throw new Error("设计系统不可用")
          const session = await options.documents.create({
            requestId: "pixso_" + canvasHash(request.jobId + ":" + request.commandId),
            workspace,
            workspaceParentPath: workspace,
            title,
            source: "pixso_zip",
            scene: { json: decoded.scene, images: decoded.images },
            groupId: request.groupId,
            initialSettings: request.initialSettings,
            diagnostics: decoded.diagnostics,
            preview: decoded.preview,
            signal,
            designSystem,
            preferredModelId:
              typeof request.preferredModelId === "string" ? request.preferredModelId : undefined
          })
          return { status: "created", session }
        }
      )
    const result =
      request.mode === "new" ? await withGroupCreation(request.groupId, commit) : await commit()
    if (result.status === "created")
      emitCanvasImportFacts([result.session.id], request, "pixso_zip", "new_session", "pixso_import")
    else if (result.status === "inserted")
      emitCanvasImportFacts(request.mode === "insert" ? [request.sessionId] : [], request, "pixso_zip", "insert_existing", "pixso_import")
    if (result.status === "created" && !event.sender.isDestroyed())
      options.watch?.(event.sender, result.session.id)
    return result
  })
  ipcMain.handle(CANVAS_API.cancelJob, (event, request) => {
    senderWindow(event, options.isOwner)
    importer.cancelJob(event.sender.id, request?.jobId)
    pixsoImporter.cancel(event.sender.id, request?.jobId)
  })
  const domImporter = new CanvasDomImporter({
    compiler: options.decoderOptions,
    copyStagedEntry: options.copyStagedEntry
  })
  type DomCommitWork = Parameters<CanvasDomImporter["commit"]>[2]
  type DomCommitData = Parameters<DomCommitWork>[0]
  const domWatchers = new WeakSet<Electron.WebContents>()
  const domScopes = new WeakMap<
    Electron.WebContents,
    Map<
      string,
      {
        parent?: string
        sessionId?: string
        revision?: number
        expiresAt: number
      }
    >
  >()
  const progressFor = (sender: Electron.WebContents, jobId: string) => (message: string) => {
    if (!sender.isDestroyed()) sender.send(CANVAS_API.domImportProgress, { jobId, message })
  }
  const createNewDomPage =
    (
      sender: Electron.WebContents,
      request: CanvasDomImportCommit,
      groupId: string | null,
      scope?: { parent?: string; sessionId?: string; revision?: number }
    ): DomCommitWork =>
    async (data: DomCommitData, signal) => {
      signal.throwIfAborted()
      if (scope?.sessionId) options.readWorkspace?.(scope.sessionId, scope.revision)
      const designSystemId = request.mode === "new" ? request.designSystemId : undefined
      const designSystem = data.conversion
        ? data.designSystem
        : designSystemId
          ? options.resolveDesignSystem?.(designSystemId)
          : undefined
      if (!data.conversion && designSystemId && !designSystem) throw new Error("设计系统不可用")
      const suffix = data.batchIndex ? ":part:" + data.batchIndex : ""
      const snapshot = await options.documents.create({
        workspace: data.workspace,
        workspaceParentPath: scope?.parent,
        requestId: "dom_" + canvasHash(request.jobId + ":" + request.commandId + suffix),
        source: data.source,
        title: data.title,
        scene: JSON.stringify(data.compiled.scene),
        groupId,
        groupPosition: request.mode === "new" ? request.groupPosition : undefined,
        initialSettings: request.mode === "new" ? request.initialSettings : undefined,
        preferredModelId:
          request.mode === "new" && typeof request.preferredModelId === "string"
            ? request.preferredModelId
            : undefined,
        diagnostics: data.compiled.diagnostics,
        preview: data.preview,
        designSystem,
        signal,
        requirementImport: {
          origin: data.requirementOrigin,
          conversion: data.conversion,
          comparisonScene: data.comparisonScene,
          packageKind: data.packageKind
        }
      })
      if (!sender.isDestroyed()) options.watch?.(sender, snapshot.id)
      return { status: "created" as const, session: snapshot }
    }
  ipcMain.handle(CANVAS_API.stageDomImport, (event, request: CanvasDomImportRequest) => {
    const owner = senderWindow(event, options.isOwner)
    if (!domWatchers.has(event.sender)) {
      const id = event.sender.id
      domWatchers.add(event.sender)
      const cleanup = () => {
        domScopes.delete(event.sender)
        domImporter.cancelOwner(id)
      }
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
    const targetId = request.targetSessionId
    if (targetId) requireOpen(event, targetId)
    const workspace =
      session?.workspacePath ??
      (targetId
        ? options.readWorkspace?.(targetId, request.expectedWorkspaceRevision)
        : undefined) ??
      request.workspacePath ??
      options.workspaces?.parent(request.workspaceParentPath) ??
      options.workspace()
    const scopes = domScopes.get(event.sender) ?? new Map()
    domScopes.set(event.sender, scopes)
    for (const [key, scope] of scopes) if (scope.expiresAt <= Date.now()) scopes.delete(key)
    const staged = domImporter.stage(
      owner,
      request,
      workspace,
      progressFor(event.sender, request.requestId),
      session
    )
    scopes.set(request.requestId, {
      parent: session || targetId ? undefined : workspace,
      sessionId: session?.id ?? targetId,
      revision: session?.workspaceRevision ?? request.expectedWorkspaceRevision,
      expiresAt: Date.now() + 30 * 60_000
    })
    return staged
  })
  ipcMain.handle(CANVAS_API.renderDomImport, (event, request: { jobId: string; entry: string }) => {
    senderWindow(event, options.isOwner)
    return domImporter.render(
      event.sender.id,
      request?.jobId,
      request?.entry,
      progressFor(event.sender, request?.jobId)
    )
  })
  ipcMain.handle(CANVAS_API.cancelDomImport, (event, request: { jobId: string }) => {
    senderWindow(event, options.isOwner)
    domScopes.get(event.sender)?.delete(request?.jobId)
    domImporter.cancel(event.sender.id, request?.jobId)
  })
  ipcMain.handle(CANVAS_API.commitDomImport, (event, request: CanvasDomImportCommit) => {
    if (request?.mode !== "new" && request?.mode !== "insert") throw new Error("无效的画布导入方式")
    const owner =
      request.mode === "insert"
        ? requireOpen(event, request.sessionId)
        : senderWindow(event, options.isOwner)
    const scope = domScopes.get(event.sender)?.get(request.jobId)
    // A capacity fallback and every further split batch inherit the source canvas's group.
    const sourceId = request.mode === "insert" ? request.sessionId : scope?.sessionId
    const groupId =
      request.mode === "new" && request.groupId !== undefined
        ? request.groupId
        : sourceId
          ? options.readSessionGroup(sourceId)
          : null
    const target = request.mode === "new" ? { ...request, groupId: groupId ?? undefined } : request
    const commit = () =>
      domImporter.commit(
        event.sender.id,
        target,
        async (data, signal) => {
          signal.throwIfAborted()
          if (scope?.sessionId) options.readWorkspace?.(scope.sessionId, scope.revision)
          if (request.mode === "insert") {
            const workspace = await realpath(data.workspace)
            if (
              request.expectedWorkspacePath &&
              (await realpath(request.expectedWorkspacePath)) !== workspace
            )
              throw new Error("画布工作目录已切换，请重新导入")
            signal.throwIfAborted()
            if (data.batchIndex === 0) {
              try {
                return await controller.insertImportedArtboards(
                  owner,
                  { ...request, expectedWorkspacePath: workspace },
                  data.compiled,
                  signal,
                  options.decoderOptions
                )
              } catch (error) {
                signal.throwIfAborted()
                // An existing canvas may already be full. Preserve its revision and
                // create a new canvas only for a selected split import with a capacity error.
                if (!request.selections || !exceedsBoardBudget(error)) throw error
              }
            }
          }
          const designSystemId = request.mode === "new" ? request.designSystemId : undefined
          const designSystem = data.conversion
            ? data.designSystem
            : designSystemId
              ? options.resolveDesignSystem?.(designSystemId)
              : undefined
          if (!data.conversion && designSystemId && !designSystem) throw new Error("设计系统不可用")
          const suffix = data.batchIndex ? ":part:" + data.batchIndex : ""
          const snapshot = await options.documents.create({
            workspace: data.workspace,
            workspaceParentPath: scope?.parent,
            requestId: "dom_" + canvasHash(request.jobId + ":" + request.commandId + suffix),
            source: data.source,
            title: data.title,
            scene: { json: JSON.stringify(data.compiled.scene), images: data.compiled.images },
            groupId,
            groupPosition: request.mode === "new" ? request.groupPosition : undefined,
            initialSettings: request.mode === "new" ? request.initialSettings : undefined,
            preferredModelId:
              request.mode === "new" && typeof request.preferredModelId === "string"
                ? request.preferredModelId
                : undefined,
            diagnostics: data.compiled.diagnostics,
            preview: data.preview,
            designSystem,
            signal,
            requirementImport: {
              origin: data.requirementOrigin,
              conversion: data.conversion,
              comparisonScene: data.comparisonScene,
              packageKind: data.packageKind
            }
          })
          if (!event.sender.isDestroyed()) options.watch?.(event.sender, snapshot.id)
          return { status: "created" as const, session: snapshot }
        },
        groupId
      )
    return withGroupCreation(groupId, commit).then((result) => {
      if (result.status === "created") {
        const additionalSessions = "additionalSessions" in result && Array.isArray(result.additionalSessions)
          ? result.additionalSessions
          : []
        const sessionIds = [result.session.id, ...additionalSessions.map((session) => session.id)]
        emitCanvasImportFacts(
          sessionIds,
          request,
          "html",
          "new_session",
          "dom_import"
        )
      } else if (result.status === "inserted") {
        emitCanvasImportFacts(request.mode === "insert" ? [request.sessionId] : [], request, "html", "insert_existing", "dom_import")
      }
      return result
    })
  })
  return Object.assign(controller, {
    commitStagedPackagePage: (
      owner: BrowserWindow,
      request: Parameters<CanvasDomImporter["stagePackageAndCommit"]>[1]
    ) =>
      domImporter.stagePackageAndCommit(
        owner,
        request,
        createNewDomPage(
          owner.webContents,
          {
            mode: "new",
            jobId: request.requestId,
            commandId: request.commandId,
            title: request.title,
            groupId: request.groupId,
            groupPosition: request.groupPosition,
            initialSettings: request.initialSettings,
            designSystemId: request.designSystemId,
            preferredModelId: request.preferredModelId
          },
          request.groupId,
          { parent: request.workspaceParentPath }
        ),
        progressFor(owner.webContents, request.requestId)
      ),
    shutdownDomImports: () => domImporter.shutdown(),
    shutdownPixsoImports: () => pixsoImporter.shutdown()
  })
}
