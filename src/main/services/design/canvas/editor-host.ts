import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { ipcMain, WebContentsView, type BrowserWindow, type IpcMainEvent } from "electron"
import {
  canvasBatchFingerprint,
  DESIGN_CANVAS_CHANNELS,
  DESIGN_CANVAS_HOST,
  DESIGN_CANVAS_ORIGIN,
  DESIGN_CANVAS_SCHEME,
  type CanvasBounds,
  type CanvasEditorChange,
  type CanvasCommand,
  type CanvasCommandResponse,
  type CanvasCommandValue,
  type CanvasEditorReadyPayload
} from "../../../../shared/design-canvas-poc"
import { CanvasFontCatalog } from "./font-catalog"
import type { CanvasFontResult } from "../../../../shared/design-canvas"
import { installCanvasEditorProtocol, type CanvasEditorProtocol } from "./editor-protocol"
import {
  DESIGN_CANVAS_DEFAULT_BACKGROUND,
  type CanvasEditorThemeUpdate,
  type CanvasThemeUpdate
} from "../../../../shared/design-canvas-theme"
import { cloneCanvasBinaryImages } from "../../../../shared/design-canvas-scene"

interface CommandOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

interface ActiveEditor {
  parent: BrowserWindow
  view: WebContentsView
  epoch: string
  removeListeners: Array<() => void>
  pending: Map<string, (response?: CanvasCommandResponse, error?: Error) => void>
  receipts: Map<string, { fingerprint: string; value: CanvasCommandValue }>
  tail: Promise<unknown>
  closing: boolean
  closed?: () => void
  rejectReady: (error: Error) => void
  theme?: CanvasEditorThemeUpdate
  themeSubscribed: boolean
  documentId?: string
  pluginIncarnation: number
}

interface EditorAttachmentOptions {
  bounds: CanvasBounds
  theme?: CanvasThemeUpdate
  onChange: (change: CanvasEditorChange) => void
  onClosed: () => void
  onRequestPreviewMode?: (mode: "preview" | "editor") => void
}

function normalizeCommandResponse(response: CanvasCommandResponse): CanvasCommandResponse {
  if (!response.ok || !response.value || typeof response.value !== "object" ||
      !("json" in response.value) || typeof response.value.json !== "string")
    return response
  return {
    ...response,
    value: {
      json: response.value.json,
      images: cloneCanvasBinaryImages(
        "images" in response.value ? response.value.images : undefined
      )
    }
  }
}

export class DesignCanvasEditorHost {
  private readonly fonts = new CanvasFontCatalog()
  private readonly detachedListeners = new Set<(parent: BrowserWindow) => void>()
  private readonly closedListeners = new Set<(parent: BrowserWindow) => void>()
  private active: ActiveEditor | undefined
  private protocol: CanvasEditorProtocol | undefined
  private detaching: Promise<void> | undefined

  constructor(private readonly options: { resourcesDir?: string; preloadPath?: string; partition?: string; backgroundThrottling?: boolean } = {}) {}

  get webContents() {
    return this.active?.view.webContents
  }

  get parentWindow(): BrowserWindow | undefined {
    return this.active?.parent
  }

  get bounds(): Electron.Rectangle | undefined {
    return this.active?.view.getBounds()
  }

  onDetached(listener: (parent: BrowserWindow) => void): () => void {
    this.detachedListeners.add(listener)
    return () => this.detachedListeners.delete(listener)
  }

  onClosed(listener: (parent: BrowserWindow) => void): () => void {
    this.closedListeners.add(listener)
    return () => this.closedListeners.delete(listener)
  }

  get editorEpoch(): string | undefined {
    return this.active?.epoch
  }

  get pluginIncarnation(): number | undefined {
    return this.active?.pluginIncarnation
  }

  get attemptedExternalUrls(): readonly string[] {
    return this.protocol?.attemptedExternalUrls ?? []
  }

  get visible() {
    return this.active?.view.getVisible() ?? false
  }

  setBounds(bounds: CanvasBounds) {
    if (bounds.width > 0 && bounds.height > 0) {
      this.active?.view.setBounds(bounds)
    }
  }

  setVisible(visible: boolean) {
    this.active?.view.setVisible(visible)
  }

  setTheme(update: CanvasThemeUpdate): void {
    const active = this.active
    if (!active?.theme || active.closing || active.view.webContents.isDestroyed() ||
      update.sequence <= active.theme.sequence) return
    active.theme = { ...active.theme, ...update }
    if (active.themeSubscribed) this.sendTheme(active)
  }

  private sendTheme(active: ActiveEditor): void {
    const contents = active.view.webContents
    if (this.active !== active || active.closing || contents.isDestroyed()) return
    const frame = contents.mainFrame
    if (frame && !frame.detached) frame.send(DESIGN_CANVAS_CHANNELS.themeUpdate, active.theme)
  }

