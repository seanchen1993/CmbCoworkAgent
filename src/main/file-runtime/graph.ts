import { randomUUID } from "node:crypto"
import { extname } from "node:path"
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
const denied = "未获准处理文件。不要改用 shell 或其他工具重试。"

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
    const format = original ? extname(file.name).slice(1).toLowerCase() : "json"
    if (!/^[a-z0-9]{1,12}$/.test(format)) throw Error("format")
    return { position, format, original, records }
  })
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
      let remaining = 32 * 1024 * 1024
      for (const e of entries) {
        signal.throwIfAborted()
        turn.check()
        docs.assertCurrent()
        const bytes = e.original
          ? await docs.authorizedOriginal!(e.position, signal)
          : Buffer.from(JSON.stringify(e.records))
        remaining -= bytes.length
        if (remaining < 0) throw Error("limit")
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
          return "内置 Python 可用。需要计算或生成时传 start=true 和位置列表。自选库、程序和校验步骤在受限会话内进行。"
        const inputs = planMaterials(turn, docs, grant.scope, args.positions)
        turn.started = true
        const owner = turn.owner.webContents.id
        const status = await executeTask(
          turn.owner,
          { op: "generate", prompt: turn.question, model: model.ref, id: randomUUID() },
          () => !turn.owner.isDestroyed() && turn.owner.webContents.id === owner,
          {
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
      } catch {
        return denied
      }
    },
    {
      name,
      schema,
      description:
        "文件编程入口。直接计算、生成、修订或校验时传 start=true，positions 是本轮目录中需要的位置数组（无附件生成传 []）。桌面整件另行审批，Bot 或旧选区先用 read_attachment_text 取得片段。仅查询能力可传 start=false。不要写入源码或正文，审批后同一模型在私有请求里编写 Python，结果只在本机展示。"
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
