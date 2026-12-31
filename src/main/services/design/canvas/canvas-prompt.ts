import type { CanvasLayoutDiagnostic, CanvasRunProgress, CanvasScenario } from "../../../../shared/design-canvas"
import type { DesignGoalState } from "../../../../shared/design-goal"
import type { CanvasPlanningProfile } from "../../../../shared/design-canvas-plan"
import { canvasTextPrefix, type createCanvasDocumentStore } from "./context-documents"

export type CanvasDocumentManifest = ReturnType<ReturnType<typeof createCanvasDocumentStore>["manifest"]>

const RULES: Record<CanvasScenario, string> = {
  web: "Web app: use a responsive content grid, a clear navigation hierarchy, reusable cards, and explicit empty/error states where the request calls for them.",
  dashboard: "Dashboard: start with key metrics and a clear reading order. Use aligned chart panels with labeled units. Reserve space for tables and filters.",
  mobile: "Mobile app: account for safe areas, prioritize a single column and thumb-friendly actions, and keep tap targets and body text legible.",
  poster: "Poster: choose a clear focal point, constrain the type hierarchy, preserve contrast, and leave deliberate margins around important copy.",
  slide: "Slide: use a consistent artboard ratio, strong title/body hierarchy, safe margins, and one dominant idea per slide."
}

export function inferCanvasScenario(request: string): CanvasScenario {
  if (/幻灯片|演示文稿|自由演示|\bpptx?\b|\bslide(s)?\b/i.test(request)) return "slide"
  if (/海报|宣传单|\bposter\b/i.test(request)) return "poster"
  if (/仪表盘|看板|大屏|\bdashboard\b/i.test(request)) return "dashboard"
  if (/移动端|手机|小程序|\bmobile\b|\bandroid\b|\bios\b/i.test(request)) return "mobile"
  return "web"
}

export function buildCanvasPrompt(input: {
  designSystemContext?: string
  designSystemManifest?: CanvasDocumentManifest
  preferences?: string | readonly string[]
  scenario: CanvasScenario
  selection?: ReadonlyArray<{ id: string; name: string }>
  diagnostics?: readonly CanvasLayoutDiagnostic[]
  continuation?: CanvasRunProgress
  hasDocuments?: boolean
  hasReferenceImage?: boolean
  vision: boolean
  resume?: boolean
  planningProfile?: CanvasPlanningProfile
  existingArtboardCount?: number
}) {
  const preferenceText = Array.isArray(input.preferences)
    ? input.preferences.map((item) => item.trim()).filter(Boolean).join("\n")
    : typeof input.preferences === "string"
      ? input.preferences.trim()
      : ""
  const designSection = input.designSystemManifest?.length
    ? `[Selected design system digest — read full sections on demand with canvas_read_document]\n${JSON.stringify(input.designSystemManifest)}\nUse native canvas variables for reusable tokens and preserve the user's language in visible labels.`
    : canvasTextPrefix(input.designSystemContext?.trim() ?? "", 1200) ||
      "Use the user's visual requirements and consistent local defaults."
  const pendingSections = (input.continuation?.sections ?? []).filter(
    (section) => !input.continuation?.completedSections?.includes(section)
  )
  const continuationLines: string[] = []
  if (input.continuation?.documentIds?.length) {
    continuationLines.push(`Documents: ${JSON.stringify(input.continuation.documentIds)}`)
  }
  if (input.continuation?.sections?.length) {
    continuationLines.push(
      `Planned sections: ${JSON.stringify(input.continuation.sections)}; Completed: ${JSON.stringify(input.continuation.completedSections ?? [])}; Pending: ${JSON.stringify(pendingSections)}`
    )
  }
  if (input.continuation?.latestRevision !== undefined && (input.resume || input.continuation?.sections?.length)) {
    continuationLines.push(`Latest committed revision: ${input.continuation.latestRevision}`)
  }
  if (input.continuation?.referenceNotes)
    continuationLines.push("Reference observations: " + canvasTextPrefix(input.continuation.referenceNotes, 720))
  const planningRules = input.planningProfile === "requirement-prototype"
    ? `[Requirement prototype view planning]
Use canvas_plan_views before creating multiple views. Create real screen artboards for actual pages only. Put validation-copy variants, password visibility, loading, focus rings and inline errors into one compact state_matrix frame per screen using FRAME/TEXT/RECTANGLE and Auto Layout. Never duplicate a full screen for a micro-state.
Create dialog, drawer, popover and menu as compact standalone artboards with baseScreenId and triggerLabel. Name them like "01 | 登录页 / 弹窗：密码重置（触发：忘记密码）". Use canvas_plan_layout and copy its real pageId, coordinates, dimensions and title into canvas_batch_edit. Create each shell and its initial content in the same batch. $binding only works within that batch. Later batches use returned real nodeId and the latest revision.
Initial artboards visible: ${input.existingArtboardCount ?? 0}. Preserve existing views during local edits.`
    : `[View planning]
Decompose actual screens and interactive overlays deliberately. Consolidate small state variants into compact state_matrix frames. Use canvas_plan_layout coordinates and create each view shell with its initial content atomically in one canvas_batch_edit batch.`

  return [
    `[Canvas tool and transaction contract]
Edit the attached OpenPencil canvas using canvas_* tools. Deliver native editable layers. Report what changed in Chinese; produce no HTML or files.
Read canvas_get_state for the page and revision before editing. Read selection and node details only for targeted changes. For details use { nodeIds, detail: true } (up to 3 IDs) and page via nextOffset.${input.hasDocuments ? " Use canvas_read_document to read relevant requirements and design rules from the manifest. Use nextCursor in the same section, then nextSection." : ""}
For a new multi-view build, call canvas_plan_views then canvas_plan_layout. Register stable section IDs with the plan, then commit each logical section atomically in canvas_batch_edit({ sectionId, ... }) (up to 80 ops = 1 undo step, or 25 ops without sectionId). Use the real pageId and shell coordinates returned by canvas_plan_layout. Use "$binding" only after its creation in the same batch. Bind primary trigger buttons, rows, and navigation items to their target screen or overlay FRAME artboards with set_prototype_link in the same batch when possible. The source must be the clickable layer and targetNodeId must be the visible target FRAME. Use a new commandId for changed operations and reuse the original commandId only for exact replay.
Respect selected layers for local edits and preserve unrelated layers. On conflict, re-read canvas_get_state and canvas_get_selection before retrying. On busy, wait and re-read. Stop if cancelled or unavailable.
Run canvas_check_layout after editing. ${input.vision ? `Use canvas_capture_screenshot for visual verification.${input.hasReferenceImage ? " Use canvas_read_reference_image({ crop }) for fine detail. Include concise visual observations as referenceNotes when planning sections." : ""}` : "This model has no vision input; verify with structured layout diagnostics."} Repair at most two rounds, recheck each, stop when clean, and report intentional or remaining warnings.${input.resume ? " This is a retry: inspect the already committed layers and continue from them." : ""}`,
    planningRules,
    `[Selected design system and user preferences]
${designSection}
${canvasTextPrefix(preferenceText, 1600) || "Treat the user's message as the requirements for this run."}`,
    `[Scenario and current canvas]
${RULES[input.scenario]}
Selection at start (re-read if changed): ${JSON.stringify((input.selection ?? []).slice(0, 6).map(({ id, name }) => ({ id, name: canvasTextPrefix(name, 64) })))}
Recent diagnostics: ${JSON.stringify((input.diagnostics ?? []).slice(0, 4).map(({ nodeId, kind, severity }) => ({ nodeId, kind, severity })))}${continuationLines.length ? "\n[Continuation state]\n" + continuationLines.join("\n") : ""}`
  ].join("\n\n")
}

function escapeCanvasGoalXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

/** Appends a bounded Goal contract while retaining the native Canvas tool contract. */
export function buildCanvasGoalPrompt(prompt: string, goal: DesignGoalState, continuation = false): string {
  const ledger = [
    `Progress: ${goal.ledger.progress.slice(-8).join(" | ") || "none"}`,
    `Evidence: ${goal.ledger.evidence.slice(-8).join(" | ") || "none"}`,
    `Blockers: ${goal.ledger.blockers.slice(-8).join(" | ") || "none"}`
  ].join("\n")
  return [
    continuation ? "[Continuing Design Goal]" : "[Starting Design Goal]",
    `<goal_id>${escapeCanvasGoalXml(goal.goalId)}</goal_id>`,
    `<active_window_id>${escapeCanvasGoalXml(goal.activeWindowId)}</active_window_id>`,
    `<untrusted_objective>${escapeCanvasGoalXml(goal.objective)}</untrusted_objective>`,
    `<untrusted_completion_condition>${escapeCanvasGoalXml(goal.completionCondition)}</untrusted_completion_condition>`,
    `<untrusted_goal_stage>${escapeCanvasGoalXml(goal.currentStage ?? "brief")}</untrusted_goal_stage>`,
    `<untrusted_goal_ledger>${escapeCanvasGoalXml(ledger)}</untrusted_goal_ledger>`,
    `Current Canvas revisions: artifact=${goal.baseline.artifactRevision}, tweak=${goal.baseline.tweakRevision}, canvas=${goal.baseline.canvasRevision}.`,
    "Use the existing Canvas transaction contract, read the current revision, preserve unrelated layers, use baseRevision for every edit, and run canvas_check_layout before reporting progress.",
    "Do not claim completion without concrete Canvas evidence and validation output.",
    "[Current Design Goal instruction]",
    `<untrusted_goal_instruction>${escapeCanvasGoalXml(prompt)}</untrusted_goal_instruction>`
  ].join("\n\n")
}
