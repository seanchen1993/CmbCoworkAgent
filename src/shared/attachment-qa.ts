import type { FileJobScope, FileJobTicket } from "./file-jobs"

export interface AttachmentQaTarget {
  scope: FileJobScope
  /** Actual receiving Bot, independent of the member who imported a group file. */
  recipient?: string
}

export interface AttachmentQaSummary {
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

export interface AttachmentQaReady {
  files: string[]
  recipient: string
  model: string
  vision: boolean
  hasImages: boolean
  hasText: boolean
  missing: string[]
  history?: AttachmentQaRecord
}

export interface AttachmentQaApi {
  list(target: AttachmentQaTarget): Promise<AttachmentQaSummary[]>
  read(target: AttachmentQaTarget, id: string): Promise<AttachmentQaRecord>
  remove(target: AttachmentQaTarget, id: string): Promise<void>
  /** New random UUID per opening, so close can cancel an unfinished prepare. */
  prepare(
    target: AttachmentQaTarget,
    session: string,
    source: { tickets: FileJobTicket[] } | { id: string }
  ): Promise<AttachmentQaReady>
  /** One-based, strictly increasing within session including failed turns. */
  ask(
    session: string,
    sequence: number,
    question: string,
    images: boolean
  ): Promise<AttachmentQaRecord>
  /** Close on stop, unmount or any change of scope. Reopen via history. */
  close(session: string): Promise<void>
  release(ticket: FileJobTicket): Promise<void>
}
