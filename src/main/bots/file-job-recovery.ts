import { createHash, randomUUID } from "node:crypto"
import { link, lstat, mkdir, open, readdir, realpath, rmdir, unlink } from "node:fs/promises"
import { dirname, extname, join, relative, sep } from "node:path"
import { getDb } from "../db"
import type { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import type { PendingFileJob } from "../db/file-job-receipts"
import type { LocalBotHost } from "./host"
import { hashBotFile } from "./file-copy"

type Identity = { dev: string; ino: string; birth: string }
type Entry = { staged: string; destination: string; identity?: Identity; complete?: boolean }
type Preparation = {
  inputId: string
  root: string
  staging: string
  digest: string
  size: number
  directories: { path: string; identity: Identity }[]
  original: Entry
  editable?: Entry
}

function save(db: NativeSqliteAdapter, token: string, plan: Preparation) {
  db.run("UPDATE file_job_pending SET bot_preparation=? WHERE token=?", [JSON.stringify(plan), token])
  if (db.getRowsModified() !== 1) throw new Error("附件作业已失效")
}

function fileIdentity(stat: { dev: bigint; ino: bigint; birthtimeNs: bigint }): Identity {
  return { dev: String(stat.dev), ino: String(stat.ino), birth: String(stat.birthtimeNs) }
}

function sameIdentity(a: Identity, b: Identity) {
  return a.dev === b.dev && a.ino === b.ino && a.birth === b.birth
}

/** Never follow a replacement junction, including one in an intermediate component. */
async function safeParent(root: string, path: string, create: boolean, created?: (dir: string, identity: Identity) => void) {
  const parts = relative(root, dirname(path)).split(sep).filter(Boolean)
  if (await realpath(root) !== root || parts.includes("..")) return false
  let dir = root
  for (const part of parts) {
    dir = join(dir, part)
    const made = create && await mkdir(dir, { recursive: true, mode: 0o700 })
    const stat = await lstat(dir, { bigint: true })
    if (await realpath(dir) !== dir || !stat.isDirectory()) return false
    if (made) created?.(dir, fileIdentity(stat))
  }
  return true
}

async function exists<T>(action: () => Promise<T>) {
  try { return await action() }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return undefined
  }
}

async function cleanFile(plan: Pick<Preparation, "root" | "digest" | "size">, entry: Entry, staged: boolean, retained?: () => boolean) {
  const path = staged ? entry.staged : entry.destination
  if (!await exists(() => safeParent(plan.root, path, false))) return
  const stat = await exists(() => lstat(path, { bigint: true }))
  if (!stat || !stat.isFile()) return
  // Only an empty, exclusive temporary name can exist between open(wx) and journaling fstat.
  if (!entry.identity) {
    if (!staged || stat.size !== 0n) return
  } else if (!sameIdentity(entry.identity, fileIdentity(stat))) return
  // An interrupted write may leave a short private temporary. External copies are only
  // linked after the entire write, and must still match their verified original bytes.
  if (!staged || entry.complete || Number(stat.size) >= plan.size) {
    if (Number(stat.size) !== plan.size ||
        await hashBotFile(plan.root, path, new AbortController().signal) !== plan.digest) return
  }
  const current = await exists(() => lstat(path, { bigint: true }))
  if (current && !retained?.() && current.ctimeNs === stat.ctimeNs && sameIdentity(fileIdentity(current), fileIdentity(stat)))
    await unlink(path)
}

async function removeEmpty(root: string, path: string) {
  try {
    if (await safeParent(root, join(path, "child"), false)) await rmdir(path)
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
  }
}

