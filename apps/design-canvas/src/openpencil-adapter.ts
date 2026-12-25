import { captureCanvasTarget, inspectCanvas } from "./agent-inspection"
import { checkCanvasImagePixels } from "../../../src/shared/design-canvas-image"
import { createDefaultEditorState, createDocumentGraph, createEditor } from "@open-pencil/core"
import { PAGE_DEFAULT_BACKGROUNDS } from "@open-pencil/core/constants"
import { getPageBackgrounds, setPageBackgrounds } from "@open-pencil/core/figma-api"
import { worldRectToScreen } from "@open-pencil/core/geometry"
import { createSVGNodes } from "@open-pencil/core/io/formats/svg"
import { exportFigFile, parseFigFile } from "@open-pencil/core/io/formats/fig"
import { headlessRenderNodes, headlessRenderThumbnail } from "@open-pencil/core/io/formats/raster"
import type { SceneGraph, SceneNode } from "@open-pencil/scene-graph"
import { getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"
import { instanceOverrideFields, recordInstanceOverride } from "@open-pencil/scene-graph/instances"
import { reactive, watch } from "vue"
import { CANVAS_LAYOUT_MODES, CANVAS_MAX_GRID_TRACKS, isCanvasGridTrack, isCanvasLayoutContainer } from "../../../src/shared/design-canvas"
import { isCanvasGradientType, parseCanvasPaint } from "../../../src/shared/design-canvas-paint"
import { prototypePlugin } from "../../../src/shared/design-canvas-split"
import { fontFamilyKey } from "../../../src/shared/design-canvas-fonts"
import {
  canvasBatchFingerprint,
  isCanvasBatchSizeAllowed,
  DESIGN_CANVAS_PROTOCOL,
  type CanvasBatchRequest,
  type CanvasBatchResult,
  type CanvasCommand,
  type CanvasCommandValue,
  type CanvasEditorChange,
  type CanvasImportFocus,
  type CanvasShadow,
  type CanvasVariableType,
  type CanvasOperation,
  type CanvasState
} from "../../../src/shared/design-canvas-poc"
import { anchorPageGradient } from "./engine-extensions/page-gradient"
import { exportSceneBundle, loadSceneJson } from "./scene-json"
import { collectOfflineFontUses, diagnoseFonts, inspectOfflineFonts, loadOfflineFace } from "./offline-fonts"
import { createFontNotice } from "./font-notice"
import { createImportViewport, firstImportPage } from "./import-viewport"
import { canvasRgbHex, readableCanvasColor } from "../../../src/shared/design-canvas-theme"
import type { CanvasPresentationTheme } from "./theme"
export { prepareOfflineFonts as prepareCanvasEngine } from "./offline-fonts"

const MAX_FIG_BYTES = 32 * 1024 * 1024

function solid(value: unknown) {
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error("无效颜色")
  return {
    r: parseInt(value.slice(1, 3), 16) / 255,
    g: parseInt(value.slice(3, 5), 16) / 255,
    b: parseInt(value.slice(5, 7), 16) / 255,
    a: 1
  }
}

function shadow(input: CanvasShadow) {
  if (
    !input ||
    ![input.x, input.y, input.blur].every((v) => Number.isFinite(v) && Math.abs(v) <= 1000) ||
    input.blur < 0 ||
    (input.kind !== undefined && input.kind !== "DROP_SHADOW" && input.kind !== "INNER_SHADOW")
  )
    throw new Error("无效阴影")
  return {
    type: input.kind ?? "DROP_SHADOW",
    color: solid(input.color),
    offset: { x: input.x, y: input.y },
    radius: input.blur,
    spread: 0,
    visible: true
  }
}

function variableValue(type: CanvasVariableType, input: unknown) {
  if (type === "COLOR") return solid(input)
  if (type === "FLOAT" && typeof input === "number" && Number.isFinite(input)) return input
  if (type === "BOOLEAN" && typeof input === "boolean") return input
  if (type === "STRING" && typeof input === "string" && input.length <= 4096) return input
  throw new Error("无效的变量值")
}

function variableName(value: string) {
  if (typeof value !== "string" || !value.trim() || value.length > 256)
    throw new Error("无效的变量名称")
  return value.trim()
}

function validatedProperties(input: unknown, nodeType: SceneNode["type"], current?: SceneNode): Partial<SceneNode> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Expected a node properties object")
  }
  const properties: Record<string, unknown> = Object.create(null)
  const layoutContainer = isCanvasLayoutContainer(nodeType)
  for (const [key, value] of Object.entries(input)) {
    let valid: boolean
    switch (key) {
      case "name":
      case "text":
        valid =
          (key === "name" || nodeType === "TEXT") &&
          typeof value === "string" &&
          value.length <= 4_096
        break
      case "x":
      case "y":
        valid = typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 100_000
        break
      case "width":
      case "height":
      case "cornerRadius":
      case "fontSize":
      case "itemSpacing":
        valid =
          typeof value === "number" &&
          Number.isFinite(value) &&
          value >= (key === "cornerRadius" || key === "itemSpacing" ? 0 : 1) &&
          value <= 16_384 &&
          (key !== "fontSize" || nodeType === "TEXT") &&
          (key !== "itemSpacing" || layoutContainer)
        break
      case "opacity":
        valid = typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
        break
      case "visible":
      case "locked":
        valid = typeof value === "boolean"
        break
      case "paddingLeft":
      case "paddingRight":
      case "paddingTop":
      case "paddingBottom":
      case "gridRowGap":
      case "gridColumnGap":
        valid = layoutContainer && typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 16_384
        break
      case "strokeWeight":
        valid = typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 16_384
        break
      case "fontWeight":
        valid =
          nodeType === "TEXT" &&
          typeof value === "number" &&
          Number.isFinite(value) &&
          value >= 100 &&
          value <= 900
        break
      case "textAlignHorizontal":
        valid =
          nodeType === "TEXT" &&
          typeof value === "string" &&
          ["LEFT", "CENTER", "RIGHT", "JUSTIFIED"].includes(value)
        break
      case "fill":
      case "stroke": {
        const paint = { type: "SOLID", color: solid(value), opacity: 1, visible: true }
        if (key === "fill") properties.fills = [paint]
        else properties.strokes = [{ ...paint, weight: 1, align: "INSIDE" }]
        continue
      }
      case "shadow":
        properties.effects = [shadow(value as CanvasShadow)]
        continue
      case "fills":
      case "strokes":
      case "effects":
        if (!Array.isArray(value) || value.length > 16) throw new Error("无效的图层样式列表")
        properties[key] =
          key === "effects"
            ? value.map(shadow)
            : value.map(item => key === "fills" ? parseCanvasPaint(item) : parseCanvasPaint(item, true))
        continue
      case "layoutMode":
        if (!layoutContainer || !CANVAS_LAYOUT_MODES.some((mode) => mode === value))
          throw new Error(`Invalid property ${key} for ${nodeType}`)
        properties.layoutMode = value === "WRAP" ? "HORIZONTAL" : value === "VERTICAL_WRAP" ? "VERTICAL" : value
        properties.layoutWrap = value === "WRAP" || value === "VERTICAL_WRAP" ? "WRAP" : "NO_WRAP"
        continue
      case "gridTemplateRows":
      case "gridTemplateColumns":
        valid = layoutContainer && Array.isArray(value) && value.length >= 1 &&
          value.length <= CANVAS_MAX_GRID_TRACKS && value.every(isCanvasGridTrack)
        break
      case "fontFamily":
        valid =
          nodeType === "TEXT" &&
          typeof value === "string" &&
          value.length > 0 &&
          value.length <= 256
        break
      default:
        valid = false
    }
    if (!valid) throw new Error(`Invalid property ${key} for ${nodeType}`)
    properties[key] = value
  }
  if (properties.layoutMode === "GRID") {
    const count = current?.childIds.length ?? 0
    const columns = Math.min(CANVAS_MAX_GRID_TRACKS, Math.max(2, Math.ceil(Math.sqrt(count))))
    const defaultTracks = (size: number) =>
      Array.from({ length: size }, () => ({ sizing: "FR", value: 1 }))
    if (!properties.gridTemplateColumns && !current?.gridTemplateColumns?.length)
      properties.gridTemplateColumns = defaultTracks(columns)
    if (!properties.gridTemplateRows && !current?.gridTemplateRows?.length)
      properties.gridTemplateRows = defaultTracks(Math.min(CANVAS_MAX_GRID_TRACKS, Math.max(1, Math.ceil(count / columns))))
  }
  return properties
}

