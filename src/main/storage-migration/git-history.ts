import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { validateQueuedItem, type GitReplayEvidence } from "../storage-git-barrier"
import { reserveSpace, writeJsonAtomic } from "./filesystem"
import { publishedGitBucketName, type GitBucketMoves } from "./managed-git-buckets"

const slash = (name: string) => name.replace(/\\/g, "/")
const prefix = "git-hooks/events"
export function isGitHistory(name: string): boolean {
  const path = slash(name)
  return path === "git-hooks" || path === prefix || path.startsWith(prefix + "/")
}
const eventPath =
  /^git-hooks\/events\/([0-9a-f]{40})\/(pending|ready|push-intents)\/(\d+-\d+-[a-f0-9]{8}(?:\.json)?)(?:\/(.*))?$/
const groupPath = /^git-hooks\/events\/[0-9a-f]{40}(?:\/(?:pending|ready|push-intents))?$/

function changed(path: string): never {
  throw new Error("恢复校验发现 Git 历史缺失或改变：" + path)
}

// post-commit retains the staged file list, original repository and all other capture
// metadata. Only the fields set by promotePostCommit may differ in the promoted receipt.
interface PendingProof {
  hash: string
  hasBranch: boolean
  hasCommonDir: boolean
}
export type PendingGitProofs = Record<string, PendingProof>
interface GitHistoryTree {
  directories: string[]
  files: { name: string; hash: string; readOnly?: true }[]
}
interface GitHistoryReceipt {
  tree: GitHistoryTree
  pendingGit: PendingGitProofs
}

function promotionHash(
  meta: Record<string, unknown>,
  hasBranch: boolean,
  hasCommonDir: boolean
): string {
  for (const key of [
    "commitSha",
    "committedAt",
    "remoteUrl",
    "commitTimeMs",
    "filesChanged",
    "insertions",
    "deletions"
  ]) {
    delete meta[key]
  }
  if (!hasBranch) delete meta.branch
  if (!hasCommonDir) delete meta.gitCommonDir
  return createHash("sha256").update(JSON.stringify(meta)).digest("hex")
}

async function pendingProof(root: string, name: string, expected: string): Promise<PendingProof> {
  const bytes = await readFile(join(root, name))
  if (createHash("sha256").update(bytes).digest("hex") !== expected) changed(name)
  const meta = JSON.parse(bytes.toString("utf8"))
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) changed(name)
  const hasBranch = Boolean(meta.branch),
    hasCommonDir = Boolean(meta.gitCommonDir)
  return { hasBranch, hasCommonDir, hash: promotionHash(meta, hasBranch, hasCommonDir) }
}

// A committed target can recover with its source volume offline. The receipt needs only
// digests for the metadata that a later post-commit hook may legitimately enrich.
export async function collectPendingGitProofs(
  root: string,
  tree: GitHistoryTree
): Promise<PendingGitProofs> {
  const proofs: PendingGitProofs = Object.create(null)
  for (const file of tree.files) {
    const parts = eventPath.exec(slash(file.name))
    if (parts?.[2] === "pending" && parts[4] === "meta.json") {
      proofs[file.hash] = await pendingProof(root, file.name, file.hash)
    }
  }
  return proofs
}

/** The locator may already have switched when a crash interrupts journal completion.
 * Keep the verified post-replay manifest until the journal is closed, even if Git has
 * returned to live capture and its spool has already been acknowledged and removed. */
export async function saveGitReplayReceipt(stage: string, root: string, current: GitHistoryTree) {
  const receipt: GitHistoryReceipt = {
    tree: {
      directories: current.directories,
      files: current.files.map(({ name, hash, readOnly }) => ({ name, hash, readOnly }))
    },
    pendingGit: await collectPendingGitProofs(root, current)
  }
  const bytes = Buffer.from(JSON.stringify(receipt))
  const hash = createHash("sha256").update(bytes).digest("hex")
  await reserveSpace(stage, bytes.length + 256 * 1024)
  await writeJsonAtomic(join(stage, "git-replay-" + hash + ".json"), receipt)
  return hash
}

