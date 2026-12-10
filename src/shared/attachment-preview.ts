/** Display metadata. The main process resolves selectors inside their authorized message or draft. */
export interface PreviewFigure {
  id: string
  filename: string
  group?: string
  parentAttachmentId?: string
  figureIndex?: number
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
