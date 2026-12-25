import { it, expect, vi, afterEach } from "vitest"
import { EventEmitter } from "node:events"
import type { IpcMain } from "electron"
import { registerFileRuntime } from "./ipc"
import { randomUUID } from "node:crypto"
const f = vi.hoisted(() => ({
  confirm: vi.fn(),
  pick: vi.fn(),
  send: vi.fn(),
  run: vi.fn(),
  policy: {},
  model: { model: "x", ref: "ref", baseUrl: "https://example.invalid" }
}))
vi.mock("electron", () => ({
  app: { isPackaged: true, getPath: () => "profile" },
  BrowserWindow: { fromWebContents: () => ({}) },
  dialog: { showMessageBox: f.confirm, showOpenDialog: f.pick }
}))
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  existsSync: () => true
}))
vi.mock("../storage", () => ({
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
  createRuntimeDiscovery: () => async () => ({ modules: {}, generation: "v1" })
}))
vi.mock("./skills", () => ({ fileSkills: async () => ({ text: "", load: async () => {} }) }))
vi.mock("./transport", () => ({ privateCompletion: () => f.send }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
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
