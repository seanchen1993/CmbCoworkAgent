import { readFile, rename } from "node:fs/promises"
import { isAbsolute, join, relative } from "node:path"
import { setImmediate as yieldToMain } from "node:timers/promises"
import { gitHookRepoKey } from "../services/git-hook-context"
import { isManagedWorkspace } from "../storage-management/managed-workspace"
import { isWithin, type TreeManifest } from "./filesystem"

const slash = (name: string) => name.replace(/\\/g, "/")
const bucket = /^git-hooks\/events\/([a-f0-9]{40})(?:\/(.*))?$/i
const archivedOwner =
  /^(?:(?:processed|skipped)\/[^/]+\/meta\.json|processed-push-intents\/[^/]+\.json)$/
export type GitBucketMoves = Record<string, string>

export function publishedGitBucketName(name: string, moves?: GitBucketMoves): string {
  const match = bucket.exec(slash(name))
  const next = match && moves?.[match[1].toLowerCase()]
  if (!match || !next) return name
  if (!/^[a-f0-9]{40}$/.test(next)) throw new Error("Git 历史桶迁移凭据无效")
  return join("git-hooks", "events", next, match[2] ?? "")
}

/** Reconcile and capture both derive a bucket from the absolute checkout name. Move
 * the complete, drained bucket in private staging, preserving cursor, ledger and
 * terminal archive bytes. Retired checkouts may only have a registry or archive label. */
export async function rekeyManagedGitBuckets(
  source: string,
  payload: string,
  target: string,
  tree: TreeManifest,
  signal?: AbortSignal,
  publishedName: (name: string) => string = (name) => name
): Promise<GitBucketMoves> {
  const occupied = new Set<string>()
  const invalid = new Set<string>()
  const active = new Set<string>()
  const archived = new Map<string, string[]>()
  function inspect(name: string, file: boolean) {
    const match = bucket.exec(slash(name))
    if (!match) return
    const key = match[1].toLowerCase(),
      suffix = match[2]
    if (!suffix) {
      occupied.add(key)
      if (file) invalid.add(key)
    } else if (/^(?:pending|ready|push-intents)\//.test(suffix)) active.add(key)
    else if (file && archivedOwner.test(suffix)) {
      const records = archived.get(key)
      if (records) records.push(name)
      else archived.set(key, [name])
    }
  }
  for (const name of tree.directories) inspect(name, false)
  for (const { name } of tree.files) inspect(name, true)
  const moves: GitBucketMoves = {}
  if (!occupied.size) return moves
  const destinations = new Set<string>()
  function consider(name: string) {
    if (
      !isManagedWorkspace(name) ||
      slash(name)
        .split("/")
        .some((part) => part === "." || part === "..")
    )
      return
    const old = gitHookRepoKey(join(source, name)),
      next = gitHookRepoKey(join(target, publishedName(name)))
    if (old === next) return
    if (occupied.has(next) || (destinations.has(next) && moves[old] !== next))
      throw new Error("目标位置已有 Git 历史桶，无法确定账本归属")
    if (!occupied.has(old) || moves[old] === next) return
    if (invalid.has(old)) throw new Error("Git 历史桶不是目录，无法确定账本归属")
    if (active.has(old)) throw new Error("托管 Git 仓库的旧事件桶尚未排空")
    moves[old] = next
    destinations.add(next)
  }
  for (const [i, name] of tree.directories.entries()) {
    if (i % 2048 === 0) {
      signal?.throwIfAborted()
      await yieldToMain()
    }
    consider(name)
  }
  const registry = join("git-hooks", "repos.json")
  if (tree.files.some((file) => file.name === registry)) {
    const rows = JSON.parse(await readFile(join(source, registry), "utf8"))
    for (const row of rows) {
      if (
        row?.enabled === false &&
        typeof row.gitRoot === "string" &&
        isAbsolute(row.gitRoot) &&
        isWithin(source, row.gitRoot)
      )
        consider(relative(source, row.gitRoot))
    }
  }
  for (const [key, records] of archived) {
    if (moves[key]) continue
    for (const name of records) {
      const raw = await readFile(join(payload, name), { encoding: "utf8", signal })
      let root: unknown
      try {
        root = JSON.parse(raw)?.gitRoot
      } catch {
        // A skipped snapshot may be malformed and cannot establish ownership.
        continue
      }
      if (typeof root !== "string" || !isAbsolute(root)) continue
      // Archive labels retain their capture-time path for audit. On a later move
      // verify a managed suffix against the CURRENT bucket hash before using it.
      const parts = slash(root).split("/")
      for (let i = 0; i < parts.length; i++) {
        const tail = parts.slice(i).join("/")
        if (isManagedWorkspace(tail) && gitHookRepoKey(join(source, tail)) === key) {
          consider(tail)
          break
        }
      }
      if (moves[key] || gitHookRepoKey(root) === key) break
    }
  }
  const events = join(payload, "git-hooks", "events")
  for (const [old, next] of Object.entries(moves))
    await rename(join(events, old), join(events, next))
  return moves
}
