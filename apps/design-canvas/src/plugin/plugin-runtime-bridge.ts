import { FigmaAPI, type FigmaNodeProxy, type FigmaViewportHost } from "@open-pencil/core/figma-api"
import type { SceneNode } from "@open-pencil/scene-graph"
import type { CanvasPluginPermission } from "../../../../src/shared/design-canvas-plugin"
import type { createOpenPencilAdapter } from "../openpencil-adapter"
import { RESERVED_CANVAS_PLUGIN_IDS } from "../../../../src/shared/design-canvas-plugin"
import type { CanvasPluginEventChange, CanvasPluginEventListener } from "./plugin-events"

type Adapter = ReturnType<typeof createOpenPencilAdapter>
export type PluginRequest = { pluginId: string; editorEpoch?: string; incarnation?: number } & {
  requestId: number
  path: string
  method: string
  values: unknown[]
  permissions?: CanvasPluginPermission[]
}

const RELAUNCH_KEY = "__cmb_plugin_relaunch__"
const writeMethods = new Set([
  "setPluginData", "setSharedPluginData", "setPluginRelaunchData", "setRelaunchData", "remove", "appendChild", "insertChild",
  "createRectangle", "createEllipse", "createFrame", "createText", "createVector", "createComponent",
  "createBooleanOperation", "createConnector", "createLine", "createPolygon", "createSection", "createStar",
  "createShapeWithText", "createImage", "group", "ungroup", "clone", "flatten", "union", "subtract",
  "intersect", "exclude", "resize", "resizeWithoutConstraints", "rescale", "setCurrentPageAsync", "setProperty"
])

function asNode(value: unknown): FigmaNodeProxy | null {
  return value && typeof value === "object" && "id" in value ? value as FigmaNodeProxy : null
}

function nodeHandle(value: unknown, incarnation = 0): { __nodeHandle: string; __nodeIncarnation: number; id: string; type?: string; name?: string } | unknown {
  const node = asNode(value)
  return node ? { __nodeHandle: node.id, __nodeIncarnation: incarnation, id: node.id, type: node.type, name: node.name } : value
}

function sceneNode(graph: Adapter["editor"]["graph"], id: string): SceneNode {
  const node = graph.getNode(id)
  if (!node) throw new Error("STALE_HANDLE")
  return node
}

export class CanvasPluginRuntimeBridge {
  private readonly listeners = new Set<CanvasPluginEventListener>()
  private incarnation = 0
  private revision = 0

  constructor(private readonly adapter: Adapter, private readonly editorEpoch: string) {}

