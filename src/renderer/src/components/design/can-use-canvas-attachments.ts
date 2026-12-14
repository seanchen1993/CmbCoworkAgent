import {
  attachmentExtensions,
  MAX_ATTACHMENT_FILE_BYTES,
  MAX_ATTACHMENT_PICKER_FILES,
  MAX_ATTACHMENT_TOTAL_CHARS,
  type FileAttachment
} from "../../../../shared/file-attachment"

export function canUseCanvasAttachments(files: readonly FileAttachment[]): boolean {
  return files.length <= MAX_ATTACHMENT_PICKER_FILES &&
    files.reduce((total, file) => total + file.content.length, 0) <= MAX_ATTACHMENT_TOTAL_CHARS &&
    files.every((file) =>
      file.filename.length <= 512 &&
      attachmentExtensions.includes(file.filename.match(/\.[^.]+$/)?.[0]?.toLowerCase() ?? "") &&
      Number.isSafeInteger(file.size) && file.size > 0 && file.size <= MAX_ATTACHMENT_FILE_BYTES &&
      Boolean(file.content.trim())
    )
}
