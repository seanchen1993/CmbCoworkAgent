import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runRecoverableGitPush } from "./git-push-recovery"

vi.mock("./git-push-terminal", () => ({ runPrivateGitTerminal: vi.fn() }))

describe("native hooks during an object-pinned push", { timeout: 30_000 }, () => {
  let root: string
  let repo: string
  let bare: string
  let env: NodeJS.ProcessEnv
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim()
  const install = (cwd: string, name: string, body: string) => {
    const hooks = path.join(cwd, "company hooks")
    mkdirSync(hooks, { recursive: true })
    writeFileSync(path.join(hooks, name), "#!/bin/sh\nset -e\n" + body + "\n", { mode: 0o755 })
  }
  const push = (ref: string) =>
    runRecoverableGitPush({
      owner: "hook-test",
      cwd: repo,
      env,
      args: ["push", "origin", ref]
    })

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "cmb-push-hooks-test-"))
    repo = path.join(root, "w[1]' demo")
    bare = path.join(root, "remote.git")
    env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(root, "global"),
      GIT_AUTHOR_NAME: "Test",
      GIT_COMMITTER_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_EMAIL: "test@example.invalid"
    }
    git(root, "init", "-q", "-b", "main", repo)
    git(root, "init", "-q", "--bare", bare)
    git(repo, "remote", "add", "origin", bare)
    git(repo, "commit", "--allow-empty", "-qm", "approved")
    git(repo, "config", "--global", "core.hooksPath", "company hooks")
  })
  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

  it.each(["HEAD", "main"])(
    "preserves the native source for %s, nested Git and other hooks",
    async (ref) => {
      const sha = git(repo, "rev-parse", "HEAD")
      const nested = path.join(root, "nested")
      const nestedBare = path.join(root, "nested.git")
      git(root, "init", "-q", "-b", "main", nested)
      git(root, "init", "-q", "--bare", nestedBare)
      git(nested, "commit", "--allow-empty", "-qm", "nested")
      git(nested, "remote", "add", "origin", nestedBare)
      // $0 must still resolve alongside the enterprise hook's own support files.
      install(
        repo,
        "pre-push",
        `test -f "$(dirname "$0")/support"
test "$(git config --get core.hooksPath)" = 'company hooks'
test "$1" = origin
test "$2" = "$(git remote get-url --push origin)"
cat > received
git commit --allow-empty -qm "newer IDE edit"
git -C ../nested push -q origin main:refs/heads/nested`
      )
      writeFileSync(path.join(repo, "company hooks", "support"), "")
      install(nested, "pre-push", "cat > nested-hook")
      install(repo, "reference-transaction", "cat >> reference-events")
      install(bare, "pre-receive", "cat > published")
      const result = await push(ref + ":refs/heads/review")
      expect(result).toMatchObject({ success: true, confirmedDestination: "refs/heads/review" })
      const nativeSource = ref === "HEAD" ? "HEAD" : "refs/heads/main"
      expect(readFileSync(path.join(repo, "received"), "utf8").trim()).toBe(
        [nativeSource, sha, "refs/heads/review", "0".repeat(sha.length)].join(" ")
      )
      expect(git(repo, "rev-parse", "HEAD")).not.toBe(sha)
      expect(git(bare, "rev-parse", "refs/heads/review")).toBe(sha)
      expect(readFileSync(path.join(bare, "published"), "utf8")).toContain(
        sha + " refs/heads/review"
      )
      expect(readFileSync(path.join(repo, "reference-events"), "utf8")).toContain(
        "refs/remotes/origin/review"
      )
      expect(readFileSync(path.join(nested, "nested-hook"), "utf8")).toContain("refs/heads/main ")
      expect(git(nestedBare, "rev-parse", "refs/heads/nested")).toBe(
        git(nested, "rev-parse", "HEAD")
      )
      expect(git(bare, "for-each-ref", "refs/heads/nested")).toBe("")
    }
  )

  it("honors both a local branch policy and the receiving bare repository's rejection", async () => {
    git(repo, "config", "core.hooksPath", "company hooks")
    install(repo, "pre-push", 'read -r source rest\n[ "$source" != "refs/heads/main" ] || exit 17')
    expect((await push("main:refs/heads/review")).success).toBe(false)
    expect(git(bare, "for-each-ref")).toBe("")
    install(repo, "pre-push", "cat >/dev/null")
    install(bare, "pre-receive", "cat > rejected\nexit 19")
    expect((await push("main:refs/heads/review")).success).toBe(false)
    expect(readFileSync(path.join(bare, "rejected"), "utf8")).toContain("refs/heads/review")
    expect(git(bare, "for-each-ref")).toBe("")
  })

  it.each(["pinned", "follow-tags", "new tag", "new source", "new endpoint"])(
    "rechecks publication before running the native LFS hook again (%s)",
    async (scenario) => {
      if (scenario !== "pinned") git(repo, "config", "push.followTags", "true")
      const other = path.join(root, "other.git")
      git(root, "init", "-q", "--bare", other)
      const change =
        scenario === "new tag"
          ? "git tag -a late -m late"
          : scenario === "new source"
            ? "git commit --allow-empty -qm late"
            : scenario === "new endpoint"
              ? 'git remote set-url --push origin "$OTHER_REMOTE"'
              : ""
      install(
        repo,
        "pre-push",
        `read -r source oid destination previous
test "$source" = refs/heads/main
printf '%s\\n' "\${GIT_LFS_SKIP_PUSH:-normal}" >> lfs-attempts
if [ "$GIT_LFS_SKIP_PUSH" != 1 ]; then
  ${change}
  echo 'git version >= 1.8.2 is required for git lfs' >&2
  exit 1
fi`
      )
      const result = await runRecoverableGitPush({
        owner: "lfs-hook",
        cwd: repo,
        env: { ...env, OTHER_REMOTE: other },
        args: ["push", "origin", "main:refs/heads/review"],
        lfsCompat: true
      })
      const attempts = readFileSync(path.join(repo, "lfs-attempts"), "utf8").trim().split(/\r?\n/)
      if (change) {
        expect(result).toMatchObject({ success: false, kind: "stale" })
        expect(attempts).toEqual(["normal"])
        expect(git(bare, "for-each-ref")).toBe("")
        expect(git(other, "for-each-ref")).toBe("")
      } else {
        expect(result.success).toBe(true)
        expect(attempts).toEqual(["normal", "1"])
        expect(git(bare, "rev-parse", "refs/heads/review")).toBe(git(repo, "rev-parse", "HEAD"))
      }
    }
  )
})
