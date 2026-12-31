import { BrowserWindow, dialog, ipcMain, type IpcMain, type IpcMainInvokeEvent } from "electron"
import fs from "node:fs"
import path from "node:path"
import { getOpenworkDir } from "../storage"
import {
  CANVAS_PLUGIN_IPC_CHANNELS,
  normalizeCanvasPluginId,
  type CanvasPluginStorageValue,
  type CanvasPluginPermission,
  type CanvasPluginRecord,
  type CanvasPluginUiIntent
} from "../../shared/design-canvas-plugin"
import { CanvasPluginPackageStore } from "../services/design/canvas/plugin-package-store"
import { CanvasPluginProtocol, defaultCanvasPluginProtocolRoot } from "../services/design/canvas/plugin-protocol"
import { CanvasPluginRegistry } from "../services/design/canvas/plugin-registry"
import { CanvasPluginRuntime } from "../services/design/canvas/plugin-runtime"
import { CanvasPluginNetworkBroker } from "../services/design/canvas/plugin-network"
import { getDesignCanvasEditorHost, type DesignCanvasEditorHost } from "../services/design/canvas/editor-host"
import { flushCanvasForPlugin } from "./design-canvas"

export interface CanvasPluginHandlers {
  registry: CanvasPluginRegistry
  protocol: CanvasPluginProtocol
  runtimes: Map<string, CanvasPluginRuntime>
  dispose: () => Promise<void>
}

export function canvasPluginUiSenderMatches(sender: Electron.WebContents, view: Electron.WebContents | undefined): boolean {
  return Boolean(view && sender === view)
}

export function canvasPluginViewVisibleForModal(open: boolean): boolean {
  return !open
}

export function canvasPluginAppRendererMatches(
  event: Electron.IpcMainEvent | IpcMainInvokeEvent,
  resolveOwner: (sender: Electron.WebContents) => BrowserWindow | null = (sender) => BrowserWindow.fromWebContents(sender)
): boolean {
  const owner = resolveOwner(event.sender)
  return Boolean(
    owner &&
    !owner.isDestroyed() &&
    event.sender === owner.webContents &&
    event.senderFrame &&
    event.senderFrame === event.sender.mainFrame
  )
}

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, payload)
  }
}

function bytes(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  throw new Error("无效的插件 ZIP")
}

