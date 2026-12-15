import { useEffect, useEffectEvent, useMemo, useState, type ReactNode } from "react"
import { toast } from "sonner"
import type { ToolCall } from "@/types"
import type {
  TurnFileToolReview,
  TurnFileToolReviewResult
} from "../../../../shared/turn-file-changes"
import { isSameGitWorkspacePath } from "../../../../shared/workspace-path"
import {
  beginOpenResourcePreviewIntent,
  emitOpenResourcePreview,
  rememberLegacyEditReplacement,
  SIDE_TAB_PREVIEW_EVENT,
  type OpenResourcePreviewRequest,
  isCurrentOpenResourcePreviewIntent
} from "@/lib/resource-preview-events"
import { getFileType } from "@/lib/file-types"
import { isCompactToolDisplayEnabled } from "@/lib/compact-tool-preference"
import { useAppStore } from "@/lib/store"
import { MAX_COMPACT_EDIT_PATCH_LENGTH, matchSavedEditReplacement, savedPatchReviewRows, type SavedEditReplacement } from "@/lib/diff-utils"
import {
  canPreviewRecordedWorkspacePath,
  compactWorkspaceRequestPath,
  resolveResourcePreviewPaths
} from "@/lib/resource-preview-paths"
import { createTurnPatchReader, TurnPatchView } from "./TurnFileCard"

function loadEdit(
  threadId: string,
  messageId: string,
  callId: string,
  includePatch?: true
): Promise<TurnFileToolReviewResult | undefined> {
  const { reviewForTool } = window.api.turnFiles
  return (includePatch
    ? reviewForTool(threadId, messageId, callId, true)
    : reviewForTool(threadId, messageId, callId)).catch(() => undefined)
}

function resolvedEditPath(review: TurnFileToolReviewResult | undefined): string | undefined {
  if (!review || typeof review !== "object") return undefined
  return ("file" in review ? review.file.currentPath : undefined) ?? review.trustedPreviewPath ??
    ("archivedPath" in review ? review.archivedPath : undefined)
}

const pendingFileReviews = new Map<string, Promise<CompactFileReview | null>>()

interface CompactFileReview {
  path?: string
  counts?: NonNullable<TurnFileToolReview["editCounts"]>
}

export function readCompactFileReview(
  threadId: string, messageId: string, callId: string, replacement: SavedEditReplacement | undefined, signal: AbortSignal
) {
  // Serialize rows within each conversation. A stopping run may still be
  // publishing an edit receipt after the user switches conversations.
  const previous = pendingFileReviews.get(threadId) ?? Promise.resolve()
  const lookup = previous.then(async (): Promise<CompactFileReview | null> => {
    if (signal.aborted) return null
    const review = await loadEdit(threadId, messageId, callId)
    if (signal.aborted || !review || typeof review !== "object") return null
    const path = resolvedEditPath(review)
    const target = path ? { path } : null
    if (review.editCounts) return { ...target, counts: review.editCounts }
    if (!replacement || !("file" in review)) return target
    const { before, after } = replacement
    if (!before || before === after || before.length + after.length > MAX_COMPACT_EDIT_PATCH_LENGTH) return target
    const { file, turn } = review
    if (file.added === null || file.removed === null || file.added + file.removed > 4096) return target
    const readPatch = createTurnPatchReader()
    const patch = await readPatch(threadId, turn, file.id, signal, { messageId, callId }).catch(() => undefined)
    if (signal.aborted) return null
    if (!patch || patch.length > MAX_COMPACT_EDIT_PATCH_LENGTH) return target
    const match = matchSavedEditReplacement(savedPatchReviewRows(patch), replacement)
    return match ? { ...target, counts: { added: match.added, removed: match.removed } } : target
  }).catch(() => null)
  pendingFileReviews.set(threadId, lookup)
  return lookup.finally(() => {
    if (pendingFileReviews.get(threadId) === lookup) pendingFileReviews.delete(threadId)
  })
}

interface CompactFilePreviewOptions {
  preferCurrentFile?: true
  previousReview?: TurnFileToolReview
  expectedPath?: string
  isSourceCurrent?: () => boolean
  onResolvedPath?: (path: string | undefined) => void
  readWorkspacePath?: string | null
  replacement?: SavedEditReplacement
  write?: true
}

