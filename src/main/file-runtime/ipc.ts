import { ToolQueueBusy, waitForToolApproval } from "../agent/tool-admission"
import { FileAccessError, RuntimeFailure } from "./failure"
import { resolveSidebarSession } from "../services/sidebar-session"
import { runtimeCache, TurnSnapshots } from "./trust"
import { runDirect, type DirectRun } from "./direct"
import { FileInputLimitError, FILE_OUTPUT_TOTAL_BYTES, FILE_OUTPUT_TOTAL_MIB } from "../../shared/file-program-limits"
import { app, BrowserWindow, dialog, type IpcMain, type IpcMainInvokeEvent } from "electron"
import { isDeepStrictEqual } from "node:util"
import { isSkillCatalogTopologyMutationBusy } from "../skill-plugin-catalog/topology-mutation-gate"
import { runtimeRoot, runtimeAvailable } from "./availability"
import { fileSkills } from "./skills"
import { acquireFileTask, leaveFileTask } from "./lifecycle"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import type { Material } from "./session"
import { z } from "zod"
import {
  getUserInfo,
  getDisabledSkillRuntimePolicy,
  getWindowsSandboxMode,
  getYoloMode,
  getEnabledHooks
} from "../storage"

import { getModelConfigByRef } from "../models/registry"
import { attachmentRouteFingerprint } from "../models/attachment-route"
import { fileProgramEndpoint } from "../../shared/model-catalog"
import { documentToolsFor } from "../models/document-tools"
import { runFileProgram } from "./runner"
import { createRuntimeDiscovery, moduleGuide } from "./environment"
import { prepareSelection, readSelection } from "./files"
import { deliverOnce, recoverDeliveries } from "./delivery"
import { FileModelError } from "../models/model-fetch-error"
import { privateCompletion } from "./transport"
import { processFiles } from "./session"

const action = z.strictObject({
  id: z.uuid(),
  op: z.enum(["select", "generate", "cancel"]),
  model: z.string().max(512),
  prompt: z.string().max(8000)
})
// Use the same account/organization session as attachment grants. An SSO
// refresh rotates credentials without transferring ownership of a file.
function fileSession() {
  try {
    const user = getUserInfo()
    const { session } = resolveSidebarSession(user)
    const signedIn = !!(user?.ystIdToken?.trim() || user?.ystAccessToken?.trim())
    if (signedIn && !user?.sapId?.trim() && !user?.ystId?.trim()) return
    return { session, signedIn }
  } catch {
    // A malformed profile must not expose a path or abort unrelated text chat.
    return
  }
}

function bindFileSession() {
  const original = fileSession()
  return () => {
    const current = fileSession()
    if (!original || !current) throw new FileAccessError("identity")
    if (original.session !== current.session || (original.signedIn && !current.signedIn))
      throw new FileAccessError("account")
  }
}

export function bindFileWindow(owner: BrowserWindow, getChatWindow: () => BrowserWindow | null) {
  const frame = owner.webContents.mainFrame
  const checkSession = bindFileSession()
  return () => {
    checkSession()
    if (owner.isDestroyed() || owner.webContents.isDestroyed() ||
        owner !== getChatWindow() || owner.webContents.mainFrame !== frame)
      throw new FileAccessError("window")
  }
}
const verifiedProbes = new Map<boolean, string>()

// Verified desktop exports stay in memory until a user clicks Download.
// Never persist bytes, send them to the renderer, or accept a renderer path.
type Download = { name: string; item: Material; checkSession: () => void; expires: number; busy?: boolean }
const downloads = new WeakMap<Electron.WebContents, Map<string, Download>>()
function onDocumentChange(clear: () => void) {
  return (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (details.isMainFrame && !details.isSameDocument) clear()
  }
}
function offer(sender: Electron.WebContents, name: string, item: Material, checkSession: () => void) {
  let files = downloads.get(sender)
  if (!files) {
    files = new Map()
    downloads.set(sender, files)
    const clear = () => files?.clear()
    sender.once("destroyed", clear)
    sender.on("did-start-navigation", onDocumentChange(clear))
    sender.on("render-process-gone", clear)
  }
  const id = randomUUID()
  const ttl = 30 * 60 * 1000
  files.set(id, { name, item, checkSession, expires: Date.now() + ttl })
  let bytes = 0
  let count = 0
  for (const [token, entry] of [...files].reverse()) {
    bytes += entry.item.bytes.length
    if (++count > 24 || bytes > FILE_OUTPUT_TOTAL_BYTES) files.delete(token)
  }
  setTimeout(() => {
    files?.delete(id)
  }, ttl).unref()
  return "\n可下载 " + name + " " + id
}

