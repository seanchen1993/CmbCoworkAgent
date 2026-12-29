import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import { join } from "path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  KnowledgeCheckoutInvalidError,
  KnowledgeLoginError,
  syncKnowledgeRepository,
  validateKnowledgeRepositorySource,
  withKnowledgeLogin
} from "./knowledge-repository"

const { runGit, resolvePrivateGitExecutable, runGitProcessTree } = vi.hoisted(() => ({
  runGit: vi.fn(),
  resolvePrivateGitExecutable: vi.fn(),
  runGitProcessTree: vi.fn()
}))
vi.mock("child_process", async () => {
  const { promisify } = await import("util")
  return { execFile: Object.assign(() => undefined, { [promisify.custom]: runGit }) }
})
vi.mock("./git-push-executable", () => ({ resolvePrivateGitExecutable }))
vi.mock("./git-graph-process", () => ({ runGitProcessTree }))

const url = "https://example.com/knowledge.git"
const sshUrl = "git@example.com:knowledge.git"
const source = { role: "read" as const, idKey: "release-next", url, sshUrl, ref: "release/next" }
const commit = "a".repeat(40)
let root: string
let httpsFailure: Error | undefined
let sshFailure: Error | undefined
let httpsProbeFailure: Error | undefined
let sshProbeFailure: Error | undefined
let checkoutOrigin = url

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "knowledge-fallback-"))
  vi.stubEnv("CMB_COWORK_AGENT_HOME", root)
  vi.stubEnv("GIT_SSH_COMMAND", undefined)
  vi.stubEnv("GIT_SSH", undefined)
  vi.stubEnv("GIT_SSH_VARIANT", undefined)
  vi.spyOn(console, "log").mockImplementation(() => undefined)
  httpsFailure = undefined
  sshFailure = undefined
  httpsProbeFailure = undefined
  sshProbeFailure = undefined
  checkoutOrigin = url
  resolvePrivateGitExecutable.mockReset()
  resolvePrivateGitExecutable.mockResolvedValue("/usr/bin/git")
  runGitProcessTree.mockReset()
  runGit.mockReset()
  runGit.mockImplementation(async (_file, args: string[], options: { cwd: string }) => {
    if (args.includes("ls-remote")) {
      if (args.includes(url) && httpsProbeFailure) throw httpsProbeFailure
      if (args.includes(sshUrl) && sshProbeFailure) throw sshProbeFailure
      return { stdout: `${commit}\trefs/heads/${source.ref}\n`, stderr: "" }
    }
    if (args.includes("--show-toplevel")) {
      return { stdout: `${options.cwd}\n`, stderr: "" }
    }
    if (args.includes("get-url")) return { stdout: checkoutOrigin, stderr: "" }
    if (args.includes("@{upstream}")) return { stdout: `refs/remotes/origin/${source.ref}` }
    if (args.includes("rev-list")) return { stdout: "0" }
    if (args.includes("--show-current")) return { stdout: source.ref, stderr: "" }
    if (args.includes("clone")) {
      const checkout = args[args.length - 1]
      // Model a failed clone leaving partial files behind.
      await mkdir(checkout)
      await writeFile(join(checkout, "AGENTS.md"), "knowledge")
      if (args.includes(url) && httpsFailure) throw httpsFailure
      if (args.includes(sshUrl) && sshFailure) throw sshFailure
    }
    return { stdout: args.includes("rev-parse") ? `${commit}\n` : "", stderr: "" }
  })
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it("handles preflight timeout and address rewrites before opening a login window", async () => {
  const login = {
    mode: "system" as const,
    repoUrl: url,
    webContentsId: 17,
    signal: new AbortController().signal
  }
  const attempt = () =>
    withKnowledgeLogin(login, "main", (prepare) => prepare(join(root, "checkout")))
  runGit.mockRejectedValueOnce(Object.assign(new Error("sensitive details"), { killed: true }))
  await expect(attempt()).rejects.toThrow("知识库登录超时")
  runGit.mockResolvedValueOnce({ stdout: "https://other.test/secret" })
  await expect(attempt()).rejects.toThrow("本机 Git 重写了仓库地址")
  runGit.mockRejectedValueOnce(new Error("sensitive details"))
  await expect(attempt()).rejects.toBeInstanceOf(KnowledgeLoginError)
})