// The file chip and expanded row deliberately share the same historical-file lookup.
// eslint-disable-next-line react-refresh/only-export-components
export async function openCompactFileForTool(
  threadId: string,
  messageId: string,
  callId: string | undefined,
  path: string,
  trigger?: HTMLButtonElement,
  options?: CompactFilePreviewOptions
): Promise<void> {
  const destination = trigger?.closest("[data-btw-pane]") ? SIDE_TAB_PREVIEW_EVENT : undefined
  const openPreview = (request: OpenResourcePreviewRequest) => emitOpenResourcePreview(request, destination)
  if (!callId) {
    openPreview({ threadId, filePath: path })
    return
  }
  const intentId = beginOpenResourcePreviewIntent(threadId)
  const current = () => options?.isSourceCurrent?.() !== false &&
    isCurrentOpenResourcePreviewIntent(threadId, intentId, 0)
  const workspacePath = destination || trigger?.closest("[data-chat-workspace-read-preview]")
    ? options?.readWorkspacePath : undefined
  const openWorkspaceRead = (filePath: string, pathKind?: "absolute"): boolean => {
    const platform = window.electron.process.platform
    if (!trigger || !workspacePath) return false
    if (options?.preferCurrentFile) {
      const { mainView, currentThreadId, showCustomizeView, workflowAgentFocusView, workflowInspectorTabs } = useAppStore.getState()
      if (destination || mainView !== "harness" || currentThreadId !== threadId || showCustomizeView ||
          workflowAgentFocusView?.threadId !== threadId || workflowInspectorTabs?.threadId !== threadId ||
          !isCompactToolDisplayEnabled()) return false
    }
    const absolute = compactWorkspaceRequestPath(filePath, workspacePath, platform, pathKind)
    if (!absolute) return false
    const name = absolute.workspaceFilePath.split("/").at(-1)
    if (!name) return false
    const { type } = getFileType(name)
    const request = { threadId, intentId, filePath: absolute.fullPath, workspacePathKind: "absolute" as const }
    if ((type !== "code" && type !== "text") || /\.(?:html?|drawio|csv|tsv)$/i.test(name)) {
      if (options?.preferCurrentFile) return false
      const legacy = resolveResourcePreviewPaths(filePath, workspacePath, platform, pathKind)
      if (legacy.fullPath === absolute.fullPath) return false
      // Keep the ordinary viewer for this file type while preserving the literal path.
      openPreview(request)
      return true
    }
    openPreview({
      ...request,
      turnFileSource: { trigger: new WeakRef(trigger) }
    })
    return true
  }
  const openTrustedPath = async (expectedPath: string): Promise<boolean> => {
    if (!canPreviewRecordedWorkspacePath(expectedPath, window.electron.process.platform)) return false
    const grant = await window.api.workspace
      .authorizeToolFilePreview({ threadId, toolCallId: callId })
      .catch(() => undefined)
    // Receipts can expire or resolve to a different occurrence during authorization.
    if (!current() || !grant?.success || grant.filePath !== expectedPath ||
        (grant.external && grant.expiresAt <= Date.now())) return false
    if (!grant.external && openWorkspaceRead(grant.filePath, "absolute")) return true
    openPreview({
      threadId,
      intentId,
      toolCallId: callId,
      filePath: grant.filePath,
      workspacePathKind: "absolute",
      externalPreviewGrant: grant.external ? grant.grant : undefined,
      externalPreviewGrantExpiresAt: grant.external ? grant.expiresAt : undefined
    })
    return true
  }
  const result = await loadEdit(threadId, messageId, callId)
  if (!current()) return
  let saved = result && typeof result === "object" ? result : undefined
  // A turn can have no net diff even when its individual edits have saved patches.
  if (saved && !("file" in saved) && saved.editCounts && !options?.preferCurrentFile &&
      (!options?.expectedPath || options.expectedPath === saved.trustedPreviewPath)) {
    const exact = await loadEdit(threadId, messageId, callId, true)
    if (!current()) return
    if (exact && typeof exact === "object" && "file" in exact && exact.editPatch &&
        (exact.trustedPreviewPath === saved.trustedPreviewPath ||
          isSameGitWorkspacePath(resolvedEditPath(exact), saved.trustedPreviewPath))) saved = exact
  }
  const previousReview = options?.previousReview
  // If a receipt vanishes or resolves to a different file, keep the diff this button belongs to.
  const latestReview = saved && "file" in saved && (!previousReview ||
    previousReview.turn === saved.turn && previousReview.file.id === saved.file.id) ? saved : undefined
  const actualPath = resolvedEditPath(previousReview ? latestReview : result)
  options?.onResolvedPath?.(actualPath)
  if (saved && !("file" in saved) && "archivedPath" in saved) {
    toast.info("这次编辑只保留了文件记录，无法预览当次差异。")
    return
  }
  // A chip for an established target must never open another occurrence or fall back to its request.
  if (options?.expectedPath && actualPath !== options.expectedPath &&
      latestReview?.trustedPreviewPath !== options.expectedPath &&
      latestReview?.archivedPath !== options.expectedPath &&
      !(latestReview?.hasEditPatch && isSameGitWorkspacePath(actualPath, options.expectedPath))) {
    toast.info("无法再确认这个文件的预览，可展开查看原始调用记录。")
    return
  }
  const review = latestReview ?? previousReview
  if (review) {
    const { turn, file } = review
    const recordedPath = latestReview?.file.currentPath
    const currentPath = recordedPath &&
      canPreviewRecordedWorkspacePath(recordedPath, window.electron.process.platform)
      ? recordedPath : undefined
    if (options?.preferCurrentFile && currentPath) {
      if (openWorkspaceRead(currentPath, "absolute")) return
      openPreview({ threadId, intentId, filePath: currentPath, workspacePathKind: "absolute" })
      return
    }
    const expectedPath = latestReview?.trustedPreviewPath
    if (options?.preferCurrentFile && expectedPath && await openTrustedPath(expectedPath)) return
    if (!current()) return
    let replacement = options?.replacement
    if (latestReview?.editPatch || latestReview?.hasEditPatch) replacement = undefined
    if (replacement) {
      const units = replacement.before.length + replacement.after.length
      if (units > MAX_COMPACT_EDIT_PATCH_LENGTH) replacement = undefined
      else if (replacement.neighbors && units + replacement.neighbors.reduce((total, neighbor) =>
        total + neighbor.before.length + neighbor.after.length, 0) > MAX_COMPACT_EDIT_PATCH_LENGTH) {
        replacement = { before: replacement.before, after: replacement.after, occurrences: replacement.occurrences }
      }
    }
    if (replacement) rememberLegacyEditReplacement([threadId, turn, file.id, messageId, callId], replacement)
    openPreview({
      threadId,
      intentId,
      filePath: file.path,
      workspacePathKind: "relative",
      turnFile: {
        turn,
        id: file.id,
        edit: options?.replacement || options?.write || latestReview?.editPatch || latestReview?.hasEditPatch || latestReview?.editCounts
          ? { messageId, callId }
          : undefined,
        trigger: trigger ? new WeakRef(trigger) : undefined,
        currentPath
      }
    })
    return
  }
  if (saved?.trustedPreviewPath && await openTrustedPath(saved.trustedPreviewPath)) return
  if (!current()) return
  if (options?.expectedPath) {
    toast.info("文件预览授权已失效，可在工作区中重新选择文件。")
    return
  }
  if (!options?.preferCurrentFile && result === null && openWorkspaceRead(path)) return
  openPreview({ threadId, intentId, filePath: path })
}

