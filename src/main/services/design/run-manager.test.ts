import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import {
  createDesignState,
  detectAllowGuideContentRequest,
  detectGuideDesignRequest,
  firstDesignRunKind,
  normalizeDesignSkillReference,
  shouldUseReadOnlyAnswer,
  type DesignBrief,
  type DesignRunEvent,
  type DesignRunRequest,
  type DesignSessionChange,
  type DesignSessionSnapshot
} from "../../../shared/managed-design-session"
import { DesignSessionStore } from "./session-store"
import { DesignRunManager, type DesignRunDependencies } from "./run-manager"
import type { DesignModeTelemetry } from "./design-mode-telemetry"
import { inspectDesignDocument, type DesignDraftPreview } from "../../../shared/design-progressive"
import { readTweakDeclaration, materializeTweaks } from "../../../shared/design-tweaks"

const databases: NativeSqliteAdapter[] = []
beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  for (const db of databases.splice(0)) db.close()
})

function harness(options: Partial<DesignRunDependencies> = {}) {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  databases.push(db)
  const store = new DesignSessionStore(db)
  const changes: DesignSessionChange[] = []
  const emitters = new Map<string, (event: DesignRunEvent) => void>()
  const finishes = new Map<string, () => void>()
  const execute = vi.fn(
    (request: DesignRunRequest, _runId: string, emit: (event: DesignRunEvent) => void) => {
      emitters.set(request.requestId, emit)
      return new Promise<void>((resolve) => finishes.set(request.requestId, resolve))
    }
  )
  const deps: DesignRunDependencies = {
    execute,
    abort: vi.fn(),
    finalize: (event) => ({ ...event, artifactPath: "/design/result.html" }),
    publish: (change) => changes.push(change),
    ...options
  }
  const manager = new DesignRunManager(store, deps)
  function create(id = "ds_a") {
    const state = createDesignState()
    state.messages.push({ role: "user", content: "创建一个页面" })
    return manager.create({
      id,
      meta: { id, title: "设计", createdAt: 1, updatedAt: 1 },
      state,
      workspacePath: "/workspace"
    })
  }
  async function start(
    id = "ds_a",
    requestId = "request-a",
    kind: DesignRunRequest["kind"] = "agent"
  ) {
    manager.start({ requestId, designSessionId: id, kind, prompt: "生成页面" })
    await Promise.resolve()
    return emitters.get(requestId)!
  }
  return { db, store, manager, deps, create, start, execute, changes, emitters, finishes }
}

