import { useAppStore } from "../../src/renderer/src/lib/store"
import { useDesignWorkspaceController } from "../../src/renderer/src/components/design/use-design-workspace-controller"
import {
  createDesignState,
  type DesignGroupSummary,
  type DesignSessionSnapshot,
  type DesignGroupCreateRequest,
  type DesignGroupDefaultsRequest
} from "../../src/shared/managed-design-session"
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
    resume: undefined as undefined | (() => void)
  }
  let revision = 0
  const change = (id: string, patch: Partial<DesignSessionSnapshot["state"]>) => {
    const record = records.get(id)!
    const next = { ...record, seq: record.seq + 1, state: { ...record.state, ...patch } }
    records.set(id, next)
    return next
  }
  const sessions = {
    onChange: () => () => {},
    list: async () => [...records.values()].map((item) => item.meta),
    listGroups: async () => ({ revision, groups: [...groups.values()] }),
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
      return group
    },
    setGroupDefaults: async ({ id, defaults }: DesignGroupDefaultsRequest) => {
      const group = { ...groups.get(id)!, ...defaults, updatedAt: ++revision }
      groups.set(id, group)
      return group
    },
    create: async () => {
      calls.prompts++
      throw new Error("Unexpected prompt session")
    },
    start: async () => {
      calls.runs++
      throw new Error("Unexpected AI run")
    },
    open: async (id: string) => records.get(id),
    close: async () => {},
    patch: async (id: string, patch: Partial<DesignSessionSnapshot["state"]>) => change(id, patch),
    markRead: async () => {}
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
