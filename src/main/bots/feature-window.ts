import { LOCAL_BOT_HOST_ID } from "../../shared/bots/contracts"
import type { BrowserWindow } from "electron"
import { createBrowserWindowAgentRunDelivery } from "../agent/agent-run-service"

let windowForProject: (() => BrowserWindow | null) | undefined
export function configureBotFeatureWindow(resolve: () => BrowserWindow | null) {
  windowForProject = resolve
}
export const confirmWorkOriginals: NonNullable<import("./host").BotRunPort["confirmWorkOriginals"]> =
  async ({ bot, title, existing, files }, signal) => {
    const { dialog } = await import("electron")
    const window = windowForProject?.()
    if (!window || window.isDestroyed() || window.webContents.isDestroyed() ||
        !window.isVisible() || signal.aborted || !files.length) return false
    // Keep untrusted task titles and filenames on their own lines.
    const label = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "�")
    const heading = ["Bot　" + label(bot), (existing ? "已有任务　" : "新任务　") + label(title)]
    // Paginate only the review. A later cancellation rejects the entire batch.
    const pages: string[][] = []
    for (const name of files) {
      const last = pages.at(-1)
      if (!last || last.length >= 10 || last.join("\n").length + name.length > 700) pages.push([])
      pages.at(-1)!.push(label(name))
    }
    for (const [index, page] of pages.entries()) {
      const last = index === pages.length - 1
      const progress = pages.length > 1 ? `（共 ${files.length} 个文件，第 ${index + 1}/${pages.length} 页）` : ""
      const result = await dialog.showMessageBox(window, {
        type: "question", title: "转交原文件",
        message: "允许将原文件交给这个工作任务吗？" + progress,
        detail: "编辑或转换文件时，任务可能需要完整原件（含文档内图片）。只需总结或提问，可选“不转交”。允许后，任务可以继续使用副本。\n\n" +
          [...heading, "", ...page].join("\n"),
        buttons: ["不转交", last ? (pages.length > 1 ? "允许转交全部文件" : "允许本次转交") : "下一页"],
        defaultId: 0, cancelId: 0, noLink: true, signal
      })
      if (result.response !== 1 || signal.aborted || window.isDestroyed() || windowForProject?.() !== window)
        return false
    }
    return true
  }
export function openBoardHandoff(workId: string, eventId: number): void {
  const window = windowForProject?.()
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
  window.webContents.send("bots:board:open", LOCAL_BOT_HOST_ID, workId, eventId)
}

export function featureDelivery() {
  const window = windowForProject?.()
  if (!window || window.isDestroyed() || window.webContents.isDestroyed())
    throw new Error("请先打开 App 主窗口")
  return createBrowserWindowAgentRunDelivery(window)
}