  async attach(
    parent: BrowserWindow,
    options?: EditorAttachmentOptions
  ): Promise<CanvasEditorReadyPayload> {
    if (this.active || this.detaching)
      throw new Error("A canvas editor is already attached or closing")
    this.protocol ??= installCanvasEditorProtocol(this.options.resourcesDir, this.options.partition)
    const view = new WebContentsView({
      webPreferences: {
        session: this.protocol.session,
        preload: this.options.preloadPath ?? join(__dirname, "../preload/design-canvas.js"),
        backgroundThrottling: this.options.backgroundThrottling ?? true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false
      }
    })
    view.setBackgroundColor(DESIGN_CANVAS_DEFAULT_BACKGROUND)
    const epoch = randomUUID()
    const ready = Promise.withResolvers<CanvasEditorReadyPayload>()
    const active: ActiveEditor = {
      parent,
      view,
      epoch,
      removeListeners: [],
      pending: new Map(),
      receipts: new Map(),
      tail: Promise.resolve(),
      closing: false,
      themeSubscribed: false,
      pluginIncarnation: 0,
      theme: options?.theme && { ...options.theme, editorEpoch: epoch },
      closed: options?.onClosed,
      rejectReady: ready.reject
    }
    this.active = active

    const listen = <T>(channel: string, handler: (event: IpcMainEvent, value: T) => void) => {
      ipcMain.on(channel, handler)
      active.removeListeners.push(() => ipcMain.removeListener(channel, handler))
    }
    if (active.theme) {
      listen<string>(DESIGN_CANVAS_CHANNELS.themeRequest, (event, epoch) => {
        if (!this.accept(active, event, epoch) || active.closing) return
        active.themeSubscribed = true
        this.sendTheme(active)
      })
    }
    if (options?.onRequestPreviewMode) {
      listen<{ editorEpoch: string; mode?: unknown }>(
        DESIGN_CANVAS_CHANNELS.requestPreviewMode,
        (event, payload) => {
          if (!this.accept(active, event, payload?.editorEpoch) || active.closing) return
          if (payload.mode === "preview" || payload.mode === "editor")
            options.onRequestPreviewMode?.(payload.mode)
        }
      )
    }
    listen<{ editorEpoch: string; incarnation: number }>(
      DESIGN_CANVAS_CHANNELS.pluginIncarnation,
      (event, payload) => {
        if (!this.accept(active, event, payload?.editorEpoch) || active.closing) return
        if (Number.isSafeInteger(payload?.incarnation) && payload.incarnation >= 0)
          active.pluginIncarnation = payload.incarnation
      }
    )
    listen<CanvasEditorReadyPayload>(DESIGN_CANVAS_CHANNELS.ready, (event, payload) => {
      if (!this.accept(active, event, payload?.editorEpoch)) return
      if (
        !payload.canvasKitLoaded ||
        typeof payload.engineVersion !== "string" ||
        !Array.isArray(payload.loadedFonts)
      ) {
        ready.reject(new Error(payload.error || "CanvasKit is unavailable"))
      } else {
        ready.resolve(payload)
      }
    })
    listen<CanvasCommandResponse>(DESIGN_CANVAS_CHANNELS.result, (event, response) => {
      if (
        this.accept(active, event, response?.editorEpoch) &&
        typeof response.requestId === "string" &&
        typeof response.ok === "boolean"
      ) {
        try {
          active.pending.get(response.requestId)?.(normalizeCommandResponse(response))
        } catch (error) {
          active.pending.get(response.requestId)?.(
            undefined,
            error instanceof Error ? error : new Error(String(error))
          )
        }
      }
    })

    if (options) {
      listen<CanvasEditorChange & { editorEpoch: string }>(
        DESIGN_CANVAS_CHANNELS.change,
        (event, payload) => {
          if (!this.accept(active, event, payload?.editorEpoch) || active.closing) return
          if (!["dirty", "commit", "history", "context-lost", "viewport", "image-selection"].includes(payload.type)) return
          if (payload.type === "commit" && payload.images) {
            try {
              options.onChange({ ...payload, images: cloneCanvasBinaryImages(payload.images) })
            } catch {
              try { options.onChange({ type: "context-lost" }) }
              catch { this.close(active) }
            }
          } else options.onChange(payload)
        }
      )
      this.fonts.warm()
      let activeFontReads = 0
      const fontQueue: Array<() => void> = []
      listen<{ editorEpoch: string; requestId: string; family?: string; style?: string }>(
        DESIGN_CANVAS_CHANNELS.fontRequest,
        (event, payload) => {
          if (
            !this.accept(active, event, payload?.editorEpoch) ||
            active.closing ||
            typeof payload.requestId !== "string" ||
            payload.requestId.length > 128
          )
            return
          const attached = () => this.active === active && !active.closing &&
            !active.view.webContents.isDestroyed()
          const reply = (result: CanvasFontResult) => {
            if (attached()) active.view.webContents.send(
              DESIGN_CANVAS_CHANNELS.fontResult, active.epoch, payload.requestId, result
            )
          }
          if (payload.family === undefined) {
            void this.fonts.request(undefined, payload.style).then(reply).catch(() => undefined)
            return
          }
          const run = () => {
            if (!attached()) {
              fontQueue.length = 0
              return
            }
            activeFontReads++
            void this.fonts.request(payload.family, payload.style)
              .catch((): CanvasFontResult => ({ status: "retryable", reason: "changed" }))
              .then(reply)
              .catch(() => undefined)
              .finally(() => {
                activeFontReads--
                fontQueue.shift()?.()
              })
          }
          if (activeFontReads < 2) run()
          else if (fontQueue.length < 8) fontQueue.push(run)
          else reply({ status: "retryable", reason: "busy" })
        }
      )
      view.setVisible(false)
    }
    const contents = view.webContents
    contents.setWindowOpenHandler(() => ({ action: "deny" }))
    contents.on("will-frame-navigate", (event) => event.preventDefault())
    contents.on("will-redirect", (event) => event.preventDefault())
    contents.on("console-message", (event) => {
      // CSP may reject a request before webRequest sees it.
      if (event.message.includes("Content Security Policy")) {
        const blocked = event.message.match(/['"](https?:\/\/[^'"\s]+)['"]/i)?.[1]
        if (blocked) this.protocol?.recordExternalAttempt(blocked)
      }
    })
    contents.once("destroyed", () => this.close(active))
    contents.once("render-process-gone", () => this.close(active))
    const timeout = setTimeout(
      () => ready.reject(new Error("Canvas editor startup timed out")),
      30_000
    )
    try {
      parent.contentView.addChildView(view)
      const { width, height } = parent.getContentBounds()
      const bounds = options?.bounds ?? { x: 0, y: 0, width, height }
      view.setBounds({
        ...bounds,
        width: Math.max(1, bounds.width),
        height: Math.max(1, bounds.height)
      })
      const [, payload] = await Promise.all([
        contents.loadURL(
          `${DESIGN_CANVAS_ORIGIN}/index.html?epoch=${epoch}${options ? "&managed=1" : ""}${active.theme ? "&theme=1" : ""}`
        ),
        ready.promise
      ])
      return payload
    } catch (error) {
      this.close(active)
      throw error
    } finally {
      clearTimeout(timeout)
    }
  }

