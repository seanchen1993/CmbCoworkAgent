import {
  attachmentExtensions,
  chatImageExtensions,
  isPagedChatDocument,
  type FileAttachment
} from "../../../../shared/file-attachment"
import { DEFAULT_ATTACHMENT_BUDGET_POLICY } from "../../../../shared/attachment-budget-policy"

export function canUseCanvasAttachments(files: readonly FileAttachment[]): boolean {
  return files.length <= DEFAULT_ATTACHMENT_BUDGET_POLICY.maxFiles &&
    files.reduce((total, file) => total + file.content.length, 0) <= DEFAULT_ATTACHMENT_BUDGET_POLICY.maxTextChars &&
    files.reduce((total, file) => total + file.size, 0) <= DEFAULT_ATTACHMENT_BUDGET_POLICY.maxTotalBytes &&
    files.every((file) => {
      const extension = file.filename.match(/\.[^.]+$/)?.[0]?.toLowerCase() ?? ""
      const visual = Boolean(file.image || file.embeddedImages?.length || chatImageExtensions.includes(extension) || isPagedChatDocument(file.filename))
      return (
      file.filename.length <= 512 &&
      (attachmentExtensions.includes(extension) || chatImageExtensions.includes(extension) || isPagedChatDocument(file.filename)) &&
      Number.isSafeInteger(file.size) && file.size > 0 &&
      file.size <= (chatImageExtensions.includes(extension) ? DEFAULT_ATTACHMENT_BUDGET_POLICY.maxImageBytes : DEFAULT_ATTACHMENT_BUDGET_POLICY.maxDocumentBytes) &&
      (visual || Boolean(file.content.trim()))
      )
    })
}
