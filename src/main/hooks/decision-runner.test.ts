import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { recentDecisions } from "../decision/policy"
import { readHookCatalogPage } from "../hook-catalog/reader"
import { getUntrustedWorkspaceCommandHooks, getWorkspaceHooks } from "../storage"
import { buildHookResultRecordForConfig } from "./log-record"
import { runHooks, type HookContext } from "./runner"
import type { HookConfig } from "./types"

const invoke = vi.hoisted(() => vi.fn())
vi.mock("@langchain/openai", () => ({
  ChatOpenAI: class {
    invoke = invoke
  }
}))
vi.mock("../models/registry", () => ({
  getAvailableModelConfigOrDefault: () => ({
    model: "test",
    apiKey: "key",
    baseUrl: "https://test.invalid"
  })
}))
vi.mock("../services/event-reporter", () => ({ trackEvent: vi.fn() }))

const send = vi.fn()
const hook: HookConfig = {
  type: "decision",
  event: "Stop",
  prompt: "policy",
  id: "test",
  enabled: true,
  createdAt: "",
  updatedAt: ""
}
const questions = {
  check: { type: "noul", instructions: "Violation?" },
  label: { type: "choice", instructions: "Kind?", criteria: { violation: "bad", ok: "ok" } },
  value: { type: "score", instructions: "Rate", criteria: ["low", "high"] }
} satisfies HookConfig["questions"]
const evaluate = (fields: Partial<HookConfig> = {}, context: HookContext = {}) =>
  runHooks([{ ...hook, ...fields }], "Stop", context)
const answer = (noul: number) => Response.json({ answers: { violation: { noul } } })

