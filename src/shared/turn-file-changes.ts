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
  onRecovered(callback: () => void): () => void
  summaries(thread: string, messageIds: string[], leadingMessageId?: string): Promise<TurnFileSummary[]>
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
