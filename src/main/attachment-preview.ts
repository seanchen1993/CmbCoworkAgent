import { AsyncKeyedLock } from "./ipc/async-keyed-lock"
import { MAX_ATTACHMENT_FILE_NAME_LENGTH, MAX_ATTACHMENT_PICKER_FILES, MAX_CHAT_IMAGE_REFERENCES } from "../shared/file-attachment"
import { PREVIEW_PAGE_SIZE, type PreviewFigure, type PreviewQuery, type SentDocumentQuery } from "../shared/attachment-preview"

const reads = new AsyncKeyedLock({ maxWaitersTotal: 128, label: "Attachment preview" })

export function withPreviewRead<T>(operation: () => Promise<T>) {
  return reads.withKey("pixels", operation)
}

export function validateSentDocumentQuery(query: SentDocumentQuery) {
  if (!query || !Number.isSafeInteger(query.position) || query.position < 0 ||
    query.position >= MAX_ATTACHMENT_PICKER_FILES || typeof query.filename !== "string" ||
    !query.filename || query.filename.length > MAX_ATTACHMENT_FILE_NAME_LENGTH + 32 ||
    (query.parentAttachmentId !== undefined && (typeof query.parentAttachmentId !== "string" ||
      !query.parentAttachmentId || query.parentAttachmentId.length > 128))) {
    throw new Error("无效的消息文档预览请求")
  }
}

export function validatePreviewQuery(query: PreviewQuery) {
  if (query?.kind === "manifest") return
  if (!query || !["thumbnail", "full"].includes(query.kind) || !Array.isArray(query.ids) ||
      !query.ids.length || query.ids.length > (query.kind === "full" ? 1 : PREVIEW_PAGE_SIZE) ||
      query.ids.some(id => typeof id !== "string" || !id.length || id.length > 128) ||
      new Set(query.ids).size !== query.ids.length) throw new Error("预览分页请求无效")
}

export function selectPreviewFigures(manifest: PreviewFigure[], query: PreviewQuery) {
  if (manifest.length > MAX_CHAT_IMAGE_REFERENCES) throw new Error("预览图片数量超过上限")
  if (query.kind === "manifest") return manifest
  const byId = new Map(manifest.map(item => [item.id, item]))
  return query.ids.map(id => {
    const item = byId.get(id)
    if (!item) throw new Error("图片不属于当前附件或消息")
    return item
  })
}
