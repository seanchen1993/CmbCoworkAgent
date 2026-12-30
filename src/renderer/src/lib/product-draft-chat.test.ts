import { readFileSync } from "node:fs"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"
import { DEFAULT_REQUIREMENT_TIME_SORT, getAssignedRequirementSystem, normalizeRequirementSpaceManifest } from "../components/requirement/requirement-data"
import { getDisplayThreadTitle } from "../../../shared/thread-search-scope"

function expression(file: string, name: string): string {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let found: ts.Expression | undefined
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) found = node.initializer
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === name) found = node.initializer
    if (ts.isJsxAttribute(node) && node.name.getText(source) === name && node.initializer && ts.isJsxExpression(node.initializer)) found = node.initializer.expression
    if (!found) ts.forEachChild(node, visit)
  }
  visit(source)
  if (!found) throw new Error(`Missing ${name}`)
  return found.getText(source)
}

const root = "src/renderer/src/components/"
const chatFile = root + "chat/ChatContainer.tsx"
const title = expression(chatFile, "hasDefaultTitle")
const requirementChat = expression(chatFile, "isRequirementChat")
const draftRequirement = expression(chatFile, "isDraftRequirement")
const prdPanel = expression(root + "requirement/RequirementConversationView.tsx", "showPrdPanel")
const workspaceSelected = expression(root + "requirement/RequirementEntryView.tsx", "onParentSelected")
const prepareWorkspace = expression(root + "requirement/RequirementEntryView.tsx", "resolveSubmitWorkspace")
const selectHasUserMessage = expression(root + "requirement/RequirementEntryView.tsx", "selectHasUserMessage")
const deleteTarget = expression(root + "requirement/ProductModeNavigation.tsx", "deleteTarget")

