import { it, expect, vi, afterEach } from "vitest"
import { join } from "node:path"
import { EventEmitter } from "node:events"
import type { IpcMain } from "electron"
import { registerFileRuntime } from "./ipc"
import { randomUUID } from "node:crypto"
const f = vi.hoisted(() => ({
  confirm: vi.fn(),
  pick: vi.fn(),
  send: vi.fn(),
  run: vi.fn(),
  mode: "none",
  packaged: true,
  path: vi.fn(),
  policy: {},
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
  dialog: { showMessageBox: f.confirm, showOpenDialog: f.pick }
}))
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  existsSync: (file: string) => {
    f.path(file)
    return true
  }
}))
vi.mock("../storage", () => ({
  getWindowsSandboxMode: () => f.mode,
  getUserInfo: () => null,
  getDisabledSkillRuntimePolicy: () => f.policy,
  getSkillsDir: () => "builtin",
  getSkillsSources: () => []
}))
vi.mock("../models/registry", () => ({ getModelConfigByRef: () => f.model }))
vi.mock("../models/attachment-route", () => ({ attachmentRouteFingerprint: () => f.model.baseUrl }))
vi.mock("../models/document-tools", () => ({ documentToolsFor: () => "text" }))
vi.mock("./runner", () => ({
  canRunFileProgram: () => true,
  runFileProgram: f.run,
  outputFormats: ["txt"]
}))
vi.mock("./environment", () => ({
  createRuntimeDiscovery: () => ({
    discover: async () => ({ modules: {}, generation: "v1", available: {} }),
    enable: vi.fn()
  })
}))
vi.mock("./delivery", () => ({ recoverDeliveries: async () => {} }))
vi.mock("./skills", () => ({ fileSkills: async () => ({ text: "", load: async () => {} }) }))
vi.mock("./transport", () => ({ privateCompletion: () => f.send }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  f.packaged = true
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
    available: () => handlers.get("file-runtime:available")({ sender }),
    invoke: (op = "select") =>
      handlers.get("file-runtime:action")({ sender }, { id, op, model: "ref", prompt: "test" })
  }
}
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
