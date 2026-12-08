import type { ThreadIncarnationSnapshot } from "../../shared/thread-incarnation"
import { createHash } from "node:crypto"
import { captureThreadIncarnation, type ThreadIncarnationRow } from "../services/thread-incarnation"

export function imageDirectoryName(threadId: string, row: ThreadIncarnationRow) {
  return imageDirectoryForIncarnation(threadId, captureThreadIncarnation(row))
}

export function imageDirectoryForIncarnation(
  threadId: string,
  incarnation: ThreadIncarnationSnapshot
) {
  return createHash("sha256")
    .update(JSON.stringify([threadId, incarnation]))
    .digest("hex")
}
