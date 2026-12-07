import { checkCanvasImagePixels } from "../../../../shared/design-canvas-image"
import { randomUUID } from "node:crypto"
import { HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages"
import { DynamicStructuredTool } from "@langchain/core/tools"
import { createMiddleware } from "langchain"
import { z } from "zod"
import {
  DESIGN_CANVAS_PROTOCOL,
  type CanvasAccessFailure, type CanvasBatchRequest, type CanvasBatchResult,
  type CanvasInspection, type CanvasInspectionValue, type CanvasLayoutDiagnostic, type CanvasOperation
} from "../../../../shared/design-canvas"
import { createModelImageBlock } from "../../../models/image-request"
import { checkCanvasLayout } from "./layout-check"
import { locateCanvasSpace } from "./canvas-space"
export { locateCanvasSpace } from "./canvas-space"

export interface CanvasAgentAccess {
  signal: AbortSignal
  inspect(query: CanvasInspection, signal: AbortSignal): Promise<CanvasInspectionValue | CanvasAccessFailure>
  applyBatch(batch: CanvasBatchRequest, signal: AbortSignal, runId: string): Promise<CanvasBatchResult>
  capture(nodeId: string | undefined, signal: AbortSignal): Promise<{ revision: number; bytes: Uint8Array } | CanvasAccessFailure>
}

const SCREENSHOT_TOOL = "canvas_capture_screenshot"
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const MAX_PNG = 2 * 1024 * 1024

// Only the latest screenshot lives in this run's memory. The checkpoint and tool log
// hold an opaque ID. OpenAI-compatible gateways receive pixels in a user content block
// after all tool replies, as the LangChain completions converter drops tool-role images.
export function createCanvasVisionContext() {
  let latest: { id: string; revision: number; url: string } | undefined
  const store = (revision: number, bytes: Uint8Array) => {
    const png = Buffer.from(bytes)
    if (png.length > MAX_PNG || png.length < 24 || !png.subarray(0, 8).equals(PNG_MAGIC))
      throw new Error("画布没有返回有效或有界的 PNG")
    latest = { id: randomUUID(), revision, url: "data:image/png;base64," + png.toString("base64") }
    return latest.id
  }
  const project = (messages: BaseMessage[]) => {
    if (!latest) return messages
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (!ToolMessage.isInstance(message)) break
      if (message.name === SCREENSHOT_TOOL && message.artifact?.canvasScreenshotId === latest.id) {
        return [...messages, new HumanMessage({
          content: [{ type: "text", text: "画布已提交修订 " + latest.revision + " 的验证截图" }, createModelImageBlock(latest.url)]
        })]
      }
    }
    return messages
  }
  return {
    store, project,
    middleware: createMiddleware({
      name: "designCanvasScreenshot",
      wrapModelCall: (request, handler) => handler({ ...request, messages: project(request.messages) })
    })
  }
}

