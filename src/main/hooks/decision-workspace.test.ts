import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LocalSandbox } from "../agent/local-sandbox"
import {
  runCompletionHooksWithRevision,
  runPostSkillUseHooksForActivatedSkills
} from "../agent/skill-lifecycle/completion-hooks"
import { createSkillUseTracker } from "../agent/skill-lifecycle/tracker"
import { getWorkspaceHooks } from "../storage"
import { collectDiff, workspaceFile } from "./changed-files"
import { runHooks } from "./runner"
import { createHookScope } from "./scope"

vi.mock("../services/event-reporter", () => ({ trackEvent: vi.fn() }))

let root: string
const java = "src/Orders.java"
const policy = "Spring @Transactional 事务方法内禁止直接调用 Kafka 客户端发送消息。"
const rule = { type: "decision", prompt: policy, includeDiff: true, files: ["**/*.java"] }
const source = (body: string) =>
  [
    "class Orders {",
    "  @Transactional",
    "  void save() {",
    "    persist();",
    body,
    "  }",
    "}"
  ].join("\n")
const violation = source('    kafkaTemplate.send("orders", order);')
const fixed =
  source("    publisher.publishEvent(order);") + "\n// @TransactionalEventListener handles delivery"
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" })
const send = vi.fn()
const write = (path: string, text: string) => writeFileSync(join(root, path), text)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "decision-ws-"))
  mkdirSync(join(root, "src"))
  mkdirSync(join(root, ".cmbdevclaw/hooks"), { recursive: true })
  write(".cmbdevclaw/hooks/stop.json", JSON.stringify({ ...rule, event: "Stop" }))
  write(
    ".cmbdevclaw/hooks/commit.json",
    JSON.stringify({
      ...rule,
      event: "PreToolUse",
      matcher: "execute",
      if: "execute(git commit*)"
    })
  )
  git("init", "-q")
  write(java, source(""))
  git("add", java)
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "baseline"
  )
  write("src/Old.java", "old-user-content")
  vi.stubEnv("CMB_JEV_MODE", "active")
  vi.stubEnv("CMB_JEV_API_KEY", "private")
  vi.stubEnv("CMB_JEV_BASE_URL", "https://test.invalid")
  // Only the decision service is simulated. Use the actual outbound patch as evidence.
  vi.stubGlobal(
    "fetch",
    send.mockReset().mockImplementation((_, init) => {
      const { state } = JSON.parse(init.body)
      const direct =
        state.diff.includes("@Transactional") && state.diff.includes("+    kafkaTemplate.send")
      return Response.json({ answers: { violation: { noul: direct ? 0.95 : 0.05 } } })
    })
  )
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(root, { recursive: true, force: true })
})

