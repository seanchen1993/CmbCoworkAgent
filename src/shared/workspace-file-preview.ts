import type { BotDeliveredFileSource } from "./bots/file-delivery"

export const WORKSPACE_FILE_PREVIEW_CANCELLED = "WORKSPACE_FILE_PREVIEW_CANCELLED"

// A preview page must stay cheap to clone over IPC and cheap to project in React.
// Files above either budget are explicitly paged instead of being read/split whole.
export const WORKSPACE_FILE_PREVIEW_MAX_TEXT_BYTES = 64 * 1024
export const WORKSPACE_FILE_PREVIEW_MAX_TEXT_LINES = 500
export const WORKSPACE_FILE_PREVIEW_RENDERER_CACHE_BYTES = 2 * 1024 * 1024
export const WORKSPACE_FILE_PREVIEW_MAX_LANE_LENGTH = 160
export const WORKSPACE_FILE_PREVIEW_MAX_TOKEN_LENGTH = 160
export const OFFICE_PREVIEW_MAX_OUTPUT_BYTES = 64 * 1024
export const OFFICE_PREVIEW_MAX_NODES = 2_000
export const OFFICE_PREVIEW_MAX_ROWS = 200
export const OFFICE_PREVIEW_MAX_COLUMNS = 50
export const OFFICE_PREVIEW_MAX_SHEETS = 20
// Re-encoded pixels travel separately from the 64 KiB semantic document.
export const OFFICE_PREVIEW_MAX_IMAGES = 256
export const OFFICE_PREVIEW_MAX_IMAGE_BYTES = 256 * 1024
export const OFFICE_PREVIEW_MAX_TOTAL_IMAGE_BYTES = 4 * 1024 * 1024
export const OFFICE_PREVIEW_IMAGE_EDGE = 1024

/** Only single-frame, simple lossy WebP from our encoder. No URLs or arbitrary media. */
export function isOfficePreviewImage(value: unknown): value is ArrayBuffer {
  if (
    !(value instanceof ArrayBuffer) ||
    value.byteLength < 30 ||
    value.byteLength > OFFICE_PREVIEW_MAX_IMAGE_BYTES
  )
    return false
  const data = new DataView(value)
  const width = data.getUint16(26, true) & 0x3fff
  const height = data.getUint16(28, true) & 0x3fff
  return (
    data.getUint32(0) === 0x52494646 &&
    data.getUint32(4, true) === value.byteLength - 8 &&
    data.getUint32(8) === 0x57454250 &&
    data.getUint32(12) === 0x56503820 &&
    data.getUint8(23) === 0x9d &&
    data.getUint16(24) === 0x012a &&
    width > 0 &&
    height > 0 &&
    Math.max(width, height) <= OFFICE_PREVIEW_IMAGE_EDGE
  )
}

export const WORKSPACE_FILE_PREVIEW_ERROR_CODES = {
  CANCELLED: "cancelled",
  NOT_FOUND: "not-found",
  FILESYSTEM_PERMISSION_DENIED: "filesystem-permission-denied",
  SOURCE_AUTHORIZATION_MISSING: "source-authorization-missing",
  SOURCE_AUTHORIZATION_INVALID: "source-authorization-invalid",
  SOURCE_OUTSIDE_TRUSTED_ROOT: "source-outside-trusted-root",
  WORKSPACE_UNAVAILABLE: "workspace-unavailable",
  NOT_REGULAR_FILE: "not-regular-file",
  FILE_CHANGED: "file-changed",
  INVALID_REQUEST: "invalid-request",
  CAPACITY_EXCEEDED: "capacity-exceeded",
  UNKNOWN: "unknown"
} as const

export type WorkspaceFilePreviewErrorCode =
  (typeof WORKSPACE_FILE_PREVIEW_ERROR_CODES)[keyof typeof WORKSPACE_FILE_PREVIEW_ERROR_CODES]

/**
 * Workspace previews normally use a path relative to the thread's authoritative
 * workspace. `auto` is reserved for a known file-index source whose slash-prefixed
 * candidate remains ambiguous while renderer metadata hydrates; ordinary tool
 * arguments must retain their OS absolute/relative semantics.
 */
export type WorkspaceFilePreviewWorkspacePathKind = "relative" | "absolute" | "auto"

