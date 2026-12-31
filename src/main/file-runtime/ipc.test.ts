import { RuntimeFailure } from "./failure"
import { FileModelError } from "../models/model-fetch-error"
import { runAdmittedTool, waitForToolApproval } from "../agent/tool-admission"
import { AsyncRWLock } from "../agent/async-lock"
import { runDirect } from "./direct"
import { enterFileTask, leaveFileTask } from "./lifecycle"
import { TurnSnapshots } from "./trust"
import { it, expect, vi, afterEach } from "vitest"
import { join } from "node:path"
import { EventEmitter } from "node:events"
import type { BrowserWindow, IpcMain } from "electron"
import { invalidateSidebarSession } from "../services/sidebar-session"
import { bindFileWindow, executeTask, registerFileRuntime } from "./ipc"
import { randomUUID } from "node:crypto"
const f = vi.hoisted(() => ({
  user: vi.fn(),
  discover: vi.fn(),
  confirm: vi.fn(),
  pick: vi.fn(),
  send: vi.fn(),
  run: vi.fn(),
  mode: "none",
  yolo: false,
  save: vi.fn(),
  deliver: vi.fn(),
  packaged: true,
  path: vi.fn(),
  policy: {},
  hooks: [] as string[],
  model: { model: "x", ref: "ref", baseUrl: "https://example.invalid" }
}))
vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return f.packaged
    },
    getPath: () => "profile"
  },
  BrowserWindow: { fromWebContents: (webContents: unknown) => ({ webContents }) },
  dialog: { showMessageBox: f.confirm, showOpenDialog: f.pick, showSaveDialog: f.save }
}))
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  existsSync: (file: string) => {
    f.path(file)
    return true
  }
}))
vi.mock("../storage", () => ({
  getEnabledHooks: () => f.hooks,
  getWindowsSandboxMode: () => f.mode,
  getYoloMode: () => f.yolo,
  getUserInfo: () => f.user() ?? null,
  getDisabledSkillRuntimePolicy: () => f.policy,
  getSkillsDir: () => "builtin",
  getSkillsSources: () => []
}))
vi.mock("../models/registry", () => ({ getModelConfigByRef: () => f.model }))
vi.mock("../models/attachment-route", () => ({ attachmentRouteFingerprint: () => f.model.baseUrl }))
vi.mock("../models/document-tools", () => ({ documentToolsFor: () => "text" }))
vi.mock("./platform", () => ({ canRunFileProgram: () => true }))
vi.mock("./runner", () => ({
  runFileProgram: f.run,
  programErrorCode: (error: Error) => error.message,
  outputFormats: ["txt"]
}))
vi.mock("./environment", () => ({
  resolveRuntime: async () => ({ generation: "v1" }),
  signedGeneration: async () => "v1",
  createRuntimeDiscovery: () => ({
    discover: f.discover,
    current: async () => ({ modules: {}, generation: "v1", available: {} }),
    enable: vi.fn()
  })
}))
vi.mock("./delivery", () => ({ recoverDeliveries: async () => {}, deliverOnce: f.deliver }))
vi.mock("./skills", () => ({ fileSkills: async () => ({ text: "", load: async () => {} }) }))
vi.mock("./transport", () => ({ privateCompletion: () => f.send }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  f.hooks = []
  f.packaged = true
  f.yolo = false
  f.mode = "none"
  f.model.baseUrl = "https://example.invalid"
})
function setup() {
  vi.stubGlobal("process", Object.assign(Object.create(process), { resourcesPath: "test" }))
  const handlers = new Map()
  let trusted = true
  registerFileRuntime(
    {
      handle: (name: string, callback: unknown) => handlers.set(name, callback)
    } as unknown as IpcMain,
    () => trusted
  )
  const sender = new EventEmitter()
  const id = randomUUID()
  f.run.mockResolvedValue({ report: true })
  return {
    sender,
    deny: () => {
      trusted = false
    },
    download: (token: string, client = sender) =>
      handlers.get("file-runtime:download")({ sender: client }, token),
    available: () => handlers.get("file-runtime:available")({ sender }),
    invoke: (op = "select", task = id, client = sender) =>
      handlers.get("file-runtime:action")({ sender: client }, { id: task, op, model: "ref", prompt: "test" })
  }
}
const identity = { sapId: "12345678", ystId: "123456", originOrgId: "test", ystIdToken: "fixture-first" }
const refreshed = { ...identity, ystIdToken: "fixture-second" }