describe("background design conversations", () => {
  const pendingBrief: DesignBrief = {
    id: "brief",
    revision: 0,
    status: "pending",
    prompt: "制作一个面板",
    userPrompt: "制作一个面板"
  }

  it.each(["html", "vector"] as const)("shares direct generation triggers for %s", (mode) => {
    const agent = mode === "vector" ? "canvas" : "agent"
    expect(firstDesignRunKind(mode, "制作销售面板")).toBe("questions")
    expect(firstDesignRunKind(mode, "请参考链接页面，直接生成可编辑设计。")).toBe(agent)
    expect(firstDesignRunKind(mode, "跳过澄清")).toBe(agent)
    expect(firstDesignRunKind(mode, "还原截图", { image: true })).toBe("questions")
    expect(firstDesignRunKind(mode, "直接生成截图页面", { image: true })).toBe(
      mode === "vector" ? "canvas" : "image"
    )
    expect(firstDesignRunKind(mode, "页面现在是什么颜色？", { hasExistingDesign: false })).toBe("questions")
    expect(firstDesignRunKind(mode, "直接生成", { briefPending: true, hasExistingDesign: true })).toBe("questions")
  })

  it("routes read-only answers only for a non-blank, non-pending artifact", () => {
    const question = "页面现在是什么颜色？"
    const pending = { id: "brief", revision: 0, prompt: "", userPrompt: "", status: "pending" as const }
    const confirmed = { id: "brief", revision: 1, prompt: "", userPrompt: "", status: "confirmed" as const }
    expect(shouldUseReadOnlyAnswer(question, { html: "", draftPreview: null, canvas: undefined, brief: undefined })).toBe(false)
    expect(shouldUseReadOnlyAnswer(question, { html: "", draftPreview: null, canvas: { source: "blank", revision: 0 }, brief: confirmed })).toBe(false)
    expect(shouldUseReadOnlyAnswer(question, { html: "", draftPreview: null, canvas: { source: "blank", revision: 1 }, brief: confirmed })).toBe(true)
    expect(shouldUseReadOnlyAnswer(question, { html: "<html></html>", draftPreview: null, canvas: undefined, brief: pending })).toBe(false)
    expect(shouldUseReadOnlyAnswer(question, { html: "<html></html>", draftPreview: null, canvas: undefined, brief: confirmed })).toBe(true)
  })

  it("completes a read-only answer without finalizing or mutating the artifact", async () => {
    const finalize = vi.fn((event: DesignRunEvent) => event)
    const h = harness({ finalize })
    h.create()
    h.manager.patch("ds_a", {
      html: "<p>current</p>",
      artifactPath: "/workspace/index.html",
      artifactRevision: 4,
      appliedPatch: { id: "p4", revision: 4, mode: "live", targetIds: ["title"], summary: "更新标题" }
    })
    const beforeRevision = h.manager.get("ds_a").state.artifactRevision
    const emit = await h.start("ds_a", "answer", "answer")
    emit({ type: "token", token: "只读回答" })
    emit({ type: "done", answer: "只读回答" })
    await vi.advanceTimersByTimeAsync(100)
    const state = h.manager.get("ds_a").state
    expect(finalize).not.toHaveBeenCalled()
    expect(state.html).toBe("<p>current</p>")
    expect(state.artifactRevision).toBe(beforeRevision)
    expect(state.lastCompletedRunId).toBeTruthy()
    expect(state.messages.at(-1)?.content).toBe("只读回答")
  })

  it("persists bounded read-only turns and injects them into the next edit", async () => {
    const h = harness()
    h.create()
    h.manager.patch("ds_a", { html: "<p>current</p>", artifactRevision: 1, artifactPath: "/workspace/index.html" })
    const answer = await h.start("ds_a", "answer-context", "answer")
    answer({ type: "done", answer: "方案 2 是把按钮改成蓝色" })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.manager.get("ds_a").state.readOnlyTurns).toHaveLength(1)
    const edit = await h.start("ds_a", "edit-context", "agent")
    expect(h.execute).toHaveBeenCalledWith(expect.objectContaining({ prompt: expect.stringContaining("方案 2 是把按钮改成蓝色") }), expect.any(String), expect.any(Function), expect.anything())
    edit({ type: "error", error: "stop" })
    await vi.advanceTimersByTimeAsync(100)
  })

  it("records answer-only patch fallbacks in the read-only transcript", async () => {
    const h = harness()
    h.create()
    h.manager.patch("ds_a", { html: "<p>current</p>", artifactRevision: 1, artifactPath: "/workspace/index.html" })
    h.manager.start({
      designSessionId: "ds_a", requestId: "patch-answer", kind: "patch", prompt: "页面说明",
      patch: { artifactRevision: 1, targets: [], variationId: null }
    })
    await Promise.resolve()
    const patchRun = h.emitters.get("patch-answer")!
    patchRun({ type: "done", answer: "当前页面说明", answerOnly: true })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.manager.get("ds_a").state.readOnlyTurns?.at(-1)?.answer).toBe("当前页面说明")
  })

  it("persists and clears a design-bound external user input request", async () => {
    const h = harness()
    h.create()
    await h.start()
    const runId = h.manager.get("ds_a").activeRunId!
    const request = {
      requestId: "input-1",
      threadId: "design-main",
      kind: "design_skill_question" as const,
      questions: [{ header: "范围", id: "scope", question: "选择范围", options: [{ label: "首页", description: "" }] }],
      createdAt: new Date().toISOString(),
      designBinding: { sessionId: "ds_a", runId, windowId: 0 }
    }
    h.manager.recordExternalEvent("ds_a", runId, { type: "user_input_request", userInput: request })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.manager.get("ds_a").state.pendingUserInput?.requestId).toBe("input-1")
    h.manager.recordExternalEvent("ds_a", runId, { type: "user_input_resolved", userInput: request })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.manager.get("ds_a").state.pendingUserInput).toBeNull()
    h.manager.stop("ds_a")
  })

  it("distinguishes a slash-menu template from a skill even after a questionnaire retry", async () => {
    const ref = { name: "销售", path: "/sales/SKILL.md" }
    const templateSkill = normalizeDesignSkillReference({ ...ref, source: "template" })!
    expect(normalizeDesignSkillReference(ref, { ...templateSkill, path: ` ${ref.path} ` })).toEqual(templateSkill)
    expect(firstDesignRunKind("html", "制作报表", { skill: ref })).toBe("agent")
    expect(firstDesignRunKind("html", "制作报表", {
      skill: { ...ref, capabilities: { artifactMode: "group-package", interactiveQuestions: true } },
      executionPlan: { artifactMode: "group-package", stageMinusOneOwner: "host", stageTwoOwner: "host" }
    })).toBe("questions")
    expect(firstDesignRunKind("html", "制作报表", {
      skill: { ...ref, capabilities: { artifactMode: "group-package", interactiveQuestions: true } },
      executionPlan: { artifactMode: "group-package", stageMinusOneOwner: "host", stageMinusOneAnswered: true, stageTwoOwner: "host" }
    })).toBe("agent")
    expect(firstDesignRunKind("html", "制作报表", {
      skill: { ...ref, capabilities: { artifactMode: "auto", interactiveQuestions: "auto" } }
    })).toBe("agent")
    expect(firstDesignRunKind("html", "制作报表", { skill: templateSkill })).toBe("questions")
    expect(firstDesignRunKind("html", "直接生成报表", { skill: templateSkill })).toBe("agent")
    expect(normalizeDesignSkillReference({ ...ref, path: " " })).toBeNull()
    const h = harness()
    h.create()
    h.manager.start({
      designSessionId: "ds_a", requestId: "template", kind: "questions", prompt: pendingBrief.prompt
    }, true, { brief: { ...pendingBrief, templateSkill } })
    await Promise.resolve()
    h.emitters.get("template")!({ type: "error", error: "问答中断" })
    h.finishes.get("template")!()
    await Promise.resolve()
    h.manager.retry("ds_a", "template-retry")
    expect(h.store.get("ds_a")!.state.brief?.templateSkill).toEqual(templateSkill)
    expect(() => h.manager.setOutputMode("ds_a", "vector")).toThrow("页面模板仅支持 HTML")
  })

  it("upgrades only independent guides and preserves legitimate help-center screens", () => {
    expect(detectGuideDesignRequest("请为订单页补充独立操作说明页")).toBe(true)
    expect(detectGuideDesignRequest("请设计一个帮助中心页面")).toBe(false)
    expect(detectAllowGuideContentRequest("请设计一个帮助中心页面")).toBe(true)
    expect(detectAllowGuideContentRequest("请为订单页补充独立操作说明页")).toBe(false)
  })

  it.each(["html", "vector"] as const)(
    "continues a valid empty form in %s and keeps parse errors retryable",
    async (mode) => {
      const continueBrief = vi.fn().mockResolvedValue({})
      const h = harness({ continueBrief })
      h.create()
      h.manager.setOutputMode("ds_a", mode)
      h.manager.patch("ds_a", { selectedDesignSystemId: "system" })
      const request = {
        requestId: "brief",
        designSessionId: "ds_a",
        kind: "questions",
        prompt: pendingBrief.prompt
      } as const
      h.manager.start(request, true, { brief: { ...pendingBrief } })
      await Promise.resolve()
      h.emitters.get("brief")!({ type: "error", error: "问卷解析失败" })
      expect(continueBrief).not.toHaveBeenCalled()
      expect(h.manager.get("ds_a").state.brief?.status).toBe("pending")
      h.finishes.get("brief")!()
      h.manager.retry("ds_a", "retry-brief")
      await Promise.resolve()
      expect(h.store.latestRequest("ds_a")?.kind).toBe("questions")
      h.emitters.get("retry-brief")!({ type: "done", questions: [], validEmptyQuestionnaire: true })
      expect(continueBrief).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "retry-brief:generate",
          expectedBriefId: "brief",
          expectedBriefRevision: 1,
          skip: true
        })
      )
      expect(h.manager.get("ds_a").state.outputMode ?? "html").toBe(mode)
      h.finishes.get("retry-brief")!()
    }
  )

  it("keeps answers through a mode change and a cancelled retry and can skip an active question round", async () => {
    const h = harness()
    h.create()
    const question = { id: "scope", label: "页面范围", type: "text", required: true }
    const request = {
      requestId: "brief",
      designSessionId: "ds_a",
      kind: "questions",
      prompt: pendingBrief.prompt
    } as const
    h.manager.start(request, true, { brief: { ...pendingBrief } })
    await Promise.resolve()
    h.emitters.get("brief")!({ type: "question", question })
    await vi.advanceTimersByTimeAsync(100)
    h.manager.saveBriefAnswer({
      sessionId: "ds_a",
      briefId: "brief",
      questionId: "scope",
      value: "首页"
    })
    h.manager.setOutputMode("ds_a", "vector")
    expect(h.manager.get("ds_a").state.answers).toEqual({ scope: "首页" })
    h.manager.stop("ds_a")
    h.finishes.get("brief")!()
    h.manager.retry("ds_a", "retry-brief")
    await Promise.resolve()
    h.emitters.get("retry-brief")!({ type: "question", question })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.manager.get("ds_a").state.answers).toEqual({ scope: "首页" })
    h.manager.setOutputMode("ds_a", "html")
    const confirmation = {
      sessionId: "ds_a",
      requestId: "generate",
      expectedBriefId: "brief",
      expectedBriefRevision: 3,
      skip: true
    }
    const run = { ...request, requestId: "generate", kind: "agent" } as const
    const first = h.manager.start(run, false, { confirmation })
    expect(h.manager.start(run, false, { confirmation }).activeRunId).toBe(first.activeRunId)
    h.emitters.get("retry-brief")!({ type: "done", questions: [], validEmptyQuestionnaire: true })
    expect(h.manager.get("ds_a").state.generationState).toBe("generating")
    expect(h.store.latestRequest("ds_a")?.kind).toBe("agent")
    h.finishes.get("retry-brief")!()
    await Promise.resolve()
    h.finishes.get("generate")?.()
  })

  it("attaches a complete question round to the current prompt without truncating user tags", () => {
    const h = harness()
    h.create()
    const questions = [
      { id: "direction", type: "direction-cards" as const, label: "方向", options: ["dashboard"], cards: [{ id: "dashboard", label: "数据看板", mood: "", references: [], palette: [], displayFont: "", bodyFont: "" }] },
      { id: "rules", type: "chips" as const, label: "规则", options: ["required", "submit"], multi: true },
      { id: "note", type: "textarea" as const, label: "备注" }
    ]
    h.manager.patch("ds_a", {
      brief: { ...pendingBrief },
      generationState: "questions_ready",
      questions,
      answers: { direction: "dashboard", rules: ["required", "submit"], note: "保留提示" },
      messages: [
        { id: "brief", role: "user", content: "制作一个面板" },
        { id: "prompt", role: "questions-prompt", content: "请补充相关问题 →" }
      ]
    })

    const snapshot = h.manager.start(
      { requestId: "confirm", designSessionId: "ds_a", kind: "agent", prompt: "生成页面" },
      false,
      {
        confirmation: {
          sessionId: "ds_a",
          requestId: "confirm",
          expectedBriefId: "brief",
          expectedBriefRevision: 0,
          skip: false
        }
      }
    )
    const prompt = snapshot.state.messages.find((message) => message.id === "prompt")
    expect(prompt).toMatchObject({
      role: "questions-prompt",
      questionRound: {
        id: "brief",
        skipped: false,
        answers: { direction: "dashboard", rules: ["required", "submit"], note: "保留提示" }
      }
    })
    expect(prompt?.questionRound?.questions).toEqual(questions)
    expect(prompt?.tags).toBeUndefined()
    const reopened = new DesignRunManager(h.store, h.deps).get("ds_a")
    expect(reopened.state.messages.find((message) => message.id === "prompt")?.questionRound).toEqual(
      prompt?.questionRound
    )
  })

  it("converts a replaced streaming questions placeholder into a skipped round", async () => {
    const h = harness()
    h.create()
    h.manager.start(
      { requestId: "questions", designSessionId: "ds_a", kind: "questions", prompt: pendingBrief.prompt },
      true,
      { brief: { ...pendingBrief } }
    )
    await Promise.resolve()
    h.emitters.get("questions")!({
      type: "question",
      question: { id: "scope", type: "text", label: "范围" }
    })
    const snapshot = h.manager.start(
      { requestId: "skip", designSessionId: "ds_a", kind: "agent", prompt: "生成页面" },
      false,
      {
        confirmation: {
          sessionId: "ds_a",
          requestId: "skip",
          expectedBriefId: "brief",
          expectedBriefRevision: 0,
          skip: true
        }
      }
    )
    const skippedPrompt = snapshot.state.messages.find((message) => message.questionRound?.skipped)
    expect(skippedPrompt).toMatchObject({
      role: "questions-prompt",
      isStreaming: false,
      content: "已跳过剩余问题。"
    })
    expect(skippedPrompt?.questionRound?.answers).toEqual({})
  })
  it("persists a rename across later edits and in-flight generation without changing artifact history", async () => {
    const h = harness()
    h.create()
    const emit = await h.start()
    const before = h.manager.get("ds_a")
    const renamed = h.manager.rename({ id: before.id, title: "  我的设计稿  ", expectedTitle: before.meta.title })
    expect(renamed.meta).toMatchObject({ title: "我的设计稿", titleOverride: "我的设计稿" })
    expect(renamed.state.artifactRevision).toBe(before.state.artifactRevision)
    expect(h.changes.at(-1)?.meta.title).toBe("我的设计稿")
    expect(() => h.manager.rename({ id: before.id, title: "过期窗口", expectedTitle: before.meta.title }))
      .toThrow("已变更")
    expect(() => h.manager.rename({ id: before.id, title: " " })).toThrow("设计稿名称")
    emit({ type: "error", error: "结束测试中的生成" })
    h.finishes.get("request-a")?.()
    h.manager.patch(before.id, { messages: [{ role: "user", content: "后来发送的消息" }] })
    const reopened = new DesignRunManager(h.store, h.deps)
    expect(reopened.get(before.id).meta).toMatchObject({ title: "我的设计稿", titleOverride: "我的设计稿" })
  })

  it("projects imported metadata only after the package is committed and retries a failed write", () => {
    const project = vi.fn()
    const h = harness({ project })
    const artifactPackage = { version: "pkg_first", entryPath: "index.html", assetCount: 0, sourceKind: "html" } as const
    const imported = {
      createNew: true, workspacePath: "/workspace", html: "<h1>Hello</h1>",
      artifactPackage, artifactPath: "/workspace/pkg_first/files/index.html",
      artifactMetadata: { artifactId: "ds_a_design-main", createdAt: "", updatedAt: "", artifactPackage },
      sourceInfo: { kind: "import_html" as const, label: "Hello" }, userMessage: "import", assistantMessage: "done"
    }
    project.mockImplementationOnce(() => { throw new Error("disk busy") })
    const group = h.manager.createGroup({ title: "导入" })
    const created = h.manager.commitImportedDesign("ds_a", { ...imported, titleOverride: "项目压缩包",
      groupId: group.id, initialSettings: { memoryEnabled: true } })
    expect(h.changes[0].snapshot).toMatchObject({
      meta: { groupId: group.id }, settings: { memoryEnabled: true, outputStyle: "default" }
    })
    expect(created.meta).toMatchObject({ title: "项目压缩包", titleOverride: "项目压缩包", sourceLabel: "Hello" })
    expect(h.manager.patch("ds_a", { messages: [{ role: "user", content: "继续编辑" }] }).meta.title).toBe("项目压缩包")
    expect(h.store.pendingProjections()).toEqual([{ id: "ds_a", revision: 1 }])
    h.manager.syncArtifacts()
    expect(project.mock.lastCall?.[0].state.artifactMetadata).toEqual(imported.artifactMetadata)
    expect(h.store.pendingProjections()).toEqual([])

    vi.spyOn(h.store, "save").mockImplementationOnce(() => { throw new Error("database busy") })
    expect(() => h.manager.commitImportedDesign("ds_a", {
      ...imported, createNew: false, artifactPackage: { ...artifactPackage, version: "pkg_second" }
    })).toThrow("database busy")
    expect(project).toHaveBeenCalledTimes(2)
    expect(h.manager.get("ds_a").state.artifactPackage).toEqual(artifactPackage)
  })

  it("emits one session and artifact fact for group expansion without an import fact", () => {
    const telemetry = {
      sessionCreated: vi.fn(),
      runStarted: vi.fn(),
      runFinished: vi.fn(),
      importCompleted: vi.fn(),
      artifactCommitted: vi.fn(),
      sessionDeleted: vi.fn()
    } as unknown as DesignModeTelemetry
    const h = harness({ telemetry })
    const artifactPackage = { version: "pkg_group", entryPath: "detail.html", assetCount: 0, sourceKind: "html" } as const
    h.manager.commitImportedDesign("ds_group", {
      createNew: true,
      workspacePath: "/workspace",
      html: "<h1>关联页面</h1>",
      artifactPath: "/workspace/detail.html",
      artifactPackage,
      artifactMetadata: { artifactId: "ds_group_design-main", createdAt: "", updatedAt: "", artifactPackage },
      sourceInfo: { kind: "import_html", label: "关联页面" },
      userMessage: "关联页面",
      assistantMessage: "已创建",
      operation: "group_expansion"
    })
    expect(telemetry.sessionCreated).toHaveBeenCalledOnce()
    expect(telemetry.importCompleted).not.toHaveBeenCalled()
    expect(telemetry.artifactCommitted).toHaveBeenCalledOnce()
    expect(telemetry.artifactCommitted).toHaveBeenCalledWith(expect.objectContaining({ artifactKind: "group_expansion" }))
  })

  it("emits only session creation for a blank canvas", () => {
    const telemetry = {
      sessionCreated: vi.fn(),
      runStarted: vi.fn(),
      runFinished: vi.fn(),
      importCompleted: vi.fn(),
      artifactCommitted: vi.fn(),
      sessionDeleted: vi.fn()
    } as unknown as DesignModeTelemetry
    const h = harness({ telemetry })
    const state = { ...createDesignState(), canvas: { source: "blank" as const, revision: 0 } }
    h.manager.create({
      id: "ds_blank",
      meta: { id: "ds_blank", kind: "canvas", title: "空白画布", createdAt: 1, updatedAt: 1, canvas: { source: "blank", revision: 0 } },
      state,
      workspacePath: "/workspace"
    })
    expect(telemetry.sessionCreated).toHaveBeenCalledWith(expect.objectContaining({ sourceKind: "blank_canvas", sessionKind: "canvas" }))
    expect(telemetry.importCompleted).not.toHaveBeenCalled()
  })

  it("keeps creation attribution and import metadata on a new session", () => {
    const telemetry = {
      sessionCreated: vi.fn(),
      runStarted: vi.fn(),
      runFinished: vi.fn(),
      importCompleted: vi.fn(),
      artifactCommitted: vi.fn(),
      sessionDeleted: vi.fn()
    } as unknown as DesignModeTelemetry
    const h = harness({ telemetry })
    h.manager.create({
      id: "ds_url_import",
      meta: { id: "ds_url_import", kind: "import_url", title: "网页", createdAt: 1, updatedAt: 1 },
      state: { ...createDesignState(), sourceInfo: { kind: "import_url", label: "网页" } },
      workspacePath: "/workspace",
      telemetryContext: {
        entrySurface: "requirement_space",
        requirementId: "req-1",
        requirementAttribution: "requirement_space"
      },
      telemetry: {
        requestId: "url-1",
        jobId: "url-1",
        commandId: "url-1",
        importSource: "url",
        importMode: "new_session"
      }
    })
    expect(telemetry.sessionCreated).toHaveBeenCalledWith(expect.objectContaining({
      entrySurface: "requirement_space",
      requirementId: "req-1",
      requirementAttribution: "requirement_space"
    }))
    expect(telemetry.importCompleted).toHaveBeenCalledWith(expect.objectContaining({
      importMode: "new_session",
      importSource: "url",
      jobId: "url-1"
    }))
    expect(telemetry.artifactCommitted).toHaveBeenCalledWith(expect.objectContaining({ artifactKind: "import" }))
  })

  it("emits import telemetry with distinct modes for new and existing sessions", () => {
    const telemetry = {
      sessionCreated: vi.fn(),
      runStarted: vi.fn(),
      runFinished: vi.fn(),
      importCompleted: vi.fn(),
      artifactCommitted: vi.fn(),
      sessionDeleted: vi.fn()
    } as unknown as DesignModeTelemetry
    const h = harness({ telemetry })
    const artifactPackage = { version: "pkg_mode", entryPath: "index.html", assetCount: 0, sourceKind: "html" } as const
    const options = {
      workspacePath: "/workspace", html: "<h1>导入</h1>", artifactPath: "/workspace/index.html", artifactPackage,
      artifactMetadata: { artifactId: "mode", createdAt: "", updatedAt: "", artifactPackage },
      sourceInfo: { kind: "import_html" as const, label: "导入" }, userMessage: "导入", assistantMessage: "完成",
      operation: "external_import" as const, telemetry: { jobId: "job", commandId: "command", importSource: "html" }
    }
    h.manager.commitImportedDesign("ds_new_import", { ...options, createNew: true })
    h.manager.commitImportedDesign("ds_existing", { ...options, createNew: true, telemetry: { ...options.telemetry, jobId: "job-2", commandId: "command-2" } })
    h.manager.commitImportedDesign("ds_existing", { ...options, createNew: false, telemetry: { ...options.telemetry, jobId: "job-3", commandId: "command-3" } })
    expect(telemetry.importCompleted).toHaveBeenNthCalledWith(1, expect.objectContaining({ importMode: "new_session" }))
    expect(telemetry.importCompleted).toHaveBeenNthCalledWith(3, expect.objectContaining({ importMode: "insert_existing" }))
  })

  it.each([
    ["custom:builtin:minimax", "builtin:minimax"],
    ["builtin:minimax", "builtin:minimax"],
    ["custom:minimax", "custom:minimax"],
    ["legacy-custom", "custom:legacy-custom"]
  ])("restores the model source when reopening a persisted selection %s", (saved, expected) => {
    const h = harness()
    h.create()
    h.db.run("UPDATE design_sessions SET state = json_set(state, '$.selectedModelId', ?) WHERE id = ?",
      [saved, "ds_a"])
    expect(h.store.get("ds_a")?.state.selectedModelId).toBe(expected)
    const reopened = new DesignRunManager(h.store, h.deps)
    expect(reopened.get("ds_a").state.selectedModelId).toBe(expected)
  })

  it("archives annotations only after a successful update, clears overlays and persists history across reopen", async () => {
    const h = harness()
    h.create()
    const annotations = {
      comments: [{ id: "comment-a", pageX: 10, pageY: 20, text: "标题改蓝色", elementDesc: "h1", createdAt: 1 }],
      drawStrokes: [{ id: "stroke-a", points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], color: "#cc0000", width: 3, createdAt: 2 }],
      drawElementHints: [{ strokeId: "stroke-a", elements: ["h1"] }],
      drawNotes: [{ id: "note-a", pageX: 2, pageY: 3, text: "加大字号", elements: ["h1"], strokeId: "stroke-a", createdAt: 3 }]
    }
    h.manager.patch("ds_a", { html: html(), ...annotations })
    // Reproduce the renderer clearing the submitted queue before starting a run.
    h.manager.patch("ds_a", { comments: [], drawStrokes: [], drawNotes: [], drawElementHints: [] })
    h.manager.start({ requestId: "annotation-fail", designSessionId: "ds_a", kind: "agent", prompt: "修改", isIteration: true, rollback: annotations })
    await Promise.resolve()
    h.emitters.get("annotation-fail")!({ type: "error", error: "模拟失败" })
    expect(h.manager.get("ds_a").state.comments).toEqual(annotations.comments)
    expect(h.manager.get("ds_a").state.annotationHistory).toEqual([])
    h.finishes.get("annotation-fail")!()
    await Promise.resolve()
    h.manager.start({ requestId: "annotation-success", designSessionId: "ds_a", kind: "agent", prompt: "修改", cleanUserMsg: "应用注释", isIteration: true })
    await Promise.resolve()
    h.emitters.get("annotation-success")!({ type: "done", html: html() })
    const state = h.manager.get("ds_a").state
    expect(state.comments).toEqual([])
    expect(state.drawStrokes).toEqual([])
    expect(state.drawNotes).toEqual([])
    expect(state.drawElementHints).toEqual([])
    expect(state.draftComment).toBeNull()
    expect(state.draftDrawNote).toBeNull()
    expect(state.annotationHistory).toHaveLength(1)
    expect(state.annotationHistory![0]).toMatchObject({ ...annotations, instruction: "应用注释" })
    h.finishes.get("annotation-success")!()
    const reopened = new DesignRunManager(h.store, h.deps)
    expect(reopened.get("ds_a").state.annotationHistory).toEqual(state.annotationHistory)
    expect(reopened.get("ds_a").state.comments).toEqual([])
  })

  it("persists reasoning-only output across reopening, stop and a fresh retry without mixing it into the artifact", async () => {
    const h = harness()
    h.create()
    const emit = await h.start()
    emit({ type: "model_activity", activity: { scope: "ai", reasoning: "先分析需求" } })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.manager.get("ds_a").state.liveOutput).toMatchObject({ phase: "thinking", text: "", chars: 0, reasoning: "先分析需求" })
    expect(h.store.get("ds_a")!.state.messages.at(-1)!.reasoning).toBe("先分析需求")
    expect(h.manager.get("ds_a").state.messages.at(-1)!.executionEvents).toEqual([])
    h.manager.stop("ds_a")
    emit({ type: "model_activity", activity: { scope: "ai", reasoning: "过期思考" } })
    expect(h.manager.get("ds_a").state.messages.at(-1)!.reasoning).toBe("先分析需求")
    expect(h.manager.get("ds_a").state.liveOutput).toBeNull()
    h.finishes.get("request-a")!()
    const reopened = new DesignRunManager(h.store, h.deps)
    expect(reopened.get("ds_a").state.messages.at(-1)!.reasoning).toBe("先分析需求")
    reopened.retry("ds_a", "reasoning-retry")
    await Promise.resolve()
    expect(reopened.get("ds_a").state.messages.at(-1)!.reasoning).toBeUndefined()
    const retryEmit = h.emitters.get("reasoning-retry")!
    retryEmit({ type: "model_activity", activity: { scope: "new-ai", reasoning: "重新规划" } })
    retryEmit({ type: "token", token: "开始生成" })
    retryEmit({ type: "done", html: html() })
    expect(reopened.get("ds_a").state.messages.at(-1)!.reasoning).toBe("重新规划")
    expect(reopened.get("ds_a").state.html).not.toMatch(/先分析需求|重新规划/)
    expect(reopened.get("ds_a").state.liveOutput).toBeNull()
    h.finishes.get("reasoning-retry")!()
  })
  it("shows inline thinking during questions without displaying the questions JSON", async () => {
    const h = harness()
    h.create()
    const emit = await h.start("ds_a", "questions", "questions")
    emit({ type: "model_activity", activity: { scope: "questions-ai" } })
    emit({ type: "token", token: "<thi" })
    emit({ type: "token", token: "nk>需要补充用户偏好" })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.manager.get("ds_a").state.liveOutput?.phase).toBe("thinking")
    emit({ type: "token", token: '</think>[{"id":"q","label":"你的偏好？"}]' })
    emit({ type: "done", questions: [] })
    const message = h.store.get("ds_a")!.state.messages.at(-1)!
    expect(message.reasoning).toBe("需要补充用户偏好")
    expect(message.executionEvents).toEqual([])
    expect(message.role).toBe("questions-prompt")
    h.finishes.get("questions")!()
  })
  it("persists question-stage provider reasoning and response status while publishing only complete unique questions", async () => {
    const h = harness()
    h.create()
    const emit = await h.start("ds_a", "questions", "questions")
    expect(h.manager.get("ds_a").state.liveOutput?.responseReceivedAt).toBeUndefined()
    emit({ type: "model_activity", activity: { scope: "questions-ai" } })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.store.get("ds_a")!.state.liveOutput?.responseReceivedAt).toBeDefined()
    expect(h.manager.get("ds_a").state.questions).toEqual([])
    emit({ type: "model_activity", activity: { scope: "questions-ai", reasoning: "先确认页面范围" } })
    emit({ type: "token", token: '<question-form>{"questions":[{"id":"scope"' })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.store.get("ds_a")!.state.liveOutput).toMatchObject({ reasoning: "先确认页面范围", text: "", chars: 0 })
    expect(h.manager.get("ds_a").state.questions).toHaveLength(0)
    const question = { id: "scope", type: "text", label: "需要哪些页面？" }
    emit({ type: "question", question })
    emit({ type: "question", question })
    expect(h.store.get("ds_a")!.state.questions).toMatchObject([question])
    emit({ type: "done", questions: [question] })
    expect(h.store.get("ds_a")!.state.messages.at(-1)!.reasoning).toBe("先确认页面范围")
    expect(h.store.get("ds_a")!.state.messages.at(-1)!.executionEvents).toEqual([])
    expect(h.manager.get("ds_a").state.liveOutput).toBeNull()
    h.finishes.get("questions")!()
  })
  it("streams bounded generated file output, persists it across reopen and clears it on stop/retry", async () => {
    const h = harness()
    h.create()
    const emit = await h.start()
    expect(h.manager.get("ds_a").state.liveOutput?.phase).toBe("waiting")
    emit({ type: "model_activity", activity: { scope: "ai", toolCallChunks: [{ index: 0, name: "write_file", args: '{"content":"<html>' }] } })
    emit({ type: "model_activity", activity: { scope: "ai", toolCallChunks: [{ index: 0, args: 'streaming-page' }] } })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.store.get("ds_a")!.state.liveOutput).toMatchObject({ phase: "file", text: "<html>streaming-page" })
    expect(h.manager.get("ds_a").state.liveOutput?.text).toContain("streaming-page")
    h.manager.patch("ds_a", { liveOutput: null })
    expect(h.manager.get("ds_a").state.liveOutput).not.toBeNull()
    h.manager.stop("ds_a")
    expect(h.manager.get("ds_a").state.liveOutput).toBeNull()
    emit({ type: "token", token: "late output" })
    expect(h.manager.get("ds_a").state.liveOutput).toBeNull()
    h.finishes.get("request-a")!()
    const second = await h.start("ds_a", "request-b")
    expect(h.manager.get("ds_a").state.liveOutput?.text).toBe("")
    second({ type: "preview", preview: preview(h.manager.get("ds_a").activeRunId!, 1, true) })
    second({ type: "done", html: html().replace("<body>", '<body data-design-build="complete">') })
    expect(h.manager.get("ds_a").state.generationState).toBe("done")
    expect(h.manager.get("ds_a").state.liveOutput).toBeNull()
    h.finishes.get("request-b")!()
  })
  it("imports a captured page with fresh runtime state and refuses to replace an active run", async () => {
    const h = harness()
    // A failed generation may leave a recoverable draft. Import must replace it.
    const initial = h.manager.create({
      id: "ds_import",
      meta: { id: "ds_import", title: "Previous", createdAt: 1, updatedAt: 1 },
      state: {
        ...createDesignState(),
        html: "previous",
        draftPreview: {
          runId: "old", revision: 1, html: "old draft", draftPath: "/workspace/.draft.html",
          phase: "sections", status: "incomplete", sections: [], completedSections: [],
          totalSections: 0, tweaks: null, createdAt: 1, updatedAt: 1
        },
        lastCompletedRunId: "previous",
        canUndoPatch: true
      },
      workspacePath: "/workspace"
    })
    const markup = "<html><head></head><body><h1>Captured</h1></body></html>"
    const patch = {
      html: markup,
      sourceInfo: { kind: "import_url" as const, label: "Captured" },
      generationState: "done" as const
    }
    const replaced = h.manager.patch(initial.id, patch)
    expect(replaced.state.html).toBe(markup)
    expect(replaced.state.draftPreview).toBeNull()
    expect(replaced.state.lastCompletedRunId).toBeNull()
    expect(replaced.state.canUndoPatch).toBe(false)
    expect(replaced.state.tweaks).toBeNull()
    await h.start(initial.id)
    expect(() => h.manager.patch(initial.id, patch)).toThrow("请先停止")
    h.manager.stop(initial.id)
    h.finishes.get("request-a")!()
  })
  it("keeps the last page and reports an error when the formal artifact cannot be committed", async () => {
    const h = harness({
      finalize: () => {
        throw new Error("正式保存失败：磁盘已满")
      }
    })
    h.create()
    h.manager.patch("ds_a", { html: "<!doctype html><html><body>上一版</body></html>" })
    const emit = await h.start()
    emit({ type: "done", html: "<!doctype html><html><body>新页面</body></html>" })
    expect(h.manager.get("ds_a").state.html).toContain("上一版")
    expect(h.manager.get("ds_a").state.generationState).toBe("error")
    expect(h.manager.get("ds_a").state.lastCompletedRunId).toBeNull()
    h.finishes.get("request-a")!()
  })
  it("persists the DESIGN.md single-variant lock through deselection, reopen and later generation kinds", async () => {
    const h = harness()
    h.create()
    h.manager.patch("ds_a", { selectedDesignSystemId: "brand" })
    h.manager.patch("ds_a", { selectedDesignSystemId: null, singleVariant: false })
    expect(h.store.get("ds_a")!.state.singleVariant).toBe(true)
    const reopened = new DesignRunManager(h.store, h.deps)
    expect(reopened.get("ds_a").state.singleVariant).toBe(true)
    for (const kind of ["agent", "image"] as const) {
      const emit = await h.start("ds_a", kind, kind)
      expect(h.execute.mock.calls.at(-1)![0].prompt).toContain("permanently single-variant")
      emit({ type: "done", html: "<!doctype html><html><body><main>单版</main></body></html>" })
      h.finishes.get(kind)!()
    }
    h.create("ds_other")
    expect(h.manager.get("ds_other").state.singleVariant).toBe(false)
  })

  it("backfills old conversations from persisted artifact metadata", () => {
    const h = harness()
    const seed = h.create()
    seed.state.artifactMetadata = { designSystemId: "brand" } as typeof seed.state.artifactMetadata
    delete seed.state.singleVariant
    h.store.save(seed, [])
    const restored = new DesignRunManager(h.store, h.deps)
    expect(restored.get("ds_a").state.singleVariant).toBe(true)
  })

  it("rejects multi-variant previews and final artifacts without replacing the last valid page", async () => {
    const h = harness()
    h.create()
    const baseline = "<!doctype html><html><body><main>已保存版本</main></body></html>"
    h.manager.patch("ds_a", { selectedDesignSystemId: "brand", html: baseline })
    const emit = await h.start()
    const runId = h.manager.get("ds_a").activeRunId!
    const variants =
      '<!doctype html><html><body><div id="variation-a">A</div><div id="variation-b">B</div></body></html>'
    emit({ type: "preview", preview: { ...preview(runId, 1), html: variants } })
    expect(h.manager.get("ds_a").state.draftPreview).toBeNull()
    emit({ type: "done", html: variants })
    expect(h.manager.get("ds_a").state.html).toBe(baseline)
    expect(h.manager.get("ds_a").state.generationState).toBe("error")
    expect(() => h.manager.patch("ds_a", { html: variants })).toThrow("只允许单一方案")
    h.finishes.get("request-a")!()
  })

  const html = (pending = false) =>
    `<!doctype html><html><head><style>section{color:var(--primary)}</style><script type="application/design-tweaks+json">{"defaults":{"primary":"#123456"},"schema":{"primary":{"type":"color","label":"主色"}},"bindings":{"primary":[{"type":"css-var","name":"--primary"}]}}</script></head><body ${pending ? 'data-design-build="building"' : ""}><section data-design-section="main" ${pending ? "data-design-pending" : ""}>页面</section></body></html>`
  const preview = (runId: string, revision: number, pending = false): DesignDraftPreview => ({
    runId,
    revision,
    html: html(pending),
    draftPath: "/workspace/draft.html",
    phase: "sections",
    status: "building",
    ...inspectDesignDocument(html(pending)),
    tweaks: null,
    createdAt: 1,
    updatedAt: 1
  })

  it("persists previews separately, rejects stale/foreign revisions and preserves drafts on stop", async () => {
    const h = harness()
    h.create()
    h.manager.patch("ds_a", { html: html() })
    const emit = await h.start(),
      runId = h.manager.get("ds_a").activeRunId!
    emit({ type: "preview", preview: preview(runId, 2, true) })
    emit({ type: "preview", preview: preview("other-run", 100) })
    emit({ type: "preview", preview: preview(runId, 1) })
    expect(h.store.get("ds_a")!.state.draftPreview!.revision).toBe(2)
    expect(h.store.get("ds_a")!.state.html).toBe(html())
    expect(h.store.get("ds_a")!.state.generationState).toBe("generating")
    h.manager.stop("ds_a")
    emit({ type: "preview", preview: preview(runId, 3) })
    expect(h.store.get("ds_a")!.state.draftPreview).toMatchObject({
      revision: 2,
      status: "incomplete"
    })
  })

  it("resumes a stopped first page from its durable draft and tweaks instead of restarting the template", async () => {
    const h = harness()
    h.create()
    h.manager.start({ requestId: "first", designSessionId: "ds_a", kind: "agent",
      prompt: "生成销售看板\n[初始模板 HTML]", cleanUserMsg: "生成销售看板", modelId: "test-model" })
    await Promise.resolve()
    const firstEmit = h.emitters.get("first")!
    const firstRun = h.manager.get("ds_a").activeRunId!
    const partialHtml = html(true).replace("data-design-pending", "")
      .replace("页面", "已完成的标题")
      .replace("</body>", '<section data-design-section="details" data-design-pending>统计区占位</section></body>')
    firstEmit({ type: "preview", preview: { ...preview(firstRun, 7), html: partialHtml,
      ...inspectDesignDocument(partialHtml) } })
    h.manager.tweak("ds_a", { scope: "draft", runId: firstRun, baseRevision: h.manager.get("ds_a").state.draftPreview!.tweaks!.revision,
      operation: "set", key: "primary", value: "#00aa00" })
    const stopped = h.manager.stop("ds_a")
    h.finishes.get("first")!()
    const checkpoint = stopped.state.draftPreview!
    h.manager.retry("ds_a", "resume-one")
    await Promise.resolve()
    const resumed = h.manager.get("ds_a")
    const request = h.execute.mock.calls.at(-1)![0]
    expect(request).toMatchObject({ kind: "agent", isIteration: true, resumeFromDraft: true,
      resumeGoal: "生成销售看板", resumeInstruction: "生成销售看板", modelId: "test-model",
      sourceArtifactPath: checkpoint.draftPath,
      currentHtml: materializeTweaks(checkpoint.html, checkpoint.tweaks, false) })
    expect(request.prompt).toContain("已完成区块：main")
    expect(request.prompt).toContain("待完成区块：details")
    expect(request.prompt).not.toContain("初始模板 HTML")
    expect(resumed.state.html).toBe("")
    expect(resumed.state.draftPreview).toMatchObject({ runId: resumed.activeRunId,
      revision: 0, html: checkpoint.html, status: "building" })
    expect(resumed.state.draftPreview!.tweaks!.overrides.primary).toBe("#00aa00")
    firstEmit({ type: "done", html: html() })
    expect(h.manager.get("ds_a").state.html).toBe("")
    const updatedHtml = partialHtml.replace("统计区占位", "统计区已完成一半")
    h.emitters.get("resume-one")!({ type: "preview", preview: { ...preview(resumed.activeRunId!, 1),
      html: updatedHtml, ...inspectDesignDocument(updatedHtml) } })
    expect(h.manager.get("ds_a").state.draftPreview!.revision).toBe(1)
    h.manager.stop("ds_a")
    h.finishes.get("resume-one")!()
    h.manager.retry("ds_a", "resume-two")
    await vi.waitFor(() => expect(h.execute).toHaveBeenCalledTimes(3))
    const secondRequest = h.execute.mock.calls.at(-1)![0]
    expect(secondRequest.currentHtml).toContain("统计区已完成一半")
    expect(secondRequest.currentHtml).toContain("#00aa00")
    expect(secondRequest.prompt.match(/\[接续未完成的设计\]/g)).toHaveLength(1)
    expect(secondRequest.resumeGoal).toBe("生成销售看板")
  })

  it("continues the latest failed draft across repeated errors and app reopen, retaining confirmed answers", async () => {
    const h = harness()
    h.create()
    h.manager.patch("ds_a", { questions: [{ id: "platform", type: "text", label: "运行平台" }], answers: { platform: "企业内部桌面端" } })
    const emit = await h.start()
    const runId = h.manager.get("ds_a").activeRunId!
    const latest = html(true).replace("页面", "出错前已完成一半")
    emit({ type: "preview", preview: { ...preview(runId, 8, true), html: latest } })
    emit({ type: "error", error: "模型请求失败" })
    h.finishes.get("request-a")!()
    expect(h.manager.get("ds_a").state.generationState).toBe("error")
    h.manager.retry("ds_a", "retry-error")
    await Promise.resolve()
    let request = h.execute.mock.calls.at(-1)![0]
    expect(request).toMatchObject({ resumeFromDraft: true, resumeOnly: true, isIteration: true })
    expect(request.currentHtml).toContain("出错前已完成一半")
    expect(request.prompt).toContain("运行平台：企业内部桌面端")
    h.emitters.get("retry-error")!({ type: "error", error: "再次请求失败，未写入新内容" })
    h.finishes.get("retry-error")!()
    const reopened = new DesignRunManager(h.store, h.deps)
    expect(reopened.get("ds_a").state.draftPreview!.html).toBe(latest)
    reopened.retry("ds_a", "retry-reopened")
    await Promise.resolve()
    request = h.execute.mock.calls.at(-1)![0]
    expect(request.currentHtml).toContain("出错前已完成一半")
    expect(request.prompt.match(/\[接续未完成的设计\]/g)).toHaveLength(1)
    expect(request.prompt.match(/运行平台：企业内部桌面端/g)).toHaveLength(1)
    reopened.stop("ds_a")
    h.finishes.get("retry-reopened")!()
  })

  it("recovers a lost legacy preview before retry instead of dispatching the original creation again", async () => {
    const recoverDraft = vi.fn(() => ({ ...preview("legacy", 0, true), html: html(true).replace("页面", "旧版本出错前的内容") }))
    const h = harness({ recoverDraft })
    h.create()
    const emit = await h.start()
    emit({ type: "error", error: "旧版本没有保留草稿引用" })
    h.finishes.get("request-a")!()
    h.manager.retry("ds_a", "recover-legacy")
    await Promise.resolve()
    expect(recoverDraft).toHaveBeenCalledOnce()
    const request = h.execute.mock.calls.at(-1)![0]
    expect(request).toMatchObject({ resumeFromDraft: true, resumeOnly: true, isIteration: true })
    expect(request.currentHtml).toContain("旧版本出错前的内容")
    expect(h.store.get("ds_a")!.state.draftPreview!.html).toContain("旧版本出错前的内容")
    h.manager.stop("ds_a")
    h.finishes.get("recover-legacy")!()
  })

  it.each(["questions", "agent", "image"] as const)("treats a %s follow-up after stop as a supplement to the latest draft", async (kind) => {
    const h = harness()
    h.create()
    const emit = await h.start()
    const draft = preview(h.manager.get("ds_a").activeRunId!, 3, true)
    emit({ type: "preview", preview: draft })
    h.manager.stop("ds_a")
    h.finishes.get("request-a")!()
    h.manager.start({ requestId: "supplement", designSessionId: "ds_a", kind,
      prompt: "保留当前布局，标题改成销售中心", cleanUserMsg: "标题改成销售中心",
      imageData: kind === "image" ? "new-reference" : undefined,
      mimeType: kind === "image" ? "image/png" : undefined,
      currentHtml: "过期的页面" })
    await Promise.resolve()
    const request = h.execute.mock.calls.at(-1)![0]
    expect(request).toMatchObject({ kind: "agent", resumeFromDraft: true, isIteration: true,
      sourceArtifactPath: draft.draftPath, currentHtml: materializeTweaks(draft.html, draft.tweaks, false) })
    expect(request.resumeOnly).not.toBe(true)
    expect(request.prompt).toContain("标题改成销售中心")
    if (kind === "image") expect(request.imageData).toBe("new-reference")
    expect(h.manager.get("ds_a").state.draftPreview!.html).toBe(draft.html)
    h.manager.stop("ds_a")
    h.finishes.get("supplement")!()
  })

  it("recovers the interrupted turn before a newly persisted follow-up and keeps the new instruction", async () => {
    const recoverDraft = vi.fn((snapshot: DesignSessionSnapshot) => {
      expect(snapshot.state.messages.at(-1)?.role).toBe("assistant")
      expect(snapshot.state.messages.some((message) => message.content === "新增筛选区")).toBe(false)
      return preview("legacy", 4, true)
    })
    const h = harness({ recoverDraft })
    h.create()
    await h.start()
    h.manager.stop("ds_a")
    h.finishes.get("request-a")!()
    const stopped = h.manager.get("ds_a")
    h.manager.patch("ds_a", { messages: [...stopped.state.messages, { role: "user", content: "新增筛选区" }] })
    h.manager.start({ requestId: "follow-up", designSessionId: "ds_a", kind: "questions", prompt: "新增筛选区" })
    await Promise.resolve()
    expect(recoverDraft).toHaveBeenCalledOnce()
    const request = h.execute.mock.calls.at(-1)![0]
    expect(request).toMatchObject({ kind: "agent", resumeFromDraft: true, isIteration: true })
    expect(request.prompt).toContain("新增筛选区")
    expect(request.resumeOnly).not.toBe(true)
    expect(h.manager.get("ds_a").state.messages.some((message) => message.content === "新增筛选区")).toBe(true)
    h.manager.stop("ds_a")
    h.finishes.get("follow-up")!()
  })

  it.each(["questions", "image"] as const)("uses the durable finished page for a %s follow-up", async (kind) => {
    const h = harness()
    h.create()
    const saved = html().replace("页面", "已定稿内容")
    h.manager.patch("ds_a", { html: saved, artifactPath: "/design/saved.html" })
    const baseline = materializeTweaks(saved, h.manager.get("ds_a").state.tweaks, false)
    h.manager.start({ requestId: "follow-up", designSessionId: "ds_a", kind,
      prompt: "新增筛选区", currentHtml: "过期的页面" })
    await Promise.resolve()
    expect(h.execute.mock.calls.at(-1)![0]).toMatchObject({ kind: "agent", isIteration: true,
      currentHtml: baseline, sourceArtifactPath: "/design/saved.html", prompt: "新增筛选区" })
    expect(h.manager.get("ds_a").state.html).toBe(saved)
    h.manager.stop("ds_a")
    h.finishes.get("follow-up")!()
  })

  it("retains screenshot requirements across successive supplements before the first page is saved", async () => {
    const h = harness()
    h.create()
    h.manager.start({ requestId: "image", designSessionId: "ds_a", kind: "image",
      prompt: "按截图生成销售页面", imageData: "original-reference", mimeType: "image/png" })
    await Promise.resolve()
    for (const [previous, id, prompt] of [
      ["image", "first-note", "标题改成销售中心"],
      ["first-note", "second-note", "增加月份筛选"]
    ]) {
      h.manager.stop("ds_a")
      h.finishes.get(previous)!()
      h.manager.start({ requestId: id, designSessionId: "ds_a", kind: "questions", prompt })
      await Promise.resolve()
    }
    await vi.waitFor(() => expect(h.execute).toHaveBeenCalledTimes(3))
    const request = h.execute.mock.calls.at(-1)![0]
    expect(request).toMatchObject({ kind: "agent", imageData: "original-reference", mimeType: "image/png" })
    expect(request.prompt).toContain("按截图生成销售页面")
    expect(request.prompt).toContain("标题改成销售中心")
    expect(request.prompt).toContain("增加月份筛选")
    h.manager.stop("ds_a")
    h.finishes.get("second-note")!()
  })

  it("checks inherited screenshots before atomically submitting the composer", async () => {
    const validateRequest = vi.fn((request: DesignRunRequest) => {
      if (request.imageData && request.modelId === "custom:text") throw new Error("不支持图片")
    })
    const h = harness({ validateRequest })
    h.create()
    h.manager.start({ requestId: "image", designSessionId: "ds_a", kind: "image", modelId: "custom:vision",
      prompt: "按截图生成", imageData: "reference", mimeType: "image/webp" })
    await Promise.resolve()
    h.emitters.get("image")!({ type: "error", error: "暂时失败" })
    h.finishes.get("image")!()
    h.manager.patch("ds_a", { inputValue: "补充筛选要求", selectedModelId: "custom:text" })
    const before = h.manager.get("ds_a")
    const durableBefore = h.store.get("ds_a")
    const writes = vi.spyOn(h.store, "save")
    const followUp: DesignRunRequest = {
      requestId: "supplement", designSessionId: "ds_a", kind: "questions", prompt: "补充筛选要求",
      modelId: "custom:text", clearComposerOnStart: true,
      submittedUserMessage: { id: "supplement", role: "user", content: "补充筛选要求" }
    }
    expect(() => h.manager.start(followUp)).toThrow("不支持图片")
    expect(validateRequest).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "agent", imageData: "reference", mimeType: "image/webp"
    }))
    expect(h.manager.get("ds_a")).toEqual(before)
    expect(h.store.get("ds_a")).toEqual(durableBefore)
    expect(writes).not.toHaveBeenCalled()

    const started = h.manager.start({ ...followUp, modelId: "custom:vision" })
    expect(writes).toHaveBeenCalledOnce()
    expect(started.state.inputValue).toBe("")
    expect(started.state.messages.slice(-2)).toMatchObject([
      followUp.submittedUserMessage, { role: "assistant", isStreaming: true }
    ])
    expect(h.store.latestRequest("ds_a")).not.toHaveProperty("submittedUserMessage")
    expect(h.store.latestRequest("ds_a")).not.toHaveProperty("clearComposerOnStart")
    await Promise.resolve()
    h.manager.stop("ds_a")
    h.finishes.get("supplement")!()
  })

  it.each(["下一条需求", ""])("keeps the newer draft %j when iteration rolls back", async (inputValue) => {
    const h = harness()
    h.create()
    h.manager.patchUi("ds_a", { inputValue: "提交的需求" })
    const started = h.manager.start({
      requestId: "composer-rollback", designSessionId: "ds_a", kind: "agent",
      prompt: "提交的需求", clearComposerOnStart: true,
      submittedUserMessage: { role: "user", content: "提交的需求" },
      rollback: { inputValue: "提交的需求" }
    })
    expect(started.state.inputValue).toBe("")
    expect(started.state.messages.at(-2)?.id).toBe("composer-rollback")
    await Promise.resolve()
    h.manager.patchUi("ds_a", { inputValue })
    h.emitters.get("composer-rollback")!({ type: "error", error: "模拟失败" })
    h.finishes.get("composer-rollback")!()
    expect(h.store.get("ds_a")?.state.inputValue).toBe(inputValue)
  })

  it("does not persist a recovered draft when start validation rejects it", async () => {
    const recoverDraft = vi.fn(() => ({ ...preview("legacy", 0, true), html: html(true) }))
    const h = harness({ recoverDraft, validateRequest: (request) => {
      if (request.resumeFromDraft) throw new Error("模型不可用")
    } })
    h.create()
    const emit = await h.start()
    emit({ type: "error", error: "暂时失败" })
    h.finishes.get("request-a")!()
    const before = h.store.get("ds_a")
    expect(() => h.manager.retry("ds_a", "recovered")).toThrow("模型不可用")
    expect(recoverDraft).toHaveBeenCalledOnce()
    expect(h.store.get("ds_a")).toEqual(before)
    expect(h.manager.get("ds_a").state.draftPreview).toBeNull()
  })

  it("continues recovered drafts for a follow-up using draft values rather than the previous final page", async () => {
    const h = harness()
    h.create()
    h.manager.patch("ds_a", { html: html() })
    h.manager.tweak("ds_a", { scope: "artifact", baseRevision: h.manager.get("ds_a").state.tweaks!.revision,
      operation: "set", key: "primary", value: "#bb0000" })
    const emit = await h.start()
    const runId = h.manager.get("ds_a").activeRunId!
    emit({ type: "preview", preview: preview(runId, 4, true) })
    h.manager.tweak("ds_a", { scope: "draft", runId, baseRevision: h.manager.get("ds_a").state.draftPreview!.tweaks!.revision,
      operation: "set", key: "primary", value: "#00aa00" })
    const recovered = new DesignRunManager(h.store, h.deps)
    expect(recovered.get("ds_a").state.generationState).toBe("interrupted")
    const checkpoint = recovered.get("ds_a").state.draftPreview!
    recovered.start({ requestId: "follow-up", designSessionId: "ds_a", kind: "patch",
      prompt: "继续补齐统计图表", cleanUserMsg: "继续补齐统计图表", currentHtml: "错误的旧页面" })
    await Promise.resolve()
    const request = h.execute.mock.calls.at(-1)![0]
    expect(request.kind).toBe("agent")
    expect(request.currentHtml).toBe(materializeTweaks(checkpoint.html, checkpoint.tweaks, false))
    expect(request.currentHtml).toContain("#00aa00")
    expect(request.currentHtml).not.toContain("#bb0000")
    expect(request.prompt).toContain("继续补齐统计图表")
    expect(request.resumeGoal).toBe("生成页面")
    expect(recovered.get("ds_a").state.html).toBe(html())
    expect(recovered.get("ds_a").state.tweaks!.overrides.primary).toBe("#bb0000")
    expect(recovered.get("ds_a").state.draftPreview!.html).toBe(checkpoint.html)
  })

  it("never finalizes a pending scaffold and keeps the last preview through rollback/recovery", async () => {
    const finalize = vi.fn((event) => event)
    const h = harness({ finalize })
    h.create()
    h.manager.patch("ds_a", { html: "旧版本" })
    h.manager.start({
      designSessionId: "ds_a",
      requestId: "rollback",
      kind: "agent",
      prompt: "修改",
      rollback: { html: "旧版本", draftPreview: null }
    })
    await Promise.resolve()
    const emit = h.emitters.get("rollback")!,
      runId = h.manager.get("ds_a").activeRunId!
    emit({ type: "preview", preview: preview(runId, 1, true) })
    emit({ type: "done", html: html(true) })
    expect(finalize).not.toHaveBeenCalled()
    expect(h.store.get("ds_a")!.state.html).toBe("旧版本")
    expect(h.store.get("ds_a")!.state.draftPreview!.status).toBe("incomplete")
    const recovered = new DesignRunManager(h.store, h.deps)
    expect(recovered.get("ds_a").state.draftPreview!.html).toBe(html(true))
  })

  it("keeps draft tweaks during section updates, completion and a debounced final edit", async () => {
    const h = harness()
    h.create()
    const emit = await h.start(),
      runId = h.manager.get("ds_a").activeRunId!
    emit({ type: "preview", preview: preview(runId, 1, true) })
    let draft = h.manager.get("ds_a").state.draftPreview!
    h.manager.tweak("ds_a", {
      scope: "draft",
      runId,
      baseRevision: draft.tweaks!.revision,
      operation: "set",
      key: "primary",
      value: "#00aa00"
    })
    emit({ type: "preview", preview: preview(runId, 2) })
    draft = h.manager.get("ds_a").state.draftPreview!
    expect(draft.tweaks!.overrides.primary).toBe("#00aa00")
    emit({ type: "done", html: html() })
    let state = h.manager.get("ds_a").state
    expect(state.draftPreview).toBeNull()
    expect(state.tweaks!.overrides.primary).toBe("#00aa00")
    expect(
      readTweakDeclaration(materializeTweaks(state.html, state.tweaks))!.defaults.primary
    ).toBe("#00aa00")
    h.manager.tweak("ds_a", {
      scope: "draft",
      runId,
      baseRevision: state.tweaks!.revision,
      operation: "set",
      key: "primary",
      value: "#aa0000"
    })
    state = h.manager.get("ds_a").state
    expect(state.tweaks!.overrides.primary).toBe("#aa0000")
    expect(() =>
      h.manager.tweak("ds_a", {
        scope: "draft",
        runId: "stale-run",
        baseRevision: state.tweaks!.revision,
        operation: "set",
        key: "primary",
        value: "#aaaaaa"
      })
    ).toThrow()
    const reloadKey = state.reloadKey
    h.manager.tweak("ds_a", {
      scope: "artifact",
      baseRevision: state.tweaks!.revision,
      operation: "undo"
    })
    expect(h.manager.get("ds_a").state.reloadKey).toBe(reloadKey)
  })

  it("restores an interrupted run with its last persisted draft and user values", async () => {
    const h = harness()
    h.create()
    const emit = await h.start(),
      runId = h.manager.get("ds_a").activeRunId!
    emit({ type: "preview", preview: preview(runId, 1, true) })
    const draft = h.manager.get("ds_a").state.draftPreview!
    h.manager.tweak("ds_a", {
      scope: "draft",
      runId,
      baseRevision: draft.tweaks!.revision,
      operation: "set",
      key: "primary",
      value: "#00aa00"
    })
    emit({ type: "preview", preview: { ...preview(runId, 2, true), phase: "validating" } })
    const recoveryManager = new DesignRunManager(h.store, h.deps)
    const recovered = recoveryManager.get("ds_a")
    expect(recovered.state.generationState).toBe("interrupted")
    expect(recovered.state.draftPreview!.status).toBe("incomplete")
    expect(recovered.state.draftPreview!.phase).toBe("sections")
    expect(recovered.state.draftPreview!.tweaks!.overrides.primary).toBe("#00aa00")
    recoveryManager.tweak("ds_a", {
      scope: "draft",
      runId,
      baseRevision: recovered.state.draftPreview!.tweaks!.revision,
      operation: "set",
      key: "primary",
      value: "#aa0000"
    })
    expect(recoveryManager.get("ds_a").state.draftPreview!.tweaks!.overrides.primary).toBe(
      "#aa0000"
    )
  })

  it("persists user messages immediately and collects progress with no UI subscribers", async () => {
    vi.useFakeTimers()
    const h = harness()
    h.create()
    const emit = await h.start()
    expect(h.store.get("ds_a")!.state.messages[0].content).toBe("创建一个页面")
    for (let i = 0; i < 10; i++) {
      emit({ type: "token", token: `进度${i}。` })
      await vi.advanceTimersByTimeAsync(30)
    }
    const persisted = h.store.get("ds_a")!
    expect(persisted.state.messages[1].executionEvents?.[0].content).toContain("进度0")
    expect(persisted.state.messages[1].executionEvents?.[0].content).toContain("进度7")
    emit({ type: "done", html: "<!doctype html><html><body>完成</body></html>" })
    expect(h.store.get("ds_a")!.state.generationState).toBe("done")
    expect(h.store.get("ds_a")!.state.messages[1].executionEvents?.[0].content).toContain("进度9")
    expect(h.store.get("ds_a")!.activeRunId).toBeNull()
    expect(h.store.get("ds_a")!.state.artifactPath).toBe("/design/result.html")
  })

  it("isolates background sessions, enforces one active run and deduplicates start requests", async () => {
    const h = harness()
    h.create()
    h.create("ds_b")
    const a = await h.start()
    const b = await h.start("ds_b", "request-b")
    const first = h.manager.get("ds_a")
    expect(
      h.manager.start({
        requestId: "request-a",
        designSessionId: "ds_a",
        kind: "agent",
        prompt: "重复"
      }).activeRunId
    ).toBe(first.activeRunId)
    expect(() =>
      h.manager.start({
        requestId: "duplicate",
        designSessionId: "ds_a",
        kind: "agent",
        prompt: "重复"
      })
    ).toThrow("仍在运行")
    a({ type: "error", error: "A失败" })
    b({ type: "done", html: "<html>B完成</html>" })
    expect(h.manager.get("ds_a").state.messages.at(-1)!.content).toContain("A失败")
    expect(h.manager.get("ds_b").state.html).toContain("B完成")
  })

  it("keeps concurrent sessions ordered through output, completion, edits, retry and restart", async () => {
    vi.setSystemTime(1000)
    const h = harness()
    h.create()
    const a = await h.start()
    h.create("ds_b")
    const b = await h.start("ds_b", "request-b")
    const submittedA = h.manager.get("ds_a").meta.lastSubmittedAt!
    const submittedB = h.manager.get("ds_b").meta.lastSubmittedAt!
    expect(submittedB).toBeGreaterThan(submittedA)
    const order = () => h.manager.list().map((entry) => entry.id)
    expect(order()).toEqual(["ds_b", "ds_a"])
    for (const emit of [a, b, a, b, a]) {
      emit({ type: "token", token: "持续生成中。" })
      await vi.advanceTimersByTimeAsync(100)
      expect(order()).toEqual(["ds_b", "ds_a"])
    }
    a({ type: "done", html: html() })
    b({ type: "error", error: "请求失败" })
    h.finishes.get("request-a")!()
    h.finishes.get("request-b")!()
    h.manager.patch("ds_a", { inputValue: "未发送的补充" }, { lastSubmittedAt: 999999 })
    h.manager.markRead("ds_a", h.manager.get("ds_a").seq)
    h.manager.tweak("ds_a", { scope: "artifact", operation: "set", key: "primary", value: "#00aa00",
      baseRevision: h.manager.get("ds_a").state.tweaks!.revision })
    expect(order()).toEqual(["ds_b", "ds_a"])
    expect(h.manager.get("ds_a").meta.lastSubmittedAt).toBe(submittedA)
    expect(h.manager.get("ds_a").meta.updatedAt).toBeGreaterThan(submittedB)
    h.manager.retry("ds_a", "retry-a")
    expect(order()).toEqual(["ds_a", "ds_b"])
    const retriedAt = h.manager.get("ds_a").meta.lastSubmittedAt
    h.manager.retry("ds_a", "retry-a")
    expect(h.manager.get("ds_a").meta.lastSubmittedAt).toBe(retriedAt)
    await vi.waitFor(() => expect(h.finishes.has("retry-a")).toBe(true))
    h.manager.stop("ds_a")
    expect(order()).toEqual(["ds_a", "ds_b"])
    expect(h.manager.get("ds_a").meta.lastSubmittedAt).toBe(retriedAt)
    h.finishes.get("retry-a")!()
    h.manager.retry("ds_a", "restart-a")
    await vi.waitFor(() => expect(h.finishes.has("restart-a")).toBe(true))
    const beforeRestart = h.manager.get("ds_a").meta.lastSubmittedAt
    // Simulate a process exit: abandon the old run; only the restored manager may write now.
    const restarted = new DesignRunManager(h.store, h.deps)
    expect(restarted.list().map((entry) => entry.id)).toEqual(["ds_a", "ds_b"])
    expect(restarted.get("ds_a").meta.lastSubmittedAt).toBe(beforeRestart)
    expect(h.store.list().map((entry) => entry.id)).toEqual(["ds_a", "ds_b"])
  })

  it("keeps automatic question-to-generation transitions in place", async () => {
    const h = harness()
    h.create()
    h.manager.patch("ds_a", { selectedDesignSystemId: "system" })
    const questions = await h.start("ds_a", "questions", "questions")
    const submittedAt = h.manager.get("ds_a").meta.lastSubmittedAt
    h.create("ds_b")
    await h.start("ds_b", "request-b")
    questions({ type: "done", questions: [], validEmptyQuestionnaire: true })
    h.finishes.get("questions")!()
    await vi.waitFor(() => expect(h.finishes.has("questions:generate")).toBe(true))
    expect(h.manager.get("ds_a").meta.lastSubmittedAt).toBe(submittedAt)
    expect(h.manager.list().map((entry) => entry.id)).toEqual(["ds_b", "ds_a"])
    h.manager.stop("ds_a")
    h.manager.stop("ds_b")
    h.finishes.get("questions:generate")!()
    h.finishes.get("request-b")!()
  })

  it("preserves historical ordering for local migrations and puts newly created designs first", () => {
    const h = harness()
    const seed = (id: string, updatedAt: number) => ({
      id, meta: { id, title: id, createdAt: 1, updatedAt }, state: createDesignState(), workspacePath: null
    })
    h.manager.migrate([seed("ds_old_a", 20), seed("ds_old_b", 10)])
    expect(h.manager.list().map((entry) => entry.id)).toEqual(["ds_old_a", "ds_old_b"])
    expect(h.store.get("ds_old_a")!.meta.lastSubmittedAt).toBe(20)
    h.create("ds_new")
    expect(h.manager.list().map((entry) => entry.id)).toEqual(["ds_new", "ds_old_a", "ds_old_b"])
  })

  it("flushes pending progress on Stop and fences late terminal events", async () => {
    const h = harness()
    h.create()
    const emit = await h.start()
    emit({ type: "token", token: "已经产生的内容" })
    h.manager.stop("ds_a")
    emit({ type: "done", html: "迟到结果" })
    expect(h.deps.abort).toHaveBeenCalledOnce()
    const state = h.store.get("ds_a")!.state
    expect(state.generationState).toBe("cancelled")
    expect(state.messages.at(-1)!.executionEvents?.[0].content).toContain("已经产生的内容")
    expect(state.html).toBe("")
  })

  it("keeps execution-only assistant messages and reconciles approvals without a view", async () => {
    const h = harness()
    h.create()
    const emit = await h.start()
    emit({
      type: "execution",
      event: { kind: "tool_call", id: "tool-1", name: "read_file", timestamp: 1 }
    })
    h.manager.approval("design_ds_a_design-main", {
      _orchestratorRequestId: "approval-1",
      command: "build"
    })
    expect(h.manager.get("ds_a").meta.generationState).toBe("waiting_approval")
    expect(h.store.get("ds_a")!.state.messages.at(-1)!.executionEvents).toHaveLength(1)
    h.manager.approvalRemoved("approval-1")
    expect(h.store.get("ds_a")!.state.pendingApproval).toBeNull()
    expect(h.manager.get("ds_a").state.generationState).toBe("generating")
  })

  it("streams questions immediately and preserves answers through duplicates, completion and reopen", async () => {
    const h = harness()
    h.create()
    const emit = await h.start("ds_a", "questions", "questions")
    const first = { id: "name", type: "text", label: "产品名称" }
    const second = { id: "scope", type: "chips", label: "功能范围", options: ["概览", "详情"] }
    emit({ type: "question", question: first })
    expect(h.store.get("ds_a")!.state.questions.map((q) => q.id)).toEqual(["name"])
    expect(h.manager.get("ds_a").state.generationState).toBe("asking")
    h.manager.patch("ds_a", { answers: { name: "销售中心" } })
    emit({ type: "question", question: second })
    emit({ type: "question", question: { ...first, label: "模型重发的名称" } })
    emit({ type: "done", questions: [second, first] })
    h.finishes.get("questions")!()
    const state = h.manager.get("ds_a").state
    expect(state.questions.map((q) => q.label)).toEqual(["产品名称", "功能范围"])
    expect(state.answers).toEqual({ name: "销售中心" })
    expect(state.generationState).toBe("questions_ready")
    expect(state.generationMetrics?.firstQuestionAt).toBeDefined()
    const recovered = new DesignRunManager(h.store, h.deps)
    expect(recovered.get("ds_a").state.answers).toEqual({ name: "销售中心" })
  })

  it("repairs empty choice questions in both streamed and final-only responses and retains answers on reopen", async () => {
    const h = harness()
    h.create()
    const emit = await h.start("ds_a", "empty-options", "questions")
    const missing = { id: "page_type", type: "chips", label: "页面类型？", required: true, options: [] }
    const finalOnly = { id: "scope", type: "chips", label: "核心模块？", required: true, choices: ["概览", "详情"] }
    emit({ type: "question", question: missing })
    expect(h.manager.get("ds_a").state.questions[0]).toMatchObject({ type: "text", required: true })
    h.manager.patch("ds_a", { answers: { page_type: "数据看板" } })
    emit({ type: "done", questions: [missing, finalOnly] })
    h.finishes.get("empty-options")!()
    const reopened = new DesignRunManager(h.store, h.deps).get("ds_a").state
    expect(reopened.questions).toMatchObject([
      { id: "page_type", type: "text", required: true },
      { id: "scope", type: "chips", options: ["概览", "详情"] }
    ])
    expect(reopened.answers).toEqual({ page_type: "数据看板" })
    expect(reopened.generationState).toBe("questions_ready")
  })

  it("keeps a single necessary question even when a design system is selected", async () => {
    const h = harness()
    h.create()
    h.manager.patch("ds_a", { selectedDesignSystemId: "system" })
    const emit = await h.start("ds_a", "questions", "questions")
    emit({ type: "done", questions: [{ id: "scope", type: "text", label: "页面范围" }] })
    expect(h.manager.get("ds_a").state.generationState).toBe("questions_ready")
    expect(h.execute).toHaveBeenCalledTimes(1)
    h.finishes.get("questions")!()
  })

  it("treats a Stage 2 gate pause as quiescent and omits terminal failure telemetry", async () => {
    const telemetry = {
      sessionCreated: vi.fn(), runStarted: vi.fn(), runFinished: vi.fn(),
      importCompleted: vi.fn(), artifactCommitted: vi.fn(), sessionDeleted: vi.fn()
    } as unknown as DesignModeTelemetry
    const h = harness({ telemetry })
    h.create()
    const emit = await h.start("ds_a", "gate-pause")
    emit({ type: "error", errorCode: "design-gate-pending", preserveGate: true, error: "请选择页面" })
    const snapshot = h.manager.get("ds_a")
    expect(snapshot.activeRunId).toBeNull()
    expect(snapshot.state.generationState).toBe("questions_ready")
    expect(snapshot.state.messages.at(-1)).toMatchObject({ errorCode: "design-gate-pending", content: "请选择页面" })
    expect(telemetry.runFinished).not.toHaveBeenCalled()
    expect(telemetry.artifactCommitted).not.toHaveBeenCalled()
  })

  it("reports a normal questionnaire completion as completed", async () => {
    const telemetry = {
      sessionCreated: vi.fn(), runStarted: vi.fn(), runFinished: vi.fn(),
      importCompleted: vi.fn(), artifactCommitted: vi.fn(), sessionDeleted: vi.fn()
    } as unknown as DesignModeTelemetry
    const h = harness({ telemetry })
    h.create()
    const emit = await h.start("ds_a", "normal-questions", "questions")
    emit({ type: "done", questions: [{ id: "scope", type: "text", label: "范围" }] })
    expect(telemetry.runFinished).toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }))
    expect(telemetry.runFinished).not.toHaveBeenCalledWith(expect.objectContaining({ status: "interrupted" }))
  })

  it("supplements confirmed requirements before a page exists and ignores cancelled question events", async () => {
    const h = harness()
    h.create()
    const old = await h.start("ds_a", "old", "questions")
    old({ type: "question", question: { id: "old", label: "旧问题" } })
    h.manager.patch("ds_a", { answers: { old: "旧答案" } })
    h.manager.stop("ds_a")
    h.finishes.get("old")!()
    h.manager.start({ requestId: "new", designSessionId: "ds_a", kind: "questions", prompt: "补充：增加筛选" })
    await Promise.resolve()
    old({ type: "question", question: { id: "late", label: "过期事件" } })
    expect(h.manager.get("ds_a").state.questions.map((question) => question.id)).toEqual(["old"])
    expect(h.manager.get("ds_a").state.answers).toEqual({ old: "旧答案" })
    const request = h.execute.mock.calls.at(-1)![0]
    expect(request.kind).toBe("agent")
    expect(request.prompt).toContain("生成页面")
    expect(request.prompt).toContain("旧问题：旧答案")
    expect(request.prompt).toContain("补充：增加筛选")
    h.manager.stop("ds_a")
    h.finishes.get("new")!()
  })

  it("persists questions and automatically continues a design-system run without renderer callbacks", async () => {
    const h = harness()
    h.create()
    h.manager.patch("ds_a", { selectedDesignSystemId: "system" })
    const emit = await h.start("ds_a", "questions", "questions")
    emit({ type: "done", questions: [], validEmptyQuestionnaire: true })
    h.finishes.get("questions")!()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(h.execute.mock.calls.some(([request]) => request.kind === "agent")).toBe(true)
    expect(h.manager.get("ds_a").state.generationState).toBe("generating")
  })

  it("reports an automatic handoff validation failure as a model error", async () => {
    const h = harness({ validateRequest: (request) => {
      if (request.kind === "agent") throw new Error("当前模型不可用")
    } })
    h.create()
    h.manager.patch("ds_a", { selectedDesignSystemId: "system" })
    const emit = await h.start("ds_a", "questions", "questions")
    emit({ type: "done", questions: [], validEmptyQuestionnaire: true })
    h.finishes.get("questions")!()
    expect(h.execute).toHaveBeenCalledOnce()
    expect(h.deps.abort).not.toHaveBeenCalled()
    expect(h.store.get("ds_a")).toMatchObject({ activeRunId: null, state: { generationState: "error" } })
    expect(h.store.get("ds_a")?.state.messages.at(-1)?.content).toBe("❌ 当前模型不可用")
  })

  it("restores unfinished runs as interrupted and preserves committed messages", async () => {
    const h = harness()
    h.create()
    const emit = await h.start()
    emit({ type: "execution", event: { kind: "used_skill", name: "design", timestamp: 1 } })
    h.manager.approval("design_ds_a_design-main", { _orchestratorRequestId: "approval" })
    const recovered = new DesignRunManager(h.store, { ...h.deps, execute: vi.fn() })
    const snapshot = recovered.get("ds_a")
    expect(snapshot.state.generationState).toBe("interrupted")
    expect(snapshot.state.pendingApproval).toBeNull()
    expect(snapshot.state.messages[1].executionEvents).toHaveLength(1)
    expect(snapshot.state.messages.every((m) => !m.isStreaming)).toBe(true)
  })

  it("keeps rollback state and error details when final artifact persistence fails", async () => {
    const h = harness({
      finalize: () => {
        throw new Error("磁盘写入失败")
      }
    })
    h.create()
    h.manager.patch("ds_a", { html: "旧设计" })
    h.manager.start({
      requestId: "iteration",
      designSessionId: "ds_a",
      kind: "agent",
      prompt: "修改",
      rollback: {
        html: "旧设计",
        comments: [
          { id: "comment", pageX: 1, pageY: 2, text: "修改", elementDesc: "按钮", createdAt: 1 }
        ]
      }
    })
    await Promise.resolve()
    h.emitters.get("iteration")!({ type: "done", html: "新设计" })
    const state = h.store.get("ds_a")!.state
    expect(state.html).toBe("旧设计")
    expect(state.comments[0].id).toBe("comment")
    expect(state.messages.at(-1)!.content).toContain("磁盘写入失败")
  })

  it("does not resurrect a deleted session from late events or duplicate legacy migration", async () => {
    const h = harness()
    const seed = h.create()
    const emit = await h.start()
    h.manager.create(seed)
    expect(h.manager.list()).toHaveLength(1)
    h.manager.remove("ds_a")
    emit({ type: "done", html: "迟到" })
    expect(h.store.get("ds_a")).toBeNull()
    expect(h.manager.list()).toHaveLength(0)
    h.manager.migrate([seed])
    expect(h.manager.list()).toHaveLength(0)
  })

  it("marks read without duplicating a journal cursor and replaces retry messages losslessly", () => {
    const h = harness()
    h.create()
    h.manager.markRead("ds_a", h.manager.get("ds_a").seq)
    h.manager.markRead("ds_a", h.manager.get("ds_a").seq)
    const user = h.manager.get("ds_a").state.messages[0]
    h.manager.patch("ds_a", { messages: [user, { role: "assistant", content: "旧错误" }] })
    h.manager.patch("ds_a", { messages: [user, { role: "assistant", content: "新结果" }] })
    expect(h.store.get("ds_a")!.state.messages.map((m) => m.content)).toEqual([
      "创建一个页面",
      "新结果"
    ])
  })

  it("persists only the read cursor without rewriting history, and leaves memory intact on storage failure", async () => {
    const h = harness()
    h.create()
    const emit = await h.start()
    emit({ type: "token", token: "已生成的内容" })
    await vi.advanceTimersByTimeAsync(100)
    const before = h.manager.get("ds_a")
    const persistedBefore = h.store.get("ds_a")!
    const history = h.db.exec("SELECT payload FROM design_messages ORDER BY ordinal")
    const write = vi.spyOn(h.db, "run")
    write.mockImplementationOnce(() => { throw new Error("存储不可用") })
    expect(() => h.manager.markRead("ds_a", before.seq)).toThrow("存储不可用")
    expect(h.manager.get("ds_a").lastSeenSeq).toBe(before.lastSeenSeq)
    write.mockClear()

    h.manager.markRead("ds_a", before.seq + 100)
    expect(write).toHaveBeenCalledOnce()
    expect(write.mock.calls[0][0]).toMatch(/^UPDATE design_sessions SET last_seen_seq/)
    expect(h.store.get("ds_a")).toMatchObject({
      seq: before.seq + 1, lastSeenSeq: before.seq, meta: { unread: false }, state: persistedBefore.state
    })
    expect(h.db.exec("SELECT payload FROM design_messages ORDER BY ordinal")).toEqual(history)
    h.manager.markRead("ds_a", before.seq - 1)
    h.manager.markRead("ds_a", before.seq)
    expect(write).toHaveBeenCalledOnce()
    emit({ type: "token", token: "后续输出" })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.store.get("ds_a")!.meta.unread).toBe(true)
    h.manager.stop("ds_a")
    h.finishes.get("request-a")!()
  })

  it("retries with the current model and keeps the original image input", async () => {
    const h = harness()
    h.create()
    h.manager.start({
      requestId: "image",
      designSessionId: "ds_a",
      kind: "image",
      prompt: "截图",
      modelId: "custom:old-model",
      imageData: "original-image",
      mimeType: "image/png"
    })
    await Promise.resolve()
    h.emitters.get("image")!({ type: "error", error: "暂时失败" })
    h.manager.patch("ds_a", { selectedModelId: "custom:vision" })
    h.manager.retry("ds_a", "image-retry")
    await Promise.resolve()
    expect(h.execute.mock.calls.at(-1)![0]).toMatchObject({
      kind: "image",
      modelId: "custom:vision",
      imageData: "original-image",
      mimeType: "image/png"
    })
  })

  it("flushes the final pending progress when the application quits", async () => {
    const h = harness()
    h.create()
    const emit = await h.start()
    emit({ type: "token", token: "最后一批尚未定时保存的消息" })
    h.manager.interruptAll()
    const snapshot = h.store.get("ds_a")!
    expect(snapshot.state.generationState).toBe("interrupted")
    expect(snapshot.state.messages[1].executionEvents?.[0].content).toContain("最后一批")
    expect(snapshot.activeRunId).toBeNull()
  })

  it("keeps workspace changes separate from an active run's captured configuration", async () => {
    const h = harness()
    h.create()
    const changed = h.manager.setWorkspace("ds_a", "/workspace-a")
    const publishedChanges = h.changes.length
    expect(h.manager.setWorkspace("ds_a", "/workspace-a").seq).toBe(changed.seq)
    expect(h.changes).toHaveLength(publishedChanges)
    const emit = await h.start()
    expect(() => h.manager.setWorkspace("ds_a", "/workspace-a")).not.toThrow()
    expect(() => h.manager.setWorkspace("ds_a", "/workspace-b")).toThrow("运行中")
    emit({ type: "error", error: "结束" })
    h.manager.setWorkspace("ds_a", "/workspace-b")
    expect(h.store.get("ds_a")!.workspacePath).toBe("/workspace-b")
  })

  it("surfaces persistence failure and stops the model instead of leaving a phantom running task", async () => {
    const h = harness()
    h.create()
    const emit = await h.start()
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const save = vi.spyOn(h.store, "save").mockImplementationOnce(() => {
      throw new Error("磁盘不可用")
    })
    try {
      emit({ type: "done", html: "<html>结果</html>" })
      expect(h.deps.abort).toHaveBeenCalledOnce()
      expect(h.manager.get("ds_a").activeRunId).toBeNull()
      expect(h.manager.get("ds_a").state.messages.at(-1)!.content).toContain("保存失败")
      expect(h.store.get("ds_a")!.state.generationState).toBe("generating")
    } finally {
      save.mockRestore()
      log.mockRestore()
    }
  })
})