export async function prepareBotFileJob(token: string, rootPath: string, filename: string, bytes: ArrayBuffer,
  options: { privateInput: boolean; editable: boolean }, signal: AbortSignal, db = getDb()) {
  const root = await realpath(rootPath)
  const id = randomUUID()
  const inputId = "input-" + id
  const digest = createHash("sha256").update(Buffer.from(bytes)).digest("hex")
  const staging = join(root, ".input-batch-" + id)
  const snapshot = join(root, ".bot-deliveries", digest, id + "-" + filename)
  const editableId = "shared/" + id + "/" + filename
  const plan: Preparation = { root, inputId, staging, digest, directories: [], size: bytes.byteLength,
    original: { staged: join(staging, "original", filename), destination: snapshot },
    ...(options.editable ? { editable: { staged: join(staging, "editable", filename), destination: join(root, editableId) } } : {}) }
  save(db, token, plan)
  const created = (path: string, identity: Identity) => {
    plan.directories.push({ path, identity })
    save(db, token, plan)
  }
  await mkdir(staging, { mode: 0o700 })
  created(staging, fileIdentity(await lstat(staging, { bigint: true })))
  const entries = plan.editable ? [plan.original, plan.editable] : [plan.original]
  for (const entry of entries) {
    signal.throwIfAborted()
    if (!await safeParent(root, entry.staged, true, created)) throw new Error("附件暂存目录已变化")
    const handle = await open(entry.staged, "wx", 0o600)
    try {
      entry.identity = fileIdentity(await handle.stat({ bigint: true }))
      if (options.privateInput && entry === plan.original) {
        const { dev, ino, birth } = entry.identity
        // The sweeper can still identify this immutable file after the pending row is accepted.
        entry.destination = join(root, ["job", id, dev, ino, birth].join("_"), ".bot-deliveries",
          digest, "source" + extname(filename).toLowerCase())
      }
      save(db, token, plan)
      await handle.writeFile(Buffer.from(bytes), { signal })
      entry.complete = true
      save(db, token, plan)
    } finally { await handle.close() }
  }
  return { inputId, snapshot: plan.original.destination, size: plan.size, staging, path: plan.original.staged, editableId,
    async publish(check: () => void) {
      for (const entry of entries) {
        check()
        if (!await safeParent(root, entry.destination, true, created) || !await safeParent(root, entry.staged, false))
          throw new Error("附件保存目录已变化")
        const stat = await lstat(entry.staged, { bigint: true })
        if (!entry.identity || !sameIdentity(fileIdentity(stat), entry.identity) ||
            await hashBotFile(root, entry.staged, signal) !== plan.digest) throw new Error("暂存原件发生变化")
        check()
        await link(entry.staged, entry.destination)
      }
      for (const entry of entries) await unlink(entry.staged)
      await removeEmpty(root, dirname(plan.original.staged))
      if (plan.editable) await removeEmpty(root, dirname(plan.editable.staged))
      await removeEmpty(root, staging)
      check()
    }
  }
}

/** Captured with the control-store roots in the same JS turn, including during startup recovery. */
export function pendingBotSnapshotPaths(): string[] {
  const rows = getDb().exec("SELECT json_extract(bot_preparation,'$.original.destination') FROM file_job_pending WHERE bot_preparation IS NOT NULL")[0]?.values ?? []
  return rows.map(([path]) => String(path))
}

/** After the last receipt is released, remove only the originally published inode and content. */
export async function sweepReleasedBotJobDirectory(root: string, name: string) {
  const match = /^job_([a-f0-9-]{36})_(\d+)_(\d+)_(\d+)$/.exec(name)
  if (!match) return
  const directory = join(root, name), deliveries = join(directory, ".bot-deliveries")
  if (!await exists(() => safeParent(root, join(deliveries, "child"), false))) return
  for (const version of await readdir(deliveries, { withFileTypes: true })) {
    if (!version.isDirectory() || !/^[a-f0-9]{64}$/.test(version.name)) continue
    const digest = join(deliveries, version.name)
    for (const entry of await readdir(digest, { withFileTypes: true })) {
      if (!entry.isFile() || !/^source(?:\.[^./\\]+)?$/.test(entry.name)) continue
      const path = join(digest, entry.name)
      const stat = await lstat(path, { bigint: true })
      const identity = { dev: match[2], ino: match[3], birth: match[4] }
      await cleanFile({ root, digest: version.name, size: Number(stat.size) }, { destination: path, identity, staged: "" }, false)
    }
    await removeEmpty(root, digest)
  }
  await removeEmpty(root, deliveries)
  await removeEmpty(root, directory)
}

export async function recoverUnacceptedBotFileJob(job: PendingFileJob,
  capturedHost?: Pick<LocalBotHost, "discardUnacceptedFileJob" | "fileJobPathRetained">, db = getDb()) {
  if (job.scope.kind !== "bot") return
  const raw = db.exec("SELECT bot_preparation FROM file_job_pending WHERE token=?", [job.token])[0]?.values[0]?.[0]
  if (typeof raw !== "string") return
  const plan = JSON.parse(raw) as Preparation
  // A disconnected storage volume must remain retriable, even if the control row has gone.
  await realpath(plan.root)
  const { botId, groupId, workId } = job.scope
  const host = capturedHost ?? (await import("./local-service")).getLocalBotHost()
  const discard = host.discardUnacceptedFileJob(botId, groupId, plan.inputId, workId, plan.original.destination)
  const entries = plan.editable ? [plan.original, plan.editable] : [plan.original]
  for (const entry of entries) {
    await cleanFile(plan, entry, true)
    if (discard) await cleanFile(plan, entry, false, () => host.fileJobPathRetained(entry.destination))
  }
  for (const dir of plan.directories.reverse()) {
    const stat = await exists(() => lstat(dir.path, { bigint: true }))
    if (stat?.isDirectory() && sameIdentity(fileIdentity(stat), dir.identity))
      await removeEmpty(plan.root, dir.path)
  }
}
