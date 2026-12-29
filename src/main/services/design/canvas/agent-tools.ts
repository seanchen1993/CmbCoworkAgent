import { checkCanvasImagePixels } from "../../../../shared/design-canvas-image"
import { DynamicStructuredTool } from "@langchain/core/tools"
import { z } from "zod"
import {
  CANVAS_BATCH_LIMIT, CANVAS_SECTION_BATCH_LIMIT, CANVAS_BATCH_MAX_BYTES, DESIGN_CANVAS_PROTOCOL,
  CANVAS_LAYOUT_MODES, CANVAS_GRID_TRACK_SIZINGS, CANVAS_MAX_GRID_TRACKS, isCanvasGridTrack,
  CANVAS_PAINT_TARGETS, isCanvasPaintInput, type CanvasPaintInput, type CanvasStrokeInput,
  type CanvasAccessFailure, type CanvasBatchRequest, type CanvasBatchResult,
  type CanvasInspection, type CanvasInspectionValue, type CanvasLayoutDiagnostic, type CanvasOperation
} from "../../../../shared/design-canvas"
import { scanCanvasLayout } from "./layout-check"
import { canvasTextPrefix, type createCanvasDocumentStore } from "./context-documents"
import { REFERENCE_TOOL, SCREENSHOT_TOOL, canvasCropSchema, type createCanvasVisionContext } from "./vision"
import { DesignContextError } from "../context-meter"
import { locateCanvasLayout, locateCanvasSpace } from "./canvas-space"
import {
  normalizeCanvasViewPlan,
  type CanvasLayoutPlan,
  type CanvasPlanningProfile,
  type CanvasViewPlan,
  type CanvasViewPlanDraftItem
} from "../../../../shared/design-canvas-plan"
export { createCanvasVisionContext } from "./vision"
export { locateCanvasSpace } from "./canvas-space"

export interface CanvasAgentAccess {
  signal: AbortSignal
  inspect(query: CanvasInspection, signal: AbortSignal): Promise<CanvasInspectionValue | CanvasAccessFailure>
  applyBatch(batch: CanvasBatchRequest, signal: AbortSignal, runId: string): Promise<CanvasBatchResult>
  capture(nodeId: string | undefined, signal: AbortSignal): Promise<{ revision: number; bytes: Uint8Array } | CanvasAccessFailure>
}

const identifier = z.string().min(1).max(256)
const nodeReference = z.string().regex(/^(?:\$[a-zA-Z][a-zA-Z0-9_]{0,63}|[^$\s].{0,255})$/)
// Zod's nullable/refinement schemas become `anyOf` or an unsupported custom
// JSON Schema in the provider tool definition. Keep the wire shape opaque and
// validate this optional field before strict operation parsing below.
const wireNodeReference = z.any()
const binding = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/).optional()
const gridTrack = z.object({ sizing: z.enum(CANVAS_GRID_TRACK_SIZINGS), value: z.number() })
  .strict().refine(isCanvasGridTrack)
