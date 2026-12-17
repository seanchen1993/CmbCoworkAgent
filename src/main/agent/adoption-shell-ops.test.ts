import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { extractShellFileOps } from "./exec-policy"
import { LocalSandbox } from "./local-sandbox"
import { ApprovalStore } from "./approval-store"
import { ToolOrchestrator } from "./tool-orchestrator"
import { setEventReporter, type CoworkEvent } from "../services/event-reporter"
import * as adoptionIndex from "../services/adoption-index"
import { AdoptionWorktrees } from "../services/adoption-worktree"
import { findPendingGensForFile, listPendingGenPaths } from "../services/adoption-index"
import {
  flushAdoptionEventOutbox,
  hasPendingGenerationsForCommit,
  initializeAdoptionTracker,
  measureForCommit,
  recordGen,
  recordShellFileOps,
  shutdownAdoptionTrackerAfterWrites,
  waitForAdoptionRecordGenIdleForTest
} from "../services/adoption-tracker"

const fixture = vi.hoisted(() => ({ root: "" }))
vi.mock("../storage", async (load) => ({
  ...(await load<typeof import("../storage")>()),
  getOpenworkDir: () => fixture.root,
  getUserInfo: () => null
}))

describe("literal cd in agent file operations", () => {
  const cwd = "D:\\Proj\\Git\\0-项目模式\\T26PGO11"
  const root = "D:\\Proj\\Git\\LU83.10_Robot"
  it("keeps the Windows directory for every rm operand before a build pipeline", () => {
    expect(
      extractShellFileOps(
        'cd "' +
          root +
          '" && rm -f SignServiceVerify.java SignServiceVerify.class SmWrapperRepro.java && mvn -q compile 2>&1 | tail -10; echo "exit=$?"',
        cwd
      )
    ).toEqual([
      {
        op: "rm",
        paths: ["SignServiceVerify.java", "SignServiceVerify.class", "SmWrapperRepro.java"].map(
          (name) => root + "\\" + name
        )
      }
    ])
  })
  it("normalizes both operands, repeated relative changes, spaces and git operations", () => {
    expect(
      extractShellFileOps(
        'cd -- "../仓库 A"&&git mv "old name.ts" sub/a.ts;cd sub\ngit rm -- a.ts',
        "/work/session"
      )
    ).toEqual([
      { op: "mv", paths: ["/work/仓库 A/old name.ts"], dest: "/work/仓库 A/sub/a.ts" },
      { op: "rm", paths: ["/work/仓库 A/sub/a.ts"] }
    ])
    expect(extractShellFileOps('cd /d "C:\\repo space" && mv x.js y.js', cwd, "cmd")).toEqual([
      { op: "mv", paths: ["C:\\repo space\\x.js"], dest: "C:\\repo space\\y.js" }
    ])
    expect(extractShellFileOps("cd /d/Proj/Git/LU83.10_Robot && rm a.ts", cwd)).toEqual([
      { op: "rm", paths: [root + "\\a.ts"] }
    ])
    expect(extractShellFileOps('cd "' + root + '"; rm -f a.ts || true', cwd, "powershell")).toEqual(
      [{ op: "rm", paths: [root + "\\a.ts"] }]
    )
  })
  it.each([
    'cd "$repo" && rm a.ts',
    'cd "$(pwd)" && rm a.ts',
    "cd - && mv a.ts b.ts",
    "cd ../repo* && rm a.ts",
    "cd target | cat; rm a.ts",
    "true || cd target; rm a.ts",
    "false && cd target; rm a.ts",
    "cd repo && git rm --cached a.ts",
    "cd repo && git mv -n a.ts b.ts",
    "(cd other && rm a.ts)",
    'echo "cd dir && rm a.ts"',
    "cat <<EOF\nrm a.ts\nEOF",
    'cd bad && rm "unterminated'
  ])("never guesses a path from %s", (command) => {
    expect(extractShellFileOps(command, cwd)).toEqual([])
  })
})

