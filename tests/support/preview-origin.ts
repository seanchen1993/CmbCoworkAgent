import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { draftOrigin, fingerprint, rememberOrigin } from "../../src/main/preview-origin"
import { openStableFileHandle } from "../../src/main/services/stable-file-handle"
import type { FileAttachment } from "../../src/shared/file-attachment"

// These unit tests build messages below file-jobs. Register a real original before
// testing the narrower message permissions, never the internal Bot delivery path.
export async function registerTestOriginal(root: string, thread: string | undefined,
  file: FileAttachment, data: string | Uint8Array = file.content) {
  const path = join(root, randomUUID())
  await writeFile(path, data)
  const handle = await openStableFileHandle(root, path)
  try {
    const ticket = { token: randomUUID(), attachmentId: file.attachmentId ?? randomUUID(), attempt: 1 }
    if (thread && !file.botInputId) {
      const { ordinaryDocumentSeal } = await import("../../src/main/ordinary-attachment-provenance")
      const { captureOrdinaryImageDraft } = await import("../../src/main/workspace-chat-image")
      file.previewOrigin = draftOrigin(1, ticket)
      file.sourceSeal = ordinaryDocumentSeal(thread, captureOrdinaryImageDraft(thread, null, () => {}), file)
    }
    rememberOrigin(1, ticket, thread ?? "fixture", file, { location: { root, path }, identity: fingerprint(handle) })
  } finally { await handle.close() }
  return path
}