const canvasPaint = z.custom<CanvasPaintInput>(value => isCanvasPaintInput(value), "无效的填充")
const canvasStroke = z.custom<CanvasStrokeInput>(value => isCanvasPaintInput(value, true), "无效的描边")
const paintIndex = z.number().int().nonnegative().max(50_000)
const properties = z.object({
  name: z.string().max(4096), x: z.number(), y: z.number(), width: z.number(), height: z.number(),
  text: z.string().max(4096), fontFamily: z.string().max(256), fontSize: z.number(), fontWeight: z.number(),
  textAlignHorizontal: z.enum(["LEFT", "CENTER", "RIGHT", "JUSTIFIED"]), opacity: z.number(),
  visible: z.boolean(), locked: z.boolean(), cornerRadius: z.number(),
  fill: z.string(), stroke: z.string(), strokeWeight: z.number(),
  layoutMode: z.enum(CANVAS_LAYOUT_MODES), itemSpacing: z.number(),
  gridTemplateRows: z.array(gridTrack).min(1).max(CANVAS_MAX_GRID_TRACKS),
  gridTemplateColumns: z.array(gridTrack).min(1).max(CANVAS_MAX_GRID_TRACKS),
  gridRowGap: z.number().min(0).max(16_384), gridColumnGap: z.number().min(0).max(16_384),
  paddingLeft: z.number(), paddingRight: z.number(), paddingTop: z.number(), paddingBottom: z.number(),
  shadow: z.object({ color: z.string(), x: z.number(), y: z.number(), blur: z.number(), kind: z.enum(["DROP_SHADOW", "INNER_SHADOW"]).optional() }),
  fills: z.array(canvasPaint).max(16),
  strokes: z.array(canvasStroke).max(16),
  effects: z.array(z.object({ color: z.string(), x: z.number(), y: z.number(), blur: z.number(),
    kind: z.enum(["DROP_SHADOW", "INNER_SHADOW"]).optional() })).max(16)
}).partial().strict()
const creation = { parentId: identifier, binding, properties: properties.optional() }
const variableValue = z.union([z.string().max(4096), z.number(), z.boolean()])
const variableOperations = [
  z.object({ type: z.literal("create_variable_collection"), name: identifier, binding }).strict(),
  z.object({ type: z.literal("create_variable_mode"), collectionId: identifier, name: identifier, binding }).strict(),
  z.object({ type: z.literal("create_variable"), collectionId: identifier, name: identifier,
    variableType: z.enum(["COLOR", "FLOAT", "BOOLEAN", "STRING"]), value: variableValue, binding }).strict(),
  z.object({ type: z.literal("set_variable"), variableId: identifier, modeId: identifier, value: variableValue }).strict(),
  z.object({ type: z.literal("bind_variable"), nodeId: identifier, field: identifier, variableId: identifier }).strict(),
  z.object({ type: z.literal("apply_variable_mode"), nodeId: identifier, collectionId: identifier, modeId: identifier }).strict()
] as const
const operationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("create_frame"), ...creation }).strict(),
  z.object({ type: z.literal("create_shape"), ...creation, shape: z.enum(["RECTANGLE", "ELLIPSE", "LINE"]) }).strict(),
  z.object({ type: z.literal("create_text"), ...creation, properties: properties.extend({ text: z.string().max(4096) }) }).strict(),
  z.object({ type: z.literal("create_vector"), ...creation, svg: z.string().max(256_000) }).strict(),
  z.object({ type: z.literal("image_fill"), nodeId: identifier, imageBase64: z.string().max(512_000).optional(),
    assetId: z.string().regex(/^[a-f0-9]{64}$/).optional(), fillIndex: z.number().int().nonnegative().optional() }).strict(),
  z.object({ type: z.literal("update_paint"), nodeId: identifier, target: z.enum(CANVAS_PAINT_TARGETS),
    index: paintIndex, runIndex: paintIndex.optional(), paint: z.union([canvasPaint, canvasStroke, z.null()])
  }).strict().superRefine(({ target, runIndex, paint }, ctx) => {
    if ((target === "style_run_fills") !== (runIndex !== undefined))
      ctx.addIssue({ code: "custom", path: ["runIndex"], message: "仅文本样式段需要 runIndex" })
    if (paint !== null && !isCanvasPaintInput(paint, target === "strokes"))
      ctx.addIssue({ code: "custom", path: ["paint"], message: "绘制属性与目标类型不匹配" })
  }),
  z.object({ type: z.literal("update_node"), nodeId: identifier, properties }).strict(),
  z.object({ type: z.literal("set_prototype_link"), nodeId: nodeReference, targetNodeId: nodeReference.nullable() }).strict(),
  z.object({ type: z.literal("delete_node"), nodeId: identifier }).strict(),
  z.object({ type: z.literal("move_node"), nodeId: identifier, parentId: identifier, index: z.number().int().min(0).optional() }).strict(),
  z.object({ type: z.literal("duplicate_node"), nodeId: identifier, parentId: identifier.optional(), binding }).strict(),
  ...variableOperations
])
const sectionId = z.string().regex(/^[\w-]{1,64}$/)
const batchFields = {
  commandId: z.string().regex(/^[\w-]{1,128}$/), baseRevision: z.number().int().nonnegative(),
  sectionId: sectionId.optional()
}
const wireOperation = z.object({
  type: z.enum(operationSchema.options.map((variant) => variant.shape.type.value)),
  properties: properties.omit({
    gridTemplateRows: true, gridTemplateColumns: true, gridRowGap: true, gridColumnGap: true,
    fills: true, strokes: true, effects: true, shadow: true
  }).catchall(z.unknown()).optional().describe("Grid: gridTemplateRows/Columns [{sizing:FIXED|FR|AUTO,value}], gridRowGap/gridColumnGap. Also accepts fills, strokes, effects and shadow."),
  target: z.enum(CANVAS_PAINT_TARGETS).optional(),
  runIndex: paintIndex.optional(),
  paint: z.unknown().optional().describe("update_paint: null removes; SOLID {color}; GRADIENT_LINEAR/RADIAL/ANGULAR/DIAMOND (prefix GRADIENT_) {type,gradientStops:[{position,color:{r,g,b,a}}],gradientTransform:{m00,m01,m02,m10,m11,m12}}; strokes require weight."),
  parentId: identifier.optional(), nodeId: identifier.optional(), binding,
  targetNodeId: wireNodeReference.optional(),
  shape: z.enum(["RECTANGLE", "ELLIPSE", "LINE"]).optional(),
  svg: z.string().max(256_000).optional(), imageBase64: z.string().max(512_000).optional(),
  assetId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  fillIndex: z.number().int().nonnegative().optional(), index: z.number().int().nonnegative().optional(),
  collectionId: identifier.optional(), modeId: identifier.optional(), variableId: identifier.optional(),
  name: identifier.optional(), field: identifier.optional(),
  variableType: z.enum(["COLOR", "FLOAT", "BOOLEAN", "STRING"]).optional(),
  value: z.unknown().optional().describe("String, number or boolean, per variableType")
}).strict()
const wireBatch = z.object({ ...batchFields, operations: z.array(wireOperation).min(1).max(CANVAS_SECTION_BATCH_LIMIT) })
const variableTypes = new Set<string>(variableOperations.map((variant) => variant.shape.type.value))