it.each([true, false])(
  "reports missing reusable credentials after successful login (%s)",
  async (missing) => {
    runGit.mockResolvedValueOnce({ stdout: url })
    runGitProcessTree.mockImplementationOnce(async (args: string[]) => {
      await mkdir(args.at(-1)!)
      return ""
    })
    if (missing) {
      runGitProcessTree.mockRejectedValueOnce(
        new Error("could not read Username: terminal prompts disabled")
      )
    } else {
      runGitProcessTree.mockResolvedValueOnce("")
    }

    const login = {
      mode: "system" as const,
      repoUrl: url,
      webContentsId: 17,
      signal: new AbortController().signal
    }
    const checkout = join(root, "checkout")
    await expect(
      withKnowledgeLogin(login, "main", (prepare) => prepare(checkout))
    ).resolves.toMatchObject({
      credentialsNotSaved: missing
    })
    expect(runGitProcessTree).toHaveBeenCalledTimes(2)
    expect(runGitProcessTree).toHaveBeenNthCalledWith(
      2,
      ["-C", join(root, "knowledge"), "credential", "fill"],
      expect.objectContaining({
        consume: expect.any(Function),
        env: expect.objectContaining({ GCM_INTERACTIVE: "never", GIT_TERMINAL_PROMPT: "0" })
      })
    )
  }
)

it("cancels a hanging branch validation after ten seconds without cancelling the next validation", async () => {
  vi.useFakeTimers()
  let firstSignal: AbortSignal | undefined
  runGit.mockImplementationOnce(async (_file, _args, options) => {
    firstSignal = options.signal
    return new Promise((_resolve, reject) => {
      firstSignal!.addEventListener(
        "abort",
        () => reject(new DOMException("aborted", "AbortError")),
        { once: true }
      )
    })
  })
  const pending = validateKnowledgeRepositorySource(source)
  const assertion = expect(pending).rejects.toMatchObject({
    name: "TimeoutError",
    message: "Git 分支配置检查超时（10 秒）",
    knowledgeGit: {
      operation: "check-ref-format",
      gitPathFromPath: "/usr/bin/git",
      elapsedMs: expect.any(Number),
      timeoutMs: 10_000,
      killed: true
    }
  })
  await vi.advanceTimersByTimeAsync(9_999)
  expect(firstSignal?.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  await assertion
  expect(firstSignal?.aborted).toBe(true)

  await expect(validateKnowledgeRepositorySource(source)).resolves.toMatchObject(source)
  expect(runGit.mock.calls[1][2].signal.aborted).toBe(false)
  expect(runGit.mock.calls[1][2].timeout).toBeUndefined()
  expect(vi.getTimerCount()).toBe(0)
})

it("preserves a real branch validation failure even if the timeout window elapses while resolving Git", async () => {
  vi.useFakeTimers()
  const branchError = Object.assign(
    new Error("fatal: 'invalid..branch' is not a valid branch name"),
    { code: 128 }
  )
  runGit.mockRejectedValueOnce(branchError)
  let resolveGitPath!: (value: string) => void
  resolvePrivateGitExecutable.mockImplementationOnce(
    () =>
      new Promise<string>((resolve) => {
        resolveGitPath = resolve
      })
  )

  const pending = validateKnowledgeRepositorySource(source)
  await vi.waitFor(() => expect(resolveGitPath).toBeDefined())
  await vi.advanceTimersByTimeAsync(10_000)
  resolveGitPath("/usr/bin/git")

  await expect(pending).rejects.toBe(branchError)
  expect(branchError).toMatchObject({
    knowledgeGit: {
      operation: "check-ref-format",
      gitPathFromPath: "/usr/bin/git",
      timeoutMs: 10_000,
      code: 128
    }
  })
  expect(runGit.mock.calls[0][2].timeout).toBeUndefined()
  expect(vi.getTimerCount()).toBe(0)
})

it("clones via SSH without trying HTTPS when SSH succeeds", async () => {
  const result = await syncKnowledgeRepository(source)
  const clones = runGit.mock.calls.filter((call) => call[1].includes("clone"))
  expect(clones).toHaveLength(1)
  expect(clones[0][1]).toContain(sshUrl)
  expect(clones[0][2].timeout).toBe(120_000)
  expect(result.commit).toBe(commit)
  expect(console.log).not.toHaveBeenCalled()
})

it("enables long paths for every knowledge Git command on Windows", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { value: "win32" })
  try {
    await syncKnowledgeRepository(source)
    for (const [, args] of runGit.mock.calls) {
      expect(args).toContain("core.longpaths=true")
    }
  } finally {
    Object.defineProperty(process, "platform", platform)
  }
})

