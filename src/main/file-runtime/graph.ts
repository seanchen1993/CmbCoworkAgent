import { checkFileInputBytes, FileInputLimitError } from "../../shared/file-program-limits"
import { randomUUID } from "node:crypto"
import { inputFormat } from "./files"
import type { BrowserWindow } from "electron"
import { AIMessage } from "@langchain/core/messages"
import { createMiddleware, tool } from "langchain"
import { z } from "zod"
import type { ApprovalDecision, ApprovalRequest } from "../types"
import type { InlineDocuments } from "../desktop-reader/inline"
import type { AttachmentSkills } from "../agent/attachment-skills"
import type { ResolvedModelConfig } from "../models/registry"
import { executeTask, runtimeAvailable } from "./ipc"
import type { Material } from "./session"

export type FileTurn = {
  owner: BrowserWindow
  threadId: string
  modelId: string
  question: string
  source: "desktop" | "bot"
  hasInputs: boolean
  check: () => void
  started?: boolean
}
type Scope = { listed: Set<number>; projections: { position: number; text: string }[] }
type Binding = {
  turn: FileTurn
  docs?: InlineDocuments
  scope?: () => Scope
  skills?: AttachmentSkills
  signal?: AbortSignal
  model: ResolvedModelConfig
  check: (headers?: Headers) => void
  approve: (
    request: ApprovalRequest,
    signal: AbortSignal,
    ownerId: number
  ) => Promise<ApprovalDecision>
}
const name = "load_workspace_dependencies"
const schema = z.strictObject({
  positions: z.array(z.int().positive()).max(32),
  start: z.boolean()
})
const denied =
  "文件请求与本轮可用范围不匹配或已失效，请核对位置和当前选区。不要改用 shell 或其他工具重试。"

// Never accept a path, script, user prompt or delivery address from graph state.
// Original loaders are sealed by QaHistory. All other sources get only the
// text that the current reader already projected for this model and member.
export function planMaterials(
  turn: FileTurn,
  docs: InlineDocuments | undefined,
  scope: Scope | undefined,
  positions: number[]
) {
  if (!docs) {
    if (turn.source !== "desktop" || turn.hasInputs || positions.length) throw Error("missing")
    return { description: "不使用任何已有文件", load: async () => [] as Material[] }
  }
  if (
    !positions.length ||
    new Set(positions).size !== positions.length ||
    docs.incompleteBatch ||
    turn.threadId !== docs.threadId ||
    turn.modelId !== docs.modelId ||
    docs.source !== turn.source
  )
    throw Error("scope")
  const entries = positions.map((position) => {
    const file = docs.files.find((f) => f.position === position)
    if (!file || !scope?.listed.has(position)) throw Error("missing")
    const original = turn.source === "desktop" && file.unscanned && !!docs.authorizedOriginal
    const records = scope.projections.filter((p) => p.position === position).map((p) => p.text)
    if (!original && !records.length) throw Error("projection")
    const format = original ? inputFormat(file.name) : "json"
    const projection = original ? undefined : JSON.stringify(records)
    return {
      position,
      format,
      original,
      projection,
      size: original ? file.size : Buffer.byteLength(projection!)
    }
  })
  checkFileInputBytes(entries.reduce((sum, e) => sum + (e.size ?? 0), 0))
  return {
    description: entries
      .map(
        (e, i) =>
          "r" +
          (i + 1) +
          " 对应位置 " +
          e.position +
          (e.original ? " 的整件（包括隐藏、裁剪外内容）" : " 的已读片段 JSON（不代表整件）")
      )
      .join("\n"),
    async load(signal: AbortSignal) {
      const inputs: Material[] = []
      let total = 0
      for (const e of entries) {
        signal.throwIfAborted()
        turn.check()
        docs.assertCurrent()
        const bytes = e.original
          ? await docs.authorizedOriginal!(e.position, signal)
          : Buffer.from(e.projection!)
        checkFileInputBytes((total += bytes.length))
        docs.assertCurrent()
        turn.check()
        signal.throwIfAborted()
        inputs.push({ format: e.format, bytes })
      }
      return inputs
    }
  }
}