interface Props {
  threadId: string
  messageId: string
  callId: string
  path: string
  successful: boolean
  onReplacementMatch?: (counts: { added: number; removed: number }) => void
  isSourceCurrent?: () => boolean
  onResolvedPath?: (path: string | undefined) => void
  expectedPath?: string
  onOpenOriginal?: (trigger: HTMLButtonElement) => void
  readWorkspacePath?: string | null
}

export function CompactEditDetail({
  call,
  applied,
  occurrences = 1,
  neighbors,
  ...props
}: Props & { call: ToolCall; applied: boolean; occurrences?: number; neighbors?: SavedEditReplacement["neighbors"] }): React.JSX.Element | null {
  const before = call.args?.old_string ?? call.args?.old_str
  const after = call.args?.new_string ?? call.args?.new_str
  if (
    !props.successful || !applied ||
    call.name !== "edit_file" ||
    typeof before !== "string" ||
    typeof after !== "string"
  )
    return <SavedTurnEdit {...props} />

  const snippet = (value: string) => (value.length > 4096 ? value.slice(0, 4096) + "…" : value)
  const openOriginal = props.expectedPath ? undefined : props.onOpenOriginal
  const parameters = (
    <section
      className="mb-2 min-w-0 overflow-hidden rounded-xl border border-border"
      aria-label="本次替换参数"
    >
      <header className="flex items-center justify-between px-3 py-1 text-xs text-muted-foreground">
        本次替换参数
        <button
          type="button"
          className="hover:underline"
          onClick={(event) => {
            if (openOriginal) {
              openOriginal(event.currentTarget)
              return
            }
            void openCompactFileForTool(
              props.threadId,
              props.messageId,
              props.callId,
              props.path,
              event.currentTarget,
              {
                preferCurrentFile: true, isSourceCurrent: props.isSourceCurrent,
                expectedPath: props.expectedPath,
                readWorkspacePath: props.readWorkspacePath,
                onResolvedPath: props.onResolvedPath
              }
            )
          }}
        >
          {openOriginal ? "查看原始调用记录" : "查看文件"}
        </button>
      </header>
      <pre
        aria-label="替换前"
        className="m-0 max-h-32 overflow-auto whitespace-pre-wrap break-all bg-status-critical/10 px-3 py-1 font-mono"
      >
        {snippet(before)}
      </pre>
      <pre
        aria-label="替换后"
        className="m-0 max-h-32 overflow-auto whitespace-pre-wrap break-all bg-status-nominal/10 px-3 py-1 font-mono"
      >
        {snippet(after)}
      </pre>
    </section>
  )
  return <SavedTurnEdit {...props} replacement={{ before, after, occurrences, neighbors }} fallback={parameters} />
}