it.each(["retry", "partial", "blocked", "rollback failed", "edited", "overwritten"])(
  "handles interrupted Windows write updates: %s",
  async (scenario) => {
    const write = { ...source, role: "write" as const }
    await syncKnowledgeRepository(write)
    const fallback = runGit.getMockImplementation()!
    const target = "b".repeat(40)
    let attempts = 0
    let rolledBack = false
    const failure = Object.assign(new Error("busy"), {
      code: 1,
      stderr:
        scenario === "overwritten"
          ? "Your local changes would be overwritten by merge"
          : "error: unable to unlink old '规范.md': Permission denied"
    })
    runGit.mockClear().mockImplementation(async (file, args: string[], options) => {
      if (args.includes("ls-remote")) return { stdout: `${target}\trefs/heads/${source.ref}` }
      if (args.includes("fetch") && args.includes(sshUrl)) throw new Error("SSH failed")
      if (args.includes("FETCH_HEAD^{commit}")) return { stdout: target }
      if (args.includes("merge")) {
        attempts++
        if (attempts === 1 || scenario === "blocked") throw failure
      }
      if (args.includes("reset")) {
        expect(args.slice(-2)).toEqual(["--hard", commit])
        if (scenario === "rollback failed") throw new Error("locked")
        rolledBack = true
      }
      if (attempts && !rolledBack && !["retry", "blocked"].includes(scenario)) {
        if (args.includes("status")) return { stdout: " M A.md" }
        if (
          args.includes("diff") &&
          !args.includes("--cached") &&
          (args.includes(commit) || scenario === "edited")
        ) {
          return { stdout: "A.md\0" }
        }
      }
      if (attempts > 1 && scenario === "retry" && args.includes("HEAD^{commit}"))
        return { stdout: target }
      return fallback(file, args, options)
    })
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!
    Object.defineProperty(process, "platform", { value: "win32" })
    try {
      const result = syncKnowledgeRepository(write)
      if (scenario === "retry") await expect(result).resolves.toMatchObject({ commit: target })
      else if (scenario === "rollback failed")
        await expect(result).rejects.toBeInstanceOf(KnowledgeCheckoutInvalidError)
      else if (scenario === "edited" || scenario === "overwritten")
        await expect(result).rejects.toThrow("查看变更")
      else await expect(result).rejects.toBe(failure)
    } finally {
      Object.defineProperty(process, "platform", platform)
    }
    expect(attempts).toBe(scenario === "retry" ? 2 : scenario === "blocked" ? 4 : 1)
    expect(rolledBack).toBe(scenario === "partial")
    const fetches = runGit.mock.calls.filter(([, args]) => args.includes("fetch"))
    expect(fetches).toHaveLength(2)
    expect(fetches[1][1]).toContain(url)
    expect(fetches[1][1]).toContain(`refs/heads/${source.ref}`)
    const operations = runGit.mock.calls.flatMap(([, args]) => args)
    expect(operations).not.toContain("clone")
    expect(operations.includes("update-ref")).toBe(scenario === "retry")
    expect(operations.includes("reset")).toBe(["partial", "rollback failed"].includes(scenario))
  }
)

it.each([
  { code: "EACCES" },
  { code: "ETIMEDOUT", killed: true, stderr: "fatal: not a git repository" },
  { code: 128, stderr: "fatal: unable to read tree: Permission denied" },
  { code: 128, stderr: "fatal: Authentication failed" },
  { code: 128, stderr: "fatal: unexpected failure" }
])("never rebuilds read for a transient or unrecognized Git failure: %j", async (details) => {
  await syncKnowledgeRepository(source)
  const failure = Object.assign(new Error("failure"), details)
  const fallback = runGit.getMockImplementation()!
  runGit.mockClear().mockImplementation(async (file, args: string[], options) => {
    if (args.includes("status")) throw failure
    return fallback(file, args, options)
  })
  await expect(syncKnowledgeRepository(source)).rejects.toBe(failure)
  const operations = runGit.mock.calls.flatMap(([, args]) => args)
  expect(operations).not.toContain("clone")
  expect(operations).not.toContain("reset")
  expect(operations).not.toContain("clean")
})

