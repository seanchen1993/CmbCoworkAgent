import "@open-pencil/core/runtime-assets/install"
import { resolveEditorProfile } from "@open-pencil/core"
import { provideEditor } from "@open-pencil/vue"
import { CanvasRoot, CanvasSurface } from "@open-pencil/vue/canvas"
import { createApp, defineComponent, h, reactive } from "vue"
import type {
  CanvasCommandResponse,
  CanvasCommandValue,
  DesignCanvasBridge
} from "../../../src/shared/design-canvas-poc"
import { createOpenPencilAdapter, prepareCanvasEngine } from "./openpencil-adapter"
import enginePackage from "../node_modules/@open-pencil/core/package.json"
import { CanvasToolbar, CanvasToolDock } from "./components/CanvasToolbar"
import { createCanvasToolShortcuts } from "./canvas-tool-shortcuts"
import { LayersPanel } from "./components/LayersPanel"
import { PropertiesPanel } from "./components/PropertiesPanel"
import { PrototypeLinks } from "./components/PrototypeLinks"
import { ThemedCanvasSurface } from "./components/ThemedCanvasSurface"
import { CanvasContextMenu } from "./components/CanvasContextMenu"
import { ImportDiagnosticsPanel } from "./components/ImportDiagnosticsPanel"
import { ComponentsPanel } from "./components/ComponentsPanel"
import { DesignSystemPanel } from "./components/DesignSystemPanel"
import { ExportPanel } from "./components/ExportPanel"
import { PlayModeOverlay } from "./components/PlayModeOverlay"
import { Minimap } from "./components/Minimap"
import { OutlineOverlay } from "./components/OutlineOverlay"
import { SliceOverlay } from "./components/SliceOverlay"
import { SliceTool } from "./components/SliceTool"
import { renderCanvasShell } from "./components/CanvasShell"
import { insertChart as insertChartInEditor } from "./charts"
import { subscribeCanvasTheme, type CanvasPresentationTheme } from "./theme"
import { installHostFonts } from "./offline-fonts"
import { createCanvasPluginSdk } from "./plugin/plugin-sdk"
import { QuickJSPluginRuntime } from "./plugin/quickjs-runtime"
import { loadCanvasQuickJSModule } from "./plugin/quickjs-browser-loader"
import { loadSidebarState, saveSidebarState, type Sidebar } from "./sidebar-preferences"
import "./styles.css"

declare global {
  interface Window {
    designCanvasBridge?: DesignCanvasBridge
  }
}