it("saves UI deltas without cloning or storing HTML and merges them on full saves/restart", () => {
  const h = harness()
  h.create()
  h.manager.patch("ds_a", { html: '<html><body>'+"正文".repeat(100000)+'</body></html>' })
  const before = h.store.get("ds_a")!
  const save = vi.spyOn(h.store, "save")
  const get = vi.spyOn(h.manager, "get")
  const delta = h.manager.patchUi("ds_a", { inputValue: "新草稿", zoom: 75 })
  expect(get).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(delta.snapshot).toBeUndefined()
  expect(JSON.stringify(delta).length).toBeLessThan(2000)
  expect(delta.baseSeq).toBe(before.seq)
  expect(h.store.get("ds_a")?.state.inputValue).toBe("新草稿")
  expect(h.store.get("ds_a")?.state.html).toBe(before.state.html)
  const reopened = new DesignRunManager(h.store, h.deps)
  expect(reopened.get("ds_a").state.zoom).toBe(75)
  reopened.patch("ds_a", { originalPrompt: "完整保存" })
  expect(h.store.get("ds_a")?.state.inputValue).toBe("新草稿")
  expect(h.store.get("ds_a")?.state.originalPrompt).toBe("完整保存")
  expect(() => h.manager.patchUi("ds_a", { html: "bad" } as never)).toThrow("无效字段")
})

