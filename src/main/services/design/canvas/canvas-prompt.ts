import type { CanvasLayoutDiagnostic, CanvasScenario } from "../../../../shared/design-canvas"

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
  preferences?: string
  scenario: CanvasScenario
  selection?: ReadonlyArray<{ id: string; name: string }>
  diagnostics?: readonly CanvasLayoutDiagnostic[]
  vision: boolean
  resume?: boolean
}) {
  return [
    `[Canvas tool and transaction contract]
Edit the attached OpenPencil canvas using the canvas_* tools. Deliver native editable layers. Report what changed in Chinese; produce no HTML or files.
Start by reading canvas_get_state and canvas_get_selection. When adding an artboard, call canvas_locate_space before scaffolding. Scaffold frames and Auto Layout first, then fill sections progressively in canvas_batch_edit calls of 1–25 operations. Use "$binding" only after its creation in the same batch. Each successful batch advances the committed revision and is one undo step. Use a new command ID for a changed request and reuse the original ID only for exact replay.
Respect selected layers when the request is a local edit and preserve unrelated layers. On conflict, re-read canvas_get_state and canvas_get_selection before retrying. On busy, wait for an active manual interaction to finish and re-read. Stop if the canvas is unavailable or the run is cancelled.
Run canvas_check_layout against the result after editing. ${input.vision ? "Use canvas_capture_screenshot for visual verification." : "This model has no vision input; verify with structured layout diagnostics."} Repair at most two rounds, recheck each, stop when clean, and report any intentional or remaining warnings.${input.resume ? " This is a retry: inspect the already committed layers and continue from them." : ""}`,
    `[Selected design system and user requirements]
${input.designSystemContext?.trim().slice(0, 24_000) || "Use the user's visual requirements and consistent local defaults."}
${input.preferences?.trim().slice(0, 4000) || "Treat the user's message as the requirements for this run."}`,
    `[Scenario and current canvas]
${RULES[input.scenario]}
Selection at start (re-read if changed): ${JSON.stringify((input.selection ?? []).slice(0, 20).map(({ id, name }) => ({ id, name: name.slice(0, 120) })))}
Recent diagnostics: ${JSON.stringify((input.diagnostics ?? []).slice(0, 12))}`
  ].join("\n\n")
}
