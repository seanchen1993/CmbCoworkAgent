import type { FileAttachment } from "./file-attachment"

/** Card position includes direct images. A label alone never grants file access. */
export interface SentDocumentQuery {
  position: number
  filename: string
  parentAttachmentId?: string
}

export interface SentDocument {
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
  | { kind: "message"; botId: string; workId?: string; messageId: string }
  | { kind: "draft"; botId: string; groupId?: string; workId?: string; inputId: string }

export function botPreviewFigureId(inputId: string, index: number) {
  return inputId + "/" + index
}
