import type { DraftDocumentSnapshot, FileJobTicket } from "../shared/file-jobs"

interface Entry {
  owner: number
  ticket: FileJobTicket
  expires: number
  bytes: number
  snapshot: DraftDocumentSnapshot
  botInputId?: string
  assertCurrent(): void
}

/** Only a successful local import can populate this cache. No original paths, model
 * receipts or persistent identifiers can be exchanged for a preview here. */
export class DraftDocumentSnapshots {
  private readonly entries = new Map<string, Entry>()
  private bytes = 0

  constructor(
    private readonly maxBytes = 128 * 1024 * 1024,
    private readonly ttl = 60 * 60 * 1000
  ) {}

  private drop(entry: Entry) {
    if (this.entries.delete(entry.ticket.token)) this.bytes -= entry.bytes
  }

  remember(
    owner: number,
    ticket: FileJobTicket,
    snapshot: DraftDocumentSnapshot,
    assertCurrent: () => void,
    botInputId?: string
  ) {
    const bytes =
      2 * (snapshot.content.length + (snapshot.visualNotice?.length ?? 0)) +
      (snapshot.pdf?.byteLength ?? 0) +
      128 * (snapshot.figureAnchors?.length ?? 0)
    if (bytes > this.maxBytes) return
    const previous = this.entries.get(ticket.token)
    if (previous) this.drop(previous)
    for (const entry of this.entries.values()) {
      if (this.bytes + bytes <= this.maxBytes && this.entries.size < 512) break
      this.drop(entry)
    }
    this.entries.set(ticket.token, {
      owner,
      ticket,
      bytes,
      snapshot,
      botInputId,
      assertCurrent,
      expires: Date.now() + this.ttl
    })
    this.bytes += bytes
  }

  private match(owner: number, ticket: FileJobTicket) {
    const entry = this.entries.get(ticket?.token)
    return entry?.owner === owner &&
      entry.ticket.attachmentId === ticket.attachmentId &&
      entry.ticket.attempt === ticket.attempt
      ? entry
      : undefined
  }

  readBot(owner: number, ticket: FileJobTicket, input: string) {
    if (!input || this.match(owner, ticket)?.botInputId !== input) return null
    return this.read(owner, ticket)
  }

  read(owner: number, ticket: FileJobTicket) {
    const entry = this.match(owner, ticket)
    if (!entry) return null
    if (entry.expires > Date.now()) {
      try {
        entry.assertCurrent()
        return entry.snapshot
      } catch {
        // A changed workspace, thread incarnation or Bot receipt retires the grant.
      }
    }
    this.drop(entry)
    return null
  }

  release(owner: number, ticket: FileJobTicket) {
    const entry = this.match(owner, ticket)
    if (entry) this.drop(entry)
  }

  expire(now = Date.now(), owner?: number) {
    for (const entry of this.entries.values())
      if (entry.owner === owner || entry.expires <= now) this.drop(entry)
  }
}