it("keeps a project grant across token rotation, but never across a reload or a session change", () => {
  const webContents = { mainFrame: {}, isDestroyed: () => false }
  const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow
  f.user.mockReturnValue(identity)
  const check = bindFileWindow(win, () => win)
  f.user.mockReturnValue(refreshed)
  expect(check).not.toThrow()
  invalidateSidebarSession() // logout and login again between calls, even with the same account
  expect(check).toThrow(/登录会话/)
  const next = bindFileWindow(win, () => win)
  webContents.mainFrame = {}
  expect(next).toThrow(/页面已变化/)
  expect(bindFileWindow(win, () => null)).toThrow(/窗口已关闭/)
})

it("supports access-token-only refresh without accepting a lost or unidentified login", () => {
  const webContents = { mainFrame: {}, isDestroyed: () => false }
  const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow
  const bind = () => bindFileWindow(win, () => win)
  f.user.mockReturnValue({ ystId: "123456", ystIdToken: "first" })
  const fromId = bind()
  f.user.mockReturnValue({ ystId: "123456", ystAccessToken: "second" })
  expect(fromId).not.toThrow()
  const fromAccess = bind()
  f.user.mockReturnValue({ ystId: "123456", ystAccessToken: "third" })
  expect(fromAccess).not.toThrow()
  f.user.mockReturnValue({ ystId: "123456", ystAccessToken: " " })
  expect(fromAccess).toThrow(/登录会话/)
  f.user.mockReturnValue({ ystAccessToken: "alone" })
  expect(bind()).toThrow(/登录身份/)
})

it.each([
  ["logout", null],
  ["switch", { ...identity, sapId: "87654321" }],
  ["organization", { ...identity, originOrgId: "other" }],
  ["lost credential", { ...identity, ystIdToken: "" }],
  ["unknown owner", { ystIdToken: "fixture-only" }]
])("rejects %s before returning a standalone answer", async (_name, user) => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  f.yolo = true
  f.user.mockReturnValue(identity)
  f.send.mockImplementationOnce(async () => {
    f.user.mockReturnValue(user)
    return { choices: [{ finish_reason: "stop", message: { content: "private answer" } }] }
  })
  const result = await h.invoke("generate")
  expect(result).toMatch(/登录会话|登录身份/)
  expect(result).not.toMatch(/private answer|fixture|窗口/)
})

it("keeps a pending file picker independent and scopes cancellation to its sender and ID", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  f.confirm.mockResolvedValue({ response: 1 })
  f.send.mockResolvedValue({ choices: [{ finish_reason: "stop", message: { content: "second" } }] })
  let finish!: (result: { canceled: boolean }) => void
  f.pick.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  const first = randomUUID()
  const waiting = h.invoke("select", first)
  await vi.waitFor(() => expect(f.pick).toHaveBeenCalledOnce())
  try {
    expect(await h.invoke("generate", first)).toContain("正在执行")
    await h.invoke("cancel", first, new EventEmitter())
    expect(f.confirm.mock.calls[0][1].signal.aborted).toBe(false)
    expect(await h.invoke("generate")).toContain("second")
    expect(enterFileTask()).toBe(true)
    try {
      expect(enterFileTask()).toBe(true)
      leaveFileTask()
    } finally { leaveFileTask() }
  } finally {
    finish({ canceled: true })
    expect(await waiting).toContain("已取消")
  }
  expect(await h.invoke("generate", first)).toContain("second")
})

it("accepts a token refresh during a standalone model request", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  f.yolo = true
  f.user.mockReturnValue(identity)
  f.send.mockImplementationOnce(async () => {
    f.user.mockReturnValue(refreshed)
    return { choices: [{ finish_reason: "stop", message: { content: "done" } }] }
  })
  expect(await h.invoke("generate")).toContain("done")
})

