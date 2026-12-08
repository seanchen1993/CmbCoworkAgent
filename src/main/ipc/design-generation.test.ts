import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DesignRunDependencies } from "../services/design/run-manager"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { createDesignState } from "../../shared/managed-design-session"
import type { ManagedStorageMove } from "../../shared/managed-storage-path"
import type {
  DesignRunEvent,
  DesignRunRequest,
  DesignSessionSeed,
  DesignSessionSnapshot,
  TabState
} from "../../shared/managed-design-session"
import { getModelInstance, type createAgentRuntime } from "../agent/runtime"
import { LocalSandbox } from "../agent/local-sandbox"
import { DesignPatchScopeError } from "../services/design/patch-context"
import { DesignPatchLayoutScopeError, type PatchExecutorOptions } from "../services/design/patch-executor"
import {
  DESIGN_CREATION_SYSTEM_PROMPT,
  DESIGN_ITERATION_SYSTEM_PROMPT
} from "../services/design/generation-prompt"

type RuntimeOptions = Parameters<typeof createAgentRuntime>[0]
const referenceImageData = "UklGRhIAAABXRUJQVlA4TAUAAAAvAAAAAAA="
const modelConfig = { id: "test", name: "自定义测试模型", model: "test", apiKey: "test", baseUrl: "http://mock.invalid/v1", maxOutputTokens: 4096 }
const mocks = vi.hoisted(() => ({
  root: "",
  selectedDataRoot: "",
  moves: [] as ManagedStorageMove[],
  marketDownloading: false,
  migrateSeeds: vi.fn((seeds: DesignSessionSeed[]): unknown => seeds),
  chosenWorkspace: "",
  registerUrlImport: vi.fn<(getWorkspace: () => string) => () => boolean>(() => () => false),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  runtime: vi.fn(),
  patch: vi.fn(),
  validate: vi.fn(),
  deps: null as DesignRunDependencies | null,
  snapshot: null as DesignSessionSnapshot | null
}))
vi.mock("electron", () => ({
  ipcMain: {
    on: (name: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(name, handler),
    handle: (name: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(name, handler)
  },
  app: { on: vi.fn(), getPath: () => mocks.root, getAppPath: () => mocks.root },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  dialog: {}
}))
vi.mock("electron-store", () => ({
  default: class {
    get(key: string) {
      return key === "workspacePath" ? mocks.chosenWorkspace || null : null
    }
  }
}))
vi.mock("../storage-management/runtime-location", async (original) => ({
  ...(await original<typeof import("../storage-management/runtime-location")>()),
  windowsStorageLocation: () => ({
    root: mocks.selectedDataRoot || mocks.root,
    source: mocks.selectedDataRoot ? "selection" : "default",
    managedMoves: mocks.moves
  })
}))
vi.mock("../storage", async (original) => ({
  ...(await original<typeof import("../storage")>()),
  getOpenworkDir: () => mocks.root,
  deleteThreadCheckpoint: vi.fn(),
  getCustomModelConfigs: () => [{ id: "test", apiKey: "test" }]
}))
vi.mock("../db", async (original) => ({ ...(await original<typeof import("../db")>()), getDb: vi.fn() }))
vi.mock("../agent/runtime", async (original) => {
  const actual = await original<typeof import("../agent/runtime")>()
  return {
    createAgentRuntime: mocks.runtime,
    closeCheckpointer: vi.fn(),
    getModelInstance: (...args: Parameters<typeof actual.getModelInstance>) =>
      args[0].id === modelConfig.id ? actual.getModelInstance(...args) : {},
    createRetryingFetch: actual.createRetryingFetch
  }
})
vi.mock("../services/design/model-config", () => ({
  getDesignModelConfig: (modelId?: string) => ({ ...modelConfig,
    ref: modelId === "custom:vision-alias" ? "custom:vision-id" : modelId,
    inputModalities: modelId === "custom:vision-alias" ? ["text", "image"] : ["text"]
  })
}))
vi.mock("../agent/approval-decision-broker", () => ({
  approvalDecisionBroker: { subscribePending: vi.fn(), subscribeRemoved: vi.fn() }
}))
vi.mock("../services/design/session-store", () => ({ DesignSessionStore: class {} }))
vi.mock("../services/design/run-manager", () => ({
  DesignRunManager: class {
    constructor(_store: unknown, deps: DesignRunDependencies) {
      mocks.deps = deps
    }
    get() {
      return mocks.snapshot
    }
    hasActiveOperations() { return false }
    create(seed: unknown) { return seed }
    migrate = mocks.migrateSeeds
  }
}))
vi.mock("./design-url-import", () => ({ registerDesignUrlImportHandlers: mocks.registerUrlImport }))
vi.mock("./design-system-library", () => ({ registerDesignSystemLibraryHandlers: vi.fn() }))
vi.mock("./design-market", () => ({ registerDesignMarketHandlers: vi.fn(() => () => mocks.marketDownloading) }))
vi.mock("../services/design/patch-executor", async (original) => ({
  ...(await original<typeof import("../services/design/patch-executor")>()),
  executeDesignPatch: mocks.patch
}))
vi.mock("../services/design/browser-validation-runner", async (original) => ({
  ...(await original<typeof import("../services/design/browser-validation-runner")>()),
  validateDesignBrowserWithRetry: mocks.validate
}))

import { registerDesignHandlers } from "./design"

const baseline =
  '<!DOCTYPE html><html><head><link rel="stylesheet" href="./assets/app.css"><style>body{font-family:Arial;margin:12px}.sidebar{width:180px}</style></head><body><nav id="sidebar">原导航</nav><main><h1>原页面</h1><button id="export">导出</button></main><script>window.originalBehavior=true</script></body></html>'
const edited = baseline.replace('id="export"', 'id="export" onclick="window.exported=true"')
const temporary: string[] = []
let turns: Array<{ options: RuntimeOptions; message: string; draft: string }>
let onTurn: (turn: (typeof turns)[number]) => Promise<void>
let replyText: string
let turnErrors: unknown[]

let designBusy: () => boolean
beforeEach(() => {
  mocks.marketDownloading = false
  vi.clearAllMocks()
  mocks.root = fs.mkdtempSync(path.join(os.tmpdir(), "design-iteration-"))
  mocks.selectedDataRoot = ""
  mocks.moves = []
  mocks.chosenWorkspace = ""
  temporary.push(mocks.root)
  mocks.handlers.clear()
  mocks.validate.mockResolvedValue({ ok: true, issues: [] })
  turns = []
  turnErrors = []
  replyText = "处理已结束"
  onTurn = async () => {}
  mocks.runtime.mockImplementation(async (options: RuntimeOptions) => ({
    stream: async (input: { messages: Array<{ content: string }> }) =>
      (async function* () {
        const message = input.messages[0].content
        const draft = message.match(
          /(?:DESIGN (?:ARTIFACT FILE|CONTINUATION ARTIFACT)|唯一修复目标（文件已存在）：)\n([^\n]+)/
        )?.[1]
        if (!draft) throw new Error("Missing working artifact path")
        const turn = { options, message, draft }
        turns.push(turn)
        try {
          await onTurn(turn)
        } catch (error) {
          turnErrors.push(error)
          throw error
        }
        yield ["values", { messages: [new AIMessage(replyText)] }]
      })()
  }))
  designBusy = registerDesignHandlers()
})
afterEach(() => {
  vi.unstubAllGlobals()
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

async function edit(turn: (typeof turns)[number], before: string, after: string) {
  const sandbox = new LocalSandbox({
    rootDir: mocks.root,
    runId: "iteration-test",
    validateFileWrite: turn.options.validateFileWrite,
    onFileMutation: turn.options.onFileMutation
  })
  await sandbox.read(turn.draft, 0, 10)
  expect((await sandbox.edit(turn.draft, before, after)).error).toBeUndefined()
}

async function run(
  overrides: Partial<DesignRunRequest> = {},
  html = baseline,
  state: Partial<TabState> = {}
) {
  mocks.snapshot = {
    id: "ds_iteration",
    workspacePath: mocks.root,
    state: { html, tweaks: null, artifactRevision: 0, ...state }
  } as DesignSessionSnapshot
  const events: DesignRunEvent[] = []
  await mocks.deps!.execute(
    {
      requestId: "request",
      designSessionId: mocks.snapshot.id,
      kind: "agent",
      isIteration: !!html,
      prompt: "User follow-up instruction: 在原页面上新增导出功能，不要整体重构",
      ...overrides
    },
    "iteration-run",
    (event) => events.push(event),
    mocks.snapshot
  )
  // The IPC handler reports runtime failures as events; fixture assertions must still fail the test.
  if (turnErrors.length) throw turnErrors[0]
  return events
}

async function executeRealPatch(options: PatchExecutorOptions) {
  const actual = await vi.importActual<typeof import("../services/design/patch-executor")>(
    "../services/design/patch-executor"
  )
  return actual.executeDesignPatch(options)
}

function captureModelRequests() {
  const bodies: Array<{
    max_tokens?: number
    max_completion_tokens?: number
    messages: Array<{ role: string; content: unknown }>
  }> = []
  vi.stubGlobal("fetch", vi.fn(async (_input, init?: RequestInit) => {
    const body: (typeof bodies)[number] = JSON.parse(String(init?.body))
    bodies.push(body)
    for (const { content } of body.messages) {
      if (!Array.isArray(content) || !content.some((block) => block.type === "image_url")) continue
      if (content[0]?.type !== "text" || !content[0]?.text ||
        content.some((block) => block.type === "image_url" && "detail" in block.image_url) ||
        (body.max_completion_tokens ?? body.max_tokens) !== modelConfig.maxOutputTokens) {
        return Response.json({ error: { message: "Unsupported vision request shape" } }, { status: 400 })
      }
    }
    const chunk = { id: "test", object: "chat.completion.chunk", model: "test", created: 1,
      choices: [{ index: 0, delta: { role: "assistant", content: baseline.replace("原页面", "测试".repeat(1400)) }, finish_reason: "stop" }]
    }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" }
    })
  }))
  const images = () => (bodies.at(-1)?.messages ?? []).flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((block) => block.type === "image_url") : []
  )
  return { bodies, images }
}

async function sendAgentFixture(options: RuntimeOptions, checkpoint: BaseMessage[], allowImages: boolean) {
  const middleware = options.mainMiddleware?.find((entry) => entry.name === "designReferenceImage")
  if (!middleware?.wrapModelCall) throw new Error("Missing screenshot middleware")
  const client = getModelInstance({ ...modelConfig, inputModalities: allowImages ? ["text", "image"] : ["text"] }, undefined, 1)
  await middleware.wrapModelCall({
    model: client,
    messages: checkpoint,
    systemPrompt: "",
    systemMessage: new SystemMessage(""),
    tools: [],
    state: { messages: checkpoint },
    runtime: { writer: vi.fn(), interrupt: vi.fn(), signal: new AbortController().signal }
  }, async ({ messages }) => {
    for await (const chunk of await client.stream(messages)) expect(chunk).toBeDefined()
    return new AIMessage("")
  })
}

describe("design screenshot delivery", () => {
  it("identifies the selected endpoint after an upstream 400 without retrying or disclosing the response", async () => {
    const fetch = vi.fn(async () => Response.json({
      error: { type: "invalid_request_error", message: `invalid param, echoed image: ${referenceImageData}` }
    }, { status: 400 }))
    vi.stubGlobal("fetch", fetch)

    const events = await run({ kind: "image", imageData: referenceImageData, mimeType: "image/webp",
      prompt: "参照截图", modelId: "custom:vision-alias" }, "")

    const error = events.find((event) => event.type === "error")?.error
    expect(error).toContain("自定义测试模型（test）")
    expect(error).toContain("接口拒绝了图片请求（HTTP 400）")
    expect(error).toContain("点「重试」")
    expect(error).not.toContain(referenceImageData)
    expect(error).not.toContain("invalid param")
    expect(fetch).toHaveBeenCalledOnce()
  })

  it("passes the real direct OpenAI image gate only for an image-capable model", async () => {
    const { bodies, images } = captureModelRequests()
    const request = { kind: "image" as const, imageData: referenceImageData, mimeType: "image/webp", prompt: "参照截图" }
    expect(() => mocks.deps!.validateRequest!({ ...request, requestId: "image", designSessionId: "ds_iteration", modelId: "custom:text" }))
      .toThrow("当前模型不支持图片输入")
    const rejected = await run({ ...request, modelId: "custom:text" }, "")
    expect(rejected).toContainEqual(expect.objectContaining({ type: "error", error: expect.stringContaining("当前模型不支持图片输入") }))
    expect(bodies).toHaveLength(0)

    const accepted = await run({ ...request, modelId: "custom:vision-alias" }, "")
    expect(accepted).toContainEqual(expect.objectContaining({ type: "done" }))
    expect(bodies).toHaveLength(1)
    expect(images()).toEqual([{ type: "image_url", image_url: {
      url: `data:image/webp;base64,${referenceImageData}`
    } }])
    const abort = vi.spyOn(AbortController.prototype, "abort")
    try {
      mocks.handlers.get("design:cancel")!(undefined, "iteration-run")
      expect(abort).not.toHaveBeenCalled()
    } finally {
      abort.mockRestore()
    }
  })

  it("sends only the current agent screenshot and keeps checkpoint messages text-only", async () => {
    const { bodies, images } = captureModelRequests()
    const oldImage = { type: "image_url", image_url: { url: "data:image/png;base64,b2xk" } }
    const history: BaseMessage[] = [new HumanMessage([oldImage]), new HumanMessage([
      { type: "text", text: "保留旧要求" }, oldImage
    ])]
    onTurn = async (turn) => {
      expect(turn.options.modelId).toBe("custom:vision-id")
      const current = new HumanMessage(turn.message)
      for (const checkpoint of [[...history, current], [current]]) {
        await sendAgentFixture(turn.options, checkpoint, true)
        expect(images()).toHaveLength(1)
        expect(images()[0].image_url.url).toMatch(/^data:image\/webp;base64,/)
      }
      expect(bodies[0].messages).toContainEqual(expect.objectContaining({ content: "[历史参考截图已省略]" }))
      expect(bodies[0].messages).toContainEqual(expect.objectContaining({ content: "保留旧要求" }))
      expect(history[0].content).toEqual([oldImage])
      expect(typeof current.content).toBe("string")
      history.push(current)
      await edit(turn, "原页面", "新页面")
    }
    for (let turn = 0; turn < 4; turn++) {
      const result = await run({ modelId: "custom:vision-alias", imageData: referenceImageData, mimeType: "image/webp" })
      expect(result).toContainEqual(expect.objectContaining({ type: "done" }))
    }
    onTurn = async (turn) => {
      expect(turn.options.modelId).toBe("custom:text")
      await sendAgentFixture(turn.options, [...history, new HumanMessage(turn.message)], false)
      expect(images()).toHaveLength(0)
      await edit(turn, "原页面", "仅修改文字")
    }
    expect(await run({ modelId: "custom:text" })).toContainEqual(expect.objectContaining({ type: "done" }))
  })

  it("keeps the current screenshot in fresh artifact recovery but omits it for browser validation repair", async () => {
    const { images } = captureModelRequests()
    mocks.validate.mockResolvedValueOnce({ ok: false, issues: [{ type: "interaction", message: "测试按钮需要修复" }] })
    const imageCounts: number[] = []
    onTurn = async (turn) => {
      await sendAgentFixture(turn.options, [new HumanMessage(turn.message)], true)
      imageCounts.push(images().length)
      if (turn.options.threadId.endsWith("_artifact_recovery_1")) await edit(turn, "原页面", "恢复页面")
      if (turn.options.threadId.endsWith("_repair_1")) await edit(turn, "恢复页面", "已修复页面")
    }
    const result = await run({ modelId: "custom:vision-alias", imageData: referenceImageData, mimeType: "image/webp" })
    expect(result).toContainEqual(expect.objectContaining({ type: "done", html: expect.stringContaining("已修复页面") }))
    expect(imageCounts.slice(0, -1).every((count) => count === 1)).toBe(true)
    expect(turns.some(({ options }) => options.threadId.includes("_artifact_recovery_"))).toBe(true)
    expect(turns.at(-1)?.options.threadId).toMatch(/_repair_\d+$/)
    expect(imageCounts.at(-1)).toBe(0)
  })
})

describe("default Design storage", () => {
  it("blocks storage migration during a design market download", () => {
    expect(designBusy()).toBe(false)
    mocks.marketDownloading = true
    expect(designBusy()).toBe(true)
    mocks.marketDownloading = false
    expect(designBusy()).toBe(false)
  })

  const invoke = (name: string, ...args: unknown[]) =>
    mocks.handlers.get("design:" + name)!({}, ...args)
  const seed = (id: string, workspacePath?: string) => ({
    id,
    meta: {},
    state: { html: baseline },
    workspacePath
  })

  it("preserves the original profile fallback before a storage selection", () => {
    expect(invoke("preferred-workspace")).toBeNull()
    expect(mocks.registerUrlImport.mock.calls[0][0]()).toBe(mocks.root)
    expect(invoke("session-create", seed("ds_original"))).toMatchObject({
      workspacePath: mocks.root
    })
    expect(invoke("save-variant", "original", baseline)).toMatchObject({
      filePath: expect.stringContaining(path.join(mocks.root, "design-variants") + path.sep)
    })
  })

  it.skipIf(process.platform !== "win32")(
    "writes new sessions, imports and variants to the selected data volume while reopening profile-backed seeds",
    async () => {
      const oldEntry = path.join(mocks.root, ".cmb-design", "ds_legacy_design-main", "index.html")
      fs.mkdirSync(path.dirname(oldEntry), { recursive: true })
      fs.writeFileSync(oldEntry, baseline)
      mocks.selectedDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "design-selected-"))
      temporary.push(mocks.selectedDataRoot)
      const workspace = path.join(mocks.selectedDataRoot, "design-workspace")
      expect(invoke("preferred-workspace")).toBe(workspace)
      expect(mocks.registerUrlImport.mock.calls[0][0]()).toBe(workspace)
      expect(invoke("session-create", seed("ds_new"))).toMatchObject({ workspacePath: workspace })
      const output = path.join(workspace, ".cmb-design", "ds_new_design-main", "index.html")
      expect(invoke("save-artifact", { tabId: "ds_new_design-main", html: edited })).toMatchObject({
        success: true,
        filePath: output
      })
      expect(fs.readFileSync(output, "utf8")).toBe(edited)
      expect(invoke("save-variant", "current", edited)).toMatchObject({
        filePath: expect.stringContaining(path.join(workspace, "design-variants") + path.sep)
      })
      const staged = (await invoke("stage-import-package", { filePath: oldEntry })) as {
        success: boolean
        stageId: string
      }
      expect(staged.success).toBe(true)
      expect(fs.readdirSync(path.join(workspace, ".cmb-design"))).toContain(
        ".import-staging-" + staged.stageId
      )
      await mocks.handlers.get("design:cancel-import-package")!(
        { sender: { id: 0 } },
        { stageId: staged.stageId }
      )
      expect(invoke("sessions-migrate", [seed("ds_legacy")])).toMatchObject([
        {
          workspacePath: mocks.root,
          state: { html: baseline, artifactPath: oldEntry }
        }
      ])
      expect(invoke("read-artifact-file", { filePath: oldEntry })).toMatchObject({
        success: true,
        html: baseline
      })
      expect(invoke("read-artifact", { tabId: "ds_legacy_design-main" })).toMatchObject({
        success: true,
        filePath: oldEntry,
        html: baseline
      })
      expect(
        invoke("read-artifact", { tabId: "ds_legacy_design-main", workspacePath: workspace })
      ).toMatchObject({ success: false })
      expect(fs.readdirSync(path.join(mocks.root, ".cmb-design"))).toEqual([
        "ds_legacy_design-main"
      ])

      mocks.chosenWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "design-explicit-"))
      temporary.push(mocks.chosenWorkspace)
      expect(invoke("preferred-workspace")).toBe(mocks.chosenWorkspace)
      expect(invoke("session-create", seed("ds_external"))).toMatchObject({
        workspacePath: mocks.chosenWorkspace
      })
      expect(invoke("session-create", seed("ds_explicit", mocks.root))).toMatchObject({
        workspacePath: mocks.root
      })
    }
  )

  it.skipIf(process.platform !== "win32")(
    "imports legacy renderer sessions from retired roots before projecting them into SQLite",
    async () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), "design-late-import-"))
      temporary.push(temp)
      const source = path.join(temp, "offline")
      const target = path.join(temp, "active")
      const external = path.join(temp, "checkout")
      mocks.selectedDataRoot = target
      mocks.moves = [{ source, target, legacyRequirementsPromoted: true }]
      const id = "ds_historic"
      const oldWorkspace = path.join(source, "designworkbench", "requirements", "req-7")
      const workspace = path.join(target, "requirements", "req-7")
      const entry = (base: string, name: string, artifactId = id) =>
        path.join(base, ".cmb-design", artifactId + "_design-main", name)
      const oldHtml = entry(oldWorkspace, "index.html")
      const oldDraft = entry(oldWorkspace, ".draft-1.html")
      const html = entry(workspace, "index.html")
      const draft = entry(workspace, ".draft-1.html")
      const attachment = path.join(source, "project-workspaces", "demo", "brief.md")
      const userText = "Keep this historic path in prose: " + oldHtml
      const legacy = (name: string, filePath: string) => ({
        id: name,
        workspacePath: mocks.root,
        meta: { id: name, title: userText, createdAt: 1, updatedAt: 2, artifactPath: filePath },
        state: { ...createDesignState(), artifactPath: filePath, html: "stale renderer preview" }
      })
      const profileSeed = legacy("ds_profile", entry(mocks.root, "index.html", "ds_profile"))
      const externalSeed = legacy("ds_external", entry(external, "index.html", "ds_external"))
      for (const file of [
        html,
        draft,
        profileSeed.state.artifactPath,
        externalSeed.state.artifactPath
      ]) {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, baseline)
      }
      const state = legacy(id, oldHtml)
      const unstarted = {
        id: "ds_unstarted",
        meta: { id: "ds_unstarted", title: "", createdAt: 1, updatedAt: 1 },
        workspacePath: mocks.root,
        state: { ...createDesignState(), creationSelection: { workspacePath: oldWorkspace } }
      }
      const incoming = {
        ...state,
        state: {
          ...state.state,
          artifactMetadata: { htmlPath: oldHtml, skillPath: path.join(source, "skills", "kit") },
          attachedFiles: [{ filePath: attachment }, { filePath: path.join(external, "notes.md") }],
          draftPreview: { runId: "r", revision: 1, html: baseline, draftPath: oldDraft },
          messages: [
            {
              id: "m",
              role: "assistant",
              content: userText,
              executionEvents: [
                { kind: "tool_call", name: "write_file", args: { file_path: oldDraft } }
              ]
            }
          ]
        }
      }
      const { DesignRunManager } = await vi.importActual<
        typeof import("../services/design/run-manager")
      >("../services/design/run-manager")
      const { DesignSessionStore } = await vi.importActual<
        typeof import("../services/design/session-store")
      >("../services/design/session-store")
      const db = new NativeSqliteAdapter(new DatabaseSync(path.join(target, "design.sqlite")))
      try {
        const store = new DesignSessionStore(db)
        const manager = new DesignRunManager(store, mocks.deps!)
        mocks.migrateSeeds.mockImplementationOnce((seeds) => manager.migrate(seeds))
        invoke("sessions-migrate", [
          incoming,
          profileSeed,
          unstarted,
          { ...externalSeed, state: { ...externalSeed.state, artifactPath: undefined } }
        ])
        const saved = store.get(id)!
        expect(saved).toMatchObject({
          workspacePath: workspace,
          meta: { artifactPath: html, title: userText },
          state: {
            artifactPath: html,
            html: baseline,
            draftPreview: { draftPath: draft },
            artifactMetadata: { htmlPath: html, skillPath: path.join(target, "skills", "kit") },
            attachedFiles: [
              { filePath: path.join(target, "project-workspaces", "demo", "brief.md") },
              { filePath: path.join(external, "notes.md") }
            ],
            messages: [{ content: userText, executionEvents: [{ args: { file_path: draft } }] }]
          }
        })
        expect(store.get("ds_profile")).toMatchObject({
          workspacePath: mocks.root,
          state: { html: baseline, artifactPath: profileSeed.state.artifactPath }
        })
        expect(store.get("ds_external")).toMatchObject({
          workspacePath: external,
          state: { html: baseline, artifactPath: externalSeed.state.artifactPath }
        })
        expect(store.get("ds_unstarted")).toMatchObject({
          workspacePath: workspace,
          state: { creationSelection: { workspacePath: workspace } }
        })
        expect(
          invoke("save-artifact-file", {
            workspacePath: saved.workspacePath,
            filePath: saved.state.artifactPath,
            html: edited
          })
        ).toMatchObject({ success: true, filePath: html })
        expect(fs.readFileSync(html, "utf8")).toBe(edited)
        // A process can exit after the database commits a new revision and before its projection.
        const pendingHtml = edited.replace("</body>", "<p>pending projection</p></body>")
        store.save({ ...saved, state: { ...saved.state, html: pendingHtml, artifactRevision: 2 } }, [])
        expect(store.pendingProjections()).toEqual([{ id, revision: 2 }])
        new DesignRunManager(store, mocks.deps!)
        expect(store.pendingProjections()).toEqual([])
        expect(fs.readFileSync(html, "utf8")).toContain("<p>pending projection</p>")
        expect(fs.readFileSync(profileSeed.state.artifactPath, "utf8")).toBe(baseline)
        expect(fs.existsSync(source)).toBe(false)
      } finally {
        db.close()
      }
    }
  )

  it.skipIf(process.platform !== "win32")(
    "protects an external variant directory linked under the selected root",
    () => {
      mocks.selectedDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "design-selected-"))
      temporary.push(mocks.selectedDataRoot)
      const workspace = invoke("preferred-workspace") as string
      const external = fs.mkdtempSync(path.join(os.tmpdir(), "design-external-"))
      temporary.push(external)
      fs.symlinkSync(external, path.join(workspace, "design-variants"), "junction")
      expect(() => invoke("save-variant", "current", baseline)).toThrow("不是普通目录")
      expect(fs.readdirSync(external)).toEqual([])
    }
  )
})