export type WorkspaceFilePreviewSource =
  | {
      threadId: string
      filePath: string
      workspacePathKind?: WorkspaceFilePreviewWorkspacePathKind
      /** Bot group previews resolve the retained shared directory, not a member's thread. */
      botGroupId?: string
      /** A project main thread and Bot must still be bound at the time of a library read. */
      botProjectOwnerId?: string
      /** Ordinary task links retain the task thread. Its parent determines the live project. */
      botProjectWork?: { workId: string; parentThreadId: string }
      externalGrant?: never
      knowledgeBaseId?: never
    }
  | {
      externalGrant: string
      knowledgeBaseId?: never
      filePath: string
      threadId?: never
      botGroupId?: never
      botProjectOwnerId?: never
      botProjectWork?: never
      workspacePathKind?: never
    }
  | {
      knowledgeBaseId: string
      filePath: string
      threadId?: never
      botGroupId?: never
      botProjectOwnerId?: never
      botProjectWork?: never
      externalGrant?: never
      workspacePathKind?: never
    }

export interface WorkspaceFilePreviewRequestBase {
  source: WorkspaceFilePreviewSource
  lane: string
  requestToken: string
}

export interface WorkspaceFilePreviewReadRequest extends WorkspaceFilePreviewRequestBase {
  offset?: number
  /** Opt-in semantic preview; ordinary workspace/context reads remain raw text. */
  officePreview?: true
}

export interface WorkspaceFilePreviewOpenMediaRequest extends WorkspaceFilePreviewRequestBase {
  mimeType?: string
  /** Bind a delivered Markdown image request to the still-linked desktop work. */
  botDeliveryImage?: BotDeliveredFileSource
}

export interface WorkspaceFilePreviewCancelRequest {
  lanePrefix: string
  requestToken: string
}

export interface WorkspaceFilePreviewReleaseRequest {
  previewUrl: string
}

export interface ToolFilePreviewGrantRequest {
  threadId: string
  toolCallId: string
}

export type ToolFilePreviewGrantResult =
  | {
      success: true
      external: false
      filePath: string
    }
  | {
      success: true
      external: true
      filePath: string
      grant: string
      expiresAt: number
    }
  | {
      success: false
      error: string
    }

export interface WorkspaceSheetDrawing {
  /** Zero-based coordinates relative to the projected rows. rows.length means after the table. */
  row: number
  column: number
  ordinal?: number
  image?: number
  reason?: string
}

export type WorkspaceOfficePreviewData =
  | { kind: "docx"; html: string; images?: ArrayBuffer[] }
  | { kind: "pptx"; html: string; images?: ArrayBuffer[] }
  | {
      kind: "spreadsheet"
      notice?: string
      images?: ArrayBuffer[]
      sheets: {
        name: string
        rows: string[][]
        truncated: boolean
        drawings?: WorkspaceSheetDrawing[]
      }[]
      truncated: boolean
    }

export interface WorkspaceFilePreviewTextResult {
  success: true
  content: string
  contentBytes: number
  size: number
  modified_at: string
  /** Canonical file path relative to the authorized workspace root. */
  canonicalWorkspacePath?: string
  canonicalWorkspaceRoot?: string
  offset: number
  nextOffset: number | null
  hasMore: boolean
  hasPrevious: boolean
  truncated: boolean
  lineCount: number
  /** Bounded semantic data, present only when explicitly requested. */
  office?: WorkspaceOfficePreviewData
}

export interface WorkspaceFilePreviewMediaResult {
  success: true
  previewUrl: string | null
  inlineAllowed: boolean
  inlineBlockedReason?: string
  size: number
  modified_at: string
  mimeType: string
  canonicalWorkspacePath?: string
  canonicalWorkspaceRoot?: string
}

export interface WorkspaceFilePreviewFailure {
  success: false
  error: string
  errorCode?: WorkspaceFilePreviewErrorCode
  cancelled?: boolean
}

export type WorkspaceFilePreviewReadResult =
  | WorkspaceFilePreviewTextResult
  | WorkspaceFilePreviewFailure

export type WorkspaceFilePreviewOpenMediaResult =
  | WorkspaceFilePreviewMediaResult
  | WorkspaceFilePreviewFailure