it.each(["connection failed", "timed out"])("falls back to HTTPS after SSH %s", async (reason) => {
  const previous = await syncKnowledgeRepository({
    role: "read" as const,
    idKey: source.idKey,
    url,
    ref: source.ref
  })
  runGit.mockClear()
  checkoutOrigin = "https://example.com/previous.git"
  sshFailure = new Error(reason)
  const result = await syncKnowledgeRepository(source)
  const clones = runGit.mock.calls.filter((call) => call[1].includes("clone"))
  expect(clones).toHaveLength(2)
  expect(clones[0][1]).toContain(sshUrl)
  expect(clones[0][2].timeout).toBe(120_000)
  expect(clones[1][1]).toContain(url)
  expect(clones[1][1]).toContain(source.ref)
  expect(clones[1][2].timeout).toBe(240_000)
  expect(result.updated).toBe(true)
  expect(result.path).toBe(previous.path)
  expect(await readFile(join(result.path, "AGENTS.md"), "utf8")).toBe("knowledge")
  expect(console.log).toHaveBeenCalledWith(
    "[knowledge_manage] SSH 克隆失败或超时，回退使用 HTTPS 重试",
    { ref: source.ref }
  )
  expect(await readdir(join(root, "knowledge"))).toHaveLength(1)
})

it("preserves the checkout and reports the HTTPS failure first when both clones fail", async () => {
  const previous = await syncKnowledgeRepository(source)
  checkoutOrigin = "https://example.com/previous.git"
  httpsFailure = Object.assign(new Error("https failed"), {
    code: null,
    killed: true,
    signal: "SIGTERM"
  })
  sshFailure = new Error("ssh failed")
  await expect(syncKnowledgeRepository(source)).rejects.toMatchObject({
    errors: [httpsFailure, sshFailure]
  })
  expect(httpsFailure).toMatchObject({
    knowledgeGit: {
      operation: "clone",
      gitPathFromPath: "/usr/bin/git",
      elapsedMs: expect.any(Number),
      timeoutMs: 240_000,
      code: null,
      killed: true,
      signal: "SIGTERM"
    }
  })
  expect(await readFile(join(previous.path, "AGENTS.md"), "utf8")).toBe("knowledge")
  expect(await readdir(join(root, "knowledge"))).toHaveLength(1)
})

it("falls back to HTTPS when an SSH remote check fails", async () => {
  const previous = await syncKnowledgeRepository(source)
  sshProbeFailure = new Error("remote check timed out")
  runGit.mockClear()
  const result = await syncKnowledgeRepository(source)
  const probes = runGit.mock.calls.filter((call) => call[1].includes("ls-remote"))
  expect(probes).toHaveLength(2)
  expect(probes[0][1]).toContain(sshUrl)
  expect(probes[0][2].timeout).toBe(120_000)
  expect(probes[1][1]).toContain(url)
  expect(probes[1][2].timeout).toBe(20_000)
  expect(result.path).toBe(previous.path)
  expect(runGit.mock.calls.filter((call) => call[1].includes("clone"))).toHaveLength(0)
  expect(console.log).toHaveBeenCalledWith(
    "[knowledge_manage] SSH 远端检查失败或超时，回退使用 HTTPS 重试",
    { ref: source.ref }
  )
})

it("preserves the checkout when both remote checks fail", async () => {
  const previous = await syncKnowledgeRepository(source)
  httpsProbeFailure = new Error("https remote check failed")
  sshProbeFailure = new Error("ssh remote check failed")
  runGit.mockClear()
  await expect(syncKnowledgeRepository(source)).rejects.toMatchObject({
    errors: [httpsProbeFailure, sshProbeFailure]
  })
  expect(runGit.mock.calls.filter((call) => call[1].includes("clone"))).toHaveLength(0)
  expect(await readFile(join(previous.path, "AGENTS.md"), "utf8")).toBe("knowledge")
  expect(await readdir(join(root, "knowledge"))).toHaveLength(1)
})

