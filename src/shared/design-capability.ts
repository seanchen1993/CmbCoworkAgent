import { z } from "zod"
import type { CanvasAttachment } from "./design-canvas"
import { CODEGEN_LIMITS, type CodegenCanvasScope } from "./design-codegen"

export type { Result } from "./design-codegen"

const id = z.string().min(1).max(256)
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const snapshotId = z.uuid()
const cursor = z.uuid().optional()
const limit = z.number().int().min(1).max(CODEGEN_LIMITS.pageMax).optional()
const nodeIds = z.array(id).min(1).max(50000)

export const designSessionSourceSchema = z.strictObject({
  sessionId: id,
  revision,
  pageId: id,
  nodeIds,
  snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/)
})

export const snapshotRefSchema = z.strictObject({
  snapshotId,
  source: designSessionSourceSchema,
  expiresAt: z.iso.datetime()
})
export type SnapshotRef = z.infer<typeof snapshotRefSchema>

export interface DesignPage<T> {
  items: T[]
  nextCursor?: string
}

export interface DesignSessionItem {
  sessionId: string
  title: string
  revision: number
}

export interface DesignArtboardItem {
  pageId: string
  pageName: string
  nodeId: string
  name: string
}

export const designListSessionsSchema = z.strictObject({ cursor, limit })
export const designListArtboardsSchema = z.strictObject({
  sessionId: id,
  pageId: id.optional(),
  cursor,
  limit
})
export const designPinSnapshotSchema = z.strictObject({
  sessionId: id,
  pageId: id,
  expectedRevision: revision,
  nodeIds
})
export const designPushSnapshotSchema = z.strictObject({
  sessionId: id,
  pageId: id,
  expectedRevision: revision,
  scope: z.strictObject({ kind: z.enum(["selected-layers", "selected-artboards"]), nodeIds })
})
export const designCanvasAttachmentSchema = z.strictObject({ sessionId: id, attachmentId: id })
export const designAttachToThreadSchema = designPushSnapshotSchema.extend({
  attachmentId: id,
  requestId: id,
  threadId: id,
  requireSameWorkspace: z.literal(true).optional(),
  expectedTargetWorkspace: z.string().min(1).max(32_768).optional()
})
export type DesignAttachToThreadRequest = z.infer<typeof designAttachToThreadSchema>
export type DesignThreadAttachment = SnapshotRef & Pick<DesignAttachToThreadRequest, "threadId">

export const designAttachmentThreadIdSchema = id
export const designRevokeAttachmentSchema = z.strictObject({ threadId: id, snapshotId })

export const referencedDesignSnapshotIdsSchema = z.array(snapshotId).max(32)

export const designAttachmentInspectSchema = z.strictObject({
  threadId: id,
  snapshotIds: referencedDesignSnapshotIdsSchema.optional()
})

export type DesignAttachmentStatus =
  | { snapshotId: string; state: "active"; ref: SnapshotRef }
  | { snapshotId: string; state: "expired" | "workspace-revoked" | "canvas-moved" |
      "canvas-deleted" | "snapshot-unavailable" | "revoked" | "unknown"; renewable: boolean }

export function designAttachmentGuidance(state: Exclude<DesignAttachmentStatus["state"], "active">): string {
  switch (state) {
    case "expired": return "设计快照已过期，请续期后重试或移除引用。"
    case "workspace-revoked": return "切换工作区已撤销设计快照，请重新授权或移除引用。"
    case "canvas-moved": return "源画布已移动，请从画布重新附加快照或移除引用。"
    case "canvas-deleted": return "源画布已删除，请移除设计快照引用。"
    case "snapshot-unavailable": return "原设计快照无法读取，请从画布重新附加快照或移除引用。"
    case "revoked": return "设计快照已撤销，请重新附加或移除引用。"
    case "unknown": return "此快照在当前编码会话不可用，请从画布附加到本会话或移除引用。"
  }
}

export interface DesignAttachmentThreadApi {
  inspectDesignAttachments(threadId: string, snapshotIds?: string[]): Promise<DesignAttachmentStatus[]>
  renewDesignAttachment(threadId: string, snapshotId: string): Promise<SnapshotRef>
  listDesignAttachments(threadId: string): Promise<SnapshotRef[]>
  revokeDesignAttachment(threadId: string, snapshotId: string): Promise<void>
  onDesignAttachmentsChanged(callback: (threadId: string) => void): () => void
}

export interface DesignAttachmentApi {
  describeScope(attachment: CanvasAttachment): Promise<CodegenCanvasScope>
  attachToThread(request: DesignAttachToThreadRequest): Promise<DesignThreadAttachment>
}

export const designListSnapshotsSchema = z.strictObject({ cursor, limit })
export const designGetContextSchema = z.union([
  z.strictObject({ snapshotId, section: z.literal("summary") }),
  z.strictObject({
    snapshotId,
    section: z.enum(["nodes", "components", "tokens", "assets"]),
    cursor,
    limit
  })
])
export const designExportBaselineSchema = z.strictObject({
  snapshotId,
  framework: z.enum(["react", "vue", "html"]),
  styling: z.enum(["css", "tailwind"]),
  nodeIds: nodeIds.optional(),
  tokenFormat: z.enum(["css", "tailwind", "dtcg"]).optional()
})
export const designReadAssetSchema = z.strictObject({
  snapshotId,
  assetId: id,
  offset: revision.optional(),
  length: z.number().int().min(1).max(CODEGEN_LIMITS.assetChunk).optional()
})

export type DesignBaselineRequest = z.infer<typeof designExportBaselineSchema>
export type DesignAssetReadRequest = z.infer<typeof designReadAssetSchema>
