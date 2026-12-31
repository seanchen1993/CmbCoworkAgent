import type { DesignAssetPreviewTicket, DesignPreviewVariationId } from "./design-package.ts"
import type { DesignPageRole } from "./design-group-route.ts"

export type DesignGenerationScope = "full" | "delta"

export type DesignPageSelector =
  | { kind: "html"; sessionId: string; variationId: DesignPreviewVariationId }
  | { kind: "canvas"; sessionId: string; pageId: string }

export type DesignImportBaselineRef =
  | { kind: "html"; id: string; sha256: string; entryPath: string }
  | { kind: "canvas"; id: string; sha256: string; revision: number }

export type DesignRequirementOrigin = (
  | {
      kind: "prompt" | "web_reference" | "blank_canvas" | "prototype_zip" | "fig"
      generationScope: "full"
    }
  | {
      kind: "webpage" | "html" | "page_zip"
      generationScope: "delta"
      baseline?: DesignImportBaselineRef
    }
) & {
  importedAt?: string
  messageBoundary?: number
  parent?: { selector: DesignPageSelector; snapshotHash: string; baselineId?: string }
  diagnostics?: string[]
}

export type DesignSourceBindingState =
  | "ready"
  | "unchanged"
  | "baseline_missing"
  | "origin_ambiguous"
  | "busy"
  | "missing"
  | "moved"
  | "replaced"
  | "over_budget"
  | "incomplete"
  | "stale"

export interface DesignRequirementPageSummary {
  pageKey: string
  selector: DesignPageSelector
  title: string
  generationScope?: DesignGenerationScope
  state: DesignSourceBindingState
  changeCount?: number
  snapshotToken?: string
  diagnostics?: string[]
  /** Optional group route metadata. The selector contract remains unchanged. */
  pageRole?: DesignPageRole
  displayLabel?: string
}

export interface RequirementDesignPageRecord {
  pageKey: string
  sessionId: string
  selector: DesignPageSelector
  title: string
  origin: DesignRequirementOrigin["kind"]
  generationScope: DesignGenerationScope
  baselineId?: string
  htmlFile: string
  contentHash?: string
  reviewSnapshot?: { generationId: string; sha256: string }
}

export interface DesignPendingGeneration {
  generationId: string
  threadId: string | null
  state: "prepared" | "running" | "awaiting_reply" | "ready_to_sync" | "superseded"
  contextPath: string
  pages: Array<{ pageKey: string; snapshotHash: string }>
}

export interface DesignTurnReceipt {
  reqId: string
  threadId: string
  generationId: string
  turnId: string
  runToken: string
  manifestHash: string
}

export interface RequirementDesignSource {
  pages: RequirementDesignPageRecord[]
  pendingGeneration?: DesignPendingGeneration
  lastAppliedGenerationId?: string
}

export interface RequirementPrdManifestDesignExtension {
  designGenerationId?: string
  excludedDesignChanges?: Array<{ pageKey: string; changeId: string; reason: string }>
}

export interface RequirementPrdManifestFunctionDesignExtension {
  sourcePage?: string
  designEvidence?: Array<{ pageKey: string; changeIds?: string[] }>
  prototypeDesignPageKey?: string
}

export type DesignRequirementSourceErrorCode =
  | "INVALID_REQUEST"
  | "ACCESS_DENIED"
  | "STALE_SNAPSHOT"
  | "BASELINE_MISSING"
  | "ORIGIN_AMBIGUOUS"
  | "BUSY"
  | "MISSING"
  | "OVER_BUDGET"
  | "INCOMPLETE"
  | "NO_CHANGES"
  | "STALE_MANIFEST"
  | "UNAVAILABLE"

export type DesignRequirementSourceError = {
  success: false
  code: DesignRequirementSourceErrorCode
  error: string
}

export type DesignRequirementPageRequest =
  | { mode: "inspect"; sessionId: string; selector?: DesignPageSelector }
  | { mode: "preview"; selector: DesignPageSelector; snapshotToken?: string }
  | { mode: "preview"; reqId: string; pageKey: string; revision: "live" | "snapshot" }

export type DesignRequirementSourceInspectResult =
  | { success: true; pages: DesignRequirementPageSummary[] }
  | DesignRequirementSourceError

export type DesignRequirementPagePreviewResult =
  | { success: true; kind: "html"; ticket: DesignAssetPreviewTicket }
  | { success: true; kind: "canvas"; sessionId: string; pageId: string; revision: number }
  | { success: true; kind: "canvas-archive"; reqId: string; pageKey: string; pageId: string; generationId: string; sha256: string }
  | DesignRequirementSourceError

export type DesignRequirementPageResult =
  | DesignRequirementSourceInspectResult
  | DesignRequirementPagePreviewResult

export interface DesignRequirementBaselineRecoveryRequest {
  sessionId: string
}

export type DesignRequirementBaselineRecoveryResult =
  | { success: true; baselineId: string }
  | { success: true; canceled: true }
  | DesignRequirementSourceError

export interface DesignRequirementPageSelection {
  selector: DesignPageSelector
  snapshotToken: string
}

export interface CreateRequirementDesignSourceRequest {
  commandId: string
  duplicatePolicy: "reuse" | "create-another"
  pages: DesignRequirementPageSelection[]
}

export interface RefreshRequirementDesignSourceRequest {
  reqId: string
  commandId: string
  expectedGenerationId?: string
  replacements?: Array<DesignRequirementPageSelection & { pageKey: string }>
}

export interface RequirementDesignSourceStatusRequest {
  reqId: string
}

export interface RequirementDesignSourcePageStatus extends DesignRequirementPageSummary {
  freshness: "not_generated" | "up_to_date" | "changed"
  livePreviewAvailable: boolean
  snapshotPreviewAvailable: boolean
  contentHash?: string
  snapshotHash?: string
}

export type RequirementDesignSourceStatusResult =
  | {
      success: true
      pages: RequirementDesignSourcePageStatus[]
      pendingGeneration?: DesignPendingGeneration
      manifestHash?: string
    }
  | DesignRequirementSourceError

export interface BindRequirementDesignPrototypeRequest {
  reqId: string
  workspacePath: string
  requirementFilePath: string
  designPageKey: string
  expectedManifestHash: string
}

export interface SyncBoundRequirementDesignPrototypeRequest {
  reqId: string
  prdFilePath: string
  designPageKey: string
  expectedManifestHash: string
}

export type SyncBoundRequirementDesignPrototypeResult =
  | { success: true; relativePath: string; sourceRevision: "live" | "snapshot" }
  | DesignRequirementSourceError
