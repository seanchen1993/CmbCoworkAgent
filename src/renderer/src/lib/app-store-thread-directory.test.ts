import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ThreadSummaryPage } from "../../../main/types"
import type { Thread } from "../types"
import { useChatVisits } from "./chat-visits"
import {
  admitSidebarThread,
  adoptThreadSearchSummary,
  applyThreadProjectChange,
  initializeStartupWorkspace,
  observeLastChat,
  registerSideThreadSummary,
  rememberFinishedWorkflowAgents,
  retireRendererThread,
  useAppStore
} from "./store"
import { useChatSourceNavigation } from "./chat-source-navigation"
import * as threadDirectoryPagination from "./thread-directory-pagination"
import { loadBotEditorLayout, saveBotEditorLayout } from "./bot-editor-layout"
import { collectChangedStreamingThreadIds } from "./thread-stream-activity"
import { getThreadPreview, updateThreadPreview } from "@/components/panels/thread-preview-memory"
import { beginOpenResourcePreviewIntent, isCurrentOpenResourcePreviewIntent } from "./resource-preview-events"

function createThread(threadId: string): Thread {
  return {
    thread_id: threadId,
    created_at: new Date(1),
    updated_at: new Date(1),
    status: "idle",
    title: threadId
  }
}

function createPage(threads: Thread[]): ThreadSummaryPage {
  return {
    threads,
    beforeUpdatedAt: null,
    beforeThreadId: null,
    hasMore: false
  }
}

function resetRoute(): void {
  useAppStore.setState({
    threads: [],
    currentThreadId: null,
    previousThreadId: null,
    mainView: "thread",
    showDesignView: false,
    showHarnessBoardView: false,
    showKanbanView: false,
    showCustomizeView: false,
    showClaudeCodeView: false,
    showDashboardView: false
  })
}