it("requires on-demand mode and a trusted sender", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "0")
  const h = setup()
  expect(h.available()).toBe(false)
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  expect(h.available()).toBe(true)
  h.deny()
  await h.invoke()
  expect(f.run).not.toHaveBeenCalled()
})
it("never falls back to generation after declining consent, failed selection or a route change", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  f.confirm.mockResolvedValueOnce({ response: 0 }).mockResolvedValue({ response: 1 })
  await h.invoke()
  expect(f.pick).not.toHaveBeenCalled()
  f.pick.mockResolvedValue({ canceled: false, filePaths: [] })
  await h.invoke()
  f.confirm.mockImplementation(() => {
    f.model.baseUrl = "https://other.invalid"
    return { response: 1 }
  })
  await h.invoke("generate")
  expect(f.send).not.toHaveBeenCalled()
  expect(h.sender.eventNames()).toEqual([])
})
it("preserves the safe launch stage for standalone and direct jobs", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  f.confirm.mockResolvedValue({ response: 1 })
  const failure = new RuntimeFailure("start", "EACCES")
  f.discover.mockRejectedValueOnce(failure)
  expect(await h.invoke("generate")).toContain(failure.message)
  f.run.mockRejectedValueOnce(failure)
  const report = vi.fn()
  const result = await runDirect("root", {
    program: { title: "test", source: "pass", positions: [] },
    snapshots: new TurnSnapshots(), report, progress: vi.fn(), budget: { count: 0, bytes: 0 }
  }, [], new AbortController().signal, vi.fn(), vi.fn())
  expect(result).toContain(failure.message)
  expect(report).not.toHaveBeenCalled()
})

it("only exposes trusted file transport diagnostics to the calling UI", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  f.confirm.mockResolvedValue({ response: 1 })
  const reason = "首次请求 · 模型不支持请求参数 tools · HTTP 485"
  f.send.mockRejectedValueOnce(new FileModelError(reason)).mockRejectedValueOnce(new Error("PRIVATE"))
  expect(await h.invoke("generate")).toContain(reason)
  expect(await h.invoke("generate")).not.toContain("PRIVATE")
})

it("returns only the final answer to the calling UI and discards a cancelled response", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  f.confirm.mockResolvedValue({ response: 1 })
  const reply = {
    choices: [{ finish_reason: "stop", message: { content: "final", reasoning_content: "secret" } }]
  }
  f.send.mockResolvedValue(reply)
  expect(await h.invoke("generate")).toMatch(/份。\nfinal$/)
  f.send.mockImplementation(async () => {
    await h.invoke("cancel")
    return reply
  })
  expect(await h.invoke("generate")).not.toMatch(/final|secret/)
})

it("blocks Windows readonly both at entry and after approval", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  Object.defineProperty(process, "platform", { value: "win32" })
  f.mode = "readonly"
  expect(h.available()).toBe(false)
  await h.invoke("generate")
  expect(f.confirm).not.toHaveBeenCalled()
  f.mode = "none"
  f.confirm.mockImplementation(() => {
    f.mode = "readonly"
    return { response: 1 }
  })
  await h.invoke("generate")
  expect(f.confirm).toHaveBeenCalledOnce()
  expect(f.send).not.toHaveBeenCalled()
})

it("accepts only the compiled dev stage in an unpackaged app and ignores it in releases", () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  f.packaged = false
  const h = setup()
  expect(h.available()).toBe(false)
  vi.stubGlobal("__CMB_DEV_RUNTIME_ROOT__", "dev-stage")
  expect(h.available()).toBe(true)
  expect(f.path).toHaveBeenLastCalledWith(join("dev-stage", "manifest.json"))
  vi.stubEnv("CMB_DESKTOP_ATTACHMENT_QA_DISABLED", "1")
  expect(h.available()).toBe(false)
  vi.stubEnv("CMB_DESKTOP_ATTACHMENT_QA_DISABLED", "0")
  f.packaged = true
  expect(h.available()).toBe(true)
  expect(f.path).toHaveBeenLastCalledWith(join("test", "file-runtime", "manifest.json"))
})