it("retains newer composer UI while buffered model events finalize", async () => {
  const h = harness()
  h.create()
  const emit = await h.start()
  emit({ type: "token", token: "缓冲中的文字" })
  h.manager.patchUi("ds_a", { inputValue: "生成期间准备的下一条需求", zoom: 80 })
  const completedHtml = "<html><body><h1>已完成</h1></body></html>"
  emit({ type: "done", html: completedHtml })
  expect(h.manager.get("ds_a").state.inputValue).toBe("生成期间准备的下一条需求")
  expect(h.store.get("ds_a")?.state.zoom).toBe(80)
  expect(h.store.get("ds_a")?.state.html).toBe(completedHtml)
})

describe("startup summary loading and bounded LRU cache", () => {
  it("loads only summaries on startup and recovers busy sessions via targeted reads", async () => {
    const telemetry = {
      sessionCreated: vi.fn(),
      runStarted: vi.fn(),
      runFinished: vi.fn(),
      importCompleted: vi.fn(),
      artifactCommitted: vi.fn(),
      sessionDeleted: vi.fn()
    } as unknown as DesignModeTelemetry
    const h = harness({ telemetry })
    h.create("ds_idle_1")
    h.create("ds_idle_2")
    h.create("ds_busy")
    const emitBusy = await h.start("ds_busy", "req-busy")
    emitBusy({
      type: "approval",
      event: { _orchestratorRequestId: "apr-1", toolName: "write", toolArgs: {} } as never
    })
    h.manager.markRead("ds_idle_1", 1)

    const freshStore = new DesignSessionStore(h.db)
    const listSpy = vi.spyOn(freshStore, "list")
    const summarySpy = vi.spyOn(freshStore, "listSummaries")
    const getSpy = vi.spyOn(freshStore, "get")
    const reopened = new DesignRunManager(freshStore, h.deps)

    expect(summarySpy).toHaveBeenCalledTimes(1)
    expect(listSpy).not.toHaveBeenCalled()
    expect(getSpy.mock.calls.map((c) => c[0])).toEqual(["ds_busy"])
    const items = reopened.list()
    expect(items.map((i) => i.id)).toEqual(["ds_busy", "ds_idle_2", "ds_idle_1"])
    expect(items.find((i) => i.id === "ds_busy")?.generationState).toBe("interrupted")
    expect(telemetry.runFinished).toHaveBeenCalledWith(expect.objectContaining({ status: "interrupted", designSessionId: "ds_busy" }))
  })

  it("keeps cold-load normalization cleared across eviction while preserving commits from this session", () => {
    const h = harness()
    h.create("ds_old")
    h.create("ds_other")
    const stale = h.store.get("ds_old")!
    stale.seq++
    stale.state.patchStatus = { phase: "applied", message: "旧补丁提示" }
    stale.state.liveOutput = { phase: "writing", updatedAt: 1, detail: "old" } as never
    h.store.save(stale, [{ type: "seeded" }])

    const reopened = new DesignRunManager(new DesignSessionStore(h.db), {
      ...h.deps,
      maxCachedSessions: 1
    })
    expect(reopened.get("ds_old").state.patchStatus).toBeNull()
    expect(reopened.get("ds_old").state.liveOutput).toBeNull()

    // Evict ds_old without committing in this session; reloading from DB must re-apply cold normalization.
    reopened.get("ds_other")
    expect(reopened.get("ds_old").state.patchStatus).toBeNull()
    expect(reopened.get("ds_old").state.liveOutput).toBeNull()

    // Now persist a change during this session (committedInSession), evict, and verify state stays intact.
    reopened.patch("ds_old", { html: "<html><body><h1>已修改</h1></body></html>" })
    const withStatus = reopened.get("ds_old")
    withStatus.seq++
    withStatus.state.patchStatus = { phase: "applied", message: "本轮局部修改" }
    h.store.save(withStatus, [{ type: "direct_edit", commandId: "cmd-1", summary: "ok" }])
    reopened.get("ds_other")
    expect(reopened.get("ds_old").state.patchStatus).toEqual({
      phase: "applied",
      message: "本轮局部修改"
    })
  })

  it("pins questions->agent handoff across failures without DB reads and trims released pins", async () => {
    const h = harness({ maxCachedSessions: 1 })
    h.create("ds_q")
    h.create("ds_other")
    h.create("ds_c")
    h.manager.patch("ds_q", { selectedDesignSystemId: "sys-1" })

    const emitQ = await h.start("ds_q", "req-q", "questions")
    h.manager.get("ds_other") // Pin on active ds_q must prevent eviction.

    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const getSpy = vi.spyOn(h.store, "get")
    const originalSave = h.store.save.bind(h.store)
    let saves = 0
    const saveSpy = vi.spyOn(h.store, "save").mockImplementation((...args) => {
      saves++
      if (saves === 1) return originalSave(...args)
      throw new Error("handoff write failed")
    })
    try {
      emitQ({ type: "done", questions: [], validEmptyQuestionnaire: true })
      expect(getSpy).not.toHaveBeenCalled()
      const failed = h.manager.get("ds_q")
      expect(failed.state.generationState).toBe("error")
      expect(failed.state.messages.at(-1)?.content).toContain("handoff write failed")
      expect(failed.state.generationMetrics?.questionsReadyAt).toBeTypeOf("number")

      // Viewing other sessions with maxCachedSessions=1 must not evict the unpersisted error snapshot.
      h.manager.get("ds_other")
      h.manager.get("ds_c")
      getSpy.mockClear()
      expect(h.manager.get("ds_q").state.generationState).toBe("error")
      expect(getSpy).not.toHaveBeenCalled()
    } finally {
      saveSpy.mockRestore()
      logSpy.mockRestore()
    }

    // Normal terminal completion releases its active pin and trims cache back down to maxCachedSessions=1.
    // Because ds_q still holds the 1-slot budget in unpersistedErrorSessions, completing ds_c trims ds_c too.
    const emitC = await h.start("ds_c", "req-c")
    emitC({ type: "done", html: "<html><body>done</body></html>" })
    getSpy.mockClear()
    expect(h.manager.get("ds_q").state.generationState).toBe("error")
    expect(getSpy).not.toHaveBeenCalled()
    h.manager.get("ds_c")
    expect(getSpy).toHaveBeenCalledWith("ds_c")

    // Releasing ds_q's error pin via commit allows ds_c to own the 1-slot cache cleanly while ds_other stays evicted.
    h.manager.patch("ds_q", { originalPrompt: "恢复正常" })
    getSpy.mockClear()
    h.manager.get("ds_c")
    expect(getSpy).toHaveBeenCalledWith("ds_c")
    getSpy.mockClear()
    h.manager.get("ds_c")
    expect(getSpy).not.toHaveBeenCalled()
    h.manager.get("ds_q")
    expect(getSpy).toHaveBeenCalledWith("ds_q")
  })

  it("uses summary index for duplicate checks and cold patchUi/markRead/remove", async () => {
    const h = harness({ maxCachedSessions: 1 })
    h.create("ds_a")
    h.create("ds_b") // Evicts ds_a from cache (maxCachedSessions=1)

    const existing = h.manager.create({
      id: "ds_a",
      meta: { id: "ds_a", title: "new", createdAt: 99, updatedAt: 99 },
      state: createDesignState(),
      workspacePath: "/other"
    })
    expect(existing.workspacePath).toBe("/workspace")

    h.manager.get("ds_b")
    expect(() =>
      h.manager.commitImportedDesign("ds_a", {
        createNew: true,
        workspacePath: "/workspace",
        html: "<p>dup</p>",
        artifactPath: "/workspace/a.html",
        artifactPackage: null,
        artifactMetadata: { artifactId: "x", createdAt: "", updatedAt: "" },
        sourceInfo: { kind: "import_html", label: "dup" },
        userMessage: "u",
        assistantMessage: "a"
      })
    ).toThrow("设计会话已存在")

    h.manager.get("ds_b") // Ensure ds_a is cold again.
    const getSpy = vi.spyOn(h.store, "get")
    h.manager.patchUi("ds_a", { zoom: 90 })
    h.manager.markRead("ds_a", 1)
    const seqBeforeRemove = h.manager.getSummary("ds_a").seq
    h.manager.remove("ds_a")
    expect(getSpy).not.toHaveBeenCalled()
    expect(h.changes.at(-1)).toMatchObject({ id: "ds_a", seq: seqBeforeRemove + 1, deleted: true })

    // Active remove stops the run and uses updated latestSummary.seq after stop().
    await h.start("ds_b", "req-stop-del")
    const activeSeq = h.manager.getSummary("ds_b").seq
    h.manager.remove("ds_b")
    expect(h.changes.at(-1)).toMatchObject({ id: "ds_b", seq: activeSeq + 2, deleted: true })
  })

  it("isolates corrupt cold rows during replayProjections while continuing valid projections", () => {
    const project = vi.fn()
    const h = harness({ project })
    h.manager.commitImportedDesign("ds_valid", {
      createNew: true,
      workspacePath: "/workspace",
      html: "<h1>Valid</h1>",
      artifactPackage: { version: "pkg_v", entryPath: "index.html", assetCount: 0, sourceKind: "html" },
      artifactPath: "/workspace/valid/index.html",
      artifactMetadata: { artifactId: "valid", createdAt: "", updatedAt: "" },
      sourceInfo: { kind: "import_html", label: "Valid" },
      userMessage: "u",
      assistantMessage: "a"
    })
    h.db.run(
      "INSERT INTO design_sessions(id, seq, meta, state, workspace_path, active_run_id, last_seen_seq) VALUES (?, 1, ?, '{broken-json', '/w', NULL, 0)",
      ["ds_corrupt", JSON.stringify({ id: "ds_corrupt", title: "broken", createdAt: 1, updatedAt: 1 })]
    )
    h.db.run("INSERT INTO design_artifact_outbox VALUES ('ds_corrupt', 1), ('ds_valid', 2)")

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      project.mockClear()
      new DesignRunManager(new DesignSessionStore(h.db), { ...h.deps, project })
      expect(project).toHaveBeenCalledTimes(1)
      expect(project.mock.calls[0][0].id).toBe("ds_valid")
      expect(h.store.pendingProjections()).toEqual([{ id: "ds_corrupt", revision: 1 }])
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("isolates malformed meta and interrupted-session message rows during startup", () => {
    const h = harness()
    h.create("ds_healthy")
    h.db.run(
      "INSERT INTO design_sessions(id, seq, meta, state, workspace_path, active_run_id, last_seen_seq) VALUES ('ds_bad_meta', 1, '{bad-meta-json', '{}', '/w', NULL, 0)"
    )
    h.db.run("INSERT INTO design_sessions(id, seq, meta, state, workspace_path, active_run_id, last_seen_seq) VALUES ('ds_empty_meta', 1, '{}', '{}', '/w', NULL, 0)")
    h.db.run(
      "INSERT INTO design_sessions(id, seq, meta, state, workspace_path, active_run_id, last_seen_seq) VALUES ('ds_obj_submitted', 1, ?, '{}', '/w', NULL, 0)",
      [JSON.stringify({ id: "ds_obj_submitted", title: "bad", createdAt: 1, updatedAt: 1, lastSubmittedAt: {} })]
    )
    h.db.run(
      "INSERT INTO design_sessions(id, seq, meta, state, workspace_path, active_run_id, last_seen_seq) VALUES (?, 1, ?, ?, '/w', 'run-broken', 0)",
      [
        "ds_bad_active",
        JSON.stringify({ id: "ds_bad_active", title: "broken active", createdAt: 2, updatedAt: 2 }),
        JSON.stringify({ html: "<p>hi</p>", generationState: "generating" })
      ]
    )
    h.db.run(
      "INSERT INTO design_messages VALUES ('ds_bad_active', 'm1', 0, '{broken-message-json')"
    )

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const store = new DesignSessionStore(h.db)
      const reopened = new DesignRunManager(store, h.deps)
      expect(reopened.list().map((item) => item.id)).toEqual(["ds_healthy", "ds_bad_active"])
      expect(reopened.get("ds_healthy").id).toBe("ds_healthy")
      const created = reopened.create({
        id: "ds_after_corrupt",
        meta: { id: "ds_after_corrupt", title: "ok", createdAt: 3, updatedAt: 3 },
        state: createDesignState(),
        workspacePath: "/w"
      })
      expect(Number.isFinite(created.meta.lastSubmittedAt)).toBe(true)
      const untouchedBadMeta = h.db.exec("SELECT id FROM design_sessions WHERE id = 'ds_bad_meta'")
      const untouchedEmptyMeta = h.db.exec("SELECT id FROM design_sessions WHERE id = 'ds_empty_meta'")
      const untouchedObjSubmitted = h.db.exec("SELECT id FROM design_sessions WHERE id = 'ds_obj_submitted'")
      const untouchedBadActive = h.db.exec("SELECT id FROM design_sessions WHERE id = 'ds_bad_active'")
      expect(untouchedBadMeta[0]?.values).toHaveLength(1)
      expect(untouchedEmptyMeta[0]?.values).toHaveLength(1)
      expect(untouchedObjSubmitted[0]?.values).toHaveLength(1)
      expect(untouchedBadActive[0]?.values).toHaveLength(1)
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})

it("requires a committed entry for a page asset and routes metadata-only submissions and retries through patch", async () => {
  const h = harness()
  h.create()
  const id = "ds_a"
  const assetId = "a".repeat(64)
  const request = { requestId: "assets-run", designSessionId: id, kind: "agent" as const,
    prompt: "放入产品图", modelId: "text-only", pageAssetIds: [assetId] }
  expect(() => h.manager.start(request)).toThrow("先生成或导入页面")
  const emit = await h.start(id, "reference-run")
  emit({ type: "done", html: "<html><body>current</body></html>", artifactPath: "/workspace/index.html" })
  h.finishes.get("reference-run")?.()
  await Promise.resolve()
  h.manager.start(request)
  await Promise.resolve()
  expect(h.execute).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "patch", pageAssetIds: [assetId], modelId: "text-only" }), expect.any(String), expect.any(Function), expect.any(Object))
  const effective = h.store.latestRequest(id)
  expect(effective?.imageData).toBeUndefined()
  h.emitters.get("assets-run")?.({ type: "error", error: "fixture" })
  h.finishes.get("assets-run")?.()
  await Promise.resolve()
  h.manager.retry(id, "assets-retry")
  expect(h.store.latestRequest(id)).toMatchObject({ pageAssetIds: [assetId], kind: "patch" })
  expect(h.store.latestRequest(id)?.imageData).toBeUndefined()
  await Promise.resolve()
  h.emitters.get("assets-retry")?.({ type: "error", error: "fixture" })
  h.finishes.get("assets-retry")?.()
})

describe("managed canvas runs", () => {
  function canvasHarness(options: Partial<DesignRunDependencies> = {}) {
    const h = harness({
      finalize: vi.fn(() => { throw new Error("HTML finalization must not run for canvas") }),
      recoverDraft: vi.fn(() => { throw new Error("Canvas runs do not recover HTML drafts") }),
      ...options
    })
    const id = "ds_canvas"
    const canvas = { source: "blank" as const, revision: 0 }
    h.manager.create({
      id, meta: { id, title: "画布", createdAt: 1, updatedAt: 1, kind: "canvas", canvas },
      state: { ...createDesignState(), canvas }, workspacePath: "/workspace"
    }, false, { source: "blank", revision: 0, baseRevision: null, sha256: "start", cursor: 0, tip: 0, previewRevision: null })
    const start = async (requestId: string, additions: Partial<DesignRunRequest> = {}) => {
      h.manager.patchUi(id, { inputValue: "绘制仪表盘" })
      const snapshot = h.manager.start({ designSessionId: id, requestId, kind: "canvas",
        prompt: "绘制仪表盘", modelId: "custom:intranet", clearComposerOnStart: true,
        submittedUserMessage: { role: "user", content: "绘制仪表盘" }, ...additions })
      expect(snapshot.state.inputValue).toBe("")
      expect(snapshot.state.messages.at(-2)?.id).toBe(requestId)
      await Promise.resolve()
      return { runId: snapshot.activeRunId!, emit: h.emitters.get(requestId)! }
    }
    const commit = (runId: string | undefined, sectionId?: string) => {
      const head = h.store.canvasHead(id)!
      return h.manager.commitCanvas(id, { ...head, runId, sectionId,
        revision: head.revision + 1, baseRevision: head.revision, sha256: "candidate",
        cursor: head.cursor + 1, tip: head.cursor + 1, step: { before: head.revision, after: head.revision + 1 } })
    }
    return { ...h, id, start, commit }
  }

  it("persists document identity and completed sections without echoing the current prompt on retry", async () => {
    const h = canvasHarness()
    const docs = [{ documentId: "doc-id", kind: "requirement" as const, filename: "需求.md", text: "保留明细" }]
    const before = h.manager.get(h.id)
    h.manager.patch(h.id, { messages: [...before.state.messages, { role: "user", content: "保持蓝色" }] })
    const first = await h.start("section-start", { canvasDocuments: docs })
    expect(h.execute.mock.calls[0][0].canvasPreferences).toEqual(["保持蓝色"])
    first.emit({ type: "canvas_plan", canvasSections: ["nav", "details"] })
    h.commit(first.runId, "nav")
    first.emit({ type: "done", canvasOutcome: "partial" })
    expect(h.manager.get(h.id).state).toMatchObject({ generationState: "interrupted",
      canvasRun: { documentIds: ["doc-id"], completedSections: ["nav"], outcome: "partial" } })
    h.finishes.get("section-start")?.()
    await h.manager.waitForCanvas(h.id)
    const retry = h.manager.retry(h.id, "section-retry")
    expect(retry.state.canvasRun).toMatchObject({ documentIds: ["doc-id"], startRevision: 1,
      sections: ["nav", "details"], completedSections: ["nav"] })
    await Promise.resolve()
    expect(h.execute.mock.calls[1][0]).toMatchObject({ canvasDocuments: docs, canvasPreferences: ["保持蓝色"] })
    h.commit(retry.activeRunId!, "details")
    h.emitters.get("section-retry")?.({ type: "done", canvasOutcome: "completed" })
    expect(h.manager.get(h.id).state.canvasRun).toMatchObject({ completedSections: ["nav", "details"], outcome: "completed" })
    h.finishes.get("section-retry")?.()
    await h.manager.waitForCanvas(h.id)
  })

  it("keeps the atomic Goal turn marker on vector canvas runs", async () => {
    const h = canvasHarness()
    const goalTurn = {
      goalId: "goal", activeWindowId: "window", turn: 1,
      baselineArtifactRevision: 0, baselineTweakRevision: 0, baselineCanvasRevision: 0,
      hiddenContinuation: false
    } as const
    const first = await h.start("goal-canvas", { goalTurn })
    expect(h.store.latestRequest(h.id)?.goalTurn).toEqual(goalTurn)
    first.emit({ type: "error", error: "fixture" })
    h.finishes.get("goal-canvas")?.()
    await h.manager.waitForCanvas(h.id)
  })

  it("persists native view and layout plans across a partial retry", async () => {
    const h = canvasHarness()
    const first = await h.start("view-plan")
    first.emit({
      type: "canvas_view_plan",
      canvasViewPlan: {
        version: 1,
        profile: "requirement-prototype",
        items: [{ id: "login", title: "登录页", kind: "screen", dedupeKey: "screen:login", width: 1440, height: 900, presentation: "artboard" }]
      },
      canvasSections: ["login"]
    })
    first.emit({
      type: "canvas_layout_plan",
      canvasLayoutPlan: {
        version: 1,
        pageId: "page",
        baseRevision: 0,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        shells: [{
          viewId: "login",
          parentId: "page",
          title: "登录页",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          contentBounds: { x: 0, y: 0, width: 1440, height: 900 }
        }]
      }
    })
    first.emit({ type: "done", canvasOutcome: "partial" })
    expect(h.manager.get(h.id).state.canvasRun).toMatchObject({
      viewPlan: { items: [{ id: "login" }] },
      layoutPlan: { pageId: "page" },
      sections: ["login"]
    })
    h.finishes.get("view-plan")?.()
    await h.manager.waitForCanvas(h.id)
    const retry = h.manager.retry(h.id, "view-plan-retry")
    expect(retry.state.canvasRun).toMatchObject({
      viewPlan: { items: [{ id: "login" }] },
      layoutPlan: { pageId: "page" }
    })
  })

  it("upgrades a legacy document-only request on retry and keeps its normalized copy on subsequent runs", async () => {
    const h = canvasHarness()
    const { emit } = await h.start("legacy-source", {
      canvasReferences: {
        documents: [{ filename: "需求.docx", text: "同一正文", truncated: true }],
        images: [{ base64: "image-bytes", mimeType: "image/webp" }]
      }
    })
    emit({ type: "error", error: "fixture" })
    h.finishes.get("legacy-source")?.()
    await h.manager.waitForCanvas(h.id)

    const prepare = vi.fn((request: DesignRunRequest) => (request.canvasReferences?.documents ?? []).map((doc) => ({
      ...doc, documentId: "legacy-doc", kind: "requirement" as const
    })))
    h.deps.prepareCanvasDocuments = prepare
    h.manager.retry(h.id, "legacy-upgrade")
    await Promise.resolve()
    expect(h.store.latestRequest(h.id)).toMatchObject({ canvasDocuments: [
      { documentId: "legacy-doc", filename: "需求.docx", text: "同一正文", truncated: true }
    ] })
    expect(h.store.latestRequest(h.id)?.canvasReferences).toMatchObject({
      documents: [{ filename: "需求.docx", text: "同一正文", truncated: true }],
      images: [{ base64: "image-bytes", mimeType: "image/webp" }]
    })
    h.emitters.get("legacy-upgrade")?.({ type: "error", error: "fixture" })
    h.finishes.get("legacy-upgrade")?.()
    await h.manager.waitForCanvas(h.id)
    h.manager.retry(h.id, "legacy-replay")
    await Promise.resolve()
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(h.store.latestRequest(h.id)?.canvasDocuments?.[0].documentId).toBe("legacy-doc")
    h.emitters.get("legacy-replay")?.({ type: "done", canvasOutcome: "inspection" })
    h.finishes.get("legacy-replay")?.()
    await h.manager.waitForCanvas(h.id)
  })

  it("completes with canvas revisions and no HTML output or projection", async () => {
    const h = canvasHarness()
    const { emit, runId } = await h.start("canvas-ready")
    h.commit(runId)
    h.commit(runId)
    emit({ type: "done", canvasSummary: "仪表盘已绘制" })
    const done = h.manager.get(h.id)
    expect(done.activeRunId).toBeNull()
    expect(done.state).toMatchObject({ generationState: "done", html: "",
      canvas: { revision: 2 }, canvasRun: { committedBatches: 2, latestRevision: 2 } })
    expect(done.state.messages.at(-1)?.content).toBe("仪表盘已绘制")
    expect(h.store.pendingProjections()).toEqual([])
    expect(h.deps.finalize).not.toHaveBeenCalled()
    expect(h.deps.recoverDraft).not.toHaveBeenCalled()
  })

  it("uses canvas revisions for artifact telemetry and skips inspection-only runs", async () => {
    const telemetry = {
      sessionCreated: vi.fn(), runStarted: vi.fn(), runFinished: vi.fn(),
      importCompleted: vi.fn(), artifactCommitted: vi.fn(), sessionDeleted: vi.fn()
    } as unknown as DesignModeTelemetry
    const h = canvasHarness({ telemetry })
    const first = await h.start("canvas-inspection")
    first.emit({ type: "done", canvasSummary: "仅检查" })
    h.finishes.get("canvas-inspection")?.()
    await h.manager.waitForCanvas(h.id)
    expect(telemetry.artifactCommitted).not.toHaveBeenCalled()
    const second = await h.start("canvas-commit")
    h.commit(second.runId)
    second.emit({ type: "done", canvasSummary: "已修改" })
    expect(telemetry.artifactCommitted).toHaveBeenCalledOnce()
    expect(telemetry.artifactCommitted).toHaveBeenCalledWith(expect.objectContaining({ artifactRevision: 1, artifactKind: "canvas" }))
  })

  it("keeps live canvas prose out of the timeline and tracks argument-free parallel calls", async () => {
    const h = canvasHarness()
    const { emit } = await h.start("canvas-live")
    emit({ type: "model_activity", activity: { scope: "edit", reasoning: "先绘制" } })
    emit({ type: "token", token: "正在构建画布" })
    emit({ type: "model_activity", activity: { scope: "edit", canvasToolCallChunks: [
      { index: 0, id: "batch", name: "canvas_batch_edit", argumentChars: 500_000 }
    ] } })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.store.get(h.id)?.state.liveOutput).toMatchObject({
      text: "正在构建画布", phase: "tool", canvasToolProgress: { stage: "generating", argumentChars: 500_000 }
    })
    const emitTool = (kind: "tool_call" | "tool_result", id: string, name: string, args?: Record<string, unknown>) =>
      emit({ type: "execution", event: { kind, toolCallId: id, name, args, timestamp: Date.now() } })
    emitTool("tool_call", "batch", "canvas_batch_edit", { operationCount: 2 })
    emitTool("tool_call", "selection", "canvas_get_selection", {})
    emitTool("tool_call", "layout", "canvas_check_layout")
    await vi.advanceTimersByTimeAsync(100)
    expect(h.manager.get(h.id).state.liveOutput?.canvasToolProgress).toMatchObject({ stage: "running", operationCount: 2 })
    emitTool("tool_result", "batch", "canvas_batch_edit")
    await vi.advanceTimersByTimeAsync(100)
    expect(h.manager.get(h.id).state.liveOutput).toMatchObject({ phase: "tool", toolName: "canvas_get_selection" })
    emitTool("tool_result", "selection", "canvas_get_selection")
    await vi.advanceTimersByTimeAsync(100)
    expect(h.manager.get(h.id).state.liveOutput).toMatchObject({ phase: "tool", toolName: "canvas_check_layout" })
    emitTool("tool_result", "layout", "canvas_check_layout")
    await vi.advanceTimersByTimeAsync(100)
    expect(h.manager.get(h.id).state.liveOutput?.phase).toBe("waiting")
    emit({ type: "model_activity", activity: { scope: "answer", reasoning: "已检查" } })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.manager.get(h.id).state.liveOutput?.phase).toBe("thinking")
    emit({ type: "token", token: "画布已完成" })
    emit({ type: "done", canvasSummary: "画布已完成" })
    const { messages, generationMetrics, liveOutput } = h.store.get(h.id)!.state
    expect(generationMetrics?.firstTokenAt).toBeTypeOf("number")
    expect(liveOutput).toBeNull()
    expect(messages.at(-1)).toMatchObject({ content: "画布已完成", reasoning: "先绘制\n\n已检查" })
    expect(messages.at(-1)?.executionEvents?.map(({ kind }) => kind)).not.toContain("assistant_text")
    const eventHistory = JSON.stringify(h.db.exec("SELECT payload FROM design_session_events"))
    expect(eventHistory).not.toMatch(/正在构建画布|canvasToolCallChunks/)
    h.finishes.get("canvas-live")!()
    await h.manager.waitForCanvas(h.id)
  })

  it("stops and retries from the committed revision without counting manual edits", async () => {
    const h = canvasHarness()
    const { emit, runId } = await h.start("partial")
    h.commit(runId)
    h.commit(undefined)
    const stopped = h.manager.stop(h.id)
    expect(stopped.state.canvas?.revision).toBe(2)
    expect(stopped.state.canvasRun?.committedBatches).toBe(1)
    expect(stopped.state.messages.at(-1)?.content).toContain("已保留 1 批修改")
    expect(h.deps.abort).toHaveBeenCalledWith(runId)
    expect(() => h.commit(runId)).toThrow("画布运行已结束")
    emit({ type: "model_activity", activity: { scope: "stopped", reasoning: "迟到的推理" } })
    emit({ type: "token", token: "迟到的输出" })
    emit({ type: "done", canvasSummary: "迟到的结束信号" })
    expect(h.manager.get(h.id).state.generationState).toBe("cancelled")
    expect(h.manager.get(h.id).state.liveOutput).toBeNull()
    expect(h.manager.get(h.id).state.messages.at(-1)?.reasoning).toBeUndefined()
    h.finishes.get("partial")?.()
    await h.manager.waitForCanvas(h.id)
    const canvasTarget = { startRevision: 2, pageId: "page", selectedNodeIds: [] }
    const retried = h.manager.retry(h.id, "retry-canvas", canvasTarget)
    await Promise.resolve()
    expect(retried.state.canvas?.revision).toBe(2)
    expect(retried.state.canvasRun).toMatchObject({ committedBatches: 0, startRevision: 2 })
    expect(h.store.latestRequest(h.id)).toMatchObject({ kind: "canvas", resumeOnly: true, canvasTarget })
    h.emitters.get("retry-canvas")?.({ type: "done" })
    expect(h.manager.get(h.id).state.generationState).toBe("done")
  })

  it("retains committed canvas data on model errors and rejects HTML requests for canvas sessions", async () => {
    const h = canvasHarness()
    expect(() => h.manager.start({ designSessionId: h.id, requestId: "wrong", kind: "agent", prompt: "生成 HTML" }))
      .toThrow("会话类型不匹配")
    const { emit, runId } = await h.start("broken")
    h.commit(runId)
    emit({ type: "error", error: "内网模型暂时不可用" })
    expect(h.manager.get(h.id).state).toMatchObject({ generationState: "error", html: "", canvas: { revision: 1 } })
    expect(h.manager.get(h.id).state.messages.at(-1)?.content).toMatch(/内网模型暂时不可用.*已保留 1 批/)
  })
})


