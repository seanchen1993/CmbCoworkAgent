import { getBtwParentId } from "../../../shared/btw-chat"
import type { WorkspaceFilePreviewWorkspacePathKind } from "../../../shared/workspace-file-preview"
import type { BotDeliveredFileSource } from "../../../shared/bots/file-delivery"
import { inferWorkspacePreviewPathKind, normalizeLexicalPath, resolveResourcePreviewPaths } from "./resource-preview-paths"
import { invalidateWorkspaceFilePreviewCache } from "./workspace-file-preview-cache"
import type { SavedEditReplacement } from "./diff-utils"
import { isHtmlPreviewFile, resolveHtmlPreviewBrowserUrl } from "./html-preview-browser-url"
import { openResourcePanelOverlay } from "./resource-panel-overlay-events"

export interface OpenResourcePreviewDetail {
  threadId: string
  filePath: string
  turnFile?: {
    turn: string
    id: number
    edit?: { messageId: string; callId: string }
    currentPath?: string
    choices?: { id: number; path: string; currentPath?: string }[]
    trigger?: WeakRef<HTMLButtonElement>
  }
  /** An explicit request to view the current workspace file alongside saved turn diffs. */
  turnFileSource?: { trigger?: WeakRef<HTMLButtonElement> }
  /** Original workspace document used only to resolve Markdown's relative images. */
  markdownBasePath?: string
  /** Applies Bot Markdown display conventions without granting file access. */
  botDelivery?: boolean
  /** Monotonic user/application intent used to reject late async authorization results. */
  intentId: number
  workspacePathKind: WorkspaceFilePreviewWorkspacePathKind
  /** Main-issued capability for a trusted non-workspace file. */
  externalPreviewGrant?: string
  botDeliverySource?: BotDeliveredFileSource
  /** Expiry and authoritative run identity used for operation-triggered renewal. */
  externalPreviewGrantExpiresAt?: number
  externalPreviewProjectId?: string
  externalPreviewSlug?: string
  /** Successful main-process file tool used to issue and renew an external grant. */
  toolCallId?: string
}

export type OpenResourcePreviewRequest = Omit<
  OpenResourcePreviewDetail,
  "intentId" | "workspacePathKind"
> & {
  intentId?: number
  workspacePathKind?: WorkspaceFilePreviewWorkspacePathKind
}

export const SIDE_TAB_PREVIEW_EVENT = "resource-preview:side-tab"
const RESOURCE_PREVIEW_OPEN_EVENT = "resource-preview:open"
const RESOURCE_PREVIEW_RELOAD_EVENT = "resource-preview:reload"
const RESOURCE_PREVIEW_THREAD_INTENT_LIMIT = 5_000
let nextResourcePreviewIntentId = 0
const latestResourcePreviewIntentByThread = new Map<string, number>()

// Tabs keep the edit identity, not the full raw arguments from an old transcript.
const MAX_LEGACY_EDIT_PREVIEWS = 128
const MAX_LEGACY_EDIT_PREVIEW_UNITS = 4 * 1024 * 1024
type LegacyEditSource = readonly [threadId: string, turnId: string, fileId: number, messageId: string, callId: string]
const legacyEditReplacements = new Map<string, {
  threadId: string; replacement: SavedEditReplacement; units: number
}>()
let retainedLegacyEditUnits = 0

export function rememberLegacyEditReplacement(source: LegacyEditSource, replacement: SavedEditReplacement): void {
  const key = JSON.stringify(source)
  const units = replacement.before.length + replacement.after.length +
    (replacement.neighbors?.reduce((total, neighbor) => total + neighbor.before.length + neighbor.after.length, 0) ?? 0)
  retainedLegacyEditUnits += units - (legacyEditReplacements.get(key)?.units ?? 0)
  legacyEditReplacements.delete(key)
  legacyEditReplacements.set(key, { threadId: source[0], replacement, units })
  while (legacyEditReplacements.size > MAX_LEGACY_EDIT_PREVIEWS || retainedLegacyEditUnits > MAX_LEGACY_EDIT_PREVIEW_UNITS) {
    const oldest = legacyEditReplacements.entries().next().value
    if (!oldest) break
    legacyEditReplacements.delete(oldest[0])
    retainedLegacyEditUnits -= oldest[1].units
  }
}

