import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { cp, lstat, mkdir, open, readdir, readFile, rename, rm, unlink } from "node:fs/promises"
import { createServer, type Server } from "node:net"
import { join, relative, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { hookRoutingDirectory, hookRoutingPipe } from "./storage-management/hook-routing"
import {
  createPrivateDataDirectory,
  directoryIdentity,
  isWithin
} from "./storage-migration/filesystem"
import { DATASET_MARKER } from "./storage-management/location"
import { isManagedWorkspace } from "./storage-management/managed-workspace"
import {
  drainLegacyWindowsHooks,
  upgradeRegisteredWindowsHooks
} from "./storage-management/windows-git-hooks"

interface Route {
  queue: string
  roots: string[]
  authority: string
  identity: string
  datasetId: string
  phase: "live" | "spool"
  source: string
  // Once the verified target is available, old and new standalone programs read
  // frozen snapshots from source=target but continue writing to the same spool.
  originalSource?: string
  target: string
}

async function optional<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return undefined
  }
}

async function readRoute(dir: string): Promise<Route | undefined> {
  const raw = await optional(readFile(join(dir, "route.json"), "utf8"))
  return raw === undefined ? undefined : JSON.parse(raw)
}

async function saveRoute(dir: string, next: Route): Promise<void> {
  const tmp = join(dir, randomUUID() + ".tmp")
  const handle = await open(tmp, "wx", 0o600)
  try {
    await handle.writeFile(JSON.stringify(next))
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tmp, join(dir, "route.json"))
}