export function registerFileRuntime(ipc: IpcMain, trusted: (e: IpcMainInvokeEvent) => boolean) {
  if (runtimeAvailable()) void initDeliveries().catch(() => {})
  const active = new Map<string, { sender: IpcMainInvokeEvent["sender"]; controller: AbortController }>()
  const available = runtimeAvailable
  ipc.handle("file-runtime:download", async (e, id: string) => {
    const expired = "文件已失效，请重新生成"
    if (!trusted(e) || typeof id !== "string") return expired
    const files = downloads.get(e.sender)
    const file = files?.get(id)
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win || !file || file.busy) return expired
    const check = () => {
      if (
        !trusted(e) ||
        files?.get(id) !== file ||
        Date.now() >= file.expires ||
        !runtimeAvailable()
      )
        throw Error("changed")
      file.checkSession()
    }
    file.busy = true
    try {
      check()
      const target = await saveTarget(win, file.name, file.item.format)
      if (target.canceled) return "已取消"
      await deliverOnce(await initDeliveries(), id, target.filePath, file.item, check)
      files?.delete(id)
      return "已保存"
    } catch (error) {
      if (error instanceof FileAccessError) return error.message
      return error instanceof Error && error.message === "changed"
        ? expired
        : "保存失败，请选择新路径"
    } finally {
      file.busy = false
    }
  })
  ipc.handle("file-runtime:available", (e) => trusted(e) && available())
  ipc.handle("file-runtime:action", async (e, raw: unknown) => {
    if (!trusted(e)) return "当前窗口不可用。"
    const request = action.parse(raw)
    if (request.op === "cancel") {
      const task = active.get(request.id)
      if (task?.sender === e.sender) task.controller.abort()
      return "已请求取消。"
    }
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win || !available()) return "文件环境不可用。"
    if (active.has(request.id)) return "此文件任务正在执行。"
    return executeTask(
      win,
      request,
      () => trusted(e),
      undefined,
      (value) => {
        if (value) active.set(request.id, { sender: e.sender, controller: value.controller })
        else active.delete(request.id)
      }
    )
  })
}

function saveTarget(win: BrowserWindow, name: string, format: string) {
  return dialog.showSaveDialog(win, {
    title: "另存模型生成的文件（不覆盖已有文件）",
    defaultPath: name,
    filters: [{ name: format, extensions: [format] }]
  })
}

let ready: Promise<string> | undefined
function initDeliveries() {
  const root = join(app.getPath("userData"), "file-runtime", "deliveries")
  return (ready ??= recoverDeliveries(root)
    .then(() => root)
    .catch((error) => {
      ready = undefined
      throw error
    }))
}

export { runtimeAvailable }

export async function runtimeGuide() {
  return moduleGuide(runtimeRoot()).catch(() => "模块清单暂不可用，执行时将重新校验。")
}

