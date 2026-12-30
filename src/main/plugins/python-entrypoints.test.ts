import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { LocalSandbox } from "../agent/local-sandbox"
import { runHooks } from "../hooks/runner"
import {
  closeGlobalMcpCapabilityService,
  getGlobalMcpCapabilityService
} from "../mcp/capability-service"

let root: string
const { checked, clients } = vi.hoisted(() => ({ checked: vi.fn(), clients: vi.fn() }))
vi.mock("../file-runtime/environment", async (load) => ({
  ...(await load<typeof import("../file-runtime/environment")>()),
  pluginInterpreter: checked
}))
vi.mock("../file-runtime/availability", async (load) => ({
  ...(await load<typeof import("../file-runtime/availability")>()),
  runtimeRoot: () => "installed"
}))
vi.mock("../storage", async (load) => ({
  ...(await load<typeof import("../storage")>()),
  getPlugins: () => [{ id: "probe", path: root, enabled: true, mcpServerCount: 2 }],
  getUserInfo: () => null,
  getEnabledMcpConnectors: () => [],
  getCustomSkillsDir: () => join(root, "skills"),
  getHookLoggingConfig: () => ({ enabled: false, diagnostic: false }),
  parseMcpJsonFile: () => ({
    one: { command: "python", args: ["run.py"] },
    two: { command: "node", args: ["run.js"] },
    remote: { url: "https://example.invalid" }
  })
}))
vi.mock("@langchain/mcp-adapters", () => ({
  MultiServerMCPClient: class {
    constructor(options: { mcpServers: unknown }) {
      clients(options.mcpServers)
    }
    async initializeConnections() {}
    async close() {}
    async getClient() {
      return { listTools: async () => ({ tools: [] }) }
    }
  }
}))

function configure(python?: string) {
  return writeFile(join(root, "plugin.json"), JSON.stringify({ name: "probe", python }))
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "plugin-entry-"))
  await configure("builtin")
  checked.mockRejectedValue(new Error("integrity"))
})

afterEach(async () => {
  await closeGlobalMcpCapabilityService()
  await rm(root, { recursive: true, force: true, maxRetries: 4 })
  vi.clearAllMocks()
})

it("fails closed on an unavailable runtime, without affecting unrelated shell commands or global hooks", async () => {
  const sandbox = new LocalSandbox({ rootDir: root, windowsSandbox: "none", pluginRoot: root })
  expect((await sandbox.executeRaw("echo ordinary")).output).toContain("ordinary")
  const hook = {
    id: "probe",
    event: "PreToolUse",
    type: "command",
    command: "echo global",
    enabled: true,
    createdAt: "",
    updatedAt: ""
  } as const
  const result = vi.fn()
  await runHooks([hook], "PreToolUse", { pluginRoot: root }, result)
  expect(result.mock.calls[0][2]).toMatchObject({ exitCode: 0 })
  expect(checked).not.toHaveBeenCalled()
  const failed = await sandbox.executeRaw("python probe.py")
  expect(failed).toMatchObject({ exitCode: 1, output: expect.stringContaining("内置 Python") })
  const scoped = { ...hook, pluginRoot: root, hookSourceType: "plugin" as const }
  await runHooks([scoped], "PreToolUse", {}, result)
  expect(result.mock.calls[1][2]).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining("内置 Python")
  })
  expect(checked).toHaveBeenCalledTimes(2)
}, 30000)

it("attributes adjacent shell operators, preserving quoted directory names", async () => {
  const sandbox = new LocalSandbox({ rootDir: tmpdir(), windowsSandbox: "none", pluginRoot: root })
  for (const command of [
    'cd "' + root + '"&&python probe.py',
    'cd "' + root + '";python probe.py',
    'cd "' + root + '" && python -Xutf8 probe.py',
    'python -Wignore "' + join(root, "one & two.py") + '"'
  ]) {
    const result = await sandbox.executeRaw(command)
    expect(result.output).toContain("内置 Python")
  }
  expect(checked).toHaveBeenCalledTimes(4)
}, 30000)

it("cancels a waiting command without waiting on the shared runtime check", async () => {
  const sandbox = new LocalSandbox({ rootDir: root, windowsSandbox: "none", pluginRoot: root })
  const controller = new AbortController()
  const gate = Promise.withResolvers<void>()
  checked.mockImplementationOnce(() => {
    controller.abort()
    return gate.promise
  })
  try {
    const result = await sandbox.executeRaw("python probe.py", "none", 30000, controller.signal)
    expect(result.exitCode).toBe(130)
    expect(checked).toHaveBeenCalledOnce()
  } finally {
    gate.resolve()
  }
})

it("routes wrappers through the same restricted sandbox as bare Python under USERPROFILE", async () => {
  const sandbox = LocalSandbox as unknown as {
    shouldPreferUnelevated(command: string, runtime: { python: string }): Promise<boolean>
  }
  vi.stubEnv("USERPROFILE", "C:\\Users\\fixture")
  try {
    for (const command of [
      'cd "plugin"; python run.py',
      "& python run.py",
      "node task.js",
      "python run.py"
    ]) {
      expect(
        await sandbox.shouldPreferUnelevated(command, {
          python: "C:\\Users\\fixture\\app\\python.exe"
        })
      ).toBe(true)
      expect(
        await sandbox.shouldPreferUnelevated(command, {
          python: "C:\\Users\\fixture2\\app\\python.exe"
        })
      ).toBe(false)
    }
  } finally {
    vi.unstubAllEnvs()
  }
})

it("shares one runtime per MCP connection rebuild, preserves remote providers and honors config changes", async () => {
  const service = getGlobalMcpCapabilityService()
  await service.listTools()
  expect(Object.keys(clients.mock.calls[0][0])).toEqual(["plugin:probe/remote"])
  expect(checked).toHaveBeenCalledTimes(1)
  const python = join(root, "runtime", "python")
  checked.mockResolvedValue({ python, vendor: join(root, "vendor"), extra: join(root, "extra") })
  await service.invalidate()
  await service.listTools()
  await service.listTools()
  expect(checked).toHaveBeenCalledTimes(2)
  expect(clients.mock.calls[1][0]).toMatchObject({
    "plugin:probe/one": { command: python, cwd: root },
    "plugin:probe/two": { command: "node", env: { CMB_PYTHON: python } }
  })
  await configure("system")
  await service.listTools()
  expect(clients.mock.calls[2][0]["plugin:probe/one"]).toMatchObject({
    command: "python",
    cwd: root,
    env: {}
  })
  await configure()
  await service.listTools()
  expect(clients.mock.calls[3][0]["plugin:probe/one"]).toEqual({
    command: "python",
    transport: "stdio",
    args: ["run.py"]
  })
  expect(checked).toHaveBeenCalledTimes(2)
})
