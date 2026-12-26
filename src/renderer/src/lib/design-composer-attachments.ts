import type { FileAttachment } from "../../../shared/file-attachment"

export function hasVisualDesignAttachments(files: readonly FileAttachment[] | null | undefined) {
  return Boolean(files?.some(file => file.image || file.embeddedImages?.length))
}

export function designAttachmentImageIds(files: readonly FileAttachment[] | null | undefined) {
  return (files ?? []).flatMap(file => file.image ? [file.image.id] : file.embeddedImages?.map(image => image.id) ?? [])
}

export function stripDesignVisualAttachments(files: readonly FileAttachment[]) {
  return files.map(file => ({
    ...file,
    image: undefined,
    embeddedImages: undefined,
    embeddedImageCount: undefined
  }))
}

export function matchesDesignAttachmentIdentity(
  candidate: Pick<FileAttachment, "attachmentId" | "filePath">,
  target: Pick<FileAttachment, "attachmentId" | "filePath"> | null | undefined
) {
  if (!target) return false
  if (target.attachmentId) return candidate.attachmentId === target.attachmentId
  return Boolean(target.filePath) && candidate.filePath === target.filePath
}

export function hasUnresolvedDesignAttachmentRows(rows: readonly { state: string }[]) {
  return rows.some(row => row.state !== "ready")
}

export function hasInFlightDesignAttachmentRows(rows: readonly { state: string }[]) {
  return rows.some(row => row.state === "waiting" || row.state === "reading" || row.state === "saving")
}
