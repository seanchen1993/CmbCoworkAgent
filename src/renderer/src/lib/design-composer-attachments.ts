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
