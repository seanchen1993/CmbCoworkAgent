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
import type { LayoutGrid, SharedStyleKind, VariableType, VariableValue } from "@open-pencil/scene-graph"
import { getAxisAlignedWorldBounds } from "@open-pencil/scene-graph/coordinate"
import { instanceOverrideFields, recordInstanceOverride } from "@open-pencil/scene-graph/instances"
import { createInstanceOverrideState } from "@open-pencil/scene-graph/instances/overrides"
import { getSharedStyles, internalCanvas, newSharedStyleId, sharedStyleDetachPatch, sharedStylePatch, sharedStyleTypeForKind } from "@open-pencil/scene-graph/shared-styles"
import { defaultTokenImportOptions, planTokenImport, readDesignTokens } from "@open-pencil/core/io/formats/design-tokens"
import { reactive, watch } from "vue"
import { CANVAS_LAYOUT_MODES, CANVAS_MAX_GRID_TRACKS, isCanvasGridPosition, isCanvasGridTrack, isCanvasLayoutContainer, type CanvasDiagnostic, type CanvasDiagnosticsState, type CanvasDiagnosticSource } from "../../../src/shared/design-canvas"
import { isCanvasGradientType, parseCanvasPaint } from "../../../src/shared/design-canvas-paint"
import { prototypePlugin } from "../../../src/shared/design-canvas-split"
import { PROTOTYPE_INTERACTION_KEY, PROTOTYPE_VIEW_KEY, readPrototypeMetadata, type PrototypeAction, type PrototypeViewMetadata } from "../../../src/shared/design-canvas-prototype"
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
import { executeCanvasExport, type CanvasExportRequest } from "./export/export-targets"
import { parsePrototypeData, writePrototypeData, type PrototypeDataV1 } from "./components/PrototypeInteractionEditor"
import { parseSliceRegions, writeSliceRegions, type SliceRegion } from "./components/SliceTool"
import { reverseVectorNetwork, setSelectedVertexMirroring, setVectorPathClosed, updateVectorRegionFill } from "./components/VectorEditPanel"
import { canConvertTextToOutline, outlineConversionPatch, validateOutlineNetwork } from "./components/TextOutlineCommand"
import { resolvePlayStartNodeId, resolvePlayTargetNodeId, restorePlayModeState, type PlayModeSavedState } from "./play-mode-state"
import { textNodeToOutlinePath } from "../node_modules/@open-pencil/core/dist/canvas/text/outlines/glyphs.js"
import { pathToNetwork } from "../node_modules/@open-pencil/core/dist/canvas/paths/network.js"
export { prepareOfflineFonts as prepareCanvasEngine } from "./offline-fonts"

const MAX_FIG_BYTES = 32 * 1024 * 1024

export { resolvePlayStartNodeId, resolvePlayTargetNodeId, restorePlayModeState } from "./play-mode-state"
export type { PlayModeSavedState } from "./play-mode-state"