export function fileProgramMiddleware(binding: Binding) {
  const { turn, docs, model, approve } = binding
  const issued = new Map<string, { args: string; scope?: Scope }>()
  const seen = new Set<string>()
  const operation = tool(
    async (args, config) => {
      const id = config?.toolCall?.id
      const grant = id && issued.get(id)
      if (!id || !grant || turn.started) return denied
      issued.delete(id)
      if (grant.args !== JSON.stringify(args)) return denied
      const signal = AbortSignal.any(
        [binding.signal, config?.signal].filter((v): v is AbortSignal => !!v)
      )
      const check = (headers?: Headers) => {
        signal.throwIfAborted()
        turn.check()
        docs?.assertCurrent()
        binding.check(headers)
      }
      try {
        check()
        if (!args.start)
          return "本机提供 Python 文件会话，可直接 start=true 申请授权。B 包含标准库、Office、Pillow 和 PDF 库，C 可按需加载 pandas、NumPy。具体可用模块以会话探测为准。"
        const inputs = planMaterials(turn, docs, grant.scope, args.positions)
        turn.started = true
        const owner = turn.owner.webContents.id
        const status = await executeTask(
          turn.owner,
          { op: "generate", prompt: turn.question, model: model.ref, id: randomUUID() },
          () => !turn.owner.isDestroyed() && turn.owner.webContents.id === owner,
          {
            source: turn.source,
            signal,
            check,
            scope: inputs.description,
            inputs: inputs.load,
            skills: binding.skills,
            confirm: async (message, detail, limit) => {
              check()
              const approval = randomUUID()
              const decision = await approve(
                {
                  id: approval,
                  tool_call: { id: approval, name, args: {} },
                  cwd: "",
                  operation: "code_exec",
                  reason: message,
                  code: detail,
                  safety_level: "needs_approval",
                  allowed_decisions: ["approve", "reject"],
                  allowed_approval_types: ["approve", "reject"]
                },
                limit,
                owner
              )
              check()
              return decision.type === "approve" && decision.tool_call_id === approval
            }
          }
        )
        check()
        return status
      } catch (error) {
        if (error instanceof FileInputLimitError) return error.message
        return denied
      }
    },
    {
      name,
      schema,
      description:
        "文件处理方式由你按用户目标、证据和授权范围自主选择。阅读、提取、统计、转换、创建、编辑、复核均可直接进入 Python 会话，或使用可见的只读工具，或组合。桌面原件无需预读。单独调用本工具，start=true，positions 为本轮所需位置，无附件创建传 []。start=false 仅查询。Bot 和旧选区仅可用本轮已读片段。不可传源码或正文。获准后同一模型在私有会话自主编程，结果在本机展示。不要另行用 shell 搜索附件。"
    }
  )
  return createMiddleware({
    name: "fileProgram",
    tools: [operation],
    wrapModelCall: async (request, handler) => {
      issued.clear()
      const available =
        !turn.started && runtimeAvailable() && request.tools.some((t) => t.name === name)
      const result = await handler(
        available ? request : { ...request, tools: request.tools.filter((t) => t.name !== name) }
      )
      if (available && AIMessage.isInstance(result)) {
        const calls = result.tool_calls ?? []
        const call = calls[0]
        if (
          calls.length === 1 &&
          call?.name === name &&
          call.id &&
          !seen.has(call.id) &&
          !result.invalid_tool_calls?.length
        ) {
          seen.add(call.id)
          const parsed = schema.safeParse(call.args)
          if (parsed.success)
            issued.set(call.id, { args: JSON.stringify(parsed.data), scope: binding.scope?.() })
        }
      }
      return result
    }
  })
}