export function registerCanvasPluginHandlers(
  ipc: IpcMain = ipcMain,
  options: {
    storageDir?: string
    builtinRoot?: string
    flushCanvasEditor?: (pluginId: string) => Promise<void>
    closePluginViews?: (pluginId: string) => Promise<void> | void
    canvasHost?: DesignCanvasEditorHost
    workerEntry?: string
    uiPreloadPath?: string
  } = {}
): CanvasPluginHandlers {
  const storageDir = options.storageDir ?? path.join(getOpenworkDir(), "canvas-plugin-registry")
  const packageStore = new CanvasPluginPackageStore(storageDir, options.builtinRoot ?? defaultCanvasPluginProtocolRoot())
  const registry = new CanvasPluginRegistry(storageDir, packageStore, options.builtinRoot ?? defaultCanvasPluginProtocolRoot())
  const runtimes = new Map<string, CanvasPluginRuntime>()
  const quickjsPlugins = new Set<string>()
  const lifecycle = new Map<string, { generation: number; starting: boolean; stopRequested: boolean; uiIntent: CanvasPluginUiIntent }>()
  const pluginOwners = new Map<string, BrowserWindow>()
  const network = new CanvasPluginNetworkBroker()
  const canvasHost = options.canvasHost ?? getDesignCanvasEditorHost()
  const protocol = new CanvasPluginProtocol({
    preloadPath: options.uiPreloadPath,
    nameForPlugin: (pluginId) => registry.get(pluginId)?.manifest.name ?? pluginId,
    onViewState: (parent, state) => {
      if (!parent.isDestroyed() && !parent.webContents.isDestroyed()) parent.webContents.send(CANVAS_PLUGIN_IPC_CHANNELS.viewState, state)
    }
  })
  const flush = options.flushCanvasEditor ?? (async () => flushCanvasForPlugin(canvasHost))
  const pluginKey = (id: string) => normalizeCanvasPluginId(id)
  const readPluginFile = (plugin: CanvasPluginRecord, relativePath: string): string => {
    const rootPath = fs.realpathSync(plugin.rootDir)
    const target = path.resolve(rootPath, relativePath)
    const realTarget = fs.realpathSync(target)
    const relative = path.relative(rootPath, realTarget)
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("插件入口路径越界")
    if (!fs.statSync(realTarget).isFile()) throw new Error("插件入口不存在")
    return fs.readFileSync(realTarget, "utf8")
  }
  const lifecycleState = (id: string) => {
    const key = pluginKey(id)
    const current = lifecycle.get(key) ?? { generation: 0, starting: false, stopRequested: false, uiIntent: "none" as CanvasPluginUiIntent }
    lifecycle.set(key, current)
    return current
  }
  const isMainFrame = (event: Electron.IpcMainEvent | IpcMainInvokeEvent): boolean =>
    Boolean(event.senderFrame && event.senderFrame === event.sender.mainFrame)
  const parentFor = (sender: Electron.WebContents): BrowserWindow | undefined => BrowserWindow.fromWebContents(sender) ?? undefined
  const isAppRenderer = (event: Electron.IpcMainEvent | IpcMainInvokeEvent): boolean => canvasPluginAppRendererMatches(event)
  const isCanvasRenderer = (event: Electron.IpcMainEvent | IpcMainInvokeEvent): boolean =>
    Boolean(canvasHost.webContents && event.sender === canvasHost.webContents && isMainFrame(event))
  const isCanvasOrAppRenderer = (event: Electron.IpcMainEvent | IpcMainInvokeEvent): boolean =>
    isAppRenderer(event) || isCanvasRenderer(event)
  const validPluginId = (value: unknown): value is string => {
    if (typeof value !== "string") return false
    const trimmed = value.trim()
    return trimmed.length > 0 && trimmed.length <= 128 && !/[\\/\s]/.test(trimmed) && !trimmed.includes("..")
  }
  const validSurfaceHostId = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0 && value.length <= 256 && !/\s/.test(value)
  const stopping = new Map<string, Promise<void>>()
  const stopPluginLifecycle = (id: string): Promise<void> => {
    const key = pluginKey(id)
    const currentStop = stopping.get(key)
    if (currentStop) return currentStop
    const operation = (async () => {
    const state = lifecycleState(key)
    state.generation++
    const stopGeneration = state.generation
    state.stopRequested = true
    state.uiIntent = "plugin_closed"
    // Remove the native surface before any renderer or worker command can block.
    protocol.closeView(key)
    const plugin = registry.get(key)
    if (quickjsPlugins.has(key)) {
      await canvasHost.command({ type: "plugin_stop", pluginId: plugin?.id ?? id }).catch(() => undefined)
      quickjsPlugins.delete(key)
    }
    const runtime = runtimes.get(key)
    if (runtime) await runtime.stop(plugin?.id ?? id).catch(() => undefined)
    if (state.generation === stopGeneration) {
      runtimes.delete(key)
      pluginOwners.delete(key)
    }
    if (state.generation === stopGeneration) {
      await options.closePluginViews?.(plugin?.id ?? id)
      if (plugin && (plugin.status === "running" || plugin.status === "crashed")) {
        registry.setStatus(key, plugin.source === "dev_link" ? "dev_linked" : "installed_enabled")
      }
    }
    if (state.generation === stopGeneration) state.starting = false
    })().finally(() => { stopping.delete(key) })
    stopping.set(key, operation)
    return operation
  }
  const ensurePluginUi = async (owner: BrowserWindow | null, plugin: CanvasPluginRecord): Promise<void> => {
    if (!owner || owner.isDestroyed() || !plugin.manifest.ui || !plugin.grantedPermissions.includes("ui")) return
    const current = protocol.getView(plugin.id, owner)
    if (current && !current.webContents.isDestroyed()) return
    const canvasBounds = canvasHost.bounds
    if (!canvasBounds || canvasBounds.width <= 0 || canvasBounds.height <= 0) return
    const width = Math.min(360, Math.max(1, canvasBounds.width))
    await protocol.openView(owner, plugin.id, plugin.manifest.ui, {
      x: canvasBounds.x + Math.max(0, canvasBounds.width - width),
      y: canvasBounds.y,
      width,
      height: canvasBounds.height
    }, { requestedWidth: width, requestedHeight: canvasBounds.height })
  }
  const cleaningWindows = new WeakSet<BrowserWindow>()
  const cleanWindowPlugins = (parent: BrowserWindow) => {
    if (cleaningWindows.has(parent)) return
    cleaningWindows.add(parent)
    protocol.closeViewsForWindow(parent)
    for (const [key, owner] of [...pluginOwners]) if (owner === parent) void stopPluginLifecycle(key)
    queueMicrotask(() => cleaningWindows.delete(parent))
  }
  const unsubscribeDetached = canvasHost.onDetached(cleanWindowPlugins)
  const unsubscribeClosed = canvasHost.onClosed(cleanWindowPlugins)
  const wireRuntime = (runtime: CanvasPluginRuntime) => {
    if (!runtime.listenerCount("sdk")) runtime.on("sdk", async (event: { plugin: CanvasPluginRecord; id: number; path: string; method: string; values: unknown[]; editorEpoch: string; incarnation: number }) => {
      try {
        const value = await canvasHost.command({ type: "plugin_request", pluginId: event.plugin.id, requestId: event.id, path: event.path, method: event.method, values: event.values, permissions: event.plugin.grantedPermissions, editorEpoch: event.editorEpoch, incarnation: event.incarnation })
        runtime.reply(event.id, value && typeof value === "object" && "pluginResult" in value ? (value as { pluginResult: unknown }).pluginResult : value)
      } catch (error) {
        runtime.reply(event.id, undefined, error instanceof Error ? error.message : String(error))
      }
    })
    if (!runtime.listenerCount("ui")) runtime.on("ui", (event: { pluginId: string; value: unknown }) => {
      const view = protocol.getView(event.pluginId, pluginOwners.get(pluginKey(event.pluginId)))
      view?.webContents.send(`canvas-plugin:ui-event:${pluginKey(event.pluginId)}`, event.value)
    })
    if (!runtime.listenerCount("network")) runtime.on("network", async (event: { plugin: CanvasPluginRecord; id: number; request: { url: string; method?: string; headers?: Record<string, string>; body?: string | Uint8Array } }) => {
      try {
        const result = await network.fetch(event.plugin, event.request)
        runtime.reply(event.id, { status: result.status, headers: result.headers, body: Array.from(result.body) })
      } catch (error) {
        runtime.reply(event.id, undefined, error instanceof Error ? error.message : String(error))
      }
    })
    if (!runtime.listenerCount("crash")) runtime.on("crash", (event: unknown) => {
      const pluginId = runtime.pluginId
      broadcast(CANVAS_PLUGIN_IPC_CHANNELS.crash, { pluginId, crash: event })
    })
  }

  registry.on("state", (event) => {
    broadcast(CANVAS_PLUGIN_IPC_CHANNELS.state, event)
    const canvasContents = canvasHost.webContents
    if (canvasContents && !canvasContents.isDestroyed()) canvasContents.send(CANVAS_PLUGIN_IPC_CHANNELS.state, event)
  })
  registry.on("log", (event) => broadcast(CANVAS_PLUGIN_IPC_CHANNELS.log, event))
  const pluginLog = (event: Electron.IpcMainEvent, input: { pluginId?: string; level?: "info" | "warn" | "error"; message?: string }) => {
    if (!isCanvasRenderer(event) || !input?.pluginId || !input.level) return
    registry.appendLog(input.pluginId, input.level, String(input.message ?? ""))
  }
  ipc.on(CANVAS_PLUGIN_IPC_CHANNELS.log, pluginLog)
  const uiMessage = (event: Electron.IpcMainEvent, input: { pluginId?: string; value?: unknown }) => {
    if (!input?.pluginId || !isMainFrame(event)) return
    const owner = parentFor(event.sender)
    const view = owner ? protocol.getView(input.pluginId, owner) : undefined
    if (!canvasPluginUiSenderMatches(event.sender, view?.webContents)) return
    const key = pluginKey(input.pluginId)
    if (quickjsPlugins.has(key)) {
      void canvasHost.command({ type: "plugin_ui_message", pluginId: input.pluginId, value: input.value }).catch((error) => {
        registry.setStatus(key, "crashed", { message: error instanceof Error ? error.message : String(error), at: new Date().toISOString() })
      })
    } else runtimes.get(key)?.sendUiEvent(input.value)
  }
  ipc.on(CANVAS_PLUGIN_IPC_CHANNELS.uiMessage, uiMessage)
  const uiOutbound = (event: Electron.IpcMainEvent, input: { pluginId?: string; value?: unknown }) => {
    if (!isCanvasRenderer(event) || !input?.pluginId) return
    protocol.getView(input.pluginId, canvasHost.parentWindow)?.webContents.send(`canvas-plugin:ui-event:${pluginKey(input.pluginId)}`, input.value)
  }
  ipc.on(CANVAS_PLUGIN_IPC_CHANNELS.uiOutbound, uiOutbound)
  const crashReport = (event: Electron.IpcMainEvent, input: { pluginId?: string; error?: { message?: string; stack?: string } }) => {
    if (!isCanvasRenderer(event) || !input?.pluginId) return
    const crash = { message: String(input.error?.message ?? "PLUGIN_CRASHED"), stack: input.error?.stack, at: new Date().toISOString() }
    if (registry.get(input.pluginId)) registry.setStatus(input.pluginId, "crashed", crash)
    broadcast(CANVAS_PLUGIN_IPC_CHANNELS.crash, { pluginId: input.pluginId, crash })
  }
  ipc.on(CANVAS_PLUGIN_IPC_CHANNELS.crashReport, crashReport)
  const openManager = (event: Electron.IpcMainEvent) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (owner && !owner.isDestroyed()) owner.webContents.send(CANVAS_PLUGIN_IPC_CHANNELS.openManager)
  }
  ipc.on(CANVAS_PLUGIN_IPC_CHANNELS.openManager, openManager)
  const modalVisibility = (event: Electron.IpcMainEvent, open: boolean) => {
    if (!isAppRenderer(event) || typeof open !== "boolean") return
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (owner) protocol.setModalOpen(owner, open)
  }
  ipc.on(CANVAS_PLUGIN_IPC_CHANNELS.modalVisibility, modalVisibility)
  const registerSurfaceHost = (event: IpcMainInvokeEvent, registered = true, hostId?: unknown) => {
    if (!isAppRenderer(event) || typeof registered !== "boolean" || (hostId !== undefined && !validSurfaceHostId(hostId))) throw new Error("PERMISSION_DENIED")
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) throw new Error("WINDOW_UNAVAILABLE")
    return { ok: protocol.registerSurfaceHost(owner, registered === true, hostId) }
  }
  const listViews = (event: IpcMainInvokeEvent) => {
    if (!isAppRenderer(event)) throw new Error("PERMISSION_DENIED")
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) throw new Error("WINDOW_UNAVAILABLE")
    return protocol.listViews(owner)
  }
  const setSurfaceBounds = (event: IpcMainInvokeEvent, input: { id?: string; bounds?: Electron.Rectangle; hostId?: string }) => {
    if (!isAppRenderer(event) || !validPluginId(input?.id) || !input.bounds) throw new Error("PERMISSION_DENIED")
    if (input.hostId !== undefined && !validSurfaceHostId(input.hostId)) throw new Error("PERMISSION_DENIED")
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) throw new Error("WINDOW_UNAVAILABLE")
    const { x, y, width, height } = input.bounds
    if (![x, y, width, height].every((value) => typeof value === "number" && Number.isFinite(value)) || width <= 0 || height <= 0) throw new Error("INVALID_BOUNDS")
    return { ok: protocol.setSurfaceBounds(owner, input.id, { x, y, width, height }, input.hostId) }
  }
  const setSurfaceVisibility = (event: IpcMainInvokeEvent, visible: boolean, hostId?: unknown) => {
    if (!isAppRenderer(event) || typeof visible !== "boolean" || (hostId !== undefined && !validSurfaceHostId(hostId))) throw new Error("PERMISSION_DENIED")
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) throw new Error("WINDOW_UNAVAILABLE")
    return { ok: protocol.setSurfaceVisibility(owner, visible, hostId) }
  }
  const setViewVisibility = (event: IpcMainInvokeEvent, input: { id?: string; visible?: boolean }) => {
    if (!isCanvasRenderer(event) || !validPluginId(input?.id) || typeof input.visible !== "boolean") throw new Error("PERMISSION_DENIED")
    const owner = canvasHost.parentWindow
    if (!owner) throw new Error("WINDOW_UNAVAILABLE")
    return { ok: protocol.setViewVisibility(input.id, input.visible, owner) }
  }
  const disposeForCanvas = (event: IpcMainInvokeEvent, hostId?: unknown) => {
    if (!isAppRenderer(event)) throw new Error("PERMISSION_DENIED")
    if (hostId !== undefined && !validSurfaceHostId(hostId)) throw new Error("PERMISSION_DENIED")
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) throw new Error("WINDOW_UNAVAILABLE")
    if (!protocol.disposeForCanvas(owner, hostId)) return { ok: false }
    for (const [key, pluginOwner] of pluginOwners) {
      if (pluginOwner === owner) void stopPluginLifecycle(key)
    }
    return { ok: true }
  }
  const uiClose = (event: Electron.IpcMainEvent, input: { pluginId?: string }) => {
    if (!isMainFrame(event) || !validPluginId(input?.pluginId)) return
    const owner = parentFor(event.sender)
    const view = owner ? protocol.getView(input.pluginId, owner) : undefined
    if (!canvasPluginUiSenderMatches(event.sender, view?.webContents)) return
    lifecycleState(input.pluginId).uiIntent = "ui_closed"
    protocol.closeView(input.pluginId, owner)
  }
  const handledChannels = new Set<string>()
  const handle = (channel: string, listener: Parameters<IpcMain["handle"]>[1]): void => {
    ipc.handle(channel, listener)
    handledChannels.add(channel)
  }
  handle(CANVAS_PLUGIN_IPC_CHANNELS.registerSurfaceHost, registerSurfaceHost)
  handle(CANVAS_PLUGIN_IPC_CHANNELS.listViews, listViews)
  handle(CANVAS_PLUGIN_IPC_CHANNELS.setSurfaceBounds, setSurfaceBounds)
  handle(CANVAS_PLUGIN_IPC_CHANNELS.setSurfaceVisibility, setSurfaceVisibility)
  handle(CANVAS_PLUGIN_IPC_CHANNELS.setViewVisibility, setViewVisibility)
  handle(CANVAS_PLUGIN_IPC_CHANNELS.disposeForCanvas, disposeForCanvas)
  ipc.on(CANVAS_PLUGIN_IPC_CHANNELS.uiClose, uiClose)
  const canvasPluginEvent = (event: Electron.IpcMainEvent, payload: unknown) => {
    if (!isCanvasRenderer(event)) return
    for (const [pluginId, runtime] of runtimes) {
      if (quickjsPlugins.has(pluginKey(pluginId))) void canvasHost.command({ type: "plugin_event", pluginId, value: payload }).catch(() => undefined)
      else runtime.sendPluginEvent(payload)
    }
  }
  ipc.on(CANVAS_PLUGIN_IPC_CHANNELS.event, canvasPluginEvent)

  handle(CANVAS_PLUGIN_IPC_CHANNELS.list, () => registry.list())
  handle(CANVAS_PLUGIN_IPC_CHANNELS.get, (_event, id: string) => registry.get(id) ?? null)
  handle(CANVAS_PLUGIN_IPC_CHANNELS.inspectZip, (_event, input: unknown) => registry.packageStore.inspectZip(bytes(input)))
  handle(CANVAS_PLUGIN_IPC_CHANNELS.pickZip, async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    const result = owner
      ? await dialog.showOpenDialog(owner, { properties: ["openFile"], filters: [{ name: "画板插件", extensions: ["zip"] }] })
      : await dialog.showOpenDialog({ properties: ["openFile"], filters: [{ name: "画板插件", extensions: ["zip"] }] })
    if (result.canceled || !result.filePaths[0]) return { canceled: true }
    const buffer = fs.readFileSync(result.filePaths[0])
    return { canceled: false, fileName: path.basename(result.filePaths[0]), inspection: registry.packageStore.inspectZip(buffer), buffer }
  })
  handle(CANVAS_PLUGIN_IPC_CHANNELS.installZip, (_event, input: { buffer: unknown; allowDowngrade?: boolean; grantedPermissions?: CanvasPluginPermission[] }) => registry.installZip(bytes(input.buffer), { allowDowngrade: input.allowDowngrade, grantedPermissions: input.grantedPermissions }))
  handle(CANVAS_PLUGIN_IPC_CHANNELS.pickDevDir, async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    const result = owner ? await dialog.showOpenDialog(owner, { properties: ["openDirectory"] }) : await dialog.showOpenDialog({ properties: ["openDirectory"] })
    return result.canceled || !result.filePaths[0] ? { canceled: true } : { canceled: false, rootDir: result.filePaths[0] }
  })
  handle(CANVAS_PLUGIN_IPC_CHANNELS.linkDev, (_event, rootDir: string) => registry.linkDev(rootDir))
  handle(CANVAS_PLUGIN_IPC_CHANNELS.unlinkDev, async (_event, id: string) => { await stopPluginLifecycle(id); return registry.unlinkDev(id) ?? null })
  handle(CANVAS_PLUGIN_IPC_CHANNELS.setEnabled, async (_event, input: { id: string; enabled: boolean }) => {
    if (!input.enabled) await stopPluginLifecycle(input.id)
    return registry.setEnabled(input.id, input.enabled)
  })
  const startPlugin = async (event: IpcMainInvokeEvent, input: { id: string; command?: string; sessionId?: string; editorEpoch?: string; incarnation?: number }) => {
    if (!isCanvasOrAppRenderer(event) || !validPluginId(input?.id)) throw new Error("PERMISSION_DENIED")
    const plugin = registry.get(input.id)
    if (!plugin) throw new Error("PLUGIN_NOT_FOUND")
    if (!plugin.enabled) throw new Error("PLUGIN_DISABLED")
    const key = pluginKey(plugin.id)
    const pendingStop = stopping.get(key)
    if (pendingStop) await pendingStop
    const latestPlugin = registry.get(input.id)
    if (!latestPlugin || !latestPlugin.enabled) throw new Error("PLUGIN_DISABLED")
    const state = lifecycleState(key)
    state.generation++
    const generation = state.generation
    state.starting = true
    state.stopRequested = false
    state.uiIntent = "none"
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (owner) pluginOwners.set(key, owner)
    const runtime = runtimes.get(key) ?? new CanvasPluginRuntime(registry, { workerEntry: options.workerEntry })
    runtimes.set(key, runtime)
    wireRuntime(runtime)
    protocol.register(plugin.id, plugin.rootDir)
    const editorEpoch = input.editorEpoch ?? canvasHost.editorEpoch
    const incarnation = input.incarnation ?? canvasHost.pluginIncarnation
    if (!editorEpoch || typeof incarnation !== "number" || !Number.isSafeInteger(incarnation)) {
      state.starting = false
      pluginOwners.delete(key)
      throw new Error("编辑器上下文不可用")
    }
    let started = false
    try {
      const source = readPluginFile(plugin, plugin.manifest.main)
      const html = plugin.manifest.ui ? readPluginFile(plugin, plugin.manifest.ui) : ""
      const startResult = await canvasHost.command({ type: "plugin_start", pluginId: plugin.id, source, html, command: input.command, permissions: plugin.grantedPermissions, editorEpoch, incarnation })
      const pluginResult = startResult && typeof startResult === "object" && "pluginResult" in startResult
        ? (startResult as { pluginResult?: { uiIntent?: unknown } }).pluginResult
        : undefined
      const startupIntent = pluginResult?.uiIntent
      if (startupIntent === "shown" || startupIntent === "hidden" || startupIntent === "ui_closed" || startupIntent === "plugin_closed") state.uiIntent = startupIntent
      const latest = lifecycleState(key)
      if (latest.generation !== generation || latest.stopRequested || !registry.get(key)?.enabled) {
        await canvasHost.command({ type: "plugin_stop", pluginId: plugin.id }).catch(() => undefined)
        throw new Error("PLUGIN_DISABLED")
      }
      quickjsPlugins.add(key)
      registry.setStatus(key, "running")
      started = true
      if (state.uiIntent === "none") await ensurePluginUi(owner, plugin)
      return registry.get(key)
    } finally {
      state.starting = false
      if (!started && lifecycleState(key).generation === generation) pluginOwners.delete(key)
    }
  }
  handle(CANVAS_PLUGIN_IPC_CHANNELS.start, startPlugin)
  handle(CANVAS_PLUGIN_IPC_CHANNELS.stop, async (event, id: string) => {
    if (!isCanvasOrAppRenderer(event) || !validPluginId(id)) throw new Error("PERMISSION_DENIED")
    await stopPluginLifecycle(id)
    return registry.get(id) ?? null
  })
  handle(CANVAS_PLUGIN_IPC_CHANNELS.restart, async (event, input: { id: string; command?: string; sessionId?: string; editorEpoch?: string; incarnation?: number }) => {
    if (!isCanvasOrAppRenderer(event) || !validPluginId(input?.id)) throw new Error("PERMISSION_DENIED")
    const plugin = registry.get(input.id)
    if (!plugin) throw new Error("PLUGIN_NOT_FOUND")
    if (!plugin.enabled) throw new Error("PLUGIN_DISABLED")
    await stopPluginLifecycle(plugin.id)
    return startPlugin(event, { ...input, id: plugin.id })
  })
  handle(CANVAS_PLUGIN_IPC_CHANNELS.permissions, (_event, id: string) => registry.get(id)?.grantedPermissions ?? [])
  handle(CANVAS_PLUGIN_IPC_CHANNELS.grantPermission, (_event, input: { id: string; permission: CanvasPluginPermission }) => registry.grantPermission(input.id, input.permission))
  handle(CANVAS_PLUGIN_IPC_CHANNELS.revokePermission, (_event, input: { id: string; permission: CanvasPluginPermission }) => registry.revokePermission(input.id, input.permission))
  handle(CANVAS_PLUGIN_IPC_CHANNELS.domains, (_event, input: { id: string; domains: string[] }) => registry.setNetworkDomains(input.id, input.domains))
  handle(CANVAS_PLUGIN_IPC_CHANNELS.networkFetch, async (event, input: { id: string; request: { url: string; method?: string; headers?: Record<string, string>; body?: string | Uint8Array } }) => {
    const owner = parentFor(event.sender)
    if (!isMainFrame(event) || !validPluginId(input?.id) || !owner || !canvasPluginUiSenderMatches(event.sender, protocol.getView(input.id, owner)?.webContents)) throw new Error("PERMISSION_DENIED")
    const plugin = registry.get(input.id)
    if (!plugin) throw new Error("PLUGIN_NOT_FOUND")
    const result = await network.fetch(plugin, input.request)
    return { status: result.status, headers: result.headers, body: result.body }
  })
  handle(CANVAS_PLUGIN_IPC_CHANNELS.rollback, async (_event, id: string) => { await stopPluginLifecycle(id); return registry.rollback(id) })
  handle(CANVAS_PLUGIN_IPC_CHANNELS.logs, (_event, id: string) => registry.getLogs(id))
  handle(CANVAS_PLUGIN_IPC_CHANNELS.uninstall, async (_event, input: { id: string; clearStorage?: boolean }) => {
    await stopPluginLifecycle(input.id)
    await flush(input.id)
    protocol.unregister(input.id)
    return registry.uninstall(input.id, { clearStorage: input.clearStorage })
  })
  handle(CANVAS_PLUGIN_IPC_CHANNELS.openView, async (event, input: { id: string; bounds?: Electron.Rectangle; html?: string; width?: number; height?: number; visible?: boolean }) => {
    if (!isCanvasOrAppRenderer(event) || !validPluginId(input?.id)) throw new Error("PERMISSION_DENIED")
    const owner = BrowserWindow.fromWebContents(event.sender)
    const plugin = input?.id ? registry.get(input.id) : undefined
    if (!owner || !plugin) throw new Error("PLUGIN_NOT_FOUND")
    if (!plugin.grantedPermissions.includes("ui")) throw new Error("PERMISSION_DENIED")
    if (!plugin.manifest.ui) throw new Error("PLUGIN_HEADLESS")
    const canvasBounds = canvasHost.bounds
    if (!canvasBounds || canvasBounds.width <= 0 || canvasBounds.height <= 0) throw new Error("CANVAS_UNAVAILABLE")
    const requestedWidth = typeof input.width === "number" && Number.isFinite(input.width) && input.width > 0 ? input.width : undefined
    const requestedHeight = typeof input.height === "number" && Number.isFinite(input.height) && input.height > 0 ? input.height : undefined
    if (input.html !== undefined && (typeof input.html !== "string" || Buffer.byteLength(input.html, "utf8") > 16 * 1024 * 1024)) throw new Error("INVALID_UI_HTML")
    if (input.visible !== undefined && typeof input.visible !== "boolean") throw new Error("INVALID_VISIBILITY")
    if (input.bounds) {
      const { x, y, width: boundsWidth, height: boundsHeight } = input.bounds
      if (![x, y, boundsWidth, boundsHeight].every((value) => typeof value === "number" && Number.isFinite(value)) || boundsWidth <= 0 || boundsHeight <= 0) throw new Error("INVALID_BOUNDS")
    }
    const width = Math.min(canvasBounds.width, requestedWidth ?? Math.min(360, canvasBounds.width))
    const height = Math.min(canvasBounds.height, requestedHeight ?? canvasBounds.height)
    const bounds = input.bounds ?? {
      x: canvasBounds.x + Math.max(0, canvasBounds.width - width),
      y: canvasBounds.y,
      width,
      height
    }
    protocol.register(plugin.id, plugin.rootDir)
    await protocol.openView(owner, plugin.id, plugin.manifest.ui, bounds, {
      ...(input.html !== undefined ? { inlineHtml: input.html } : {}),
      ...(input.visible !== undefined ? { visible: input.visible } : {}),
      ...(requestedWidth !== undefined ? { requestedWidth } : {}),
      ...(requestedHeight !== undefined ? { requestedHeight } : {})
    })
    return { ok: true }
  })
  handle(CANVAS_PLUGIN_IPC_CHANNELS.closeView, (event, id: string) => {
    if (!isCanvasOrAppRenderer(event) || !validPluginId(id)) throw new Error("PERMISSION_DENIED")
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) throw new Error("WINDOW_UNAVAILABLE")
    lifecycleState(id).uiIntent = "ui_closed"
    protocol.closeView(id, owner)
    return { ok: true }
  })
  handle(CANVAS_PLUGIN_IPC_CHANNELS.storageGet, (_event, input: { id: string; key: string }) => registry.getStorage(input.id, input.key))
  handle(CANVAS_PLUGIN_IPC_CHANNELS.storageSet, (_event, input: { id: string; key: string; value: CanvasPluginStorageValue }) => registry.setStorage(input.id, input.key, input.value))
  handle(CANVAS_PLUGIN_IPC_CHANNELS.storageDelete, (_event, input: { id: string; key: string }) => registry.deleteStorage(input.id, input.key))
  handle(CANVAS_PLUGIN_IPC_CHANNELS.storageClear, (_event, id: string) => registry.clearStorage(id))
  handle(CANVAS_PLUGIN_IPC_CHANNELS.storageKeys, (_event, id: string) => registry.getStorageKeys(id))

  return {
    registry,
    protocol,
    runtimes,
    async dispose() {
      await Promise.all([...runtimes.keys()].map((id) => stopPluginLifecycle(id)))
      protocol.dispose()
      unsubscribeDetached()
      unsubscribeClosed()
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.openManager, openManager)
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.uiMessage, uiMessage)
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.uiOutbound, uiOutbound)
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.crashReport, crashReport)
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.modalVisibility, modalVisibility)
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.event, canvasPluginEvent)
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.log, pluginLog)
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.uiClose, uiClose)
      for (const channel of handledChannels) ipc.removeHandler(channel)
    }
  }
}