describe("app store thread-directory loading", () => {
  beforeEach(() => {
    resetRoute()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each(["active", "file", "other tab", "detailed"])("keeps completed agent metadata without navigating away (%s)", (where) => {
    let compact = where !== "detailed"
    vi.stubGlobal("window", { localStorage: { getItem: () => String(compact) } })
    const store = useAppStore.getState()
    const focus = { threadId: "thread", runId: "run", runStartedAtMs: 10, agentIndex: 0, label: "A", status: "running" as const }
    store.openWorkflowAgentFocusView(focus)
    const messages = [{ type: "ai", content: "done" }]
    store.setWorkflowAgentFocusSnapshot(messages)
    const origin = useAppStore.getState().workflowAgentFocusView!
    if (origin.kind !== undefined) throw new Error("expected an agent")
    if (where === "file") {
      store.openWorkflowInspectorFile(focus, "/project", "/project/example.txt")
      store.closeWorkflowInspectorTab(useAppStore.getState().workflowInspectorTabs!.open[0].id)
    }
    if (where === "other tab") store.openWorkflowInspectorNewTab()
    const agent = { ...focus, phase: null, outputTokens: 1, durationMs: 20, status: "completed" as const, resultPreview: '"完成"' }
    const run = { runId: "run", startedAtMs: 10, agents: [agent] }
    const before = useAppStore.getState()
    rememberFinishedWorkflowAgents("other", run)
    rememberFinishedWorkflowAgents("thread", { ...run, startedAtMs: 11 })
    expect(origin.finished?.current).toBeUndefined()
    rememberFinishedWorkflowAgents("thread", run)
    const after = useAppStore.getState()
    expect(after).toBe(before)
    expect(origin.finished?.current).toEqual({ status: "completed", resultIsString: true, durationMs: 20 })
    if (where === "active") expect(after.workflowAgentFocusSnapshot).toBe(messages)
    if (where === "detailed") {
      expect(after.workflowInspectorTabs).toBeNull()
      compact = true
      store.openWorkflowAgentFocusView(origin)
      expect(useAppStore.getState().workflowInspectorTabs?.open[0].focus).toMatchObject({ finished: origin.finished })
    }
    if (where === "file") {
      expect(after.workflowAgentFocusView?.kind).toBe("file")
      if (after.workflowAgentFocusView?.kind === "file") {
        store.openWorkflowAgentFocusView(after.workflowAgentFocusView.agent)
        expect(useAppStore.getState().workflowAgentFocusView).toMatchObject({ finished: origin.finished })
      }
    }
    store.closeWorkflowAgentFocusView()
  })

  it.each(["select", "create", "fork"] as const)("discards a collapsed workflow inspector on project session %s", async (action) => {
    const thread = createThread("project-session-b")
    vi.stubGlobal("window", { localStorage: { getItem: () => "true" }, api: { threads: {
      create: vi.fn().mockResolvedValue(thread), fork: vi.fn().mockResolvedValue({ thread })
    } } })
    const { setMainView, selectThread, openWorkflowAgentFocusView, collapseWorkflowInspector } = useAppStore.getState()
    const firstAgent = { threadId: "project-session-a", runId: "run-a", agentIndex: 1, label: "Agent 1" }
    const secondAgent = { ...firstAgent, agentIndex: 2, label: "Agent 2" }

    setMainView("harness")
    await selectThread(firstAgent.threadId, { preserveView: true })
    openWorkflowAgentFocusView(firstAgent)
    openWorkflowAgentFocusView(secondAgent)
    collapseWorkflowInspector("/project")

    await selectThread(firstAgent.threadId, { preserveView: true })
    expect(useAppStore.getState().workflowInspectorTabs?.open.map((tab) => tab.focus)).toEqual([firstAgent, secondAgent])

    const options = { preserveView: true }
    if (action === "select") await selectThread(thread.thread_id, options)
    if (action === "create") await useAppStore.getState().createThread(undefined, options)
    if (action === "fork") await useAppStore.getState().forkThread({ sourceThreadId: firstAgent.threadId }, options)
    expect(useAppStore.getState()).toMatchObject({ mainView: "harness", workflowInspectorTabs: null })
    await selectThread(firstAgent.threadId, { preserveView: true })
    openWorkflowAgentFocusView(firstAgent)
    expect(useAppStore.getState().workflowInspectorTabs?.open.map((tab) => tab.focus)).toEqual([firstAgent])
  })

  it("keeps recently closed tabs when reselecting the same conversation", async () => {
    vi.stubGlobal("window", { localStorage: { getItem: () => "true" } })
    const store = useAppStore.getState()
    const agent = { threadId: "tab-owner", runId: "run", agentIndex: 1, label: "Reader" }
    await store.selectThread(agent.threadId)
    store.openWorkflowAgentFocusView(agent)
    const tab = useAppStore.getState().workflowInspectorTabs!.open[0]
    store.collapseWorkflowInspector("/project")
    await store.selectThread(agent.threadId)
    expect(useAppStore.getState().workflowInspectorTabs?.open.map(entry => entry.id)).toEqual([tab.id])
    store.openWorkflowAgentFocusView(agent)
    store.closeWorkflowInspectorTab(tab.id, "/project")
    await store.selectThread(agent.threadId)
    expect(useAppStore.getState().workflowInspectorTabs?.closed.map(entry => entry.id)).toEqual([tab.id])
    await store.selectThread("another-owner")
    expect(useAppStore.getState().workflowInspectorTabs).toBeNull()
  })

  it("keeps browser, review and file selection in the current inspector's tabs", () => {
    vi.stubGlobal("window", { electron: { process: { platform: "linux" } }, localStorage: { getItem: () => "true" } })
    const store = useAppStore.getState()
    const agent = { threadId: "tab-owner", runId: "run", agentIndex: 1, label: "Reader" }
    const tabs = () => useAppStore.getState().workflowInspectorTabs!
    const active = () => useAppStore.getState().workflowAgentFocusView
    store.openWorkflowAgentFocusView(agent)
    store.openWorkflowInspectorNewTab()
    const browserId = tabs().open.at(-1)!.id
    store.setWorkflowInspectorResource(agent.threadId, "browser", "http://localhost:5173", undefined, agent.threadId, 480)
    expect(tabs().open).toHaveLength(2)
    expect(active()).toMatchObject({ resource: "browser", tabId: browserId })
    store.clearWorkflowInspectorBrowserUrl(agent.threadId, "http://localhost:5173")
    expect(active()).toMatchObject({ url: undefined })
    store.setWorkflowInspectorResource(agent.threadId, "browser")
    expect(active()).toMatchObject({ tabId: browserId, browserPanelWidth: 480 })
    store.openWorkflowInspectorNewTab()
    store.setWorkflowInspectorResource(agent.threadId, "browser")
    expect(tabs().open).toHaveLength(2)
    expect(active()).toMatchObject({ tabId: browserId, browserPanelWidth: undefined })
    store.openWorkflowInspectorNewTab()
    store.setWorkflowInspectorResource(agent.threadId, "git")
    expect(tabs().open).toHaveLength(3)
    const review = active()
    store.closeWorkflowInspectorTab(browserId)
    store.setWorkflowInspectorResource(agent.threadId, "browser")
    expect(tabs().open.some(tab => tab.focus === review)).toBe(true)
    expect(active()).toMatchObject({ resource: "browser", tabId: browserId })
    expect(tabs().closed.some(tab => tab.id === browserId)).toBe(false)
    store.openWorkflowInspectorNewTab()
    const filesId = tabs().open.at(-1)!.id
    store.setWorkflowInspectorResource(agent.threadId, "files", "sub/beta.txt", "/project")
    expect(active()).toMatchObject({ tabId: filesId, file: { path: "/project/sub/beta.txt" } })
    const file = active()
    store.setWorkflowInspectorResource(agent.threadId, "files", "../outside", "/project")
    store.setWorkflowInspectorResource("another-thread", "git")
    expect(active()).toBe(file)
    store.discardWorkflowInspectorFiles("/other")
    expect(tabs().open).toHaveLength(3)
    expect(tabs().open.some(tab => tab.id === filesId)).toBe(false)
    store.closeWorkflowAgentFocusView()
  })

  it("reuses the same working file from the picker and the agent while preserving the agent return", () => {
    vi.stubGlobal("window", { electron: { process: { platform: "linux" } }, localStorage: { getItem: () => "true" } })
    const store = useAppStore.getState()
    const agent = { threadId: "shared-preview", runId: "run", agentIndex: 7, label: "Reader" }
    const active = () => useAppStore.getState().workflowAgentFocusView
    const tabs = () => useAppStore.getState().workflowInspectorTabs!
    store.openWorkflowAgentFocusView(agent)
    const agentId = tabs().open[0].id
    store.openWorkflowInspectorNewTab()
    store.setWorkflowInspectorResource(agent.threadId, "files", "sub/beta.txt", "/project")
    const picker = active()
    if (picker?.kind !== "new-tab" || !picker.file) throw new Error("expected an open file")
    const { reading } = picker.file
    store.selectWorkflowInspectorTab(agentId)
    store.openWorkflowInspectorFile(agent, "/project", "/project/sub/beta.txt")
    expect(active()).toMatchObject({ kind: "file", agent, slotId: picker.tabId })
    expect(tabs().open).toHaveLength(2)
    const preview = active()
    if (preview?.kind !== "file") throw new Error("expected the agent's file")
    expect(preview.reading).toBe(reading)
    store.openWorkflowInspectorNewTab()
    store.setWorkflowInspectorResource(agent.threadId, "files", "sub/beta.txt", "/project")
    expect(active()).toBe(preview)
    expect(tabs().open).toHaveLength(2)
    store.openWorkflowInspectorNewTab()
    store.setWorkflowInspectorResource(agent.threadId, "files", "other/beta.txt", "/project")
    expect(tabs().open).toHaveLength(3)
    expect(active()).toMatchObject({ file: { path: "/project/other/beta.txt" } })
    store.closeWorkflowAgentFocusView()
  })

  it("selects an open file across file trees and retires its closed entry when reopened from another source", () => {
    vi.stubGlobal("window", { electron: { process: { platform: "linux" } }, localStorage: { getItem: () => "true" } })
    const store = useAppStore.getState()
    const agent = { threadId: "file-trees", runId: "run", agentIndex: 1, label: "Reader" }
    const active = () => useAppStore.getState().workflowAgentFocusView
    const tabs = () => useAppStore.getState().workflowInspectorTabs!
    store.openWorkflowAgentFocusView(agent)
    const agentId = tabs().open[0].id
    store.openWorkflowInspectorNewTab()
    store.setWorkflowInspectorResource(agent.threadId, "files", "A.txt", "/project")
    const picker = active()
    if (picker?.kind !== "new-tab") throw new Error("expected picker tab")
    store.selectWorkflowInspectorTab(agentId)
    store.openWorkflowInspectorFile(agent, "/project", "/project/B.txt")
    const file = active()
    if (file?.kind !== "file") throw new Error("expected agent file tab")
    store.openWorkflowInspectorFile(agent, "/project", "A.txt", file)
    expect(active()).toBe(picker)
    store.setWorkflowInspectorResource(agent.threadId, "files", "B.txt", "/project")
    expect(active()).toBe(file)
    expect(tabs().open).toHaveLength(3)
    store.closeWorkflowInspectorTab(picker.tabId)
    store.selectWorkflowInspectorTab(agentId)
    store.openWorkflowInspectorFile(agent, "/project", "A.txt")
    expect(tabs().closed.some(tab => tab.id === picker.tabId)).toBe(false)
    store.reopenWorkflowInspectorTab(picker.tabId)
    expect(tabs().open).toHaveLength(3)
    store.closeWorkflowAgentFocusView()
  })

  it("keeps file names distinct in a case-sensitive Windows workflow workspace", () => {
    vi.stubGlobal("window", { electron: { process: { platform: "win32" } }, localStorage: { getItem: () => "true" } })
    const { openWorkflowAgentFocusView, openWorkflowInspectorFile, discardWorkflowInspectorFiles, closeWorkflowAgentFocusView } = useAppStore.getState()
    const agent = { threadId: "case-sensitive-test", runId: "run", agentIndex: 1, label: "Reader" }
    const workspace = "C:/Repo"
    for (const path of ["C:/Repo/Note.md", "C:/Repo/note.md", String.raw`C:\Repo\note.md`]) {
      openWorkflowAgentFocusView(agent)
      openWorkflowInspectorFile(agent, workspace, path)
    }
    const paths = () => useAppStore.getState().workflowInspectorTabs?.open.flatMap(({ focus }) => focus.kind === "file" ? [focus.path] : [])
    expect(paths()).toEqual(["C:/Repo/Note.md", "C:/Repo/note.md"])
    discardWorkflowInspectorFiles("C:/repo")
    expect(paths()).toEqual([])
    expect(useAppStore.getState().workflowAgentFocusView).toEqual(agent)
    closeWorkflowAgentFocusView()
  })

  it("returns from Bots to the selected ordinary conversation", async () => {
    const first = createThread("first-chat")
    const selected = createThread("selected-chat")
    useAppStore.setState({ threads: [first, selected] })
    await useAppStore.getState().selectThread(selected.thread_id)
    useAppStore.getState().setMainView("bots")
    useAppStore.getState().setMainView("thread")
    expect(useAppStore.getState().currentThreadId).toBe(selected.thread_id)

    useAppStore.getState().setMainView("bots")
    useAppStore.setState({ threads: [first] })
    useAppStore.getState().setMainView("thread")
    expect(useAppStore.getState().currentThreadId).toBe(first.thread_id)
  })

  it("preserves active chat when re-entering thread or returning through design and bots", async () => {
    const first = createThread("first-chat")
    const selected = createThread("selected-chat")
    useAppStore.setState({ threads: [first, selected] })
    await useAppStore.getState().selectThread(selected.thread_id)

    useAppStore.getState().setMainView("thread")
    expect(useAppStore.getState()).toMatchObject({
      mainView: "thread",
      currentThreadId: selected.thread_id,
      previousThreadId: null,
      showDesignView: false
    })

    useAppStore.getState().setMainView("design")
    expect(useAppStore.getState()).toMatchObject({
      mainView: "design",
      showDesignView: true,
      currentThreadId: null,
      previousThreadId: selected.thread_id
    })

    useAppStore.getState().setMainView("bots")
    expect(useAppStore.getState()).toMatchObject({
      mainView: "bots",
      showDesignView: false,
      previousThreadId: selected.thread_id
    })

    useAppStore.getState().setMainView("thread")
    expect(useAppStore.getState()).toMatchObject({
      mainView: "thread",
      showDesignView: false,
      currentThreadId: selected.thread_id,
      previousThreadId: null
    })
  })

  it("keeps a project rebind received while the directory reloads and rejects an older incarnation", async () => {
    const thread = { ...createThread("rebind"), metadata: { remoteReadOnly: false } }
    let resolvePage!: (page: ThreadSummaryPage) => void
    const page = new Promise<ThreadSummaryPage>((resolve) => { resolvePage = resolve })
    vi.stubGlobal("window", { api: { threads: { listPage: () => page } } })
    useAppStore.setState({ threads: [thread] })
    const loading = useAppStore.getState().loadThreads()
    const change = {
      kind: "thread" as const, id: "rebind", createdAt: 1, updatedAt: 10,
      project: { code: "P001", fromLean: true }
    }
    applyThreadProjectChange(change)
    applyThreadProjectChange({ ...change, createdAt: 0, project: null })
    resolvePage(createPage([thread]))
    await loading
    expect(useAppStore.getState().threads[0].metadata).toEqual({ ...thread.metadata, chatProject: change.project })
  })

  it("keeps an incoming directory row when its stream starts before the first page arrives", async () => {
    const thread = createThread("loading-outside-directory")
    let resolvePage!: (page: ThreadSummaryPage) => void
    const page = new Promise<ThreadSummaryPage>((resolve) => { resolvePage = resolve })
    vi.stubGlobal("window", { api: { threads: { listPage: () => page } } })

    const loading = useAppStore.getState().loadThreads()
    useAppStore.getState().touchThreadSummaries([thread.thread_id], new Date(10))
    resolvePage(createPage([thread]))
    await loading

    expect(useAppStore.getState().threads).toEqual([thread])
  })

  it("does not record side-tab stream activity as an ordinary directory mutation", async () => {
    const parentId = "10000000-0000-4000-8000-000000000001"
    const sideId = `btw-${parentId}-10000000-0000-4000-8000-000000000002`
    const parent = createThread(parentId)
    const listPage = vi.fn().mockResolvedValue(createPage([parent]))
    vi.stubGlobal("window", { api: { threads: { listPage } }, localStorage: { removeItem: vi.fn() } })
    await useAppStore.getState().loadThreads()
    registerSideThreadSummary({ ...createThread(sideId), metadata: { btwParentId: parentId } })

    let previous: Record<string, boolean> = {}
    const publishLoading = (loading: Record<string, boolean>, timestamp: number) => {
      const changed = collectChangedStreamingThreadIds(previous, loading)
      useAppStore.getState().touchThreadSummaries(changed, new Date(timestamp))
      previous = loading
    }
    publishLoading({ [parentId]: true, [sideId]: true }, 10)
    publishLoading({ [parentId]: true, [sideId]: false }, 20)
    expect(useAppStore.getState().threads[0].updated_at).toEqual(new Date(10))
    retireRendererThread(sideId)
    publishLoading({ [parentId]: false }, 30)
    expect(useAppStore.getState().sideThreads.has(sideId)).toBe(false)
    expect(useAppStore.getState().threads[0].updated_at).toEqual(new Date(30))

    let recordedIds: string[] | undefined
    const mergeFirstPage = threadDirectoryPagination.mergeThreadDirectoryFirstPage
    vi.spyOn(threadDirectoryPagination, "mergeThreadDirectoryFirstPage")
      .mockImplementation((current, incoming, options) => {
        recordedIds = [...options.mutationEpochById.keys()]
        return mergeFirstPage(current, incoming, options)
      })
    await useAppStore.getState().loadThreads()
    expect(recordedIds).toEqual([parentId])
  })

  it("retires only the deleted private editor, including any memory-only edits", () => {
    const saved = new Map<string, string>()
    const storage = {
      getItem: (key: string) => saved.get(key) ?? null,
      removeItem: (key: string) => saved.delete(key),
      setItem: (key: string, value: string) => {
        if (key.endsWith("memory")) throw Error("quota")
        saved.set(key, value)
      }
    }
    vi.stubGlobal("window", { localStorage: storage })
    vi.stubGlobal("localStorage", storage)
    const draft = { text: "private", doc: { type: "doc" }, parts: [], mentions: [], from: 1, to: 1 }
    for (const id of ["deleted", "memory", "kept"]) {
      saveBotEditorLayout("private:" + id, draft)
      expect(loadBotEditorLayout("private:" + id, "private")).toBeDefined()
    }
    for (const id of ["deleted", "memory"]) {
      retireRendererThread(id, true)
      expect(loadBotEditorLayout("private:" + id, "private")).toBeUndefined()
    }
    expect(loadBotEditorLayout("private:kept", "private")).toBeDefined()
  })

  it("releases remembered previews when their ordinary or side conversation is retired", () => {
    const parentId = "10000000-0000-4000-8000-000000000010"
    const sideId = `btw-${parentId}-10000000-0000-4000-8000-000000000011`
    const siblingId = `btw-${parentId}-10000000-0000-4000-8000-000000000012`
    const otherId = "preview-in-another-conversation"
    const sideFile = (threadId: string) => ({
      id: threadId,
      request: {
        threadId,
        filePath: "file.txt",
        workspacePathKind: "relative" as const,
        intentId: 1,
        turnFile: {
          turn: "turn", id: 1, edit: {
            messageId: "message", callId: "edit",
            replacement: { before: "old text", after: "new text", occurrences: 1 }
          }
        }
      },
      reading: { mode: "preview" as const }
    })
    vi.stubGlobal("window", { localStorage: { removeItem: vi.fn() } })
    updateThreadPreview(parentId, { panelOpen: true, sideFiles: {
      tabs: [sideFile(sideId), sideFile(siblingId)], selected: { id: sideId, from: sideId }
    } })
    updateThreadPreview(otherId, { panelOpen: true })

    retireRendererThread(sideId)
    expect(getThreadPreview(parentId)?.sideFiles).toEqual({ tabs: [sideFile(siblingId)] })
    expect(getThreadPreview(parentId)?.panelOpen).toBe(true)

    const pendingIntent = beginOpenResourcePreviewIntent(parentId)
    expect(isCurrentOpenResourcePreviewIntent(parentId, pendingIntent, 0)).toBe(true)
    retireRendererThread(parentId, true)
    expect(getThreadPreview(parentId)).toBeUndefined()
    expect(isCurrentOpenResourcePreviewIntent(parentId, pendingIntent, 0)).toBe(false)
    expect(getThreadPreview(otherId)?.panelOpen).toBe(true)
    updateThreadPreview(otherId, { panelOpen: false })
  })

  it("admits cold sidebar rows without selecting, replacing a different lifetime, or dropping rich fields", () => {
    const first = createThread("first")
    const old = { ...createThread("pin"), metadata: { cmb_thread_incarnation: "one", llmFileHistory: [1] } }
    useAppStore.setState({ threads: [first], currentThreadId: "first" })
    expect(admitSidebarThread(old)).toBe(true)
    expect(admitSidebarThread({ ...old, metadata: { cmb_thread_incarnation: "two" } })).toBe(false)
    expect(admitSidebarThread({ ...old, metadata: {} })).toBe(false)
    expect(admitSidebarThread({
      ...old, updated_at: new Date(10), metadata: { cmb_thread_incarnation: "one", workspacePath: "/new" }
    })).toBe(true)
    const { threads, currentThreadId } = useAppStore.getState()
    expect(currentThreadId).toBe("first")
    expect(threads[0]).toBe(first)
    expect(threads[1].metadata).toMatchObject({ llmFileHistory: [1], workspacePath: "/new" })
  })

  it("repairs a truncated path and permissions even when a local stream touch advanced the timestamp", () => {
    const thread = createThread("p")
    const path = "x".repeat(10000)
    useAppStore.setState({ threads: [{...thread, updated_at: new Date(5),
      metadata: { workspacePath: path.slice(0, 8192), llmFileHistory: [1] }}] })
    expect(admitSidebarThread({ ...thread, metadata: { workspacePath: path, remoteReadOnly: true } })).toBe(true)
    expect(useAppStore.getState().threads[0]).toMatchObject({
      updated_at: new Date(5), metadata: { workspacePath: path, remoteReadOnly: true, llmFileHistory: [1] }
    })
  })

  it("adopts an updated search summary without discarding local file history", () => {
    const thread = createThread("same")
    useAppStore.setState({ threads: [{
      ...thread, metadata: { llmFileHistory: ["file"], agentMode: "coordinator" }
    }] })
    expect(adoptThreadSearchSummary({
      ...thread, updated_at: new Date(2), title: "Updated", metadata: { remoteReadOnly: true }
    }, { token: null, legacyCreatedAt: 1 })).toBe(true)
    const [adopted] = useAppStore.getState().threads
    expect(adopted.title).toBe("Updated")
    expect(adopted.metadata).toEqual({ llmFileHistory: ["file"], remoteReadOnly: true })
  })

  it("applies an opened Bot's row without paging or adopting stale receipts", () => {
    const existing = { ...createThread("bot"), metadata: { cmb_thread_incarnation: "live", model: "old" } }
    const unrelated = createThread("ordinary")
    useAppStore.setState({ threads: [unrelated, existing], mainView: "bots" })
    const opened = { ...existing, updated_at: new Date(4), metadata: { ...existing.metadata, model: "new" } }
    const apply = useAppStore.getState().adoptThreadSummary
    expect(apply(opened)).toBe(true)
    expect(apply(existing)).toBe(true)
    expect(apply({ ...opened, metadata: { cmb_thread_incarnation: "previous" } })).toBe(false)
    expect(useAppStore.getState().threads).toEqual([unrelated, opened])
    expect(useAppStore.getState().mainView).toBe("bots")
  })

  it("refreshes the directory without navigating away from project mode", async () => {
    const chatThread = createThread("chat-thread")
    const listPage = vi.fn().mockResolvedValue(createPage([chatThread]))
    vi.stubGlobal("window", { api: { threads: { listPage } } })
    useAppStore.setState({
      mainView: "harness",
      currentThreadId: null,
      previousThreadId: "previous-chat",
      showHarnessBoardView: true
    })

    await useAppStore.getState().loadThreads()

    const state = useAppStore.getState()
    expect(state.threads).toEqual([chatThread])
    expect(state.mainView).toBe("harness")
    expect(state.currentThreadId).toBeNull()
    expect(state.previousThreadId).toBe("previous-chat")
    expect(state.showHarnessBoardView).toBe(true)
  })

  it("selects the first chat thread only during explicit startup bootstrap", async () => {
    const chatThread = createThread("chat-thread")
    const listPage = vi.fn().mockResolvedValue(createPage([chatThread]))
    vi.stubGlobal("window", { api: { threads: { listPage } } })

    await useAppStore.getState().loadThreads({ selectInitialThread: true })

    const state = useAppStore.getState()
    expect(state.mainView).toBe("thread")
    expect(state.currentThreadId).toBe(chatThread.thread_id)
  })

  it("skips the most recent requirement conversation during startup bootstrap", async () => {
    const requirement = { ...createThread("requirement"), metadata: { requirementId: "req-1" } }
    const chat = createThread("chat")
    const listPage = vi.fn().mockResolvedValue(createPage([requirement, chat]))
    vi.stubGlobal("window", { api: { threads: { listPage } } })

    await useAppStore.getState().loadThreads({ selectInitialThread: true })

    expect(useAppStore.getState().currentThreadId).toBe(chat.thread_id)
  })

  it("does not overwrite a project-mode switch made while startup loading is pending", async () => {
    const chatThread = createThread("chat-thread")
    let resolvePage: ((page: ThreadSummaryPage) => void) | undefined
    const pendingPage = new Promise<ThreadSummaryPage>((resolve) => {
      resolvePage = resolve
    })
    const listPage = vi.fn().mockReturnValue(pendingPage)
    vi.stubGlobal("window", { api: { threads: { listPage } } })

    const loading = useAppStore.getState().loadThreads({ selectInitialThread: true })
    useAppStore.getState().setShowHarnessBoardView(true)
    resolvePage?.(createPage([chatThread]))
    await loading

    const state = useAppStore.getState()
    expect(state.threads).toEqual([chatThread])
    expect(state.mainView).toBe("harness")
    expect(state.currentThreadId).toBeNull()
    expect(state.showHarnessBoardView).toBe(true)
  })

  it("waits for a newer overlapping refresh before startup continues", async () => {
    const chatThread = createThread("chat-thread")
    let resolveBootstrap: ((page: ThreadSummaryPage) => void) | undefined
    let resolveRefresh: ((page: ThreadSummaryPage) => void) | undefined
    const bootstrapPage = new Promise<ThreadSummaryPage>((resolve) => {
      resolveBootstrap = resolve
    })
    const refreshPage = new Promise<ThreadSummaryPage>((resolve) => {
      resolveRefresh = resolve
    })
    const listPage = vi
      .fn()
      .mockReturnValueOnce(bootstrapPage)
      .mockReturnValueOnce(refreshPage)
    vi.stubGlobal("window", { api: { threads: { listPage } } })

    const bootstrap = useAppStore.getState().loadThreads({ selectInitialThread: true })
    const refresh = useAppStore.getState().loadThreads()
    let bootstrapSettled = false
    void bootstrap.then(() => {
      bootstrapSettled = true
    })
    resolveBootstrap?.(createPage([chatThread]))
    await Promise.resolve()
    await Promise.resolve()
    expect(bootstrapSettled).toBe(false)
    expect(useAppStore.getState().threads).toEqual([])

    resolveRefresh?.(createPage([chatThread]))
    await Promise.all([bootstrap, refresh])

    const state = useAppStore.getState()
    expect(state.mainView).toBe("thread")
    expect(state.currentThreadId).toBe(chatThread.thread_id)
  })

  it("ignores a superseded refresh failure while a newer refresh succeeds", async () => {
    const chatThread = createThread("chat-thread")
    let resolveBootstrap: ((page: ThreadSummaryPage) => void) | undefined
    let rejectSuperseded: ((error: Error) => void) | undefined
    let resolveLatest: ((page: ThreadSummaryPage) => void) | undefined
    const bootstrapPage = new Promise<ThreadSummaryPage>((resolve) => {
      resolveBootstrap = resolve
    })
    const supersededPage = new Promise<ThreadSummaryPage>((_resolve, reject) => {
      rejectSuperseded = reject
    })
    const latestPage = new Promise<ThreadSummaryPage>((resolve) => {
      resolveLatest = resolve
    })
    const listPage = vi
      .fn()
      .mockReturnValueOnce(bootstrapPage)
      .mockReturnValueOnce(supersededPage)
      .mockReturnValueOnce(latestPage)
    vi.stubGlobal("window", { api: { threads: { listPage } } })

    const bootstrap = useAppStore.getState().loadThreads({ selectInitialThread: true })
    const supersededRefresh = useAppStore.getState().loadThreads().catch(() => undefined)
    resolveBootstrap?.(createPage([chatThread]))
    await Promise.resolve()
    await Promise.resolve()

    const latestRefresh = useAppStore.getState().loadThreads()
    rejectSuperseded?.(new Error("superseded refresh failed"))
    resolveLatest?.(createPage([chatThread]))
    await Promise.all([bootstrap, supersededRefresh, latestRefresh])

    const state = useAppStore.getState()
    expect(state.mainView).toBe("thread")
    expect(state.currentThreadId).toBe(chatThread.thread_id)
  })

  it("rejects startup loading when the latest directory request fails", async () => {
    const listPage = vi.fn().mockRejectedValue(new Error("latest refresh failed"))
    vi.stubGlobal("window", { api: { threads: { listPage } } })

    await expect(
      useAppStore.getState().loadThreads({ selectInitialThread: true })
    ).rejects.toThrow("latest refresh failed")
  })
})

describe("app startup destination", () => {
  beforeEach(resetRoute)
  afterEach(() => {
    useChatSourceNavigation.getState().clear()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function fixture(threads: Thread[] = [createThread("first")], navigationType = "navigate") {
    const getStartupView = vi.fn().mockResolvedValue("bots")
    const listPage = vi.fn().mockResolvedValue(createPage(threads))
    const create = vi.fn().mockResolvedValue(createThread("new"))
    vi.stubGlobal("window", {
      electron: { getStartupView },
      api: { threads: { listPage, create } },
      performance: { getEntriesByType: () => [{ type: navigationType }] }
    })
    return { getStartupView, listPage, create }
  }

  function sidebar(threads = [createThread("recent")]) {
    const base = fixture(threads)
    base.getStartupView.mockResolvedValue("thread")
    const lastChat = { id: "deep", incarnation: { token: null, legacyCreatedAt: 1 } }
    const preferences = {
      sort: "created",
      session: "s",
      revision: 1,
      temporary: false,
      pins: [{ ...lastChat, id: "pinned" }],
      lastChat
    }
    const sidebarPreferences = vi.fn().mockResolvedValue(preferences)
    const sidebarPage = vi.fn()
    const rememberSidebarChat = vi.fn().mockResolvedValue(undefined)
    Object.assign(window.api.threads, {
      sidebarEnabled: true,
      sidebarPreferences,
      sidebarPage,
      rememberSidebarChat
    })
    return { ...base, preferences, sidebarPage, sidebarPreferences, rememberSidebarChat }
  }

  it("restores a deep chat by identity without changing the public page order", async () => {
    const { sidebarPage, create } = sidebar()
    sidebarPage.mockResolvedValue(createPage([createThread("deep")]))
    await initializeStartupWorkspace(() => true)
    expect(sidebarPage).toHaveBeenCalledExactlyOnceWith({ sort: "created", ids: ["deep"] }, "s")
    expect(useAppStore.getState().currentThreadId).toBe("deep")
    expect(useAppStore.getState().threads.map((t) => t.thread_id)).toEqual(["recent", "deep"])
    expect(create).not.toHaveBeenCalled()
  })

  it.each(["created", "updated"])(
    "falls back by %s beyond a filtered page, ignoring pin rank",
    async (sort) => {
      const { sidebarPage, sidebarPreferences, preferences } = sidebar()
      sidebarPreferences.mockResolvedValue({ ...preferences, sort })
      const cursor = { time: 3, id: "filtered" }
      sidebarPage
        .mockResolvedValueOnce(
          createPage([
            { ...createThread("deep"), metadata: { cmb_thread_incarnation: "replacement" } }
          ])
        )
        .mockResolvedValueOnce({
          ...createPage([]),
          hasMore: true,
          sidebar: { cursor, skipped: 0 }
        })
        .mockResolvedValueOnce(createPage([createThread("first"), createThread("pinned")]))
      await initializeStartupWorkspace(() => true)
      expect(sidebarPage).toHaveBeenLastCalledWith({ sort, before: cursor }, "s")
      expect(useAppStore.getState().currentThreadId).toBe("first")
    }
  )

  it("still uses sidebar order after a failed ID lookup", async () => {
    const { sidebarPage } = sidebar()
    sidebarPage
      .mockRejectedValueOnce(new Error("gone"))
      .mockResolvedValueOnce(createPage([createThread("by-creation")]))
    await initializeStartupWorkspace(() => true)
    expect(useAppStore.getState().currentThreadId).toBe("by-creation")
  })

  it("only creates a task when the chat directory is known to be empty", async () => {
    const { sidebarPage, create } = sidebar([
      { ...createThread("project"), metadata: { requirementId: "req" } }
    ])
    sidebarPage.mockResolvedValue(createPage([]))
    await initializeStartupWorkspace(() => true)
    expect(create).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().currentThreadId).toBe("new")
  })

  it.each(["failed", "skipped"])(
    "does not create a duplicate task if the directory is %s",
    async (mode) => {
      const { sidebarPage, create } = sidebar([])
      if (mode === "skipped")
        sidebarPage.mockResolvedValue({ ...createPage([]), sidebar: { cursor: null, skipped: 1 } })
      else sidebarPage.mockRejectedValue(new Error("offline"))
      await initializeStartupWorkspace(() => true)
      expect(create).not.toHaveBeenCalled()
    }
  )

  it("does not override a manual selection during restore", async () => {
    const { sidebarPage } = sidebar()
    let finish!: (page: ThreadSummaryPage) => void
    sidebarPage.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const init = initializeStartupWorkspace(() => true)
    await vi.waitFor(() => expect(sidebarPage).toHaveBeenCalledTimes(1))
    await useAppStore.getState().selectThread("manual")
    finish(createPage([createThread("deep")]))
    await init
    expect(useAppStore.getState().currentThreadId).toBe("manual")
    expect(useAppStore.getState().threads.map((t) => t.thread_id)).toEqual(["recent"])
  })

  it.each(["timeout", "rejected", "unreadable"])(
    "does not overwrite the saved position on a %s lookup, and recovers next startup",
    async (mode) => {
      vi.useFakeTimers()
      const { sidebarPage, rememberSidebarChat } = sidebar()
      const stop = observeLastChat()
      try {
        let finish!: (page: ThreadSummaryPage) => void
        if (mode === "timeout") {
          sidebarPage.mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                finish = resolve
              })
          )
        } else if (mode === "rejected") sidebarPage.mockRejectedValueOnce(new Error("busy"))
        else
          sidebarPage.mockResolvedValueOnce({
            ...createPage([]),
            sidebar: { cursor: null, skipped: 1 }
          })
        sidebarPage.mockResolvedValueOnce(createPage([createThread("newest")]))
        const init = initializeStartupWorkspace(() => true)
        await vi.advanceTimersByTimeAsync(3001)
        await init
        finish?.(createPage([createThread("deep")]))
        await vi.advanceTimersByTimeAsync(1)
        expect(useAppStore.getState().currentThreadId).toBe("newest")
        expect(useAppStore.getState().threads.map((t) => t.thread_id)).toEqual(["recent", "newest"])
        expect(sidebarPage).toHaveBeenLastCalledWith({ sort: "created", before: undefined }, "s")
        expect(rememberSidebarChat).not.toHaveBeenCalled()
        resetRoute()
        sidebarPage.mockResolvedValueOnce(createPage([createThread("deep")]))
        await initializeStartupWorkspace(() => true)
        expect(useAppStore.getState().currentThreadId).toBe("deep")
        expect(rememberSidebarChat).toHaveBeenCalledTimes(1)
        expect(rememberSidebarChat.mock.calls[0][0].id).toBe("deep")
        await useAppStore.getState().selectThread("recent")
        expect(rememberSidebarChat).toHaveBeenCalledTimes(2)
      } finally {
        stop?.()
        vi.useRealTimers()
      }
    }
  )

  it("keeps a provisional chat temporary across view changes until explicitly selected", async () => {
    const { sidebarPage, rememberSidebarChat } = sidebar()
    sidebarPage.mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce(createPage([createThread("newest")]))
    const stop = observeLastChat()
    try {
      await initializeStartupWorkspace(() => true)
      const store = useAppStore.getState()
      store.setShowCustomizeView(true)
      store.setShowCustomizeView(false)
      await Promise.resolve()
      store.setShowDesignView(true)
      store.setShowDesignView(false)
      await Promise.resolve()
      expect(useAppStore.getState().currentThreadId).toBe("newest")
      expect(rememberSidebarChat).not.toHaveBeenCalled()
      await store.selectThread("newest")
      expect(rememberSidebarChat).toHaveBeenCalledExactlyOnceWith(
        { id: "newest", incarnation: { token: null, legacyCreatedAt: 1 } },
        "s"
      )
    } finally {
      stop?.()
    }
  })

  it.each(["market", "scheduled", "design-market", "bots"] as const)(
    "does not persist automatic view restoration from %s or a cancelled project search",
    async (view) => {
      const { sidebarPage, rememberSidebarChat } = sidebar()
      sidebarPage.mockRejectedValueOnce(new Error("busy"))
        .mockResolvedValueOnce(createPage([createThread("newest")]))
      const stop = observeLastChat()
      try {
        await initializeStartupWorkspace(() => true)
        const store = useAppStore.getState()
        store.setMainView(view)
        store.setMainView("thread")
        await Promise.resolve()
        expect(rememberSidebarChat).not.toHaveBeenCalled()
        expect(useAppStore.getState().currentThreadId).toBe("newest")
        store.setMainView("harness")
        store.setMainView("thread")
        await store.selectThread("newest", { remember: false })
        expect(rememberSidebarChat).not.toHaveBeenCalled()
        await store.selectThread("newest")
        expect(rememberSidebarChat).toHaveBeenCalledTimes(1)
      } finally {
        stop?.()
      }
    }
  )

  it("records selected creations and forks, skipping project-only and background changes", async () => {
    const { rememberSidebarChat } = sidebar()
    Object.assign(window.api.threads, {
      fork: vi.fn().mockResolvedValue({ thread: createThread("fork") })
    })
    const stop = observeLastChat()
    try {
      const store = useAppStore.getState()
      await store.createThread(undefined, { selectIf: () => false })
      expect(rememberSidebarChat).not.toHaveBeenCalled()
      await store.createThread()
      await store.forkThread({ sourceThreadId: "new" })
      store.setMainView("harness")
      await store.selectThread("new", { preserveView: true })
      await Promise.resolve()
      expect(rememberSidebarChat.mock.calls.map(([target]) => target.id)).toEqual(["new", "fork"])
    } finally {
      stop?.()
    }
  })

  it.each([true, false])("keeps anonymous startup usable with empty directory %s", async (empty) => {
    useChatVisits.setState({ session: undefined, visits: [] })
    const { sidebarPreferences, preferences, sidebarPage, rememberSidebarChat } = sidebar([])
    sidebarPreferences.mockResolvedValue({ ...preferences, temporary: true, lastChat: undefined })
    sidebarPage.mockResolvedValue(createPage(empty ? [] : [createThread("a")]))
    const stop = observeLastChat()
    try {
      await initializeStartupWorkspace(() => true)
      expect(useAppStore.getState().currentThreadId).toBe(empty ? "new" : "a")
      expect(useChatVisits.getState().visits).toEqual([])
      await useAppStore.getState().selectThread(empty ? "new" : "a")
      await Promise.resolve()
      expect(useChatVisits.getState().visits.map(row => row.id)).toEqual([empty ? "new" : "a"])
      expect(rememberSidebarChat).not.toHaveBeenCalled()
    } finally {
      stop?.()
    }
  })

  it("does not treat dismissing settings after an account change as chat navigation", async () => {
    const { rememberSidebarChat } = sidebar()
    const { accountRevision } = useAppStore.getState()
    useAppStore.setState({ currentThreadId: "a", threads: [createThread("a")] })
    const stop = observeLastChat()
    try {
      useAppStore.getState().setShowCustomizeView(true)
      useAppStore.setState({ accountRevision: accountRevision + 1 })
      useAppStore.getState().setShowCustomizeView(false)
      await Promise.resolve()
      expect(rememberSidebarChat).not.toHaveBeenCalled()
    } finally {
      stop?.()
      useAppStore.setState({ accountRevision })
    }
  })

  it("does not guess from the public page if the ordered read also fails", async () => {
    const { sidebarPage, rememberSidebarChat, create } = sidebar()
    const stop = observeLastChat()
    try {
      sidebarPage.mockRejectedValue(new Error("offline"))
      await initializeStartupWorkspace(() => true)
      expect(useAppStore.getState().currentThreadId).toBeNull()
      expect(create).not.toHaveBeenCalled()
      expect(rememberSidebarChat).not.toHaveBeenCalled()
    } finally {
      stop?.()
    }
  })

  it("leaves Bots startup alone when a last chat exists", async () => {
    const { getStartupView, sidebarPage, create } = sidebar([])
    getStartupView.mockResolvedValue("bots")
    await initializeStartupWorkspace(() => true)
    expect(useAppStore.getState().mainView).toBe("bots")
    expect(sidebarPage).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })

  it("persists only the latest ordinary selection when reads complete out of order", async () => {
    const { sidebarPreferences, preferences, rememberSidebarChat } = sidebar()
    let finish!: (value: unknown) => void
    sidebarPreferences.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const stop = observeLastChat()
    try {
      useAppStore.setState({
        threads: [
          createThread("a"),
          createThread("b"),
          { ...createThread("r"), metadata: { requirementId: "req" } }
        ]
      })
      const store = useAppStore.getState()
      await store.selectThread("a")
      await store.selectThread("b")
      finish(preferences)
      await store.selectThread("r")
      await store.selectThread("deep")
      store.addThreadSummary(createThread("deep"))
      await Promise.resolve()
      store.addThreadSummary(createThread("other"))
      await Promise.resolve()
      // Even the already saved "deep" must supersede a pending main-process write for "b".
      expect(rememberSidebarChat.mock.calls).toEqual([
        [{ id: "b", incarnation: { token: null, legacyCreatedAt: 1 } }, "s"],
        [{ id: "deep", incarnation: { token: null, legacyCreatedAt: 1 } }, "s"]
      ])
    } finally {
      stop?.()
    }
  })

  it.each([{ threads: [] }, { threads: [createThread("first")] }])("opens Bots without selecting or creating a workbench task (%j)", async ({ threads }) => {
    const { getStartupView, create } = fixture(threads)
    await initializeStartupWorkspace(() => true)
    expect(getStartupView).toHaveBeenCalledOnce()
    expect(useAppStore.getState()).toMatchObject({ mainView: "bots", currentThreadId: null, threads })
    expect(create).not.toHaveBeenCalled()

    useAppStore.getState().setMainView("thread")
    await useAppStore.getState().loadThreads()
    expect(useAppStore.getState().mainView).toBe("thread")
    expect(getStartupView).toHaveBeenCalledOnce()
  })

  it("falls back to selecting the first workbench task when the preference is unavailable", async () => {
    const { getStartupView } = fixture()
    getStartupView.mockRejectedValue(new Error("unavailable"))
    vi.spyOn(console, "warn").mockImplementation(() => {})

    await initializeStartupWorkspace(() => true)
    expect(useAppStore.getState()).toMatchObject({ mainView: "thread", currentThreadId: "first" })
  })

  it("does not apply the preference to a renderer reload", async () => {
    const { getStartupView } = fixture([createThread("first")], "reload")

    await initializeStartupWorkspace(() => true)
    expect(getStartupView).not.toHaveBeenCalled()
    expect(useAppStore.getState()).toMatchObject({ mainView: "thread", currentThreadId: "first" })
  })

  it("preserves a pending deep link when the Bots preference returns", async () => {
    const { getStartupView, create } = fixture()
    let finish!: (view: string) => void
    getStartupView.mockReturnValue(new Promise<string>((resolve) => { finish = resolve }))
    const startup = initializeStartupWorkspace(() => true)
    useChatSourceNavigation.getState().request({ threadId: "linked", messageId: "message", ordinal: 2 })
    finish("bots")

    await startup
    expect(useAppStore.getState()).toMatchObject({ mainView: "thread", currentThreadId: null })
    expect(useChatSourceNavigation.getState().target?.threadId).toBe("linked")
    expect(create).not.toHaveBeenCalled()
  })

  it("preserves explicit navigation even after returning to the original surface while the preference is pending", async () => {
    const { getStartupView } = fixture()
    let finish!: (view: string) => void
    getStartupView.mockReturnValue(new Promise<string>((resolve) => { finish = resolve }))
    const startup = initializeStartupWorkspace(() => true)
    useAppStore.getState().setShowCustomizeView(true, "general")
    useAppStore.getState().setShowCustomizeView(false)
    finish("bots")

    await startup
    expect(useAppStore.getState()).toMatchObject({ mainView: "thread", currentThreadId: null })
  })

  it("keeps an explicitly selected startup thread", async () => {
    const { getStartupView } = fixture()
    await useAppStore.getState().selectThread("selected")

    await initializeStartupWorkspace(() => true)
    expect(getStartupView).not.toHaveBeenCalled()
    expect(useAppStore.getState()).toMatchObject({ mainView: "thread", currentThreadId: "selected" })
  })

  it("selects a new task on the first launch with the default setting and an empty directory", async () => {
    const { getStartupView, create } = fixture([])
    getStartupView.mockResolvedValue("thread")

    await initializeStartupWorkspace(() => true)
    expect(create).toHaveBeenCalledOnce()
    expect(useAppStore.getState()).toMatchObject({ mainView: "thread", currentThreadId: "new" })
  })

  it("creates the default first task without replacing a session explicitly selected while creation is pending", async () => {
    const { getStartupView, create } = fixture([])
    getStartupView.mockResolvedValue("thread")
    let finish!: (thread: Thread) => void
    create.mockReturnValue(new Promise<Thread>((resolve) => { finish = resolve }))
    const startup = initializeStartupWorkspace(() => true)
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    await useAppStore.getState().selectThread("selected")
    finish(createThread("new"))

    await startup
    expect(useAppStore.getState().currentThreadId).toBe("selected")
    expect(useAppStore.getState().threads[0]?.thread_id).toBe("new")
  })
})
