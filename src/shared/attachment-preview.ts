import type { FileAttachment } from "./file-attachment"

/** Only display data crosses the bridge. No disk paths or model request are needed. */
export interface LocalFilePreview {
  office?: import("./workspace-file-preview").WorkspaceOfficePreviewData
  pdf?: ArrayBuffer
  text?: string
  truncated?: boolean
  unavailable?: string
}

/** Card position includes direct images. A label alone never grants file access. */
export interface SentDocumentQuery {
  position: number
  filename: string
  parentAttachmentId?: string
}

export interface SentDocument {
  preview?: LocalFilePreview
  file: FileAttachment
  /** Local-only images omitted from the model submission. */
  figures?: PreviewFigure[]
  pdf?: ArrayBuffer
}

export type SentDocumentReader = (query: SentDocumentQuery) => Promise<SentDocument | null>

/** Display metadata. The main process resolves selectors inside their authorized message or draft. */
export interface PreviewFigure {
  id: string
  filename: string
  group?: string
  parentAttachmentId?: string
  figureIndex?: number
  /** Position in the authorized, ordered submission including text-only files. */
  cardPosition?: number
  available: boolean
  url?: string
}

export const PREVIEW_PAGE_SIZE = 4
export type PreviewPixels = { kind: "thumbnail" | "full"; ids: string[] }
export type PreviewQuery = { kind: "manifest" } | PreviewPixels
export type PreviewReader = (query: PreviewQuery) => Promise<PreviewFigure[]>
export type BotPreviewScope =
  | { kind: "group-message"; groupId: string; messageId: string }
  | { kind: "message"; botId: string; workId?: string; projectMainThreadId?: string; messageId: string }
  | { kind: "draft"; botId: string; groupId?: string; workId?: string; projectMainThreadId?: string; inputId: string }

export function botPreviewFigureId(inputId: string, index: number) {
  return inputId + "/" + index
}