function evaluate<T = unknown>(code: string, bindings: Record<string, unknown>): T {
  const js = ts.transpileModule(`const result = ${code}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function(...Object.keys(bindings), js + "\nreturn result")(...Object.values(bindings))
}

describe("product draft chat", () => {
  it("uses the existing first-message title path for a new or bound draft, but preserves custom and PRD titles", () => {
    for (const isDraftRequirement of [true, false]) {
      expect(evaluate(title, { isDraftRequirement, currentThread: { title: "新需求草稿" } })).toBe(isDraftRequirement)
      expect(evaluate(title, { isDraftRequirement, currentThread: { title: "Thread 123" } })).toBe(true)
      expect(evaluate(title, { isDraftRequirement, currentThread: { title: "自定义标题" } })).toBe(false)
    }
    expect(evaluate(title, { isDraftRequirement: false, currentThread: null })).toBe(false)
  })

  it("uses the single draft creation config and never applies product behavior to ordinary, Bot or BTW chat", () => {
    const cases = [
      { surface: "default", isDraftCreation: false, metadata: {}, product: false, draft: false },
      { surface: "default", isDraftCreation: true, metadata: { productDraftInit: true }, product: true, draft: true },
      { surface: "default", isDraftCreation: false, metadata: { requirementId: "req", requirementSkillPolicy: "all" }, product: true, draft: true },
      { surface: "requirement-session", isDraftCreation: false, metadata: { requirementId: "req" }, product: true, draft: false },
      { surface: "bot", isDraftCreation: false, metadata: { requirementId: "req", requirementSkillPolicy: "all" }, product: false, draft: false },
      { surface: "btw", isDraftCreation: false, metadata: { requirementId: "req", requirementSkillPolicy: "all" }, product: false, draft: false },
      { surface: "default", isDraftCreation: false, metadata: { requirementId: "req", botId: "bot", requirementSkillPolicy: "all" }, product: false, draft: false },
      { surface: "default", isDraftCreation: false, metadata: { requirementSkillPolicy: "all" }, product: true, draft: true },
      { surface: "harness-project", isDraftCreation: false, metadata: { requirementId: "req" }, product: false, draft: false }
    ]
    for (const { surface, isDraftCreation, metadata, product, draft } of cases) {
      const currentThread = { metadata }
      const isRequirementChat = evaluate(requirementChat, { surface, isDraftCreation, currentThread, managedTurn: null })
      expect(isRequirementChat).toBe(product)
      expect(evaluate(draftRequirement, { isDraftCreation, isRequirementChat, currentThread })).toBe(draft)
    }
    const entry = readFileSync(root + "requirement/RequirementEntryView.tsx", "utf8")
    expect(entry).toContain("draftCreation={{")
    expect(entry).not.toContain("centerEmptyComposer")
  })

  it("excludes all drafts from local history, including standardized and published drafts", () => {
    const selector = expression(root + "requirement/RequirementHistoryView.tsx", "historyRequirements")
    const draft = { id: "draft", origin: "local", creationEntry: "draft", prdManifest: normalizeRequirementSpaceManifest({}) }
    const items = [
      draft,
      { ...draft, id: "generated", prdManifest: normalizeRequirementSpaceManifest({ prd: { status: "generated" } }) },
      { ...draft, id: "published", prdManifest: normalizeRequirementSpaceManifest({ prd: { status: "published" } }) },
      { id: "prd", origin: "local", creationEntry: "local" },
      { id: "legacy", origin: "local" }, { id: "space", origin: "space" }
    ]
    const useMemo = (fn: () => unknown) => fn()
    expect(evaluate(selector, { requirements: items, sourceFilter: "local", useMemo })).toEqual(items.slice(3))
    expect(evaluate(selector, { requirements: items, sourceFilter: "space", useMemo })).toEqual(items)
    const history = readFileSync(root + "requirement/RequirementHistoryView.tsx", "utf8")
    expect(history).not.toContain("需求来源筛选")
    expect(history).toContain('{sourceFilter === "local" && <RequirementSystemFilter />}')
    expect(history).toContain('setListSystemFilterId(systemId)')
    expect(history).toContain("草稿需求（含已规范）请在左侧「需求会话 → 草稿创建」中查看。")
    expect(history).toMatch(/<\/header>\s*\{sourceFilter === "space" && \(\s*<div[^>]*>\s*<Info[^>]*\/>\s*此处数据与「精益之星 → 交付规划 → 需求池」一致。/)
    expect(history).toMatch(/sourceFilter === "space" && <div\s+className="[^"]+"\s+aria-label="需求归属筛选"/)
  })

  it("restores local requirement sorting with the existing selected page", () => {
    const file = root + "requirement/RequirementEntryView.tsx"
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const reader = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "readRequirementListSelection")!
    const read = (value: string) => evaluate(`(${reader.getText(source)})()`, {
      window: { sessionStorage: { getItem: () => value } },
      REQUIREMENT_LIST_SELECTION_KEY: "requirement:list-selection",
      DEFAULT_REQUIREMENT_TIME_SORT
    })
    const localSort = { field: "createdAt", direction: "asc" }
    expect(read(JSON.stringify({ localId: "req", localPage: 3, localSort }))).toMatchObject({ localId: "req", localPage: 3, localSort })
    expect(read(JSON.stringify({ localPage: 3 }))).toMatchObject({ localPage: 3, localSort: DEFAULT_REQUIREMENT_TIME_SORT })
    expect(read("invalid")).toMatchObject({ localPage: 1, localSort: DEFAULT_REQUIREMENT_TIME_SORT })
    const update = vi.fn()
    const change = evaluate<(sort: typeof localSort) => void>(expression(file, "onLocalSortChange"), { setRequirementListSelection: update })
    change(localSort)
    expect(update.mock.calls[0][0]({ localPage: 3, localId: "req" })).toEqual({ localPage: 1, localId: "req", localSort })
  })

  it("opens the new PRD form without a system and creates it using the existing unassigned system", async () => {
    const setDraftSystemId = vi.fn(), setDraftDomainSelection = vi.fn(), setSystemDialogOpen = vi.fn(), setRequirementDialogOpen = vi.fn()
    const start = evaluate<() => void>(expression(root + "requirement/RequirementEntryView.tsx", "startNewRequirement"), {
      useCallback: (fn: unknown) => fn, openCreateOnMount: false, screen: "history",
      setNewRequirementSource: vi.fn(), setDraftSystemId, setDraftDomainSelection, setSystemDialogOpen, setRequirementDialogOpen
    })
    start()
    expect(setDraftSystemId).toHaveBeenCalledWith(null)
    expect(setDraftDomainSelection).toHaveBeenCalledWith(undefined)
    expect(setSystemDialogOpen).toHaveBeenCalledWith(false)
    expect(setRequirementDialogOpen).toHaveBeenCalledWith(true)
    const create = vi.fn(async () => ({ requirement: { reqId: "req" }, installedSkills: [] }))
    const unassigned = { id: "unassigned", name: "未分类需求" }
    const addCustomSystem = vi.fn(() => unassigned)
    const onStartConversation = vi.fn(), toastError = vi.fn()
    const domainSelection = { domain: { id: "sys", type: "DIGITAL_PRODUCT", name: "系统" }, epicRequirementTitle: "专题" }
    const confirmCode = expression(root + "requirement/NewRequirementDialog.tsx", "handleConfirm")
    const confirm = (system: { id: string; name: string } | null) => evaluate<() => Promise<void>>(confirmCode, {
      source: "text", file: null, url: "", initialDescription: "需求描述", workDir: "/test", title: "需求", attachments: [],
      backgroundMaterialsRef: { current: null }, backgroundUrls: [], setSaving: vi.fn(), setPreparingSkill: vi.fn(),
      system, domainSelection, useRequirementStore: { getState: () => ({ addCustomSystem }) }, createRequirementWithSkills: create,
      skillInstructions: "", selectedSkillPaths: [], updateSkillStatus: vi.fn(), updateRequirementSettings: vi.fn(),
      fromPersistedRequirement: (req: unknown, name: string) => ({ req, name }), displayRequirementSystemName: (item: { name: string }) => item.name,
      onOpenChange: vi.fn(), onStartConversation, decideWithoutQuestions: false, setSkillStatuses: vi.fn(), toast: { error: toastError }
    })()
    await confirm(null)
    expect(addCustomSystem).toHaveBeenCalledExactlyOnceWith("未分类需求")
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ systemId: "unassigned", domainSelection: undefined }), expect.anything())
    expect(onStartConversation).toHaveBeenLastCalledWith(expect.objectContaining({ name: "未分类需求" }), expect.anything())
    await confirm({ id: "sys", name: "系统" })
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ systemId: "sys", domainSelection }), expect.anything())
    expect(onStartConversation).toHaveBeenLastCalledWith(expect.objectContaining({ name: "专题" }), expect.anything())
    expect(addCustomSystem).toHaveBeenCalledOnce()
    expect(toastError).not.toHaveBeenCalled()
  })

  it("shows a selected system or opens the existing system selector for an unassigned draft", () => {
    expect(getAssignedRequirementSystem({ systemId: "sys", system: "支付系统" })).toBe("支付系统")
    expect(getAssignedRequirementSystem({ systemId: "custom", system: "未分类需求" })).toBeNull()
    expect(getAssignedRequirementSystem({ systemId: "", system: "" })).toBeNull()
    const conversation = readFileSync(root + "requirement/RequirementConversationView.tsx", "utf8")
    const entry = readFileSync(root + "requirement/RequirementEntryView.tsx", "utf8")
    expect(conversation).toContain("onClick={() => onChangeRequirementSystem(requirement)}")
    expect(conversation).toContain('assignedSystem ?? "暂未绑定系统，点我去绑定"')
    expect(conversation.indexOf('assignedSystem ?? "暂未绑定系统，点我去绑定"')).toBeLessThan(conversation.indexOf('{titleEdit?.threadId === threadId && threadId ?'))
    expect(entry.match(/onChangeRequirementSystem=\{setSystemChangeTarget\}/g)).toHaveLength(2)
    expect(entry).toContain("changeRequirementSystem(systemChangeTarget, systemId, domainSelection)")
  })

  it("pages status filters horizontally by the visible viewport width", () => {
    const file = root + "requirement/RequirementHistoryView.tsx"
    const scrollBy = vi.fn()
    const move = evaluate<(direction: -1 | 1) => void>(expression(file, "moveStatusPage"), {
      statusListRef: { current: { clientWidth: 320, scrollBy } }
    })
    move(-1)
    move(1)
    expect(scrollBy.mock.calls).toEqual([[{ left: -320, behavior: "smooth" }], [{ left: 320, behavior: "smooth" }]])
    expect(readFileSync(file, "utf8")).toContain("overflow-x-auto scrollbar-hide whitespace-nowrap")
  })

  it("shows the saved role in the welcome and changes roles without creating a new draft", () => {
    const file = root + "requirement/NewRequirementChatWelcome.tsx"
    const label = expression(file, "personaLabel")
    expect(evaluate(label, { persona: "business" })).toBe("产品经理")
    expect(evaluate(label, { persona: "development" })).toBe("developer")
    expect(evaluate(label, { persona: "design" })).toBe("UI设计师")
    expect(evaluate(label, { persona: null })).toBe("选择角色")
    const saveRequirementPersonaSettings = vi.fn()
    const changeOpen = vi.fn()
    const selectSource = vi.fn()
    const setStep = vi.fn()
    const continuePersona = expression(root + "requirement/RequirementQuickStartDialog.tsx", "continueWithPersona")
    evaluate<() => void>(continuePersona, { persona: "business", skipPersonaSelection: true,
      saveRequirementPersonaSettings, window: { dispatchEvent: vi.fn() }, REQUIREMENT_PERSONA_CHANGED_EVENT: "changed",
      manualPersonaSelectionRef: { current: true }, changeOpen, selectSource, setStep })()
    expect(saveRequirementPersonaSettings).toHaveBeenCalledWith("business")
    expect(changeOpen).toHaveBeenCalledWith(false)
    expect(selectSource).not.toHaveBeenCalled()
    expect(setStep).not.toHaveBeenCalled()
    expect(readFileSync(file, "utf8")).toContain('aria-label="切换角色"')
  })

  it("reuses role-specific quick start actions under the composer and keeps role selection on init", () => {
    const file = root + "requirement/RequirementQuickStartDialog.tsx"
    const code = readFileSync(file, "utf8")
    const quickStartItems = evaluate(expression(file, "quickStartItems"), {})
    const selectItems = code.slice(code.indexOf("function getRequirementQuickStartItems"), code.indexOf("export function RequirementQuickStartLinks"))
    const getItems = evaluate<(role: string | null) => Array<{ title: string; target: string }>>(
      selectItems, { quickStartItems })
    const routes = (role: string | null) => getItems(role).map(item => item.target)
    expect(routes("development")).toEqual(["prd", "space", "design", "development"])
    expect(routes("design")).toEqual(["space", "design"])
    expect(getItems("business")[0].title).toBe("已有草稿，快速生成发布PRD")
    expect(getItems("development")[0].title).toBe("已有草稿，快速生成发布PRD")
    expect(routes("business")).toEqual(["prd"])
    expect(routes(null)).toEqual([])
    const changeOpen = vi.fn(), selectSource = vi.fn(), setStep = vi.fn()
    evaluate<() => void>(expression(file, "continueWithPersona"), {
      persona: "development", skipPersonaSelection: true, inlineQuickStart: true,
      saveRequirementPersonaSettings: vi.fn(), window: { dispatchEvent: vi.fn() }, REQUIREMENT_PERSONA_CHANGED_EVENT: "changed",
      manualPersonaSelectionRef: { current: false }, changeOpen, selectSource, setStep
    })()
    expect(changeOpen).toHaveBeenCalledExactlyOnceWith(false)
    expect(selectSource).not.toHaveBeenCalled()
    expect(setStep).not.toHaveBeenCalled()
    expect(code).not.toContain("下一步")
    expect(code).toContain("取消")
    expect(code).toContain("确定")
  })

  it("shares the initial local requirement load between remounts and caches only successful data", async () => {
    const file = root + "requirement/ProductModeView.tsx"
    const loadRef = { current: null }
    const setSnapshot = vi.fn()
    const bindings = { loadRef, accountRevision: 7, setSnapshot, useAppStore: { getState: () => ({ accountRevision: 7 }) }, useCallback: (fn: unknown) => fn }
    const load = evaluate<(loader: () => Promise<unknown[]>) => Promise<unknown[]>>(expression(file, "loadLocalRequirements"), bindings)
    const loader = vi.fn(async () => [{ id: "req-1" }])
    const a = load(loader), b = load(loader)
    expect(a).toBe(b)
    await a
    expect(loader).toHaveBeenCalledOnce()
    expect(setSnapshot).toHaveBeenCalledExactlyOnceWith({ accountRevision: 7, items: [{ id: "req-1" }], loaded: true })
    const source = readFileSync(root + "requirement/RequirementEntryView.tsx", "utf8")
    expect(source).toContain("useState(initialRequirements !== null)")
    expect(source).toContain("if (requirementsLoaded) return\n    let cancelled = false\n    void (loadLocalRequirements")
    expect(readFileSync(file, "utf8")).toContain("snapshot?.accountRevision === accountRevision && snapshot.loaded ? snapshot.items : null")
    expect(loadRef.current).toBeNull()
    setSnapshot.mockClear()
    await expect(load(async () => { throw new Error("Offline") })).rejects.toThrow("Offline")
    expect(loadRef.current).toBeNull()
    expect(setSnapshot).not.toHaveBeenCalled()
  })

  it("opens the existing local PRD creation dialog once after navigation and list loading", () => {
    const file = root + "requirement/RequirementEntryView.tsx"
    const selectProductModeTab = vi.fn()
    const setQuickStartPreparation = vi.fn()
    const controller = { openPrdCreate: true, selectProductModeTab }
    const useProductModeController = { getState: () => controller, setState: (state: Partial<typeof controller>) => Object.assign(controller, state) }
    const select = evaluate<(selection: string) => void>(expression(file, "selectQuickStartSource"), { useProductModeController, setQuickStartPreparation })
    select("prd")
    expect(selectProductModeTab).toHaveBeenCalledExactlyOnceWith("local", true)
    select("space")
    expect(selectProductModeTab).toHaveBeenLastCalledWith("space", false)
    select("design")
    expect(setQuickStartPreparation).toHaveBeenCalledExactlyOnceWith("design")
    select("development")
    expect(setQuickStartPreparation).toHaveBeenLastCalledWith("development")
    const code = readFileSync(file, "utf8")
    const start = code.indexOf("  useEffect(() => {\n    if (!requirementsLoaded || screen !== \"history\"")
    const effect = code.slice(start, code.indexOf("\n  }, [", start) + 4).replace("  useEffect(", "")
    const startNewRequirement = vi.fn()
    const run = (requirementsLoaded: boolean) => evaluate<() => void>(effect, { requirementsLoaded, screen: "history", initialSourceFilter: "local", openCreateOnMount: false, useProductModeController, startNewRequirement })()
    run(false)
    expect(startNewRequirement).not.toHaveBeenCalled()
    run(true)
    run(true)
    expect(startNewRequirement).toHaveBeenCalledOnce()
    expect(controller.openPrdCreate).toBe(false)
  })

  it("keeps selected file and link imports independent when switching source", async () => {
    const file = root + "requirement/RequirementQuickStartPreparationDialog.tsx"
    const confirm = expression(file, "confirm")
    const onPrepared = vi.fn(async () => undefined)
    const bindings = { file: { name: "草稿.md", path: "/test/草稿.md", content: "文件内容" }, url: "https://example.test/req", saving: false, selecting: false,
      onPrepared, setSaving: vi.fn(), crypto: { randomUUID: () => "id" }, URL, toast: { error: vi.fn() } }
    await evaluate<() => Promise<void>>(confirm, { ...bindings, source: "file" })()
    expect(onPrepared).toHaveBeenLastCalledWith({ id: "quick-id", title: "草稿", sourceName: "草稿.md", content: "文件内容", sourcePath: "/test/草稿.md" })
    await evaluate<() => Promise<void>>(confirm, { ...bindings, source: "link" })()
    expect(onPrepared).toHaveBeenLastCalledWith({ id: "quick-id", title: "req", sourceName: "在线需求文档", content: "", url: "https://example.test/req" })
    await evaluate<() => Promise<void>>(confirm, { ...bindings, source: "file", selecting: true })()
    expect(onPrepared).toHaveBeenCalledTimes(2)
  })

  it("uses the same current conversation title for the draft header as the sidebar", () => {
    const header = expression(root + "requirement/RequirementConversationView.tsx", "threadHeaderTitle")
    const useAppStore = (selector: (state: { threads: Array<{ thread_id: string; title: string }> }) => unknown) =>
      selector({ threads: [{ thread_id: "thread-1", title: "支付进度提醒" }] })
    expect(evaluate(header, { useAppStore, getDisplayThreadTitle, threadId: "thread-1", requirement: { title: "新需求草稿" } })).toBe("支付进度提醒")
  })

  it("renames the header requirement and current conversation together with one write", async () => {
    const file = root + "requirement/RequirementConversationView.tsx"
    const rename = vi.fn(async () => ({ success: true, requirement: { id: "req", title: "新名称" }, threadUpdatedAt: 500 }))
    const addThreadSummary = vi.fn(), invalidateSidebarRow = vi.fn(), onRequirementUpdated = vi.fn(), setTitleEdit = vi.fn()
    const resident = { thread_id: "thread", title: "旧名称", updated_at: new Date(400), metadata: { requirementId: "req" } }
    const bindings = { titleEdit: { threadId: "thread", value: " 新名称 " }, threadId: "thread", requirement: { id: "req", system: "sys", creationEntry: "draft" },
      titleSavingRef: { current: false }, setTitleSaving: vi.fn(), window: { api: { requirements: { rename } } },
      useAppStore: { getState: () => ({ threads: [resident], addThreadSummary }) }, invalidateSidebarRow, onRequirementUpdated,
      fromPersistedRequirement: (item: unknown) => item, setTitleEdit, currentThreadIdRef: { current: "thread" }, toast: { error: vi.fn() } }
    await evaluate<() => Promise<void>>(expression(file, "saveHeaderTitle"), bindings)()
    expect(rename).toHaveBeenCalledExactlyOnceWith({ reqId: "req", title: "新名称", threadId: "thread" })
    expect(addThreadSummary).toHaveBeenCalledExactlyOnceWith({ ...resident, title: "新名称", updated_at: new Date(500), metadata: { ...resident.metadata, requirementTitle: "新名称" } })
    expect(invalidateSidebarRow).toHaveBeenCalledExactlyOnceWith("thread")
    expect(onRequirementUpdated).toHaveBeenCalledOnce()
  })

  it("refreshes the selected conversation's manifest and workspace, skipping duplicate refreshes", async () => {
    const file = root + "requirement/RequirementConversationView.tsx"
    const refresh = expression(file, "handleRefreshStatus")
    const setStatusRefreshing = vi.fn()
    const reload = vi.fn(async () => ({ prd: { status: "generated" } }))
    const refreshWorkspaceFiles = vi.fn(async () => true)
    const statusRefreshingRef = { current: false }
    const toast = { success: vi.fn(), error: vi.fn() }
    const bindings = {
      threadId: "thread-2", statusRefreshingRef, manifestLoading: false,
      setStatusRefreshing, reloadRequirementManifestRef: { current: reload },
      refreshWorkspaceFiles, currentThreadIdRef: { current: "thread-2" }, toast,
      useCallback: (fn: unknown) => fn
    }
    const run = evaluate<() => Promise<void>>(refresh, bindings)
    await Promise.all([run(), run()])
    expect(reload).toHaveBeenCalledOnce()
    expect(refreshWorkspaceFiles).toHaveBeenCalledOnce()
    expect(toast.success).toHaveBeenCalledOnce()
    expect(setStatusRefreshing.mock.calls).toEqual([[true], [false]])
    await evaluate<() => Promise<void>>(refresh, { ...bindings, manifestLoading: true })()
    await evaluate<() => Promise<void>>(refresh, { ...bindings, statusRefreshingRef: { current: true } })()
    expect(reload).toHaveBeenCalledOnce()
    const header = readFileSync(file, "utf8").split('{!showPrdPanel && <div className="ml-auto')[1].split("{threadId ?")[0]
    expect(header).toContain('variant={id === "artifacts" ? "outline" : "link"}')
    expect(header).toContain('aria-expanded={expanded}')
    expect(header).toContain("actions={compactHeader ? draftActions : undefined}")
    expect(header).not.toContain('aria-label="刷新状态"')
    expect(header).toContain("onRefresh={handleRefreshStatus}")
  })

  it("queues a single PRD generation even when repeatedly clicked during skill lookup", async () => {
    const file = root + "requirement/RequirementConversationView.tsx"
    const queue = expression(file, "queuePrdGeneration")
    const queuedMessages: Array<{ skillName: string }> = []
    const addQueuedMessage = vi.fn((message: { skillName: string }) => queuedMessages.push(message))
    const resolveRequirementWorkbenchSlashSkill = vi.fn(async () => ({ name: "requirement-to-prd" }))
    const bindings = {
      threadId: "thread-1", conversationLoading: false,
      threadActions: { addQueuedMessage, setQueueAutoDrainSuppressed: vi.fn() },
      getThreadState: () => ({ queuedMessages, scheduledTaskLoading: false }),
      getStreamData: () => ({ isLoading: false }),
      prdGenerationPendingRef: { current: false },
      currentThreadIdRef: { current: "thread-1" },
      resolveRequirementWorkbenchSlashSkill,
      formatRequirementWorkbenchSlashSkill: () => "skill"
    }
    const run = evaluate<() => Promise<void>>(queue, bindings)
    await Promise.all([run(), run()])
    await run()
    expect(addQueuedMessage).toHaveBeenCalledOnce()
    expect(resolveRequirementWorkbenchSlashSkill).toHaveBeenCalledOnce()
  })

  it("replaces the publish action with the requirement detail link after publication", () => {
    const file = root + "requirement/RequirementConversationView.tsx"
    const completion = readFileSync(file, "utf8")
    expect(completion).toContain('status === "generated" || status === "published"')
    const component = readFileSync(file, "utf8")
    expect(component).toContain('if (!conversationLoading && prdGenerationCompleted)')
    expect(component).toContain('draftActions.push(requirementSpacePublished ? {')
    expect(component).toContain('requirementSpaceManifest?.prd.prDetailUrl?.trim()')
    expect(component).toContain('window.electron.openExternal(url)')
    expect(component).toContain('查看需求详情')
    expect(component).toContain("onSelect: handlePublishToRequirementSpace")
    expect(component).toContain("onSelect: startRequirementDevelopment")
    expect(component).toContain("onSelect: startDraftRequirementDesign")
    expect(component).toContain('label: hasDevelopmentSession ? "继续开发" : "去开发"')
    expect(component).toContain('label: hasDraftDesignSession ? "继续设计" : "去设计"')
  })

  it("shows reset actions only for associated sessions that actually exist", async () => {
    const file = root + "requirement/DraftRequirementMoreActions.tsx"
    const requirement = { id: "req-1", developmentThreadIds: ["dev-1"],
      prdManifest: normalizeRequirementSpaceManifest({ prd: { status: "generated" } }) }
    const list = vi.fn(async () => [{ id: "design-1" }])
    const get = vi.fn(async (id: string) => id === "dev-1" ? { thread_id: id } : null)
    const bindings = {
      listAllRequirementDesignEntries: () => [{ htmlId: "design-1" }],
      findRequirementDevelopmentThreads: () => [],
      findRequirementDevelopmentAssociation: () => null,
      useAppStore: { getState: () => ({ threads: [] }) },
      window: { api: { design: { sessions: { list } }, threads: { get } } }
    }
    const check = evaluate<(requirement: unknown, manifest: unknown) => Promise<unknown>>(expression(file, "getResetAvailability"), bindings)
    expect(await check(requirement, null)).toEqual({ design: true, development: true })
    list.mockResolvedValueOnce([{ id: "unrelated" }])
    get.mockResolvedValueOnce(null)
    expect(await check(requirement, null)).toEqual({ design: false, development: false })
    expect(get.mock.calls).toEqual([["dev-1"], ["dev-1"]])
    const header = readFileSync(root + "requirement/RequirementConversationView.tsx", "utf8")
    expect(header).not.toContain('title="刷新状态" aria-label="刷新状态"')
    expect(header).not.toContain('aria-live="polite">{productStatus}')
    expect(header).toContain("onRefresh={handleRefreshStatus} onResetDevelopment={resetRequirementDevelopment} onResetDesign={clearPrototypeDesign}")
    expect(readFileSync(file, "utf8")).toContain('aria-label="更多操作"')
  })

  it("hands off a draft using only its current workspace path, without a PRD file or prototype lookup", () => {
    const file = root + "requirement/RequirementConversationView.tsx"
    const requirement = { id: "req-1", creationEntry: "draft", title: "草稿", requirementPath: "/original", prdManifest: { functions: [] } }
    const threadWorkspacePath = "/current/draft-req-1"
    const openRequirementDesign = vi.fn()
    const writeRequirementDevelopmentIntent = vi.fn()
    const bindings = {
      requirement, threadWorkspacePath, threadHeaderTitle: "需求标题", threadId: "thread-1",
      listAllRequirementDesignEntries: () => [], openRequirementDesign,
      getSelectedRequirementSystem: () => undefined,
      requirementSpaceManifest: null, useCallback: (fn: unknown) => fn,
      window: { sessionStorage: { setItem: vi.fn() } },
      resolveRequirementDevelopmentFiles: vi.fn(() => { throw new Error("must not resolve files") }),
      writeRequirementDevelopmentIntent, setShowHarnessBoardView: vi.fn(),
      useAppStore: { getState: () => ({ threads: [] }) },
      findRequirementDevelopmentThreads: () => [],
      resolveRequirementDevelopmentThreadId: () => null,
      continueRequirementDevelopment: vi.fn()
    }
    evaluate<() => void>(expression(file, "startDraftRequirementDesign"), bindings)()
    expect(openRequirementDesign).toHaveBeenCalledWith(expect.objectContaining({
      workspacePath: threadWorkspacePath, requirementFilePath: "", noSyncToRequirement: true,
      prompt: expect.stringContaining(threadWorkspacePath)
    }))
    evaluate<() => void>(expression(file, "startRequirementDevelopment"), bindings)()
    expect(writeRequirementDevelopmentIntent).toHaveBeenCalledWith(expect.objectContaining({
      requirementFilePath: "", prototypeFilePaths: [], resolveDesignPrototypes: false,
      prompt: expect.stringContaining(threadWorkspacePath)
    }))
    expect(bindings.resolveRequirementDevelopmentFiles).not.toHaveBeenCalled()
  })

  it("preserves original PRD file/prototype context and the details panel reopen action", () => {
    const file = root + "requirement/RequirementConversationView.tsx"
    const requirement = { id: "req-1", creationEntry: "local", title: "已有PRD", requirementPath: "/req", prdManifest: { functions: [] } }
    const files = { requirementFilePath: "/req/prd/prd.md", prototypeFilePaths: ["/req/prototype.html"] }
    const buildRequirementDevelopmentPrompt = vi.fn(() => "原来的完整文件提示")
    const writeRequirementDevelopmentIntent = vi.fn()
    const bindings = {
      requirement, requirementSpaceManifest: null, threadWorkspacePath: "/req",
      useCallback: (fn: unknown) => fn, useAppStore: { getState: () => ({ threads: [] }) },
      findRequirementDevelopmentThreads: () => [], resolveRequirementDevelopmentThreadId: () => null,
      continueRequirementDevelopment: vi.fn(), resolveRequirementDevelopmentFiles: () => files,
      buildRequirementDevelopmentPrompt, writeRequirementDevelopmentIntent, setShowHarnessBoardView: vi.fn()
    }
    evaluate<() => void>(expression(file, "startRequirementDevelopment"), bindings)()
    expect(buildRequirementDevelopmentPrompt).toHaveBeenCalledExactlyOnceWith({ title: "已有PRD", ...files })
    expect(writeRequirementDevelopmentIntent).toHaveBeenCalledWith(expect.objectContaining({ ...files, prompt: "原来的完整文件提示" }))
    const content = readFileSync(file, "utf8")
    expect(content).toContain('showPrdPanel && rightPanelCollapsed')
    expect(content).toContain('aria-label="展开右侧面板"')
    expect(content).toContain("prompt: buildFullPrdDesignPrompt(relativePrdFile)")
  })

  it("opens the existing development session from the draft header instead of creating a new one", () => {
    const file = root + "requirement/RequirementConversationView.tsx"
    const requirement = { id: "req-1", title: "草稿", creationEntry: "draft", developmentThreadIds: ["dev-1"] }
    const writeRequirementDevelopmentIntent = vi.fn()
    const setShowHarnessBoardView = vi.fn()
    const bindings = {
      requirement, writeRequirementDevelopmentIntent, setShowHarnessBoardView,
      requirementSpaceManifest: null, threadWorkspacePath: "/test",
      useCallback: (fn: unknown) => fn,
      window: { sessionStorage: { setItem: vi.fn() } },
      useAppStore: { getState: () => ({ threads: [] }) },
      findRequirementDevelopmentThreads: () => [],
      resolveRequirementDevelopmentThreadId: () => "dev-1"
    }
    const continueRequirementDevelopment = evaluate<(id: string) => void>(expression(file, "continueRequirementDevelopment"), bindings)
    evaluate<() => void>(expression(file, "startRequirementDevelopment"), { ...bindings, continueRequirementDevelopment })()
    expect(writeRequirementDevelopmentIntent).toHaveBeenCalledExactlyOnceWith({
      action: "open-session", threadId: "dev-1", requirementTitle: "草稿"
    })
    expect(setShowHarnessBoardView).toHaveBeenCalledExactlyOnceWith(true)
  })

  it("also resets development metadata for associated threads outside the loaded sidebar window", async () => {
    const file = root + "requirement/RequirementConversationView.tsx"
    const patchThreadMetadata = vi.fn(async () => {})
    const requirement = { id: "req-1", developmentThreadIds: ["indexed"], system: "系统" }
    const onRequirementUpdated = vi.fn()
    const bindings = {
      requirement, patchThreadMetadata, onRequirementUpdated,
      useCallback: (fn: unknown) => fn, useAppStore: { getState: () => ({ threads: [] }) },
      getRequirementDevelopmentMetadata: () => null, fromPersistedRequirement: (item: unknown) => item,
      window: { api: { requirements: { resetDevelopment: async () => ({ success: true, requirement, threadIds: ["unloaded"] }) } } },
      findRequirementDevelopmentAssociation: () => ({ threadId: "stored" }),
      isMissingRequirementThreadError: () => false
    }
    await evaluate<() => Promise<void>>(expression(file, "resetRequirementDevelopment"), bindings)()
    expect(patchThreadMetadata).toHaveBeenCalledTimes(3)
    for (const id of ["indexed", "unloaded", "stored"]) {
      expect(patchThreadMetadata).toHaveBeenCalledWith(id, { remove: ["requirementDevelopment"] })
    }
  })

  it("keeps product navigation visibility scoped to product tabs", () => {
    const predicate = expression(root + "requirement/ProductModeView.tsx", "showProductNavigation")
    const visible = (activeModeTab: string, productNavigationVisible: boolean, sidebarCollapsed = false) =>
      evaluate(predicate, { activeModeTab, productNavigationVisible, sidebarCollapsed, resolvedSidebarCollapsed: sidebarCollapsed })
    expect(visible("local", true)).toBe(true)
    expect(visible("space", false)).toBe(true)
    expect(visible("local", true, true)).toBe(false)
    const product = readFileSync(root + "requirement/ProductModeView.tsx", "utf8")
    expect(product).not.toContain("DesignModeEntryView")
    expect(product).not.toContain("DesignTitlebarControls")
  })

  it("keeps the existing guide link in the fixed product sidebar footer", () => {
    const product = readFileSync(root + "requirement/ProductModeNavigation.tsx", "utf8")
    expect(product).toContain("import.meta.env.VITE_REQUIREMENT_GUIDE_URL?.trim()")
    expect(product).toContain("window.electron.openExternal(REQUIREMENT_GUIDE_URL)")
    expect(product.indexOf("操作指引与案例")).toBeGreaterThan(product.indexOf("</TooltipProvider>"))
  })

  it("keeps the design guide link in the fixed design sidebar footer", () => {
    const design = readFileSync(root + "design/DesignSidebar.tsx", "utf8")
    const scrollerStart = design.indexOf("ref={scroller}")
    const guideStart = design.indexOf("{DESIGN_GUIDE_URL &&")
    expect(design).toContain("import.meta.env.VITE_DESIGN_GUIDE_URL?.trim()")
    expect(design).toContain("window.electron.openExternal(DESIGN_GUIDE_URL)")
    expect(design).toContain("设计模式操作手册")
    expect(scrollerStart).toBeGreaterThanOrEqual(0)
    expect(guideStart).toBeGreaterThan(scrollerStart)
    expect(guideStart).toBeLessThan(design.indexOf("</aside>", guideStart))
  })

  it("keeps mode switching in the sidebar rather than the application titlebar", () => {
    expect(readFileSync("src/renderer/src/App.tsx", "utf8")).not.toMatch(/(?:Header)?ModeSelect/)
    for (const file of ["sidebar/ThreadSidebar.tsx", "requirement/ProductModeNavigation.tsx", "design/DesignSidebar.tsx"]) {
      expect(readFileSync(root + file, "utf8")).toContain("<ModeSelect />")
    }
  })

  it("keeps conversation-mode subpages grouped under conversation mode", () => {
    const mode = expression(root + "sidebar/ModeSelect.tsx", "mode")
    for (const mainView of ["thread", "harness", "product", "design"]) {
      expect(evaluate(mode, { mainView })).toBe(mainView)
    }
    for (const mainView of ["dashboard", "market", "design-market", "scheduled", "kanban", "claudecode", "evolution"]) {
      expect(evaluate(mode, { mainView })).toBe("thread")
    }
  })

  it("uses the standard RightPanel route for a mounted draft and leaves other modes unchanged", () => {
    const file = root + "panels/ResourcePanelOverlay.tsx"
    const draft = expression(file, "standardDraftPanelMounted")
    expect(evaluate(draft, { renderedMainView: "product", draftPanelThreadId: "draft", activeThreadId: "draft" })).toBe(true)
    expect(evaluate(draft, { renderedMainView: "thread", draftPanelThreadId: "draft", activeThreadId: "draft" })).toBe(false)
    expect(evaluate(draft, { renderedMainView: "product", draftPanelThreadId: "draft", activeThreadId: "other" })).toBe(false)
    const standard = expression(file, "standardRightPanelMounted")
    const base = { standardDraftPanelMounted: false, renderedMainView: "thread", isAgentFocusActive: false,
      rightPanelCollapsed: false, renderedPanelThreadId: "ordinary" }
    expect(evaluate(standard, base)).toBe(true)
    expect(evaluate(standard, { ...base, rightPanelCollapsed: true })).toBe(false)
    expect(evaluate(standard, { ...base, renderedMainView: "product" })).toBe(false)
    expect(evaluate(standard, { ...base, standardDraftPanelMounted: true, renderedMainView: "product", rightPanelCollapsed: true })).toBe(true)
    const source = readFileSync(file, "utf8")
    expect(source).not.toContain("resourceDockOwner")
    expect(source).not.toContain("draftPanelLayout")
    expect(source).not.toContain("createPortal")
    const conversation = readFileSync(root + "requirement/RequirementConversationView.tsx", "utf8")
    expect(conversation).toContain("if (draftResourceVisible) closeDraftArtifacts()")
    const app = readFileSync("src/renderer/src/App.tsx", "utf8")
    expect(app).toContain("threadId={draftPanelThreadId} moduleMode={panelModule} hideTabs")
    expect(app).toContain("onDraftThreadChange={setProductDraftThreadId}")
    const panel = readFileSync(root + "panels/RightPanel.tsx", "utf8")
    expect(panel).toContain('const workPanelVisible = moduleMode === "work" && !hideTabs')
  })

  it("keeps ordinary HTML optional and preserves the original restricted surface behavior", () => {
    const conversation = readFileSync(root + "requirement/RequirementConversationView.tsx", "utf8")
    expect(conversation).toContain("if (!draftArtifactsOpen && threadId) closeDraftResourcePanel(threadId)")
    const overlay = readFileSync(root + "panels/ResourcePanelOverlay.tsx", "utf8")
    expect(overlay).toContain("isAgentFocusActive || btwTabsVisible || route.showCustomizeView")
    expect(overlay).not.toContain("sideBrowserRequest")
    expect(overlay).toContain("if (overlayThreadId) invalidateOpenResourcePreviewIntent(overlayThreadId)")
    const panel = readFileSync(root + "panels/RightPanel.tsx", "utf8")
    expect(panel).toContain("if (isPreviewTree) return openPreviewFile(path)")
    expect(panel).toContain("onInitialUrlHandled={onBrowserUrlHandled}")
    expect(panel).not.toContain("reloadToken={browserNavigation?.id}")
  })

  it("moves all available draft actions into More when the header is too narrow, without repeated state updates", () => {
    const file = root + "requirement/RequirementConversationView.tsx"
    const width = evaluate<number>(expression(file, "requiredHeaderWidth"), {
      draftActions: ["查看产物", "发布到需求空间 3.0", "去开发", "去设计"].map(label => ({ label }))
    })
    const code = readFileSync(file, "utf8")
    const effect = code.match(/useLayoutEffect\(\(\) => \{\n    if \(!?showPrdPanel[\s\S]*?\n  \}, \[showPrdPanel, requiredHeaderWidth\]\)/)
    // The actual width observer sets state only when crossing the threshold.
    expect(effect).toBeDefined()
    const body = code.match(/useLayoutEffect\(\(\) => \{\n    if \(showPrdPanel \|\| !headerRef.current\) return([\s\S]*?)\n  \}, \[showPrdPanel, requiredHeaderWidth\]\)/)
    expect(body).toBeDefined()
    const header = { clientWidth: width + 20 }
    const setCompactHeader = vi.fn()
    const disconnect = vi.fn()
    let resize: () => void = () => undefined
    const cleanup = evaluate<() => (() => void)>('() => { if (showPrdPanel || !headerRef.current) return' + body![1] + '}', {
      showPrdPanel: false, headerRef: { current: header }, requiredHeaderWidth: width, setCompactHeader,
      ResizeObserver: class { constructor(fn: () => void) { resize = fn } observe() {} disconnect() { disconnect() } }
    })()
    header.clientWidth = width - 10; resize()
    header.clientWidth = width - 30; resize()
    header.clientWidth = width + 10; resize()
    expect(setCompactHeader.mock.calls).toEqual([[false], [true], [false]])
    cleanup()
    expect(disconnect).toHaveBeenCalledOnce()
    expect(code).toContain("!compactHeader && draftActions.map")
    expect(code).toContain("actions={compactHeader ? draftActions : undefined}")
    const moreActions = readFileSync(root + "requirement/DraftRequirementMoreActions.tsx", "utf8")
    expect(moreActions).toContain("actions.map")
    expect(moreActions).toContain("onSelect={onSelect}")
  })

  it("checks the current demand group only for draft generation and local PRD publication", () => {
    const file = root + "requirement/RequirementConversationView.tsx"
    const reviewFile = root + "requirement/RequirementGroupReview.tsx"
    const getRequirementZhaohuGroup = vi.fn((_requirementId: string) => null as unknown)
    const setOpen = vi.fn()
    const canProceed = evaluate<() => boolean>(expression(reviewFile, "canProceed"), {
      group: null, requirementId: "req-1", getRequirementZhaohuGroup, setOpen
    })
    const generatePrd = vi.fn()
    const handlePublishToRequirementSpace = vi.fn()
    const generate = evaluate<() => void>(expression(file, "handleGeneratePrdClick"), { REQUIREMENT_GROUP_ENABLED: true, groupReviewRef: { current: { canProceed } }, generatePrd })
    const publish = (localPrd: boolean) => evaluate<() => void>(expression(file, "handleLocalPrdPublishClick"), {
      REQUIREMENT_GROUP_ENABLED: true, localPrd, groupReviewRef: { current: { canProceed } }, handlePublishToRequirementSpace
    })()
    generate()
    publish(true)
    expect(getRequirementZhaohuGroup.mock.calls).toEqual([["req-1"], ["req-1"]])
    expect(setOpen.mock.calls).toEqual([[true], [true]])
    expect(generatePrd).not.toHaveBeenCalled()
    expect(handlePublishToRequirementSpace).not.toHaveBeenCalled()
    setOpen.mockClear()
    publish(false)
    expect(handlePublishToRequirementSpace).toHaveBeenCalledTimes(1)
    expect(getRequirementZhaohuGroup).toHaveBeenCalledTimes(2)
    getRequirementZhaohuGroup.mockReturnValue({ botId: "bot-1", bindingId: "group-1" })
    generate()
    publish(true)
    expect(generatePrd).toHaveBeenCalledOnce()
    expect(handlePublishToRequirementSpace).toHaveBeenCalledTimes(2)
    expect(setOpen).not.toHaveBeenCalled()
    const localPrd = expression(file, "localPrd")
    expect(evaluate(localPrd, { showPrdPanel: true, requirement: { origin: "local" } })).toBe(true)
    expect(evaluate(localPrd, { showPrdPanel: true, requirement: { origin: "space" } })).toBe(false)
    expect(evaluate(localPrd, { showPrdPanel: true, requirement: { origin: "local", readOnly: true } })).toBe(false)
    expect(evaluate(localPrd, { showPrdPanel: false, requirement: { origin: "local" } })).toBe(false)
    const view = readFileSync(file, "utf8")
    expect(view).toContain("onSelect: handleGeneratePrdClick")
    expect(view).toContain("onPublishToRequirementSpace={handleLocalPrdPublishClick}")
    expect(view).toContain("<RequirementGroupReview ref={groupReviewRef} requirement={requirement} publish")
    expect(view).toContain("onContinue={handlePublishToRequirementSpace}")
    expect(view).toContain("onContinue={generatePrd}")
    expect(view).not.toContain("useRequirementGroupReview(")
    expect(view).toContain("onSelect: handlePublishToRequirementSpace")
    const dialog = readFileSync(reviewFile, "utf8")
    expect(dialog).toContain("好的，确认拉群")
    expect(dialog).toContain("不，继续生成PRD")
    expect(dialog).toContain("不，继续发布")
  })

  it("bypasses group review entirely while product group creation is disabled", () => {
    const file = root + "requirement/RequirementConversationView.tsx"
    const reviewFile = root + "requirement/RequirementGroupReview.tsx"
    const REQUIREMENT_GROUP_ENABLED = evaluate(expression(reviewFile, "REQUIREMENT_GROUP_ENABLED"), {})
    expect(REQUIREMENT_GROUP_ENABLED).toBe(false)
    const canProceed = vi.fn(() => false)
    const generatePrd = vi.fn()
    const handlePublishToRequirementSpace = vi.fn()
    const bindings = { REQUIREMENT_GROUP_ENABLED, groupReviewRef: { current: { canProceed } }, generatePrd, handlePublishToRequirementSpace }
    evaluate<() => void>(expression(file, "handleGeneratePrdClick"), bindings)()
    evaluate<() => void>(expression(file, "handleLocalPrdPublishClick"), { ...bindings, localPrd: true })()
    expect(generatePrd).toHaveBeenCalledOnce()
    expect(handlePublishToRequirementSpace).toHaveBeenCalledOnce()
    expect(canProceed).not.toHaveBeenCalled()
    const review = readFileSync(reviewFile, "utf8")
    expect(review).toContain("if (REQUIREMENT_GROUP_ENABLED) return <EnabledRequirementGroupReview")
    expect(review).toContain("正在火速开发，敬请期待")
    expect(review).toContain('label: "一键拉群", disabled: true')
    expect(readFileSync(root + "requirement/DraftRequirementMoreActions.tsx", "utf8")).toContain('<RequirementGroupHint side="left"><DropdownMenuItem disabled>')
  })

  it("omits the PRD details panel for draft requirements only", () => {
    expect(evaluate(prdPanel, { requirement: { creationEntry: "draft" } })).toBe(false)
    expect(evaluate(prdPanel, { requirement: { creationEntry: "local" } })).toBe(true)
    expect(evaluate(prdPanel, { requirement: {} })).toBe(true)
  })

  it("shows the artifact entry for any workspace file, not an empty directory; the draft panel opens only on request", () => {
    const filePredicate = expression(root + "requirement/RequirementConversationView.tsx", "hasArtifacts")
    const panelPredicate = expression(root + "requirement/RequirementConversationView.tsx", "showDraftArtifacts")
    expect(evaluate(filePredicate, { workspaceFiles: [{ path: "/prd", is_dir: true }] })).toBe(false)
    expect(evaluate(filePredicate, { workspaceFiles: [{ path: "/prd/draft.md", is_dir: false }] })).toBe(true)
    expect(evaluate(filePredicate, { workspaceFiles: [{ path: "/prototype.html" }] })).toBe(true)
    expect(evaluate(panelPredicate, { showPrdPanel: false, draftArtifactsOpen: false })).toBe(false)
    expect(evaluate(panelPredicate, { showPrdPanel: false, draftArtifactsOpen: true })).toBe(true)
    expect(evaluate(panelPredicate, { showPrdPanel: true, draftArtifactsOpen: true })).toBe(false)
    const component = readFileSync(root + "requirement/RequirementConversationView.tsx", "utf8")
    expect(component).toContain("useState(false)\n  const hasArtifacts")
    expect(component).toContain("<FilesContent threadId={threadId} visible onFileSelect={openWorkspaceFilePreview}")
  })

  it("defaults every artifact folder to expanded, preserving manual collapses and other file trees", () => {
    const predicate = expression(root + "panels/RightPanel.tsx", "isFileTreePathExpanded")
    const expanded = evaluate<(paths: ReadonlySet<string>, path: string, defaults: boolean) => boolean>(predicate, {})
    expect(expanded(new Set(), "/prd", true)).toBe(true)
    expect(expanded(new Set(["/prd"]), "/prd", true)).toBe(false)
    expect(expanded(new Set(["/prd"]), "/new", true)).toBe(true)
    expect(expanded(new Set(), "/prd", false)).toBe(false)
    expect(expanded(new Set(["/prd"]), "/prd", false)).toBe(true)
    expect(readFileSync(root + "requirement/RequirementConversationView.tsx", "utf8")).toContain("onFileSelect={openWorkspaceFilePreview} defaultExpandAll")
  })

  it("flattens both draft and PRD conversations with a shared row and pagination", () => {
    const product = readFileSync(root + "requirement/ProductModeNavigation.tsx", "utf8")
    expect(product).toContain('label: "创建草稿需求"')
    expect(product).toContain('id: "draft", label: "草稿创建", ids: draftThreads')
    expect(product).toContain('id: "prd", label: "PRD 创建", ids: prdThreads')
    expect(product).toContain("window.items.map(renderConversation)")
    expect(product).not.toContain("prdRequirements")
    const start = product.indexOf("() => {", product.indexOf("const { draftThreads, prdThreads"))
    const projection = product.slice(start, product.indexOf(", [requirements])", start))
    expect(product).not.toContain('id: "published", label: "已发布3.0需求"')
    const initial = normalizeRequirementSpaceManifest({})
    const requirements = [
      { id: "draft", creationEntry: "draft", ids: ["draft-1"], prdManifest: initial },
      { id: "prd", creationEntry: "local", ids: ["prd-1", "prd-2"], prdManifest: initial },
      { id: "legacy", ids: ["legacy-1"], prdManifest: initial },
      { id: "empty", ids: [], prdManifest: initial },
      { id: "published", creationEntry: "local", ids: ["published-1"], prdManifest: normalizeRequirementSpaceManifest({ prd: { status: "published" } }) }
    ]
    const project = () => evaluate<() => { draftThreads: string[]; prdThreads: string[]; requirementByThreadId: Map<string, typeof requirements[number]> }>(projection, {
      requirements, getRequirementConversationThreadIds: (record: typeof requirements[number]) => record.ids
    })()
    const grouped = project()
    expect(grouped.draftThreads).toEqual(["draft-1"])
    expect(grouped.prdThreads).toEqual(["prd-1", "prd-2", "legacy-1", "published-1"])
    expect(grouped.requirementByThreadId.get("prd-2")?.id).toBe("prd")
    requirements[0].prdManifest = normalizeRequirementSpaceManifest({ prd: { status: "generated" } })
    expect(project().draftThreads).toEqual(["draft-1"])
    expect(project().prdThreads).toEqual(["prd-1", "prd-2", "legacy-1", "published-1"])
    requirements[0].prdManifest = normalizeRequirementSpaceManifest({ prd: { status: "generated", prDetailUrl: "https://example.test/pr/1" } })
    expect(project().draftThreads).toEqual(["draft-1"])
    expect(project().prdThreads).toEqual(["prd-1", "prd-2", "legacy-1", "published-1"])
    expect(project().requirementByThreadId.get("draft-1")?.id).toBe("draft")
  })

  it("toggles the two requirement groups together without hiding their titles", () => {
    const file = root + "requirement/ProductModeNavigation.tsx"
    const toggle = expression(file, "toggleAllRequirements")
    const REQUIREMENT_GROUP_IDS = ["draft", "prd"]
    let collapsed = new Set(["draft"])
    const run = evaluate<() => void>(toggle, { REQUIREMENT_GROUP_IDS, setCollapsed: (update: (current: Set<string>) => Set<string>) => { collapsed = update(collapsed) } })
    run()
    expect([...collapsed].sort()).toEqual(["draft", "prd"])
    run()
    expect([...collapsed]).toEqual([])
    expect(readFileSync(file, "utf8")).not.toContain('collapsed.has("requirements")')
  })

  it("only leaves the initial composer after a user message exists", () => {
    const sent = evaluate<(state: { messages: Array<{ role: string }> }) => boolean>(selectHasUserMessage, {})
    expect(sent({ messages: [] })).toBe(false)
    expect(sent({ messages: [{ role: "assistant" }] })).toBe(false)
    expect(sent({ messages: [{ role: "user" }] })).toBe(true)
  })

  it("uses the same row and operation hook in both sidebars", () => {
    const product = readFileSync(root + "requirement/ProductModeNavigation.tsx", "utf8")
    const chat = readFileSync(root + "sidebar/ThreadSidebar.tsx", "utf8")
    expect(product).toContain('import { ThreadListItem } from "@/components/sidebar/ThreadSidebar"')
    expect(product).toContain("<ThreadListItem")
    expect(product).toContain("useThreadRowActions({")
    expect(chat).toContain("useThreadRowActions({")
    expect(chat).toContain("{dropdownActions ? (")
    expect(product).toContain("compactActions")
    expect(chat).toContain('aria-label="更多会话操作"')
    expect(chat).toContain("{actions(true)}")
    expect(chat).toContain("{actions(false)}")
    expect(product).toContain("<ChatProjectDialog")
    expect(product).toContain("onProjectEdit={target =>")
    expect(product).toContain("onExport={() => void actions.handleExportThread(thread)}")
    expect(product).not.toContain("onFork={")
    expect(product).not.toContain("onForkFromCheckpoint={")
    expect(readFileSync(root + "chat/ChatContainer.tsx", "utf8")).toContain("isRequirementChat || historyOnly")
    expect(chat).toContain("{controls && <IconPopoverButton icon={pinned")
  })

  it("returns to draft creation only when the currently visible conversation is deleted", () => {
    const code = readFileSync(root + "requirement/RequirementEntryView.tsx", "utf8")
    const start = code.indexOf("  useEffect(() => {\n    if (!sidebarUpdate) return")
    const effect = code.slice(start, code.indexOf("\n  }, [", start) + 4).replace("  useEffect(", "")
    for (const [screen, deletedThreadId, shouldNavigate] of [
      ["conversation", "current", true], ["conversation", "other", false],
      ["history", "current", false], ["init", "initial", true], ["init", "current", false],
      ["conversation", undefined, false]
    ] as const) {
      const selectProductModeTab = vi.fn(), onActiveThreadChange = vi.fn(), onSidebarUpdateConsumed = vi.fn()
      const replaceRequirement = vi.fn(), requirement = { id: "req-1" }
      evaluate<() => void>(effect, {
        sidebarUpdate: { requirement, deletedThreadId }, screen, selectedRequirementThreadId: "current", initThreadId: "initial",
        replaceRequirement, onSidebarUpdateConsumed, onActiveThreadChange, useProductModeController: { getState: () => ({ selectProductModeTab }) }
      })()
      expect(replaceRequirement).toHaveBeenCalledExactlyOnceWith(requirement)
      expect(onSidebarUpdateConsumed).toHaveBeenCalledOnce()
      if (shouldNavigate) {
        expect(selectProductModeTab).toHaveBeenCalledExactlyOnceWith("create")
        expect(onActiveThreadChange).toHaveBeenCalledExactlyOnceWith(null)
      } else expect(selectProductModeTab).not.toHaveBeenCalled()
    }
  })

  it("keeps the requirement index consistent when deleting a conversation and restores it if a busy thread refuses deletion", async () => {
    const req = { id: "req-1", system: "系统" }
    const thread = { thread_id: "thread-1" }
    const updatedReq = { ...req, threadIds: [] }
    for (const fails of [false, true]) {
      const detachThread = vi.fn(async () => ({ success: true, requirement: updatedReq }))
      const attachThread = vi.fn(async () => ({ success: true }))
      const deleteThread = vi.fn(async () => { if (fails) throw new Error("会话运行中") })
      const onRequirementUpdated = vi.fn()
      const remove = evaluate<(value: typeof thread) => Promise<void>>(deleteTarget, {
        requirementByThreadId: new Map([[thread.thread_id, req]]), window: { api: { requirements: { detachThread, attachThread } } },
        useAppStore: { getState: () => ({ deleteThread }) }, fromPersistedRequirement: (item: unknown) => item, onRequirementUpdated
      })
      if (fails) {
        await expect(remove(thread)).rejects.toThrow("会话运行中")
        expect(attachThread).toHaveBeenCalledWith({ reqId: req.id, threadId: thread.thread_id })
        expect(onRequirementUpdated).not.toHaveBeenCalled()
      } else {
        await remove(thread)
        expect(attachThread).not.toHaveBeenCalled()
        expect(onRequirementUpdated).toHaveBeenCalledWith(updatedReq, thread.thread_id)
      }
      expect(deleteThread).toHaveBeenCalledWith(thread.thread_id, { requireIdle: true })
    }
  })

  it("only remembers the parent at directory selection, creates and binds the child once on send, and preserves the composer", async () => {
    const requirement = { id: "req-1", requirementPath: "/test/requirements/draft-req-1" }
    const draft = { draftInput: "我的第一条需求", workspacePath: null as string | null }
    const setWorkspacePath = vi.fn((path: string) => { draft.workspacePath = path })
    const createRequirementWithSkills = vi.fn(async () => ({ requirement }))
    const setDraftWorkDir = vi.fn()
    const select = evaluate<(workDir: string) => Promise<void>>(workspaceSelected, { setDraftWorkDir })
    await select("/test")
    expect(setDraftWorkDir).toHaveBeenCalledWith("/test")
    expect(createRequirementWithSkills).not.toHaveBeenCalled()
    expect(draft.workspacePath).toBeNull()
    const ownedDraft = { id: "thread-1", cancelled: false, attached: false, preparing: false }
    const bind = vi.fn(async () => requirement.requirementPath)
    const attach = vi.fn(async () => ({ success: true, requirement }))
    const addCustomSystem = vi.fn(() => ({ id: "unassigned", name: "未分类需求" }))
    const prepare = evaluate<() => Promise<string>>(prepareWorkspace, {
      useRequirementStore: { getState: () => ({ systemList: [{ id: "sys", name: "示例研发团队" }], selectedSystemId: "sys", addCustomSystem }) },
      createRequirementWithSkills, fromPersistedRequirement: (x: unknown) => x,
      deleteThread: vi.fn(),
      window: { api: { workspace: { set: bind }, requirements: { attachThread: attach }, threads: { get: async () => ({ thread_id: "thread-1" }) } } },
      useAppStore: { getState: () => ({ addThreadSummary: vi.fn() }) },
      threadContext: { getThreadState: () => draft, getThreadActions: (id: string) => { expect(id).toBe("thread-1"); return { setWorkspacePath } } },
      draftWorkDir: "/test", setDraftWorkspacePreparing: vi.fn(), initThreadId: "thread-1", initThreadRef: { current: ownedDraft }, replaceRequirement: vi.fn(), setSelectedRequirement: vi.fn(), setSelectedRequirementThreadId: vi.fn(), setAutoGeneratePrd: vi.fn()
    })
    expect(await prepare()).toBe(requirement.requirementPath)
    expect(await prepare()).toBe(requirement.requirementPath)
    expect(createRequirementWithSkills).toHaveBeenCalledOnce()
    expect(createRequirementWithSkills).toHaveBeenCalledWith(expect.objectContaining({ workDir: "/test", creationEntry: "draft", systemId: "unassigned" }), { draftSkillPrepared: true })
    expect(addCustomSystem).toHaveBeenCalledExactlyOnceWith("未分类需求")
    expect(bind).toHaveBeenCalledExactlyOnceWith("thread-1", requirement.requirementPath)
    expect(attach).toHaveBeenCalledOnce()
    expect(setWorkspacePath).toHaveBeenCalledOnce()
    expect(ownedDraft.attached).toBe(true)
    expect(draft).toEqual({ draftInput: "我的第一条需求", workspacePath: requirement.requirementPath })
    expect(readFileSync(root + "requirement/RequirementEntryView.tsx", "utf8")).toContain("window.api.requirements.getWorkDir()")
  })
})