it("applies settings to the next run and retains newer settings when the current run finishes", async () => {
  const h = harness()
  h.create()
  h.create("ds_b")
  h.manager.patchSettings({ id: "ds_a", expectedRevision: 0, patch: { memoryEnabled: true } })
  const emit = await h.start()
  const runtimeSnapshot = (h.deps.execute as unknown as { mock: { calls: [unknown, unknown, unknown, DesignSessionSnapshot][] } }).mock.calls[0][3]
  expect(runtimeSnapshot.settings).toEqual({ memoryEnabled: true, outputStyle: "default" })
  h.manager.patchSettings({ id: "ds_a", expectedRevision: 1, patch: { outputStyle: "concise" } })
  emit({ type: "done", html: "<!DOCTYPE html><html><body>Design</body></html>" })
  expect(h.store.get("ds_a")?.settings).toEqual({ memoryEnabled: true, outputStyle: "concise" })
  expect(h.store.get("ds_b")?.settings).toEqual({ memoryEnabled: false, outputStyle: "default" })
  expect(() => h.manager.patchSettings({ id: "ds_a", expectedRevision: 1, patch: { memoryEnabled: false } })).toThrow("已更新")
})

it("keeps design approvals ordered and ignores a late resolution for a different request", async () => {
  const h = harness()
  h.create()
  await h.start()
  const group = h.manager.createGroup({ title: "审批" })
  h.manager.setSessionGroup("ds_a", group.id)
  const runId = h.manager.get("ds_a").activeRunId!
  h.manager.approvalForRun("ds_a", runId, { _orchestratorRequestId: "commit", operation: "git_commit" })
  h.manager.approvalForRun("ds_a", runId, { _orchestratorRequestId: "push", operation: "git_push" })
  expect(h.manager.get("ds_a").state.pendingApproval?._orchestratorRequestId).toBe("commit")
  expect(h.manager.listGroups().groups[0]).toMatchObject({ childCount: 1, approvalCount: 1, runningCount: 0, unreadCount: 1 })
  h.manager.approvalRemoved("unrelated-request")
  expect(h.manager.get("ds_a").state.pendingApproval?._orchestratorRequestId).toBe("commit")
  h.manager.approvalRemoved("commit")
  expect(h.manager.get("ds_a").state.pendingApproval?._orchestratorRequestId).toBe("push")
  h.manager.approvalRemoved("push")
  expect(h.manager.get("ds_a").state.pendingApproval).toBeNull()
  expect(h.manager.listGroups().groups[0]).toMatchObject({ approvalCount: 0, runningCount: 1 })
})