it("does not fall back or clone after an aborted remote check", async () => {
  const previous = await syncKnowledgeRepository(source)
  const cancelled = Object.assign(new Error("cancelled"), { name: "AbortError" })
  sshProbeFailure = cancelled
  runGit.mockClear()
  await expect(syncKnowledgeRepository(source)).rejects.toBe(cancelled)
  expect(runGit.mock.calls.filter((call) => call[1].includes("ls-remote"))).toHaveLength(1)
  expect(runGit.mock.calls.filter((call) => call[1].includes("clone"))).toHaveLength(0)
  expect(await readFile(join(previous.path, "AGENTS.md"), "utf8")).toBe("knowledge")
})

it("does not fall back for an aborted SSH clone", async () => {
  sshFailure = Object.assign(new Error("cancelled"), { name: "AbortError" })
  await expect(syncKnowledgeRepository(source)).rejects.toBe(sshFailure)
  expect(runGit.mock.calls.filter((call) => call[1].includes("clone"))).toHaveLength(1)
  expect(console.log).not.toHaveBeenCalled()
})

it("uses only the configured remote when the SSH address is missing or identical", async () => {
  httpsFailure = new Error("https failed")
  await expect(
    syncKnowledgeRepository({ role: "read" as const, idKey: "https-only", url, ref: source.ref })
  ).rejects.toBe(httpsFailure)
  sshFailure = new Error("ssh failed")
  await expect(
    syncKnowledgeRepository({ ...source, role: "read" as const, idKey: "ssh-only", url: sshUrl })
  ).rejects.toBe(sshFailure)
  expect(runGit.mock.calls.filter((call) => call[1].includes("clone"))).toHaveLength(2)
  expect(console.log).not.toHaveBeenCalled()
})

it("queries an existing checkout over SSH without prompting or trying HTTPS on success", async () => {
  vi.stubEnv("GCM_INTERACTIVE", "always")
  vi.stubEnv("GCM_MODAL_PROMPT", "true")
  vi.stubEnv("GIT_ASKPASS", "custom-askpass")
  vi.stubEnv("SSH_ASKPASS", "custom-ssh-askpass")
  await syncKnowledgeRepository(source)
  runGit.mockClear()

  await expect(syncKnowledgeRepository(source)).resolves.toMatchObject({ updated: false })
  const probes = runGit.mock.calls.filter((call) => call[1].includes("ls-remote"))
  expect(probes).toHaveLength(1)
  expect(probes[0][1]).toContain(sshUrl)
  expect(probes[0][1]).toContain("core.askPass=")
  expect(probes[0][2].env.GIT_SSH_COMMAND).toBeUndefined()
  expect(probes[0][2].env).toMatchObject({
    GCM_INTERACTIVE: "never",
    GCM_GUI_PROMPT: "0",
    GCM_MODAL_PROMPT: "false",
    GIT_CONFIG_KEY_0: "credential.interactive",
    GIT_CONFIG_VALUE_0: "false",
    GIT_ASKPASS: "",
    GIT_TERMINAL_PROMPT: "0",
    SSH_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never"
  })
})

it.each(['"/path with spaces/plink.exe" -i custom-key', "env SSH_PROFILE=work ssh -i custom-key"])(
  "passes an existing SSH command through unchanged: %s",
  async (command) => {
    vi.stubEnv("GIT_SSH_COMMAND", command)

    await syncKnowledgeRepository(source)
    const clone = runGit.mock.calls.find((call) => call[1].includes("clone"))
    expect(clone?.[2].env.GIT_SSH_COMMAND).toBe(command)
  }
)

it("lets Git use the selected SSH executable without adding a shell command", async () => {
  vi.stubEnv("GIT_SSH", "custom-ssh-wrapper")
  vi.stubEnv("GIT_SSH_VARIANT", "ssh")

  await syncKnowledgeRepository(source)
  const clone = runGit.mock.calls.find((call) => call[1].includes("clone"))
  expect(clone?.[2].env).toMatchObject({
    GIT_SSH: "custom-ssh-wrapper",
    GIT_SSH_VARIANT: "ssh",
    SSH_ASKPASS_REQUIRE: "never"
  })
  expect(clone?.[2].env.GIT_SSH_COMMAND).toBeUndefined()
})
