import type { FileAttachment } from "./file-attachment"

export type FileJobScope = (
  | { kind: "thread"; threadId: string; workspacePath: string | null }
  | { kind: "bot"; botId: string; groupId?: string; workId?: string; threadId?: string }
  | { kind: "design"; designSessionId: string; workspacePath: string | null }
  | { kind: "design-draft"; draftId: string; workspacePath?: string | null }
) & {
  /** Optional observations for excerpt sizing only. Never grant access or identify a draft. */
  modelId?: string
  usedInputTokens?: number
  userTextChars?: number
  fairText?: true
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

export interface FileJobsApi {
  readDraftDocument?(ticket: FileJobTicket): Promise<DraftDocumentSnapshot | null>
  releaseDraftDocument?(ticket: FileJobTicket): Promise<void>
  allocateDraft(scope: FileJobScope, files: FileAttachment[]): Promise<FileAttachment[]>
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
