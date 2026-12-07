import "@open-pencil/core/runtime-assets/install"
import { provideEditor } from "@open-pencil/vue"
import { CanvasRoot, CanvasSurface } from "@open-pencil/vue/canvas"
import { createApp, defineComponent, h } from "vue"
import type {
  CanvasCommandResponse,
  DesignCanvasBridge
} from "../../../src/shared/design-canvas-poc"
import { createOpenPencilAdapter, prepareCanvasEngine } from "./openpencil-adapter"
import enginePackage from "../node_modules/@open-pencil/core/package.json"
import { CanvasToolbar } from "./components/CanvasToolbar"
import { LayersPanel } from "./components/LayersPanel"
import { PropertiesPanel } from "./components/PropertiesPanel"
import { installHostFonts } from "./offline-fonts"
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
    const loadedFonts = await prepareCanvasEngine()
    if (managed) installHostFonts(managed, editorEpoch)
    const adapter = createOpenPencilAdapter(
      managed ? (change) => managed.change({ ...change, editorEpoch }) : undefined
    )
    const contextLost = (event: Event) => {
      event.preventDefault()
      managed && managed.change({ type: "context-lost", editorEpoch })
    }
    const keys = (event: KeyboardEvent) => {
      if (!managed) return
      if (
        !(
          event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement
        ) &&
        !adapter.editor.state.editingTextId &&
        (event.metaKey || event.ctrlKey) &&
        ["z", "y"].includes(event.key.toLowerCase())
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        adapter.history(event.shiftKey || event.key.toLowerCase() === "y" ? "redo" : "undo")
      } else if ((adapter.ui.saving || adapter.ui.readOnly) && event.key !== "Tab") {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    }
    const requests = new Map<string, AbortController>()
    let disposed = false

    const app = createApp(
      defineComponent({
        setup() {
          provideEditor(adapter.editor)
          const surface = () =>
            h(
              CanvasRoot,
              {
                onReady: () =>
                  bridge?.ready({
                    editorEpoch,
                    engineVersion: enginePackage.version,
                    canvasKitLoaded: true,
                    loadedFonts
                  }),
                onFailed: (error: unknown) => {
                  dispose()
                  reportFailure(error)
                }
              },
              {
                default: () =>
                  h(CanvasSurface, { class: "design-canvas", "aria-label": "设计画布" })
              }
            )
          return () =>
            managed
              ? h("div", { class: "editor-shell" }, [
                  h(CanvasToolbar, { adapter }),
                  h(LayersPanel, { adapter }),
                  h("div", { class: "editor-stage", inert: adapter.ui.saving }, [surface()]),
                  h("div", { inert: adapter.ui.readOnly, style: "display: contents" }, [h(PropertiesPanel, { adapter })])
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
      window.removeEventListener("pagehide", dispose)
      window.removeEventListener("webglcontextlost", contextLost, true)
      window.removeEventListener("keydown", keys, true)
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
    app.mount("#app")
  } catch (error) {
    reportFailure(error)
  }
}

void mount()