function applyOperation(
  graph: SceneGraph,
  bindings: Map<string, string>,
  operation: CanvasOperation,
  storeImage: (bytes: Uint8Array) => string
): void {
  const resolveId = (id: string) => {
    if (typeof id !== "string" || id.length > 256) throw new Error("Invalid node reference")
    return id.startsWith("$") ? (bindings.get(id.slice(1)) ?? "") : id
  }
  const resolve = (id: string) => {
    const node = graph.getNode(resolveId(id))
    if (!node) throw new Error(`Unknown node or parent: ${id}`)
    return node
  }

  const editable = (id: string, unlock = false) => {
    const node = resolve(id)
    if (node.id === graph.rootId || node.type === "CANVAS" || (node.locked && !unlock))
      throw new Error("不能编辑锁定图层或页面")
    return node
  }
  const collection = (id: string) => {
    const found = graph.variableCollections.get(resolveId(id))
    if (!found) throw new Error("找不到变量集合")
    return found
  }
  const variable = (id: string) => {
    const found = graph.variables.get(resolveId(id))
    if (!found) throw new Error("找不到变量")
    return found
  }
  const mode = (collectionId: string, id: string) => {
    const found = collection(collectionId).modes.find((entry) => entry.modeId === resolveId(id))
    if (!found) throw new Error("变量模式不属于当前集合")
    return found
  }

  const container = (id: string) => {
    const parent = resolve(id)
    if (parent.id === graph.rootId || parent.locked || !graph.isContainer(parent.id))
      throw new Error("Invalid parent")
    return parent
  }
  const bind = (binding: string | undefined, id: string) => {
    if (binding === undefined) return
    if (
      typeof binding !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(binding) ||
      bindings.has(binding)
    )
      throw new Error("Invalid or duplicate binding")
    bindings.set(binding, id)
  }

  switch (operation.type) {
    case "create_frame":
    case "create_shape":
    case "create_text": {
      const parent = container(operation.parentId)
      const type =
        operation.type === "create_frame"
          ? "FRAME"
          : operation.type === "create_text"
            ? "TEXT"
            : operation.shape
      if (
        !["FRAME", "TEXT", "RECTANGLE", "ELLIPSE", "LINE"].includes(type) ||
        (operation.type === "create_shape" && type !== "RECTANGLE" && type !== "ELLIPSE")
      ) {
        throw new Error("Invalid node type")
      }
      const properties = validatedProperties(operation.properties ?? {}, type)
      if (type === "TEXT" && typeof properties.text !== "string") throw new Error("Missing text")
      const defaults: Partial<SceneNode> =
        type === "TEXT"
          ? {
              width: 260,
              height: 38,
              fontSize: 24,
              fontFamily: "Noto Sans SC",
              fills: [
                {
                  type: "SOLID",
                  color: { r: 0.08, g: 0.12, b: 0.2, a: 1 },
                  opacity: 1,
                  visible: true
                }
              ]
            }
          : { width: 320, height: 180 }
      const node = graph.createNode(type, parent.id, { ...defaults, ...properties })
      bind(operation.binding, node.id)
      break
    }
    case "create_vector": {
      const parent = container(operation.parentId)
      if (
        typeof operation.svg !== "string" ||
        operation.svg.length > 256_000 ||
        /<!DOCTYPE|<script|<foreignObject|on\w+\s*=|(?:xlink:)?href\s*=\s*["'](?!#)|url\(\s*(?!#)/i.test(
          operation.svg
        )
      )
        throw new Error("SVG 包含外部或不支持的内容")
      const node = createSVGNodes(graph, parent.id, operation.svg)
      if (!node) throw new Error("SVG 未生成矢量图层")
      if (operation.properties)
        graph.updateNode(node.id, validatedProperties(operation.properties, node.type))
      bind(operation.binding, node.id)
      break
    }
    case "move_node": {
      const node = editable(operation.nodeId)
      const parent = container(operation.parentId)
      for (
        let current: SceneNode | undefined = parent;
        current;
        current = current.parentId ? graph.getNode(current.parentId) : undefined
      ) {
        if (current.id === node.id) throw new Error("移动会造成层级循环")
      }
      if (
        operation.index !== undefined &&
        (!Number.isSafeInteger(operation.index) ||
          operation.index < 0 ||
          operation.index > parent.childIds.length)
      )
        throw new Error("无效的图层位置")
      graph.reparentNode(node.id, parent.id)
      if (operation.index !== undefined) graph.insertChildAt(node.id, parent.id, operation.index)
      break
    }
    case "duplicate_node": {
      const node = editable(operation.nodeId)
      const parent = container(operation.parentId ?? node.parentId ?? "")
      let current: SceneNode | undefined = parent
      while (current) {
        if (current.id === node.id) throw new Error("不能复制到自身子树")
        current = current.parentId ? graph.getNode(current.parentId) : undefined
      }
      const copy = graph.cloneTree(node.id, parent.id)
      if (!copy) throw new Error("无法复制图层")
      bind(operation.binding, copy.id)
      break
    }
    case "create_variable_collection":
      bind(operation.binding, graph.createCollection(variableName(operation.name)).id)
      break
    case "create_variable_mode": {
      const id = graph.createMode(
        collection(operation.collectionId).id,
        variableName(operation.name)
      )
      if (!id) throw new Error("未能创建变量模式")
      bind(operation.binding, id)
      break
    }
    case "create_variable": {
      const { name, variableType, value, collectionId } = operation
      const created = graph.createVariable(
        variableName(name),
        variableType,
        collection(collectionId).id,
        variableValue(variableType, value)
      )
      bind(operation.binding, created.id)
      break
    }
    case "set_variable": {
      const target = variable(operation.variableId)
      const modeId = mode(target.collectionId, operation.modeId).modeId
      const value = variableValue(target.type, operation.value)
      graph.willChangeVariable(target.id)
      target.valuesByMode = { ...target.valuesByMode, [modeId]: value }
      break
    }
    case "apply_variable_mode": {
      const node = resolve(operation.nodeId)
      if (node.locked) throw new Error("不能编辑锁定图层")
      const id = collection(operation.collectionId).id
      graph.updateNode(node.id, {
        variableModes: { ...node.variableModes, [id]: mode(id, operation.modeId).modeId }
      })
      break
    }
    case "bind_variable": {
      const node = editable(operation.nodeId)
      const target = variable(operation.variableId)
      const numeric = [
        "width",
        "height",
        "x",
        "y",
        "opacity",
        "fontSize",
        "cornerRadius",
        "itemSpacing",
        "paddingTop",
        "paddingBottom",
        "paddingLeft",
        "paddingRight",
        "strokeWeight"
      ]
      const required = numeric.includes(operation.field)
        ? "FLOAT"
        : /^(fill|stroke)s?\.\d+\.color$/.test(operation.field)
          ? "COLOR"
          : operation.field === "visible"
            ? "BOOLEAN"
            : operation.field === "text"
              ? "STRING"
              : null
      if (!required || target.type !== required) throw new Error("变量和目标属性不兼容")
      graph.bindVariable(node.id, operation.field, target.id)
      break
    }
    case "set_prototype_link": {
      const source = editable(operation.nodeId)
      if (!source.parentId) throw new Error("原型触发器必须位于页面内")
      const sourcePage = graph.pageOf(source.id)
      if (!sourcePage) throw new Error("原型触发器页面无效")
      const targetId = operation.targetNodeId === null ? null : resolveId(operation.targetNodeId)
      if (targetId !== null) {
        const target = graph.getNode(targetId)
        if (!target || !target.visible || target.type !== "FRAME" || graph.pageOf(target.id) !== sourcePage)
          throw new Error("原型目标必须是当前页面中可见的 FRAME")
        if (target.id === source.id) throw new Error("原型链接不能指向自身")
      }
      const next = (source.pluginData ?? []).filter(
        (entry) => !(entry.pluginId === prototypePlugin && entry.key === "target")
      )
      if (targetId) next.push({ pluginId: prototypePlugin, key: "target", value: targetId })
      graph.updateNode(source.id, { pluginData: next })
      break
    }
    case "image_fill": {
      const node = editable(operation.nodeId)
      const bytes = operation.bytes
      if (!(bytes instanceof Uint8Array) || bytes.length < 12 || bytes.length > 4 * 1024 * 1024)
        throw new Error("无效图片")
      checkCanvasImagePixels(bytes)
      if (operation.fillIndex !== undefined) {
        const index = operation.fillIndex
        const fill = Number.isSafeInteger(index) ? node.fills[index] : undefined
        if (fill?.type !== "IMAGE") throw new Error("选中的图片填充已变更")
        const imageHash = storeImage(bytes)
        graph.updateNode(node.id, {
          fills: node.fills.map((item, i) => i === index ? { ...fill, imageHash } : item)
        })
      } else {
        const imageHash = storeImage(bytes)
        graph.updateNode(node.id, { fills: [{
          type: "IMAGE", color: { r: 1, g: 1, b: 1, a: 1 }, imageHash,
          imageScaleMode: "FILL", opacity: 1, visible: true
        }] })
      }
      break
    }
    case "update_paint": {
      const { target, index, runIndex, paint } = operation
      if (target !== "fills" && target !== "strokes" && target !== "page_background" && target !== "style_run_fills")
        throw new Error("无效的绘制目标")
      const node = target === "page_background" ? resolve(operation.nodeId) : editable(operation.nodeId)
      if (graph.closest(node.id, layer => layer.locked)) throw new Error("不能编辑锁定图层")
      const update = <T>(existing: readonly T[], value: T | null) => {
        if (!Number.isSafeInteger(index) || index < 0 || index > existing.length ||
          (index === existing.length && (value === null || existing.length >= 64)))
          throw new Error("绘制索引已变更或超出限制")
        const next = [...existing]
        if (value === null) next.splice(index, 1)
        else next.splice(index, index === next.length ? 0 : 1, value)
        return next
      }
      if (target !== "style_run_fills" && runIndex !== undefined) throw new Error("无效的文本样式段")
      if (target === "page_background") {
        if (node.type !== "CANVAS") throw new Error("请选择页面")
        const backgrounds = update(getPageBackgrounds(node), paint === null ? null : parseCanvasPaint(paint))
        if (backgrounds.some(fill => isCanvasGradientType(fill.type))) anchorPageGradient(graph, node)
        setPageBackgrounds(graph, graph.getNode(node.id)!, backgrounds)
        break
      }
      let patch: Partial<SceneNode>
      if (target === "style_run_fills") {
        const run = node.type === "TEXT" && Number.isSafeInteger(runIndex) ? node.styleRuns[runIndex!] : undefined
        if (!run) throw new Error("文本样式段已变更")
        const fills = update(run.style.fills ?? [], paint === null ? null : parseCanvasPaint(paint))
        patch = { styleRuns: node.styleRuns.map((item, i) => i === runIndex
          ? { ...item, style: { ...item.style, fills: fills.length ? fills : undefined } }
          : item) }
      } else if (target === "strokes") {
        patch = { strokes: update(node.strokes, paint === null ? null : parseCanvasPaint(paint, true)) }
      } else {
        patch = { fills: update(node.fills, paint === null ? null : parseCanvasPaint(paint)) }
      }
      const overridden = instanceOverrideFields(node, patch)
      graph.updateNode(node.id, patch)
      recordInstanceOverride(graph, node.id, overridden)
      break
    }
    case "update_node":
    case "delete_node": {
      const node = editable(
        operation.nodeId,
        operation.type === "update_node" &&
          Object.keys(operation.properties ?? {}).length === 1 &&
          typeof operation.properties.locked === "boolean"
      )
      if (operation.type === "delete_node") graph.deleteNode(node.id)
      else {
        const properties = validatedProperties(operation.properties, node.type, node)
        if (properties.cornerRadius !== undefined) properties.independentCorners = false
        if (properties.strokeWeight !== undefined)
          properties.strokes = (properties.strokes ?? node.strokes).map((stroke) => ({
            ...stroke,
            weight: properties.strokeWeight!
          }))
        const overridden = instanceOverrideFields(node, properties)
        graph.updateNode(node.id, properties)
        recordInstanceOverride(graph, node.id, overridden)
      }
      break
    }
    default:
      throw new Error("Unknown batch operation")
  }
}

