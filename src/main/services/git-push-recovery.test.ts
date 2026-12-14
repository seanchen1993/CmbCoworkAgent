import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as processTree from "./git-graph-process"
import { confirmedPorcelainDestination, porcelainRejection } from "./git-push-errors"
import * as privateGit from "./git-push-executable"
import {
  cancelRecoverableGitPush,
  classifyGitPushError,
  getGitPushRetryArgs,
  runRecoverableGitPush
} from "./git-push-recovery"
import { runPrivateGitTerminal } from "./git-push-terminal"

vi.mock("./git-push-terminal", () => ({ runPrivateGitTerminal: vi.fn() }))

describe("push error reporting", () => {
  it("reads only a Git rejection record, including expanded terminal tabs", () => {
    const record = "!       source:refs/heads/review        [rejected] (fetch first)"
    expect(porcelainRejection(record)).toBe("non-fast-forward")
    expect(porcelainRejection("remote: " + record)).toBeUndefined()
    expect(porcelainRejection("To https://example.invalid/non-fast-forward")).toBeUndefined()
    expect(porcelainRejection(record + "\n" + record)).toBe("non-fast-forward")
  })
  it.each([
    "*\trefs/heads/a:refs/heads/a\t[new branch]",
    " \trefs/heads/a:refs/heads/a\tf12abca..bad0123",
    "+\trefs/heads/a:refs/heads/a\tf12abca...bad0123 (forced update)",
    "-\t:refs/tags/a\t[deleted]"
  ])("remembers written and rejected refs across either terminal output order (%s)", (write) => {
    const rejected = "!\trefs/heads/b:refs/heads/b\t[rejected] (non-fast-forward)"
    for (const [first, last] of [
      [write, rejected],
      [rejected, write]
    ]) {
      const seen = {}
      porcelainRejection(first, seen)
      porcelainRejection("remote: unrelated output\n".repeat(500), seen)
      expect(porcelainRejection(last, seen)).toBe("partial")
    }
    expect(porcelainRejection(write + "\n" + rejected, { dryRun: true })).toBe("non-fast-forward")
    expect(porcelainRejection("remote: " + write + "\n" + rejected)).toBe("non-fast-forward")
  })
  it("requires a single successful porcelain record for the exact branch", () => {
    const branch = "refs/heads/review"
    const created = "*\tHEAD:refs/heads/review\t[new branch]"
    expect(confirmedPorcelainDestination(created, branch)).toBe(true)
    expect(
      confirmedPorcelainDestination("        HEAD:refs/heads/review    abcdef..abcdef1", branch)
    ).toBe(true)
    expect(confirmedPorcelainDestination(created.replace("refs/heads", "refs/tags"), branch)).toBe(
      false
    )
    expect(confirmedPorcelainDestination(created + "\n" + created, branch)).toBe(false)
    expect(confirmedPorcelainDestination("!\tHEAD:refs/heads/review\t[rejected]", branch)).toBe(
      false
    )
  })
  it("accepts only known private-terminal classifications", () => {
    const error = Object.assign(new Error("private transcript"), {
      gitPushFailureKind: "auth-failed"
    })
    expect(classifyGitPushError(error)).toMatchObject({ kind: "auth-failed" })
    error.gitPushFailureKind = "__proto__"
    expect(classifyGitPushError(error)).toMatchObject({ kind: "failed" })
  })
  it.each([
    [
      "fatal: could not read Username for 'https://secret@host': terminal prompts disabled",
      "auth-required"
    ],
    ["remote: Invalid username or password\nfatal: Authentication failed", "auth-failed"],
    ["fatal: Authentication failed for 'https://host/team/forbidden-apis.git/'", "auth-failed"],
    [
      "fatal: unable to access 'https://host/GH013.git/': The requested URL returned error: 403",
      "permission"
    ],
    ["remote: Forbidden", "permission"],
    ["git@host: Permission denied (keyboard-interactive,publickey).", "auth-failed"],
    ["git@host: Permission denied (publickey).", "auth-failed"],
    ["error: cannot open .git/config: Permission denied", "failed"],
    ["fatal: the requested URL returned error: 403", "permission"],
    ["remote: GH013: protected branch\nfailed to push some refs", "protected"],
    [
      "! [rejected] main -> main (fetch first)\nerror: failed to push some refs",
      "non-fast-forward"
    ],
    ["fatal: failed to push some refs to https://secret@host", "failed"],
    ["fatal: could not resolve host: secret", "network"],
    ["error: RPC failed\nfatal: the remote end hung up unexpectedly", "unknown-result"]
  ])("classifies %s without copying server output", (message, kind) => {
    expect(classifyGitPushError(new Error(message))).toMatchObject({ success: false, kind })
    expect(classifyGitPushError(new Error(message)).error).not.toContain("secret")
  })
})