  onEvent(listener: CanvasPluginEventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  setIncarnation(value: number): void { this.incarnation = value }

  runPluginTurn<T>(pluginId: string, permissions: readonly CanvasPluginPermission[], turn: () => T): T {
    this.assertTurnAccess(permissions)
    return this.runRecordedPluginTurn(pluginId, turn)
  }

  /**
   * Callback turns may only read the document, or they may write several times.  Do not reject
   * the turn up front when the canvas is read-only or busy.  Individual writes still go through
   * assertAccess, while recordEdit keeps every successful write in this callback atomic.
   */
  runPluginCallbackTurn<T>(pluginId: string, turn: () => T): T {
    return this.runRecordedPluginTurn(pluginId, turn)
  }

  private runRecordedPluginTurn<T>(pluginId: string, turn: () => T): T {
    this.transactionDepth++
    try {
      return this.adapter.editor.recordEdit({ label: `插件 ${pluginId}`, ownStep: true, restoresSelection: true }, turn)
    } finally {
      this.transactionDepth--
      this.adapter.editor.requestRender()
    }
  }

  dispatch(event: CanvasPluginEventChange): void {
    for (const listener of this.listeners) listener(event)
  }

  async execute(request: PluginRequest): Promise<unknown> {
    return await this.executeSync(request)
  }

  executeSync(request: PluginRequest): unknown {
    if (request.editorEpoch !== this.editorEpoch || request.incarnation !== this.incarnation) throw new Error("STALE_HANDLE")
    const permissions = new Set(request.permissions ?? [])
    const method = request.method
    this.currentRequestPath = request.path
    this.currentRequestProperty = method === "getProperty" || method === "setProperty" ? String(request.values?.[0] ?? "") : ""
    this.assertAccess(method, permissions)

    const figma = new FigmaAPI(this.adapter.editor.graph, {
      viewport: this.viewportHost(),
      renderer: () => this.adapter.editor.renderer ?? null
    })
    const currentPage = figma.getNodeById(this.adapter.editor.state.currentPageId)
    if (currentPage) figma.currentPage = currentPage
    const values = request.values ?? []
    const target = this.resolveTarget(figma, request.path)
    if (!target) throw new Error("STALE_HANDLE")
    const args = values.map((value) => this.decodeArg(value, figma))
    const invoke = () => {
      if (method === "getProperty") {
        const property = String(args[0] ?? "")
        if (!property || !target || typeof target !== "object") throw new Error("INVALID_MESSAGE")
        if (property === "selection" && this.isPagePath(request.path)) {
          return [...this.adapter.editor.state.selectedIds].map((id) => this.encodeResult(figma.getNodeById(id)))
        }
        return this.encodeResult(Reflect.get(target as object, property))
      }
      if (method === "setProperty") {
        const property = String(args[0] ?? "")
        if (!property || !target || typeof target !== "object") throw new Error("INVALID_MESSAGE")
        if (property === "selection" && this.isPagePath(request.path)) {
          const selection = Array.isArray(args[1]) ? args[1].flatMap((item) => {
            const node = asNode(item)
            return node ? [node.id] : []
          }) : []
          this.adapter.editor.select(selection)
          return null
        }
        Reflect.set(target as object, property, args[1])
        return null
      }
      if (request.path.startsWith("node:") && (method === "setPluginData" || method === "getPluginData" || method === "getPluginDataKeys" || method === "setSharedPluginData" || method === "getSharedPluginData" || method === "getSharedPluginDataKeys" || method === "setPluginRelaunchData" || method === "setRelaunchData" || method === "getPluginRelaunchData" || method === "getRelaunchData")) {
        return this.pluginData(request.pluginId, request.path.slice(5), method, args)
      }
      const fn = (target as unknown as Record<string, unknown>)[method]
      if (typeof fn !== "function") return this.encodeResult(fn)
      return this.encodeResult(fn.apply(target, args))
    }
    const result = writeMethods.has(method) && this.transactionDepth === 0
      ? this.adapter.editor.recordEdit({ label: `插件 ${request.pluginId}`, ownStep: true, restoresSelection: true }, invoke)
      : invoke()
    if (writeMethods.has(method)) this.revision++
    if (result instanceof Promise) return result.then((value) => this.encodeResult(value))
    return result === undefined ? null : result
  }

  private transactionDepth = 0

  private assertTurnAccess(permissions: readonly CanvasPluginPermission[]): void {
    if (!permissions.includes("document:write")) throw new Error("PERMISSION_DENIED")
    if (this.adapter.ui.readOnly) throw new Error("READ_ONLY")
    if (this.adapter.ui.saving || this.adapter.ui.replacing || this.adapter.editor.state.editingTextId || this.adapter.editor.state.transforming) throw new Error("BUSY")
  }

  private assertAccess(method: string, permissions: Set<CanvasPluginPermission>): void {
    const selectionWrite = method === "setProperty" && this.currentRequestProperty === "selection"
    const viewportWrite = this.currentRequestPath === "figma.viewport" && (method === "setProperty" || writeMethods.has(method))
    if (writeMethods.has(method) && !selectionWrite && !viewportWrite && !permissions.has("document:write")) throw new Error("PERMISSION_DENIED")
    if (["getNodeById", "getNodeByIdAsync", "getProperty", "getPluginData", "getPluginDataKeys", "getSharedPluginData", "getSharedPluginDataKeys", "getPluginRelaunchData", "getRelaunchData", "findAll", "findOne"].includes(method) && !permissions.has("document:read")) throw new Error("PERMISSION_DENIED")
    if (method === "getProperty" && this.currentRequestProperty === "selection" && !permissions.has("selection:read")) throw new Error("PERMISSION_DENIED")
    if (selectionWrite && !permissions.has("selection:write")) throw new Error("PERMISSION_DENIED")
    if (this.currentRequestPath === "figma.viewport" && !permissions.has(viewportWrite ? "viewport:write" : "viewport:read")) throw new Error("PERMISSION_DENIED")
    if (this.adapter.ui.readOnly && writeMethods.has(method) && !selectionWrite) throw new Error("READ_ONLY")
    if ((this.adapter.ui.saving || this.adapter.ui.replacing || this.adapter.editor.state.editingTextId || this.adapter.editor.state.transforming) && writeMethods.has(method) && !selectionWrite) throw new Error("BUSY")
  }

  private currentRequestPath = ""
  private currentRequestProperty = ""

  private resolveTarget(figma: FigmaAPI, requestPath: string): unknown {
    if (requestPath === "figma") return figma
    if (requestPath === "figma.currentPage") return figma.currentPage
    if (requestPath === "figma.root") return figma.root
    if (requestPath === "figma.viewport") return figma.viewport
    if (requestPath.startsWith("node:")) return figma.getNodeById(requestPath.slice(5))
    return figma
  }

  private viewportHost(): FigmaViewportHost {
    return {
      get: () => {
        const size = this.adapter.editor.getViewportSize()
        const zoom = this.adapter.editor.state.zoom || 1
        return {
          center: {
            x: (size.width / 2 - this.adapter.editor.state.panX) / zoom,
            y: (size.height / 2 - this.adapter.editor.state.panY) / zoom
          },
          zoom,
          bounds: {
            x: -this.adapter.editor.state.panX / zoom,
            y: -this.adapter.editor.state.panY / zoom,
            width: size.width / zoom,
            height: size.height / zoom
          }
        }
      },
      set: (_pageId, center, zoom) => {
        const size = this.adapter.editor.getViewportSize()
        this.adapter.editor.state.zoom = zoom
        this.adapter.editor.state.panX = size.width / 2 - center.x * zoom
        this.adapter.editor.state.panY = size.height / 2 - center.y * zoom
        this.adapter.editor.requestRepaint()
      },
      fit: (_pageId, bounds) => {
        const size = this.adapter.editor.getViewportSize()
        const zoom = Math.min(1, Math.max(0.01, Math.min(size.width / Math.max(1, bounds.width), size.height / Math.max(1, bounds.height))))
        this.adapter.editor.state.zoom = zoom
        this.adapter.editor.state.panX = size.width / 2 - (bounds.x + bounds.width / 2) * zoom
        this.adapter.editor.state.panY = size.height / 2 - (bounds.y + bounds.height / 2) * zoom
        this.adapter.editor.requestRepaint()
      }
    }
  }

  private isPagePath(requestPath: string): boolean {
    return requestPath === "figma.currentPage" || (requestPath.startsWith("node:") && this.adapter.editor.graph.getNode(requestPath.slice(5))?.type === "CANVAS")
  }

  private encodeResult(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => this.encodeResult(item))
    if (value && typeof value === "object") {
      const node = asNode(value)
      if (node) return nodeHandle(node, this.incarnation)
      return value
    }
    return value
  }