const identifier = z.string().min(1).max(256)
const binding = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/).optional()
const properties = z.object({
  name: z.string().max(4096), x: z.number(), y: z.number(), width: z.number(), height: z.number(),
  text: z.string().max(4096), fontFamily: z.string().max(256), fontSize: z.number(), fontWeight: z.number(),
  textAlignHorizontal: z.enum(["LEFT", "CENTER", "RIGHT", "JUSTIFIED"]), opacity: z.number(),
  visible: z.boolean(), locked: z.boolean(), cornerRadius: z.number(),
  fill: z.string(), stroke: z.string(), strokeWeight: z.number(),
  layoutMode: z.enum(["NONE", "HORIZONTAL", "VERTICAL", "WRAP"]), itemSpacing: z.number(),
  paddingLeft: z.number(), paddingRight: z.number(), paddingTop: z.number(), paddingBottom: z.number(),
  shadow: z.object({ color: z.string(), x: z.number(), y: z.number(), blur: z.number(), kind: z.enum(["DROP_SHADOW", "INNER_SHADOW"]).optional() }),
  fills: z.array(z.object({ color: z.string(), opacity: z.number().optional() })).max(16),
  strokes: z.array(z.object({ color: z.string(), opacity: z.number().optional(), weight: z.number() })).max(16),
  effects: z.array(z.object({ color: z.string(), x: z.number(), y: z.number(), blur: z.number(),
    kind: z.enum(["DROP_SHADOW", "INNER_SHADOW"]).optional() })).max(16)
}).partial().strict()
const creation = { parentId: identifier, binding, properties: properties.optional() }
const variableValue = z.union([z.string().max(4096), z.number(), z.boolean()])
const variableOperations = [
  z.object({ type: z.literal("create_variable_collection"), name: identifier, binding }),
  z.object({ type: z.literal("create_variable_mode"), collectionId: identifier, name: identifier, binding }),
  z.object({ type: z.literal("create_variable"), collectionId: identifier, name: identifier,
    variableType: z.enum(["COLOR", "FLOAT", "BOOLEAN", "STRING"]), value: variableValue, binding }),
  z.object({ type: z.literal("set_variable"), variableId: identifier, modeId: identifier, value: variableValue }),
  z.object({ type: z.literal("bind_variable"), nodeId: identifier, field: identifier, variableId: identifier }),
  z.object({ type: z.literal("apply_variable_mode"), nodeId: identifier, collectionId: identifier, modeId: identifier })
] as const
const operationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("create_frame"), ...creation }),
  z.object({ type: z.literal("create_shape"), ...creation, shape: z.enum(["RECTANGLE", "ELLIPSE", "LINE"]) }),
  z.object({ type: z.literal("create_text"), ...creation, properties: properties.extend({ text: z.string().max(4096) }) }),
  z.object({ type: z.literal("create_vector"), ...creation, svg: z.string().max(256_000) }),
  z.object({ type: z.literal("image_fill"), nodeId: identifier, imageBase64: z.string().max(512_000).optional(),
    assetId: z.string().regex(/^[a-f0-9]{64}$/).optional(), fillIndex: z.number().int().nonnegative().optional() }),
  z.object({ type: z.literal("update_node"), nodeId: identifier, properties }),
  z.object({ type: z.literal("delete_node"), nodeId: identifier }),
  z.object({ type: z.literal("move_node"), nodeId: identifier, parentId: identifier, index: z.number().int().min(0).optional() }),
  z.object({ type: z.literal("duplicate_node"), nodeId: identifier, parentId: identifier.optional(), binding }),
  ...variableOperations
])
const batchFields = { commandId: z.string().regex(/^[\w-]{1,128}$/), baseRevision: z.number().int().nonnegative() }
const query = z.object({ nodeIds: z.array(identifier).min(1).max(100).optional(),
  parentId: identifier.optional(), namePattern: z.string().min(1).max(120).optional(),
  depth: z.number().int().min(0).max(20).optional(), limit: z.number().int().min(1).max(100).default(30) })
const target = z.object({ nodeId: identifier.optional() })

