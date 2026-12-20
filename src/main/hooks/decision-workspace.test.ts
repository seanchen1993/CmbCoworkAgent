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
const python = process.platform === "win32" ? "python" : "python3"
const rule = { type: "command", command: python + " check.py" }
const script = `
import json, os, sys
from devclaw_hooks import decide, get_changed_diff

event = json.load(sys.stdin)
assert "diff" not in event
assert not any(k.startswith(("CMB_JEV_", "MAIN_VITE_JEV_")) for k in os.environ)
files = [path for path in event.get("changed_files", []) if path.endswith(".java")]
changes = get_changed_diff(files)
assert changes["ok"]
if changes["diff"]:
    result = decide({"diff": changes["diff"]}, {
        "violation": {"type": "noul", "instructions": "${policy}"}
    })
    assert "mode" not in result
    if result["ok"] and result["answers"]["violation"]["noul"] >= 0.85:
        print(json.dumps({"decision": "block", "reason": "${policy}"}))
`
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
  write("check.py", script)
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
    "rechecks Stop until it passes or reaches the revision limit (repair %s)",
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
        maxRevisionAttempts: 2,
        revisionPromptPrefix: "revision",
        getStopContext: () => ({ changedFiles: [java] }),
        runRevision,
        sendNotice,
        sendError: vi.fn()
      })
      expect(runRevision).toHaveBeenCalledWith(expect.stringContaining(policy))
      expect(runRevision).toHaveBeenCalledTimes(repair ? 1 : 2)
      expect(result).toBe(repair ? "passed" : "failed")
      expect(send).toHaveBeenCalledTimes(repair ? 2 : 3)
      const { state } = JSON.parse(send.mock.calls[0][1].body)
      expect(state.diff).not.toContain("old-user-content")
      expect(Object.keys(state)).toEqual(["diff"])
      if (repair)
        expect(JSON.parse(send.mock.calls[1][1].body).state.diff).toContain(
          "TransactionalEventListener"
        )
    }
  )

  it.each(["off", "shadow"])("lets the script enforce its own policy in %s", async (mode) => {
    vi.stubEnv("CMB_JEV_MODE", mode)
    write(java, violation)
    const result = await runHooks(getWorkspaceHooks(root), "Stop", {
      workspacePath: root,
      stopContext: { changedFiles: [java] }
    })
    expect(result?.reason).toBe(policy)
    expect(send).toHaveBeenCalledOnce()
  })

  it("keeps both host functions available to a detached hook after turn cancellation", async () => {
    write(java, violation)
    const controller = new AbortController()
    const completed = Promise.withResolvers<string | undefined>()
    const hooks = getWorkspaceHooks(root).map((hook) => ({ ...hook, async: true }))
    await runHooks(
      hooks,
      "Stop",
      { workspacePath: root, changedFiles: [java], abortSignal: controller.signal },
      (_, __, result) => {
        if (result.asyncStatus === "pending") controller.abort()
        if (result.asyncStatus === "completed") completed.resolve(result.reason)
      }
    )
    expect(controller.signal.aborted).toBe(true)
    expect(await completed.promise).toBe(policy)
    expect(send).toHaveBeenCalledOnce()
  })

  it("distinguishes an empty selection, invalid paths and runtime failures", async () => {
    write(
      "check.py",
      `
import json, os
from devclaw_hooks import decide, get_changed_diff
assert get_changed_diff([])["diff"] == ""
assert get_changed_diff(["src/Old.java"])["reason"] == "invalid_files"
assert get_changed_diff()["diff"] == ""
assert decide("test", {})["reason"] == "invalid_input"
questions = {"q": {"type": "noul", "instructions": "?"}}
assert decide("x" * 1048576, questions)["reason"] == "invalid_input"
assert decide("test", questions, timeout_ms=200)["reason"] == "timeout"
os.environ["DEVCLAW_HOOK_PORT"] = "bad"
assert get_changed_diff()["reason"] == "bridge_unavailable"
print(json.dumps({"decision": "block", "reason": "handled by script"}))
`
    )
    send.mockImplementationOnce(
      (_, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", reject))
    )
    const result = await runHooks(getWorkspaceHooks(root), "Stop", {
      workspacePath: root,
      changedFiles: [java]
    })
    expect(result?.reason).toBe("handled by script")
    expect(send).toHaveBeenCalledOnce()
  })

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

  it("batches changed paths, omits clean files and reports skipped binaries", async () => {
    const signal = new AbortController().signal
    const second = "src/订单 服务.java"
    write(second, "before\n")
    write("src/a.bin", "\0before")
    git("add", second, "src/a.bin")
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "more")
    write("src/a.bin", "\0after")
    write(second, "after\n")
    write("src/b.bin", "\0new")
    write(java, violation)
    git("add", java)
    const paths = [second, java, "src/a.bin", "src/b.bin"]
    const result = await collectDiff(root, paths, signal)
    expect(result.skipped_files).toEqual(["src/a.bin", "src/b.bin"])
    expect(result.diff).toContain(second)
    expect(result.diff).toContain("+after")
    expect(result.diff).toContain("+    kafkaTemplate.send")
    expect(result.truncated).toBe(false)
    git("restore", "--staged", "--worktree", "--", java)
    expect((await collectDiff(root, [java], signal)).diff).toBe("")
  })

  it("keeps both sides of type changes alongside regular patches", async () => {
    const link = "src/link"
    const normal = "src/normal"
    symlinkSync("Orders.java", join(root, link))
    write(normal, "before\n")
    git("add", link, normal)
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "link")
    rmSync(join(root, link))
    write(link, "regular file\n")
    rmSync(join(root, java))
    symlinkSync("normal", join(root, java))
    write(normal, "after\n")
    const result = await collectDiff(root, [java, link, normal], new AbortController().signal)
    expect(result.skipped_files).toEqual([])
    expect(result.diff).toContain("-class Orders {")
    expect(result.diff).toContain("+normal")
    expect(result.diff).toContain("-Orders.java")
    expect(result.diff).toContain("+regular file")
    expect(result.diff).toContain("+after")
  })

  it("ignores empty files and detects binary data in the tail of an untracked file", async () => {
    write("empty", "")
    write("binary", "a".repeat(65000) + "\0")
    const result = await collectDiff(root, ["empty", "binary"], new AbortController().signal)
    expect(result.diff).toBe("")
    expect(result.skipped_files).toEqual(["binary"])
    expect(result.truncated).toBe(false)
  })

  it("bounds untracked and non-git source, rejects escapes, and shares the budget", async () => {
    write("src/A.java", "start" + "x".repeat(20000) + "end")
    write("src/B.java", "second" + "y".repeat(90000) + "last")
    const signal = new AbortController().signal
    for (const gitRepo of [true, false]) {
      if (!gitRepo) rmSync(join(root, ".git"), { recursive: true })
      const { diff, truncated } = await collectDiff(root, ["src/A.java", "src/B.java"], signal)
      expect(truncated).toBe(true)
      expect(diff.length).toBeLessThanOrEqual(8000)
      expect(diff).toMatch(/start[\s\S]+end[\s\S]+second[\s\S]+last/)
    }
    expect(workspaceFile(root, "../outside")).toBeUndefined()
    expect(workspaceFile(root, join(root, java))).toBe(java)
    write("private.txt", "not-source")
    symlinkSync(join(root, "private.txt"), join(root, "src/link.java"))
    expect(
      (await collectDiff(join(root, "src"), ["../private.txt", "link.java"], signal)).diff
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
    expect(JSON.parse(send.mock.calls[1][1].body).state.diff).toContain(java)
  })
})