  private accept(active: ActiveEditor, event: IpcMainEvent, epoch: string | undefined): boolean {
    if (
      this.active !== active ||
      epoch !== active.epoch ||
      event.sender !== active.view.webContents ||
      !event.senderFrame ||
      event.senderFrame !== active.view.webContents.mainFrame
    )
      return false
    let url: URL
    try {
      url = new URL(event.senderFrame.url)
    } catch {
      return false
    }
    return (
      url.protocol === `${DESIGN_CANVAS_SCHEME}:` &&
      url.host === DESIGN_CANVAS_HOST &&
      url.pathname === "/index.html"
    )
  }

  async selectRequirementPage(parent: BrowserWindow, request: {
    sessionId: string; attachmentId: string; pageId?: string
  }): Promise<{ pageId: string }> {
    const active = this.active
    const documentId = `${request?.sessionId}/${request?.attachmentId}`
    if (!active || active.parent !== parent || active.closing || active.documentId !== documentId) {
      throw new Error("画布已切换，请重新打开设计页面")
    }
    if (request.pageId !== undefined && (typeof request.pageId !== "string" || request.pageId.length > 256)) {
      throw new Error("画布页面标识无效")
    }
    const operation = active.tail.then(async () => {
      if (this.active !== active || active.closing || active.documentId !== documentId) {
        throw new Error("画布已切换，请重新打开设计页面")
      }
      if (request.pageId) {
        const state = await this.send(active, { type: "set_target", pageId: request.pageId, selectedNodeIds: [] }, {})
        if (!("pageId" in state) || state.pageId !== request.pageId) throw new Error("画布页面已变更")
        return { pageId: state.pageId }
      }
      const current = await this.send(active, { type: "get_state" }, {})
      if (!("pageId" in current)) throw new Error("无法读取当前画布页面")
      return { pageId: current.pageId }
    })
    active.tail = operation.catch(() => undefined)
    return operation
  }