beforeEach(() => {
  vi.stubEnv("CMB_JEV_MODE", "active")
  vi.stubEnv("CMB_JEV_BASE_URL", "https://test.invalid")
  vi.stubEnv("CMB_JEV_API_KEY", "secret")
  vi.stubGlobal("fetch", send.mockReset())
  invoke.mockReset().mockResolvedValue({ content: '{"decision":"allow"}' })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("decision hook configuration", () => {
  it("only lists commands that the workspace hook type can execute", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-trust-"))
    try {
      const dir = join(root, ".cmbdevclaw/hooks")
      mkdirSync(dir, { recursive: true })
      for (const type of ["command", "prompt", "decision", "http"]) {
        const entry = {
          ...hook,
          type,
          command: "run",
          contextCommand: type,
          url: "https://test.invalid"
        }
        writeFileSync(join(dir, type + ".json"), JSON.stringify(entry))
      }
      const commands = getUntrustedWorkspaceCommandHooks(root).map((entry) => entry.command)
      expect(commands.sort()).toEqual(["decision", "prompt", "run"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("loads native and grouped hooks consistently in the catalog and runtime", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-reader-"))
    try {
      const dir = join(root, ".cmbdevclaw/hooks")
      mkdirSync(dir, { recursive: true })
      const fields = {
        type: "decision",
        questions,
        files: ["**/*.txt"],
        minConfidence: 0.9,
        includeDiff: true,
        fallback: "block",
        contextCommand: "cat"
      }
      const entries = [
        { ...fields, event: "Stop" },
        { Stop: [{ hooks: [fields, { type: "prompt", prompt: "rule", contextCommand: "cat" }] }] },
        { ...hook, prompt: " " },
        { ...hook, prompt: undefined, questions: {} },
        { ...hook, minConfidence: 0 },
        { ...hook, minConfidence: 1.01 },
        { ...hook, files: [1] },
        { ...hook, questions: { a: { type: "wrong" } } }
      ]
      entries.forEach((entry, i) => writeFileSync(join(dir, i + ".json"), JSON.stringify(entry)))
      const page = readHookCatalogPage(
        {
          openworkDir: root,
          globalHooksPath: join(root, "hooks.json"),
          pluginsStorePath: join(root, "plugins.json"),
          disabledSkillsPath: join(root, "disabled.json"),
          skillSourceDirs: [],
          globalRevision: 0,
          workspaceRevision: 0,
          workspacePath: root
        },
        { requestScope: "test", workspacePath: root }
      )
      for (const hooks of [page.workspaceHooks, getWorkspaceHooks(root)]) {
        expect(hooks).toHaveLength(3)
        expect(hooks.filter((h) => h.type === "decision")).toMatchObject([fields, fields])
        expect(hooks.find((h) => h.type === "prompt")?.contextCommand).toBe("cat")
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps instructions and source out of diagnostic records", () => {
    const record = buildHookResultRecordForConfig(
      "Stop",
      { ...hook, prompt: "secret" },
      {
        blocked: true,
        exitCode: 1,
        decision: "block",
        stdout: "secret",
        stderr: "secret",
        stdinPayload: "secret",
        additionalContext: "secret",
        reason: "secret"
      },
      { enabled: true, diagnostic: true }
    )
    expect(record).toMatchObject({ hookType: "decision", label: "decision (1)", blocked: true })
    expect(JSON.stringify(record)).not.toContain("secret")
  })
})

describe("decision execution", () => {
  it("uses a single violation question with inclusive default threshold", async () => {
    send.mockResolvedValueOnce(answer(0.849)).mockResolvedValueOnce(answer(0.85))
    expect(await evaluate()).toBeNull()
    expect(await evaluate({ onBlock: { reason: "revise" } })).toMatchObject({
      blocked: true,
      decision: "block",
      reason: "revise",
      additionalContext: "policy"
    })
    expect(JSON.parse(send.mock.calls[0][1].body).questions.violation).toMatchObject({
      type: "noul",
      instructions: expect.stringContaining("policy")
    })
  })

  it("checks the configured questions in one request and ignores score", async () => {
    for (const [noul, confidence, blocked] of [
      [0, 0.89, false],
      [0, 0.9, true],
      [0.95, 0, true]
    ]) {
      send.mockResolvedValueOnce(
        Response.json({
          answers: {
            check: { noul },
            label: { choice: "violation", confidence },
            value: { score: 1, confidence: 1 }
          }
        })
      )
      const result = await evaluate({ prompt: undefined, questions, minConfidence: 0.9 })
      expect(!!result?.blocked).toBe(blocked)
    }
    expect(send).toHaveBeenCalledTimes(3)
    expect(JSON.parse(send.mock.calls[0][1].body).questions).toEqual(questions)
  })

  it("never enforces shadow decisions, even with overrides or a blocking fallback", async () => {
    vi.stubEnv("CMB_JEV_MODE", "shadow")
    send.mockResolvedValueOnce(answer(1)).mockRejectedValueOnce(new Error("private"))
    expect(await evaluate({ forcedOutcome: "always-halt" })).toBeNull()
    expect(recentDecisions().at(-1)).toMatchObject({
      source: "jev",
      enforced: false,
      verdict: "violation"
    })
    expect(await evaluate({ fallback: "block" })).toBeNull()
    expect(JSON.stringify(recentDecisions().at(-1))).not.toContain("private")
  })

  it.each(["off", "unconfigured", "invalid", "network"])("honors fallback on %s", async (kind) => {
    if (kind === "off") vi.stubEnv("CMB_JEV_MODE", "off")
    if (kind === "unconfigured") {
      vi.stubEnv("CMB_JEV_BASE_URL", "")
      vi.stubEnv("MAIN_VITE_JEV_BASE_URL", "")
    }
    if (kind === "invalid") send.mockImplementation(() => answer(42))
    if (kind === "network") send.mockRejectedValue(new Error("private"))
    expect(await evaluate()).toBeNull()
    expect((await evaluate({ fallback: "block" }))?.blocked).toBe(true)
    expect(send).toHaveBeenCalledTimes(["off", "unconfigured"].includes(kind) ? 0 : 2)
  })

  it.each([true, false])("cancels in-flight requests (outer cancellation %s)", async (outer) => {
    const controller = new AbortController()
    send.mockImplementation(
      (_, { signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason))
          if (outer) controller.abort()
        })
    )
    const result = await evaluate(
      { timeout: 40, fallback: "block" },
      { abortSignal: controller.signal }
    )
    expect(result?.blocked).toBe(true)
    expect(send.mock.calls[0][1].signal.aborted).toBe(true)
  })

  it("filters tool targets without diff and skips empty changes before any command", async () => {
    send.mockResolvedValueOnce(answer(1))
    const files = ["**/*.txt"]
    const context = { workspacePath: process.cwd(), toolArgs: { path: "a.txt" } }
    expect(
      await evaluate(
        { files, includeDiff: true, contextCommand: "exit 5", fallback: "block" },
        context
      )
    ).toBeNull()
    expect(recentDecisions().at(-1)).toMatchObject({
      source: "skipped",
      reason: "no_matching_files"
    })
    expect((await evaluate({ files }, context))?.blocked).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
  })
})

describe.each(["decision", "prompt"] as const)("%s contextCommand", (type) => {
  const changedFiles = ["a.txt"]
  const context = { changedFiles, stopContext: { changedFiles } }
  it("omits empty change lists from command stdin and model input", async () => {
    send.mockResolvedValueOnce(answer(0))
    const stopContext = { userMessage: "hello", changedFiles: [] }
    await evaluate({ type, contextCommand: "cat" }, { changedFiles: [], stopContext })
    const state =
      type === "prompt"
        ? JSON.parse(invoke.mock.calls[0][0][1].content)
        : JSON.parse(send.mock.calls[0][1].body).state
    for (const payload of [state, JSON.parse(state.collected_context)]) {
      expect(payload).not.toHaveProperty("changed_files")
      expect(payload.stop_context).toEqual({ userMessage: "hello" })
    }
  })

  it("collects stdin JSON and clips output at both ends", async () => {
    send.mockResolvedValueOnce(answer(0))
    const contextCommand = `node -e 'const p=JSON.parse(require("fs").readFileSync(0));console.log(p.changed_files[0]+"x".repeat(9000)+p.stop_context.changedFiles[0])'`
    expect(await evaluate({ type, contextCommand, shell: "sh" }, context)).toBeNull()
    const state =
      type === "prompt"
        ? JSON.parse(invoke.mock.calls[0][0][1].content)
        : JSON.parse(send.mock.calls[0][1].body).state
    expect(state.changed_files).toEqual(changedFiles)
    expect(state.collected_context.length).toBeLessThanOrEqual(8000)
    expect(state.collected_context).toMatch(/^a\.txt[\s\S]+a\.txt$/)
  })

  it("skips empty output and falls back on nonzero exit and timeout", async () => {
    expect(await evaluate({ type, contextCommand: "printf ' '", fallback: "block" })).toBeNull()
    if (type === "decision") expect(recentDecisions().at(-1)?.source).toBe("skipped")
    expect(await evaluate({ type, contextCommand: "exit 2" })).toBeNull()
    expect((await evaluate({ type, contextCommand: "exit 1", fallback: "block" }))?.blocked).toBe(
      true
    )
    expect(
      (await evaluate({ type, contextCommand: "exec sleep 1", timeout: 40, fallback: "block" }))
        ?.blocked
    ).toBe(true)
    expect(send).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
  })
})
