import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Worker } from "node:worker_threads"
import { expect, it, vi } from "vitest"
import { cachePath } from "./devagent-cache"
import type { DiagnosticFields } from "./diagnostics"
import type { InclusionEvent, WorkerConfig } from "./protocol"

// Production uses electron-vite's bundled worker. Run its same entry in an actual
// Node worker here, with an isolated DevAgent home and a loopback HTTP receiver.
vi.mock("./inclusion-worker?nodeWorker", () => ({
  default: ({ workerData }: { workerData: WorkerConfig }) =>
    new Worker("require('tsx/cjs'); require(require('node:worker_threads').workerData.entry)", {
      eval: true,
      workerData: {
        ...workerData,
        entry: resolve("src/main/services/inclusion/inclusion-worker.ts")
      }
    })
}))
vi.mock("../adoption-tracker", async (importActual) => ({
  ...(await importActual<typeof import("../adoption-tracker")>()),
  recordGen: vi.fn(),
  recordShellEdit: vi.fn(async () => undefined)
}))
import {
  clearAdoptionContext,
  getGenerationAttribution,
  isCodeFile,
  recordGen,
  recordShellEdit,
  setAdoptionContext
} from "../adoption-tracker"
import { LocalSandbox } from "../../agent/local-sandbox"
import { flushLogs, writeMainLog } from "../../logging"
import * as storage from "../../storage"
import { captureInclusion, startInclusionReporting, stopInclusionReporting } from "./client"
import { repositoryFor } from "./repository"