async function withAdmissionClosed(dir: string, action: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + 60_000
  let server: Server | undefined
  while (!server) {
    try {
      server = await new Promise<Server>((ok, fail) => {
        const listener = createServer((socket) => socket.destroy())
        listener.once("error", fail)
        listener.listen(hookRoutingPipe(dir), () => ok(listener))
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || Date.now() >= deadline)
        throw error
      await delay(20)
    }
  }
  try {
    for (;;) {
      const leases = (await optional(readdir(join(dir, "writers")))) ?? []
      let active = false
      for (const lease of leases) {
        if (!/^\d+-[a-f0-9-]{36}$/.test(lease)) throw new Error("Git 写入租约异常")
        try {
          process.kill(Number(lease.split("-")[0]), 0)
          active = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
          await optional(unlink(join(dir, "writers", lease)))
        }
      }
      if (!active) break
      if (Date.now() >= deadline) throw new Error("仍有 Git hook 写入，请稍后重试")
      await delay(25)
    }
    await action()
  } finally {
    await new Promise<void>((done) => server.close(() => done()))
  }
}

export async function beginStorageGitBarrier(source: string, target: string): Promise<void> {
  const dir = hookRoutingDirectory()
  await mkdir(dir, { recursive: true })
  const readStart = async () => {
    const old = await readRoute(dir)
    const { datasetId } = JSON.parse(await readFile(join(source, DATASET_MARKER), "utf8"))
    if (!datasetId || (old && old.datasetId !== datasetId)) throw new Error("Git 数据集归属不匹配")
    if (
      old?.phase === "spool" &&
      ((old.originalSource ?? old.source) !== source || old.target !== target)
    )
      throw new Error("Git 已有其他迁移待完成")
    return { old, datasetId }
  }
  const verifyHelper =
    process.platform === "win32"
      ? await drainLegacyWindowsHooks(source, dir, (await readStart()).datasetId)
      : undefined
  await withAdmissionClosed(dir, async () => {
    const { datasetId, old } = await readStart()
    if (verifyHelper) {
      await verifyHelper()
      await upgradeRegisteredWindowsHooks(source, dir, datasetId, old?.roots ?? [])
    }
    if (old?.phase === "spool") {
      return
    }
    const queue = "queue-" + randomUUID()
    await createPrivateDataDirectory(join(dir, queue))
    // An in-place failure receipt can still be set when the ingress volume fills.
    const flag = await open(join(dir, "capture-failed-" + queue), "wx", 0o600)
    try {
      await flag.writeFile(Buffer.alloc(512))
      await flag.sync()
    } finally {
      await flag.close()
    }
    await saveRoute(dir, {
      roots: [...new Set([...(old?.roots ?? []), source, target])],
      source,
      target,
      authority: source,
      identity: await directoryIdentity(source),
      phase: "spool",
      datasetId,
      queue
    })
  })
}

async function digest(path: string): Promise<string> {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest("hex")
}

async function verifyTree(source: string, dest?: string): Promise<void> {
  const st = await lstat(source)
  const other = dest ? await lstat(dest) : undefined
  if (st.isDirectory() && (!other || other.isDirectory())) {
    const names = (await readdir(source)).sort()
    if (dest && JSON.stringify(names) !== JSON.stringify((await readdir(dest)).sort())) {
      throw new Error("Git 暂存快照内容冲突")
    }
    for (const name of names) await verifyTree(join(source, name), dest && join(dest, name))
  } else if (st.isFile() && (!other || other.isFile())) {
    if (
      dest &&
      (st.size !== other?.size ||
        (process.platform === "win32" && (st.mode & 0o200) !== (other.mode & 0o200)) ||
        (await digest(source)) !== (await digest(dest)))
    ) {
      throw new Error("Git 暂存文件校验失败")
    }
  } else throw new Error("Git 暂存包含无法识别的项目")
}

export async function validateQueuedItem(
  path: string,
  state: string,
  id: string,
  source?: string
): Promise<void> {
  const checkRepository = (gitRoot: unknown) => {
    if (
      source &&
      typeof gitRoot === "string" &&
      isWithin(source, gitRoot) &&
      isManagedWorkspace(relative(source, gitRoot))
    )
      throw new Error("迁移中有托管仓库产生 Git 事件，请撤回并先处理事件")
  }
  if (state === "push-intents") {
    const intent = JSON.parse(await readFile(path, "utf8"))
    checkRepository(intent.gitRoot)
    if (id !== intent.id + ".json" || !Array.isArray(intent.records))
      throw new Error("Git 推送快照不完整")
    return
  }
  const meta = JSON.parse(await readFile(join(path, "meta.json"), "utf8"))
  checkRepository(meta.gitRoot)
  if (
    meta.snapshotId !== id ||
    !Array.isArray(meta.files) ||
    (state === "ready" && !/^[0-9a-f]{40,64}$/i.test(meta.commitSha ?? ""))
  ) {
    throw new Error("Git 提交快照不完整")
  }
  for (const file of meta.files) {
    if (file.deleted) continue
    if (
      !/^files\/\d{4,}\.blob$/.test(file.blobFile ?? "") ||
      !(await lstat(join(path, file.blobFile))).isFile()
    )
      throw new Error("Git 快照缺少提交文件")
  }
}

export interface GitReplayEvidence {
  live: boolean
  directories: Set<string>
  items: Set<string>
}

interface CommitVerification {
  stage: string
  verify: (replay: GitReplayEvidence) => Promise<void>
  onPreservedHooks?: (paths: string[]) => Promise<void>
  // Supplied only after validating the published locator's transaction and generation.
  priorPublication?: {
    source: string
    datasetId: string
    recordCaptureGap: (queue: string) => Promise<void>
  }
}

async function replayQueue(
  queue: string,
  authority: string,
  reverting: boolean,
  source: string,
  evidence: GitReplayEvidence,
  retainIncomplete: boolean,
  stage?: string
): Promise<boolean> {
  let retained = false
  const repos = (await optional(readdir(queue))) ?? []
  for (const repo of repos) {
    if (!/^[0-9a-f]{40}$/.test(repo)) throw new Error("Git 暂存仓库 ID 异常")
    for (const state of await readdir(join(queue, repo))) {
      if (!["pending", "ready", "push-intents"].includes(state)) throw new Error("Git 暂存状态异常")
      const group = join(queue, repo, state)
      const dest = join(authority, "git-hooks", "events", repo, state)
      const relativeGroup = "git-hooks/events/" + repo + "/" + state
      for (const directory of [
        "git-hooks",
        "git-hooks/events",
        "git-hooks/events/" + repo,
        relativeGroup
      ]) {
        evidence.directories.add(directory)
      }
      await directoryIdentity(authority)
      await directoryIdentity(group)
      const repoEvents = join(authority, "git-hooks", "events", repo)
      for (const path of [
        join(authority, "git-hooks"),
        join(authority, "git-hooks", "events"),
        repoEvents,
        dest
      ]) {
        await mkdir(path).catch((error) => {
          if (error.code !== "EEXIST") throw error
        })
        await directoryIdentity(path)
      }
      for (const id of await readdir(group)) {
        if (!/^\d+-\d+-[a-f\d]{8}(\.json)?$/.test(id)) throw new Error("Git 暂存事件 ID 异常")
        const item = join(group, id)
        const published = join(dest, id)
        // Check resolved ancestors before creating, publishing or removing event files.
        await directoryIdentity(group)
        await directoryIdentity(dest)
        try {
          await verifyTree(item)
          await validateQueuedItem(item, state, id, reverting ? undefined : source)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (!retainIncomplete || (!reverting && code && code !== "ENOENT")) throw error
          retained = true
          continue
        }
        if (!(await optional(lstat(published)))) {
          const staging = stage ? join(stage, "git-replay.partial") : join(dest, ".replay-" + id)
          // This name belongs to the exact event and is only accessed while admission is closed.
          await rm(staging, { force: true, recursive: true })
          await cp(item, staging, { recursive: true, force: false, errorOnExist: true })
          await verifyTree(item, staging)
          await rename(staging, published)
        } else await verifyTree(item, published)
        evidence.items.add(relativeGroup + "/" + id)
        if (state === "ready") {
          const pending = join(dest, "..", "pending", id)
          const pendingDir = await optional(lstat(pending))
          if (pendingDir) await directoryIdentity(pending)
          const meta = pendingDir && (await optional(readFile(join(pending, "meta.json"), "utf8")))
          if (meta && JSON.parse(meta).snapshotId === id) {
            // Pre-commit preceded the freeze, post-commit published the queued copy.
            if (stage) {
              // An interrupted recursive delete must not leave half a frozen snapshot in
              // the published tree. The verified ready item preserves its captured bytes.
              const retired = join(stage, "git-pending.partial")
              await rm(retired, { force: true, recursive: true })
              await rename(pending, retired)
              await rm(retired, { recursive: true })
            } else await rm(pending, { recursive: true })
          }
        }
        // Keep the source receipt until the root and routing decision have both been published.
      }
    }
  }
  return retained
}

export async function finishStorageGitBarrier(
  authority: string,
  publish?: () => unknown,
  verification?: CommitVerification
): Promise<void> {
  const dir = hookRoutingDirectory()
  await withAdmissionClosed(dir, async () => {
    const old = await readRoute(dir)
    const evidence: GitReplayEvidence = { live: false, directories: new Set(), items: new Set() }
    if (!old || old.phase === "live") {
      if (publish && (!old || old.authority !== authority))
        throw new Error("Git 数据根尚未进入迁移状态")
      evidence.live = true
      await verification?.verify(evidence)
      await publish?.()
      return
    }
    const source = old.originalSource ?? old.source
    if (![source, old.target].includes(resolve(authority))) throw new Error("Git 迁移目标不匹配")
    if (!/^queue-[a-f0-9-]{36}$/.test(old.queue)) throw new Error("Git 暂存记录损坏")
    const failed = (await readFile(join(dir, "capture-failed-" + old.queue)))[0] !== 0
    const reverting = authority === source
    const published = verification?.priorPublication
    if (
      published &&
      (published.source !== source ||
        published.datasetId !== old.datasetId ||
        authority !== old.target)
    )
      throw new Error("Git 暂存路由与已发布事务不符")
    if (!reverting && failed && !published) {
      throw new Error("迁移期间 Git 采集失败，请撤回到原目录并核对提交记录")
    }
    const identity = await directoryIdentity(authority)
    const anchorTarget = () =>
      saveRoute(dir, { ...old, originalSource: source, source: authority, authority, identity })
    // Old journals can already point the desktop at the target while the hook still
    // reads the source. Repair that routing even if a later replay needs another retry.
    if (published && !old.originalSource) await anchorTarget()
    const queue = join(dir, old.queue)
    if (process.platform === "win32" && !reverting) {
      const preserved = await upgradeRegisteredWindowsHooks(authority, dir, old.datasetId, old.roots)
      await verification?.onPreservedHooks?.(preserved)
    }
    const retained = await replayQueue(
      queue,
      authority,
      reverting,
      source,
      evidence,
      reverting || !!published,
      verification?.stage
    )
    if (verification) {
      await rm(join(verification.stage, "git-replay.partial"), { force: true, recursive: true })
      await rm(join(verification.stage, "git-pending.partial"), { force: true, recursive: true })
      await verification.verify(evidence)
    }
    if (published && (failed || retained)) await published.recordCaptureGap(old.queue)
    if (publish && !reverting && !old.originalSource && !published) {
      // Advance the standalone programs' read anchor first. They continue spooling
      // until both durable decisions finish; a failed locator write remains cancellable.
      await anchorTarget()
    }
    await publish?.()
    await saveRoute(dir, {
      ...old,
      originalSource: undefined,
      source,
      authority,
      identity,
      phase: "live"
    })
    // Only remove the acknowledged transaction queue. A new migration always gets a fresh ID.
    if (!retained && !failed) {
      await rm(queue, { recursive: true, force: true }).catch(() => undefined)
      await optional(unlink(join(dir, "capture-failed-" + old.queue)))
    }
  })
}
