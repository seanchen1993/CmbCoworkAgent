import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import type { DesignGoalProjection } from "../../../../shared/design-goal"
import { isHiddenDesignGoalMessage, visibleDesignGoalEvents, groupDesignGoalCheckpoints } from "../../lib/design-goal-transcript"
import { DesignGoalPanel } from "./DesignGoalPanel"
import { DesignGoalCheckpoint } from "./DesignGoalCheckpoint"
import { CanvasPluginManagerDialog } from "./CanvasPluginManagerDialog"

const panelSource = readFileSync(resolve(process.cwd(), "src/renderer/src/components/design/DesignGoalPanel.tsx"), "utf8")
const checkpointSource = readFileSync(resolve(process.cwd(), "src/renderer/src/components/design/DesignGoalCheckpoint.tsx"), "utf8")

describe("DesignGoalPanel presentation contract", () => {
  it("renders the canvas plugin dialog without an optional preload API", () => {
    const originalWindow = globalThis.window
    Object.defineProperty(globalThis, "window", { configurable: true, value: { api: {} } })
    try {
      expect(() => renderToStaticMarkup(
        <CanvasPluginManagerDialog open={false} onOpenChange={() => undefined} />
      )).not.toThrow()
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow })
    }
  })

  it("exposes status controls and completion summary", () => {
    expect(panelSource).toContain('data-testid="design-goal-panel"')
    expect(panelSource).toContain('data-testid="design-goal-chip"')
    expect(panelSource).toContain("暂停")
    expect(panelSource).toContain("恢复")
    expect(panelSource).toContain("清除")
    expect(panelSource).toContain('state.status === "complete"')
  })

  it("renders revision metadata and bounded evidence without raw image bytes", () => {
    expect(checkpointSource).toContain("artifactRevision")
    expect(checkpointSource).toContain("tweakRevision")
    expect(checkpointSource).toContain("canvasRevision")
    expect(checkpointSource).toContain("evidence.slice(0, 4)")
    expect(checkpointSource).not.toContain("base64")
  })

  it("groups visible transcript checkpoints and renders the panel and canvas chip", () => {
    const projection = {
      state: {
        designSessionId: "ds_panel",
        goalId: "goal_panel",
        activeWindowId: "window_panel",
        objective: "完成登录页",
        completionCondition: "页面可验证",
        status: "complete",
        mode: "html",
        turnsUsed: 2,
        maxTurns: 5,
        lastVerdict: "complete",
        lastReason: "已完成",
        pausedReason: null,
        consecutiveParseFailures: 0,
        ledger: { progress: ["结构已完成"], evidence: ["HTML validation passed"], blockers: ["等待人工复核"] },
        baseline: { artifactRevision: 3, tweakRevision: 1, canvasRevision: 0 },
        currentStage: "audit",
        modelId: "model",
        createdAt: 1,
        updatedAt: 2
      },
      events: [
        { id: 1, designSessionId: "ds_panel", goalId: "goal_panel", activeWindowId: "window_panel", kind: "continued", message: "[Design Goal continuation] internal", createdAt: 1 },
        { id: 2, designSessionId: "ds_panel", goalId: "goal_panel", activeWindowId: "window_panel", kind: "checkpoint", message: "检查点", checkpointId: "cp_panel", createdAt: 2 }
      ],
      latestCheckpoint: {
        id: "cp_panel",
        designSessionId: "ds_panel",
        goalId: "goal_panel",
        activeWindowId: "window_panel",
        runId: "run_panel",
        turn: 2,
        stage: "audit",
        verdict: "complete",
        reason: "已完成",
        artifactRevision: 3,
        tweakRevision: 1,
        canvasRevision: 0,
        layoutCheck: "skipped",
        evidence: ["artifactRevision=3"],
        previewRef: "index.html#sha256=0123456789abcdef",
        createdAt: 2
      }
    } as DesignGoalProjection
    expect(isHiddenDesignGoalMessage(projection.events[0].message)).toBe(true)
    expect(visibleDesignGoalEvents(projection)).toHaveLength(1)
    expect(groupDesignGoalCheckpoints(projection)).toHaveLength(1)
    const panelMarkup = renderToStaticMarkup(<DesignGoalPanel projection={projection} onControl={() => undefined} />)
    const chipMarkup = renderToStaticMarkup(<DesignGoalPanel projection={projection} canvasOnly onControl={() => undefined} onRevealChat={() => undefined} />)
    const checkpointMarkup = renderToStaticMarkup(<DesignGoalCheckpoint checkpoint={projection.latestCheckpoint!} />)
    expect(panelMarkup).toContain("目标已完成")
    expect(panelMarkup).toContain("完成条件：页面可验证")
    expect(panelMarkup).toContain("结构已完成")
    expect(panelMarkup).toContain("HTML validation passed")
    expect(panelMarkup).toContain("等待人工复核")
    expect(panelMarkup).toContain("design-goal-completion-summary")
    expect(chipMarkup).toContain("已完成")
    expect(checkpointMarkup).toContain("已完成")
    expect(checkpointMarkup).toContain("index.html#sha256=0123456789abcdef")
    expect(checkpointMarkup).not.toContain("布局 unknown")
  })

  it("disables Goal controls while a pause or resume request is settling", () => {
    const projection = {
      state: {
        designSessionId: "ds_busy", goalId: "goal_busy", activeWindowId: "window_busy",
        objective: "完成页面", completionCondition: "完成", status: "active", mode: "vector",
        turnsUsed: 1, maxTurns: 5, lastVerdict: null, lastReason: null, pausedReason: null,
        consecutiveParseFailures: 0, ledger: { progress: [], evidence: [], blockers: [] },
        baseline: { artifactRevision: 0, tweakRevision: 0, canvasRevision: 0 },
        currentStage: "brief", modelId: "model", createdAt: 1, updatedAt: 1
      }, events: [], latestCheckpoint: null
    } as unknown as DesignGoalProjection
    const markup = renderToStaticMarkup(<DesignGoalPanel projection={projection} busy canvasOnly onControl={() => undefined} />)
    expect(markup).toContain("disabled")
  })
})
