import type { FileAttachment } from "./file-attachment"

export type FileJobScope = (
  | { kind: "thread"; threadId: string; workspacePath: string | null }
  | { kind: "bot"; botId: string; groupId?: string; workId?: string; threadId?: string }
) & {
  /** Optional observations for excerpt sizing only. Never grant access or identify a draft. */
  modelId?: string
  usedInputTokens?: number
  userTextChars?: number
  fairText?: true
  entry?: "ordinary" | "project" | "feature" | "bot-new" | "bot-private" | "bot-group"
  previewOnly?: true
}

export type FileJobSource =
  | { kind: "bytes"; filename: string; size: number }
  | { kind: "selected"; grant: string; filePath: string }
  | { kind: "workspace"; filePath: string }

export interface FileJobItem {
  attachmentId: string
  attempt: number
  source: FileJobSource
}

export interface FileJobTicket {
  token: string
  attachmentId: string
  attempt: number
}

export interface FileJobBudget {
  count: number
  bytes: number
  chars: number
  images: number
  imageBytes?: number
  /** Published file jobs already included in this draft's totals. */
  jobIds?: string[]
  /** Ordinary staged figure IDs or Bot retained input IDs in this scope. */
  imageRefs?: string[]
}

/** Display-only data. No path, job proof, model receipt or arbitrary binary payload. */
export type DraftDocumentSnapshot = Pick<FileAttachment,
  "content" | "figureAnchors" | "truncated" | "visualNotice"
> & { pdf?: ArrayBuffer }

/** Verified complete passages only. These are local draft data, never persisted as part of a file. */
export interface DraftExcerpt {
  sha256: string
  parserVersion: 1
  head?: { text: string; location: string }
  tail?: { text: string; location: string }
  unavailable?: string
  workbook?: import("./sheet-range").DraftWorkbook
  /** Parser worker to main process only. Never attach to receipts, previews or messages. */
  search?: DraftSearchIndex
}

export interface DraftSearchIndex {
  text: string
  marks: [start: number, location: string][]
  partial: boolean
}

export interface DraftSearchRequest {
  query: string
  backward: boolean
  cursor?: number
}

export interface DraftSearchResult {
  partial: boolean
  length: number
  hit?: {
    offset: number
    content: string
    start: number
    end: number
    location: string
  }
}

export interface FileJobsApi {
  attachmentQa?: import("./attachment-qa").AttachmentQaApi
  readDraftExcerpt?(scope: FileJobScope, file: FileAttachment): Promise<Omit<DraftExcerpt, "search"> | null>
  searchDraft?(scope: FileJobScope, file: FileAttachment, request: DraftSearchRequest): Promise<DraftSearchResult | null>
  readDraftDocument?(ticket: FileJobTicket): Promise<DraftDocumentSnapshot | null>
  releaseDraftDocument?(ticket: FileJobTicket): Promise<void>
  allocateDraft(scope: FileJobScope, files: FileAttachment[], tickets?: FileJobTicket[]): Promise<FileAttachment[]>
  releaseDraftText(tokens: string[]): Promise<void>
  reserveJobs(scope: FileJobScope, items: FileJobItem[], existing: FileJobBudget): Promise<FileJobTicket[]>
  activateJob(ticket: FileJobTicket): Promise<void>
  runJob(ticket: FileJobTicket, bytes?: ArrayBuffer, maxLength?: number, existing?: FileJobBudget): Promise<FileAttachment>
  cancelJob(ticket: FileJobTicket): Promise<void>
  acceptJob(ticket: FileJobTicket, durable?: boolean): Promise<void>
  acceptJobs(tickets: FileJobTicket[], durable?: boolean): Promise<void>
  acceptedJobIds?(scope: FileJobScope, tickets: FileJobTicket[]): Promise<string[]>
  forgetAcceptedJobs?(scope: FileJobScope, tickets: FileJobTicket[]): Promise<void>
  clipboardImage(): Promise<{ filename: string; size: number; token: string } | null>
  readClipboardImage(token: string, ticket: FileJobTicket): Promise<ArrayBuffer>
  forgetClipboardImage(token: string): void
}