describe("workspace decision policies", () => {
  it.each([true, false])(
    "revises Stop once and detects unchanged content (repair %s)",
    async (repair) => {
      const hooks = getWorkspaceHooks(root)
      expect(hooks).toHaveLength(2)
      expect(
        await runHooks(hooks, "Stop", { workspacePath: root, changedFiles: ["README.md"] })
      ).toBeNull()
      expect(send).not.toHaveBeenCalled()
      write(java, violation)
      const runRevision = vi.fn(async () => write(java, repair ? fixed : violation))
      const sendNotice = vi.fn()
      const result = await runCompletionHooksWithRevision({
        threadId: "test",
        workspacePath: root,
        hookScope: createHookScope(),
        abortSignal: new AbortController().signal,
        maxRevisionAttempts: 3,
        revisionPromptPrefix: "revision",
        getStopContext: () => ({ changedFiles: [java] }),
        runRevision,
        sendNotice,
        sendError: vi.fn()
      })
      expect(runRevision).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(policy))
      expect(result).toBe(repair ? "passed" : "halted")
      expect(send).toHaveBeenCalledTimes(repair ? 2 : 1)
      const { state } = JSON.parse(send.mock.calls[0][1].body)
      expect(state.diff).not.toContain("old-user-content")
      expect(state.changed_files).toEqual([java])
      expect(state.stop_context.changedFiles).toEqual([java])
      if (repair)
        expect(JSON.parse(send.mock.calls[1][1].body).state.diff).toContain(
          "TransactionalEventListener"
        )
      else expect(sendNotice).toHaveBeenCalledWith(expect.stringContaining("文件内容未变"))
    }
  )

  it("blocks the sandbox commit with staged violations and allows the repaired commit", async () => {
    write(java, violation)
    git("add", java)
    const sandbox = new LocalSandbox({
      rootDir: root,
      hooks: getWorkspaceHooks(root),
      turnChangedFiles: new Set([java])
    })
    await sandbox.runPreToolUseHookForTool("execute", { command: "git status" })
    expect(send).not.toHaveBeenCalled()
    const blocked = await sandbox.execute("git commit --dry-run")
    expect(blocked.output).toContain("[Hook blocked]")
    expect(blocked.exitCode).toBe(1)
    write(java, fixed)
    git("add", java)
    const allowed = await sandbox.execute("git commit --dry-run")
    expect(allowed.exitCode).toBe(0)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it("attributes foreground shell writes to the next PostToolUse and PreToolUse only", async () => {
    const changed = new Set<string>()
    const seen: Array<[string, string[] | undefined]> = []
    const sandbox = new LocalSandbox({
      rootDir: root,
      turnChangedFiles: changed,
      hookResolver: (event, context) => {
        seen.push([event, context.changedFiles])
        return getWorkspaceHooks(root)
      }
    })
    expect((await sandbox.execute("printf 'new content' > src/Orders.java")).exitCode).toBe(0)
    expect([...changed]).toEqual([java])
    await sandbox.runPreToolUseHookForTool("execute", { command: "git status" })
    expect(seen).toEqual([
      ["PreToolUse", []],
      ["PostToolUse", [java]],
      ["PreToolUse", [java]]
    ])
  })

  it("bounds untracked and non-git source, rejects escapes, and shares the budget", async () => {
    write("src/A.java", "start" + "x".repeat(20000) + "end")
    write("src/B.java", "second" + "y".repeat(90000) + "last")
    const signal = new AbortController().signal
    for (const gitRepo of [true, false]) {
      if (!gitRepo) rmSync(join(root, ".git"), { recursive: true })
      const diff = await collectDiff(root, ["src/A.java", "src/B.java"], signal)
      expect(diff.length).toBeLessThanOrEqual(8000)
      expect(diff).toMatch(/start[\s\S]+end[\s\S]+second[\s\S]+last/)
    }
    expect(workspaceFile(root, "../outside")).toBeUndefined()
    expect(workspaceFile(root, join(root, java))).toBe(java)
    write("private.txt", "not-source")
    symlinkSync(join(root, "private.txt"), join(root, "src/link.java"))
    expect(
      await collectDiff(join(root, "src"), ["../private.txt", "link.java"], signal)
    ).not.toContain("not-source")
  })

  it("sends actual paths via command and HTTP JSON and to PostSkillUse", async () => {
    const hooks = getWorkspaceHooks(root).filter((h) => h.event === "Stop")
    const context = {
      workspacePath: root,
      changedFiles: [java],
      stopContext: { changedFiles: [java] }
    }
    const observed = vi.fn()
    await runHooks(
      [{ ...hooks[0], event: "Stop", type: "command", command: "cat" }],
      "Stop",
      context,
      observed
    )
    expect(JSON.parse(observed.mock.calls[0][2].stdout).changed_files).toEqual([java])
    send.mockResolvedValueOnce(Response.json({ decision: "approve" }))
    await runHooks(
      [{ ...hooks[0], event: "Stop", type: "http", url: "https://test.invalid" }],
      "Stop",
      context
    )
    expect(JSON.parse(send.mock.calls[0][1].body).changed_files).toEqual([java])
    const tracker = createSkillUseTracker()
    tracker.recordSkillUse(
      { name: "example", path: "SKILL.md", rootDir: root },
      {
        trigger: "explicit",
        triggerToolName: "read_file"
      }
    )
    write(java, violation)
    const result = await runPostSkillUseHooksForActivatedSkills({
      workspacePath: root,
      threadId: "test",
      getStopContext: () => context.stopContext,
      hookScope: createHookScope(),
      skillUseTracker: tracker,
      resolveHooks: () => [{ ...hooks[0], event: "PostSkillUse", matcher: "*", if: undefined }]
    })
    expect(result?.blocked).toBe(true)
    expect(JSON.parse(send.mock.calls[1][1].body).state.changed_files).toEqual([java])
  })
})