it.each([
  ["desktop", true, "none", true, false],
  ["desktop", false, "none", false],
  ["desktop", true, "unelevated", false],
  ["desktop", true, "elevated", false],
  ["bot", true, "none", true, false],
  ["bot", false, "none", false, false],
  ["bot", true, "unelevated", false, false],
  ["bot", true, "elevated", false, false],
  ["bot", true, "none", true, true],
  ["bot", false, "none", false, true],
  ["bot", true, "unelevated", false, true],
  ["bot", true, "elevated", false, true]
] as const)(
  "checks execution approval for %s yolo=%s sandbox=%s auto=%s group=%s",
  async (source, yolo, mode, auto, group = false) => {
    vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
    const { sender } = setup()
    Object.defineProperty(process, "platform", { value: "win32" })
    f.yolo = yolo
    f.mode = mode
    if (group && !auto) f.confirm.mockResolvedValueOnce({ response: 0 })
    const confirm = vi.fn(async () => false)
    const inputs = vi.fn(async () => [])
    f.send.mockResolvedValue({
      choices: [{ finish_reason: "stop", message: { content: "answer" } }]
    })
    f.run.mockResolvedValue({ report: 42, artifacts: [] })
    const report = vi.fn()
    const status = await executeTask(
      { webContents: sender } as unknown as BrowserWindow,
      { id: randomUUID(), model: "ref", op: "generate", prompt: "test" },
      () => true,
      {
        direct: {
          program: { title: "check", positions: [], source: "pass" },
          report,
          progress: vi.fn(),
          snapshots: new TurnSnapshots(),
          budget: { count: 0, bytes: 0 }
        },
        source,
        groupRecipient: group ? "同事" : undefined,
        confirm,
        scope: "test",
        signal: new AbortController().signal,
        inputs,
        check: vi.fn()
      }
    )
    expect(confirm).toHaveBeenCalledTimes(auto || group ? 0 : 1)
    expect(inputs).toHaveBeenCalledTimes(auto ? 1 : 0)
    expect(f.send).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledTimes(auto ? 1 : 0)
    expect(f.confirm).toHaveBeenCalledTimes(group && !auto ? 1 : 0)
    if (group && !auto)
      expect(f.confirm.mock.calls[0][1]).toMatchObject({
        message: expect.stringContaining("同事"),
        defaultId: 0
      })
    expect(status).toContain(auto ? "已执行 Python" : "已取消")
  }
)
for (const source of ["desktop", "bot"] as const)
it.each(["revoked", "cancelled"])("releases the " + source + " tool permit and file slots during approval (%s)", async reason => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const { sender } = setup()
  f.yolo = false
  const gate = new AsyncRWLock()
  const inputs = vi.fn(async () => [])
  let valid = true
  const controller = new AbortController()
  const approve = async () => {
    expect(enterFileTask()).toBe(true)
    expect(enterFileTask()).toBe(true)
    leaveFileTask()
    leaveFileTask()
    const release = await gate.take("read", AbortSignal.timeout(2000))
    valid = false
    if (reason === "cancelled") controller.abort()
    release()
    return true
  }
  if (source === "bot") f.confirm.mockImplementationOnce(async () => {
    await approve()
    return { response: 1 }
  })
  const confirm = () => waitForToolApproval({ operation: "code_exec" }, approve)
  const status = await runAdmittedTool(gate, "write", () => executeTask(
    { webContents: sender } as unknown as BrowserWindow,
    { id: randomUUID(), model: "ref", op: "generate", prompt: "test" },
    () => valid,
    {
      direct: {
        program: { title: "check", positions: [1], source: "pass" },
        report: vi.fn(), progress: vi.fn(), snapshots: new TurnSnapshots(), budget: { count: 0, bytes: 0 }
      },
      source, groupRecipient: source === "bot" ? "member" : undefined, confirm, scope: "test",
      signal: controller.signal, inputs, check: vi.fn()
    }
  ), undefined, true)
  expect(valid).toBe(false)
  expect(status).toContain(reason === "cancelled" ? "已取消" : "已变化")
  expect(inputs).not.toHaveBeenCalled()
  expect(f.run).not.toHaveBeenCalled()
})
for (const source of ["desktop", "bot"] as const)
it.each(["yolo", "sandbox"])("revokes queued " + source + " execution on %s change", async (setting) => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const { sender } = setup()
  Object.defineProperty(process, "platform", { value: "win32" })
  f.yolo = true
  const inputs = vi.fn(async () => [])
  const confirm = vi.fn(async () => false)
  const progress = vi.fn()
  expect(enterFileTask()).toBe(true)
  expect(enterFileTask()).toBe(true)
  let pending
  try {
    pending = executeTask(
      { webContents: sender } as unknown as BrowserWindow,
      { id: randomUUID(), model: "ref", op: "generate", prompt: "test" },
      () => true,
      {
        direct: {
          program: { title: "check", positions: [1], source: "pass" },
          report: vi.fn(), progress, snapshots: new TurnSnapshots(), budget: { count: 0, bytes: 0 }
        },
        source, confirm, scope: "test", signal: new AbortController().signal,
        inputs, check: vi.fn()
      }
    )
    expect(progress).toHaveBeenCalledWith("等待文件环境")
    if (setting === "yolo") f.yolo = false
    else f.mode = "elevated"
  } finally {
    leaveFileTask()
    leaveFileTask()
  }
  expect(await pending).toContain("已变化")
  expect(confirm).not.toHaveBeenCalled()
  expect(f.confirm).not.toHaveBeenCalled()
  expect(inputs).not.toHaveBeenCalled()
  expect(f.run).not.toHaveBeenCalled()
})
it("preserves the file picker and save choice under YOLO", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  f.yolo = true
  f.pick.mockResolvedValue({ canceled: true })
  expect(await h.invoke()).toContain("已取消")
  expect(f.pick).toHaveBeenCalledOnce()
  expect(f.send).not.toHaveBeenCalled()
  const output = { key: "result", format: "txt" }
  const args = { generation: "v1", inputs: [], outputs: [output], source: "pass" }
  f.send
    .mockResolvedValueOnce({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            tool_calls: [
              {
                type: "function",
                id: "write",
                function: { name: "run_file_program", arguments: JSON.stringify(args) }
              }
            ]
          }
        }
      ]
    })
    .mockResolvedValueOnce({ choices: [{ finish_reason: "stop", message: { content: "done" } }] })
  f.run.mockResolvedValue({ artifacts: [{ ...output, bytes: Buffer.from("test") }] })
  f.save.mockImplementation(async () => {
    expect(enterFileTask()).toBe(true)
    try {
      expect(enterFileTask()).toBe(true)
      leaveFileTask()
    } finally { leaveFileTask() }
    return { canceled: true }
  })
  expect(await h.invoke("generate")).toContain("已保存 0 份")
  expect(f.run).toHaveBeenCalledOnce()
  expect(f.save).toHaveBeenCalledOnce()
  expect(f.confirm).not.toHaveBeenCalled()
})
it("revokes an automatic execution grant if YOLO is disabled before returning code", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  f.yolo = true
  f.send.mockImplementation(async () => {
    f.yolo = false
    return { choices: [{ finish_reason: "stop", message: { content: "private result" } }] }
  })
  expect(await h.invoke("generate")).toContain("处理未完成")
  expect(f.send).toHaveBeenCalledOnce()
  expect(f.confirm).not.toHaveBeenCalled()
  expect(f.run).not.toHaveBeenCalled()
})

