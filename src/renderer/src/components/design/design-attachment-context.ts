import type { FileAttachment } from "./types"

const PER_FILE_INLINE_LIMIT = 6 * 1024
const TOTAL_INLINE_LIMIT = 16 * 1024

export interface SyncedAttachmentContext {
  attachmentsDir?: string
  attachmentFiles?: Array<{ filename: string; targetPath: string }>
}

export function textByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

export function buildDesignAttachmentContext(
  files: readonly FileAttachment[],
  synced: SyncedAttachmentContext = {}
): { inline: string; workspace: string } {
  let remaining = TOTAL_INLINE_LIMIT
  const inline: string[] = []
  const workspace = synced.attachmentsDir
    ? [`[Workspace attachment directory]\n${synced.attachmentsDir}`,
      ...(synced.attachmentFiles ?? []).map((file) => `- ${file.filename}: ${file.targetPath}`)]
    : []
  for (const file of files) {
    const content = file.content?.trim() ?? ""
    const syncedFile = synced.attachmentFiles?.find((item) => item.filename === file.filename)
    if (syncedFile && (textByteLength(content) > PER_FILE_INLINE_LIMIT || file.truncated)) continue
    if (!content || remaining <= 0) continue
    const candidate = content.slice(0, Math.min(content.length, PER_FILE_INLINE_LIMIT))
    const bytes = textByteLength(candidate)
    if (bytes > remaining) continue
    inline.push(`### ${file.filename}${file.truncated ? " (truncated)" : ""}\n${candidate}`)
    remaining -= bytes
  }
  return {
    inline: inline.length ? `[Attached files]\n${inline.join("\n\n")}` : "",
    workspace: workspace.length ? workspace.join("\n") : ""
  }
}
