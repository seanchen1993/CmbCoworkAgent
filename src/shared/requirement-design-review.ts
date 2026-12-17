import type { DesignSourceBindingState } from "./requirement-design-source"

export const REQUIREMENT_DESIGN_REVIEW_CHANNEL = "requirements:read-design-review"
export const REQUIREMENT_DESIGN_HANDOFF_CHANNEL = "requirements:resolve-design-handoff"
export const REQUIREMENT_DESIGN_CANVAS_PAGE_CHANNEL = "design:open-requirement-canvas-page"

export type RequirementDesignReviewRequest = {
  reqId: string
  pageKey: string
  view: "changes" | "canvas-snapshot"
}

export type RequirementDesignReviewResult =
  | { success: true; content: string; truncated?: boolean }
  | { success: true; image: Uint8Array }
  | { success: false; error: string }

export type RequirementHandoffPrototype = {
  pageKey: string
  title: string
} & (
  | { revision: "live" | "snapshot"; path: string }
  | { revision: "missing"; state: DesignSourceBindingState }
)

export type RequirementDesignHandoffResult =
  | { success: true; prototypes: RequirementHandoffPrototype[] }
  | { success: false; error: string }
