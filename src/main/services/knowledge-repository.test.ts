import { execFileSync } from "child_process"
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "fs/promises"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  KnowledgeCheckoutInvalidError,
  KnowledgeRepositoryLocalChangesError,
  syncKnowledgeRepository,
  knowledgeWorkspaceHasChanges,
  withKnowledgeLogin
} from "./knowledge-repository"
import { runPrivateGitTerminal } from "./git-push-terminal"
import { knowledgeGitAuthEnvironment } from "./git-auth-environment"
import { resolvePrivateGitExecutable } from "./git-push-executable"

vi.mock("./git-push-terminal", () => ({ runPrivateGitTerminal: vi.fn() }))

let root: string
let remote: string

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd: remote,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" }
  }).trim()
}

async function commit(content: string): Promise<string> {
  await writeFile(join(remote, "AGENTS.md"), content)
  git("add", "AGENTS.md")
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", content)
  return git("rev-parse", "HEAD")
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "knowledge-repository-"))
  remote = join(root, "source")
  execFileSync("git", ["init", "-q", "-b", "main", remote])
  vi.stubEnv("CMB_COWORK_AGENT_HOME", join(root, "app-data"))
  await commit("initial knowledge")
})

afterEach(async () => {
  vi.mocked(runPrivateGitTerminal).mockReset()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

describe("knowledge repository synchronization", () => {
  const login = {
    mode: "terminal-basic" as const,
    repoUrl: "https://example.test/knowledge.git",
    webContentsId: 17,
    signal: new AbortController().signal
  }

  it("uses the requested Windows login surface and asks legacy GCM for fresh credentials", () => {
    expect(knowledgeGitAuthEnvironment({}, "system")).toMatchObject({
      GCM_INTERACTIVE: "always",
      GCM_GUI_PROMPT: "1",
      GCM_MODAL_PROMPT: "true",
      GIT_TERMINAL_PROMPT: "0"
    })
    expect(knowledgeGitAuthEnvironment({}, "terminal")).toMatchObject({
      GCM_INTERACTIVE: "always",
      GCM_GUI_PROMPT: "0",
      GCM_MODAL_PROMPT: "false",
      GIT_TERMINAL_PROMPT: "1"
    })
  })

  it("keeps fresh Linux terminal input separate from cached credentials and saves accepted input", async () => {
    const executable = await resolvePrivateGitExecutable(remote)
    const credentialsFile = join(root, "test-credentials").replaceAll("\\", "/")
    const globalConfig = join(root, "gitconfig")
    const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" }
    execFileSync(
      executable,
      ["config", "--global", "credential.helper", `store --file="${credentialsFile}"`],
      { cwd: remote, env }
    )
    const quiet = knowledgeGitAuthEnvironment(env, "quiet")
    const terminal = knowledgeGitAuthEnvironment(env, "terminal", { terminalGit: executable })
    const context = `url=${login.repoUrl}\n`
    const run = (operation: string, input: string, env: NodeJS.ProcessEnv): string =>
      execFileSync(executable, ["credential", operation], {
        cwd: remote,
        env,
        input: `${input}\n`,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"]
      })

    run("approve", `${context}username=demo\npassword=old-test-password\n`, quiet)
    expect(run("fill", context, quiet)).toContain("password=old-test-password")
    expect(() => run("fill", context, { ...terminal, GIT_TERMINAL_PROMPT: "0" })).toThrow()
    run("reject", `${context}username=demo\npassword=wrong-input\n`, terminal)
    expect(run("fill", context, quiet)).toContain("password=old-test-password")
    run("approve", `${context}username=demo\npassword=new-test-password\n`, terminal)
    expect(run("fill", context, quiet)).toContain("password=new-test-password")
  })

  it("uses one interactive clone for two independent workspaces without saving credentials", async () => {
    const source = { idKey: "login", url: login.repoUrl, ref: "main" }
    vi.mocked(runPrivateGitTerminal).mockImplementation(async (args, { env, webContentsId }) => {
      expect(webContentsId).toBe(17)
      expect(env.GIT_TERMINAL_PROMPT).toBe("1")
      expect(env.GCM_GUI_PROMPT).toBe("0")
      expect(env.GIT_CONFIG_KEY_2).toBe("credential.helper")
      expect(env.GIT_CONFIG_VALUE_2).toBe("")
      expect(args).toContain(login.repoUrl)
      const checkout = args.at(-1)!
      git("clone", "-q", "--no-local", remote, checkout)
      git("-C", checkout, "remote", "set-url", "origin", login.repoUrl)
    })
    await withKnowledgeLogin(login, source.ref, async (prepareCheckout) => {
      // Exercise the reverse order so neither role can consume the shared checkout.
      const write = await syncKnowledgeRepository({ ...source, role: "write" }, { prepareCheckout })
      const read = await syncKnowledgeRepository({ ...source, role: "read" }, { prepareCheckout })
      expect(read.commit).toBe(write.commit)
      expect(git("-C", write.path, "remote", "get-url", "origin")).toBe(login.repoUrl)
      await writeFile(join(write.path, "AGENTS.md"), "new work")
      expect(await knowledgeWorkspaceHasChanges(write.path)).toBe(true)
      expect(await knowledgeWorkspaceHasChanges(read.path)).toBe(false)
    })
    expect(runPrivateGitTerminal).toHaveBeenCalledTimes(1)
    expect(await readdir(join(root, "app-data", "knowledge"))).toEqual(["login"])
  })

  it.each(["发起更新的窗口已关闭", "无法打开专用 Git 终端"])(
    "keeps a known terminal error: %s",
    async (message) => {
      vi.mocked(runPrivateGitTerminal).mockRejectedValue(new Error(message))
      await expect(
        withKnowledgeLogin(login, "main", (prepare) => prepare(join(root, "out")))
      ).rejects.toThrow(message)
    }
  )

  it("does not forward arbitrary terminal output to the renderer", async () => {
    vi.mocked(runPrivateGitTerminal).mockRejectedValue(new Error("无法打开专用 Git 终端 secret"))
    await expect(
      withKnowledgeLogin(login, "main", (prepare) => prepare(join(root, "out")))
    ).rejects.toThrow("知识库更新失败，请稍后重试")
  })

  it("does not reopen a cancelled login for the other workspace", async () => {
    vi.mocked(runPrivateGitTerminal).mockRejectedValue(new DOMException("cancel", "AbortError"))
    await withKnowledgeLogin(login, "main", async (prepareCheckout) => {
      for (const role of ["read", "write"] as const) {
        const source = { idKey: "login", role, url: login.repoUrl }
        await expect(syncKnowledgeRepository(source, { prepareCheckout })).rejects.toMatchObject({
          name: "AbortError"
        })
      }
    })
    expect(runPrivateGitTerminal).toHaveBeenCalledTimes(1)
    expect(await readdir(join(root, "app-data", "knowledge"))).toEqual(["login"])
  })

  it("protects edits made while waiting for interactive authentication", async () => {
    const source = { idKey: "edited", role: "write" as const, url: remote, ref: "main" }
    const previous = await syncKnowledgeRepository(source)
    const file = join(previous.path, "AGENTS.md")
    await commit("new remote")
    const prepareCheckout = async (): Promise<void> => {
      git("-C", previous.path, "fetch", "-q", remote, "refs/heads/main")
      await writeFile(file, "edited while logging in")
    }
    await expect(syncKnowledgeRepository(source, { prepareCheckout })).rejects.toBeInstanceOf(
      KnowledgeRepositoryLocalChangesError
    )
    expect(await readFile(file, "utf8")).toBe("edited while logging in")
  })

  it("reuses an unchanged clean checkout without cloning again", async () => {
    const source = { role: "read" as const, idKey: "main", url: remote, ref: "main" }
    const first = await syncKnowledgeRepository(source)
    const firstInode = (await stat(first.path)).ino
    const second = await syncKnowledgeRepository(source)
    expect(second).toEqual({ ...first, updated: false })
    expect((await stat(second.path)).ino).toBe(firstInode)
    expect(await readdir(join(root, "app-data", "knowledge"))).toHaveLength(1)
  })

  it("pauses for local edits instead of replacing them", async () => {
    const source = { role: "write" as const, idKey: "main", url: remote, ref: "main" }
    const first = await syncKnowledgeRepository(source)
    await writeFile(join(first.path, "AGENTS.md"), "local edit")
    await writeFile(join(first.path, "untracked.txt"), "local file")
    await expect(syncKnowledgeRepository(source)).rejects.toBeInstanceOf(
      KnowledgeRepositoryLocalChangesError
    )
    expect(await readFile(join(first.path, "AGENTS.md"), "utf8")).toBe("local edit")
    expect(await readdir(first.path)).toContain("untracked.txt")
  })

  it("fast-forwards a shallow clone in place and tracks the next remote update", async () => {
    const source = { role: "read" as const, idKey: "shallow", url: pathToFileURL(remote).href }
    const first = await syncKnowledgeRepository(source)
    const local = (...args: string[]): string => git("-C", first.path, ...args)
    const gitDir = join(first.path, ".git")
    const inode = (await stat(gitDir)).ino
    expect(local("rev-parse", "--is-shallow-repository")).toBe("true")
    local("config", "knowledge.test", "preserved")
    for (const content of ["first update", "second update"]) {
      const target = await commit(content)
      const result = await syncKnowledgeRepository(source)
      expect(result.commit).toBe(target)
      expect(local("rev-parse", "@{upstream}")).toBe(target)
      expect(local("config", "knowledge.test")).toBe("preserved")
      expect((await stat(gitDir)).ino).toBe(inode)
    }
    expect((await syncKnowledgeRepository(source)).updated).toBe(false)
  })

  it.each(["both", "read", "write"])(
    "shares one login across shallow checkouts with %s present",
    async (present) => {
      const source = { idKey: "login", url: login.repoUrl, ref: "main" }
      const roles = ["read", "write"] as const
      for (const role of roles) {
        if (present !== "both" && present !== role) continue
        await commit("starting point for " + role)
        const first = await syncKnowledgeRepository({
          ...source,
          role,
          url: pathToFileURL(remote).href
        })
        git("-C", first.path, "remote", "set-url", "origin", login.repoUrl)
      }
      const target = await commit("after login")
      vi.mocked(runPrivateGitTerminal).mockImplementation(async (args) => {
        expect(args).toContain(present === "write" ? "clone" : "fetch")
        git(...args.map((arg) => (arg === login.repoUrl ? pathToFileURL(remote).href : arg)))
        if (args.includes("clone"))
          git("-C", args.at(-1)!, "remote", "set-url", "origin", login.repoUrl)
      })
      await withKnowledgeLogin(login, source.ref, async (prepareCheckout) => {
        for (const role of roles) {
          const result = await syncKnowledgeRepository({ ...source, role }, { prepareCheckout })
          expect(result.commit).toBe(target)
          expect(git("-C", result.path, "rev-parse", "@{upstream}")).toBe(target)
          expect(await readFile(join(result.path, "AGENTS.md"), "utf8")).toBe("after login")
          expect(git("-C", result.path, "remote", "get-url", "origin")).toBe(login.repoUrl)
        }
      })
      expect(runPrivateGitTerminal).toHaveBeenCalledTimes(1)
    }
  )

  it("shares the login commit with write even after read rolls back", async () => {
    const source = { idKey: "login", url: pathToFileURL(remote).href, ref: "main" }
    const read = await syncKnowledgeRepository({ ...source, role: "read" })
    const write = await syncKnowledgeRepository({ ...source, role: "write" })
    for (const path of [read.path, write.path]) {
      git("-C", path, "remote", "set-url", "origin", login.repoUrl)
    }
    const target = await commit("after login")
    const refs = join(read.path, ".git", "refs", "remotes", "origin")
    await mkdir(refs, { recursive: true })
    await writeFile(join(refs, "main.lock"), "busy")
    vi.mocked(runPrivateGitTerminal).mockImplementation(async (args) => {
      git(...args.map((arg) => (arg === login.repoUrl ? source.url : arg)))
    })
    const loginRefs = () =>
      git("-C", read.path, "for-each-ref", "--format=%(objectname)", "refs/knowledge-login/")
    await withKnowledgeLogin(login, source.ref, async (prepareCheckout) => {
      await expect(
        syncKnowledgeRepository({ ...read, url: login.repoUrl }, { prepareCheckout })
      ).rejects.toMatchObject({ knowledgeGit: { operation: "update-ref" } })
      expect(git("-C", read.path, "rev-parse", "HEAD")).toBe(read.commit)
      expect(git("-C", read.path, "rev-parse", "@{upstream}")).toBe(read.commit)
      expect(await readFile(join(read.path, "AGENTS.md"), "utf8")).toBe("initial knowledge")
      expect(loginRefs()).toBe(target)
      const updated = await syncKnowledgeRepository(
        { ...write, url: login.repoUrl },
        { prepareCheckout }
      )
      expect(updated.commit).toBe(target)
      expect(git("-C", write.path, "rev-parse", "@{upstream}")).toBe(target)
      expect(await readFile(join(write.path, "AGENTS.md"), "utf8")).toBe("after login")
    })
    expect(runPrivateGitTerminal).toHaveBeenCalledTimes(1)
    expect(loginRefs()).toBe("")
  })

  it("repairs read edits, a detached HEAD and a missing upstream in place", async () => {
    const source = { role: "read" as const, idKey: "repair", url: remote, ref: "main" }
    const first = await syncKnowledgeRepository(source)
    const local = (...args: string[]) => git("-C", first.path, ...args)
    local("config", "knowledge.test", "preserved")
    await writeFile(join(first.path, "AGENTS.md"), "partial update")
    await writeFile(join(first.path, "unexpected"), "cache")
    await syncKnowledgeRepository(source)
    expect(await readFile(join(first.path, "AGENTS.md"), "utf8")).toBe("initial knowledge")
    expect(await readdir(first.path)).not.toContain("unexpected")
    local("checkout", "-q", "--detach")
    await syncKnowledgeRepository(source)
    expect(local("branch", "--show-current")).toBe("main")
    local("branch", "--unset-upstream")
    await syncKnowledgeRepository(source)
    expect(local("rev-parse", "@{upstream}")).toBe(first.commit)
    expect(local("config", "knowledge.test")).toBe("preserved")
  })

  it("only replaces a broken read checkout after a successful clone", async () => {
    const source = { role: "read" as const, idKey: "broken", url: remote }
    const first = await syncKnowledgeRepository(source)
    await rename(join(first.path, ".git"), join(first.path, "disabled"))
    await expect(
      syncKnowledgeRepository({ ...source, url: join(root, "missing") })
    ).rejects.toThrow()
    expect(await readFile(join(first.path, "AGENTS.md"), "utf8")).toBe("initial knowledge")
    const target = await commit("rebuilt")
    expect((await syncKnowledgeRepository(source)).commit).toBe(target)
    expect(await readFile(join(first.path, "AGENTS.md"), "utf8")).toBe("rebuilt")
    expect(await readdir(first.path)).not.toContain("disabled")
  })

  it("leaves an invalid write checkout untouched even when the source is available", async () => {
    const source = { role: "write" as const, idKey: "invalid", url: remote }
    const first = await syncKnowledgeRepository(source)
    await rename(join(first.path, ".git"), join(first.path, "disabled"))
    await commit("new content")
    await expect(syncKnowledgeRepository(source)).rejects.toBeInstanceOf(
      KnowledgeCheckoutInvalidError
    )
    expect(await readFile(join(first.path, "AGENTS.md"), "utf8")).toBe("initial knowledge")
    expect(await readdir(first.path)).not.toContain(".git")
  })

  it.each(["read", "write"] as const)(
    "follows rewritten history in a clean %s checkout",
    async (role) => {
      const previous = git("rev-parse", "HEAD")
      const source = { role, idKey: "rewind", url: pathToFileURL(remote).href }
      const head = await commit("new")
      const first = await syncKnowledgeRepository(source)
      git("reset", "--hard", previous)
      const divergent = await commit("rewritten")
      await expect(
        syncKnowledgeRepository(source, {
          beforeApply: () => {
            throw new KnowledgeRepositoryLocalChangesError()
          }
        })
      ).rejects.toBeInstanceOf(KnowledgeRepositoryLocalChangesError)
      expect(git("-C", first.path, "rev-parse", "@{upstream}")).toBe(head)
      for (const target of [divergent, previous]) {
        git("reset", "--hard", target)
        expect((await syncKnowledgeRepository(source)).commit).toBe(target)
        expect(git("-C", first.path, "rev-parse", "HEAD")).toBe(target)
        expect(git("-C", first.path, "rev-parse", "@{upstream}")).toBe(target)
      }
      expect((await syncKnowledgeRepository(source)).updated).toBe(false)
    }
  )

  it("does not accept a same-name tag when updating an existing branch", async () => {
    git("branch", "release")
    const source = { role: "write" as const, idKey: "release", url: remote, ref: "release" }
    const first = await syncKnowledgeRepository(source)
    git("branch", "-D", "release")
    await commit("tag")
    git("tag", "release")
    await expect(syncKnowledgeRepository(source)).rejects.toThrow()
    expect(git("-C", first.path, "rev-parse", "HEAD")).toBe(first.commit)
  })

  it("restores the previous write version if a ref lock interrupts publication", async () => {
    const source = { role: "write" as const, idKey: "locked", url: remote, ref: "main" }
    const first = await syncKnowledgeRepository(source)
    const target = await commit("next")
    const refs = join(first.path, ".git", "refs", "remotes", "origin")
    await mkdir(refs, { recursive: true })
    const lock = join(refs, "main.lock")
    await writeFile(lock, "busy")
    await expect(syncKnowledgeRepository(source)).rejects.toMatchObject({
      knowledgeGit: { operation: "update-ref" }
    })
    expect(git("-C", first.path, "rev-parse", "HEAD")).toBe(first.commit)
    expect(git("-C", first.path, "rev-parse", "@{upstream}")).toBe(first.commit)
    expect(await readFile(join(first.path, "AGENTS.md"), "utf8")).toBe("initial knowledge")
    expect(await knowledgeWorkspaceHasChanges(first.path)).toBe(false)
    await rm(lock)
    expect((await syncKnowledgeRepository(source)).commit).toBe(target)
  })

  it("rebuilds read when the upstream reference is missing or the index is corrupt", async () => {
    const source = { role: "read" as const, idKey: "upstream", url: remote, ref: "main" }
    const first = await syncKnowledgeRepository(source)
    git("-C", first.path, "update-ref", "-d", "refs/remotes/origin/main")
    await syncKnowledgeRepository(source)
    expect(git("-C", first.path, "rev-parse", "@{upstream}")).toBe(first.commit)
    await writeFile(join(first.path, ".git", "index"), "broken")
    await syncKnowledgeRepository(source)
    expect(await knowledgeWorkspaceHasChanges(first.path)).toBe(false)
  })

  it("uses the stable id key path and replaces it with remote updates", async () => {
    const source = { role: "read" as const, idKey: "payment-main", url: remote, ref: "main" }
    const first = await syncKnowledgeRepository(source)
    expect(first.path).toMatch(/knowledge[/\\]payment-main[/\\]read$/)
    expect(await readFile(join(first.path, "AGENTS.md"), "utf8")).toBe("initial knowledge")
    const nextCommit = await commit("updated knowledge")
    const second = await syncKnowledgeRepository({ ...source, url: ` ${remote} `, ref: " main " })
    expect(second.path).toBe(first.path)
    expect(second.commit).toBe(nextCommit)
    expect(await readFile(join(second.path, "AGENTS.md"), "utf8")).toBe("updated knowledge")
    expect(await readdir(join(root, "app-data", "knowledge"))).toHaveLength(1)
  })

  it("separates branches and repositories", async () => {
    const main = await syncKnowledgeRepository({
      role: "read" as const,
      idKey: "main",
      url: remote,
      ref: "main"
    })
    git("checkout", "-qb", "release/next")
    await commit("release knowledge")
    const release = await syncKnowledgeRepository({
      role: "read" as const,
      idKey: "release",
      url: remote,
      ref: "release/next"
    })
    const otherRemote = join(root, "other-source")
    execFileSync("git", ["clone", "-q", remote, otherRemote])
    const other = await syncKnowledgeRepository({
      role: "read" as const,
      idKey: "other",
      url: otherRemote,
      ref: "release/next"
    })
    expect(new Set([main.path, release.path, other.path]).size).toBe(3)
    expect(await readFile(join(main.path, "AGENTS.md"), "utf8")).toBe("initial knowledge")
    expect(await readFile(join(release.path, "AGENTS.md"), "utf8")).toBe("release knowledge")
  })

  it("preserves the previous checkout and removes staging when the remote becomes unavailable", async () => {
    const source = { role: "read" as const, idKey: "main", url: remote, ref: "main" }
    const first = await syncKnowledgeRepository(source)
    await rename(remote, join(root, "unavailable"))
    await expect(syncKnowledgeRepository(source)).rejects.toThrow()
    expect(await readFile(join(first.path, "AGENTS.md"), "utf8")).toBe("initial knowledge")
    expect(await readdir(join(root, "app-data", "knowledge"))).toHaveLength(1)
  })

  it("clones again when the local checkout is missing", async () => {
    const source = { role: "read" as const, idKey: "main", url: remote, ref: "main" }
    const first = await syncKnowledgeRepository(source)
    await rm(first.path, { recursive: true, force: true })
    const second = await syncKnowledgeRepository(source)
    expect(second.path).toBe(first.path)
    expect(await readFile(join(second.path, "AGENTS.md"), "utf8")).toBe("initial knowledge")
  })

  it("rejects missing branches and tags", async () => {
    git("tag", "v1")
    await expect(
      syncKnowledgeRepository({
        role: "read" as const,
        idKey: "missing",
        url: remote,
        ref: "missing"
      })
    ).rejects.toThrow()
    await expect(
      syncKnowledgeRepository({ role: "read" as const, idKey: "tag", url: remote, ref: "v1" })
    ).rejects.toThrow()
    expect(await readdir(join(root, "app-data", "knowledge"))).toEqual(["missing", "tag"])
  })

  it("honors cancellation without disturbing the previous checkout", async () => {
    const source = { role: "read" as const, idKey: "main", url: remote, ref: "main" }
    const first = await syncKnowledgeRepository(source)
    const controller = new AbortController()
    controller.abort()
    await expect(syncKnowledgeRepository(source, { signal: controller.signal })).rejects.toThrow()
    expect(await readFile(join(first.path, "AGENTS.md"), "utf8")).toBe("initial knowledge")
  })

  it("defaults missing and blank refs to main and logs each fallback", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const explicit = await syncKnowledgeRepository({
      role: "read" as const,
      idKey: "main",
      url: remote,
      ref: "main"
    })
    expect(log).not.toHaveBeenCalled()
    const missing = await syncKnowledgeRepository({
      role: "read" as const,
      idKey: "main",
      url: remote
    })
    const blank = await syncKnowledgeRepository({
      role: "read" as const,
      idKey: "main",
      url: remote,
      ref: "  "
    })
    expect(missing.ref).toBe("main")
    expect(missing.path).toBe(explicit.path)
    expect(blank.path).toBe(explicit.path)
    expect(log).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledWith("[knowledge_manage] 未配置 ref，回退使用 main 分支")
  })

  it("reuses framework Git environment sanitization", async () => {
    vi.stubEnv("GIT_DIR", join(root, "wrong-git-dir"))
    vi.stubEnv("GIT_WORK_TREE", join(root, "wrong-work-tree"))
    const result = await syncKnowledgeRepository({
      role: "read" as const,
      idKey: "main",
      url: remote,
      ref: "main"
    })
    expect(await readFile(join(result.path, "AGENTS.md"), "utf8")).toBe("initial knowledge")
  })
  it("updates read independently while preserving dirty write content", async () => {
    const source = { idKey: "shared", url: remote, ref: "main" }
    const read = await syncKnowledgeRepository({ ...source, role: "read" })
    const write = await syncKnowledgeRepository({ ...source, role: "write" })
    await writeFile(join(write.path, "AGENTS.md"), "unfinished deposition")
    await commit("published knowledge")
    await syncKnowledgeRepository({ ...source, role: "read" })
    await expect(syncKnowledgeRepository({ ...source, role: "write" })).rejects.toBeInstanceOf(
      KnowledgeRepositoryLocalChangesError
    )
    expect(await readFile(join(read.path, "AGENTS.md"), "utf8")).toBe("published knowledge")
    expect(await readFile(join(write.path, "AGENTS.md"), "utf8")).toBe("unfinished deposition")
  })

  it("switches the actual branch even when branches share the same commit", async () => {
    git("branch", "release")
    const source = { idKey: "shared", url: remote, role: "read" as const }
    const first = await syncKnowledgeRepository({ ...source, ref: "main" })
    const next = await syncKnowledgeRepository({ ...source, ref: "release" })
    expect(next.commit).toBe(first.commit)
    expect(next.updated).toBe(true)
    expect(
      execFileSync("git", ["symbolic-ref", "--short", "HEAD"], {
        cwd: next.path,
        encoding: "utf8"
      }).trim()
    ).toBe("release")
  })

  it("replaces a changed origin even when its commit is identical", async () => {
    const other = join(root, "other-origin")
    execFileSync("git", ["clone", "-q", remote, other])
    const source = { idKey: "shared", ref: "main", role: "read" as const }
    const first = await syncKnowledgeRepository({ ...source, url: remote })
    const next = await syncKnowledgeRepository({ ...source, url: other })
    expect(next.commit).toBe(first.commit)
    expect(next.updated).toBe(true)
    expect(
      execFileSync("git", ["remote", "get-url", "origin"], {
        cwd: next.path,
        encoding: "utf8"
      }).trim()
    ).toBe(other)
  })

  it("preserves unpushed commits and does not mistake them for uncommitted changes", async () => {
    const source = { idKey: "shared", role: "write" as const, url: remote, ref: "main" }
    const write = await syncKnowledgeRepository(source)
    await writeFile(join(write.path, "AGENTS.md"), "local commit")
    execFileSync("git", ["add", "AGENTS.md"], { cwd: write.path })
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "local"],
      { cwd: write.path }
    )
    await expect(knowledgeWorkspaceHasChanges(write.path)).resolves.toBe(false)
    await expect(syncKnowledgeRepository(source)).rejects.toBeInstanceOf(
      KnowledgeRepositoryLocalChangesError
    )
    expect(await readFile(join(write.path, "AGENTS.md"), "utf8")).toBe("local commit")
  })
})
