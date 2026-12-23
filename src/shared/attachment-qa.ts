import type { FileJobScope, FileJobTicket } from "./file-jobs"

export interface AttachmentQaTarget {
  scope: FileJobScope
  /** Actual receiving Bot, independent of the member who imported a group file. */
  recipient?: string
}

export interface AttachmentQaSummary {
  inline?: true
  id: string
  files: string[]
  recipient: string
  model: string
  images: boolean
  created: number
  expires: number
}

export interface AttachmentQaTurn {
  question: string
  answer?: string
  status: "unknown" | "failed" | "answered" | "stopped"
  /** Host-verified locations, never raw tool results. */
  evidence: string[]
}

export interface AttachmentQaRecord extends AttachmentQaSummary {
  turns: AttachmentQaTurn[]
}

export interface AttachmentCitation {
  name: string
  location: string
  number: number
  text: string
}

export interface AttachmentQaApi {
  citation?(thread: string, href: string): Promise<AttachmentCitation>
  list(target: AttachmentQaTarget): Promise<AttachmentQaSummary[]>
  read(target: AttachmentQaTarget, id: string): Promise<AttachmentQaRecord>
  remove(target: AttachmentQaTarget, id: string): Promise<void>
  release(ticket: FileJobTicket): Promise<void>
}
