import "@open-pencil/core/runtime-assets/install"
import { resolveEditorProfile } from "@open-pencil/core"
import { provideEditor } from "@open-pencil/vue"
import { CanvasRoot, CanvasSurface } from "@open-pencil/vue/canvas"
import { createApp, defineComponent, h, reactive } from "vue"
import type {
  CanvasCommandResponse,
  DesignCanvasBridge
} from "../../../src/shared/design-canvas-poc"
import { createOpenPencilAdapter, prepareCanvasEngine } from "./openpencil-adapter"
import enginePackage from "../node_modules/@open-pencil/core/package.json"
import { CanvasToolbar, CanvasToolDock } from "./components/CanvasToolbar"
import { canvasTextControl, createCanvasToolShortcuts } from "./canvas-tool-shortcuts"
import { LayersPanel } from "./components/LayersPanel"
import { PropertiesPanel } from "./components/PropertiesPanel"
import { PrototypeLinks } from "./components/PrototypeLinks"
import { ThemedCanvasSurface } from "./components/ThemedCanvasSurface"
import { subscribeCanvasTheme, type CanvasPresentationTheme } from "./theme"
import { installHostFonts } from "./offline-fonts"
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
  const managed = params.has("managed") && bridge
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
    updateEditorTheme = adapter.setPresentationTheme
    if (theme) updateEditorTheme(theme)
    const contextLost = (event: Event) => {
      event.preventDefault()
      managed && managed.change({ type: "context-lost", editorEpoch })
    }
    const { editor } = adapter
    const tools = createCanvasToolShortcuts(() => editor.state.activeTool,
      (tool, options) => {
        const allowed = resolveEditorProfile(editor.state).tools
        const offered = allowed && !allowed.has(tool) ? "SELECT" : tool
        editor.setTool(offered, adapter.ui.saving ? { held: true } : options)
      },
      () => !editor.state.editingTextId && !editor.state.transforming && !editor.isInteractiveEditing())
    const keys = (event: KeyboardEvent) => {
      if (!managed || event.defaultPrevented || event.isComposing) return
      const textControl = event.target instanceof Element && event.target.closest(canvasTextControl)
      if (tools.keydown(event)) {
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      if (!textControl && (adapter.ui.saving || adapter.ui.readOnly) &&
          (event.code === "Delete" || event.code === "Backspace")) {
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      if (
        !textControl &&
        !editor.state.editingTextId &&
        (event.metaKey || event.ctrlKey) &&
        ["z", "y"].includes(event.key.toLowerCase())
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        adapter.history(event.shiftKey || event.key.toLowerCase() === "y" ? "redo" : "undo")
      }
    }
    const visibilityChanged = () => {
      if (document.hidden) tools.releaseSpace()
      else adapter.importViewport.fit()
    }
    const requests = new Map<string, AbortController>()
    let disposed = false

    const app = createApp(
      defineComponent({
        setup() {
          provideEditor(adapter.editor)
          const sidebars = reactive(managed ? loadSidebarState() : { layers: false, properties: false })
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
          return () =>
            managed
              ? h("div", {
                  class: "editor-shell",
                  "data-layers-collapsed": String(sidebars.layers),
                  "data-properties-collapsed": String(sidebars.properties)
                }, [
                  h(CanvasToolbar, { adapter, chooseTool: tools.chooseTool, sidebars, toggleSidebar }),
                  h(LayersPanel, { adapter, collapsed: sidebars.layers }),
                  h("div", { class: "editor-stage" }, [
                    surface(),
                    h(PrototypeLinks, { adapter }),
                    h(CanvasToolDock, { adapter, chooseTool: tools.chooseTool })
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
      window.removeEventListener("pagehide", dispose)
      window.removeEventListener("webglcontextlost", contextLost, true)
      window.removeEventListener("keydown", keys, true)
      window.removeEventListener("keyup", tools.keyup, true)
      window.removeEventListener("blur", tools.releaseSpace)
      document.removeEventListener("visibilitychange", visibilityChanged)
      tools.releaseSpace()
      for (const controller of requests.values()) controller.abort()
      app.unmount()
      adapter.dispose()
    }

    const stopCommands = bridge?.onCommand(async ({ editorEpoch: epoch, requestId, command }) => {
      if (disposed || epoch !== editorEpoch || requests.has(requestId)) return
      const controller = new AbortController()
      requests.set(requestId, controller)
      let response: CanvasCommandResponse
      try {
        const value = await adapter.execute(command, controller.signal)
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
    window.addEventListener("keydown", keys, true)
    if (managed) {
      window.addEventListener("keyup", tools.keyup, true)
      window.addEventListener("blur", tools.releaseSpace)
      document.addEventListener("visibilitychange", visibilityChanged)
    }
    app.mount("#app")
  } catch (error) {
    themeSubscription?.dispose()
    reportFailure(error)
  }
}

void mount()
