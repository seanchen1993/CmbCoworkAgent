import { app, BrowserWindow, dialog, type IpcMain, type IpcMainInvokeEvent } from "electron"
import { existsSync } from "node:fs"
import { fileSkills } from "./skills"
import { enterFileTask, leaveFileTask } from "./lifecycle"
import { join } from "node:path"
import { z } from "zod"
import { getUserInfo, getDisabledSkillRuntimePolicy } from "../storage"

import { getModelConfigByRef } from "../models/registry"
import { attachmentRouteFingerprint } from "../models/attachment-route"
import { documentToolsFor } from "../models/document-tools"
import { runFileProgram, canRunFileProgram } from "./runner"
import { installRuntimePack, createRuntimeDiscovery, uninstallRuntimePack } from "./environment"
import { readSelection, publish } from "./files"
import { privateCompletion } from "./transport"
import { processFiles } from "./session"

const action = z.strictObject({
  id: z.uuid(),
  op: z.enum(["select", "generate", "uninstall", "cancel"]),
  model: z.string().max(512),
  prompt: z.string().max(8000)
})
function account() {
  const user = getUserInfo()
  return JSON.stringify([user?.sapId, user?.ystId, user?.ystIdToken])
}
export function registerFileRuntime(ipc: IpcMain, trusted: (e: IpcMainInvokeEvent) => boolean) {
  const root = join(process.resourcesPath, "file-runtime")
  const store = join(app.getPath("userData"), "file-runtime", "C")
  let active: { id: string; controller: AbortController } | undefined
  const available = () =>
    app.isPackaged &&
    process.env.CMB_ATTACHMENT_ON_DEMAND === "1" &&
    canRunFileProgram() &&
    existsSync(join(root, "manifest.json"))
  ipc.handle("file-runtime:available", (e) => trusted(e) && available())
  ipc.handle("file-runtime:action", async (e, raw: unknown) => {
    if (!trusted(e)) return "当前窗口不可用。"
    const request = action.parse(raw)
    if (request.op === "cancel") {
      if (active?.id === request.id) active.controller.abort()
      return "已请求取消。"
    }
    const win = BrowserWindow.fromWebContents(e.sender)
    if (active || !win || !available() || !enterFileTask()) return "文件环境不可用或正在使用。"
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600000)])
    active = { id: request.id, controller }
    const abort = () => controller.abort()
    e.sender
      .once("destroyed", abort)
      .once("did-start-navigation", abort)
      .once("render-process-gone", abort)
    let saved = 0
    try {
      const owner = account()
      const confirm = async (message: string, detail: string) => {
        const choice = await dialog.showMessageBox(win, {
          type: "question",
          message,
          detail,
          buttons: ["取消", "允许"],
          defaultId: 0,
          cancelId: 0,
          signal
        })
        return choice.response === 1
      }
      if (request.op === "uninstall") {
        if (
          !(await confirm("卸载文件处理增强包 C？", "所有已安装版本的 C 将被移除，标准版 B 保留。"))
        )
          return "已取消。"
        signal.throwIfAborted()
        if (!trusted(e) || account() !== owner) throw Error()
        await uninstallRuntimePack(root, store)
        return "已卸载增强包。"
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
      const check = (headers?: Headers) => {
        signal.throwIfAborted()
        const current = getModelConfigByRef(request.model)
        if (
          !trusted(e) ||
          !current ||
          current.ref !== request.model ||
          account() !== owner ||
          getDisabledSkillRuntimePolicy() !== policy ||
          documentToolsFor(request.model) === "none" ||
          attachmentRouteFingerprint(current) !== fingerprint ||
          (headers && attachmentRouteFingerprint(current, headers) !== fingerprint)
        )
          throw Error("changed")
      }
      const complete = privateCompletion(model, signal, check)
      const discover = createRuntimeDiscovery(root, store, signal)
      await discover()
      check()
      const select = request.op === "select"
      if (
        !(await confirm(
          "允许模型编写并运行本次文件程序？",
          [
            "接收模型 " + model.model + " · " + new URL(model.baseUrl).origin,
            select
              ? "将另行选择完整文件。模型可通过程序读取并接收全部内容，包括隐藏数据、批注及裁剪外信息。"
              : "本次从零生成，不读取聊天附件。",
            "任务及计算结果可发送到该模型。程序不能联网，另存由你逐份确认。",
            request.prompt
          ].join("\n")
        ))
      )
        return "已取消。"
      check()
      const picked = select
        ? await dialog.showOpenDialog(win, {
            properties: ["openFile", "multiSelections"],
            title: "授权整份文件，包含隐藏内容"
          })
        : undefined
      if (picked?.canceled) return "已取消。"
      const inputs = select ? await readSelection(picked!.filePaths, check) : []
      const skills = await fileSkills(policy, signal)
      const result = await processFiles(
        {
          signal,
          check,
          complete,
          resolve: discover,
          run: runFileProgram,
          skills: async (formats) => {
            await skills.load(
              formats.map((format, i) => ({
                name: "input." + format,
                position: i + 1,
                unscanned: true,
                imageCount: 0
              }))
            )
            return skills.text
          },
          grant: async (current) => {
            if (
              !(await confirm(
                "为本机安装增强包 C？",
                [
                  "用于扩展数据分析能力",
                  current.cOrigin,
                  Object.entries(current.available)
                    .map(([k, v]) => k + " " + v)
                    .join(", ")
                ].join("\n")
              ))
            )
              return false
            check()
            await installRuntimePack(root, store, current.generation, signal, check)
            check()
            return true
          },
          deliver: async (key, item) => {
            const target = await dialog.showSaveDialog(win, {
              title: "另存模型生成的文件（不覆盖已有文件）",
              defaultPath: key + "." + item.format,
              filters: [{ name: item.format, extensions: [item.format] }]
            })
            if (target.canceled) return false
            await publish(target.filePath, item, check)
            saved++
            return true
          }
        },
        request.prompt,
        inputs
      )
      check()
      return "已运行 " + result.runs + " 次，已保存 " + saved + " 份。\n" + result.answer
    } catch {
      return (
        (signal.aborted ? "已取消或超时。" : "处理未完成，请核对环境、模型、权限和保存位置。") +
        "已保存 " +
        saved +
        " 份。"
      )
    } finally {
      e.sender
        .off("destroyed", abort)
        .off("did-start-navigation", abort)
        .off("render-process-gone", abort)
      active = undefined
      leaveFileTask()
    }
  })
}