it.each([true, false])(
  "accepts catalog refresh only with unchanged grants (revoked=%s)",
  async (revoked) => {
    vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
    const h = setup()
    f.policy = {
      catalogGlobalRevision: 21,
      disabledSkillIdSet: new Set(["a"]),
      disabledSkillDirKeys: new Set()
    }
    f.confirm.mockImplementation(() => {
      f.policy = {
        catalogGlobalRevision: 26,
        disabledSkillIdSet: new Set(revoked ? ["a", "b"] : ["a"]),
        disabledSkillDirKeys: new Set()
      }
      return { response: 1 }
    })
    f.send.mockResolvedValue({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] })
    await h.invoke("generate")
    expect(f.send).toHaveBeenCalledTimes(revoked ? 0 : 1)
  }
)

it("stops when enabled hooks change without a new catalog revision", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  f.confirm.mockImplementation(() => {
    f.hooks = ["added"]
    return { response: 1 }
  })
  expect(await h.invoke("generate")).toContain("处理未完成")
  expect(f.send).not.toHaveBeenCalled()
})

it("rejects a same-size replacement while an authorized picker waits for a file slot", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const { mkdtemp, writeFile, rename, rm } = await import("node:fs/promises")
  const root = await mkdtemp(join((await import("node:os")).tmpdir(), "cmb-queued-"))
  const h = setup()
  const acquire = vi.spyOn(await import("./lifecycle"), "acquireFileTask")
  let held = 0
  let pending: ReturnType<typeof h.invoke> | undefined
  try {
    const file = join(root, "selected.txt")
    const replacement = join(root, "replacement.txt")
    await writeFile(file, "old")
    await writeFile(replacement, "new")
    f.yolo = true
    f.pick.mockResolvedValue({ canceled: false, filePaths: [file] })
    while (held < 2 && enterFileTask()) held++
    expect(held).toBe(2)
    pending = h.invoke()
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce())
    await rename(replacement, file)
    held--
    leaveFileTask()
    expect(await pending).toContain("文件仍可访问且未被修改")
    expect(f.discover).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
  } finally {
    acquire.mockRestore()
    for (let i = 0; i < held; i++) leaveFileTask()
    try { await pending } finally { await rm(root, { recursive: true, force: true }) }
  }
})