describe.skipIf(process.platform === "win32")("agent cleanup and Git attribution", () => {
  const events: CoworkEvent[] = []
  let repo: string, workspace: string, sandbox: LocalSandbox
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim()
  const pending = (file: string) => findPendingGensForFile(file, 0)
  async function generate(file: string, count = 1) {
    const generatedContent = Array.from(
      { length: count },
      (_, i) => `int value${i} = ${i};\n`
    ).join("")
    await mkdir(dirname(file), { recursive: true })
    const editing = existsSync(file)
    await appendFile(file, generatedContent)
    recordGen({
      filePath: file,
      generatedContent,
      workspacePath: workspace,
      threadId: "cleanup",
      tool: editing ? "edit_file" : "write_file"
    })
  }
  async function background(command: string) {
    const receipt = await sandbox.executeBackground(command)
    const task = receipt.match(/id: ([a-f0-9-]+)/)?.[1]
    expect(task, receipt).toBeTruthy()
    expect(await sandbox.waitForTaskOutput(task!, { timeoutMs: 5000 })).toMatchObject({
      status: "completed",
      result: { exitCode: 0 }
    })
  }
  beforeEach(async () => {
    events.length = 0
    fixture.root = await realpath(await mkdtemp(join(tmpdir(), "adoption-cleanup-")))
    repo = join(fixture.root, "业务 仓库")
    workspace = join(fixture.root, "项目模式", "project")
    await mkdir(workspace, { recursive: true })
    await mkdir(repo)
    git("init", "-q")
    git("config", "user.name", "fixture")
    git("config", "user.email", "fixture@example.invalid")
    const registry = join(fixture.root, "git-hooks", "repos.json")
    await mkdir(dirname(registry))
    await writeFile(registry, JSON.stringify([{ gitRoot: repo, enabled: true }]))
    sandbox = new LocalSandbox({
      rootDir: workspace,
      runId: "cleanup",
      windowsSandbox: "none",
      shellFileTelemetry: false
    })
    sandbox.setOrchestrator(
      new ToolOrchestrator(
        new ApprovalStore(),
        (command, mode, cwd) => sandbox.executeRaw(command, mode, undefined, undefined, { cwd }),
        async () => ({ type: "approve", tool_call_id: "test" }),
        () => true
      )
    )
    setEventReporter({
      report: async (event) => {
        events.push(event)
        return { ok: true, status: 200 }
      }
    })
    expect(await initializeAdoptionTracker()).toBe(true)
  })
  afterEach(async () => {
    await LocalSandbox.cancelBackgroundTasksAndWait("cleanup")
    await shutdownAdoptionTrackerAfterWrites()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(fixture.root, { recursive: true, force: true })
  })

  it("closes only the generated files actually removed across the two execution modes", async () => {
    const files = ["SmWrapperVerify.java", "SignServiceVerify.java", "SmWrapperRepro.java"].map(
      (f) => join(repo, f)
    )
    const sibling = join(repo, "SmWrapperVerify.java.extra.ts")
    // Seven generations on three files, 34 + 48 + 40 lines in total.
    for (const count of [10, 12, 5, 7]) await generate(files[0], count)
    for (const count of [30, 18]) await generate(files[1], count)
    await generate(files[2], 40)
    await generate(sibling)
    await waitForAdoptionRecordGenIdleForTest()
    const ids = files.flatMap((file) => pending(file).map((r) => r.event_id))
    expect(ids).toHaveLength(7)
    const cd = 'cd "' + repo + '" && '
    expect(
      (
        await sandbox.execute(
          cd + "rm -f SmWrapperVerify.java SmWrapperVerify.class && git status --short"
        )
      ).exitCode
    ).toBe(0)
    await waitForAdoptionRecordGenIdleForTest()
    expect(files.map((file) => pending(file).length)).toEqual([0, 2, 1])
    await background(
      cd +
        'rm -f SignServiceVerify.java SignServiceVerify.class SmWrapperRepro.java SmWrapperRepro.class SmWrapperVerify.java SmWrapperVerify.class && echo ok 2>&1 | tail -10; echo "exit=$?"'
    )
    await waitForAdoptionRecordGenIdleForTest()
    await flushAdoptionEventOutbox()
    expect(files.every((file) => !existsSync(file))).toBe(true)
    expect(listPendingGenPaths(0).map((r) => r.file_path)).toEqual([sibling])
    const adoptions = events.filter((e) => e.eventName === "code_adopt")
    expect(adoptions.map((e) => e.properties?.genEventId).sort()).toEqual(ids.sort())
    expect(adoptions.reduce((sum, e) => sum + Number(e.properties?.generatedLineCount), 0)).toBe(
      122
    )
    for (const e of adoptions)
      expect(e.properties).toMatchObject({
        reason: "agent_rm",
        measureSource: "agent_file_op",
        verdict: "superseded",
        effectiveGeneratedLineCount: 0,
        adoptedLineCount: 0
      })
  })

  it("keeps the original generation through a background directory move and a foreground rename, then measures the new file", async () => {
    const original = join(repo, "src", "before.java")
    const moved = join(repo, "dest", "src", "before.java")
    const final = join(repo, "dest", "src", "after.java")
    await generate(original)
    await mkdir(join(repo, "dest"))
    await waitForAdoptionRecordGenIdleForTest()
    const id = pending(original)[0].event_id
    await background('cd "../../业务 仓库" && mv src dest')
    await waitForAdoptionRecordGenIdleForTest()
    expect(pending(moved)[0]?.event_id).toBe(id)
    expect(
      (await sandbox.execute('cd "' + repo + '" && cd dest/src && mv before.java after.java'))
        .exitCode
    ).toBe(0)
    await waitForAdoptionRecordGenIdleForTest()
    expect(pending(final)[0]?.event_id).toBe(id)
    git("add", ".")
    git("commit", "-qm", "move")
    const sha = git("rev-parse", "HEAD")
    expect(await measureForCommit([], sha, Date.now(), repo)).toBe(true)
    await flushAdoptionEventOutbox()
    const adopts = events.filter((e) => e.eventName === "code_adopt")
    expect(adopts).toHaveLength(1)
    expect(adopts[0].properties).toMatchObject({
      genEventId: id,
      commitSha: sha,
      verdict: "committed",
      adoptedLineCount: 1
    })
  })

  it("does not void an absent namesake at the original cwd", async () => {
    const here = join(repo, "here", "verify.ts")
    const there = join(repo, "there", "verify.ts")
    await generate(here)
    await generate(there)
    await waitForAdoptionRecordGenIdleForTest()
    await rm(here)
    await rm(there)
    recordShellFileOps("cd ../there && rm verify.ts", dirname(here), 0)
    await waitForAdoptionRecordGenIdleForTest()
    expect(pending(here)).toHaveLength(1)
    expect(pending(there)).toHaveLength(0)
  })

  it("keeps a fast commit eligible while the original write is still being indexed", async () => {
    const gate = Promise.withResolvers<"inside">()
    vi.spyOn(AdoptionWorktrees.prototype, "check").mockReturnValueOnce(gate.promise)
    try {
      const original = join(repo, "old.ts")
      const final = join(repo, "renamed.ts")
      await generate(original)
      await rename(original, final)
      recordShellFileOps('cd "' + repo + '" && mv old.ts renamed.ts', workspace, 0)
      git("add", ".")
      git("commit", "-qm", "quick move")
      const sha = git("rev-parse", "HEAD")
      const snapshots = [
        { absPath: final, stagedContent: Buffer.from(git("show", "HEAD:renamed.ts")) }
      ]
      expect(hasPendingGenerationsForCommit(snapshots, Date.now())).toBe(true)
      expect(
        hasPendingGenerationsForCommit([{ absPath: join(repo, "other.ts"), stagedContent: null }])
      ).toBe(false)
      const result = measureForCommit(snapshots, sha, Date.now(), repo)
      setTimeout(() => gate.resolve("inside"), 100)
      expect(await result).toBe(true)
      await waitForAdoptionRecordGenIdleForTest()
      await flushAdoptionEventOutbox()
      expect(events.find((e) => e.eventName === "code_adopt")?.properties).toMatchObject({
        commitSha: sha,
        verdict: "committed",
        adoptedLineCount: 1
      })
    } finally {
      gate.resolve("inside")
    }
  })

  it("uses one measurement transaction for batch cleanup without launching Git", async () => {
    const names = Array.from({ length: 72 }, (_, i) => `part-${i}.ts`)
    for (const name of names) await generate(join(repo, name))
    await waitForAdoptionRecordGenIdleForTest()
    expect(listPendingGenPaths(0)).toHaveLength(names.length)
    const commit = vi.spyOn(adoptionIndex, "commitAdoptionMeasurements")
    const trace = join(fixture.root, "git-trace.jsonl")
    vi.stubEnv("GIT_TRACE2_EVENT", trace)
    await background(`cd "${repo}" && rm -f ${names.join(" ")} part-1.ts`)
    await waitForAdoptionRecordGenIdleForTest()
    expect(listPendingGenPaths(0)).toHaveLength(0)
    expect(commit).toHaveBeenCalledTimes(1)
    expect(commit.mock.calls[0][0]).toHaveLength(names.length)
    expect(existsSync(trace)).toBe(false)
  })

  it("does not wait for an unrelated slow Git check to process a directory cleanup", async () => {
    const deleted = join(repo, "discard", "Verify.java")
    const retained = join(repo, "discarded", "Keep.java")
    await generate(deleted)
    await waitForAdoptionRecordGenIdleForTest()
    const gate = Promise.withResolvers<"inside">()
    vi.spyOn(AdoptionWorktrees.prototype, "check").mockReturnValueOnce(gate.promise)
    try {
      await generate(retained)
      await rm(dirname(deleted), { recursive: true })
      recordShellFileOps("rm -rf discard", repo, 0)
      await vi.waitFor(() => expect(pending(deleted)).toHaveLength(0))
    } finally {
      gate.resolve("inside")
    }
    await waitForAdoptionRecordGenIdleForTest()
    expect(pending(retained)).toHaveLength(1)
  })

  it("holds both events if Git verification is delayed and never restores the deleted baseline", async () => {
    const file = join(repo, "Verify.java")
    vi.spyOn(AdoptionWorktrees.prototype, "check").mockResolvedValueOnce("unknown")
    await generate(file)
    await waitForAdoptionRecordGenIdleForTest()
    expect(adoptionIndex.listDueGenerationRepoChecks(Infinity, 5).map((r) => r.file)).toEqual([
      file
    ])
    await rm(file)
    recordShellFileOps("rm Verify.java", repo, 0)
    recordShellFileOps("rm -f Verify.java", repo, 0)
    await waitForAdoptionRecordGenIdleForTest()
    await flushAdoptionEventOutbox()
    expect(events).toHaveLength(0)
    expect(adoptionIndex.settleGenerationRepoCheck(file, "inside", Date.now())).toBe(1)
    await flushAdoptionEventOutbox()
    expect(events.map((e) => e.eventName).sort()).toEqual(["code_adopt", "code_gen"])
    expect(events.find((e) => e.eventName === "code_adopt")?.properties?.reason).toBe("agent_rm")
    expect(pending(file)).toHaveLength(0)
  })

  it("respects missing destinations, retained sources and failure", async () => {
    const file = join(repo, "a.ts")
    await generate(file)
    recordShellFileOps("git rm --cached a.ts", repo, 0)
    recordShellFileOps("rm -f a.ts", repo, 0)
    await waitForAdoptionRecordGenIdleForTest()
    expect(pending(file)).toHaveLength(1)
    await rm(file)
    recordShellFileOps("rm a.ts", repo, 1)
    recordShellFileOps("rm a.ts", repo, null)
    recordShellFileOps("mv a.ts missing.ts", repo, 0)
    await mkdir(join(repo, "empty"))
    recordShellFileOps("mv a.ts empty", repo, 0)
    await waitForAdoptionRecordGenIdleForTest()
    expect(pending(file)).toHaveLength(1)
  })
})
