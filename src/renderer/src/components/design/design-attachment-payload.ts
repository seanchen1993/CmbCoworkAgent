import type { FileAttachment } from "../../../../shared/file-attachment"

export interface DesignAttachmentPayload {
  files: Array<{ filename: string; content: string; attachmentId?: string; imageIds: string[]; truncated?: boolean }>
  imageIds: string[]
}

export function compileDesignAttachmentPayload(files: readonly FileAttachment[] | null | undefined): DesignAttachmentPayload {
  const rows = (files ?? []).map(file => ({
    filename: file.filename,
    content: file.content,
    ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
    imageIds: file.image ? [file.image.id] : file.embeddedImages?.map(image => image.id) ?? [],
    ...(file.truncated ? { truncated: true } : {})
  }))
  return { files: rows, imageIds: rows.flatMap(row => row.imageIds) }
}