export function canvasToolProgressArgs(name: string, args: Record<string, unknown>) {
  if ((name === "canvas_batch_edit" || name === "canvas_apply_variables") && Array.isArray(args.operations))
    return { operationCount: args.operations.length }
  if (name === "canvas_plan_sections" && Array.isArray(args.sections))
    return { sectionCount: args.sections.length }
  if (name === "canvas_plan_views" && Array.isArray(args.items))
    return { viewCount: args.items.length }
  if (name === "canvas_plan_layout") return { layout: true }
  return undefined
}

const query = z.object({ nodeIds: z.array(identifier).min(1).max(100).optional(),
  parentId: identifier.optional(), namePattern: z.string().min(1).max(120).optional(),
  depth: z.number().int().min(0).max(20).optional(), limit: z.number().int().min(1).max(100).default(12),
  offset: z.number().int().nonnegative().optional(), detail: z.boolean().optional(),
  textOffset: z.number().int().nonnegative().optional() })
const target = z.object({ nodeId: identifier.optional() })

function nodePage(nodes: CanvasInspectionValue["nodes"]) {
  const page: NonNullable<typeof nodes> = []
  let bytes = 0
  for (const node of nodes ?? []) {
    const size = Buffer.byteLength(JSON.stringify(node)) + 1
    if (bytes + size > 1200 && page.length) break
    page.push(node)
    bytes += size
  }
  return page
}

export function canvasModelToolNames(
  tools: DynamicStructuredTool[],
  options: { vision?: boolean } = {}
): string[] {
  return tools
    .filter(({ name }) =>
      name !== "canvas_apply_variables" &&
      (options.vision !== false || (name !== SCREENSHOT_TOOL && name !== REFERENCE_TOOL))
    )
    .map(({ name }) => name)
}