function focusPlayNode(editor: ReturnType<typeof createEditor>, nodeId: string) {
  const node = editor.graph.getNode(nodeId)
  if (!node || node.type === "CANVAS") {
    editor.zoomToFit()
    return
  }
  const bounds = getAxisAlignedWorldBounds(node, editor.graph)
  if ([bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) && bounds.width > 0 && bounds.height > 0)
    editor.zoomToBounds(bounds.x, bounds.y, bounds.x + bounds.width, bounds.y + bounds.height, {
      insets: { left: 36, top: 36, right: 36, bottom: 36 }
    })
}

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
      case "cornerSmoothing":
        valid = typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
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
      case "borderTopWeight":
      case "borderRightWeight":
      case "borderBottomWeight":
      case "borderLeftWeight":
        valid = typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 16_384
        break
      case "strokeMiterLimit":
        valid = typeof value === "number" && Number.isFinite(value) && value >= 1 && value <= 100
        break
      case "independentStrokeWeights":
      case "itemReverseZIndex":
      case "strokesIncludedInLayout":
        valid = typeof value === "boolean"
        break
      case "primaryAxisAlign":
        valid = layoutContainer && typeof value === "string" && ["MIN", "CENTER", "MAX", "SPACE_BETWEEN"].includes(value)
        break
      case "counterAxisAlignContent":
        valid = layoutContainer && typeof value === "string" && ["AUTO", "SPACE_BETWEEN"].includes(value)
        break
      case "layoutPositioning":
        valid = (value === "AUTO" || value === "ABSOLUTE")
        break
      case "layoutDirection":
        valid = layoutContainer && typeof value === "string" && ["AUTO", "LTR", "RTL"].includes(value)
        break
      case "minWidth":
      case "maxWidth":
      case "minHeight":
      case "maxHeight":
        valid = value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 16_384)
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
      case "textAutoResize":
        valid = nodeType === "TEXT" && ["NONE", "HEIGHT", "WIDTH_AND_HEIGHT"].includes(String(value))
        break
      case "textTruncation":
        valid = nodeType === "TEXT" && ["DISABLED", "ENDING"].includes(String(value))
        break
      case "maxLines":
        valid = nodeType === "TEXT" && (value === null || (Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 10_000))
        break
      case "textCase":
        valid = nodeType === "TEXT" && ["ORIGINAL", "UPPER", "LOWER", "TITLE"].includes(String(value))
        break
      case "paragraphIndent":
      case "listSpacing":
        valid = nodeType === "TEXT" && typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 16_384
        break
      case "fontVariations":
        valid = nodeType === "TEXT" && Array.isArray(value) && value.length <= 64 && value.every((item) =>
          item && typeof item === "object" && typeof (item as { axis?: unknown }).axis === "string" &&
          (item as { axis: string }).axis.length > 0 && (item as { axis: string }).axis.length <= 8 &&
          typeof (item as { value?: unknown }).value === "number" && Number.isFinite((item as { value: number }).value)
        )
        break
      case "fontFeatures":
        valid = nodeType === "TEXT" && Array.isArray(value) && value.length <= 128 && value.every((item) =>
          item && typeof item === "object" && typeof (item as { tag?: unknown }).tag === "string" &&
          (item as { tag: string }).tag.length > 0 && (item as { tag: string }).tag.length <= 32 &&
          typeof (item as { enabled?: unknown }).enabled === "boolean"
        )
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
      case "gridPosition":
        valid = value === null || isCanvasGridPosition(value)
        break
      case "layoutGrids":
        valid = layoutContainer && Array.isArray(value) && value.length <= 32 && value.every((grid) => {
          if (!grid || typeof grid !== "object") return false
          const item = grid as Partial<LayoutGrid>
          return (item.pattern === undefined || ["COLUMNS", "ROWS", "GRID", "STRIPES"].includes(item.pattern)) &&
            (item.visible === undefined || typeof item.visible === "boolean") &&
            [item.count, item.offset, item.sectionSize, item.gutterSize].every((number) => number === undefined || number === null || (typeof number === "number" && Number.isFinite(number)))
        })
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
        : /^(fills|strokes)\/\d+\/color$/.test(operation.field)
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
    case "set_prototype_view": {
      const node = editable(operation.nodeId)
      if (typeof operation.metadata !== "object" || !operation.metadata) throw new Error("原型视图元数据无效")
      const metadata = { version: 1, ...operation.metadata }
      const encoded = JSON.stringify(metadata)
      if (encoded.length > 64 * 1024) throw new Error("原型视图元数据过大")
      const next = (node.pluginData ?? []).filter((entry) => !(entry.pluginId === prototypePlugin && entry.key === PROTOTYPE_VIEW_KEY))
      next.push({ pluginId: prototypePlugin, key: PROTOTYPE_VIEW_KEY, value: encoded })
      graph.updateNode(node.id, { pluginData: next })
      break
    }
    case "set_prototype_action": {
      const node = editable(operation.nodeId)
      const action = operation.action
      if (!action || typeof action !== "object" || typeof action.type !== "string") throw new Error("原型动作无效")
      const existing = readPrototypeMetadata<{ version?: number; triggers?: unknown[] }>(node, PROTOTYPE_INTERACTION_KEY)
      const triggers = Array.isArray(existing?.triggers) ? [...existing.triggers] : []
      const trigger = { id: `trigger-${node.id}-${operation.index ?? triggers.length}`, sourceNodeId: node.id, event: "click", actions: [action] }
      if (operation.index !== undefined && Number.isSafeInteger(operation.index) && operation.index >= 0 && operation.index < triggers.length) triggers[operation.index] = trigger
      else triggers.push(trigger)
      const encoded = JSON.stringify({ version: 1, triggers })
      if (encoded.length > 256 * 1024) throw new Error("原型交互数据过大")
      const next = (node.pluginData ?? []).filter((entry) => !(entry.pluginId === prototypePlugin && entry.key === PROTOTYPE_INTERACTION_KEY))
      next.push({ pluginId: prototypePlugin, key: PROTOTYPE_INTERACTION_KEY, value: encoded })
      graph.updateNode(node.id, { pluginData: next })
      break
    }
    case "remove_prototype_action": {
      const node = editable(operation.nodeId)
      const existing = readPrototypeMetadata<{ version?: number; triggers?: unknown[] }>(node, PROTOTYPE_INTERACTION_KEY)
      const triggers = Array.isArray(existing?.triggers) ? existing.triggers.filter((_item, index) => index !== operation.index) : []
      const next = (node.pluginData ?? []).filter((entry) => !(entry.pluginId === prototypePlugin && entry.key === PROTOTYPE_INTERACTION_KEY))
      if (triggers.length) next.push({ pluginId: prototypePlugin, key: PROTOTYPE_INTERACTION_KEY, value: JSON.stringify({ version: 1, triggers }) })
      graph.updateNode(node.id, { pluginData: next })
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
  ;(editor.state as { showRulers?: boolean }).showRulers = true
  const importViewport = createImportViewport(editor)
  let presentation: CanvasPresentationTheme | undefined
  let pagePaint: {
    fields: SceneNode["source"]["fig"]["rawNodeFields"]
    color: ReturnType<typeof solid> | undefined
  } | undefined
  let selection: { surface: string; theme: CanvasPresentationTheme; color: ReturnType<typeof solid>; foreground: ReturnType<typeof solid> } | undefined

  function getRenderState() {
    refreshViewSettings()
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
  let pluginRequestHandler: ((request: Extract<CanvasCommand, { type: "plugin_request" }>) => Promise<unknown>) | undefined
  let pluginIncarnation = 0
  let pluginIncarnationHandler: ((incarnation: number) => void) | undefined
  let animation = 0
  const ui = reactive({
    readOnly: false, saving: false, canUndo: false, canRedo: false, version: 0,
    documentVersion: 0, replacing: false, message: "", fontNotice: [] as string[]
  })
  const view = reactive({
    showRulers: true,
    showPixelGrid: Boolean((editor.state as { showPixelGrid?: boolean }).showPixelGrid),
    showSizeLabels: Boolean((editor.state as { showSizeLabels?: boolean }).showSizeLabels),
    showMinimap: false,
    showOutline: false,
    guidesLocked: false,
    measurementMode: String((editor.state as { measurementMode?: unknown }).measurementMode ?? "off"),
    playMode: false,
    playNodeId: undefined as string | undefined,
    playSavedState: undefined as PlayModeSavedState | undefined
  })
  const diagnostics = reactive<CanvasDiagnosticsState>({ items: [], source: "scene", truncated: false })
  const refreshViewSettings = () => {
    view.showRulers = Boolean((editor.state as { showRulers?: boolean }).showRulers)
    view.showPixelGrid = Boolean((editor.state as { showPixelGrid?: boolean }).showPixelGrid)
    view.showSizeLabels = Boolean((editor.state as { showSizeLabels?: boolean }).showSizeLabels)
    view.measurementMode = String((editor.state as { measurementMode?: unknown }).measurementMode ?? "off")
  }
  const setViewSetting = (key: "showRulers" | "showPixelGrid" | "showSizeLabels" | "showMinimap" | "showOutline", value: boolean) => {
    if (key === "showMinimap" || key === "showOutline") {
      view[key] = value
      ui.version++
      return
    }
    ;(editor.state as unknown as Record<string, unknown>)[key] = value
    view[key] = value
    editor.requestRender()
    refresh()
  }
  const setDiagnostics = (items: unknown, source: CanvasDiagnosticSource) => {
    const next = Array.isArray(items) ? items.flatMap((item): CanvasDiagnostic[] => {
      if (typeof item === "string") return [{ code: "IMPORT", severity: "warning", message: item }]
      if (!item || typeof item !== "object") return []
      const value = item as Partial<CanvasDiagnostic>
      if (typeof value.message !== "string") return []
      const severity = value.severity === "error" || value.severity === "info" ? value.severity : "warning"
      return [{ code: typeof value.code === "string" ? value.code : "IMPORT", severity, message: value.message, ...(typeof value.nodeId === "string" ? { nodeId: value.nodeId } : {}), ...(typeof value.pageId === "string" ? { pageId: value.pageId } : {}) }]
    }) : []
    diagnostics.items = next
    diagnostics.source = source
    diagnostics.truncated = false
  }
  const stopMeasurement = watch(
    () => (editor.state as { measurementMode?: unknown }).measurementMode,
    () => {
      refreshViewSettings()
      ui.version++
    }
  )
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
    if (editor.state.nodeEditState?.keepOpen && editor.state.nodeEditState.nodeId !== id) {
      const editNodeId = editor.state.nodeEditState.nodeId
      const editNode = editor.graph.getNode(editNodeId)
      const regionFills = editNode?.type === "VECTOR"
        ? editNode.vectorNetwork?.regions.map((region) => ({ fills: region.fills ? structuredClone(region.fills) : undefined, fillStyleId: region.fillStyleId }))
        : undefined
      editor.exitNodeEditMode(true, { release: true })
      const exitedNode = editor.graph.getNode(editNodeId)
      if (regionFills?.length && exitedNode?.type === "VECTOR" && exitedNode.vectorNetwork) {
        const shouldRestore = exitedNode.vectorNetwork.regions.some((region, index) => JSON.stringify(region.fills) !== JSON.stringify(regionFills[index]?.fills) || region.fillStyleId !== regionFills[index]?.fillStyleId)
        if (shouldRestore) {
          const restored = {
            ...exitedNode.vectorNetwork,
            regions: exitedNode.vectorNetwork.regions.map((region, index) => ({
              ...region,
              ...(regionFills[index]?.fills ? { fills: regionFills[index].fills } : {}),
              ...(regionFills[index]?.fillStyleId ? { fillStyleId: regionFills[index].fillStyleId } : {})
            }))
          }
          editor.recordEdit({ label: "保留矢量区域填充", ownStep: true }, () => editor.graph.updateNode(editNodeId, { vectorNetwork: restored }))
        }
      }
    }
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
    refreshViewSettings()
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

  type VectorRegionFillSnapshot = Array<{ fills: NonNullable<SceneNode["vectorNetwork"]>["regions"][number]["fills"]; fillStyleId: string | undefined }>
  const runNodeEdit = <T>(label: string, edit: () => T, preservedRegionFills?: () => VectorRegionFillSnapshot | undefined): T | undefined => {
    if (ui.readOnly || !editing() || ui.saving || ui.replacing) return undefined
    try {
      const nodeId = editor.state.nodeEditState?.nodeId
      const before = nodeId ? editor.graph.getNode(nodeId) : undefined
      const result = edit()
      if (result === false) return result
      editor.commitNodeEditChanges()
      const fills = preservedRegionFills?.() ?? (before?.type === "VECTOR" ? before.vectorNetwork?.regions.map((region) => ({ fills: region.fills ? structuredClone(region.fills) : undefined, fillStyleId: region.fillStyleId })) : undefined)
      if (nodeId && fills?.length) {
        const committed = editor.graph.getNode(nodeId)
        if (committed?.type === "VECTOR" && committed.vectorNetwork) {
          const preserved = {
            ...committed.vectorNetwork,
            regions: committed.vectorNetwork.regions.map((region, index) => ({
              ...region,
              ...(fills[index]?.fills ? { fills: fills[index].fills } : {}),
              ...(fills[index]?.fillStyleId ? { fillStyleId: fills[index].fillStyleId } : {})
            }))
          }
          editor.recordEdit({ label: `${label}（保留区域填充）`, ownStep: true }, () => editor.graph.updateNode(nodeId, { vectorNetwork: preserved }))
        }
      }
      editor.runLayoutForNode(editor.state.currentPageId)
      pruneSelection()
      editor.requestRender()
      return result
    } catch (error) {
      ui.message = String(error)
      return undefined
    }
  }

  const guideOwner = (ownerId?: string) => {
    const id = ownerId ?? editor.state.currentPageId
    const node = editor.graph.getNode(id)
    return node && (node.type === "CANVAS" || node.type === "FRAME" || node.type === "COMPONENT") && editor.graph.pageOf(id) === editor.state.currentPageId ? node : undefined
  }
  const addGuide = (axis: "x" | "y", position: number, ownerId?: string) => {
    if (view.guidesLocked || ui.readOnly || ui.saving || ui.replacing || !Number.isFinite(position)) return undefined
    const owner = guideOwner(ownerId)
    if (!owner) return undefined
    const id = editor.addGuide(owner.id, axis, position)
    if (id) refresh()
    return id ?? undefined
  }
  const removeGuide = (guideId: string, ownerId?: string) => {
    if (view.guidesLocked || ui.readOnly || ui.saving || ui.replacing) return false
    const owner = guideOwner(ownerId)
    const removed = owner ? editor.removeGuide(owner.id, guideId) : false
    if (removed) refresh()
    return removed
  }
  const toggleGuidesLocked = (value = !view.guidesLocked) => {
    view.guidesLocked = value
    refresh()
    return value
  }
  const clearGuides = () => {
    if (view.guidesLocked || ui.readOnly || ui.saving || ui.replacing) return false
    const pageId = editor.state.currentPageId
    const owners = [...editor.graph.getAllNodes()].filter((node) =>
      (node.type === "CANVAS" || node.type === "FRAME" || node.type === "COMPONENT") &&
      editor.graph.pageOf(node.id) === pageId && node.guides.length > 0
    )
    if (!owners.length) return false
    const changed = runEdit("清除全部指南", () => {
      owners.forEach((node) => editor.graph.updateNode(node.id, { guides: [] }))
      return true
    })
    if (changed !== undefined) {
      editor.requestRender()
      return true
    }
    return false
  }
  const getGuideOwners = () => [...editor.graph.getAllNodes()].filter((node) =>
    (node.type === "CANVAS" || node.type === "FRAME" || node.type === "COMPONENT") &&
    editor.graph.pageOf(node.id) === editor.state.currentPageId && node.guides.length > 0
  )

  const componentAction = <T>(label: string, action: () => T): T | undefined => runEdit(label, action)
  const setExportSettings = (nodeId: string, settings: SceneNode["exportSettings"] | SceneNode["exportSettings"][number] | null) => componentAction("编辑导出设置", () => {
    const node = editor.graph.getNode(nodeId)
    if (!node || isLayerLocked(nodeId)) return false
    const next = settings === null ? [] : Array.isArray(settings) ? structuredClone(settings) : [structuredClone(settings)]
    const patch = { exportSettings: next }
    editor.graph.updateNode(nodeId, patch)
    recordInstanceOverride(editor.graph, nodeId, instanceOverrideFields(node, patch))
    return true
  })
  const executeExport = (request: CanvasExportRequest) => executeCanvasExport(editor.graph, request)
  const setSliceRegions = (pageId: string, regions: readonly SliceRegion[]) => componentAction("编辑切片", () => {
    const page = editor.graph.getNode(pageId)
    if (!page || page.type !== "CANVAS" || isLayerLocked(pageId)) return false
    editor.graph.updateNode(pageId, { pluginData: writeSliceRegions(page, regions) })
    return true
  })
  const getSliceRegions = (pageId = editor.state.currentPageId) => parseSliceRegions(editor.graph.getNode(pageId))
  const removeSliceRegion = (id: string, pageId = editor.state.currentPageId) => {
    const page = editor.graph.getNode(pageId)
    if (!page) return undefined
    return setSliceRegions(pageId, getSliceRegions(pageId).filter((region) => region.id !== id))
  }
  const setVectorRegionFill = (nodeId: string, regionIndex: number, fills: NonNullable<SceneNode["vectorNetwork"]>["regions"][number]["fills"]) => {
    let nextRegionFills: VectorRegionFillSnapshot | undefined
    return runNodeEdit("编辑矢量区域填充", () => {
      const node = editor.graph.getNode(nodeId)
      if (!node?.vectorNetwork || isLayerLocked(nodeId)) return false
      const state = editor.state.nodeEditState
      if (!state || state.nodeId !== nodeId) return false
      const vectorNetwork = updateVectorRegionFill(node.vectorNetwork, regionIndex, fills)
      nextRegionFills = vectorNetwork.regions.map((region) => ({ fills: region.fills ? structuredClone(region.fills) : undefined, fillStyleId: region.fillStyleId }))
      editor.recordEdit({ label: "编辑矢量区域填充", ownStep: true }, () => {
        editor.graph.updateNode(nodeId, { vectorNetwork })
        recordInstanceOverride(editor.graph, nodeId, instanceOverrideFields(node, { vectorNetwork }))
      })
      return true
    }, () => nextRegionFills)
  }
  const setNodeEditMirroring = (mode: import("@open-pencil/scene-graph").HandleMirroring, indices: readonly number[]) => {
    const state = editor.state.nodeEditState
    if (!state) return false
    return Boolean(runNodeEdit("编辑顶点句柄", () => {
      editor.setNodeEditNetwork(state, setSelectedVertexMirroring(editor.getLiveNetwork(state), indices, mode))
      return true
    }))
  }
  const updateNodeEditPath = (operation: "reverse" | "close" | "open") => {
    const state = editor.state.nodeEditState
    if (!state) return false
    return Boolean(runNodeEdit(operation === "reverse" ? "反转路径" : operation === "close" ? "闭合路径" : "打开路径", () => {
      const network = editor.getLiveNetwork(state)
      editor.setNodeEditNetwork(state, operation === "reverse" ? reverseVectorNetwork(network) : setVectorPathClosed(network, operation === "close"))
      return true
    }))
  }
  const convertTextToOutline = (nodeId: string) => componentAction("文字转轮廓", () => {
    const node = editor.graph.getNode(nodeId)
    if (!node || !canConvertTextToOutline(node)) {
      ui.message = "文字为空，无法转换为轮廓"
      return undefined
    }
    const renderer = editor.renderer
    if (!renderer) {
      ui.message = "字体渲染器尚未就绪，无法转换为轮廓"
      return undefined
    }
    let path: ReturnType<typeof textNodeToOutlinePath> = null
    try {
      path = textNodeToOutlinePath(renderer, node)
      if (!path) {
        ui.message = "缺少字体或文字轮廓为空"
        return undefined
      }
      const vectorNetwork = pathToNetwork(renderer, path, { x: 0, y: 0 })
      if (!validateOutlineNetwork(vectorNetwork)) {
        ui.message = "文字轮廓为空，已保留原文本"
        return undefined
      }
      const patch = outlineConversionPatch(node, vectorNetwork)
      editor.graph.updateNode(nodeId, patch)
      recordInstanceOverride(editor.graph, nodeId, instanceOverrideFields(node, patch))
      return nodeId
    } catch (error) {
      ui.message = `文字转轮廓失败：${error instanceof Error ? error.message : String(error)}`
      return undefined
    } finally {
      path?.delete()
    }
  })
  const getPrototypeData = (nodeId: string) => parsePrototypeData(editor.graph.getNode(nodeId))
  const setPrototypeData = (nodeId: string, data: PrototypeDataV1) => componentAction("编辑原型交互", () => {
    const node = editor.graph.getNode(nodeId)
    if (!node || isLayerLocked(nodeId)) return false
    const legacyTarget = data.interactions.find((item) => item.destinationId)?.destinationId ?? null
    editor.graph.updateNode(nodeId, { pluginData: writePrototypeData(node, data, legacyTarget) })
    recordInstanceOverride(editor.graph, nodeId, ["pluginData"])
    return true
  })
  const setFlowStartingPoint = (nodeId: string, value = true) => {
    const data = getPrototypeData(nodeId)
    return setPrototypeData(nodeId, { ...data, flowStartingPoint: value })
  }
  const setPrototypeView = (nodeId: string, metadata: PrototypeViewMetadata) => componentAction("设置原型视图", () => {
    const node = editor.graph.getNode(nodeId)
    if (!node || isLayerLocked(nodeId)) return false
    const pluginData = (node.pluginData ?? []).filter((entry) => !(entry.pluginId === prototypePlugin && entry.key === PROTOTYPE_VIEW_KEY))
    pluginData.push({ pluginId: prototypePlugin, key: PROTOTYPE_VIEW_KEY, value: JSON.stringify(metadata) })
    editor.graph.updateNode(nodeId, { pluginData })
    recordInstanceOverride(editor.graph, nodeId, ["pluginData"])
    return true
  })
  const setPrototypeAction = (nodeId: string, action: PrototypeAction) => componentAction("设置原型动作", () => {
    const node = editor.graph.getNode(nodeId)
    if (!node || isLayerLocked(nodeId)) return false
    const current = readPrototypeMetadata<{ version?: number; triggers?: unknown[] }>(node, PROTOTYPE_INTERACTION_KEY)
    const triggers = Array.isArray(current?.triggers) ? [...current.triggers] : []
    triggers.push({ id: globalThis.crypto?.randomUUID?.() ?? `trigger-${Date.now()}`, sourceNodeId: nodeId, event: "click", actions: [action] })
    const pluginData = (node.pluginData ?? []).filter((entry) => !(entry.pluginId === prototypePlugin && entry.key === PROTOTYPE_INTERACTION_KEY))
    pluginData.push({ pluginId: prototypePlugin, key: PROTOTYPE_INTERACTION_KEY, value: JSON.stringify({ version: 1, triggers }) })
    editor.graph.updateNode(nodeId, { pluginData })
    recordInstanceOverride(editor.graph, nodeId, ["pluginData"])
    return true
  })
  const startPlayMode = (nodeId?: string) => {
    if (view.playMode) {
      if (nodeId) navigatePlayMode(nodeId)
      return
    }
    const playNodeId = resolvePlayStartNodeId(
      editor.graph,
      editor.state.currentPageId,
      nodeId,
      [...editor.state.selectedIds]
    )
    view.playSavedState = {
      tool: editor.state.activeTool,
      selection: [...editor.state.selectedIds],
      panX: editor.state.panX,
      panY: editor.state.panY,
      zoom: editor.state.zoom,
      currentPageId: editor.state.currentPageId
    }
    const playPageId = editor.graph.pageOf(playNodeId)
    if (playPageId && playPageId !== editor.state.currentPageId) {
      editor.state.currentPageId = playPageId
      editor.requestRender()
    }
    editor.startPlay()
    view.playMode = true
    view.playNodeId = playNodeId
    editor.select(playNodeId === editor.state.currentPageId ? [] : [playNodeId])
    focusPlayNode(editor, playNodeId)
    ui.version++
  }
  const stopPlayMode = () => {
    const saved = view.playSavedState
    editor.stopPlay()
    if (saved) {
      if (editor.state.currentPageId !== saved.currentPageId) {
        editor.state.currentPageId = saved.currentPageId
        editor.requestRender()
      }
      restorePlayModeState(editor, saved)
    }
    view.playMode = false
    view.playNodeId = undefined
    view.playSavedState = undefined
    ui.version++
  }
  const navigatePlayMode = (nodeId: string) => {
    if (!view.playMode) return
    const targetPageId = editor.graph.pageOf(nodeId) ?? editor.state.currentPageId
    const resolved = resolvePlayTargetNodeId(editor.graph, nodeId, targetPageId)
    if (!resolved) return
    if (targetPageId !== editor.state.currentPageId) {
      editor.state.currentPageId = targetPageId
      editor.requestRender()
    }
    view.playNodeId = resolved
    editor.select([resolved])
    focusPlayNode(editor, resolved)
    ui.version++
  }
  const onPlayEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape" && view.playMode) {
      event.preventDefault()
      stopPlayMode()
    }
  }
  if (typeof window !== "undefined") window.addEventListener("keydown", onPlayEscape, true)
  const createComponent = () => componentAction("创建组件", () => editor.createComponentFromSelection())
  const createComponentSet = () => componentAction("创建组件集", () => editor.createComponentSetFromComponents())
  const createInstance = (componentId: string, x?: number, y?: number, parentId?: string) => componentAction("创建实例", () => editor.createInstanceFromComponent(componentId, x, y, parentId))
  const detachInstance = () => componentAction("分离实例", () => editor.detachInstance())
  const goToMainComponent = () => editor.goToMainComponent()
  const focusComponent = (componentId: string) => editor.focusComponent(componentId)
  const switchInstanceVariant = (instanceId: string, propertyName: string, value: string) => componentAction("切换变体", () => editor.switchInstanceVariant(instanceId, propertyName, value))
  const addVariant = (nodeId: string) => componentAction("新增变体", () => editor.addVariant(nodeId))
  const duplicateVariant = (variantId: string) => componentAction("复制变体", () => editor.duplicateVariant(variantId))
  const removeVariant = (variantId: string) => componentAction("删除变体", () => editor.removeVariant(variantId))
  const setVariantPropertyValue = (variantId: string, propertyId: string, value: string) => componentAction("设置变体属性", () => editor.setVariantPropertyValue(variantId, propertyId, value))
  const createComponentProperty = (ownerId: string, name: string, type: Parameters<typeof editor.createComponentProperty>[2], defaultValue = "") => componentAction("创建组件属性", () => editor.createComponentProperty(ownerId, name, type, defaultValue))
  const renameComponentProperty = (ownerId: string, propertyId: string, name: string) => componentAction("重命名组件属性", () => editor.renameComponentProperty(ownerId, propertyId, name))
  const deleteComponentProperty = (ownerId: string, propertyId: string) => componentAction("删除组件属性", () => editor.deleteComponentProperty(ownerId, propertyId))
  const bindComponentProperty = (nodeId: string, field: Parameters<typeof editor.bindComponentProperty>[1], propertyId: string | null) => componentAction("绑定组件属性", () => editor.bindComponentProperty(nodeId, field, propertyId))
  const exposeComponentProperty = (nodeId: string, field: Parameters<typeof editor.exposeComponentProperty>[1], name: string) => componentAction("暴露组件属性", () => editor.exposeComponentProperty(nodeId, field, name))
  const setInstanceComponentProperty = (instanceId: string, propertyId: string, value: string) => componentAction("编辑实例属性", () => editor.setInstanceComponentProperty(instanceId, propertyId, value))
  const resetInstanceOverrides = (instanceId: string) => componentAction("重置实例覆盖", () => editor.graph.updateNode(instanceId, { instanceOverrides: createInstanceOverrideState() }))

  const createVariableCollection = (name: string) => componentAction("新建变量集合", () => {
    const collection = editor.graph.createCollection(name)
    editor.addCollection(collection)
    return collection.id
  })
  const removeVariableCollection = (id: string) => componentAction("删除变量集合", () => editor.removeCollection(id))
  const renameVariableCollection = (id: string, name: string) => componentAction("重命名变量集合", () => editor.renameCollection(id, name))
  const addVariableMode = (collectionId: string, name: string) => componentAction("新增变量模式", () => editor.addMode(collectionId, name))
  const removeVariableMode = (collectionId: string, modeId: string) => componentAction("删除变量模式", () => editor.removeMode(collectionId, modeId))
  const renameVariableMode = (collectionId: string, modeId: string, name: string) => componentAction("重命名变量模式", () => editor.renameMode(collectionId, modeId, name))
  const setDefaultVariableMode = (collectionId: string, modeId: string) => componentAction("设置默认模式", () => editor.setDefaultMode(collectionId, modeId))
  const createVariable = (collectionId: string, name: string, type: VariableType, value: VariableValue) => componentAction("新建变量", () => {
    const variable = editor.graph.createVariable(name, type, collectionId, value)
    editor.addVariable(variable)
    const collection = editor.graph.variableCollections.get(collectionId)
    const modeId = collection?.defaultModeId
    if (modeId) editor.updateVariableValue(variable.id, modeId, value)
    return variable.id
  })
  const removeVariable = (id: string) => componentAction("删除变量", () => editor.removeVariable(id))
  const renameVariable = (id: string, name: string) => componentAction("重命名变量", () => editor.renameVariable(id, name))
  const updateVariableValue = (id: string, modeId: string, value: VariableValue) => componentAction("编辑变量值", () => editor.updateVariableValue(id, modeId, value))
  const bindNodeVariable = (nodeId: string, field: string, variableId: string) => componentAction("绑定变量", () => {
    if (!/^(fills|strokes)\/\d+\/color$/.test(field) && !["opacity", "visible", "text", "width", "height", "x", "y", "fontSize", "cornerRadius", "itemSpacing", "paddingTop", "paddingBottom", "paddingLeft", "paddingRight", "strokeWeight"].includes(field)) throw new Error("变量绑定字段无效")
    return editor.graph.bindVariable(nodeId, field, variableId)
  })
  const unbindNodeVariable = (nodeId: string, field: string) => componentAction("解除变量绑定", () => editor.graph.unbindVariable(nodeId, field))
  const setNodeVariableMode = (nodeId: string, collectionId: string, modeId: string | null) => componentAction("切换变量模式", () => {
    const node = editor.graph.getNode(nodeId)
    if (!node) return
    const modes = { ...node.variableModes }
    if (modeId) modes[collectionId] = modeId
    else delete modes[collectionId]
    editor.graph.updateNode(nodeId, { variableModes: modes })
  })

  const createLocalStyle = (kind: SharedStyleKind, name: string, sourceNodeId?: string) => componentAction("新建本地样式", () => {
    const source = sourceNodeId ? editor.graph.getNode(sourceNodeId) : editor.graph.getNode(editor.state.currentPageId)
    const parent = internalCanvas(editor.graph)
    const styleId = newSharedStyleId()
    const type = kind === "text" ? "TEXT" : "RECTANGLE"
    const fields = kind === "fill" ? { fills: structuredClone(source?.fills ?? []) } : kind === "stroke" ? { strokes: structuredClone(source?.strokes ?? []) } : kind === "effect" ? { effects: structuredClone(source?.effects ?? []) } : kind === "grid" ? { layoutGrids: structuredClone(source?.layoutGrids ?? []) } : { fontFamily: source?.fontFamily, fontSize: source?.fontSize, fontWeight: source?.fontWeight, textCase: source?.textCase, textDecoration: source?.textDecoration, fills: structuredClone(source?.fills ?? []) }
    const node = editor.graph.createNode(type, parent.id, { name, sharedStyleType: sharedStyleTypeForKind(kind), ...fields })
    node.source.id = styleId
    return { id: styleId, nodeId: node.id, name, type: sharedStyleTypeForKind(kind) }
  })
  const removeLocalStyle = (styleNodeId: string) => componentAction("删除本地样式", () => editor.graph.deleteNode(styleNodeId))
  const applyLocalStyle = (kind: SharedStyleKind, styleId: string, nodeIds: readonly string[]) => componentAction("应用本地样式", () => {
    const style = [...editor.graph.getAllNodes()].find((node) => node.source.id === styleId && node.sharedStyleType === sharedStyleTypeForKind(kind))
    for (const nodeId of nodeIds) {
      const node = editor.graph.getNode(nodeId)
      if (!node || isLayerLocked(nodeId)) continue
      const patch = sharedStylePatch(kind, node, styleId, style ?? null)
      editor.graph.updateNode(nodeId, patch)
      recordInstanceOverride(editor.graph, nodeId, instanceOverrideFields(node, patch))
    }
  })
  const detachLocalStyle = (kind: SharedStyleKind, nodeIds: readonly string[]) => componentAction("解除本地样式", () => nodeIds.forEach((id) => {
    const node = editor.graph.getNode(id)
    if (node && !isLayerLocked(id)) editor.graph.updateNode(id, sharedStyleDetachPatch(kind))
  }))
  const listLocalStyles = (kind: SharedStyleKind) => getSharedStyles(editor.graph, kind)
  const updateLayoutGrids = (nodeId: string, layoutGrids: LayoutGrid[]) => componentAction("编辑布局网格", () => {
    const node = editor.graph.getNode(nodeId)
    if (!node || !isCanvasLayoutContainer(node.type) || isLayerLocked(nodeId)) return
    editor.graph.updateNode(nodeId, { layoutGrids: structuredClone(layoutGrids) })
    recordInstanceOverride(editor.graph, nodeId, instanceOverrideFields(node, { layoutGrids }))
  })
  const importDesignTokensJson = (json: string) => componentAction("导入设计令牌", () => {
    let parsed: unknown
    try { parsed = JSON.parse(json) } catch { throw new Error("设计令牌 JSON 无效") }
    if (!parsed || typeof parsed !== "object") throw new Error("设计令牌 JSON 必须是对象")
    const bundle = readDesignTokens([{ path: "tokens.json", text: json }])
    if (bundle.issues.length) throw new Error("设计令牌文件存在无效引用")
    const plan = planTokenImport(editor.graph, bundle, defaultTokenImportOptions(editor.graph, bundle))
    return editor.importDesignTokens(plan)
  })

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
    fitImport?: CanvasImportFocus,
    preservePluginIncarnation = false
  ): CanvasState {
    const previous = editor.graph
    importViewport.cancel()
    cancelAnimationFrame(animation)
    dirty = false
    domInsertLocked = false
    fontGeneration++
    fontRetries = 0
    ui.replacing = true
    if (!preservePluginIncarnation) {
      pluginIncarnation++
      pluginIncarnationHandler?.(pluginIncarnation)
    }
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
      case "plugin_request":
        if (!pluginRequestHandler) throw new Error("PLUGIN_NOT_FOUND")
        return { pluginResult: await pluginRequestHandler(command) }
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
        setDiagnostics(command.diagnostics ?? ("diagnostics" in loaded ? loaded.diagnostics : []), "scene")
        if (!command.message && diagnostics.items.length) ui.message = diagnostics.items[0].message
        return replace(
          loaded.graph,
          pageRetained ? selection.pageId : loaded.pageId,
          command.durable || revision === 0 ? loaded.revision : Math.max(loaded.revision, revision + 1),
          view,
          command.fitImport,
          command.preservePluginIncarnation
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
        setDiagnostics(diagnostics, "fig")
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
    setPluginRequestHandler(handler: (request: Extract<CanvasCommand, { type: "plugin_request" }>) => Promise<unknown>) {
      pluginRequestHandler = handler
    },
    setPluginIncarnationHandler(handler: (incarnation: number) => void) {
      pluginIncarnationHandler = handler
      handler(pluginIncarnation)
    },
    bumpPluginIncarnation() {
      pluginIncarnation++
      pluginIncarnationHandler?.(pluginIncarnation)
      return pluginIncarnation
    },
    getPluginIncarnation() {
      return pluginIncarnation
    },
    ui,
    view,
    diagnostics,
    setViewSetting,
    addGuide,
    removeGuide,
    toggleGuidesLocked,
    clearGuides,
    getGuideOwners,
    createComponent,
    createComponentSet,
    createInstance,
    detachInstance,
    goToMainComponent,
    focusComponent,
    switchInstanceVariant,
    addVariant,
    duplicateVariant,
    removeVariant,
    setVariantPropertyValue,
    createComponentProperty,
    renameComponentProperty,
    deleteComponentProperty,
    bindComponentProperty,
    exposeComponentProperty,
    setInstanceComponentProperty,
    resetInstanceOverrides,
    createVariableCollection,
    removeVariableCollection,
    renameVariableCollection,
    addVariableMode,
    removeVariableMode,
    renameVariableMode,
    setDefaultVariableMode,
    createVariable,
    removeVariable,
    renameVariable,
    updateVariableValue,
    bindNodeVariable,
    unbindNodeVariable,
    setNodeVariableMode,
    createLocalStyle,
    removeLocalStyle,
    applyLocalStyle,
    detachLocalStyle,
    listLocalStyles,
    updateLayoutGrids,
    importDesignTokensJson,
    setExportSettings,
    executeExport,
    getSliceRegions,
    setSliceRegions,
    removeSliceRegion,
    setVectorRegionFill,
    setNodeEditMirroring,
    updateNodeEditPath,
    convertTextToOutline,
    getPrototypeData,
    setPrototypeData,
    setPrototypeView,
    setPrototypeAction,
    setFlowStartingPoint,
    startPlayMode,
    stopPlayMode,
    navigatePlayMode,
    dismissFontNotice() {
      fontNotice.dismiss()
      ui.fontNotice = []
    },
    isLayerLocked,
    selectLayer,
    mutate,
    runEdit,
    runNodeEdit,
    history,
    execute,
    dispose() {
      disposed = true
      if (typeof window !== "undefined") window.removeEventListener("keydown", onPlayEscape, true)
      pluginRequestHandler = undefined
      pluginIncarnationHandler = undefined
      importViewport.cancel()
      clearTimeout(fontTimer)
      stopFontUpdates()
      stopFontCreates()
      stopFontDeletes()
      stopFontLoads()
      stopHistory()
      stopGradientInvalidation()
      stopMeasurement()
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