export function createOpenPencilAdapter(notify?: (change: CanvasEditorChange) => void) {
  const graph = createDocumentGraph("design", "light")
  const editor = createEditor({
    graph,
    loadFont: loadOfflineFace,
    state: reactive(createDefaultEditorState(graph.getPages()[0].id))
  })
  const importViewport = createImportViewport(editor)
  let presentation: CanvasPresentationTheme | undefined
  let pagePaint: {
    fields: SceneNode["source"]["fig"]["rawNodeFields"]
    color: ReturnType<typeof solid> | undefined
  } | undefined
  let selection: { surface: string; theme: CanvasPresentationTheme; color: ReturnType<typeof solid>; foreground: ReturnType<typeof solid> } | undefined

  function getRenderState() {
    const state = editor.state
    if (!presentation) return state
    const { properties, theme } = presentation
    const page = editor.graph.getNode(state.currentPageId)
    const fields = page?.source.fig.rawNodeFields
    if (!page || !fields) pagePaint = undefined
    else if (pagePaint?.fields !== fields) {
      const paint = getPageBackgrounds(page).find((fill) => fill.visible && fill.type === "SOLID")
      pagePaint = {
        fields,
        color: paint && { ...paint.color, a: paint.color.a * paint.opacity }
      }
    }
    const pageColor = pagePaint?.color ?? PAGE_DEFAULT_BACKGROUNDS.light
    const surface = canvasRgbHex([pageColor.r * 255, pageColor.g * 255, pageColor.b * 255])
    if (selection?.surface !== surface || selection.theme !== presentation) {
      const accent = readableCanvasColor(theme.tokens.primary, surface, 3)
      selection = {
        surface, theme: presentation, color: solid(accent),
        foreground: solid(readableCanvasColor(theme.tokens.primaryForeground, accent))
      }
    }
    return {
      ...state,
      pageColor,
      selectionTheme: { color: selection.color, foreground: selection.foreground },
      rulerTheme: {
        background: solid(properties["--design-ui-toolbar"]),
        tick: solid(properties["--design-ui-ring"]),
        text: solid(properties["--design-ui-toolbar-text"])
      }
    }
  }
  const receipts = new Map<string, { fingerprint: string; result: CanvasBatchResult }>()
  let revision = 0
  let remote = false
  let dirty = false
  let domInsertLocked = false
  let animation = 0
  const ui = reactive({
    readOnly: false, saving: false, canUndo: false, canRedo: false, version: 0,
    documentVersion: 0, replacing: false, message: "", fontNotice: [] as string[]
  })
  const fontNotice = createFontNotice(notify ? {
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value)
  } : undefined)
  let documentId: string | undefined
  let fontTimer: ReturnType<typeof setTimeout> | undefined
  let fontGeneration = 0
  let fontSignature: string | undefined
  let fontRetries = 0
  let fontCheckRunning = false
  let fontCheckQueued = false
  let disposed = false
  let textIds = new Set<string>()
  let unresolvedFonts = new Set<string>()
  const editing = () => editor.isInteractiveEditing() || !!editor.state.editingTextId
  const scene = () => exportSceneBundle(editor.graph, editor.state.currentPageId, revision)

  const isLayerLocked = (id: string) => Boolean(editor.graph.closest(id, (layer) => layer.locked))
  const isPageLayer = (id: string, pageId = editor.state.currentPageId) =>
    id !== pageId && editor.graph.pageOf(id) === pageId

  function revealLayer(node: SceneNode) {
    const bounds = getAxisAlignedWorldBounds(node, editor.graph)
    if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return
    const { width, height } = editor.getViewportSize()
    const chrome = editor.getViewportChrome()
    const left = chrome.left
    const top = chrome.top
    const right = width - chrome.right
    const bottom = height - chrome.bottom
    const usableWidth = right - left
    const usableHeight = bottom - top
    if (usableWidth <= 0 || usableHeight <= 0) return

    const screen = worldRectToScreen(editor.state, bounds)
    if (screen.x >= left && screen.y >= top &&
        screen.x + screen.width <= right && screen.y + screen.height <= bottom) return
    if (screen.width > usableWidth || screen.height > usableHeight) {
      const margin = Math.min(16, usableWidth / 4, usableHeight / 4)
      editor.zoomToBounds(bounds.x, bounds.y, bounds.x + bounds.width, bounds.y + bounds.height, {
        insets: { left: margin, top: margin, right: margin, bottom: margin },
        maxZoom: editor.state.zoom
      })
    } else {
      editor.pan(
        (left + right - screen.width) / 2 - screen.x,
        (top + bottom - screen.height) / 2 - screen.y
      )
    }
  }

  function selectLayer(id: string, additive: boolean) {
    if (ui.replacing || !isPageLayer(id)) return
    if (editor.state.editingTextId) editor.commitTextEdit()
    if (editor.isInteractiveEditing() || editor.state.transforming ||
        editor.state.penState || editor.state.pencilState) {
      editor.cancelGesture()
      editor.cancelNodePreviews()
      if (editor.state.penState) editor.penCancel()
      if (editor.state.pencilState) editor.pencilCancel()
    }
    if (editor.state.nodeEditState?.keepOpen && editor.state.nodeEditState.nodeId !== id)
      editor.exitNodeEditMode(true, { release: true })
    if (!isPageLayer(id)) return
    editor.select([id], additive)
    const ids = editor.state.selectedIds
    const selectedId = ids.has(id) ? id : !additive ? ids.values().next().value : undefined
    if (!additive && selectedId) editor.enterContainerOf(selectedId)
    if (!selectedId) return
    const selected = editor.graph.getNode(selectedId)
    const hidden = (layer: SceneNode) => !layer.visible
    if (selected && !editor.graph.closest(id, hidden) &&
        (selected.id === id || !editor.graph.closest(selected.id, hidden))) revealLayer(selected)
  }

  const reportImageSelection = () => {
    if (!notify || ui.replacing) return
    const pageId = editor.state.currentPageId
    const selectedNodeIds = [...editor.state.selectedIds].filter((id) => isPageLayer(id, pageId))
    const node = selectedNodeIds.length === 1 ? editor.graph.getNode(selectedNodeIds[0]) : undefined
    notify({
      type: "image-selection",
      selection: { pageId, selectedNodeIds },
      canReplace: Boolean(node && !isLayerLocked(node.id) && node.fills.some((fill) => fill.type === "IMAGE"))
    })
  }
  const clearGradientEdit = () => {
    if (!editor.state.gradientEdit) return
    editor.state.gradientEdit = null
    editor.requestRender()
  }
  const stopSelection = editor.onEditorEvent("selection:changed", () => {
    if (!ui.replacing) importViewport.cancel()
    clearGradientEdit()
    reportImageSelection()
  })
  const reportViewport = ({ panX, panY, zoom }: Pick<typeof editor.state, "panX" | "panY" | "zoom">) => {
    if (!ui.replacing) notify?.({ type: "viewport", viewport: { x: panX, y: panY, zoom } })
  }
  const stopPage = editor.onEditorEvent("page:changed", () => {
    importViewport.cancel()
    clearGradientEdit()
    reportImageSelection()
    reportViewport(editor.state)
  })
  const refresh = () => {
    ui.version++
    reportImageSelection()
  }
  function scheduleFontDiagnosis(delay = 100) {
    if (!notify || disposed || ui.replacing) return
    clearTimeout(fontTimer)
    fontTimer = setTimeout(() => {
      if (fontCheckRunning) {
        fontCheckQueued = true
        return
      }
      const generation = fontGeneration
      const graph = editor.graph
      const requirements = collectOfflineFontUses(graph)
      textIds = new Set(requirements.nodes.map(({ id }) => id))
      if (requirements.signature === fontSignature) return
      fontCheckRunning = true
      void inspectOfflineFonts(requirements).then(({ missing, pending }) => {
        if (disposed || generation !== fontGeneration || graph !== editor.graph) return
        unresolvedFonts = new Set([...missing.keys(), ...pending])
        ui.fontNotice = fontNotice.update(missing, pending)
        if (!pending.size) {
          fontSignature = requirements.signature
          fontRetries = 0
        } else scheduleFontDiagnosis(Math.min(1600 * 2 ** Math.min(fontRetries++, 3), 10_000))
        editor.requestRender()
      }).catch(() => undefined).finally(() => {
        fontCheckRunning = false
        if (fontCheckQueued) {
          fontCheckQueued = false
          scheduleFontDiagnosis()
        }
      })
    }, delay)
  }
  function updateFontRequirements() {
    if (ui.replacing || disposed) return
    fontGeneration++
    fontRetries = 0
    scheduleFontDiagnosis()
  }
  const stopFontUpdates = editor.onEditorEvent("node:updated", (id, changes) => {
    if (editor.graph.getNode(id)?.type === "TEXT" &&
        ["text", "fontFamily", "fontStyle", "fontWeight", "italic", "styleRuns", "textLanguage"]
          .some((property) => property in changes)) updateFontRequirements()
  })
  const stopFontCreates = editor.onEditorEvent("node:created", (node) => {
    if (node.type === "TEXT") {
      textIds.add(node.id)
      updateFontRequirements()
    }
  })
  const stopFontDeletes = editor.onEditorEvent("node:deleted", (id) => {
    if (textIds.delete(id)) updateFontRequirements()
  })
  const stopFontLoads = editor.onEditorEvent("font:loaded", (family) => {
    if (!unresolvedFonts.has(fontFamilyKey(family))) return
    fontSignature = undefined
    scheduleFontDiagnosis()
  })
  function openFontDocument(id: string) {
    if (id === documentId) return
    documentId = id
    fontNotice.open(id)
    fontSignature = undefined
    unresolvedFonts.clear()
    ui.fontNotice = []
  }
  function propose() {
    cancelAnimationFrame(animation)
    if (!dirty || !notify) return
    if (editing()) {
      animation = requestAnimationFrame(propose)
      return
    }
    dirty = false
    ui.saving = true
    const baseRevision = revision++
    try {
      const snapshot = scene()
      notify({
        type: "commit",
        json: snapshot.json,
        images: snapshot.images,
        baseRevision,
        commandId: crypto.randomUUID()
      })
    } catch (error) {
      revision = baseRevision
      editor.undoAction()
      dirty = false
      ui.saving = false
      ui.message = String(error)
    }
  }
  const stopHistory = editor.onEditorEvent("history:changed", (change) => {
    ui.version++
    if (change === "clear") return
    importViewport.cancel()
    if (!notify || remote) {
      revision += 1
      return
    }
    dirty = true
    notify({ type: "dirty" })
    animation = requestAnimationFrame(propose)
  })
  const stopGradientInvalidation = watch(
    () => [editor.state.activeTool, ui.saving, ui.readOnly, ui.version] as const,
    ([tool, saving, readOnly]) => {
      const edit = editor.state.gradientEdit
      if (edit && (tool !== "SELECT" || saving || readOnly || isLayerLocked(edit.nodeId) ||
          !isCanvasGradientType(editor.graph.getNode(edit.nodeId)?.[edit.paint][edit.index]?.type))) clearGradientEdit()
    }, { flush: "sync" }
  )
  const stopViewport = editor.onEditorEvent("viewport:changed", (viewport) => {
    if (!importViewport.fitting) importViewport.cancel()
    reportViewport(viewport)
  })
  const history = (action: "undo" | "redo") => {
    if (ui.readOnly || editing() || dirty || ui.saving) return
    if (!notify) {
      if (action === "undo") editor.undoAction()
      else editor.redoAction()
      return
    }
    if (action === "undo" ? !ui.canUndo : !ui.canRedo) return
    ui.saving = true
    notify({ type: "history", action, baseRevision: revision, commandId: crypto.randomUUID() })
  }
  function pruneSelection() {
    const ids = [...editor.state.selectedIds]
    const remaining = ids.filter((id) => isPageLayer(id))
    if (remaining.length !== ids.length) editor.select(remaining)
  }
  const mutate = (operations: CanvasOperation[]) => {
    if (ui.readOnly || editing() || dirty || ui.saving) return
    try {
      editor.recordEdit({ label: "编辑画布", ownStep: true }, () => {
        const bindings = new Map<string, string>()
        for (const op of operations) applyOperation(editor.graph, bindings, op, editor.storeImage)
        editor.runLayoutForNode(editor.state.currentPageId)
      })
      pruneSelection()
    } catch (error) {
      ui.message = String(error)
    }
  }

  const runEdit = <T>(label: string, edit: () => T): T | undefined => {
    if (ui.readOnly || editing() || dirty || ui.saving || ui.replacing) return undefined
    try {
      const result = editor.recordEdit({ label, ownStep: true, restoresSelection: true }, edit)
      editor.runLayoutForNode(editor.state.currentPageId)
      pruneSelection()
      editor.requestRender()
      return result
    } catch (error) {
      ui.message = String(error)
      return undefined
    }
  }

  const state = (): CanvasState => ({
    revision,
    pageId: editor.state.currentPageId,
    nodes: [...editor.graph.getAllNodes()].map(
      ({ id, parentId, type, name, text, layoutMode, x, y, width, height, fills, locked, visible }) => ({
        id,
        parentId,
        type,
        name,
        text,
        layoutMode,
        x,
        y,
        width,
        height, locked, visible, imageFillIndex: fills.findIndex((fill) => fill.type === "IMAGE")
      })
    ),
    selection: [...editor.state.selectedIds],
    ...(notify ? { editing: editing() || dirty, saving: ui.saving } : {}),
    canUndo: notify ? ui.canUndo : editor.undo.canUndo,
    canRedo: notify ? ui.canRedo : editor.undo.canRedo
  })

  function batchEdit(batch: CanvasBatchRequest): CanvasBatchResult {
    const reject = (message: string): CanvasBatchResult => ({
      status: "rejected",
      revision,
      message
    })
    if (
      !batch ||
      batch.protocol !== DESIGN_CANVAS_PROTOCOL ||
      typeof batch.commandId !== "string" ||
      !batch.commandId ||
      batch.commandId.length > 128 ||
      !Number.isSafeInteger(batch.baseRevision) ||
      batch.baseRevision < 0 ||
      !isCanvasBatchSizeAllowed(batch)
    ) {
      return reject("Invalid batch request")
    }
    const fingerprint = canvasBatchFingerprint(batch)
    const previous = receipts.get(batch.commandId)
    if (previous)
      return previous.fingerprint === fingerprint
        ? previous.result
        : reject("Command ID was reused")
    if (editing() || dirty || ui.saving) return { status: "busy", revision }
    if (batch.baseRevision !== revision) return { status: "conflict", revision }
    if (receipts.size >= 512) receipts.delete(receipts.keys().next().value!)
    const bindings = new Map<string, string>()
    let result: CanvasBatchResult
    const imagesBefore = new Map(editor.graph.images)
    remote = true
    try {
      const previousRevision = revision
      // OpenPencil rolls back a throwing recordEdit, including layout and history.
      editor.recordEdit({ label: "Canvas batch", ownStep: true, restoresSelection: true }, () => {
        for (const operation of batch.operations)
          applyOperation(editor.graph, bindings, operation, editor.storeImage)
        for (const page of editor.graph.getPages()) editor.runLayoutForNode(page.id)
      })
      result =
        revision !== previousRevision
          ? { status: "committed", revision, bindings: Object.fromEntries(bindings) }
          : reject("Batch made no changes")
    } catch (error) {
      editor.graph.images = imagesBefore
      result = reject(error instanceof Error ? error.message : String(error))
    } finally {
      remote = false
    }
    if (result.status === "committed") {
      if (notify) ui.saving = true
      pruneSelection()
      receipts.set(batch.commandId, { fingerprint, result })
    }
    return result
  }

  function replace(
    newGraph: SceneGraph,
    pageId: string,
    nextRevision: number,
    view?: { selectedNodeIds: string[]; viewport?: { panX: number; panY: number; zoom: number } },
    fitImport?: CanvasImportFocus
  ): CanvasState {
    const previous = editor.graph
    importViewport.cancel()
    cancelAnimationFrame(animation)
    dirty = false
    domInsertLocked = false
    fontGeneration++
    fontRetries = 0
    ui.replacing = true
    clearGradientEdit()
    try {
      editor.replaceGraph(newGraph)
      if (ui.readOnly) editor.setReadOnly(true)
      editor.releaseGraphResources(previous)
      editor.undo.clear()
      editor.state.currentPageId = pageId
      editor.exitContainers()
      if (view?.viewport) Object.assign(editor.state, view.viewport)
      else if (!fitImport) editor.zoomToFit()
      if (view) editor.select(view.selectedNodeIds.filter((id) => isPageLayer(id, pageId)))
      else ui.documentVersion++
      revision = nextRevision
      receipts.clear()
      editor.requestRender()
    } finally {
      ui.replacing = false
      ui.saving = false
    }
    if (fitImport) importViewport.focus(fitImport)
    refresh()
    scheduleFontDiagnosis()
    return state()
  }

  async function execute(command: CanvasCommand, signal: AbortSignal): Promise<CanvasCommandValue> {
    signal.throwIfAborted()
    switch (command.type) {
      case "get_state":
        return state()
      case "set_read_only":
        ui.readOnly = command.value
        editor.setReadOnly(command.value)
        reportImageSelection()
        return state()
      case "set_target": {
        const graph = editor.graph
        const page = graph.getNode(command.pageId)
        if (page?.type === "CANVAS") {
          if (page.id !== editor.state.currentPageId) {
            await editor.switchPage(page.id, { signal })
            signal.throwIfAborted()
            if (editor.graph !== graph || editor.state.currentPageId !== page.id) return state()
          }
        } else if (revision !== 0) throw new Error("画布页面已不存在")
        editor.select(command.selectedNodeIds.filter((id) => isPageLayer(id)))
        editor.requestRender()
        return state()
      }
      case "lock_dom_insert": {
        const before = state()
        if (editing() || dirty || ui.saving) return before
        domInsertLocked = true
        ui.saving = true
        return before
      }
      case "unlock_dom_insert":
        if (domInsertLocked) {
          domInsertLocked = false
          ui.saving = false
        }
        return state()
      case "flush_edit":
        if (!editing()) propose()
        return state()
      case "inspect_canvas":
        if (editing() || dirty || ui.saving) return { status: "busy", revision }
        return inspectCanvas(editor, revision, command.query)
      case "capture_target_png":
        if (editing() || dirty || ui.saving) return { status: "busy", revision }
        ui.saving = true
        try {
          await diagnoseFonts(editor.graph)
          signal.throwIfAborted()
          return { revision, bytes: await captureCanvasTarget(editor, command.nodeId, signal) }
        }
        finally { ui.saving = false }
      case "batch_edit":
        return batchEdit(command.batch)
      case "undo":
        editor.undoAction()
        return state()
      case "redo":
        editor.redoAction()
        return state()
      case "export_scene_json":
        return scene()
      case "load_scene_json": {
        const initial = JSON.parse(command.json) as {
          graph?: { rootId?: string }
          revision: number
        }
        const fresh =
          initial.graph && !initial.graph.rootId ? createDocumentGraph("design", "light") : null
        const loaded = fresh
          ? { graph: fresh, pageId: fresh.getPages()[0].id, revision: initial.revision }
          : loadSceneJson(
              command.json,
              command.images && Object.keys(command.images).length
                ? new Map(Object.entries(command.images))
                : undefined
            )
        if (command.durable) {
          ui.message = command.message ?? ""
          ui.canUndo = Boolean(command.canUndo)
          ui.canRedo = Boolean(command.canRedo)
        }
        const selection = command.preserveView
          ? { pageId: editor.state.currentPageId, selectedNodeIds: [...editor.state.selectedIds] }
          : command.restoreSelection
        const pageRetained = selection && loaded.graph.getNode(selection.pageId)?.type === "CANVAS"
        const view = command.preserveView || selection
          ? {
              selectedNodeIds: pageRetained ? selection.selectedNodeIds : [],
              viewport: command.preserveView && pageRetained
                ? { panX: editor.state.panX, panY: editor.state.panY, zoom: editor.state.zoom }
                : undefined
            }
          : undefined
        openFontDocument(command.documentId ?? loaded.graph.rootId)
        if (!command.message && "diagnostics" in loaded && loaded.diagnostics.length)
          ui.message = loaded.diagnostics[0].message
        return replace(
          loaded.graph,
          pageRetained ? selection.pageId : loaded.pageId,
          command.durable || revision === 0 ? loaded.revision : Math.max(loaded.revision, revision + 1),
          view,
          command.fitImport
        )
      }
      case "set_viewport":
        importViewport.cancel()
        editor.state.panX = command.viewport.x
        editor.state.panY = command.viewport.y
        editor.state.zoom = command.viewport.zoom
        editor.requestRender()
        return state()
      case "ack_edit":
        if (command.revision !== revision) throw new Error("画布确认修订不匹配")
        ui.saving = false
        ui.canUndo = command.canUndo
        ui.canRedo = command.canRedo
        ui.message = command.message ?? ""
        refresh()
        return state()
      case "export_fig":
        await diagnoseFonts(editor.graph)
        signal.throwIfAborted()
        return { bytes: await exportFigFile(editor.graph, { renderHeadlessThumbnail: true }) }
      case "import_fig": {
        if (
          !(command.bytes instanceof Uint8Array) ||
          !command.bytes.length ||
          command.bytes.length > MAX_FIG_BYTES
        ) {
          throw new Error("Invalid .fig file size")
        }
        const decoded = await parseFigFile(Uint8Array.from(command.bytes).buffer, {
          populate: "all",
          signal
        })
        signal.throwIfAborted()
        const page = firstImportPage(decoded)
        if (!page) {
          editor.releaseGraphResources(decoded)
          throw new Error("The .fig file contains no editable pages")
        }
        const diagnostics = (await diagnoseFonts(decoded)).map(({ message }) => message)
        signal.throwIfAborted()
        openFontDocument(decoded.rootId)
        return { state: replace(decoded, page.id, revision + 1, undefined, "page"), diagnostics }
      }
      case "capture_png": {
        await diagnoseFonts(editor.graph)
        signal.throwIfAborted()
        const page = editor.graph.getNode(editor.state.currentPageId)
        if (!page) throw new Error("No current page")
        const options = {
          format: "PNG" as const,
          scale: notify ? 0.5 : 1,
          includePageBackground: getPageBackgrounds(page).some(paint => isCanvasGradientType(paint.type))
        }
        const bytes = options.includePageBackground && !page.childIds.length
          ? await headlessRenderThumbnail(editor.graph, page.id, Math.round(1200 * options.scale), Math.round(800 * options.scale))
          : await headlessRenderNodes(editor.graph, page.id, page.childIds, options)
        if (!bytes) throw new Error("CanvasKit did not render a PNG")
        return { bytes }
      }
      case "dispose":
        return { disposed: true }
      default:
        throw new Error("Unknown editor command")
    }
  }

  return {
    editor,
    importViewport,
    getRenderState,
    setPresentationTheme(theme: CanvasPresentationTheme) {
      presentation = theme
      editor.requestRepaint()
    },
    ui,
    dismissFontNotice() {
      fontNotice.dismiss()
      ui.fontNotice = []
    },
    isLayerLocked,
    selectLayer,
    mutate,
    runEdit,
    history,
    execute,
    dispose() {
      disposed = true
      importViewport.cancel()
      clearTimeout(fontTimer)
      stopFontUpdates()
      stopFontCreates()
      stopFontDeletes()
      stopFontLoads()
      stopHistory()
      stopGradientInvalidation()
      stopViewport()
      stopSelection()
      stopPage()
      cancelAnimationFrame(animation)
      editor.releaseGraphResources()
      editor.dispose()
      receipts.clear()
    }
  }
}