it("batches real standard and Bash First tool writes directly, preserving independent adoption and DevAgent state", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "inclusion-app-")))
  const batches: InclusionEvent[][] = []
  const bodySizes: number[] = []
  let unacknowledged: string[] | undefined
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const payload = Buffer.concat(chunks)
    bodySizes.push(payload.byteLength)
    const body = JSON.parse(payload.toString())
    if (
      req.url !== "/api/report/inclusion-rate" ||
      req.method !== "POST" ||
      !Array.isArray(body.inclusion_events)
    ) {
      res.writeHead(400).end()
      return
    }
    if (!unacknowledged) {
      unacknowledged = body.inclusion_events.map((event: InclusionEvent) => event.report_id)
      res.writeHead(503).end()
      return
    }
    batches.push(body.inclusion_events)
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ returnCode: "SUC0000", body: null }))
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const endpoint =
    "http://127.0.0.1:" + (server.address() as { port: number }).port + "/api/report/inclusion-rate"
  const repo = join(dir, "repo")
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" })
  const mainLog = join(dir, "main.log")
  const logPath = vi.spyOn(storage, "getMainLogPath").mockReturnValue(mainLog)
  const toMainLog =
    (level: string) =>
    (...args: unknown[]) => {
      if (args[0] === "[InclusionRate]") writeMainLog(level, args)
    }
  const info = vi.spyOn(console, "info").mockImplementation(toMainLog("INFO"))
  const warn = vi.spyOn(console, "warn").mockImplementation(toMainLog("WARN"))
  const fieldsFor = (event: string): DiagnosticFields[] =>
    [...info.mock.calls, ...warn.mock.calls]
      .filter(([tag, name]) => tag === "[InclusionRate]" && name === event)
      .map(([, , fields]) => fields)
  try {
    await mkdir(repo)
    git(repo, "init", "-qb", "main")
    git(repo, "config", "user.name", "Integration")
    git(repo, "config", "user.email", "test@example.invalid")
    git(repo, "remote", "add", "origin", "https://user:private@git.invalid/group/repo.git")
    const edit = join(repo, "已有.ts")
    const shell = join(repo, "shell.ts")
    await writeFile(edit, "abcgh\nabcgh")
    await writeFile(shell, "const a = 1\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "seed")
    const cacheDir = join(dir, ".devagent", "edit-tmp")
    const sandbox = new LocalSandbox({
      rootDir: repo,
      runId: "thread",
      windowsSandbox: "none",
      shellFileTelemetry: true
    })
    const actor = {
      user_id: "staff",
      user_name: "User",
      model: "model",
      session_id: "root-thread",
      skills: ["skill"]
    }
    setAdoptionContext("thread", {
      rootThreadId: actor.session_id,
      modelId: "local-model-id",
      modelName: actor.model,
      usedSkills: ["skill-v1.0.0"]
    })
    startInclusionReporting(
      { endpoint, dataDir: dir, devAgentCacheDir: cacheDir, version: "test" },
      (thread, file) =>
        isCodeFile(file)
          ? {
              user_id: actor.user_id,
              user_name: actor.user_name,
              ...getGenerationAttribution(thread)
            }
          : undefined
    )
    expect((await sandbox.write(join(repo, "new.py"), "print(1)\n")).error).toBeUndefined()
    expect((await sandbox.write(join(repo, "new.py"), "duplicate")).error).toBeTruthy()
    await sandbox.read(edit)
    expect((await sandbox.edit(edit, "abcgh", "abcNEWgh", true)).error).toBeUndefined()
    const writer = sandbox as unknown as { writeFileEncoded: () => Promise<never> }
    vi.spyOn(writer, "writeFileEncoded").mockRejectedValueOnce(new Error("file write failed"))
    expect((await sandbox.edit(edit, "abcNEWgh", "failed-edit", true)).error).toBeTruthy()
    expect(await readFile(edit, "utf8")).toBe("abcNEWgh\nabcNEWgh")
    const result = await sandbox.execute("echo 'const a = 2' > shell.ts")
    expect(result.exitCode, result.output).toBe(0)
    expect((await sandbox.execute("cp shell.ts copy.ts")).exitCode).toBe(0)
    expect(vi.mocked(recordGen)).toHaveBeenCalledTimes(2)
    expect(vi.mocked(recordShellEdit)).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(batches.flat()).toHaveLength(4), { timeout: 10_000 })
    // Worker diagnostics must reach the App's main console, including the peer's actual acknowledgment.
    await vi.waitFor(() =>
      expect(fieldsFor("batch_ack").flatMap((fields) => fields.queueIds!)).toHaveLength(4)
    )
    expect(fieldsFor("ready")).toHaveLength(1)
    expect(fieldsFor("capture_skipped")).toContainEqual(
      expect.objectContaining({
        file: "已有.ts",
        tool: "edit_file",
        reason: "write_cancelled_or_failed"
      })
    )
    const queued = fieldsFor("capture_queued")
    expect(queued).toHaveLength(3)
    for (const [tool, file, cache, count] of [
      ["write_file", "new.py", "not_needed", 1],
      ["edit_file", "已有.ts", "written", 2],
      ["execute", "shell.ts", "written", 1]
    ] as const) {
      const edit = queued.find((fields) => fields.tool === tool)!
      expect(edit).toMatchObject({ file, cache, count })
      expect(
        batches.flat().find((event) => event.report_id === edit.firstReportId)?.file_name
      ).toBe("repo/" + file)
      const acknowledged = fieldsFor("batch_ack").flatMap((fields) => fields.queueIds!)
      for (let id = edit.firstQueueId!; id <= edit.lastQueueId!; id++)
        expect(acknowledged).toContain(id)
    }
    expect(fieldsFor("batch_retry")).toContainEqual(
      expect.objectContaining({ reason: "http", httpStatus: 503, retryInMs: expect.any(Number) })
    )
    for (const fields of fieldsFor("batch_ack"))
      expect(fields).toMatchObject({ httpStatus: 200, returnCode: "SUC0000" })
    await flushLogs()
    const persisted = await readFile(mainLog, "utf8")
    for (const event of ["ready", "capture_queued", "batch_retry", "batch_ack"]) {
      expect(persisted).toContain("[InclusionRate] " + event)
    }
    expect(persisted).toContain('"returnCode":"SUC0000"')
    const diagnostics = JSON.stringify(
      [...info.mock.calls, ...warn.mock.calls].filter(([tag]) => tag === "[InclusionRate]")
    )
    for (const privateValue of [
      endpoint,
      dir,
      actor.user_id,
      "user:private",
      "test@example.invalid",
      "abcNEWgh",
      "print(1)",
      "failed-edit"
    ])
      expect(diagnostics).not.toContain(privateValue)
    expect(batches.some((b) => b.length > 1)).toBe(true)
    const events = batches.flat()
    for (const event of events) {
      expect(event).toMatchObject({
        ...actor,
        repo_name: "repo",
        branch: "main",
        git_remote: "https://git.invalid/group/repo.git",
        git_user_name: "Integration",
        git_email: "test@example.invalid",
        ext_version: "test",
        source: "devclaw",
        type: "ai"
      })
      expect(event.report_id).toMatch(/^[0-9a-f]{32}$/)
      expect(Number(event.time)).toBeGreaterThan(0)
    }
    expect(new Set(events.map((e) => e.report_id)).size).toBe(4)
    expect(events.map((e) => e.report_id)).toEqual(expect.arrayContaining(unacknowledged!))
    expect(
      events
        .filter((e) => e.file_name === "repo/已有.ts")
        .map((e) => [e.changed_text, e.code_range.start.line])
    ).toEqual([
      ["NEW", 1],
      ["NEW", 2]
    ])
    expect(events.find((e) => e.file_name === "repo/shell.ts")).toMatchObject({
      changed_text: "2",
      language: "typescript"
    })
    expect(events.find((e) => e.file_name === "repo/new.py")).toMatchObject({
      changed_text: "print(1)\n",
      language: "python"
    })
    expect(JSON.parse(await readFile(cachePath(cacheDir, edit), "utf8")).change).toEqual([
      "abcNEWgh\n"
    ])
    expect(JSON.parse(await readFile(cachePath(cacheDir, shell), "utf8")).change).toEqual([
      "const a = 2\n"
    ])
    await expect(readFile(cachePath(cacheDir, join(repo, "new.py")))).rejects.toMatchObject({
      code: "ENOENT"
    })

    // Admit a whole burst before the worker can acknowledge any captures.
    const burst = Array.from({ length: 100 }, (_, n) => "burst-" + n + ".ts")
    for (const file of burst) {
      expect(
        captureInclusion(
          "thread",
          {
            filePath: join(repo, file),
            before: "",
            after: "export const value = 1\n"
          },
          "write_file"
        )
      ).toBeDefined()
    }
    const largeLine = "x".repeat(16_383) + "😀" + "\t".repeat(270_000)
    captureInclusion(
      "thread",
      { filePath: join(repo, "large.ts"), before: "", after: largeLine },
      "write_file"
    )
    // Cross the in-memory staging limit with small edits to large existing images.
    const retained = "//" + "x".repeat(600_000) + "\n"
    const spilled = Array.from({ length: 10 }, (_, n) => "overflow-" + n + ".ts")
    for (const file of spilled) {
      captureInclusion(
        "thread",
        {
          filePath: join(repo, file),
          before: "const k = 0\n" + retained,
          after: "const k = 1\n" + retained,
          repository: { root: repo, branch: "main" }
        },
        "execute"
      )
    }
    await vi.waitFor(
      () => {
        const received = batches.flat().slice(events.length)
        expect(new Set(received.map((event) => event.file_name))).toEqual(
          new Set([...burst, "large.ts", ...spilled].map((file) => "repo/" + file))
        )
        const fragments = received.filter((event) => event.file_name === "repo/large.ts")
        expect(fragments.map((event) => event.changed_text).join("")).toBe(largeLine)
        expect(fragments[0].code_range.end.character).toBe(16_383)
        expect(fragments[1].code_range.start).toEqual(fragments[0].code_range.end)
        expect(
          received
            .filter((event) => event.file_name.includes("overflow-"))
            .every((event) => event.changed_text === "1")
        ).toBe(true)
      },
      { timeout: 15_000 }
    )
    expect(Math.max(...bodySizes)).toBeLessThanOrEqual(256 * 1024)
    expect(fieldsFor("capture_skipped")).not.toContainEqual(
      expect.objectContaining({ reason: "capture_storage_exhausted" })
    )
  } finally {
    await stopInclusionReporting()
    info.mockRestore()
    warn.mockRestore()
    logPath.mockRestore()
    clearAdoptionContext("thread")
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)

it("uses the nested repository, switches branches immediately, and resolves linked worktrees without an origin", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "inclusion-worktree-")))
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" })
  try {
    const repo = join(dir, "nested")
    await mkdir(repo)
    git(dir, "init", "-qb", "parent")
    git(repo, "init", "-qb", "first")
    git(
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "seed"
    )
    const filePath = join(repo, "nested.ts")
    expect(await repositoryFor({ filePath })).toMatchObject({
      repo_name: "nested",
      file_name: "nested/nested.ts",
      branch: "first"
    })
    git(repo, "switch", "-qc", "second")
    expect((await repositoryFor({ filePath })).branch).toBe("second")
    const wt = join(dir, "linked")
    git(repo, "worktree", "add", "-q", "-b", "linked-feature", wt)
    expect(await repositoryFor({ filePath: join(wt, "x.ts") })).toMatchObject({
      repo_name: "linked",
      file_name: "linked/x.ts",
      branch: "linked-feature"
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