function SavedTurnEdit({
  threadId,
  messageId,
  callId,
  path,
  successful,
  isSourceCurrent,
  onResolvedPath,
  onReplacementMatch,
  expectedPath,
  onOpenOriginal,
  readWorkspacePath,
  replacement,
  fallback
}: Props & { replacement?: SavedEditReplacement; fallback?: ReactNode }): ReactNode {
  const key = JSON.stringify([threadId, messageId, callId, path])
  const [result, setResult] = useState<{ key: string; saved?: TurnFileToolReview }>()
  const readPatch = useMemo(() => createTurnPatchReader(), [])
  const saved = successful && result?.key === key ? result.saved : undefined
  const editPatch = saved?.editPatch
  const highlightPath = saved?.file.path ?? path
  const reportPath = useEffectEvent((path: string | undefined) => onResolvedPath?.(path))
  const reportCounts = useEffectEvent((counts: NonNullable<TurnFileToolReview["editCounts"]>) => {
    onReplacementMatch?.(counts)
  })
  useEffect(() => {
    if (!successful) return
    let active = true
    void loadEdit(threadId, messageId, callId, true).then((review) => {
      if (active) {
        reportPath(resolvedEditPath(review))
        if (review && typeof review === "object" && review.editCounts) reportCounts(review.editCounts)
        setResult({ key, saved: review && typeof review === "object" && "file" in review ? review : undefined })
      }
    })
    return () => {
      active = false
    }
  }, [threadId, messageId, callId, path, successful, key])

  if (!successful) return null
  if (result?.key !== key) {
    if (!expectedPath && fallback) return fallback
    return (
      <span role="status" className="text-sm text-muted-foreground">
        正在读取差异…
      </span>
    )
  }
  if (!saved) {
    if (fallback) return fallback
    const openOriginal = expectedPath ? undefined : onOpenOriginal
    return (
      <button
        type="button"
        onClick={(event) =>
          openOriginal
            ? openOriginal(event.currentTarget)
            : void openCompactFileForTool(threadId, messageId, callId, path, event.currentTarget, {
                isSourceCurrent, onResolvedPath, expectedPath
              })
        }
        className="text-sm text-foreground underline-offset-2 hover:underline"
      >
        {openOriginal ? "查看原始调用记录" : "打开文件"}
      </button>
    )
  }
  const { turn, file } = saved
  const patch = (
    <div className="[&_.h-full]:h-auto [&_[role=list]]:h-auto! [&_[role=list]]:max-h-60!">
      <TurnPatchView key={key} thread={threadId} turn={turn} id={file.id} readPatch={readPatch}
        inline compactPath={highlightPath} replacement={replacement} editPatch={editPatch} editSource={{ messageId, callId }}
        fallback={fallback} onReplacementMatch={saved.editCounts ? undefined : onReplacementMatch} />
    </div>
  )
  if (replacement || editPatch) {
    return <div className="mb-2 overflow-hidden rounded-xl border border-border bg-card">{patch}</div>
  }
  const ordinaryPath = file.currentPath ?? saved.trustedPreviewPath
  return (
    <section
      className="mb-2 min-w-0 overflow-hidden rounded-xl border border-border bg-card"
      aria-label="本轮差异"
    >
      <header className="compact-diff-header flex items-center gap-2 border-b border-border px-3 py-1 text-xs text-muted-foreground">
        本轮差异
        {file.added !== null && (
          <span className="text-status-nominal-foreground">+{file.added}</span>
        )}
        {file.removed !== null && (
          <span className="text-status-critical-foreground">−{file.removed}</span>
        )}
        {ordinaryPath && canPreviewRecordedWorkspacePath(ordinaryPath, window.electron.process.platform) && (
          <button type="button" className="ml-auto hover:underline" onClick={(event) =>
            void openCompactFileForTool(threadId, messageId, callId, path, event.currentTarget, {
              preferCurrentFile: true, previousReview: saved, isSourceCurrent, onResolvedPath, readWorkspacePath
            })
          }>查看文件</button>
        )}
      </header>
      {patch}
    </section>
  )
}
