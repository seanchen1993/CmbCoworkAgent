import type { StructuredPatch } from "diff"

export interface TurnFileSummary {
  turnId: string
  /** Last guided user row, when the display anchor differs from the file owner. */
  anchorUserId?: string
  /** First message of a history window whose opening user row is on an earlier page. */
  leadingMessageId?: string
  /** Durable end of this turn when a detached notification has no visible user row. */
  notificationBoundary?: { ordinal: number; lastOwnedMessageId: string }
  files: number
  added: number
  removed: number
  unknown: number
  incomplete?: boolean
  reverted: boolean
}

export interface TurnFileItem {
  id: number
  path: string
  /** Absolute shortcut to the current file when the recorded workspace still owns it. */
  currentPath: string | null
  added: number | null
  removed: number | null
  reviewable: boolean
  note: string
  /** Temporary original to inspect after an interrupted restore or cleanup failure. */
  recoveryPath?: string
}

export interface TurnFileToolReview {
  turn: string
  file: Pick<TurnFileItem, "id" | "path" | "currentPath" | "added" | "removed">
  /** A unique receipt matched this saved file, so a fresh grant may open this exact path. */
  trustedPreviewPath?: string
  /** Actual line changes in this tool call, independent of the net turn diff. */
  editCounts?: { added: number; removed: number }
  /** Exact hunks requested when expanding this edit. */
  editPatch?: StructuredPatch["hunks"]
  /** The archived patch can be loaded by the original tool identity. */
  hasEditPatch?: true
  /** Compare an archived patch with an earlier file selection after a workspace change. */
  archivedPath?: string
}

/** An archived path is a historical label. Only a live receipt can authorize a file preview. */
export type TurnFileToolReviewResult =
  | TurnFileToolReview
  | { trustedPreviewPath: string; editCounts?: TurnFileToolReview["editCounts"] }
  | { archivedPath: string; trustedPreviewPath?: never; editCounts?: never }
  | "ambiguous"
  | null

export const MAX_COMPACT_WRITE_TARGETS = 128
export type CompactWriteCall = readonly [messageId: string, toolCallId: string]

/** Raw replacement args describe a request. The native receipts confirm it was applied. */
export function hasCompactFileMutationReceipt(name: string, result?: unknown): boolean {
  if (typeof result !== "string" || (name !== "edit_file" && name !== "write_file")) return false
  // A post-write hook can ask for review after the sandbox has already persisted the file.
  if (result.startsWith(`${name} '`)) {
    return /' succeeded\. File is persisted on disk — do not retry; address the hook feedback below in your next turn\.\r?\n\[Hook /.test(result)
  }
  const prefix = name === "write_file" ? "Successfully wrote to " : "Successfully replaced "
  if (!result.startsWith(prefix)) return false
  // POSIX names can contain quotes and newlines, including text that looks like a hook annotation.
  return /^(?:Successfully wrote to |Successfully replaced \d+ occurrence\(s\) in )'.+?'(?=\s*$|\r?\n\r?\n\[Hook (?:output|context|notice|requested review|stopped turn)\b)/s.test(result)
}

export interface TurnRewindPreview {
  workspacePath: string
  canonicalWorkspaceRoot?: string
  files: { path: string; state: "restore" | "delete" | "blocked" | "ignored"; reason: string }[]
  canApply: boolean
}

export interface TurnRewindResult {
  workspacePath: string
  canonicalWorkspaceRoot?: string
  paths: string[]
}

export const TURN_FILE_EDITORS = ["vscode", "idea", "webstorm"] as const

export type TurnFileAction = {
  path: string
  currentPath: string
} & (
  { action: "open-default" | "reveal" | "save-as" } |
  { action: "open-in-ide"; editor: typeof TURN_FILE_EDITORS[number] }
)

const DEFAULT_APP_DOCUMENT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "pdf", "csv", "tsv", "rtf", "docx", "xlsx", "pptx",
  "odt", "ods", "odp", "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff",
  "mp3", "m4a", "wav", "ogg", "flac", "mp4", "m4v", "mov", "webm"
])

export function canOpenTurnFileInDefaultApp(filePath: string): boolean {
  const extension = /\.([\da-z]+)$/i.exec(filePath)?.[1]
  return extension !== undefined && DEFAULT_APP_DOCUMENT_EXTENSIONS.has(extension.toLowerCase())
}

export type TurnFileActionResult = boolean | { status: "needs-executable-path"; message: string }

export interface TurnFilesApi {
  setCompactEditCapture(enabled: boolean): Promise<void>
  onRecovered(callback: () => void): () => void
  summaries(thread: string, messageIds: string[], leadingMessageId?: string): Promise<TurnFileSummary[]>
  reviewForTool(
    thread: string, messageId: string, toolCallId: string, includeEditPatch?: true
  ): Promise<TurnFileToolReviewResult>
  compactWriteTargets(thread: string, calls: readonly CompactWriteCall[]): Promise<(string | null)[]>
  files(thread: string, turn: string): Promise<TurnFileItem[]>
  fileAction(thread: string, request: TurnFileAction): Promise<TurnFileActionResult>
  workspaceStatus(thread: string, paths: string[], request?: string): Promise<Record<string, string> | null>
  workspaceChanges(thread: string, request: string): Promise<string[] | null>
  workspaceStatusPathSpellings(thread: string, paths: string[]): Promise<Record<string, string> | null>
  workspaceLfsStatus(thread: string, request: string): Promise<{ values: Record<string, string>; incomplete: boolean } | null>
  cancelStatusFilter(thread: string, request: string): Promise<void>
  patch(thread: string, turn: string, id: number): Promise<string>
  preview(thread: string, turn: string): Promise<TurnRewindPreview>
  rewind(thread: string, turn: string): Promise<TurnRewindResult>
}
