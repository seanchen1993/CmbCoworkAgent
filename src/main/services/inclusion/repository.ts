import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { withoutGitRepositoryOverrides } from "../git-environment"
import type { EditImages, Repository } from "./protocol"

const exec = promisify(execFile)
async function git(cwd: string, args: string[]) {
  const result = await exec("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 2000,
    maxBuffer: 64 * 1024,
    env: {
      ...withoutGitRepositoryOverrides(process.env, "workspace"),
      GIT_OPTIONAL_LOCKS: "0",
      LC_ALL: "C"
    }
  })
  return result.stdout
}

function sharedLookup<T>(ttl: number) {
  const entries = new Map<string, { until: number; value: Promise<T> }>()
  return (key: string, load: () => Promise<T>) => {
    const cached = entries.get(key)
    if (cached && cached.until > Date.now()) return cached.value
    entries.delete(key)
    if (entries.size >= 256) entries.delete(entries.keys().next().value!)
    const value = load()
    entries.set(key, { until: Date.now() + ttl, value })
    return value
  }
}

const directories = sharedLookup<{ root: string; gitDir: string; prefix: string }>(3000)
const configs = sharedLookup<Map<string, string>>(15_000)

function cleanRemote(remote: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) return remote.split(/[?#]/, 1)[0]
  const url = new URL(remote)
  if (url.protocol !== "ssh:" || url.password) url.username = ""
  url.password = ""
  url.search = ""
  url.hash = ""
  return url.toString()
}

export async function repositoryFor(
  edit: Pick<EditImages, "filePath" | "repository">
): Promise<Repository> {
  let root: string
  let branch: string
  let relative: string
  if (edit.repository) {
    root = edit.repository.root
    branch = edit.repository.branch
    relative = path.relative(root, edit.filePath)
  } else {
    const dir = path.dirname(edit.filePath)
    const info = await directories(dir, async () => {
      const lines = (
        await git(dir, ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--show-prefix"])
      ).split(/\r?\n/)
      if (!lines[0] || !lines[1]) throw new Error("no worktree")
      return { root: lines[0], gitDir: lines[1], prefix: lines[2] ?? "" }
    })
    root = info.root
    relative = path.join(info.prefix, path.basename(edit.filePath))
    // Read the actual worktree HEAD on each generation, including unborn branches.
    const head = (await readFile(path.join(info.gitDir, "HEAD"), "utf8")).trim()
    if (!head.startsWith("ref: refs/heads/") && !/^[0-9a-f]{40,64}$/i.test(head))
      throw new Error("invalid HEAD")
    branch = head.startsWith("ref: refs/heads/") ? head.slice(16) : "HEAD"
  }
  if (!branch || !relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === "..")
    throw new Error("outside worktree")
  const config = await configs(root + "\0" + branch, async () => {
    const fields = new Map<string, string>()
    let raw: string
    try {
      raw = await git(root, [
        "config",
        "--null",
        "--get-regexp",
        "^(remote\\.origin\\.url|user\\.(name|email))$"
      ])
    } catch (e) {
      if ((e as { code?: number }).code === 1) return fields
      throw e
    }
    for (const record of raw.split("\0")) {
      const split = record.indexOf("\n")
      if (split > 0) fields.set(record.slice(0, split), record.slice(split + 1))
    }
    return fields
  })
  const remote = cleanRemote(config.get("remote.origin.url") ?? "")
  const name =
    remote
      .replace(/[\\/]+$/, "")
      .split(/[\\/:]/)
      .pop()
      ?.replace(/\.git$/i, "") || path.basename(root)
  return {
    repo_name: name,
    file_name: name + "/" + relative.split(path.sep).join("/"),
    branch,
    git_remote: remote,
    git_user_name: config.get("user.name") ?? "",
    git_email: config.get("user.email") ?? ""
  }
}