  command(command: CanvasCommand, options: CommandOptions = {}): Promise<CanvasCommandValue> {
    const active = this.active
    if (!active || active.closing || command.type === "dispose") {
      return Promise.reject(new Error("Canvas editor is unavailable"))
    }
    const next = active.tail.then(async () => {
      options.signal?.throwIfAborted()
      if (this.active !== active || active.closing) throw new Error("Canvas editor was disposed")
      if (command.type === "batch_edit") {
        const fingerprint = canvasBatchFingerprint(command.batch)
        const receipt = active.receipts.get(command.batch.commandId)
        if (receipt?.fingerprint === fingerprint) return receipt.value
        const value = await this.send(active, command, options)
        if ("status" in value && value.status === "committed") {
          active.receipts.set(command.batch.commandId, { fingerprint, value })
        }
        return value
      }
      const value = await this.send(active, command, options)
      if (command.type === "load_scene_json" || command.type === "import_fig") {
        active.documentId = command.type === "load_scene_json" ? command.documentId : undefined
        active.receipts.clear()
      }
      return value
    })
    active.tail = next.catch(() => undefined)
    return next
  }

  private send(
    active: ActiveEditor,
    command: CanvasCommand,
    options: CommandOptions
  ): Promise<CanvasCommandValue> {
    const requestId = randomUUID()
    const contents = active.view.webContents
    return new Promise((resolve, reject) => {
      const finish = (response?: CanvasCommandResponse, failure?: Error) => {
        if (!active.pending.delete(requestId)) return
        clearTimeout(timer)
        options.signal?.removeEventListener("abort", cancel)
        if (response?.ok) resolve(response.value)
        else reject(failure ?? new Error(response?.error || "Canvas command failed"))
      }
      const interrupt = (error: Error) => {
        if (!active.pending.has(requestId)) return
        try {
          if (!contents.isDestroyed()) contents.send(DESIGN_CANVAS_CHANNELS.cancel, requestId)
        } finally {
          finish(undefined, error)
          // There is no durable receipt for an interrupted PoC renderer. Retire it so a
          // subsequent command cannot run against an unknown revision.
          this.close(active)
        }
      }
      const cancel = () => interrupt(new Error("Canvas command cancelled"))
      const timer = setTimeout(
        () => interrupt(new Error(`Canvas command timed out: ${command.type}`)),
        options.timeoutMs ?? 30_000
      )
      active.pending.set(requestId, finish)
      options.signal?.addEventListener("abort", cancel, { once: true })
      try {
        const safeCommand = command.type === "load_scene_json" && command.images
          ? { ...command, images: cloneCanvasBinaryImages(command.images) }
          : command.type === "import_fig"
            ? { ...command, bytes: Uint8Array.from(command.bytes) }
            : command
        contents.send(DESIGN_CANVAS_CHANNELS.command, {
          editorEpoch: active.epoch,
          requestId,
          command: safeCommand
        })
      } catch (error) {
        finish(undefined, error instanceof Error ? error : new Error(String(error)))
        this.close(active)
      }
    })
  }

  detach(): Promise<void> {
    if (this.detaching) return this.detaching
    const active = this.active
    if (!active) return Promise.resolve()
    active.closing = true
    // Cancel long imports instead of waiting for a worker to finish on quit.
    for (const id of active.pending.keys()) {
      if (active.view.webContents.isDestroyed()) break
      try {
        active.view.webContents.send(DESIGN_CANVAS_CHANNELS.cancel, id)
      } catch {
        break
      }
    }
    this.detaching = this.send(active, { type: "dispose" }, { timeoutMs: 2_000 })
      .catch(() => undefined)
      .then(() => this.close(active))
      .finally(() => {
        this.detaching = undefined
      })
    return this.detaching
  }

  private close(active: ActiveEditor): void {
    if (this.active !== active) return
    const parent = active.parent
    this.active = undefined
    const error = new Error("Canvas editor was disposed")
    active.rejectReady(error)
    for (const remove of active.removeListeners) remove()
    for (const settle of active.pending.values()) settle(undefined, error)
    if (!active.parent.isDestroyed()) active.parent.contentView.removeChildView(active.view)
    if (!active.view.webContents.isDestroyed())
      active.view.webContents.close({ waitForBeforeUnload: false })
    for (const listener of [...this.detachedListeners]) {
      try { listener(parent) } catch { /* lifecycle listeners are best effort */ }
    }
    for (const listener of [...this.closedListeners]) {
      try { listener(parent) } catch { /* lifecycle listeners are best effort */ }
    }
    if (!active.closing) active.closed?.()
  }

  async dispose(): Promise<void> {
    await this.detach()
    this.protocol?.dispose()
    this.protocol = undefined
    this.detachedListeners.clear()
    this.closedListeners.clear()
  }
}

let host: DesignCanvasEditorHost | undefined

export function getDesignCanvasEditorHost(): DesignCanvasEditorHost {
  return (host ??= new DesignCanvasEditorHost())
}

export async function disposeDesignCanvasEditorHost(): Promise<void> {
  await host?.dispose()
  host = undefined
}