export function createCanvasAgentTools(context: {
  access: CanvasAgentAccess
  runId: string
  signal: AbortSignal
  vision?: ReturnType<typeof createCanvasVisionContext>
  resolveImage?: (assetId: string) => Promise<Uint8Array>
  documents?: ReturnType<typeof createCanvasDocumentStore>
  onPlan?: (sections: string[], referenceNotes?: string) => boolean
  planningProfile?: CanvasPlanningProfile
  requiresInitialViewPlan?: boolean
  hasActiveSelection?: boolean
  pageId?: string
  initialViewPlan?: CanvasViewPlan
  initialLayoutPlan?: CanvasLayoutPlan
  completedSections?: () => ReadonlySet<string>
  onViewPlan?: (plan: CanvasViewPlan) => boolean
  onLayoutPlan?: (plan: CanvasLayoutPlan) => boolean
  allowSection?: (sectionId: string) => boolean
  onLayout?: (diagnostics: CanvasLayoutDiagnostic[], revision: number, complete: boolean) => Promise<void> | void
}): DynamicStructuredTool[] {
  const { access } = context
  let viewPlan = context.initialViewPlan
  let layoutPlan = context.initialLayoutPlan
  let currentPageId = context.pageId
  const signal = (command?: AbortSignal) => AbortSignal.any(
    command ? [access.signal, context.signal, command] : [access.signal, context.signal]
  )
  const sendBatch = async (
    args: z.infer<typeof wireBatch>,
    commandSignal?: AbortSignal
  ) => {
    const abort = signal(commandSignal)
    const invalid = (message: string) => new DesignContextError("tool_arguments", message)
    const limit = args.sectionId ? CANVAS_SECTION_BATCH_LIMIT : CANVAS_BATCH_LIMIT
    if (args.operations.length > limit || Buffer.byteLength(JSON.stringify(args.operations)) > CANVAS_BATCH_MAX_BYTES)
      throw invalid("画布操作批次超出大小限制")
    if (args.sectionId && context.allowSection && !context.allowSection(args.sectionId))
      throw invalid("请先登记区块或使用已登记的区块 ID")
    const topLevelFrameCount = args.operations.filter((operation) =>
      operation.type === "create_frame" && Boolean(currentPageId) && operation.parentId === currentPageId
    ).length
    const requiresPlan = Boolean(
      context.requiresInitialViewPlan ||
      (context.planningProfile === "requirement-prototype" && !context.hasActiveSelection && topLevelFrameCount >= 2)
    )
    if (requiresPlan) {
      if (!viewPlan || !layoutPlan || layoutPlan.pageId !== currentPageId)
        throw invalid("请先在当前页面调用 canvas_plan_views 和 canvas_plan_layout，再创建多视图画板")
      const shellIds = new Set(layoutPlan.shells
        .filter((shell) => shell.parentId === currentPageId).map((shell) => shell.viewId))
      const missing = viewPlan.items.find((item) => !shellIds.has(item.id))
      if (missing) throw invalid(`视图 ${missing.id} 尚未完成当前页面布局，请重新调用 canvas_plan_layout`)
    }
    let assetBytes = 0
    const operations: CanvasOperation[] = []
    const usedBindings = new Set(args.operations.map((operation) => operation.binding).filter((value): value is string => Boolean(value)))
    for (const [index, operation] of args.operations.entries()) {
      abort.throwIfAborted()
      if ("targetNodeId" in operation && operation.targetNodeId !== null && operation.targetNodeId !== undefined &&
        !nodeReference.safeParse(operation.targetNodeId).success)
        throw invalid(`操作 ${index + 1} 的 targetNodeId 必须是字符串或 null`)
      const parsed = operationSchema.safeParse(operation)
      if (!parsed.success) throw invalid("操作 " + (index + 1) + " (" + operation.type + "): " +
        parsed.error.issues.map((issue) => issue.path.join(".") + " " + issue.message).join("; ").slice(0, 500))
      const op = parsed.data
      if (op.type !== "image_fill") {
        operations.push(op)
        // The planning tools use the shell title as the stable bridge between
        // CanvasLayoutPlan and the frame created in this batch. Persist the
        // view role immediately after the frame is created, while `$binding`
        // still resolves to the newly-created node inside the same batch.
        if (op.type === "create_frame" && op.parentId === currentPageId && layoutPlan) {
          const shell = layoutPlan.shells.find((candidate) =>
            candidate.parentId === currentPageId && candidate.title === op.properties?.name
          )
          if (shell) {
            let bindingName = op.binding ?? (shell.viewId.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^[^a-zA-Z]+/, "v_") || `view_${shell.viewId}`)
            const baseBindingName = bindingName
            let bindingSuffix = 2
            if (op.binding && usedBindings.has(bindingName))
              throw invalid(`绑定名 ${bindingName} 在同一批次中重复，请使用唯一 binding`)
            while (usedBindings.has(bindingName)) bindingName = `${baseBindingName}_${bindingSuffix++}`
            if (!op.binding || bindingName !== op.binding) {
              // The parsed operation is mutable and remains structurally
              // compatible with CanvasOperation. The adapter resolves this
              // binding for the following metadata operation.
              ;(op as typeof op & { binding: string }).binding = bindingName || `view_${shell.viewId}`
            }
            usedBindings.add(bindingName)
            const viewItem = viewPlan?.items.find((item) => item.id === shell.viewId)
            operations.push({
              type: "set_prototype_view",
              nodeId: `$${op.binding}`,
              metadata: {
                version: 1,
                planId: shell.viewId,
                kind: viewItem?.kind ?? (shell.overlay?.kind ?? "screen"),
                ...(shell.baseScreenId ? { baseScreenId: shell.baseScreenId } : {}),
                ...(viewItem?.triggerLabel || shell.overlay?.anchorLabel
                  ? { triggerLabel: viewItem?.triggerLabel ?? shell.overlay?.anchorLabel }
                  : {}),
                ...(shell.overlay?.anchorRect ? { anchorRect: shell.overlay.anchorRect } : {}),
                ...(shell.overlay ? { backdrop: shell.overlay.backdrop } : {}),
              }
            })
          }
        }
        continue
      }
      if (Boolean(op.assetId) === Boolean(op.imageBase64))
        throw invalid("图片填充须提供一个 assetId 或旧格式 imageBase64")
      let bytes: Uint8Array
      if (op.assetId) {
        if (!context.resolveImage) throw new Error("本次运行未授权使用该图片")
        bytes = await context.resolveImage(op.assetId)
      } else {
        const base64 = op.imageBase64!
        const decoded = Buffer.from(base64, "base64")
        if (decoded.toString("base64").replace(/=+$/, "") !== base64.replace(/=+$/, "") ||
          !/^[a-zA-Z0-9+/]+={0,2}$/.test(base64)) throw invalid("图片编码无效")
        bytes = Uint8Array.from(decoded)
      }
      assetBytes += bytes.byteLength
      if (assetBytes > 8 * CANVAS_BATCH_MAX_BYTES) throw invalid("单批画布图片超过 8 MiB")
      checkCanvasImagePixels(bytes)
      operations.push({ type: "image_fill", nodeId: op.nodeId, bytes, fillIndex: op.fillIndex })
    }
    if (operations.length > limit || Buffer.byteLength(JSON.stringify(operations)) > CANVAS_BATCH_MAX_BYTES)
      throw invalid(`注入原型视图元数据后批次超过 ${limit} 个操作或大小限制，请拆分画布批次`)
    return access.applyBatch({ ...args, protocol: DESIGN_CANVAS_PROTOCOL, operations }, abort, context.runId)
  }

  const tools: DynamicStructuredTool[] = [
    new DynamicStructuredTool({
      name: "canvas_get_state", description: "Read revision, page, artboards, and counts.",
      schema: z.object({ list: z.enum(["pages", "artboards", "variables", "collections"]).optional(),
        offset: z.number().int().nonnegative().optional() }),
      func: async ({ list, offset = 0 }, _manager, config) => {
        const value = await access.inspect({ kind: "state" }, signal(config?.signal))
        if ("status" in value) return value
        const { pageId, revision, nodeCount, artboardCount, artboards, pages, variables, selection } = value
        currentPageId = pageId
        const base = { status: "ok", pageId, revision, nodeCount, artboardCount }
        if (list) {
          const items = { pages, artboards, variables: variables?.variables, collections: variables?.collections }[list] ?? []
          const count = list === "collections" ? 1 : 8
          return { ...base, items: items.slice(offset, offset + count), nextOffset: offset + count < items.length ? offset + count : null }
        }
        return { ...base, artboards: artboards?.slice(0, 12).map((board) => ({ ...board, name: canvasTextPrefix(board.name, 72) })),
          selection: selection?.slice(0, 12), pages: pages?.length, variables: variables?.variables.length,
          collections: variables?.collections.length,
          plannedViews: viewPlan ? {
            planned: viewPlan.items.length,
            completed: viewPlan.items.filter((item) => context.completedSections?.().has(item.id)).length,
            pending: viewPlan.items.filter((item) => !context.completedSections?.().has(item.id)).map((item) => item.id).slice(0, 24)
          } : undefined }
      }
    }),
    new DynamicStructuredTool({
      name: "canvas_get_selection", description: "Read selected layers.",
      schema: z.object({}),
      func: async (_args, _manager, config) => {
        const value = await access.inspect({ kind: "selection" }, signal(config?.signal))
        if ("status" in value) return value
        const nodes = nodePage(value.nodes)
        return { ...value, status: "ok", selection: value.selection?.slice(0, 24), nodes,
          truncated: Boolean(value.truncated || (value.nodes?.length ?? 0) > nodes.length || (value.selection?.length ?? 0) > 24) }
      }
    }),
    new DynamicStructuredTool({
      name: "canvas_read_nodes", description: "Read matching nodes. Detail: up to 3 IDs; page via nextOffset or nextTextOffset.",
      schema: query,
      func: async (args, _manager, config) => {
        if (args.detail && (!args.nodeIds?.length || args.nodeIds.length > 3) ||
            args.textOffset !== undefined && (!args.detail || args.nodeIds?.length !== 1))
          throw new DesignContextError("tool_arguments", "详情最多读取 3 个指定 ID。读取文本续页时请指定一个 ID。")
        const value = await access.inspect({ ...args, kind: "nodes" }, signal(config?.signal))
        if ("status" in value) return value
        const nodes = nodePage(value.nodes)
        const nextOffset = nodes.length < (value.nodes?.length ?? 0) ? (args.offset ?? 0) + nodes.length : value.nextOffset
        return { ...value, status: "ok", nodes, nextOffset, truncated: nextOffset !== undefined }
      }
    }),
    new DynamicStructuredTool({
      name: "canvas_locate_space", description: "Find free rectangle for a new artboard.",
      schema: z.object({ width: z.number().positive().max(16_384), height: z.number().positive().max(16_384),
        padding: z.number().min(0).max(1024).optional() }),
      func: async ({ width, height, padding }, _manager, config) => {
        const value = await access.inspect({ kind: "state" }, signal(config?.signal))
        if ("status" in value) return value
        const position = locateCanvasSpace(value.occupiedBounds ?? [], width, height, padding)
        return position ? { status: "ok", ...position, pageId: value.pageId, revision: value.revision }
          : { status: "no_space", pageId: value.pageId, revision: value.revision }
      }
    }),
    new DynamicStructuredTool({
      name: "canvas_batch_edit", description: "Atomic CAS edit (1 undo step; max 80 ops with sectionId, else 25). Use $binding and assetId.",
      schema: wireBatch,
      func: (args, _manager, config) => sendBatch(args, config?.signal)
    }),
    new DynamicStructuredTool({
      name: "canvas_check_layout", description: "Inspect Auto Layout, clipping, overflow, overlap, and truncation.",
      schema: target,
      func: async ({ nodeId }, _manager, config) => {
        const value = await access.inspect({ kind: "layout", nodeId }, signal(config?.signal))
        if ("status" in value) return value
        if (nodeId && !value.layout?.some((node) => node.id === nodeId))
          return { status: "not_found", revision: value.revision }
        const { diagnostics, counts, scanTruncated } = scanCanvasLayout(value.layout ?? [], {
          pageId: value.pageId, nodeId, limit: 6, plannedLayout: layoutPlan
        })
        const truncated = Boolean(value.truncated || scanTruncated)
        if (!nodeId || nodeId === value.pageId)
          await context.onLayout?.(diagnostics, value.revision, !truncated && counts.error === 0)
        return { status: "ok", revision: value.revision, counts, truncated,
          diagnosticsTruncated: counts.error + counts.warning > diagnostics.length,
          diagnostics: diagnostics.map(({ nodeId, relatedNodeId, kind, severity, bounds }) => ({
            nodeId, relatedNodeId, kind, severity, bounds
          })) }
      }
    })
  ]
  if (context.documents) tools.push(new DynamicStructuredTool({
    name: "canvas_read_document", description: "Read requirement or DESIGN.md page (1-based section or cursor).",
    schema: z.object({ documentId: identifier, section: z.number().int().positive().optional(),
      cursor: z.number().int().nonnegative().optional() }),
    func: async ({ documentId, section, cursor }) => context.documents!.read(documentId, section, cursor)
  }))
  if (context.onViewPlan) tools.push(new DynamicStructuredTool({
    name: "canvas_plan_views",
    description: "Plan screens, overlays and compact state matrices.",
    schema: z.object({
      items: z.array(z.object({
        id: sectionId,
        title: z.string().min(1).max(256),
        kind: z.enum(["screen", "dialog", "drawer", "popover", "menu", "state_matrix", "module"]),
        baseScreenId: sectionId.optional(),
        triggerLabel: z.string().max(128).optional(),
        dedupeKey: z.string().max(256).optional(),
        width: z.number().positive().max(16_384).optional(),
        height: z.number().positive().max(16_384).optional(),
        presentation: z.enum(["artboard", "nested"]).optional()
      }).strict()).min(1).max(24)
    }).strict(),
    func: async ({ items }: { items: CanvasViewPlanDraftItem[] }) => {
      let plan: CanvasViewPlan
      try {
        plan = normalizeCanvasViewPlan({
          profile: context.planningProfile ?? "default",
          items,
          existing: viewPlan
        })
      } catch (error) {
        throw new DesignContextError("tool_arguments", error instanceof Error ? error.message : String(error))
      }
      if (!context.onViewPlan!(plan)) return { status: "plan_already_set", items: plan.items.length }
      viewPlan = plan
      return { status: "ok", profile: plan.profile, items: plan.items.length, views: plan.items }
    }
  }))
  if (context.onLayoutPlan) tools.push(new DynamicStructuredTool({
    name: "canvas_plan_layout",
    description: "Return planned frame specs for canvas_batch_edit.",
    schema: z.object({}).strict(),
    func: async (_args, _manager, config) => {
      if (!viewPlan) throw new DesignContextError("tool_arguments", "请先调用 canvas_plan_views")
      const value = await access.inspect({ kind: "state" }, signal(config?.signal))
      if ("status" in value) return value
      currentPageId = value.pageId
      const existingShells = layoutPlan?.pageId === value.pageId ? layoutPlan.shells : []
      const plan = locateCanvasLayout(
        value.occupiedBounds ?? [], viewPlan.items, value.pageId, value.revision, existingShells
      )
      if (!plan) return { status: "no_space", pageId: value.pageId, baseRevision: value.revision }
      if (!context.onLayoutPlan!(plan)) return { status: "layout_already_set", ...plan }
      layoutPlan = plan
      return { status: "ok", ...plan }
    }
  }))
  if (context.onPlan) tools.push(new DynamicStructuredTool({
    name: "canvas_plan_sections", description: "Register section IDs before multi-section edits.",
    schema: z.object({ sections: z.array(sectionId).min(1).max(24), referenceNotes: z.string().max(480).optional() }),
    func: async ({ sections, referenceNotes }: { sections: string[]; referenceNotes?: string }) => ({
      status: context.onPlan!([...new Set(sections)], referenceNotes && canvasTextPrefix(referenceNotes, 720)) ? "ok" : "plan_already_set"
    })
  }))

  // Keep the legacy alias callable for integrations. The runtime allowlist omits it.
  tools.push(new DynamicStructuredTool({
    name: "canvas_apply_variables", description: "Compatibility alias for variable operations.",
    schema: wireBatch,
    func: (args, _manager, config) => {
      if (args.operations.some((op) => !variableTypes.has(op.type)))
        throw new DesignContextError("tool_arguments", "此工具仅支持变量操作")
      return sendBatch(args, config?.signal)
    }
  }))
  const vision = context.vision
  tools.push(new DynamicStructuredTool({
    name: SCREENSHOT_TOOL, description: "Capture committed canvas PNG.",
    schema: target, responseFormat: "content_and_artifact",
    func: async ({ nodeId }, _manager, config) => {
      if (!vision) return [JSON.stringify({ status: "skipped", reason: "model_lacks_vision" }), null]
      const value = await access.capture(nodeId, signal(config?.signal))
      if ("status" in value) return [JSON.stringify(value), null]
      const canvasScreenshotId = vision.store(value.revision, value.bytes)
      return [JSON.stringify({ status: "ok", revision: value.revision, mimeType: "image/png", bytes: value.bytes.byteLength }),
        { canvasScreenshotId }]
    }
  }))
  if (vision?.reference) {
    tools.push(new DynamicStructuredTool({
      name: REFERENCE_TOOL, description: "Re-fetch reference image or normalized crop.",
      schema: z.object({ crop: canvasCropSchema.optional() }), responseFormat: "content_and_artifact",
      func: async ({ crop }) => {
        const image = await vision.reference!(crop)
        return [JSON.stringify({ status: "ok", width: image.width, height: image.height, crop }),
          { canvasReferenceId: vision.storeReference(image.url) }]
      }
    }))
  }
  return tools
}
