import { BrowserWindow, dialog, ipcMain, type IpcMain } from "electron"
import fs from "node:fs"
import path from "node:path"
import { getOpenworkDir } from "../storage"
import {
  CANVAS_PLUGIN_IPC_CHANNELS,
  type CanvasPluginPermission,
  type CanvasPluginRecord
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
  dispose: () => void
}

export function canvasPluginUiSenderMatches(sender: Electron.WebContents, view: Electron.WebContents | undefined): boolean {
  return Boolean(view && sender === view)
}

export function canvasPluginViewVisibleForModal(open: boolean): boolean {
  return !open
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
  const protocol = new CanvasPluginProtocol({ preloadPath: options.uiPreloadPath })
  const runtimes = new Map<string, CanvasPluginRuntime>()
  const quickjsPlugins = new Set<string>()
  const network = new CanvasPluginNetworkBroker()
  const canvasHost = options.canvasHost ?? getDesignCanvasEditorHost()
  const flush = options.flushCanvasEditor ?? (async () => flushCanvasForPlugin(canvasHost))
  const ensurePluginUi = async (owner: BrowserWindow | null, plugin: CanvasPluginRecord): Promise<void> => {
    if (!owner || owner.isDestroyed() || !plugin.manifest.ui || !plugin.grantedPermissions.includes("ui")) return
    const current = protocol.getView(plugin.id)
    if (current && !current.webContents.isDestroyed()) return
    const bounds = owner.getContentBounds()
    await protocol.openView(owner, plugin.id, plugin.manifest.ui, { x: Math.max(0, bounds.width - 360), y: 0, width: 360, height: bounds.height })
  }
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
      const view = protocol.getView(event.pluginId)
      view?.webContents.send(`canvas-plugin:ui-event:${event.pluginId}`, event.value)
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
  const uiMessage = (event: Electron.IpcMainEvent, input: { pluginId?: string; value?: unknown }) => {
    if (!input?.pluginId) return
    const view = protocol.getView(input.pluginId)
    if (!canvasPluginUiSenderMatches(event.sender, view?.webContents)) return
    if (quickjsPlugins.has(input.pluginId)) {
      void canvasHost.command({ type: "plugin_ui_message", pluginId: input.pluginId, value: input.value }).catch((error) => {
        registry.setStatus(input.pluginId!, "crashed", { message: error instanceof Error ? error.message : String(error), at: new Date().toISOString() })
      })
    } else runtimes.get(input.pluginId)?.sendUiEvent(input.value)
  }
  ipc.on(CANVAS_PLUGIN_IPC_CHANNELS.uiMessage, uiMessage)
  const uiOutbound = (event: Electron.IpcMainEvent, input: { pluginId?: string; value?: unknown }) => {
    if (event.sender !== canvasHost.webContents || !input?.pluginId) return
    protocol.getView(input.pluginId)?.webContents.send(`canvas-plugin:ui-event:${input.pluginId}`, input.value)
  }
  ipc.on(CANVAS_PLUGIN_IPC_CHANNELS.uiOutbound, uiOutbound)
  const crashReport = (event: Electron.IpcMainEvent, input: { pluginId?: string; error?: { message?: string; stack?: string } }) => {
    if (event.sender !== canvasHost.webContents || !input?.pluginId) return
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
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (owner) protocol.setModalOpen(owner, open)
  }
  ipc.on(CANVAS_PLUGIN_IPC_CHANNELS.modalVisibility, modalVisibility)
  const canvasPluginEvent = (event: Electron.IpcMainEvent, payload: unknown) => {
    if (event.sender !== canvasHost.webContents) return
    for (const [pluginId, runtime] of runtimes) {
      if (quickjsPlugins.has(pluginId)) void canvasHost.command({ type: "plugin_event", pluginId, value: payload }).catch(() => undefined)
      else runtime.sendPluginEvent(payload)
    }
  }
  ipc.on(CANVAS_PLUGIN_IPC_CHANNELS.event, canvasPluginEvent)

  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.list, () => registry.list())
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.get, (_event, id: string) => registry.get(id) ?? null)
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.inspectZip, (_event, input: unknown) => registry.packageStore.inspectZip(bytes(input)))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.pickZip, async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    const result = owner
      ? await dialog.showOpenDialog(owner, { properties: ["openFile"], filters: [{ name: "画板插件", extensions: ["zip"] }] })
      : await dialog.showOpenDialog({ properties: ["openFile"], filters: [{ name: "画板插件", extensions: ["zip"] }] })
    if (result.canceled || !result.filePaths[0]) return { canceled: true }
    const buffer = fs.readFileSync(result.filePaths[0])
    return { canceled: false, fileName: path.basename(result.filePaths[0]), inspection: registry.packageStore.inspectZip(buffer), buffer }
  })
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.installZip, (_event, input: { buffer: unknown; allowDowngrade?: boolean; grantedPermissions?: CanvasPluginPermission[] }) => registry.installZip(bytes(input.buffer), { allowDowngrade: input.allowDowngrade, grantedPermissions: input.grantedPermissions }))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.pickDevDir, async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    const result = owner ? await dialog.showOpenDialog(owner, { properties: ["openDirectory"] }) : await dialog.showOpenDialog({ properties: ["openDirectory"] })
    return result.canceled || !result.filePaths[0] ? { canceled: true } : { canceled: false, rootDir: result.filePaths[0] }
  })
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.linkDev, (_event, rootDir: string) => registry.linkDev(rootDir))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.unlinkDev, (_event, id: string) => registry.unlinkDev(id) ?? null)
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.setEnabled, (_event, input: { id: string; enabled: boolean }) => registry.setEnabled(input.id, input.enabled))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.start, async (event, input: { id: string; sessionId?: string; editorEpoch?: string; incarnation?: number }) => {
    const plugin = registry.get(input.id)
    if (!plugin) throw new Error("PLUGIN_NOT_FOUND")
    const runtime = runtimes.get(input.id) ?? new CanvasPluginRuntime(registry, { workerEntry: options.workerEntry })
    runtimes.set(input.id, runtime)
    wireRuntime(runtime)
    protocol.register(plugin.id, plugin.rootDir)
    const editorEpoch = input.editorEpoch ?? ""
    const incarnation = input.incarnation ?? 0
    const mainPath = path.resolve(plugin.rootDir, plugin.manifest.main)
    const rootPath = fs.realpathSync(plugin.rootDir)
    const realMainPath = fs.realpathSync(mainPath)
    if (!realMainPath.startsWith(`${rootPath}${path.sep}`)) throw new Error("插件入口路径越界")
    await canvasHost.command({ type: "plugin_start", pluginId: plugin.id, source: fs.readFileSync(realMainPath, "utf8"), html: plugin.manifest.ui ? fs.readFileSync(path.resolve(plugin.rootDir, plugin.manifest.ui), "utf8") : "", permissions: plugin.grantedPermissions, editorEpoch, incarnation })
    quickjsPlugins.add(plugin.id)
    registry.setStatus(plugin.id, "running")
    await ensurePluginUi(BrowserWindow.fromWebContents(event.sender), plugin)
    return registry.get(input.id)
  })
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.stop, async (_event, id: string) => {
    if (quickjsPlugins.has(id)) {
      await canvasHost.command({ type: "plugin_stop", pluginId: id }).catch(() => undefined)
      quickjsPlugins.delete(id)
      if (registry.get(id)?.status === "running") registry.setStatus(id, registry.get(id)?.source === "dev_link" ? "dev_linked" : "installed_enabled")
    } else await runtimes.get(id)?.stop(id)
    protocol.closeView(id)
    return registry.get(id) ?? null
  })
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.restart, async (event, input: { id: string; sessionId?: string; editorEpoch?: string; incarnation?: number }) => {
    const plugin = registry.get(input.id)
    if (!plugin) throw new Error("PLUGIN_NOT_FOUND")
    const runtime = runtimes.get(input.id) ?? new CanvasPluginRuntime(registry, { workerEntry: options.workerEntry })
    runtimes.set(input.id, runtime)
    wireRuntime(runtime)
    protocol.register(plugin.id, plugin.rootDir)
    if (quickjsPlugins.has(plugin.id)) {
      await canvasHost.command({ type: "plugin_stop", pluginId: plugin.id }).catch(() => undefined)
      quickjsPlugins.delete(plugin.id)
    }
    const editorEpoch = input.editorEpoch ?? ""
    const incarnation = input.incarnation ?? 0
    const rootPath = fs.realpathSync(plugin.rootDir)
    const mainPath = fs.realpathSync(path.resolve(plugin.rootDir, plugin.manifest.main))
    if (!mainPath.startsWith(`${rootPath}${path.sep}`)) throw new Error("插件入口路径越界")
    await canvasHost.command({ type: "plugin_start", pluginId: plugin.id, source: fs.readFileSync(mainPath, "utf8"), html: plugin.manifest.ui ? fs.readFileSync(path.resolve(plugin.rootDir, plugin.manifest.ui), "utf8") : "", permissions: plugin.grantedPermissions, editorEpoch, incarnation })
    quickjsPlugins.add(plugin.id)
    registry.setStatus(plugin.id, "running")
    await ensurePluginUi(BrowserWindow.fromWebContents(event.sender), plugin)
    return registry.get(input.id)
  })
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.permissions, (_event, id: string) => registry.get(id)?.grantedPermissions ?? [])
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.grantPermission, (_event, input: { id: string; permission: CanvasPluginPermission }) => registry.grantPermission(input.id, input.permission))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.revokePermission, (_event, input: { id: string; permission: CanvasPluginPermission }) => registry.revokePermission(input.id, input.permission))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.domains, (_event, input: { id: string; domains: string[] }) => registry.setNetworkDomains(input.id, input.domains))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.networkFetch, async (event, input: { id: string; request: { url: string; method?: string; headers?: Record<string, string>; body?: string | Uint8Array } }) => {
    if (!input?.id || !canvasPluginUiSenderMatches(event.sender, protocol.getView(input.id)?.webContents)) throw new Error("PERMISSION_DENIED")
    const plugin = registry.get(input.id)
    if (!plugin) throw new Error("PLUGIN_NOT_FOUND")
    const result = await network.fetch(plugin, input.request)
    return { status: result.status, headers: result.headers, body: result.body }
  })
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.rollback, (_event, id: string) => registry.rollback(id))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.logs, (_event, id: string) => registry.getLogs(id))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.uninstall, async (_event, input: { id: string; clearStorage?: boolean }) => {
    await flush(input.id)
    await runtimes.get(input.id)?.stop(input.id)
    protocol.closeView(input.id)
    await options.closePluginViews?.(input.id)
    protocol.unregister(input.id)
    return registry.uninstall(input.id, { clearStorage: input.clearStorage })
  })
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.openView, async (event, input: { id: string; bounds?: Electron.Rectangle }) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    const plugin = input?.id ? registry.get(input.id) : undefined
    if (!owner || !plugin) throw new Error("PLUGIN_NOT_FOUND")
    if (!plugin.grantedPermissions.includes("ui")) throw new Error("PERMISSION_DENIED")
    if (!plugin.manifest.ui) throw new Error("PLUGIN_HEADLESS")
    const parentBounds = owner.getContentBounds()
    const bounds = input.bounds ?? { x: Math.max(0, parentBounds.width - 360), y: 0, width: 360, height: parentBounds.height }
    protocol.register(plugin.id, plugin.rootDir)
    await protocol.openView(owner, plugin.id, plugin.manifest.ui, bounds)
    return { ok: true }
  })
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.closeView, (_event, id: string) => {
    protocol.closeView(id)
    return { ok: true }
  })
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.storageGet, (_event, input: { id: string; key: string }) => registry.getStorage(input.id, input.key))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.storageSet, (_event, input: { id: string; key: string; value: string }) => registry.setStorage(input.id, input.key, input.value))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.storageDelete, (_event, input: { id: string; key: string }) => registry.deleteStorage(input.id, input.key))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.storageClear, (_event, id: string) => registry.clearStorage(id))
  ipc.handle(CANVAS_PLUGIN_IPC_CHANNELS.storageKeys, (_event, id: string) => registry.getStorageKeys(id))

  return {
    registry,
    protocol,
    runtimes,
    dispose() {
      for (const [id, runtime] of runtimes) void runtime.stop(id)
      protocol.dispose()
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.openManager, openManager)
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.uiMessage, uiMessage)
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.uiOutbound, uiOutbound)
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.crashReport, crashReport)
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.modalVisibility, modalVisibility)
      ipc.removeListener(CANVAS_PLUGIN_IPC_CHANNELS.event, canvasPluginEvent)
    }
  }
}
