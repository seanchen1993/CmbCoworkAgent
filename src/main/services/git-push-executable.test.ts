import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect, it } from "vitest"
import { resolvePrivateGitExecutable } from "./git-push-executable"

it("resolves the desktop Git installation outside the worktree and ignores relative PATH entries", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "push-path-"))
  try {
    const repo = path.join(root, "repo")
    const system = path.join(root, "tools")
    const filename = process.platform === "win32" ? "git.exe" : "git"
    for (const directory of [repo, system]) {
      await mkdir(directory)
      const fixture = path.join(directory, filename)
      await writeFile(fixture, "")
      await chmod(fixture, 0o755)
    }
    await writeFile(path.join(repo, ".git"), "gitdir: fixture")
    const nested = path.join(repo, "nested")
    await mkdir(nested)
    const searchPath = [".", repo, "", system].join(path.delimiter)
    expect(await resolvePrivateGitExecutable(nested, searchPath)).toBe(
      await realpath(path.join(system, filename))
    )
    await expect(resolvePrivateGitExecutable(repo, repo)).rejects.toThrow()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
