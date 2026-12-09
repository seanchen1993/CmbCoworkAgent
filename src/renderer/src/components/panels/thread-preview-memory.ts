import type { OpenResourcePreviewDetail } from "@/lib/resource-preview-events"
import { getBtwParentId } from "../../../../shared/btw-chat"
import type { OrdinaryPreviewSession } from "./RightPanel"
import type { TurnPreviewSession } from "./TurnFilePreview"

const MAX_REMEMBERED_PREVIEWS = 50

export interface SideFileTab {
  id: string
  request: OpenResourcePreviewDetail
  reading: OrdinaryPreviewSession["reading"]
}

interface ThreadPreviewMemory {
  sideFiles?: { tabs: SideFileTab[]; selected?: { id: string; from: string } }
  panelOpen?: boolean
  drawerOpen?: boolean
  ordinary?: OrdinaryPreviewSession
  turn?: TurnPreviewSession
}

// Preserve tab requests and reading state across transcript dehydration.
const previews = new Map<string, ThreadPreviewMemory>()

export function getThreadPreview(threadId: string | null): ThreadPreviewMemory | undefined {
  return threadId ? previews.get(threadId) : undefined
}

export function hasRememberedThreadFile(preview: ThreadPreviewMemory | undefined): boolean {
  return Boolean(preview?.ordinary || (preview?.turn && !preview.turn.dormant))
}

function windowsWorkspaceSpelling(workspacePath: string): string {
  // Drive letters and separators are spelling differences. Directory case can be significant.
  return workspacePath.replace(/\\/g, "/").replace(/\/+$/, "").replace(/^[a-z]:/i, drive => drive.toLowerCase())
}

export function discardStaleThreadFilePreview(threadId: string, workspacePath: string | null): void {
  const preview = previews.get(threadId)
  if (!preview) return
  function retain<T extends { workspacePath: string | null }>(session: T | undefined): T | undefined {
    if (!session || session.workspacePath === workspacePath) return session
    if (globalThis.window?.electron?.process.platform === "win32" && workspacePath && session.workspacePath &&
        windowsWorkspaceSpelling(workspacePath) === windowsWorkspaceSpelling(session.workspacePath)) {
      return { ...session, workspacePath }
    }
    return undefined
  }
  const ordinary = retain(preview.ordinary)
  const turn = retain(preview.turn)
  if (ordinary === preview.ordinary && turn === preview.turn) return
  const hasFile = ordinary || (turn && !turn.dormant)
  updateThreadPreview(threadId, {
    ordinary, turn,
    panelOpen: hasFile ? preview.panelOpen : false,
    drawerOpen: hasFile ? preview.drawerOpen : false
  })
}

export function updateThreadPreview(threadId: string, patch: Partial<ThreadPreviewMemory>): void {
  const preview = { ...previews.get(threadId), ...patch }
  previews.delete(threadId)
  if (preview.panelOpen || preview.drawerOpen || preview.ordinary || preview.turn || preview.sideFiles) previews.set(threadId, preview)
  if (previews.size > MAX_REMEMBERED_PREVIEWS) {
    const oldest = previews.keys().next().value
    if (oldest !== undefined) previews.delete(oldest)
  }
}

export function clearThreadPreview(threadId: string): void {
  previews.delete(threadId)
  const parentId = getBtwParentId(threadId)
  const sideFiles = parentId && previews.get(parentId)?.sideFiles
  if (!parentId || !sideFiles) return

  const tabs = sideFiles.tabs.filter((tab) => tab.request.threadId !== threadId)
  const selected = sideFiles.selected
  const keepSelection = selected && selected.from !== threadId && tabs.some((tab) => tab.id === selected.id)
  if (tabs.length === sideFiles.tabs.length && (!selected || keepSelection)) return
  updateThreadPreview(parentId, { sideFiles: tabs.length ? {
    tabs, selected: keepSelection ? selected : undefined
  } : undefined })
}