it("rejects oversized selections before probing Python or calling a model", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const { mkdtemp, writeFile, truncate, rm } = await import("node:fs/promises")
  const root = await mkdtemp(join((await import("node:os")).tmpdir(), "cmb-size-"))
  try {
    const file = join(root, "sensitive.pptx")
    await writeFile(file, "")
    await truncate(file, 1024 ** 3 + 1)
    const h = setup()
    f.yolo = true
    f.pick.mockResolvedValue({ canceled: false, filePaths: [file] })
    const result = await h.invoke()
    expect(result).toContain("1024 MiB")
    expect(result).not.toMatch(/sensitive|权限|审批/)
    expect(f.discover).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it("distinguishes preparation errors without leaking paths", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  f.yolo = true
  f.discover.mockRejectedValueOnce(new Error("private-path"))
  const result = await h.invoke("generate")
  expect(result).toContain("初始化内置文件运行环境")
  expect(result).not.toContain("private-path")
  expect(f.send).not.toHaveBeenCalled()
})

it("rejects excess outputs without blocking a smaller retry", async () => {
  setup()
  const budget = { count: 24, bytes: 256 * 1024 ** 2 }
  const deliver = vi.fn()
  const report = vi.fn()
  const attempt = () =>
    runDirect(
      "root",
      {
        program: {
          title: "check",
          source: "pass",
          positions: [],
          outputs: [{ key: "a", format: "txt" }]
        },
        budget,
        progress: vi.fn(),
        report,
        snapshots: new TurnSnapshots()
      },
      [],
      new AbortController().signal,
      vi.fn(),
      deliver
    )
  expect(await attempt()).toContain("24 件")
  expect(f.run).not.toHaveBeenCalled()
  budget.count = 23
  const result = (text: string) => ({
    report: 42,
    artifacts: [{ key: "a", format: "txt", bytes: Buffer.from(text) }]
  })
  f.run.mockResolvedValueOnce(result("xx")).mockResolvedValueOnce(result("x"))
  budget.bytes--
  await expect(attempt()).rejects.toThrow("output_limit")
  expect(deliver).not.toHaveBeenCalled()
  expect(report).not.toHaveBeenCalled()
  deliver.mockResolvedValueOnce(false)
  expect(await attempt()).toContain("已保存 0 份")
  expect(report).toHaveBeenCalledWith("42")
  expect(budget).toEqual({ count: 24, bytes: 256 * 1024 ** 2 })
})

it.each([
  ["runtime_unavailable", "停止重试"],
  ["limit_exceeded", "分批处理"],
  ["limit_exceeded · 脚本执行超过 300 秒", "脚本执行超过 300 秒"],
  ["verification_failed", "无法安全读取"],
  ["unsafe_output · PDF 包含主动操作、附件或加密内容", "安全检查拦截"],
  ["program_error", "修正后"]
])("gives appropriate recovery guidance for %s", async (code, hint) => {
  setup()
  f.run.mockRejectedValueOnce(new Error(code))
  const report = vi.fn()
  const result = await runDirect(
    "root",
    {
      program: { title: "check", source: "pass", positions: [] },
      report,
      progress: vi.fn(),
      snapshots: new TurnSnapshots(),
      budget: { count: 0, bytes: 0 }
    },
    [],
    new AbortController().signal,
    vi.fn(),
    vi.fn()
  )
  expect(result).toContain(hint)
  if (code.includes("超过")) expect(result).not.toMatch(/修正|签名/)
  expect(report).not.toHaveBeenCalled()
})

it("keeps previews out of save dialogs and rejects previews without a visual grant", async () => {
  setup()
  const preview = vi.fn(),
    deliver = vi.fn(),
    report = vi.fn()
  const program = {
    title: "inspect",
    source: "pass",
    positions: [1],
    outputs: [{ key: "page", format: "png" as const }]
  }
  const run = {
    program,
    budget: { count: 0, bytes: 0 },
    report,
    progress: vi.fn(),
    snapshots: new TurnSnapshots()
  }
  const invoke = (granted: boolean) =>
    runDirect(
      "root",
      { ...run, preview: granted ? preview : undefined },
      [],
      new AbortController().signal,
      vi.fn(),
      deliver
    )
  expect(await invoke(false)).toContain("不允许")
  expect(f.run).not.toHaveBeenCalled()
  f.run.mockResolvedValueOnce({
    report: "中文",
    artifacts: [{ key: "page", format: "png", bytes: Buffer.from("pixels") }]
  })
  expect(await invoke(true)).toContain("临时预览 1 张")
  expect(preview).toHaveBeenCalledWith(["data:image/png;base64,cGl4ZWxz"])
  expect(deliver).not.toHaveBeenCalled()
  expect(report).toHaveBeenCalledWith(JSON.stringify("中文"))
  f.run.mockResolvedValueOnce({
    report: 1,
    artifacts: [
      { key: "page", format: "png", bytes: Buffer.from("pixels") },
      { key: "final", format: "png", bytes: Buffer.from("final") },
      { key: "scratch", format: "txt", bytes: Buffer.from("scratch") }
    ]
  })
  deliver.mockResolvedValue(true)
  const mixed = {
    ...program,
    outputs: [
      ...program.outputs,
      { key: "final", format: "png" as const, save: true },
      { key: "scratch", format: "txt" as const }
    ]
  }
  expect(
    await runDirect(
      "root",
      { ...run, program: mixed, preview },
      [],
      new AbortController().signal,
      vi.fn(),
      deliver
    )
  ).toContain("已保存 1 份")
  expect(deliver).toHaveBeenCalledOnce()
  expect(deliver.mock.calls[0][0]).toBe("final")
  expect(preview).toHaveBeenLastCalledWith(["data:image/png;base64,cGl4ZWxz"])
})

it("delivers large verified exports without projecting large reports or previews", async () => {
  setup()
  const preview = vi.fn(), report = vi.fn(), deliver = vi.fn().mockResolvedValue(true)
  const bytes = Buffer.alloc(8 * 1024 ** 2 + 1)
  const page = { key: "preview", format: "png" as const }
  const saved = { key: "image", format: "png" as const, save: true }
  const budget = { count: 0, bytes: 0, previewBytes: 0 }
  const invoke = (outputs = [page, saved]) => runDirect("root", {
    program: { positions: [1], title: "images", source: "pass", outputs },
    snapshots: new TurnSnapshots(), progress: vi.fn(), report, preview, budget
  }, [], new AbortController().signal, vi.fn(), deliver)
  f.run.mockResolvedValueOnce({ report: "SECRET".repeat(9000), artifacts: [] })
  expect(await invoke([])).toContain("请汇总后重试")
  expect(report).not.toHaveBeenCalled()
  for (const tooLarge of [true, false]) {
    if (!tooLarge) budget.previewBytes = 64 * 1024 ** 2
    f.run.mockResolvedValueOnce({
      report: "SECRET".repeat(9000),
      artifacts: [{ ...page, bytes: tooLarge ? bytes : Buffer.from("img") }, { ...saved, bytes }]
    })
    expect(await invoke()).toContain("未回传 preview")
    expect(report).toHaveBeenLastCalledWith(expect.stringMatching(/49152/))
    expect(report.mock.lastCall![0]).not.toContain("SECRET")
    expect(preview).not.toHaveBeenCalled()
    expect(deliver).toHaveBeenLastCalledWith("image", expect.objectContaining({ key: "image" }))
  }
  expect(deliver).toHaveBeenCalledTimes(2)
})

it("waits for an explicit desktop download and binds it to the original window", async () => {
  vi.stubEnv("CMB_ATTACHMENT_ON_DEMAND", "1")
  const h = setup()
  f.yolo = true
  const item = { key: "page", format: "png" as const, bytes: Buffer.from("pixels") }
  f.run.mockResolvedValue({ report: 42, artifacts: [item] })
  const offer = async () => {
    const result = await executeTask(
      { webContents: h.sender } as unknown as BrowserWindow,
      { id: randomUUID(), model: "ref", op: "generate", prompt: "test" },
      () => true,
      {
        direct: {
          program: {
            title: "test",
            source: "pass",
            positions: [1],
            outputs: [{ key: "page", format: "png", save: true }]
          },
          report: vi.fn(),
          progress: vi.fn(),
          snapshots: new TurnSnapshots(),
          budget: { count: 0, bytes: 0 }
        },
        source: "desktop",
        confirm: async () => true,
        scope: "test",
        signal: new AbortController().signal,
        inputs: async () => [],
        check: vi.fn()
      }
    )
    expect(result).not.toContain("pixels")
    return result.split("可下载 page.png ")[1]
  }
  const navigate = (isMainFrame: boolean, isSameDocument: boolean) =>
    h.sender.emit("did-start-navigation", { isMainFrame, isSameDocument })
  f.run.mockImplementationOnce(async () => {
    navigate(false, false)
    navigate(true, true)
    return { report: 42, artifacts: [item] }
  })
  f.user.mockReturnValue(identity)
  const id = await offer()
  f.user.mockReturnValue(refreshed)
  navigate(false, false)
  navigate(true, true)
  expect(id).toBeTruthy()
  expect(await h.download(id, new EventEmitter())).toContain("失效")
  expect(f.save).not.toHaveBeenCalled()
  f.save.mockResolvedValueOnce({ canceled: true }).mockResolvedValue({ filePath: "file.png" })
  expect(await h.download(id)).toBe("已取消")
  expect(await h.download(id)).toBe("已保存")
  expect(await h.download(id)).toContain("失效")
  expect(f.deliver).toHaveBeenCalledOnce()
  const revoked = await offer()
  f.user.mockReturnValue(null)
  expect(await h.download(revoked)).toContain("登录会话")
  expect(f.deliver).toHaveBeenCalledOnce()
  const other = await offer()
  navigate(false, false)
  navigate(true, true)
  navigate(true, false)
  expect(await h.download(other)).toContain("失效")
  f.run.mockImplementationOnce(async () => {
    navigate(false, false)
    navigate(true, false)
    return { report: 42, artifacts: [item] }
  })
  expect(await offer()).toBeUndefined()
})