export function createCanvasAgentTools(context: {
  access: CanvasAgentAccess
  runId: string
  signal: AbortSignal
  vision?: ReturnType<typeof createCanvasVisionContext>
  resolveImage?: (assetId: string) => Promise<Uint8Array>
  onLayout?: (diagnostics: CanvasLayoutDiagnostic[], revision: number) => Promise<void> | void
}): DynamicStructuredTool[] {
  const { access } = context
  const signal = (command?: AbortSignal) => AbortSignal.any(
    command ? [access.signal, context.signal, command] : [access.signal, context.signal]
  )
  const sendBatch = async (
    args: { commandId: string; baseRevision: number; operations: z.infer<typeof operationSchema>[] },
    commandSignal?: AbortSignal
  ) => {
    const abort = signal(commandSignal)
    const operations: CanvasOperation[] = []
    for (const op of args.operations) {
      abort.throwIfAborted()
      if (op.type !== "image_fill") { operations.push(op); continue }
      if (Boolean(op.assetId) === Boolean(op.imageBase64))
        throw new Error("图片填充须提供一个 assetId 或旧格式 imageBase64")
      let bytes: Uint8Array
      if (op.assetId) {
        if (!context.resolveImage) throw new Error("本次运行未授权使用该图片")
        bytes = await context.resolveImage(op.assetId)
      } else {
        const base64 = op.imageBase64!
        const decoded = Buffer.from(base64, "base64")
        if (decoded.toString("base64").replace(/=+$/, "") !== base64.replace(/=+$/, "") ||
          !/^[a-zA-Z0-9+/]+={0,2}$/.test(base64)) throw new Error("图片编码无效")
        bytes = Uint8Array.from(decoded)
      }
      checkCanvasImagePixels(bytes)
      operations.push({ type: "image_fill", nodeId: op.nodeId, bytes, fillIndex: op.fillIndex })
    }
    return access.applyBatch({ ...args, protocol: DESIGN_CANVAS_PROTOCOL, operations }, abort, context.runId)
  }

  return [
    new DynamicStructuredTool({
      name: "canvas_get_state", description: "Read the committed revision, active page, artboards and counts. Call before editing.",
      schema: z.object({}),
      func: async (_args, _manager, config) => {
        const value = await access.inspect({ kind: "state" }, signal(config?.signal))
        if ("status" in value) return value
        const summary = { status: "ok", ...value }
        delete summary.occupiedBounds
        return summary
      }
    }),
    new DynamicStructuredTool({
      name: "canvas_get_selection", description: "Read selected editable layers and their geometry and style properties.",
      schema: z.object({}),
      func: async (_args, _manager, config) => {
        const value = await access.inspect({ kind: "selection" }, signal(config?.signal))
        return "status" in value ? value : { status: "ok", ...value }
      }
    }),
    new DynamicStructuredTool({
      name: "canvas_read_nodes", description: "Read at most limit matching nodes. namePattern is a case-insensitive literal substring. Depth 0 reads immediate children.",
      schema: query,
      func: async (args, _manager, config) => {
        const value = await access.inspect({ ...args, kind: "nodes" }, signal(config?.signal))
        return "status" in value ? value : { status: "ok", ...value }
      }
    }),
    new DynamicStructuredTool({
      name: "canvas_locate_space", description: "Find an unoccupied rectangle on the current page before drawing a new artboard.",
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
      name: "canvas_batch_edit", description: "Apply 1–25 operations atomically using baseRevision. Use assetId for an attached image. Set binding on a creation, then use $binding in an ID field later in the same batch. Success persists one undo step.",
      schema: z.object({ ...batchFields, operations: z.array(operationSchema).min(1).max(25) }),
      func: (args, _manager, config) => sendBatch(args, config?.signal)
    }),
    new DynamicStructuredTool({
      name: "canvas_apply_variables", description: "Atomically create or update collections, modes, variables and bindings. Pass COLOR as hex, FLOAT as a number, BOOLEAN as a boolean, STRING as text. Supports the same CAS and $binding rules.",
      schema: z.object({ ...batchFields, operations: z.array(z.discriminatedUnion("type", variableOperations)).min(1).max(25) }),
      func: (args, _manager, config) => sendBatch(args, config?.signal)
    }),
    new DynamicStructuredTool({
      name: "canvas_check_layout", description: "Inspect committed Auto Layout, clipping, overflow, overlap and truncation. Omit nodeId to check the current page.",
      schema: target,
      func: async ({ nodeId }, _manager, config) => {
        const value = await access.inspect({ kind: "layout", nodeId }, signal(config?.signal))
        if ("status" in value) return value
        const diagnostics = checkCanvasLayout(value.layout ?? [], { nodeId })
        await context.onLayout?.(diagnostics, value.revision)
        return { status: "ok", revision: value.revision, diagnostics, truncated: value.truncated ?? false }
      }
    }),
    new DynamicStructuredTool({
      name: SCREENSHOT_TOOL, description: "Capture a bounded PNG of a committed layer, frame or page. Models with image input receive a visual reference.",
      schema: target, responseFormat: "content_and_artifact",
      func: async ({ nodeId }, _manager, config) => {
        if (!context.vision) return [JSON.stringify({ status: "skipped", reason: "model_lacks_vision" }), null]
        const value = await access.capture(nodeId, signal(config?.signal))
        if ("status" in value) return [JSON.stringify(value), null]
        const canvasScreenshotId = context.vision.store(value.revision, value.bytes)
        return [JSON.stringify({ status: "ok", revision: value.revision, mimeType: "image/png", bytes: value.bytes.byteLength }),
          { canvasScreenshotId }]
      }
    })
  ]
}