export async function readGitReplayReceipt(
  stage: string,
  hash: string
): Promise<GitHistoryReceipt> {
  if (!/^[0-9a-f]{64}$/.test(hash)) changed("Git 重放凭据")
  const bytes = await readFile(join(stage, "git-replay-" + hash + ".json"))
  if (createHash("sha256").update(bytes).digest("hex") !== hash) changed("Git 重放凭据")
  return JSON.parse(bytes.toString("utf8"))
}

/** Compare the frozen Git tree using the same names and byte hashes as the migration receipt.
 * The only legal removal is a whole pending snapshot promoted by the standalone post-commit
 * helper. Validate its metadata and every original blob under the new name. */
export async function verifyFrozenGitHistory(
  source: string,
  target: string,
  frozen: GitHistoryTree,
  current: GitHistoryTree,
  replay: GitReplayEvidence,
  pendingProofs?: PendingGitProofs,
  bucketMoves?: GitBucketMoves,
  checkReadOnly = false
): Promise<void> {
  const directories = new Set(current.directories.map(slash).filter(isGitHistory))
  const files = new Map(
    current.files.filter((f) => isGitHistory(slash(f.name))).map((f) => [slash(f.name), f])
  )
  const seen = new Set<string>()
  const liveItems = new Set<string>()
  function destination(name: string): string {
    const parts = eventPath.exec(name)
    if (parts?.[2] !== "pending") return name
    const pending = [prefix, parts[1], "pending", parts[3]].join("/")
    if (directories.has(pending)) return name
    const ready = [prefix, parts[1], "ready", parts[3]].join("/")
    if (!directories.has(ready) || (!replay.live && !replay.items.has(ready))) changed(name)
    if (replay.live) liveItems.add(ready)
    return ready + name.slice(pending.length)
  }
  for (const dir of frozen.directories) {
    const name = slash(publishedGitBucketName(dir, bucketMoves))
    if (!isGitHistory(name)) continue
    const dest = destination(name)
    if (!directories.has(dest)) changed(name)
    seen.add(dest)
  }
  for (const file of frozen.files) {
    const name = slash(publishedGitBucketName(file.name, bucketMoves))
    if (!isGitHistory(name)) continue
    const dest = destination(name)
    const found = files.get(dest)
    if (!found || (checkReadOnly && Boolean(found.readOnly) !== Boolean(file.readOnly)))
      changed(name)
    if (dest !== name && name.endsWith("/meta.json")) {
      // Older interrupted transactions may only have the original per-file hashes.
      const proof = pendingProofs?.[file.hash] ?? (await pendingProof(source, name, file.hash))
      const next = JSON.parse(await readFile(join(target, dest), "utf8"))
      if (proof.hash !== promotionHash(next, proof.hasBranch, proof.hasCommonDir)) changed(name)
    } else if (found.hash !== file.hash) changed(name)
    seen.add(dest)
  }
  for (const name of [...directories, ...files.keys()]) {
    if (seen.has(name) || replay.directories.has(name)) continue
    const parts = eventPath.exec(name)
    if (parts) {
      const item = [prefix, parts[1], parts[2], parts[3]].join("/")
      // The complete frozen member list was seen above, including after a promotion.
      // Standalone capture creates a new item. It cannot append files to a prior one.
      if (item !== name && seen.has(item)) changed(name)
      if (replay.items.has(item)) continue // replay verified this entire subtree against the queue
      if (
        replay.live &&
        (parts[2] === "push-intents") === parts[3].endsWith(".json") &&
        (!parts[4] ||
          (parts[2] !== "push-intents" &&
            /^(?:meta\.json|files(?:\/\d{4,}\.blob)?)$/.test(parts[4])))
      ) {
        liveItems.add(item)
        continue
      }
    }
    if (
      replay.live &&
      directories.has(name) &&
      (name === "git-hooks" || name === prefix || groupPath.test(name))
    )
      continue
    changed(name)
  }
  // A crash after the route became live but before the journal was closed permits genuine
  // standalone captures. The desktop consumer has not started, so no archive or ledger may change.
  for (const item of liveItems) {
    const parts = eventPath.exec(item)!
    await validateQueuedItem(join(target, item), parts[2], parts[3], source)
  }
}