export interface BoundTask {
  direct: DirectRun
  source: "desktop" | "bot"
  groupRecipient?: string
  scope: string
  signal: AbortSignal
  check(headers?: Headers): void
  confirm(message: string, detail: string, signal: AbortSignal): Promise<boolean>
  inputs(signal: AbortSignal): Promise<import("./session").Material[]>
  loadInputSkills?(): Promise<void> | undefined
}
export async function executeTask(
  win: BrowserWindow,
  request: z.infer<typeof action>,
  valid: () => boolean,
  turn?: BoundTask,
  track?: (value?: { id: string; controller: AbortController }) => void
) {
  if (!valid() || !runtimeAvailable()) return "文件环境不可用。"
  const root = runtimeRoot()
  let acquired = false
  const controller = new AbortController()
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(15 * 60_000),
    ...(turn ? [turn.signal] : [])
  ])
  track?.({ id: request.id, controller })
  const sender = win.webContents
  const abort = () => controller.abort()
  const navigation = onDocumentChange(abort)
  sender
    .once("destroyed", abort)
    .on("did-start-navigation", navigation)
    .once("render-process-gone", abort)
  const standalone = turn ? undefined : new TurnSnapshots(runtimeCache)
  let saved = 0
  let stage = "验证任务授权"
  try {
    const checkSession = bindFileSession()
    // Local desktop and Bot turns share YOLO. A later preference
    // change can revoke this grant, but never elevate a task already in flight.
    const canAutoApprove = () =>
      getYoloMode() === true &&
      (process.platform !== "win32" || getWindowsSandboxMode() === "none")
    const autoApproved = canAutoApprove()
    const confirm = async (message: string, detail: string) => {
      // Group rooms have no per-member ChatContainer to render a thread approval.
      if (turn && turn.groupRecipient === undefined) return turn.confirm(message, detail, signal)
      const ask = () => dialog.showMessageBox(win, {
        type: "question",
        message: turn ? "群聊 Bot " + JSON.stringify(turn.groupRecipient) + " 申请处理附件" : message,
        detail: turn ? message + "\n" + detail : detail,
        buttons: ["取消", "允许"],
        defaultId: 0,
        cancelId: 0,
        signal
      })
      if (!turn) return (await ask()).response === 1
      const decision = await waitForToolApproval({ operation: "code_exec" }, async () => ({
        type: (await ask()).response === 1 ? "approve" : "reject"
      }))
      return decision.type === "approve"
    }
    const model = getModelConfigByRef(request.model)
    if (
      !model ||
      !request.prompt.trim() ||
      model.ref !== request.model ||
      documentToolsFor(model.ref) === "none"
    )
      return "请先填写任务，并选择允许文档工具的模型。"
    const fingerprint = attachmentRouteFingerprint(model)
    const policy = getDisabledSkillRuntimePolicy()
    const hooks = getEnabledHooks()
    // Index refreshes can replace a policy without changing any permission.
    // Compare effective grants, not object identity or the catalog counter.
    const policyChanged = () => {
      if (isSkillCatalogTopologyMutationBusy()) return true
      const latest = getDisabledSkillRuntimePolicy()
      return (
        !isDeepStrictEqual(getEnabledHooks(), hooks) ||
        (latest !== policy &&
          (latest.denyAllStandaloneSkills !== policy.denyAllStandaloneSkills ||
            !isDeepStrictEqual(latest.disabledSkillIdSet, policy.disabledSkillIdSet) ||
            !isDeepStrictEqual(latest.disabledSkillDirKeys, policy.disabledSkillDirKeys)))
      )
    }
    const check = (headers?: Headers) => {
      turn?.check(headers)
      signal.throwIfAborted()
      checkSession()
      if (!valid()) throw new FileAccessError("window")
      if (!runtimeAvailable() || (autoApproved && !canAutoApprove()) || policyChanged())
        throw new FileAccessError("policy")
      const current = getModelConfigByRef(request.model)
      if (!current || current.ref !== request.model || documentToolsFor(request.model) === "none" ||
          attachmentRouteFingerprint(current) !== fingerprint ||
          (headers && attachmentRouteFingerprint(current, headers) !== fingerprint))
        throw new FileAccessError("model")
    }
    const complete = turn ? undefined : privateCompletion(model, signal, check)
    check()
    const select = request.op === "select"
    if (turn) {
      if (!fileProgramEndpoint(model.baseUrl)) throw Error("route")
      if (!autoApproved) turn.direct.progress("等待执行确认")
    }
    if (
      !autoApproved &&
      !(await confirm(
        turn ? "允许运行这段文件处理脚本并将报告返回当前模型？" : "允许模型编写并运行本次文件程序？",
        [
          "接收模型 " + model.model + " · " + new URL(model.baseUrl).origin,
          turn
            ? turn.scope
            : select
              ? "将另行选择完整文件。模型可通过程序读取并接收全部内容，包括隐藏数据、批注及裁剪外信息。"
              : "本次从零生成，不读取聊天附件。",
          turn?.source === "desktop"
            ? "计算结果可发送到该模型。程序不能联网，交付文件可在本机点击下载。"
            : "任务及计算结果可发送到该模型。程序不能联网，另存由你逐份确认。",
          turn
            ? "仅授权本次执行。脚本在聊天中可见。\n" + turn.direct.program.source
            : request.prompt
        ].join("\n")
      ))
    )
      return "已取消。"
    check()
    const picked =
      !turn && select
        ? await dialog.showOpenDialog(win, {
            properties: ["openFile", "multiSelections"],
            title: "授权整份文件，包含隐藏内容"
          })
        : undefined
    if (picked?.canceled) return "已取消。"
    stage = "读取所选文件，请确认文件仍可访问且未被修改"
    const selected = picked ? await prepareSelection(picked.filePaths, check) : undefined
    check()
    turn?.direct.progress("等待文件环境")
    acquired = await acquireFileTask(signal)
    if (!acquired) return "文件环境正在更新，请稍后重试。"
    check()
    turn?.direct.progress("读取授权输入")
    const inputs = turn
      ? await turn.inputs(signal)
      : selected
        ? await readSelection(selected, check)
        : []
    check()
    stage = "初始化内置文件运行环境，请检查 B/C 环境和可用资源"
    const deliver = async (key: string, item: import("./session").Material) => {
      check()
      // Standalone delivery starts only after the last model and runtime call.
      // Saving the in-memory results must not occupy an execution slot.
      if (acquired) {
        acquired = false
        leaveFileTask()
      }
      stage = "另存文件，请确认目标路径可写且文件不存在"
      const target = await saveTarget(win, key + "." + item.format, item.format)
      if (target.canceled) return false
      await deliverOnce(
        await initDeliveries(),
        request.id + "/" + key,
        target.filePath,
        item,
        check
      )
      saved++
      return true
    }
    if (turn) {
      await turn.loadInputSkills?.()
      check()
      turn.direct.progress("校验运行库签名")
      if (turn.source !== "desktop")
        return await runDirect(root, turn.direct, inputs, signal, check, deliver)
      const pending: { name: string; item: Material }[] = []
      const status = await runDirect(
        root,
        turn.direct,
        inputs,
        signal,
        check,
        async (key, item) => {
          pending.push({ name: key + "." + item.format, item })
          return false
        }
      )
      check()
      if (!pending.length) return status
      return (
        status +
        "文件可在当前窗口的“处理文件”步骤中下载（最多保留30分钟）。" +
        pending.map(({ name, item }) => offer(sender, name, item, checkSession)).join("")
      )
    }
    const run: typeof runFileProgram = (runtime, program, abort) =>
      runFileProgram(runtime, program, abort, standalone)
    const { discover, current, enable } = createRuntimeDiscovery(root, signal, run, verifiedProbes)
    await discover()
    check()
    stage = "加载文件技能"
    const skills = await fileSkills(policy, signal)
    stage = "执行文件任务"
    const result = await processFiles(
      {
        signal,
        check,
        complete: complete!,
        resolve: current,
        run,
        skills: async (formats) => {
          await skills?.load(
            formats.map((format, i) => ({
              name: "input." + format,
              position: i + 1,
              unscanned: true,
              imageCount: 0
            }))
          )
          return skills?.text ?? ""
        },
        enable,
        deliver
      },
      request.prompt,
      inputs
    )
    check()
    stage = "显示结果"
    const status = "已运行 " + result.runs + " 次，已保存 " + saved + " 份。"
    return status + "\n" + result.answer
  } catch (error) {
    if (error instanceof FileAccessError) return "处理未完成。" + error.message + "已保存 " + saved + " 份。"
    if (signal.aborted) return "已取消或超时。已保存 " + saved + " 份。"
    if (error instanceof RuntimeFailure)
      return "文件处理失败。" + error.message + "。请停止重试。已保存 " + saved + " 份。"
    if (error instanceof FileModelError) return "处理未完成。" + error.message
    if (error instanceof FileInputLimitError || error instanceof ToolQueueBusy) return error.message
    // Only return fixed messages. Never forward local paths, HTTP bodies or script output.
    const code = error instanceof Error ? error.message : ""
    const reason =
      code === "changed"
        ? "文件或内置运行环境已变化，请重新发起。"
        : code === "budget"
          ? "文件会话超出模型上下文预算，请缩小任务范围。"
          : code === "output_limit"
            ? "累计输出超过 " + FILE_OUTPUT_TOTAL_MIB + " MiB，请分批生成。"
            : code === "model" || code === "route"
              ? "文件会话的模型请求失败，请检查模型连接与配置。"
              : code === "selection"
                ? "请一次选择 1 至 32 个文件。"
                : "失败阶段：" + stage + "。"
    return "处理未完成。" + reason + "已保存 " + saved + " 份。"
  } finally {
    sender
      .off("destroyed", abort)
      .off("did-start-navigation", navigation)
      .off("render-process-gone", abort)
    track?.(undefined)
    await standalone?.dispose().catch(() => console.warn("[FileProgram] cleanup failed"))
    if (acquired) leaveFileTask()
  }
}