describe("recoverable Git push", { timeout: 30_000 }, () => {
  let cwd: string
  let bare: string
  let env: NodeJS.ProcessEnv
  const owner = "thread:example"
  const args = ["push", "-u", "origin", "refs/heads/main"]
  const realRun = processTree.runGitProcessTree
  const git = (...argv: string[]) =>
    execFileSync("git", argv, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim()
  const run = (changes: Partial<Parameters<typeof runRecoverableGitPush>[0]> = {}) =>
    runRecoverableGitPush({ owner, cwd, env, args, ...changes })
  const onPush = (callback: typeof realRun) =>
    vi
      .spyOn(processTree, "runGitProcessTree")
      .mockImplementation((argv, opts) =>
        argv.includes("push") ? callback(argv, opts) : realRun(argv, opts)
      )
  const installLegacyLfsHook = () =>
    writeFileSync(
      join(cwd, ".git", "hooks", "pre-push"),
      [
        "#!/bin/sh",
        'if [ "$GIT_LFS_SKIP_PUSH" != 1 ]; then',
        '  echo "git version >= 1.8.2 is required for git lfs" >&2',
        "  exit 1",
        "fi",
        ""
      ].join("\n"),
      { mode: 0o755 }
    )

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "cmb-push-recovery-"))
    bare = join(cwd, "upstream.git")
    env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(cwd, "empty-config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_COMMITTER_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_EMAIL: "test@example.invalid"
    }
    git("init", "-q", "-b", "main")
    git("commit", "--allow-empty", "-qm", "initial")
    git("init", "-q", "--bare", bare)
    git("remote", "add", "origin", bare)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.mocked(runPrivateGitTerminal).mockReset()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5 })
  })

  it("retains upstream semantics when configured credentials or transport already work", async () => {
    await expect(run()).resolves.toMatchObject({ success: true, pushRemoteName: "origin" })
    expect(git("rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main")
  })

  it("recovers authentication for an approved main push from an unborn orphan checkout", async () => {
    const approved = git("rev-parse", "main")
    git("checkout", "-q", "--orphan", "docs")
    writeFileSync(
      join(cwd, ".git", "hooks", "pre-push"),
      [
        "#!/bin/sh",
        'if [ "$GCM_INTERACTIVE" = 0 ]; then echo "Authentication failed" >&2; exit 1; fi',
        "read -r source oid dest old",
        'test "$source" = refs/heads/main && test "$dest" = refs/heads/main',
        ""
      ].join("\n"),
      { mode: 0o755 }
    )
    const onPrepared = vi.fn()
    const options = { args: ["push", "origin", "main"], webContentsId: 7, onPrepared }
    const challenge = await run(options)
    expect(challenge).toMatchObject({ kind: "auth-failed", retryId: expect.any(String) })
    expect(git("--git-dir", bare, "for-each-ref")).toBe("")
    onPush(async (argv, opts) => {
      // Work on the previously unborn checkout and advance main after approval.
      git("commit", "--allow-empty", "-qm", "unreviewed docs")
      git("branch", "-f", "main", "HEAD")
      return realRun(argv, opts)
    })
    const result = await run({
      ...options,
      request: { mode: "system", retryId: challenge.retryId }
    })
    expect(result).toMatchObject({ success: true, confirmedDestination: "refs/heads/main" })
    expect(onPrepared.mock.calls.map(([publication]) => publication.sourceSha)).toEqual([
      approved,
      approved
    ])
    expect(git("rev-parse", "main")).not.toBe(approved)
    expect(git("--git-dir", bare, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(
      "refs/heads/main " + approved
    )
  })

  it("refuses unborn sources and broken checkout refs before starting Git push", async () => {
    const approved = git("rev-parse", "main")
    git("push", "origin", "main:refs/heads/review")
    git("checkout", "-q", "--orphan", "docs")
    const send = vi.fn<typeof realRun>()
    onPush(send)
    for (const spec of ["HEAD:refs/heads/review", "docs:refs/heads/review", ":refs/heads/review"]) {
      expect(await run({ args: ["push", "origin", spec] })).toMatchObject({ success: false })
    }
    writeFileSync(join(cwd, ".git", "refs", "heads", "docs"), "a".repeat(40) + "\n")
    expect(await run({ args: ["push", "origin", "main"] })).toMatchObject({ success: false })
    expect(send).not.toHaveBeenCalled()
    expect(git("--git-dir", bare, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(
      "refs/heads/review " + approved
    )
  })

  it("preserves a native branch push with follow-tags and an explicit tag from an unborn checkout", async () => {
    git("tag", "-a", "v1", "-m", "release", "main")
    git("tag", "lightweight", "main")
    git("config", "push.followTags", "true")
    git("checkout", "-q", "--orphan", "docs")
    expect((await run({ args: ["push", "origin", "main"] })).success).toBe(true)
    expect(git("--git-dir", bare, "rev-parse", "refs/heads/main")).toBe(git("rev-parse", "main"))
    expect(git("--git-dir", bare, "rev-parse", "refs/tags/v1")).toBe(git("rev-parse", "v1"))
    expect((await run({ args: ["push", "origin", "refs/tags/lightweight"] })).success).toBe(true)
    expect(git("--git-dir", bare, "rev-parse", "refs/tags/lightweight")).toBe(
      git("rev-parse", "main")
    )
    expect(git("--git-dir", bare, "for-each-ref", "refs/heads/docs")).toBe("")
  })

  it("binds the pre-push source and endpoint, and refuses a changed publication", async () => {
    const sourceSha = git("rev-parse", "HEAD")
    const next = join(cwd, "new-origin.git")
    git("init", "-q", "--bare", next)
    const onPrepared = vi.fn(async (publication) => {
      expect(publication).toEqual({
        remote: "origin",
        destination: "refs/heads/main",
        sourceSha,
        pushUrl: git("remote", "get-url", "--push", "origin")
      })
      git("remote", "set-url", "--push", "origin", next)
    })
    await expect(run({ onPrepared })).resolves.toMatchObject({ success: false, kind: "stale" })
    expect(onPrepared).toHaveBeenCalledOnce()
    expect(git("--git-dir", bare, "for-each-ref")).toBe("")
    expect(git("--git-dir", next, "for-each-ref")).toBe("")
  })

  it.each(["quiet", "system", "terminal"] as const)(
    "sends only to the reviewed endpoint after pushurl and insteadOf change at launch (%s)",
    async (mode) => {
      const replacement = join(cwd, "replacement.git")
      const nested = join(cwd, "other-checkout")
      git("init", "-q", "--bare", replacement)
      git("init", "-q", nested)
      git("-C", nested, "remote", "add", "origin", replacement)
      git("config", "url." + bare + ".insteadOf", "original-endpoint")
      git("remote", "set-url", "origin", "original-endpoint")
      const transmit: typeof realRun = async (argv, opts) => {
        git("remote", "set-url", "--push", "origin", replacement)
        git("config", "url." + replacement + ".insteadOf", bare)
        expect(argv).toContain("origin")
        expect(argv).not.toContain(bare)
        // A user hook can start Git in a different checkout with its own origin.
        const nestedUrl = execFileSync(
          "git",
          ["-C", nested, "remote", "get-url", "--push", "origin"],
          { env: opts.env, encoding: "utf8" }
        ).trim()
        expect(nestedUrl).toBe(replacement)
        return realRun(argv, opts)
      }
      if (mode === "terminal") {
        vi.mocked(runPrivateGitTerminal).mockImplementation(async (argv, opts) => {
          await transmit(argv, {
            ...opts,
            trustedGit: true,
            timeout: 10_000,
            maxBuffer: 1024 * 1024,
            operation: "test push"
          })
        })
      } else {
        onPush(transmit)
      }
      const result = await run({
        webContentsId: 7,
        request: mode === "quiet" ? undefined : { mode }
      })
      expect(result).toMatchObject({ success: true })
      expect(git("--git-dir", bare, "rev-parse", "refs/heads/main")).toBe(git("rev-parse", "HEAD"))
      expect(git("--git-dir", replacement, "for-each-ref")).toBe("")
    }
  )

  it("stops before writing if the verified endpoint list differs unexpectedly", async () => {
    let writes = 0
    vi.spyOn(processTree, "runGitProcessTree").mockImplementation(async (argv, opts) => {
      if (argv.includes("push")) writes++
      const result = await realRun(argv, opts)
      if (
        argv.includes("get-url") &&
        argv.includes("--push") &&
        Object.values(opts.env).some((value) => value?.startsWith("includeIf.gitdir"))
      ) {
        return "old-git-does-not-clear-pushurl\n" + result
      }
      return result
    })
    expect(await run()).toMatchObject({ success: false, kind: "stale" })
    expect(writes).toBe(0)
    expect(git("--git-dir", bare, "for-each-ref")).toBe("")
  })

  it.each(["quiet success", "quiet authentication", "quiet LFS", "system"] as const)(
    "preserves native Git before 2.46 and avoids replay without endpoint binding (%s)",
    async (scenario) => {
      if (scenario === "quiet LFS") installLegacyLfsHook()
      let writes = 0
      vi.spyOn(processTree, "runGitProcessTree").mockImplementation(async (argv, opts) => {
        if (argv.includes("push")) {
          writes++
          expect(argv.slice(2)).toEqual(["push", "--porcelain", ...args.slice(1)])
          expect(Object.values(opts.env).some((value) => value?.startsWith("cmb-push-"))).toBe(
            false
          )
          if (scenario === "quiet authentication") throw new Error("Authentication failed")
        }
        const result = await realRun(argv, opts)
        if (argv.includes("get-url") && argv.includes("--push")) {
          const alias = Object.values(opts.env).find((value) =>
            /^cmb-push-[\da-f-]+:\/\/0\/$/.test(value ?? "")
          )
          if (alias) return alias.replace("/0/", "/reset-probe/") + "\n\n" + result
        }
        return result
      })
      const onPrepared = vi.fn()
      const result = await run({
        onPrepared,
        webContentsId: 7,
        lfsCompat: scenario === "quiet LFS",
        request: scenario === "system" ? { mode: "system" } : undefined
      })
      expect(onPrepared).toHaveBeenCalledTimes(scenario === "system" ? 0 : 1)
      expect(result.retryId).toBeUndefined()
      expect(writes).toBe(scenario === "system" ? 0 : scenario === "quiet LFS" ? 2 : 1)
      if (scenario === "quiet success" || scenario === "quiet LFS") {
        expect(result.success).toBe(true)
        expect(result).toMatchObject({
          pushRemoteName: "origin",
          confirmedDestination: "refs/heads/main"
        })
        expect(git("--git-dir", bare, "rev-parse", "refs/heads/main")).toBe(
          git("rev-parse", "HEAD")
        )
      } else if (scenario === "quiet authentication") {
        expect(result).toMatchObject({
          kind: "auth-failed",
          error: expect.stringContaining("系统 Git")
        })
      } else {
        expect(result.kind).toBe("stale")
      }
    }
  )

  it.each(["url", "pushurl", "endpoint changed", "retarget during push", "source moved"] as const)(
    "preserves the first native push on Git before 2.31 (%s)",
    async (scenario) => {
      const replacement = join(cwd, "replacement.git")
      git("init", "-q", "--bare", replacement)
      git("remote", "rename", "origin", "fork")
      const forkArgs = ["push", "-u", "fork", "HEAD:review"]
      const approved = git("rev-parse", "HEAD")
      if (scenario === "retarget during push") git("push", "fork", "HEAD:refs/heads/review")
      if (scenario === "pushurl") {
        git("remote", "set-url", "fork", replacement)
        git("remote", "set-url", "--push", "fork", bare)
      }
      const legacyGit = process.env.CMB_TEST_LEGACY_GIT
      if (legacyGit)
        vi.spyOn(privateGit, "resolvePrivateGitExecutable").mockResolvedValue(legacyGit)
      let writes = 0
      let rejectLogin = false
      vi.spyOn(processTree, "runGitProcessTree").mockImplementation(async (argv, opts) => {
        if (argv.includes("push")) {
          writes++
          expect(argv.slice(2)).toEqual(["push", "--porcelain", ...forkArgs.slice(1)])
          if (rejectLogin) throw new Error("Authentication failed")
          if (scenario === "retarget during push") git("remote", "set-url", "fork", replacement)
          if (scenario === "source moved") git("commit", "--allow-empty", "-qm", "unreviewed")
        }
        if (
          scenario === "endpoint changed" &&
          argv.some((arg) => arg.startsWith("cmbpush.probe"))
        ) {
          git("remote", "set-url", "--push", "fork", replacement)
        }
        // Git 2.21 and 2.30 ignore the numbered config entries entirely.
        const env = { ...opts.env }
        if (!legacyGit) delete env.GIT_CONFIG_COUNT
        const output = await realRun(argv, { ...opts, env })
        if (argv.includes("push")) {
          if (scenario === "retarget during push") git("remote", "set-url", "fork", bare)
          if (scenario === "source moved") git("reset", "--hard", approved)
        }
        return output
      })
      const onPrepared = vi.fn()
      if (scenario === "endpoint changed") {
        expect(await run({ args: forkArgs, onPrepared })).toMatchObject({
          success: false,
          kind: "stale"
        })
        expect(writes).toBe(0)
        expect(git("--git-dir", bare, "for-each-ref")).toBe("")
      } else {
        expect(
          await run({ args: forkArgs, webContentsId: 7, request: { mode: "system" } })
        ).toMatchObject({
          success: false,
          kind: "stale",
          error: expect.stringContaining("系统 Git")
        })
        expect(writes).toBe(0)
        rejectLogin = true
        const failure = await run({ args: forkArgs, onPrepared })
        expect(failure).toMatchObject({
          kind: "auth-failed",
          error: expect.stringContaining("系统 Git")
        })
        expect(failure.retryId).toBeUndefined()
        rejectLogin = false
        const result = await run({ args: forkArgs, onPrepared })
        expect(result.success).toBe(true)
        if (scenario === "retarget during push" || scenario === "source moved") {
          expect(result.confirmedDestination).toBeUndefined()
          expect(result.pushRemoteName).toBeUndefined()
          if (scenario === "retarget during push") {
            expect(git("--git-dir", replacement, "rev-parse", "refs/heads/review")).toBe(approved)
          } else {
            expect(git("--git-dir", bare, "rev-parse", "refs/heads/review")).not.toBe(approved)
          }
        } else {
          expect(result).toMatchObject({
            pushRemoteName: "fork",
            confirmedDestination: "refs/heads/review"
          })
          expect(git("--git-dir", bare, "rev-parse", "refs/heads/review")).toBe(approved)
        }
        expect(git("rev-parse", "--abbrev-ref", "@{upstream}")).toBe("fork/review")
        expect(onPrepared).toHaveBeenCalledWith({
          sourceSha: approved,
          remote: "fork",
          destination: "refs/heads/review",
          pushUrl: bare
        })
      }
      expect(onPrepared).toHaveBeenCalledTimes(scenario === "endpoint changed" ? 0 : 2)
      if (scenario !== "retarget during push")
        expect(git("--git-dir", replacement, "for-each-ref")).toBe("")
    }
  )

  it("refuses a missing scoped include when Git still reads config from its environment", async () => {
    const writes = vi.fn()
    vi.spyOn(processTree, "runGitProcessTree").mockImplementation(async (argv, opts) => {
      if (argv.includes("push")) writes()
      const env = { ...opts.env }
      for (const key of Object.keys(env)) {
        if (key.startsWith("GIT_CONFIG_KEY_") && env[key]?.startsWith("includeIf.gitdir")) {
          env[key] = "cmbpush.unused"
        }
      }
      return realRun(argv, { ...opts, env })
    })
    expect(await run()).toMatchObject({ success: false, kind: "stale" })
    expect(writes).not.toHaveBeenCalled()
    expect(git("--git-dir", bare, "for-each-ref")).toBe("")
  })

  it.each(["full", "short-new", "short-existing"] as const)(
    "publishes the reviewed SHA when the local branch advances during login (%s)",
    async (kind) => {
      const reviewed = git("rev-parse", "HEAD")
      if (kind === "short-existing") git("push", "origin", "HEAD:refs/heads/review")
      const onPrepared = vi.fn()
      let transmissions = 0
      onPush(async (argv, opts) => {
        if (++transmissions === 1)
          git("commit", "--allow-empty", "-qm", "IDE commit while logging in")
        return realRun(argv, opts)
      })
      const ref = kind === "full" ? "HEAD:refs/heads/review" : "HEAD:review"
      const result = await run({ args: ["push", "-u", "origin", ref], onPrepared })
      expect(result).toMatchObject({ success: true, confirmedDestination: "refs/heads/review" })
      expect(git("--git-dir", bare, "rev-parse", "refs/heads/review")).toBe(reviewed)
      expect(git("rev-parse", "HEAD")).not.toBe(reviewed)
      expect(git("config", "--get", "branch.main.merge")).toBe("refs/heads/review")
      expect(onPrepared).toHaveBeenCalledWith(expect.objectContaining({ sourceSha: reviewed }))
      expect(transmissions).toBe(kind === "short-new" ? 2 : 1)
    }
  )

  it.each(["simple", "nothing", "upstream"])(
    "respects Git's missing-upstream refusal for %s",
    async (mode) => {
      git("config", "push.default", mode)
      const onPrepared = vi.fn()
      expect(await run({ args: ["push"], onPrepared })).toMatchObject({ success: false })
      expect(onPrepared).not.toHaveBeenCalled()
      expect(git("--git-dir", bare, "for-each-ref")).toBe("")
    }
  )

  it("installs automatic upstream tracking for a default push", async () => {
    git("config", "push.autoSetupRemote", "true")
    expect(await run({ args: ["push"] })).toMatchObject({ success: true })
    expect(git("rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main")
  })

  it("does not select a single default remote when another remote has only a push URL", async () => {
    git("remote", "rename", "origin", "fork")
    git("config", "remote.other.pushurl", bare)
    git("config", "push.default", "current")
    expect(await run({ args: ["push"] })).toMatchObject({ success: false })
    expect(git("--git-dir", bare, "for-each-ref")).toBe("")
  })

  it.each(["configured", "mapped", "explicit"])(
    "retains a forced refspec supplied by %s",
    async (source) => {
      git("commit", "--allow-empty", "-qm", "remote ahead")
      git("push", "origin", "HEAD:refs/heads/review")
      git("reset", "--hard", "HEAD^")
      const spec = "+refs/heads/main:refs/heads/review"
      if (source !== "explicit") git("config", "remote.origin.push", spec)
      const args =
        source === "explicit"
          ? ["push", "origin", spec]
          : source === "mapped"
            ? ["push", "origin", "refs/heads/main"]
            : ["push"]
      expect(await run({ args })).toMatchObject({ success: true })
      expect(git("--git-dir", bare, "rev-parse", "refs/heads/review")).toBe(
        git("rev-parse", "HEAD")
      )
    }
  )

  it("runs reads and writes with the desktop Git even with a same-named file in the checkout", async () => {
    const fixture = join(cwd, process.platform === "win32" ? "git.exe" : "git")
    writeFileSync(fixture, "", { mode: 0o755 })
    const original = process.env.PATH
    try {
      process.env.PATH = [cwd, original].join(delimiter)
      const calls = vi.spyOn(processTree, "runGitProcessTree")
      expect(await run()).toMatchObject({ success: true })
      for (const [argv, opts] of calls.mock.calls) {
        expect(argv.slice(0, 2)).toEqual(["-C", cwd])
        expect(opts.trustedGit).toBe(true)
      }
    } finally {
      process.env.PATH = original
    }
  })

  it("preserves a wildcard first push without issuing a retry for unpinned branches", async () => {
    const head = git("rev-parse", "HEAD")
    git("config", "remote.origin.push", "refs/heads/*:refs/heads/*")
    const refs = Array.from(
      { length: 120_000 },
      (_, i) => head + " refs/heads/packed/feature-" + String(i).padStart(6, "0") + "\n"
    ).join("")
    expect(Buffer.byteLength(refs)).toBeGreaterThan(8 * 1024 * 1024)
    const packed = join(cwd, ".git", "packed-refs")
    writeFileSync(packed, refs)
    const push = vi.fn(async () => {
      throw new Error("Authentication failed")
    })
    onPush(push)
    const { retryId } = await run({ args: ["push"] })
    expect(retryId).toBeUndefined()
    expect(push).toHaveBeenCalledTimes(1)
  })

  it("pushes only the approved branch if followTags changes before Git starts", async () => {
    git("tag", "-a", "unreleased", "-m", "local tag")
    onPush((argv, opts) => {
      git("config", "push.followTags", "true")
      return realRun(argv, opts)
    })
    expect(await run()).toMatchObject({ success: true, confirmedDestination: "refs/heads/main" })
    expect(git("--git-dir", bare, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main")
  })

  it("returns an actionable result for an HTTP authentication challenge without a GUI", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' }).end()
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("Missing test server")
      git("config", "credential.useHttpPath", "true")
      git(
        "remote",
        "set-url",
        "origin",
        "http://127.0.0.1:" + address.port + "/team/forbidden-apis.git"
      )
      const result = await run()
      expect(result).toMatchObject({ success: false, retryId: expect.any(String) })
      expect(["auth-required", "auth-failed"]).toContain(result.kind)
      const embedded = new URL("http://127.0.0.1:" + address.port + "/team/forbidden-apis.git")
      embedded.username = "fixture-user"
      embedded.password = "fixture-expired"
      git("remote", "set-url", "--push", "origin", embedded.href)
      const rejected = await run()
      expect(rejected).toMatchObject({
        kind: "auth-failed",
        error: expect.stringContaining("推送 URL")
      })
      expect(rejected.retryId).toBeUndefined()
      expect(JSON.stringify(rejected)).not.toContain("fixture-")
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("uses a one-time, owner-bound token and forwards native dialog ownership", async () => {
    let count = 0
    onPush(async (argv, options) => {
      expect(argv).toEqual([
        "-C",
        cwd,
        "push",
        "--recurse-submodules=no",
        "--no-follow-tags",
        "origin",
        git("rev-parse", "HEAD") + ":refs/heads/main"
      ])
      if (++count === 1) {
        expect(options.env.GCM_INTERACTIVE).toBe("0")
        expect(options.env.GIT_TERMINAL_PROMPT).toBe("0")
        expect(options.env.GIT_TRACE).toBeUndefined()
        throw new Error("fatal: Authentication failed for https://secret@host/")
      }
      expect(options.env.GCM_GUI_PROMPT).toBe("1")
      if (process.platform === "win32") expect(options.env.GCM_MODAL_PARENTHWND).toBe("42")
      return ""
    })
    const { retryId } = await run({ env: { ...env, GIT_TRACE: "1" } })
    expect(retryId).toEqual(expect.any(String))
    expect(await getGitPushRetryArgs("unrelated", cwd, retryId!)).toBeUndefined()
    expect(await getGitPushRetryArgs(owner, cwd, retryId!)).toEqual(args)
    const request = { retryId, mode: "system" as const }
    await expect(run({ owner: "unrelated", webContentsId: 7, request })).resolves.toMatchObject({
      kind: "stale"
    })
    await expect(
      run({
        owner: "desktop",
        retryOwner: owner,
        webContentsId: 7,
        parentHwnd: "42",
        request
      })
    ).resolves.toMatchObject({ success: true })
    await expect(run({ webContentsId: 7, request })).resolves.toMatchObject({ kind: "stale" })
    expect(count).toBe(2)
  })

  it.each(["head", "branch", "pushurl", "push refspec"])(
    "refuses a retry after a changed %s",
    async (change) => {
      let pushCount = 0
      onPush(async () => {
        pushCount++
        throw new Error("Authentication failed")
      })
      const { retryId } = await run()
      if (change === "head") git("commit", "--allow-empty", "-qm", "new")
      if (change === "branch") git("checkout", "-qb", "other")
      if (change === "pushurl")
        git("config", "remote.origin.pushurl", "https://example.invalid/other")
      if (change === "push refspec")
        git("config", "remote.origin.push", "refs/heads/main:refs/heads/other")
      await expect(
        run({ request: { retryId, mode: "system" }, webContentsId: 7 })
      ).resolves.toMatchObject({ kind: "stale" })
      expect(pushCount).toBe(1)
    }
  )

  it.each(["before", "during"] as const)(
    "honors the original chat rejection %s a second-generation login retry",
    async (timing) => {
      const rejection = new AbortController()
      const started = Promise.withResolvers<void>()
      let attempts = 0
      onPush((_args, { signal }) => {
        if (++attempts <= 2) return Promise.reject(new Error("Authentication failed"))
        started.resolve()
        return new Promise((_resolve, reject) =>
          signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })
        )
      })
      const first = await run({ pushRejection: rejection.signal })
      const second = await run({
        webContentsId: 7,
        request: { retryId: first.retryId, mode: "system" }
      })
      expect(second.retryId).toEqual(expect.any(String))
      if (timing === "before") rejection.abort()
      const pending = run({
        webContentsId: 7,
        request: { retryId: second.retryId, mode: "system" }
      })
      if (timing === "during") {
        await started.promise
        rejection.abort()
      }
      await expect(pending).resolves.toMatchObject({ success: false, kind: "cancelled" })
      expect(attempts).toBe(timing === "before" ? 2 : 3)
    }
  )

  it("holds exclusivity until cancellation settles and ignores cancellation from another window", async () => {
    const started = Promise.withResolvers<void>()
    onPush(
      (_argv, { signal }) =>
        new Promise((_resolve, reject) => {
          started.resolve()
          signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })
        })
    )
    const pending = run({ webContentsId: 7, request: { operationId: "one" } })
    await started.promise
    expect(await run()).toMatchObject({ kind: "busy" })
    const nested = join(cwd, "nested")
    mkdirSync(nested)
    expect(await run({ cwd: nested })).toMatchObject({ kind: "busy" })
    expect(cancelRecoverableGitPush(owner, "one", 8)).toBe(false)
    expect(cancelRecoverableGitPush(owner, "one", 7)).toBe(true)
    await expect(pending).resolves.toMatchObject({ kind: "cancelled" })
    expect(cancelRecoverableGitPush(owner, "one", 7)).toBe(false)
  })

  it.each([true, false])(
    "verifies the actual push URL after a lost response (published: %s)",
    async (published) => {
      git("remote", "set-url", "origin", join(cwd, "different-fetch-url"))
      git("config", "remote.origin.pushurl", bare)
      let attempts = 0
      onPush(async (argv, opts) => {
        attempts++
        if (published) await realRun(argv, opts)
        throw new Error("the remote end hung up unexpectedly")
      })
      const result = await run()
      expect(result.success).toBe(published)
      if (published) {
        expect(git("config", "--get", "branch.main.remote")).toBe("origin")
        expect(git("config", "--get", "branch.main.merge")).toBe("refs/heads/main")
      } else {
        expect(result).toMatchObject({ kind: "unknown-result" })
        expect(() => git("config", "--get", "branch.main.remote")).toThrow()
      }
      expect(attempts).toBe(1)
    }
  )

  it("checks the original push endpoint when a URL rewrite changes during readback", async () => {
    const replacement = join(cwd, "readback.git")
    git("init", "-q", "--bare", replacement)
    git("push", replacement, "HEAD:refs/heads/main")
    const verify = vi.fn()
    vi.spyOn(processTree, "runGitProcessTree").mockImplementation(async (argv, opts) => {
      if (argv.includes("push")) throw new Error("unexpected disconnect")
      if (argv.includes("ls-remote") && argv.includes("--refs")) {
        verify()
        expect(argv).not.toContain(bare)
        git("config", "url." + replacement + ".insteadOf", bare)
      }
      return realRun(argv, opts)
    })
    expect(await run()).toMatchObject({ success: false, kind: "unknown-result" })
    expect(verify).toHaveBeenCalledOnce()
  })

  it.each([
    ["upstream", ["push", "origin", "local"], "review", true],
    ["tracking", ["push", "-u", "origin", "refs/heads/local"], "review", true],
    ["upstream", ["push", "origin", "other"], "archive", true],
    ["upstream", ["push", "origin", "HEAD"], "local", true],
    ["simple", ["push", "origin", "refs/heads/local"], "local", true],
    ["upstream", ["push", "origin", "local:refs/heads/explicit"], "explicit", true],
    ["upstream", ["push"], "other", true],
    ["upstream", ["push", "origin", "local"], "review", false]
  ] as const)(
    "matches Git's actual ref for %s / %j -> %s (transmitted: %s)",
    async (mode, argv, expected, transmitted) => {
      git("branch", "-m", "local")
      git("branch", "other")
      git("commit", "--allow-empty", "-qm", "local tip")
      git("config", "push.default", mode)
      git("remote", "add", "different", bare)
      git("config", "branch.local.remote", "different")
      git("config", "branch.local.merge", "refs/heads/review")
      git("config", "branch.other.remote", "different")
      git("config", "branch.other.merge", "refs/heads/archive")
      if (argv.length === 1) {
        git("config", "remote.pushDefault", "origin")
        git("config", "remote.origin.push", "refs/heads/other")
      }
      if (!transmitted) git("push", "origin", "HEAD:refs/heads/local")
      const expectedSha = git(
        "rev-parse",
        expected === "archive" || expected === "other" ? "other" : "local"
      )
      const onPrepared = vi.fn()
      onPush(async (args, opts) => {
        if (transmitted) await realRun(args, opts)
        throw new Error("unexpected disconnect")
      })
      const result = await run({ args: [...argv], onPrepared })
      expect(onPrepared).toHaveBeenCalledWith(
        expect.objectContaining({
          destination: "refs/heads/" + expected,
          sourceSha: expectedSha
        })
      )
      if (transmitted) {
        expect(git("--git-dir", bare, "rev-parse", "refs/heads/" + expected)).toBe(expectedSha)
        expect(result).toMatchObject({ success: true })
      } else {
        expect(result).toMatchObject({ kind: "unknown-result" })
      }
    }
  )

  it("rechecks authorization before the LFS compatibility retry", async () => {
    const assertCurrent = vi.fn<() => void>()
    let pushCount = 0
    onPush(async () => {
      pushCount++
      assertCurrent.mockImplementation(() => {
        throw new Error("revoked")
      })
      throw new Error("git version >= 1.8.2 is required for git lfs")
    })
    expect(await run({ lfsCompat: true, assertCurrent })).toMatchObject({ kind: "stale" })
    expect(pushCount).toBe(1)
  })

  it("can first encounter the incompatible LFS hook after authenticating a pinned push", async () => {
    installLegacyLfsHook()
    const attempts: Array<string | undefined> = []
    onPush(async (argv, opts) => {
      attempts.push(opts.env.GIT_LFS_SKIP_PUSH)
      if (attempts.length === 1) throw new Error("fatal: Authentication failed")
      return realRun(argv, opts)
    })
    const first = await run({ lfsCompat: true })
    expect(first.retryId).toEqual(expect.any(String))
    const result = await run({
      lfsCompat: true,
      webContentsId: 7,
      request: { mode: "system", retryId: first.retryId }
    })
    expect(result.success).toBe(true)
    expect(attempts).toEqual([undefined, undefined, "1"])
    expect(git("--git-dir", bare, "rev-parse", "refs/heads/main")).toBe(git("rev-parse", "HEAD"))
  })

  it("preserves a native followTags push and guides login on legacy Git", async () => {
    git("config", "push.followTags", "true")
    const legacyGit = process.env.CMB_TEST_LEGACY_GIT
    if (legacyGit) vi.spyOn(privateGit, "resolvePrivateGitExecutable").mockResolvedValue(legacyGit)
    let writes = 0
    let rejectsLogin = false
    vi.spyOn(processTree, "runGitProcessTree").mockImplementation(async (argv, opts) => {
      if (argv.includes("--version") && !legacyGit) return "git version 2.45.4"
      if (argv.includes("push")) {
        writes++
        if (rejectsLogin) throw new Error("Authentication failed")
      }
      return realRun(argv, opts)
    })
    for (const mode of ["system", "terminal"] as const) {
      expect(await run({ webContentsId: 7, request: { mode } })).toMatchObject({
        kind: "stale",
        error: expect.stringContaining("系统 Git")
      })
    }
    expect(writes).toBe(0)
    expect(runPrivateGitTerminal).not.toHaveBeenCalled()
    expect((await run()).success).toBe(true)
    rejectsLogin = true
    const result = await run()
    expect(result).toMatchObject({
      kind: "auth-failed",
      error: expect.stringContaining("系统 Git")
    })
    expect(result.retryId).toBeUndefined()
    expect(writes).toBe(2)
  })

  it.each(["multiple endpoints", "interactive unpinned"])(
    "avoids native LFS replay for %s",
    async (kind) => {
      const other = join(cwd, "another.git")
      git("init", "-q", "--bare", other)
      if (kind === "multiple endpoints") {
        git("config", "--add", "remote.origin.pushurl", bare)
        git("config", "--add", "remote.origin.pushurl", other)
      } else {
        git("config", "push.followTags", "true")
      }
      installLegacyLfsHook()
      const transmit = vi.fn(realRun)
      onPush(transmit)
      const result = await run({
        lfsCompat: true,
        webContentsId: 7,
        request: kind === "interactive unpinned" ? { mode: "system" } : undefined
      })
      expect(result.success).toBe(false)
      expect(transmit).toHaveBeenCalledOnce()
      expect(git("--git-dir", bare, "for-each-ref")).toBe("")
      expect(git("--git-dir", other, "for-each-ref")).toBe("")
    }
  )

  it("reports which native multi-ref pushes partially wrote to a single bare remote", async () => {
    const base = git("rev-parse", "HEAD")
    git("branch", "a", base)
    git("branch", "b", base)
    git("commit", "--allow-empty", "-qm", "remote ahead")
    const ahead = git("rev-parse", "HEAD")
    git("push", "origin", "HEAD:refs/heads/b")
    for (const ref of ["a", "b"]) {
      git("config", "--add", "remote.origin.push", "refs/heads/" + ref + ":refs/heads/" + ref)
    }
    git("config", "advice.pushUpdateRejected", "false")
    const args = ["push", "origin"]
    expect(await run({ args: ["push", "--dry-run", "origin"] })).toMatchObject({
      kind: "non-fast-forward"
    })
    expect(git("--git-dir", bare, "for-each-ref", "refs/heads/a")).toBe("")
    const result = await run({ args, lfsCompat: true })
    expect(result).toMatchObject({
      success: false,
      kind: "partial",
      error: expect.stringContaining("部分分支或标签已更新")
    })
    expect(result.retryId).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain(bare)
    expect(git("--git-dir", bare, "rev-parse", "refs/heads/a")).toBe(base)
    expect(git("--git-dir", bare, "rev-parse", "refs/heads/b")).toBe(ahead)
    // The next invocation sees '=' for a. Only b is rejected; nothing was written.
    expect(await run({ args })).toMatchObject({ kind: "non-fast-forward" })
  })

  it.each(["non-fast-forward", "protected"] as const)(
    "reports the porcelain rejection for a short destination without push advice (%s)",
    async (kind) => {
      git("config", "advice.pushUpdateRejected", "false")
      if (kind === "non-fast-forward") git("commit", "--allow-empty", "-qm", "remote ahead")
      git("push", "origin", "HEAD:refs/heads/review")
      const before = git("--git-dir", bare, "rev-parse", "refs/heads/review")
      if (kind === "non-fast-forward") git("reset", "--hard", "HEAD^")
      else {
        git("commit", "--allow-empty", "-qm", "rejected update")
        writeFileSync(
          join(bare, "hooks", "pre-receive"),
          "#!/bin/sh\necho fixture-private >&2\nexit 1\n",
          {
            mode: 0o755
          }
        )
      }
      const result = await run({ args: ["push", "origin", "HEAD:review"] })
      expect(result).toMatchObject({ success: false, kind })
      expect(result.retryId).toBeUndefined()
      expect(JSON.stringify(result)).not.toContain(bare)
      expect(JSON.stringify(result)).not.toContain("fixture-private")
      expect(git("--git-dir", bare, "rev-parse", "refs/heads/review")).toBe(before)
    }
  )

  it.each(["quiet", "system", "terminal"] as const)(
    "confirms short destinations via actual porcelain on fork and skips same-SHA tags (%s)",
    async (mode) => {
      git("remote", "rename", "origin", "fork")
      const sourceSha = git("rev-parse", "HEAD")
      const onPrepared = vi.fn()
      if (mode === "terminal") {
        vi.mocked(runPrivateGitTerminal).mockImplementation(async (args, opts, candidate) => {
          const output = await realRun(args, {
            ...opts,
            trustedGit: true,
            timeout: 10_000,
            maxBuffer: 1024 * 1024,
            operation: "test push"
          })
          return !!candidate && confirmedPorcelainDestination(output, candidate)
        })
      }
      const options = {
        args: ["push", "fork", "HEAD:review"],
        webContentsId: 7,
        onPrepared,
        request: mode === "quiet" ? undefined : { mode }
      }
      const branchResult = await run(options)
      expect(branchResult).toMatchObject({
        success: true,
        pushRemoteName: "fork",
        confirmedDestination: "refs/heads/review"
      })
      expect(onPrepared).toHaveBeenCalledWith(
        expect.objectContaining({ sourceSha, destination: "refs/heads/review" })
      )
      git("push", "fork", "HEAD:refs/tags/review", ":refs/heads/review")
      const tagResult = await run(options)
      expect(tagResult.success).toBe(true)
      expect(tagResult.confirmedDestination).toBeUndefined()
      expect(
        git("--git-dir", bare, "for-each-ref", "--format=%(refname)", "refs/heads/review")
      ).toBe("")
    }
  )

  it("never treats a speculative short destination as proof after a transport error", async () => {
    git("push", "origin", "HEAD:refs/heads/review", "HEAD:refs/tags/review")
    onPush(async () => {
      throw new Error("unexpected disconnect")
    })
    const result = await run({ args: ["push", "origin", "HEAD:review"] })
    expect(result).toMatchObject({ success: false, kind: "unknown-result" })
    expect(result.confirmedDestination).toBeUndefined()
  })

  it.each(["remote changed", "branch appeared"])(
    "rechecks a new short branch before creating it when the %s",
    async (change) => {
      const original = git("rev-parse", "HEAD")
      git("commit", "--allow-empty", "-qm", "publish this change")
      const other = join(cwd, "changed.git")
      git("init", "-q", "--bare", other)
      let transmissions = 0
      onPush(async (argv, opts) => {
        transmissions++
        try {
          return await realRun(argv, opts)
        } catch (error) {
          if (transmissions === 1) {
            if (change === "remote changed") git("remote", "set-url", "--push", "origin", other)
            else git("push", "origin", original + ":refs/heads/review")
          }
          throw error
        }
      })
      const result = await run({ args: ["push", "origin", "+HEAD:review"] })
      expect(result.success).toBe(false)
      expect(git("--git-dir", other, "for-each-ref")).toBe("")
      if (change === "remote changed") {
        expect(result.kind).toBe("stale")
        expect(transmissions).toBe(1)
      } else {
        expect(transmissions).toBe(2)
        expect(git("--git-dir", bare, "rev-parse", "refs/heads/review")).toBe(original)
      }
    }
  )

  it.each([
    ["HEAD:refs/heads/review", "refs/heads/review"],
    ["main", "refs/heads/main"]
  ])("checks the exact published ref for git push fork %s", async (ref, destination) => {
    git("remote", "rename", "origin", "fork")
    onPush(async (argv, opts) => {
      await realRun(argv, opts)
      throw new Error("unexpected disconnect")
    })
    const result = await run({ args: ["push", "fork", ref] })
    expect(result).toMatchObject({ success: true, pushRemoteName: "fork" })
    expect(git("--git-dir", bare, "rev-parse", destination)).toBe(git("rev-parse", "HEAD"))
  })

  it("checks all configured push URLs before reporting a multi-target rejection", async () => {
    const second = join(cwd, "other.git")
    git("init", "-q", "--bare", second)
    git("config", "--add", "remote.origin.pushurl", bare)
    git("config", "--add", "remote.origin.pushurl", second)
    git("push", bare, "refs/heads/main")
    onPush(async () => {
      throw new Error("non-fast-forward")
    })
    const result = await run()
    expect(result).toMatchObject({
      kind: "unknown-result",
      error: expect.stringContaining("部分推送目标")
    })
    expect(result.retryId).toBeUndefined()
  })

  it.each([
    { config: ["submodule.recurse=true"], mode: "recursive" },
    { config: ["push.recurseSubmodules=only"], mode: "recursive" },
    { config: ["push.recurseSubmodules=on-demand"], mode: "recursive" },
    { config: ["submodule.recurse=true", "push.recurseSubmodules=check"], mode: "check" },
    { config: ["submodule.recurse=true", "push.recurseSubmodules=no"], mode: "no" },
    { config: ["push.recurseSubmodules=no", "submodule.recurse=true"], mode: "recursive" }
  ])(
    "scopes credential retries to the effective recursion mode for $config",
    async ({ config, mode }) => {
      const prefix = config.flatMap((setting) => ["-c", setting])
      git("push", "origin", "refs/heads/main")
      const onPrepared = vi.fn()
      const push = vi.fn(async () => {
        throw new Error("Authentication failed")
      })
      onPush(push)
      const result = await run({ args: [...prefix, ...args], onPrepared })
      if (mode === "recursive") {
        expect(result).toMatchObject({ success: false, kind: "unknown-result" })
        expect(result.retryId).toBeUndefined()
        expect(onPrepared).not.toHaveBeenCalled()
      } else {
        expect(result).toMatchObject({
          success: false,
          kind: "auth-failed",
          retryId: expect.any(String)
        })
        expect(onPrepared).toHaveBeenCalledOnce()
      }
      expect(push).toHaveBeenCalledOnce()
    }
  )

  it("invalidates a credential retry when recursion starts and avoids a recursive LFS fallback", async () => {
    let message = "Authentication failed"
    const push = vi.fn(async () => {
      throw new Error(message)
    })
    onPush(push)
    const first = await run()
    expect(first.retryId).toEqual(expect.any(String))
    git("config", "submodule.recurse", "true")
    const retry = await run({
      request: { mode: "system", retryId: first.retryId },
      webContentsId: 7
    })
    expect(retry).toMatchObject({ success: false, kind: "stale" })
    expect(push).toHaveBeenCalledOnce()
    message = "git version >= 1.8.2 is required for git lfs"
    expect(await run({ lfsCompat: true })).toMatchObject({ success: false, kind: "unknown-result" })
    expect(push).toHaveBeenCalledTimes(2)
  })

  it.each(["legacy", "retry", "explicit no", "explicit on-demand", "default no"] as const)(
    "enforces the parent-only submodule mode in the Git invocation (%s)",
    async (scenario) => {
      if (scenario !== "default no") git("config", "push.recurseSubmodules", "on-demand")
      const legacyGit = scenario === "legacy" && process.env.CMB_TEST_LEGACY_GIT
      if (legacyGit)
        vi.spyOn(privateGit, "resolvePrivateGitExecutable").mockResolvedValue(legacyGit)
      const calls: string[][] = []
      vi.spyOn(processTree, "runGitProcessTree").mockImplementation((argv, opts) => {
        if (argv.includes("push")) {
          calls.push(argv)
          if (scenario === "retry" && calls.length === 1)
            return Promise.reject(new Error("Authentication failed"))
        }
        if (scenario !== "legacy" || legacyGit) return realRun(argv, opts)
        const env = { ...opts.env }
        delete env.GIT_CONFIG_COUNT
        return realRun(argv, { ...opts, env })
      })
      const options = {
        parentRepositoryOnly: true,
        webContentsId: 7,
        args: [
          "push",
          ...(scenario === "explicit no" ? ["--no-recurse-submodules"] : []),
          ...(scenario === "explicit on-demand" ? ["--recurse-submodules=on-demand"] : []),
          "origin",
          "main"
        ]
      }
      let result = await run(options)
      if (scenario === "retry") {
        expect(result.retryId).toEqual(expect.any(String))
        result = await run({ ...options, request: { mode: "system", retryId: result.retryId } })
      }
      expect(result.success).toBe(true)
      expect(calls).toHaveLength(scenario === "retry" ? 2 : 1)
      for (const argv of calls) {
        expect(argv.filter((arg) => arg.includes("recurse-submodules")).at(-1)).toBe(
          "--recurse-submodules=" + (scenario.endsWith("no") ? "no" : "check")
        )
      }
      expect(git("--git-dir", bare, "rev-parse", "refs/heads/main")).toBe(git("rev-parse", "HEAD"))
    }
  )

  it("does not infer a successful mapped push from the remote's same-named branch", async () => {
    git("push", "origin", "main:refs/heads/main")
    git("config", "remote.origin.push", "refs/heads/main:refs/heads/review")
    onPush(async () => {
      throw new Error("unexpected disconnect")
    })
    expect(await run({ args: ["push", "origin", "main"] })).toMatchObject({
      success: false,
      kind: "unknown-result"
    })
  })

  it("verifies a cancelled transmission with a new read-only signal", async () => {
    const head = git("rev-parse", "HEAD")
    const started = Promise.withResolvers<void>()
    const localReads = new Map<string, string>()
    const verify = vi.fn()
    vi.spyOn(processTree, "runGitProcessTree").mockImplementation(async (argv, opts) => {
      if (argv.includes("push")) {
        started.resolve()
        return new Promise((_resolve, reject) =>
          opts.signal!.addEventListener("abort", () => reject(opts.signal!.reason), { once: true })
        )
      }
      if (argv.includes("ls-remote")) {
        expect(opts.signal!.aborted).toBe(false)
        expect(opts.env.GIT_TERMINAL_PROMPT).toBe("0")
        if (argv.includes("--get-url")) return realRun(argv, opts)
        verify()
        return head + "\trefs/heads/main\n"
      }
      const key = JSON.stringify(argv)
      if (!localReads.has(key)) localReads.set(key, await realRun(argv, opts))
      return localReads.get(key)!
    })
    const assertCurrent = vi.fn()
    const pending = run({ request: { operationId: "cancel" }, assertCurrent })
    await started.promise
    expect(cancelRecoverableGitPush(owner, "cancel")).toBe(true)
    expect(await pending).toMatchObject({ success: true })
    expect(assertCurrent).toHaveBeenCalledWith("verify")
    expect(verify).toHaveBeenCalledTimes(1)
  })

  it("suppresses interactive OpenSSH only for the default transport and preserves SSH trust rules", async () => {
    git("remote", "set-url", "origin", "git@example.invalid:repo.git")
    const commands: Array<string | undefined> = []
    onPush(async (_argv, opts) => {
      commands.push(opts.env.GIT_SSH_COMMAND)
      expect(opts.env.SSH_ASKPASS_REQUIRE).toBe("never")
      return ""
    })
    delete env.GIT_SSH
    delete env.GIT_SSH_COMMAND
    delete env.GIT_SSH_VARIANT
    await run()
    git("config", "core.sshCommand", "plink -P 2022")
    await run()
    await run({ env: { ...env, GIT_SSH_COMMAND: "ssh -i my-key" } })
    expect(commands).toEqual(["ssh -o BatchMode=yes", undefined, "ssh -i my-key"])
  })

  it("offers terminal recovery for SSH servers that only accept passwords", async () => {
    git("remote", "set-url", "origin", "git@example.invalid:repo.git")
    onPush(async () => {
      throw new Error("git@example.invalid: Permission denied (password,keyboard-interactive).")
    })
    const failure = await run()
    expect(failure).toMatchObject({ kind: "auth-failed", retryId: expect.any(String) })
    vi.mocked(runPrivateGitTerminal).mockResolvedValue()
    const request = { mode: "terminal" as const, retryId: failure.retryId }
    expect(await run({ request, webContentsId: 7 })).toMatchObject({ success: true })
    expect(runPrivateGitTerminal).toHaveBeenCalledOnce()
  })

  it("runs explicit HTTP basic authentication only in the private terminal", async () => {
    git("remote", "set-url", "origin", "https://example.invalid/repo.git")
    vi.mocked(runPrivateGitTerminal).mockResolvedValue()
    const request = { mode: "terminal-basic" as const, operationId: "terminal" }
    expect(await run({ request })).toMatchObject({ kind: "stale" })
    expect(await run({ request, webContentsId: 7 })).toMatchObject({ success: true })
    const [argv, options] = vi.mocked(runPrivateGitTerminal).mock.calls[0]
    expect(argv).toEqual([
      "-C",
      cwd,
      "push",
      "--recurse-submodules=no",
      "--no-follow-tags",
      "origin",
      git("rev-parse", "HEAD") + ":refs/heads/main"
    ])
    expect(options).toMatchObject({
      owner,
      webContentsId: 7,
      env: { GIT_TERMINAL_PROMPT: "1", GCM_GUI_PROMPT: "0" }
    })
    const configKey = Object.keys(options.env).findLast(
      (key) => key.startsWith("GIT_CONFIG_KEY_") && options.env[key] === "credential.helper"
    )
    expect(configKey).toBeDefined()
    expect(options.env[configKey!.replace("_KEY_", "_VALUE_")]).toBe("")
  })
})
