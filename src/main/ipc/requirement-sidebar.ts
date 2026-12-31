import type { IpcMain, IpcMainInvokeEvent } from "electron"
import { checkSession, validateSidebarQuery } from "./chat-sidebar"
import type { SidebarQuery } from "../../shared/chat-sidebar"
import { readSidebarInWorker } from "../thread-metadata-hydration/client"
import { getUserInfo } from "../storage"
import { resolveSidebarSession } from "../services/sidebar-session"

/** Product conversations have no pin persistence or ordinary sidebar selection. */
export function registerRequirementSidebar(
  ipc: IpcMain,
  assertSender: (event: IpcMainInvokeEvent) => void
) {
  ipc.handle("requirements:sidebar-session", (event) => {
    assertSender(event)
    try {
      return resolveSidebarSession(getUserInfo()).session
    } catch {
      return resolveSidebarSession(null).session
    }
  })
  ipc.handle("requirements:sidebar-page", async (event, query: SidebarQuery, session: string) => {
    assertSender(event)
    checkSession(session)
    const validated = validateSidebarQuery(query)
    if (!validated.ids?.length) throw new Error("产品会话查询须指定 ID")
    const result = await readSidebarInWorker({ ...validated, mode: "product" })
    assertSender(event)
    checkSession(session)
    return result
  })
}
