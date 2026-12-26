import { useAppStore } from "../../src/renderer/src/lib/store"
import { useDesignWorkspaceController } from "../../src/renderer/src/components/design/use-design-workspace-controller"
import {
  createDesignState,
  type DesignSessionApi,
  type DesignSessionChange,
  type DesignGroupSummary,
  type DesignSessionSnapshot,
  type DesignGroupCreateRequest,
  type DesignGroupDefaultsRequest
} from "../../src/shared/managed-design-session"
import type { DesignGoalProjection } from "../../src/shared/design-goal"
import type { DesignCanvasCreateRequest } from "../../src/shared/design-canvas"

/** Browser preload boundary. The shell, client, navigation guard and editor are real. */
export function installWorkspaceApi() {
  const groups = new Map<string, DesignGroupSummary>()
  const records = new Map<string, DesignSessionSnapshot>()
  const calls = {
    creates: [] as DesignCanvasCreateRequest[],
    prompts: 0,
    runs: 0,
    previews: 0,
    attaches: 0,
    staged: 0,
    cancelled: 0,
    batchCommits: 0,
    fail: false,
    pause: false,
    failFlush: false,
    resume: undefined as undefined | (() => void),
    sessionCreates: [] as unknown[],
    transfers: [] as Array<{ draftId: string; sessionId: string }>,
    goalControls: [] as Array<{ sessionId: string; message: string }>,
    goalStateReads: 0,
    goalEventReads: 0,
    revealChat: 0
  }
  const listeners = new Set<(change: DesignSessionChange) => void>()
  const groupListeners = new Set<(event: { revision: number; groups: DesignGroupSummary[] }) => void>()
  const goalProjection = new Map<string, DesignGoalProjection>()
  let revision = 0
  const emitSessionChange = (next: DesignSessionSnapshot) => {
    const projection = goalProjection.get(next.id)
    const snapshot = projection ? { ...next, goal: projection } : next
    const event: DesignSessionChange = {
      id: next.id,
      seq: next.seq,
      meta: next.meta,
      snapshot
    }
    for (const listener of listeners) listener(event)
  }
  const change = (id: string, patch: Partial<DesignSessionSnapshot["state"]>) => {
    const record = records.get(id)!
    const next = { ...record, seq: record.seq + 1, state: { ...record.state, ...patch } }
    records.set(id, next)
    emitSessionChange(next)
    return next
  }
  const sessions = {
    onChange: (listener: (change: DesignSessionChange) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onGroupsChanged: (listener: (event: { revision: number; groups: DesignGroupSummary[] }) => void) => {
      groupListeners.add(listener)
      return () => groupListeners.delete(listener)
    },
    list: async () => [...records.values()].map((item) => item.meta),
    listGroups: async () => ({ revision, groups: [...groups.values()] }),
    getGroupFlowMap: async (groupId: string) => ({
      groupId,
      revision: String(revision),
      nodes: [],
      edges: []
    }),
    createGroup: async ({ title, defaults }: DesignGroupCreateRequest) => {
      const group: DesignGroupSummary = {
        id: crypto.randomUUID(),
        title,
        createdAt: 1,
        updatedAt: 1,
        sortOrder: ++revision,
        pinned: false,
        childCount: 0,
        runningCount: 0,
        unreadCount: 0,
        approvalCount: 0,
        lastActivityAt: 1,
        defaultModelId: null,
        defaultRequirementContext: null,
        defaultOutputMode: "html",
        defaultWorkspaceParentPath: null,
        defaultDesignSystemId: null,
        ...defaults
      }
      groups.set(group.id, group)
      for (const listener of groupListeners) listener({ revision, groups: [...groups.values()] })
      return group
    },
    setGroupDefaults: async ({ id, defaults }: DesignGroupDefaultsRequest) => {
      const group = { ...groups.get(id)!, ...defaults, updatedAt: ++revision }
      groups.set(id, group)
      return group
    },
    create: async (seed: Parameters<NonNullable<DesignSessionApi["create"]>>[0]) => {
      calls.sessionCreates.push(seed)
      const snapshot: DesignSessionSnapshot = {
        id: seed.id,
        seq: 1,
        lastSeenSeq: 1,
        activeRunId: null,
        workspacePath: (seed.workspaceParentPath ?? "/workspace") + "/" + seed.id,
        meta: { ...seed.meta, id: seed.id, kind: seed.meta.kind ?? "prompt" },
        state: { ...createDesignState(), ...seed.state, outputMode: seed.state.outputMode ?? "html" }
      }
      records.set(seed.id, snapshot)
      return snapshot
    },
    start: async () => {
      calls.runs++
      throw new Error("Unexpected AI run")
    },
    open: async (id: string) => records.get(id),
    close: async () => {},
    patch: async (id: string, patch: Partial<DesignSessionSnapshot["state"]>) => change(id, patch),
    markRead: async () => {},
    goalControl: async (sessionId: string, message: string) => {
      calls.goalControls.push({ sessionId, message })
      const previous = goalProjection.get(sessionId)
      const command = message.replace(/^\/goal\s*/i, "").trim()
      const status = command === "pause" ? "paused" : command === "resume" ? "active" : command === "clear" ? null : "active"
      const state = status ? {
        designSessionId: sessionId,
        goalId: previous?.state?.goalId ?? "goal-browser",
        activeWindowId: previous?.state?.activeWindowId ?? "window-browser",
        objective: command && !["pause", "resume", "status"].includes(command) ? command : previous?.state?.objective ?? "完成设计",
        completionCondition: "页面通过校验并保存",
        status,
        mode: records.get(sessionId)?.state.canvas ? "vector" : "html",
        turnsUsed: 1,
        maxTurns: 5,
        lastVerdict: "complete" as const,
        lastReason: "浏览器夹具已完成一轮",
        pausedReason: status === "paused" ? "用户暂停" : null,
        consecutiveParseFailures: 0,
        ledger: { progress: ["已完成结构"], evidence: ["HTML validation passed"], blockers: [] },
        baseline: { artifactRevision: 2, tweakRevision: 1, canvasRevision: 0 },
        currentStage: "validation" as const,
        modelId: "design-model",
        createdAt: 1,
        updatedAt: Date.now()
      } : null
      const projection: DesignGoalProjection = {
        state,
        events: state ? [{ id: 1, designSessionId: sessionId, goalId: state.goalId, activeWindowId: state.activeWindowId, kind: "completed", message: "已完成", createdAt: Date.now() }] : [],
        latestCheckpoint: state ? {
          id: "checkpoint-browser", designSessionId: sessionId, goalId: state.goalId, activeWindowId: state.activeWindowId,
          runId: "run-browser", turn: 1, stage: "validation", verdict: "complete", reason: "浏览器检查通过",
          artifactRevision: 2, tweakRevision: 1, canvasRevision: 0, layoutCheck: "skipped", diffSummary: "HTML diff: 页面结构",
          evidence: ["HTML validation passed"], previewRef: "index.html#sha256=0123456789abcdef", createdAt: Date.now()
        } : null
      }
      goalProjection.set(sessionId, projection)
      const current = records.get(sessionId)
      if (current) {
        const next = { ...current, seq: current.seq + 1, goal: projection }
        records.set(sessionId, next)
        emitSessionChange(next)
      }
      return { handled: true, notice: "Design Goal 已更新。", projection, startedRun: command !== "status" }
    },
    getGoalState: async (sessionId: string) => {
      calls.goalStateReads++
      return goalProjection.get(sessionId) ?? { state: null, events: [], latestCheckpoint: null }
    },
    getGoalEvents: async (sessionId: string) => {
      calls.goalEventReads++
      return goalProjection.get(sessionId)?.events ?? []
    }
  }
  const canvas = {
    create: async (input: DesignCanvasCreateRequest) => {
      calls.creates.push(input)
      if (calls.fail) throw new Error("创建画布失败")
      if (calls.pause)
        await new Promise<void>((resolve) => {
          calls.resume = resolve
        })
      if (input.groupId && !groups.has(input.groupId)) throw new Error("分组不存在")
      const id = "ds_" + input.requestId.replaceAll("-", "")
      const canvas = { source: "blank" as const, revision: 0 }
      const snapshot: DesignSessionSnapshot = {
        id,
        seq: 1,
        lastSeenSeq: 1,
        activeRunId: null,
        workspacePath: (input.workspaceParentPath ?? "/workspace") + "/" + id,
        meta: {
          id,
          title: "空白画布 " + (records.size + 1),
          kind: "canvas",
          canvas,
          createdAt: 1,
          updatedAt: 1,
          groupId: input.groupId ?? null
        },
        state: {
          ...createDesignState(),
          canvas,
          outputMode: "vector",
          selectedModelId: input.preferredModelId ?? null,
          selectedDesignSystemId: input.designSystemId ?? null
        }
      }
      records.set(id, snapshot)
      return snapshot
    },
    attach: async () => ({
      status: "ready",
      revision: 0,
      attachmentId: "lease-" + ++calls.attaches,
      editorEpoch: "epoch"
    }),
    detach: async () => {},
    flush: async () => {
      if (calls.failFlush) throw new Error("画布保存失败")
    },
    setTheme: async () => ({ applied: true }),
    setViewport: async () => ({ applied: true }),
    getPreview: async () => {
      calls.previews++
      return null
    },
    onStatus: () => () => {},
    onJobProgress: () => () => {},
    stageImport: async () => null,
    cancelJob: async () => {}
  }
  const previous: { [K in keyof typeof window.api]?: Partial<(typeof window.api)[K]> } =
    window.api ?? {}
  const api = {
    memory: {
      getEnabled: async () => true,
      getProjectModeEnabled: async () => true,
      onChanged: () => () => {}
    },
    skills: { list: async () => [], getDisabled: async () => [] },
    models: { list: async () => [] },
    ...previous,
    requirements: { list: async () => [], ...previous?.requirements },
    file: {
      selectDirectory: async () => ({ filePaths: ["/team/designs"] }),
      select: async () => ({ canceled: false, files: [{ filePath: "/brief.md", grant: "grant" }] }),
      parseSelectedDocument: async () => ({
        success: true,
        attachment: {
          filename: "brief.md",
          filePath: "/brief.md",
          content: "Brief",
          size: 5,
          mimeType: "text/markdown"
        }
      }),
      ...previous?.file
    },
    design: {
      onSystemExtractionProgress: () => () => {},
      listSystems: async () => [],
      listTemplates: async () => [],
      listImportedTemplates: async () => [],
      stageImportPackage: async () => ({
        success: true,
        stageId: "stage-" + ++calls.staged,
        label: "sample.zip",
        pages: ["index.html"],
        defaultEntryPath: "index.html",
        defaultTitle: "sample",
        workspacePath: "/stage"
      }),
      cancelImportPackage: async () => {
        calls.cancelled++
        return { canceled: true }
      },
      commitImportPackageBatch: async () => {
        calls.batchCommits++
        return {
          status: "success" as const,
          groupId: undefined,
          groupCreated: false,
          created: [],
          failures: []
        }
      },
      onImportPackageProgress: () => () => {},
      transferDraftAttachments: async (draftId: string, sessionId: string) => {
        calls.transfers.push({ draftId, sessionId })
        return { success: true }
      },
      ...previous?.design,
      sessions,
      canvas: { ...canvas, ...previous?.design?.canvas }
    }
  }
  useAppStore.setState({ loadModels: async () => {}, loadProviders: async () => {} })
  const target = () => useDesignWorkspaceController.getState().target
  Object.assign(window, { api, workspaceCalls: calls, workspaceTarget: target })
  return { calls, records, target }
}

export type WorkspaceCalls = ReturnType<typeof installWorkspaceApi>["calls"]