export function getLegacyEditReplacement(source: LegacyEditSource): SavedEditReplacement | undefined {
  return legacyEditReplacements.get(JSON.stringify(source))?.replacement
}

export function forgetLegacyEditReplacement(source: LegacyEditSource): void {
  const key = JSON.stringify(source)
  const entry = legacyEditReplacements.get(key)
  if (!entry) return
  legacyEditReplacements.delete(key)
  retainedLegacyEditUnits -= entry.units
}

export function clearLegacyEditReplacements(threadId: string): void {
  for (const [key, entry] of legacyEditReplacements) {
    if (entry.threadId !== threadId) continue
    legacyEditReplacements.delete(key)
    retainedLegacyEditUnits -= entry.units
  }
}

export function invalidateOpenResourcePreviewIntent(threadId: string): void {
  latestResourcePreviewIntentByThread.delete(threadId)
}

// Draft documents share the visible preview pane but have no workspace path.
export function reservePreviewIntent(): number {
  return ++nextResourcePreviewIntentId
}

export function beginOpenResourcePreviewIntent(threadId: string): number {
  reservePreviewIntent()
  if (
    !latestResourcePreviewIntentByThread.has(threadId) &&
    latestResourcePreviewIntentByThread.size >= RESOURCE_PREVIEW_THREAD_INTENT_LIMIT
  ) {
    const oldestThreadId = latestResourcePreviewIntentByThread.keys().next().value
    if (oldestThreadId) latestResourcePreviewIntentByThread.delete(oldestThreadId)
  }
  latestResourcePreviewIntentByThread.delete(threadId)
  latestResourcePreviewIntentByThread.set(threadId, nextResourcePreviewIntentId)
  return nextResourcePreviewIntentId
}

export function isCurrentOpenResourcePreviewIntent(
  threadId: string,
  intentId: number,
  latestAppliedIntentId: number
): boolean {
  return (
    Number.isSafeInteger(intentId) &&
    intentId > latestAppliedIntentId &&
    latestResourcePreviewIntentByThread.get(threadId) === intentId
  )
}

export function createOpenResourcePreviewDetail(
  detail: OpenResourcePreviewRequest
): OpenResourcePreviewDetail {
  return {
    ...detail,
    intentId:
      Number.isSafeInteger(detail.intentId) &&
      Number(detail.intentId) > 0 &&
      Number(detail.intentId) <= nextResourcePreviewIntentId
        ? Number(detail.intentId)
        : beginOpenResourcePreviewIntent(detail.threadId),
    workspacePathKind:
      detail.workspacePathKind ??
      inferWorkspacePreviewPathKind(detail.filePath, window.electron.process.platform)
  }
}

/** Reuse the browser's existing local-file support for explicit ordinary HTML clicks. */
export function openWorkspaceHtmlInBrowser(
  request: OpenResourcePreviewDetail, fallback: () => void, workspacePath?: string | null
): boolean {
  if (!isHtmlPreviewFile(request.filePath) || getBtwParentId(request.threadId) || request.turnFile || request.turnFileSource ||
      request.externalPreviewGrant || request.botDeliverySource || request.botDelivery) return false
  const platform = window.electron.process.platform
  const open = (workspace: string | null) => {
    if (!isCurrentOpenResourcePreviewIntent(request.threadId, request.intentId, 0)) return
    const { fullPath } = resolveResourcePreviewPaths(request.filePath, workspace, platform, request.workspacePathKind)
    if ((!workspace && request.workspacePathKind !== "absolute") ||
        inferWorkspacePreviewPathKind(fullPath, platform) !== "absolute" ||
        !openResourcePanelOverlay("browser", {
          ownerThreadId: request.threadId,
          browserUrl: resolveHtmlPreviewBrowserUrl(fullPath, null, platform)
        })) fallback()
  }
  if (request.workspacePathKind === "absolute" || workspacePath !== undefined) open(workspacePath ?? null)
  else if (typeof window.api?.workspace?.get === "function") void window.api.workspace.get(request.threadId).then(open, () => open(null))
  else return false
  return true
}