async function mount() {
  const bridge = window.designCanvasBridge
  const params = new URL(location.href).searchParams
  const editorEpoch = params.get("epoch") ?? ""
  const managed = params.has("managed") && bridge ? bridge : undefined
  let theme: CanvasPresentationTheme | undefined
  let updateEditorTheme: ((theme: CanvasPresentationTheme) => void) | undefined
  const themeSubscription = managed && managed.onTheme
    ? subscribeCanvasTheme(managed.onTheme, (update) => {
        theme = update
        updateEditorTheme?.(update)
      })
    : undefined
  const reportFailure = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    bridge?.ready({
      editorEpoch,
      engineVersion: enginePackage.version,
      canvasKitLoaded: false,
      loadedFonts: [],
      error: message
    })
    const root = document.getElementById("app")
    if (root) root.textContent = `画布无法启动：${message}`
  }

  try {
    const [loadedFonts] = await Promise.all([prepareCanvasEngine(), themeSubscription?.ready])
    if (managed) installHostFonts(managed, editorEpoch)
    const adapter = createOpenPencilAdapter(
      managed ? (change) => managed.change({ ...change, editorEpoch }) : undefined
    )
    const pluginBridge = managed ? createCanvasPluginSdk(adapter, editorEpoch) : undefined
    const quickjsRuntimes = new Map<string, QuickJSPluginRuntime>()
    adapter.setPluginIncarnationHandler((incarnation) => {
      pluginBridge?.setIncarnation(incarnation)
      managed?.setPluginIncarnation?.(incarnation)
    })
    const pendingPluginEvents = new Map<string, import("./plugin/plugin-events").CanvasPluginEventChange>()
    let pluginEventScheduled = false
    let pluginEventDepth = 0
    const queuePluginEvent = (event: import("./plugin/plugin-events").CanvasPluginEventChange) => {
      const key = event.nodeId ? `${event.type}:${event.nodeId}` : event.type
      pendingPluginEvents.set(key, event)
      if (pluginEventScheduled) return
      pluginEventScheduled = true
      queueMicrotask(() => {
        pluginEventScheduled = false
        const events = [...pendingPluginEvents.values()]
        pendingPluginEvents.clear()
        if (pluginEventDepth > 8) return
        pluginEventDepth++
        try {
          for (const item of events) {
            pluginBridge?.dispatch(item)
            managed?.emitPluginEvent?.(item)
          }
        } finally {
          pluginEventDepth--
        }
      })
    }
    const stopPluginSelection = pluginBridge
      ? adapter.editor.onEditorEvent("selection:changed", () => queuePluginEvent({ type: "selectionchange", nodeIds: [...adapter.editor.state.selectedIds] }))
      : undefined
    const stopPluginPage = pluginBridge
      ? adapter.editor.onEditorEvent("page:changed", () => queuePluginEvent({ type: "currentpagechange", nodeIds: [adapter.editor.state.currentPageId] }))
      : undefined
    const stopPluginDocument = pluginBridge
      ? adapter.editor.onEditorEvent("history:changed", () => queuePluginEvent({ type: "documentchange", nodeIds: [...adapter.editor.state.selectedIds], flags: ["content"], revision: adapter.ui.version }))
      : undefined
    const stopPluginCreated = pluginBridge
      ? adapter.editor.onEditorEvent("node:created", (node) => queuePluginEvent({ type: "node:created", nodeId: node.id }))
      : undefined
    const stopPluginUpdated = pluginBridge
      ? adapter.editor.onEditorEvent("node:updated", (id, changes) => queuePluginEvent({ type: "node:updated", nodeId: id, changes: Object.keys(changes) }))
      : undefined
    const stopPluginDeleted = pluginBridge
      ? adapter.editor.onEditorEvent("node:deleted", (id) => queuePluginEvent({ type: "node:deleted", nodeId: id }))
      : undefined
    const stopPluginEvents = [stopPluginCreated, stopPluginUpdated, stopPluginDeleted]
    updateEditorTheme = adapter.setPresentationTheme
    if (theme) updateEditorTheme(theme)
    const contextLost = (event: Event) => {
      event.preventDefault()
      adapter.bumpPluginIncarnation()
      queuePluginEvent({ type: "context-lost" })
      managed && managed.change({ type: "context-lost", editorEpoch })
    }
    const contextRestored = () => adapter.bumpPluginIncarnation()
    const { editor } = adapter
    const tools = createCanvasToolShortcuts(() => editor.state.activeTool,
      (tool, options) => {
        if (adapter.ui.replacing) return
        if ((adapter.ui.saving || adapter.ui.readOnly) && tool !== "SELECT" && tool !== "HAND") return
        const allowed = resolveEditorProfile(editor.state).tools
        const offered = allowed && !allowed.has(tool) ? "SELECT" : tool
        editor.setTool(offered, options)
      },
      () => !editor.state.editingTextId && !editor.state.transforming && !editor.isInteractiveEditing())
    const visibilityChanged = () => {
      if (!document.hidden) adapter.importViewport.fit()
    }
    const requests = new Map<string, AbortController>()
    let disposed = false

    const app = createApp(
      defineComponent({
        setup() {
          provideEditor(adapter.editor)
          const sidebars = reactive(managed ? loadSidebarState() : { layers: false, properties: false })
          const drawers = reactive({ components: false, designSystem: false, export: false, slices: false })
          function toggleSidebar(side: Sidebar, button: HTMLButtonElement) {
            if (!sidebars[side]) {
              const panelId = button.getAttribute("aria-controls")
              if (panelId && document.getElementById(panelId)?.contains(document.activeElement))
                button.focus({ preventScroll: true })
            }
            sidebars[side] = !sidebars[side]
            saveSidebarState(sidebars)
          }
          const onReady = () => bridge?.ready({
            editorEpoch, engineVersion: enginePackage.version, canvasKitLoaded: true, loadedFonts
          })
          const onFailed = (error: unknown) => {
            dispose()
            reportFailure(error)
          }
          const surface = () => managed
            ? h(ThemedCanvasSurface, { adapter, onReady, onFailed, inert: adapter.ui.saving, tabindex: 0 })
            : h(CanvasRoot, { onReady, onFailed }, {
                default: () => h(CanvasSurface, {
                  class: "design-canvas", "aria-label": "设计画布", inert: adapter.ui.saving, tabindex: 0
                })
              })
          return () => managed
            ? renderCanvasShell({
                layersCollapsed: sidebars.layers,
                propertiesCollapsed: sidebars.properties
              }, [
                  h(CanvasToolbar, {
                    adapter,
                    chooseTool: tools.chooseTool,
                    sidebars,
                    toggleSidebar,
                    onInsertChart: (type) => insertChartInEditor(adapter.editor, adapter.runEdit, type)
                    ,onPlayMode: () => {
                      if (managed?.requestPreviewMode) managed.requestPreviewMode("preview")
                      else adapter.startPlayMode([...adapter.editor.state.selectedIds][0])
                    }
                    ,onTogglePanel: (panel) => {
                      drawers[panel] = !drawers[panel]
                      for (const key of Object.keys(drawers) as (keyof typeof drawers)[]) if (key !== panel) drawers[key] = false
                    }
                  }),
                  h(LayersPanel, { adapter, collapsed: sidebars.layers }),
                  h("div", { class: "editor-stage" }, [
                    surface(),
                    h(PrototypeLinks, { adapter }),
                    h(OutlineOverlay, { adapter }),
                    h(SliceOverlay, { adapter }),
                    adapter.view.showMinimap ? h(Minimap, { adapter }) : null,
                    h(PlayModeOverlay, { adapter }),
                    h(ImportDiagnosticsPanel, { adapter }),
                    drawers.components ? h(ComponentsPanel, { adapter, onClose: () => { drawers.components = false } }) : null,
                    drawers.designSystem ? h(DesignSystemPanel, { adapter, onClose: () => { drawers.designSystem = false } }) : null,
                    drawers.export ? h(ExportPanel, { adapter, onClose: () => { drawers.export = false } }) : null,
                    drawers.slices ? h(SliceTool, { adapter, onClose: () => { drawers.slices = false } }) : null,
                    h(CanvasToolDock, { adapter, chooseTool: tools.chooseTool }),
                    h(CanvasContextMenu, { adapter })
                  ]),
                  h(PropertiesPanel, { adapter, collapsed: sidebars.properties })
                ])
            : surface()
        }
      })
    )

    function dispose() {
      if (disposed) return
      disposed = true
      stopCommands?.()
      stopCancel?.()
      themeSubscription?.dispose()
      stopPluginSelection?.()
      stopPluginPage?.()
      stopPluginDocument?.()
      for (const stop of stopPluginEvents) stop?.()
      window.removeEventListener("pagehide", dispose)
      window.removeEventListener("webglcontextlost", contextLost, true)
      window.removeEventListener("webglcontextrestored", contextRestored, true)
      document.removeEventListener("visibilitychange", visibilityChanged)
      for (const controller of requests.values()) controller.abort()
      for (const runtime of quickjsRuntimes.values()) runtime.dispose()
      quickjsRuntimes.clear()
      app.unmount()
      adapter.dispose()
    }

    const stopCommands = bridge?.onCommand(async ({ editorEpoch: epoch, requestId, command }) => {
      if (disposed || epoch !== editorEpoch || requests.has(requestId)) return
      const controller = new AbortController()
      requests.set(requestId, controller)
      let response: CanvasCommandResponse
      try {
        let value: CanvasCommandValue
        if (command.type === "plugin_start") {
          const runtime = await QuickJSPluginRuntime.create({
            moduleLoader: loadCanvasQuickJSModule,
            bridge: pluginBridge!,
            pluginId: command.pluginId,
            permissions: command.permissions,
            editorEpoch: command.editorEpoch,
            incarnation: command.incarnation,
            command: command.command,
            html: command.html ?? "",
            storage: {
              get: (key) => managed?.pluginStorageGet?.(command.pluginId, key) ?? null,
              set: (key, next) => managed?.pluginStorageSet?.(command.pluginId, key, next),
              delete: (key) => managed?.pluginStorageDelete?.(command.pluginId, key),
              keys: () => managed?.pluginStorageKeys?.(command.pluginId) ?? []
            },
            onUiMessage: (message) => managed?.emitPluginUiMessage?.(command.pluginId, message),
            onShowUI: (html, options) => {
              const width = Number(options?.width)
              const height = Number(options?.height)
              const opened = managed?.openPluginView?.(command.pluginId, {
                html,
                ...(Number.isFinite(width) && width > 0 ? { width } : {}),
                ...(Number.isFinite(height) && height > 0 ? { height } : {}),
                visible: options?.visible !== false
              })
              void opened?.catch(() => undefined)
            },
            onUiResize: (width, height) => {
              const resized = managed?.openPluginView?.(command.pluginId, { width, height })
              void resized?.catch(() => undefined)
            },
            onUiVisibility: (visible) => {
              const updated = managed?.setPluginViewVisibility?.(command.pluginId, visible)
              void updated?.catch(() => undefined)
            },
            onUiClose: () => { void managed?.closePluginView?.(command.pluginId) },
            onPluginClose: () => { void managed?.stopPlugin?.(command.pluginId) },
            onLog: (level, values) => managed?.emitPluginLog?.(command.pluginId, level === "log" ? "info" : level, values.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join(" ")),
            onCrash: (error) => managed?.emitPluginCrash?.(command.pluginId, { message: error.message, stack: error.stack })
          })
          quickjsRuntimes.get(command.pluginId)?.dispose()
          quickjsRuntimes.set(command.pluginId, runtime)
          await runtime.evaluate(command.source, `${command.pluginId}/main.js`)
          value = { pluginResult: { ready: true, uiIntent: runtime.startupUiIntent } }
        } else if (command.type === "plugin_stop") {
          quickjsRuntimes.get(command.pluginId)?.dispose()
          quickjsRuntimes.delete(command.pluginId)
          value = { pluginResult: { stopped: true } }
        } else if (command.type === "plugin_ui_message") {
          await quickjsRuntimes.get(command.pluginId)?.dispatchUiMessage(command.value)
          value = { pluginResult: { delivered: true } }
        } else if (command.type === "plugin_event") {
          const runtime = command.pluginId ? quickjsRuntimes.get(command.pluginId) : undefined
          const event = command.value && typeof command.value === "object" ? command.value as { type?: string } : undefined
          if (runtime && event?.type) await runtime.dispatchEvent(event.type, command.value)
          value = { pluginResult: { delivered: true } }
        } else {
          value = await adapter.execute(command, controller.signal)
        }
        controller.signal.throwIfAborted()
        response = { editorEpoch, requestId, ok: true, value }
      } catch (error) {
        response = {
          editorEpoch,
          requestId,
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        }
      } finally {
        requests.delete(requestId)
      }
      if (command.type === "dispose") dispose()
      bridge.sendResult(response)
    })
    const stopCancel = bridge?.cancel((id) => requests.get(id)?.abort())
    window.addEventListener("pagehide", dispose, { once: true })
    window.addEventListener("webglcontextlost", contextLost, true)
    window.addEventListener("webglcontextrestored", contextRestored, true)
    if (managed) {
      document.addEventListener("visibilitychange", visibilityChanged)
    }
    app.mount("#app")
  } catch (error) {
    themeSubscription?.dispose()
    reportFailure(error)
  }
}

void mount()