  private decodeArg(value: unknown, figma: FigmaAPI): unknown {
    if (value && typeof value === "object" && typeof (value as { __nodeHandle?: unknown }).__nodeHandle === "string") {
      const id = (value as { __nodeHandle: string }).__nodeHandle
      const handleIncarnation = (value as { __nodeIncarnation?: unknown }).__nodeIncarnation
      if (handleIncarnation !== undefined && handleIncarnation !== this.incarnation) throw new Error("STALE_HANDLE")
      const node = figma.getNodeById(id)
      if (!node) throw new Error("STALE_HANDLE")
      return node
    }
    if (Array.isArray(value)) return value.map((item) => this.decodeArg(item, figma))
    return value
  }

  private pluginData(pluginId: string, nodeId: string, method: string, args: unknown[]): unknown {
    const node = sceneNode(this.adapter.editor.graph, nodeId)
    const entries = node.pluginData ?? []
    if (method === "getPluginData") return entries.find((entry) => entry.pluginId === pluginId && entry.key === String(args[0] ?? ""))?.value ?? ""
    if (method === "getPluginDataKeys") return entries.filter((entry) => entry.pluginId === pluginId).map((entry) => entry.key)
    if (method === "getSharedPluginData") return entries.find((entry) => entry.pluginId === String(args[0] ?? "") && entry.key === String(args[1] ?? ""))?.value ?? ""
    if (method === "getSharedPluginDataKeys") return entries.filter((entry) => entry.pluginId === String(args[0] ?? "")).map((entry) => entry.key)
    if (method === "setPluginRelaunchData" || method === "setRelaunchData") return this.writePluginData(node, pluginId, RELAUNCH_KEY, String(args[0] ?? ""))
    if (method === "getPluginRelaunchData" || method === "getRelaunchData") return entries.find((entry) => entry.pluginId === pluginId && entry.key === RELAUNCH_KEY)?.value ?? ""
    const namespace = method === "setSharedPluginData" ? String(args[0] ?? "") : pluginId
    const key = method === "setSharedPluginData" ? String(args[1] ?? "") : String(args[0] ?? "")
    const value = method === "setSharedPluginData" ? String(args[2] ?? "") : String(args[1] ?? "")
    if (RESERVED_CANVAS_PLUGIN_IDS.has(namespace) || namespace !== pluginId) throw new Error("RESERVED_PLUGIN_ID")
    return this.writePluginData(node, namespace, key, value)
  }

  private writePluginData(node: SceneNode, pluginId: string, key: string, value: string): null {
    const next = (node.pluginData ?? []).filter((entry) => !(entry.pluginId === pluginId && entry.key === key))
    if (value !== "") next.push({ pluginId, key, value })
    this.adapter.editor.graph.updateNode(node.id, { pluginData: next })
    return null
  }
}