export function emitOpenResourcePreview(
  detail: OpenResourcePreviewRequest, eventName = RESOURCE_PREVIEW_OPEN_EVENT, beforePreview?: () => void
): void {
  const request = createOpenResourcePreviewDetail(detail)
  const dispatch = () => {
    beforePreview?.()
    window.dispatchEvent(new CustomEvent<OpenResourcePreviewDetail>(eventName, { detail: request }))
  }
  if (eventName !== RESOURCE_PREVIEW_OPEN_EVENT || !openWorkspaceHtmlInBrowser(request, dispatch)) dispatch()
}

export function openToolFilePreview(
  threadId: string, toolCallId: string, filePath: string,
  options?: { requireRecordedPath: boolean; workspacePath?: string | null }
): void {
  const intentId = beginOpenResourcePreviewIntent(threadId)
  const request = { threadId, filePath, intentId, toolCallId: options?.requireRecordedPath ? undefined : toolCallId }
  void (async () => {
    const authorized = await window.api.workspace.authorizeToolFilePreview({ threadId, toolCallId })
    // A child transcript can reuse a parent tool ID. Only accept a grant for the clicked file.
    const windows = window.electron.process.platform === "win32"
    const nativePath = (path: string) => normalizeLexicalPath(path, !windows)
    const relative = windows ? !/^([a-z]:|[/\\])/i.test(filePath) : !filePath.startsWith("/")
    const recordedPath = options?.requireRecordedPath && relative && options.workspacePath
      ? `${options.workspacePath}/${filePath}` : filePath
    if (!authorized.success || (options?.requireRecordedPath && nativePath(authorized.filePath) !== nativePath(recordedPath))) {
      emitOpenResourcePreview(request)
      return
    }
    emitOpenResourcePreview({
      ...request,
      toolCallId,
      filePath: authorized.filePath,
      workspacePathKind: "absolute",
      externalPreviewGrant: authorized.external ? authorized.grant : undefined,
      externalPreviewGrantExpiresAt: authorized.external ? authorized.expiresAt : undefined
    })
  })().catch((error) => {
    console.error("[ResourcePreview] Failed to authorize tool file preview:", error)
    emitOpenResourcePreview(request)
  })
}

export function onOpenResourcePreview(
  callback: (detail: OpenResourcePreviewDetail) => void,
  eventName = RESOURCE_PREVIEW_OPEN_EVENT
): () => void {
  const handler = (event: Event): void => {
    const customEvent = event as CustomEvent<OpenResourcePreviewRequest>
    if (!customEvent.detail?.threadId || !customEvent.detail?.filePath) return
    callback(createOpenResourcePreviewDetail(customEvent.detail))
  }
  window.addEventListener(eventName, handler as EventListener)
  return () => {
    window.removeEventListener(eventName, handler as EventListener)
  }
}

type ResourcePreviewReloadDetail = {
  workspacePath: string
  canonicalWorkspaceRoot?: string
  paths: readonly string[]
}

export function emitReloadResourcePreview(detail: ResourcePreviewReloadDetail): void {
  if (!detail.paths.length) return
  invalidateWorkspaceFilePreviewCache(detail.workspacePath, detail.paths, detail.canonicalWorkspaceRoot)
  window.dispatchEvent(new CustomEvent(RESOURCE_PREVIEW_RELOAD_EVENT, { detail }))
}

export function onReloadResourcePreview(
  callback: (detail: ResourcePreviewReloadDetail) => void
): () => void {
  const handler = (event: Event): void => {
    const detail = (event as CustomEvent<ResourcePreviewReloadDetail>).detail
    if (
      typeof detail?.workspacePath === "string" &&
      (detail.canonicalWorkspaceRoot === undefined || typeof detail.canonicalWorkspaceRoot === "string") &&
      Array.isArray(detail.paths) &&
      detail.paths.every((path) => typeof path === "string")
    ) {
      callback(detail)
    }
  }
  window.addEventListener(RESOURCE_PREVIEW_RELOAD_EVENT, handler)
  return () => window.removeEventListener(RESOURCE_PREVIEW_RELOAD_EVENT, handler)
}