describe("grouped design run state", () => {
  it("applies every affected row to both caches before publishing metadata, including cold sessions", () => {
    const publishGroups = vi.fn()
    const h = harness({ publishGroups })
    const group = h.manager.createGroup({ title: "一组" })
    expect(publishGroups).toHaveBeenCalledWith({ revision: 1, groups: [expect.objectContaining({ childCount: 0 })] })
    h.create("ds_a")
    h.create("ds_b")
    for (const id of ["ds_a", "ds_b"]) h.manager.setSessionGroup(id, group.id, null)
    const previous = h.manager.get("ds_a")
    const before = h.changes.length
    const publish = h.deps.publish
    h.deps.publish = change => {
      for (const id of ["ds_a", "ds_b"]) {
        expect(h.manager.getSummary(id).meta).toEqual(h.store.get(id)?.meta)
        expect(h.manager.get(id)).toMatchObject({ seq: h.store.get(id)?.seq, meta: h.store.get(id)?.meta })
      }
      publish(change)
    }
    h.manager.reorderSession("ds_b", "ds_a")
    expect(h.changes.slice(before)).toHaveLength(2)
    expect(h.changes.at(-1)).toMatchObject({ id: "ds_a", baseSeq: previous.seq, seq: previous.seq + 1,
      metadataOnly: true, meta: { groupId: group.id, groupPosition: 2 } })
    expect(h.changes.at(-1)?.snapshot).toBeUndefined()
    expect(h.manager.get("ds_a").state).toEqual(previous.state)
    h.manager.dissolveGroup(group.id)
    expect(h.manager.listGroups()).toEqual({ revision: 2, groups: [] })
    expect(publishGroups).toHaveBeenLastCalledWith({ revision: 2, groups: [] })
    const cold = new DesignRunManager(h.store, { ...h.deps, publish })
    const reads = vi.spyOn(h.store, "get")
    cold.setSessionPinned("ds_a", true)
    expect(reads).not.toHaveBeenCalled()
    expect(cold.get("ds_a").meta.pinned).toBe(true)
  })

  it("keeps a buffered run alive across promotion, pin, reorder, movement and dissolution", async () => {
    const h = harness()
    h.create()
    h.create("ds_b")
    const emit = await h.start()
    emit({ type: "token", token: "草稿。" })
    const request = { requestId: "upgrade", id: "ds_a", title: "产品" }
    const group = h.manager.promoteSessionToGroup(request)
    expect(h.manager.promoteSessionToGroup(request).id).toBe(group.id)
    h.manager.setSessionGroup("ds_b", group.id)
    h.manager.setSessionPinned("ds_b", true)
    h.manager.setSessionPinned("ds_a", true)
    h.manager.reorderSession("ds_a", "ds_b")
    const before = h.manager.get("ds_a")
    expect(h.manager.listGroups().groups[0]).toMatchObject({ childCount: 2, runningCount: 1 })
    await vi.advanceTimersByTimeAsync(100)
    const placement = { groupId: group.id, groupPosition: 1, pinned: true }
    expect(h.changes.at(-1)).toMatchObject({ id: "ds_a", seq: before.seq + 1, meta: placement,
      snapshot: { activeRunId: before.activeRunId, meta: placement } })
    expect(h.store.get("ds_a")?.state.messages.at(-1)?.executionEvents?.[0].content).toContain("草稿")
    expect(h.manager.listGroups().groups[0].unreadCount).toBe(1)
    const read = h.manager.get("ds_a").seq
    h.manager.markRead("ds_a", read)
    expect(h.changes.at(-1)).toMatchObject({ metadataOnly: true, baseSeq: read, seq: read + 1,
      lastSeenSeq: read, meta: { unread: false, ...placement } })
    expect(h.manager.listGroups().groups[0].unreadCount).toBe(0)
    emit({ type: "token", token: "继续" })
    h.manager.setSessionGroup("ds_a", null, group.id)
    h.manager.setSessionGroup("ds_a", group.id, null)
    h.manager.dissolveGroup(group.id)
    emit({ type: "done", html: "<html><body>完成</body></html>" })
    expect(h.store.get("ds_a")).toMatchObject({ activeRunId: null, lastSeenSeq: read,
      meta: { groupId: null, groupPosition: 0, pinned: true }, state: { generationState: "done" } })
    expect(h.manager.get("ds_a").meta).toEqual(h.store.get("ds_a")?.meta)
    h.finishes.get("request-a")!()
  })

  it("overlays SQLite membership and the current sequence on an old full snapshot", () => {
    const h = harness()
    const stale = h.create()
    const group = h.manager.createGroup({ title: "new" })
    h.manager.setSessionGroup(stale.id, group.id)
    h.manager.setSessionPinned(stale.id, true)
    const current = h.manager.get(stale.id)
    const result = h.manager["commit"](stale, [{ type: "edited" }])
    expect(result).toMatchObject({ seq: current.seq + 1, meta: { groupId: group.id, pinned: true, groupPosition: 1 } })
    expect(h.manager.getSummary(stale.id).meta).toEqual(result.meta)
    expect(h.changes.at(-1)?.snapshot?.meta).toEqual(result.meta)
    expect(h.store.get(stale.id)?.meta).toEqual(result.meta)
  })

  it("validates initial settings and replays the original creation options after moving", () => {
    const h = harness()
    const group = h.manager.createGroup({ title: "Start" })
    const seed = { id: "ds_first", meta: { id: "ds_first", title: "new", createdAt: 1, updatedAt: 1, pinned: true },
      groupId: group.id, initialSettings: { outputStyle: "learning" as const }, workspacePath: null, state: createDesignState() }
    expect(() => h.manager.create({ ...seed, initialSettings: { memoryEnabled: 1 as never } })).toThrow("设置")
    expect(h.manager.create(seed)).toMatchObject({ meta: { groupId: group.id, pinned: false },
      settings: { outputStyle: "learning", memoryEnabled: false } })
    h.manager.setSessionGroup(seed.id, null)
    expect(h.manager.create(seed).meta.groupId).toBeNull()
    expect(() => h.manager.create({ ...seed, groupId: null })).toThrow("参数不同")
    expect(() => h.manager.create({ ...seed, initialSettings: {} })).toThrow("参数不同")
    expect(h.store.get(seed.id)?.settings?.outputStyle).toBe("learning")
  })
})
