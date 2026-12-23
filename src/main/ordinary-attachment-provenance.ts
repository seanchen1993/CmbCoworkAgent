import { createHmac } from "node:crypto"
import { getProjectThreadSearchRoute } from "../shared/thread-search-scope"
import { resolveSidebarSession } from "./services/sidebar-session"
import { getUserInfo } from "./storage"
import { getDb } from "./db"
import { threadIncarnationKey } from "../shared/thread-incarnation"
import { normalizeGitWorkspacePathKey } from "../shared/workspace-path"
import type { FileAttachment } from "../shared/file-attachment"
import type { captureOrdinaryImageDraft } from "./workspace-chat-image"

type DraftScope = ReturnType<typeof captureOrdinaryImageDraft>

export function deliveryDomain(scope: DraftScope) {
  return JSON.stringify([
    resolveSidebarSession(getUserInfo()).session,
    getProjectThreadSearchRoute(JSON.parse(scope.assertCurrent().metadata || "{}"))
  ])
}

/** The proof authenticates parser output. It does not grant access to the original or its pixels. */
export function ordinaryDocumentSeal(threadId: string, scope: DraftScope, file: FileAttachment) {
  const db = getDb()
  db.run("INSERT OR IGNORE INTO chat_attachment_parser_key(id,secret) VALUES(1,randomblob(32))")
  const key = db.exec("SELECT secret FROM chat_attachment_parser_key WHERE id=1")[0].values[0][0]
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error("文档来源校验不可用")
  return createHmac("sha256", key)
    .update(
      JSON.stringify([
        1,
        threadId,
        threadIncarnationKey(scope.identity),
        normalizeGitWorkspacePathKey(scope.root ?? ""),
        file.filename,
        file.filePath,
        file.content,
        file.mimeType,
        file.size,
        file.truncated,
        ...(file.deferredDelivery ? ["delivery-v1", file.deferredDelivery, file.deferredRoute,
          deliveryDomain(scope), !!file.fileInfoOnly] : []),
        ...(file.onDemand === true ? ["on-demand-v1"] : []),
        ...(file.deferredDocument === true ? ["deferred-document"] : []),
        ...(file.draftImageOnly === true ? ["draft-image-only"] : []),
        ...(file.selectionEntry ? ["selection-entry", file.selectionEntry] : []),
        ...((!file.draftTextToken || file.selectionLocation !== undefined) && file.selection
          ? ["selection", file.attachmentId, file.selection, file.selectionLocation] : []),
        ...(file.draftTextToken ? [file.draftTextToken, file.attachmentId] : []),
        ...(file.inlineKey ? ["inline-document", file.inlineKey, file.attachmentId] : []),
        ...(file.previewTextKey ? ["sent-preview", file.previewTextKey, file.attachmentId] : []),
        ...(file.previewOrigin ? ["original-v1", file.attachmentId, file.previewOrigin] : []),
        file.textSource?.firstAuthorOffset,
        ...(file.wordDrawingOrder ? ["word-drawings", file.wordDrawingOrder] : []),
        ...(file.documentFigureNumbers ? ["projected-figures", file.documentFigureNumbers] : []),
        ...(file.figureAnchors?.length ? [file.figureAnchors] : []),
        ...(file.previewFigureOffsets?.length ? ["preview", file.previewFigureOffsets] : []),
        file.embeddedImageCount ?? 0,
        file.embeddedImages?.map((ref) => [ref.id, ref.filename]) ?? []
      ])
    )
    .digest("hex")
}
