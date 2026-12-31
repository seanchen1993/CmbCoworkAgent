import { afterEach, describe, expect, it, vi } from "vitest"
import { boardWork } from "../task-board/board-test-fixture"

afterEach(() => vi.unstubAllGlobals())

function storageWith(value?: string) {
  const records = new Map(value ? [["cmb-bots-view-v1", value]] : [])
  return {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, entry: string) => { records.set(key, entry) },
    removeItem: (key: string) => { records.delete(key) }
  }
}

describe("Bots 看板视图状态", () => {
  it("首次关闭项目引导后，重载和切换主机都保留已读状态", async () => {
    vi.resetModules()
    const storage = storageWith(JSON.stringify({ state: { hosts: {} }, version: 1 }))
    vi.stubGlobal("window", { localStorage: storage })
    const { useBotViewStore } = await import("./view-store")
    expect(useBotViewStore.getState().projectGuideSeen).toBeFalsy()
    useBotViewStore.setState({ projectGuideSeen: true })
    useBotViewStore.getState().update("other", { surface: "board" })
    vi.resetModules()
    const reloaded = await import("./view-store")
    expect(reloaded.useBotViewStore.getState().projectGuideSeen).toBe(true)
  })

  it("原地迁移 v1 的旧会话选择、宽度和各 Bot 的任务记录", async () => {
    vi.resetModules()
    const legacy = {
      selectedId: "mika", imConversationId: "im-a", sidebarWidth: 315,
      activeWorkIdByBot: { mika: "work-a" }, pinnedBotIds: ["mika"],
      sections: [{ id: "section-a", name: "常用", botIds: ["mika"], collapsed: true }]
    }
    const storage = storageWith(JSON.stringify({ state: { hosts: { local: legacy } }, version: 0 }))
    vi.stubGlobal("window", { localStorage: storage })
    const { useBotViewStore } = await import("./view-store")
    expect(useBotViewStore.getState().hosts.local).toMatchObject({
      ...legacy, surface: "board", boardEnabled: true, boardScope: "all", showClosedBoardColumns: false
    })
    expect(JSON.parse(storage.getItem("cmb-bots-view-v1")!).version).toBe(1)
  })

  it("保留筛选和旧会话，同时支持回滚再恢复看板", async () => {
    vi.resetModules()
    const storage = storageWith()
    vi.stubGlobal("window", { localStorage: storage })
    const { botHubSurface, restoreBoardReturn, useBotViewStore, DEFAULT_BOT_VIEW } = await import("./view-store")
    expect(botHubSurface(DEFAULT_BOT_VIEW)).toBe("board")
    useBotViewStore.getState().update("local", { selectedId: "mika", showClosedBoardColumns: true, boardEnabled: false })
    expect(botHubSurface({ ...useBotViewStore.getState().hosts.local, surface: "board" })).toBe("bots")
    useBotViewStore.getState().update("local", { ...restoreBoardReturn(null), boardEnabled: true })
    const restored = useBotViewStore.getState().hosts.local
    expect(botHubSurface(restored)).toBe("board")
    expect(restored).toMatchObject({ showClosedBoardColumns: true, selectedId: "mika" })
    vi.resetModules()
    const reloaded = await import("./view-store")
    expect(reloaded.useBotViewStore.getState().hosts.local.showClosedBoardColumns).toBe(true)
  })

  it("同一个 Bot 的项目主会话按项目 ID 独立保留", async () => {
    const { DEFAULT_BOT_VIEW, projectConversationSelection } = await import("./view-store")
    const ordinary = { ...DEFAULT_BOT_VIEW, selectedId: "mika", activeWorkIdByBot: { mika: "ordinary-work" } }
    const a = { ...ordinary, ...projectConversationSelection(ordinary, "A", "a-thread") }
    const b = { ...a, ...projectConversationSelection(a, "B", "b-thread") }
    expect(b).toMatchObject({ selectedId: "mika", activeWorkIdByBot: { mika: "ordinary-work" },
      activeProjectChatId: { A: "a-thread", B: "b-thread" } })
    expect(projectConversationSelection(b, "A", "a-new-thread").activeProjectChatId).toEqual({ A: "a-new-thread", B: "b-thread" })
  })

  it("返回执行会话的来源时保留原项目、页签、搜索和抽屉，不覆盖全局显示偏好", async () => {
    const { DEFAULT_BOT_VIEW, boardReturnTarget, boardWorkConversation, restoreBoardReturn } = await import("./view-store")
    const view = { ...DEFAULT_BOT_VIEW, boardScope: "project" as const, boardProjectId: "A", boardSearch: "进度",
      showClosedBoardColumns: true, selectedBoardWorkId: "work-1" }
    const work = boardWork({ projectId: "A", spaceId: "space-a", entityType: "harness_project", entityId: "A", audienceKey: "space:space-a" })
    const fromBots = boardReturnTarget(view)
    const fromHarness = { kind: "harness", projectId: "A", tab: "tasks",
      preferences: { search: "文件", selectedWorkId: work.id } } as const
    for (const source of [fromBots, fromHarness]) {
      expect(boardWorkConversation(work, "execution", view, source)).toEqual({
        surface: "bots", returnTarget: source,
        destination: { kind: "work", workId: work.id, botId: work.botId, projectId: "A" }
      })
    }
    expect(restoreBoardReturn(fromBots)).not.toHaveProperty("showClosedBoardColumns")
    expect(restoreBoardReturn(fromBots)).toMatchObject({
      surface: "board", boardScope: "project", boardProjectId: "A", boardProjectTab: "tasks",
      boardSearch: "进度", selectedBoardWorkId: "work-1", returnTarget: null, destination: null
    })
    expect(restoreBoardReturn(fromHarness)).toEqual({ surface: "board", returnTarget: null, destination: null })
    expect(boardWorkConversation(work, "parent", view, fromHarness)).toMatchObject({
      returnTarget: fromHarness, destination: { kind: "project", projectId: "A" }
    })
  })

  it("支持默认启动视图偏好（记住上次 / 始终看板 / 始终 Bots）并平滑迁移旧版 boardEnabled=false", async () => {
    vi.resetModules()
    const legacyDisabled = {
      selectedId: "mika",
      surface: "board",
      boardEnabled: false
    }
    const storage = storageWith(JSON.stringify({ state: { hosts: { local: legacyDisabled } }, version: 0 }))
    vi.stubGlobal("window", { localStorage: storage })
    const {
      useBotViewStore,
      switchBotSurface,
      enterBotsHubPatch,
      resolveEntryBotSurface,
      boardWorkConversation,
      boardReturnTarget
    } = await import("./view-store")

    // Legacy boardEnabled === false migrates cleanly to surface="bots" + preference="remember"
    const migrated = useBotViewStore.getState().hosts.local
    expect(migrated).toMatchObject({
      surface: "bots",
      lastTopLevelSurface: "bots",
      boardEnabled: true,
      defaultSurfacePreference: "remember"
    })
    expect(resolveEntryBotSurface(migrated)).toBe("bots")

    // Switching flat top-level surface to board updates lastTopLevelSurface
    useBotViewStore.getState().update("local", switchBotSurface("board"))
    expect(resolveEntryBotSurface(useBotViewStore.getState().hosts.local)).toBe("board")

    // Drilling down into a work execution thread must NOT change preference or lastTopLevelSurface
    const current = useBotViewStore.getState().hosts.local
    const work = boardWork({ id: "w-drill" })
    useBotViewStore.getState().update("local", boardWorkConversation(work, "execution", current, boardReturnTarget(current)))
    expect(useBotViewStore.getState().hosts.local.surface).toBe("bots")
    expect(useBotViewStore.getState().hosts.local.lastTopLevelSurface).toBe("board")
    expect(enterBotsHubPatch(useBotViewStore.getState().hosts.local)).toMatchObject({
      surface: "board",
      destination: null,
      returnTarget: null
    })

    // Explicit default preferences override remembered surface
    useBotViewStore.getState().update("local", { defaultSurfacePreference: "bots" })
    expect(resolveEntryBotSurface(useBotViewStore.getState().hosts.local)).toBe("bots")
    useBotViewStore.getState().update("local", switchBotSurface("board"))
    expect(resolveEntryBotSurface(useBotViewStore.getState().hosts.local)).toBe("bots")

    useBotViewStore.getState().update("local", { defaultSurfacePreference: "board" })
    useBotViewStore.getState().update("local", switchBotSurface("bots"))
    expect(resolveEntryBotSurface(useBotViewStore.getState().hosts.local)).toBe("board")
  })
})