describe("existing page generation", () => {
  it("shows the model's candidate summary before local patch validation", async () => {
    mocks.patch.mockImplementationOnce(async (options: PatchExecutorOptions) => {
      options.onProposal!("将标题字号调整为 24px")
      options.status({ phase: "validating", message: "正在校验局部修改与页面交互" })
      return { candidate: { html: baseline, patch: { summary: "将标题字号调整为 24px" } } }
    })
    const events = await run({
      kind: "patch",
      patch: { targets: [], variationId: null, artifactRevision: 0 }
    })
    const responseIndex = events.findIndex((event) => event.type === "token")
    expect(events[responseIndex]).toMatchObject({ token: "候选修改：将标题字号调整为 24px\n" })
    expect(events[responseIndex].displayText).not.toBe(false)
    expect(responseIndex).toBeLessThan(events.findIndex((event) => event.patchStatus?.phase === "validating"))
    expect(events.some((event) => event.type === "done")).toBe(true)
  })

  it("edits a restored page through the sandbox without loading creation guidance", async () => {
    onTurn = async (turn) => {
      expect(fs.readFileSync(turn.draft, "utf8")).toBe(baseline)
      expect(turn.options.extraSystemPrompt).toBe(DESIGN_ITERATION_SYSTEM_PROMPT)
      expect(turn.options.baseSystemPrompt).toContain("editing the user's existing")
      expect(turn.options.blockedToolNames).toEqual(
        expect.arrayContaining(["write_file", "execute", "code_exec"])
      )
      expect(
        turn.options.validateFileWrite!(path.join(mocks.root, "other.html"), edited)
      ).toContain("仅修改当前页面草稿")
      expect(turn.message).not.toContain("small closed scaffold")
      await edit(
        turn,
        '<button id="export">',
        '<button id="export" onclick="window.exported=true">'
      )
    }
    const events = await run({}, baseline, {
      sourceInfo: { kind: "import_url", label: "原页面", detail: "https://example.com/original" }
    })
    expect(turns).toHaveLength(1)
    expect(events.find((event) => event.type === "done")?.html).toBe(edited)
    expect(
      fs.readFileSync(
        path.join(mocks.root, ".cmb-design/ds_iteration_design-main/index.html"),
        "utf8"
      )
    ).toContain("window.originalBehavior=true")
  })

  it("keeps the same editing contract when a local patch needs new behavior", async () => {
    mocks.patch.mockRejectedValue(new DesignPatchScopeError("需要新增业务行为"))
    onTurn = (turn) => edit(turn, "导出</button>", "导出报表</button>")
    const events = await run({
      kind: "patch",
      patch: { targets: [], variationId: null, artifactRevision: 0 }
    })
    expect(events.some((event) => event.patchStatus?.phase === "expanding")).toBe(true)
    expect(turns[0].options.extraSystemPrompt).toBe(DESIGN_ITERATION_SYSTEM_PROMPT)
    expect(events.some((event) => event.type === "done")).toBe(true)
  })

  it("falls back to full editing for runtime-only annotation targets while retaining the notes", async () => {
    mocks.patch.mockImplementationOnce(executeRealPatch)
    const html = baseline.replace(
      "window.originalBehavior=true",
      `window.originalBehavior=true;document.querySelector("main").insertAdjacentHTML("beforeend", '<button class="example-question">联动代发是什么？</button>')`
    )
    const prompt = "用户通过 Comment 模式标注：[1] 元素 button.example-question（联动代发是什么？；坐标 x:1250,y:700）：示例问改成 popup"
    onTurn = async (turn) => {
      expect(turn.message).toContain(prompt)
      expect(fs.readFileSync(turn.draft, "utf8")).toBe(html)
      await edit(turn, "导出</button>", "导出报表</button>")
    }
    const events = await run({
      kind: "patch",
      prompt,
      patch: {
        targets: [{ artifactRevision: 0, selector: "button.example-question", tagName: "button", text: "联动代发是什么？", instruction: "示例问改成 popup" }],
        variationId: null,
        artifactRevision: 0
      }
    }, html)
    expect(turns).toHaveLength(1)
    expect(events.some((event) => event.patchStatus?.phase === "expanding")).toBe(true)
    expect(events.find((event) => event.type === "patch_metrics")?.patchMetrics).toMatchObject({ modelCalls: 0 })
    expect(events.some((event) => event.type === "error")).toBe(false)
    expect(events.find((event) => event.type === "done")?.html).toBe(
      html.replace("导出</button>", "导出报表</button>")
    )
  })

  it.each<{
    name: string
    patch: NonNullable<DesignRunRequest["patch"]>
    html?: string
    message: string
  }>([
    { name: "stale requests", patch: { artifactRevision: 1, variationId: null, targets: [] }, message: "设计版本已更新" },
    { name: "stale annotations", patch: { artifactRevision: 0, variationId: null, targets: [{ artifactRevision: 1, selector: "#export" }] }, message: "标记属于旧版本" },
    { name: "wrong variations", patch: { artifactRevision: 0, variationId: "a", targets: [{ selector: "#export" }] }, message: "目标" },
    { name: "ambiguous targets", patch: { artifactRevision: 0, variationId: null, targets: [{ tagName: "button", text: "导出" }] }, html: baseline.replace("</main>", "<button>导出</button></main>"), message: "目标不唯一" },
    { name: "missing anchors", patch: { artifactRevision: 0, variationId: null, targets: [{}] }, message: "无法定位该标记" }
  ])("does not fall back to full editing for $name", async ({ patch, html, message }) => {
    mocks.patch.mockImplementationOnce(executeRealPatch)
    await expect(run({ kind: "patch", patch }, html)).rejects.toThrow(message)
    mocks.patch.mockImplementationOnce(executeRealPatch)
    await expect(run({
      kind: "patch",
      patch: { ...patch, targets: [{ tagName: "button", text: "运行时示例问" }, ...patch.targets] }
    }, html)).rejects.toThrow(message)
    expect(mocks.runtime).not.toHaveBeenCalled()
  })

  it("continues exhausted layout repairs with the original feature request and responsive guidance", async () => {
    const issue = "修改产生横向溢出：parent:controls（视口 390px；父容器 module 宽 82px）"
    mocks.patch.mockRejectedValue(new DesignPatchLayoutScopeError([issue]))
    onTurn = async (turn) => {
      expect(fs.readFileSync(turn.draft, "utf8")).toBe(baseline)
      expect(turn.message).toContain("在原页面上新增导出功能，不要整体重构")
      expect(turn.message).toContain(issue)
      expect(turn.message).toContain("自动换行、扩大可用宽度并让高度随内容增长")
      expect(turn.message).toContain("仅调整相关模块及必要的父容器布局")
      await edit(turn, "导出</button>", "导出报表</button>")
    }
    const events = await run({
      kind: "patch",
      patch: { targets: [], variationId: null, artifactRevision: 0 }
    })
    expect(turns).toHaveLength(1)
    expect(turns[0].options.extraSystemPrompt).toBe(DESIGN_ITERATION_SYSTEM_PROMPT)
    expect(events.some((event) => event.patchStatus?.phase === "expanding")).toBe(true)
    expect(events.some((event) => event.type === "error")).toBe(false)
    expect(events.find((event) => event.type === "done")?.html).toBe(
      baseline.replace("导出</button>", "导出报表</button>")
    )
  })

  it("never accepts a seeded but unedited page and preserves the editing contract on recovery", async () => {
    // Returning replacement HTML in chat must not bypass edits to the working file.
    replyText = baseline.replace("原页面", "聊天中重新生成的页面")
    const events = await run()
    expect(events.some((event) => event.type === "done")).toBe(false)
    expect(mocks.validate).not.toHaveBeenCalled()
    const recovery = turns.filter((turn) => turn.message.includes("[Artifact edit recovery]"))
    expect(recovery).toHaveLength(2)
    expect(new Set(recovery.map((turn) => turn.draft)).size).toBe(2)
    for (const turn of turns) {
      expect(turn.options.extraSystemPrompt).toBe(DESIGN_ITERATION_SYSTEM_PROMPT)
      expect(fs.readFileSync(turn.draft, "utf8")).toBe(baseline)
      expect(turn.message).not.toContain("Create it with write_file")
    }
  })

  it("seeds from a source file when no inline HTML is supplied", async () => {
    const source = path.join(mocks.root, "imported.html")
    fs.writeFileSync(source, baseline)
    onTurn = async (turn) => {
      expect(fs.readFileSync(turn.draft, "utf8")).toBe(baseline)
      await edit(turn, "导出</button>", "导出报表</button>")
    }
    const events = await run({ isIteration: true, sourceArtifactPath: source }, "")
    expect(events.find((event) => event.type === "done")?.html).toBe(
      baseline.replace("导出</button>", "导出报表</button>")
    )
    expect(fs.readFileSync(source, "utf8")).toBe(baseline)
  })

  it("rejects tracked writes that leave a file-only source unchanged", async () => {
    const source = path.join(mocks.root, "imported.html")
    fs.writeFileSync(source, baseline)
    onTurn = (turn) => edit(turn, "</html>", "</html>\n")
    const events = await run({ isIteration: true, sourceArtifactPath: source }, "")
    expect(events.some((event) => event.type === "done")).toBe(false)
    expect(mocks.validate).not.toHaveBeenCalled()
    expect(events.some((event) => event.type === "error")).toBe(true)
  })

  it("finishes an interrupted edit in the same draft while retaining the latest changes", async () => {
    const partial = baseline.replace("<body>", '<body data-design-build="building">')
    onTurn = async (turn) => {
      if (turns.length === 1) await edit(turn, "<body>", '<body data-design-build="building">')
      else {
        expect(fs.readFileSync(turn.draft, "utf8")).toBe(partial)
        expect(turn.draft).toBe(turns[0].draft)
        expect(turn.message).toContain("Edit this file in place")
        await edit(turn, ' data-design-build="building"', ' data-export-enabled="true"')
      }
    }
    const events = await run()
    expect(turns).toHaveLength(2)
    expect(events.some((event) => event.type === "done")).toBe(true)
  })

  it("permits an explicitly requested redesign through the existing working file", async () => {
    onTurn = (turn) => edit(turn, "margin:12px", "margin:32px")
    const events = await run({ prompt: "请重新设计整体布局，加大页面留白" })
    expect(turns[0].options.extraSystemPrompt).toContain(
      "only when the user explicitly requests it"
    )
    expect(events.find((event) => event.type === "done")?.html).toContain("margin:32px")
  })

  it("retains scaffold creation for a new page", async () => {
    onTurn = async (turn) => {
      expect(fs.existsSync(turn.draft)).toBe(false)
      expect(turn.options.extraSystemPrompt).toBe(DESIGN_CREATION_SYSTEM_PROMPT)
      expect(turn.options.blockedToolNames).not.toContain("write_file")
      expect(turn.options.validateFileWrite!(turn.draft, baseline)).toBeUndefined()
      fs.writeFileSync(turn.draft, baseline)
      turn.options.onFileMutation!(turn.draft, "write")
    }
    expect((await run({ prompt: "创建一个页面" }, "")).some((event) => event.type === "done")).toBe(
      true
    )
  })

  it("creates a new design from reference inputs without seeding or freezing the reference page", async () => {
    const referenceFile = path.join(mocks.root, "reference.html")
    fs.writeFileSync(referenceFile, baseline)
    const generated = baseline.replace("margin:12px", "margin:48px").replace("原页面", "新产品设计")
    onTurn = async (turn) => {
      expect(fs.existsSync(turn.draft)).toBe(false)
      expect(turn.options.extraSystemPrompt).toBe(DESIGN_CREATION_SYSTEM_PROMPT)
      expect(turn.options.extraSystemPrompt).toContain("not an existing canvas to edit or preserve")
      expect(turn.options.blockedToolNames).not.toContain("write_file")
      expect(turn.options.validateFileWrite!(turn.draft, generated)).toBeUndefined()
      fs.writeFileSync(turn.draft, generated)
      turn.options.onFileMutation!(turn.draft, "write")
    }
    const events = await run(
      {
        prompt: `参考此页面制作新的产品介绍，可以调整布局和风格。\n参考页面：${referenceFile}\n${baseline}`
      },
      "",
      {
        attachedFiles: [
          {
            filename: "reference.html",
            filePath: referenceFile,
            sourceUrl: "https://example.com/reference",
            content: baseline,
            mimeType: "text/html",
            size: Buffer.byteLength(baseline),
            truncated: false
          }
        ]
      }
    )
    expect(events.find((event) => event.type === "done")?.html).toBe(generated)
    expect(fs.readFileSync(referenceFile, "utf8")).toBe(baseline)
  })

  it("uses the user's own canvas as the baseline when adding a page reference to an existing design", async () => {
    const reference = baseline.replace("原页面", "参考页面").replace("margin:12px", "margin:64px")
    const referenceFile = path.join(mocks.root, "reference.html")
    fs.writeFileSync(referenceFile, reference)
    onTurn = async (turn) => {
      expect(fs.readFileSync(turn.draft, "utf8")).toBe(baseline)
      expect(turn.options.extraSystemPrompt).toBe(DESIGN_ITERATION_SYSTEM_PROMPT)
      expect(turn.options.extraSystemPrompt).toContain(
        "Attached reference pages are read-only guidance"
      )
      expect(turn.message).toContain(reference)
      expect(turn.options.validateFileWrite!(referenceFile, edited)).toContain("仅修改当前页面草稿")
      await edit(turn, "导出</button>", "导出报表</button>")
    }
    const events = await run(
      { prompt: `参考页面的导出入口，给我的当前页面添加导出功能，保留当前风格。\n${reference}` },
      baseline,
      {
        attachedFiles: [
          {
            filename: "reference.html",
            filePath: referenceFile,
            sourceUrl: "https://example.com/reference",
            content: reference,
            mimeType: "text/html",
            size: Buffer.byteLength(reference),
            truncated: false
          }
        ]
      }
    )
    expect(events.find((event) => event.type === "done")?.html).toBe(
      baseline.replace("导出</button>", "导出报表</button>")
    )
    expect(fs.readFileSync(referenceFile, "utf8")).toBe(reference)
  })
})
