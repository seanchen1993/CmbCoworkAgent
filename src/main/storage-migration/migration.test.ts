import { DatabaseSync } from "node:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { writeFileSync } from "node:fs"
import { monitorEventLoopDelay, performance } from "node:perf_hooks"
import { parseBotHistoryFileDelivery } from "../../shared/bots/file-delivery"
import {
  appendFile,
  chmod,
  copyFile,
  link,
  mkdtemp,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  realpath,
  rm,
  stat,
  utimes,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { normalizeGitWorkspacePathKey } from "../../shared/workspace-path"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { openSqliteFile } from "../db/sqlite-file"
import { captureThreadIncarnation } from "../services/thread-incarnation"
import {
  threadIncarnationKey,
  THREAD_INCARNATION_METADATA_KEY
} from "../../shared/thread-incarnation"
import * as filesystem from "./filesystem"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getProjectThreadDataDirectorySync, sanitizeHistoryPathComponent } from "../agent/context-history-path"

const state = vi.hoisted(() => ({
  control: "",
  active: "",
  source: "",
  generation: 1,
  lastTransactionId: undefined as string | undefined,
  flushHook: undefined as undefined | (() => Promise<void>)
}))
vi.mock("../storage-management/location", async (importOriginal) => ({
  ...await importOriginal<typeof import("../storage-management/location")>(),
  ensureStorageDataset: () => ({
    root: state.active,
    datasetId: "data-set",
    generation: state.generation
  }),
  getStorageLocation: () => ({
    root: state.active,
    datasetId: "data-set",
    lastTransactionId: state.lastTransactionId,
    generation: state.generation
  }),
  getStorageControlDir: () => state.control,
  getActiveRootForMigration: () => state.active,
  allowLegacyStorageRead: () => false,
  commitStorageRoot: (source: string, target: string, transaction: string) => {
    if (state.active === target) return
    if (state.active !== source) throw new Error("wrong source")
    state.active = target
    state.lastTransactionId = transaction
    state.generation++
  }
}))
vi.mock("../app-data-root", () => ({ getCmbCoworkAgentDataRoot: () => state.active }))
vi.mock("electron", () => ({ app: {} }))
vi.mock("../storage-git-barrier", () => ({
  beginStorageGitBarrier: vi.fn(async () => {}),
  finishStorageGitBarrier: vi.fn(
    async (
      root: string,
      commit?: () => void,
      verification?: {
        verify: (replay: import("../storage-git-barrier").GitReplayEvidence) => Promise<void>
      }
    ) => {
      await verification?.verify({
        live: state.active === root,
        directories: new Set(),
        items: new Set()
      })
      commit?.()
      await state.flushHook?.()
    }
  )
}))
import {
  cancelStorageMigration,
  controlReceiptBytes,
  getReleasableStorageCopies,
  getStorageMigrationStatus,
  hasPendingStorageMigration,
  prepareStorageMigration,
  releasePreviousStorage,
  runPendingStorageMigration
} from "./index"

let temp: string
let parent: string
const previousOverride = process.env.CMB_COWORK_AGENT_HOME
async function populate() {
  const db = new DatabaseSync(join(state.active, "cmbcoworkagent.sqlite"))
  try {
    db.exec(
      "CREATE TABLE threads(thread_id TEXT PRIMARY KEY,metadata TEXT); CREATE TABLE thread_messages(id TEXT,content_json TEXT)"
    )
    db.prepare("INSERT INTO threads VALUES(?,?)").run(
      "old-1",
      JSON.stringify({ workspacePath: temp })
    )
    db.prepare("INSERT INTO thread_messages VALUES(?,?)").run(
      "m1",
      JSON.stringify("Message mentioning " + state.active)
    )
  } finally {
    db.close()
  }
  await mkdir(join(state.active, "logs"))
  await writeFile(join(state.active, "logs", "main.log"), "old log")
  await writeFile(join(state.active, "private-note.txt"), "user content")
}
beforeEach(async () => {
  delete process.env.CMB_COWORK_AGENT_HOME
  temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-move-test-")))
  state.source = join(temp, "source")
  state.active = state.source
  state.control = join(temp, "control")
  state.generation = 1
  state.lastTransactionId = undefined
  state.flushHook = undefined
  parent = join(temp, "new")
  await Promise.all([state.source, state.control, parent].map((path) => mkdir(path)))
  await populate()
})
afterEach(async () => {
  if (previousOverride === undefined) delete process.env.CMB_COWORK_AGENT_HOME
  else process.env.CMB_COWORK_AGENT_HOME = previousOverride
  await rm(temp, { recursive: true, force: true })
})

describe("offline storage migration", () => {
  it.runIf(process.platform === "win32")(
    "migrates a long checkpoint and deep ordinary files into a long Windows root",
    async () => {
      const subpath = join("files", "d".repeat(125), "e".repeat(125), "资料.txt")
      await mkdir(join(state.source, dirname(subpath)), { recursive: true })
      await writeFile(join(state.source, subpath), "附件内容")
      expect(join(state.source, subpath).length).toBeGreaterThan(260)

      const checkpoints = join(state.source, "threads")
      await mkdir(checkpoints)
      const checkpoint = "worker".repeat(24) + ".sqlite.bak"
      await copyFile(join(state.source, "cmbcoworkagent.sqlite"), join(checkpoints, checkpoint))
      const selected = join(parent, "中国".repeat(65), "a".repeat(110), "资料#100%")
      await mkdir(selected, { recursive: true })
      await prepareStorageMigration(selected)
      await runPendingStorageMigration()
      expect(await readFile(join(state.active, subpath), "utf8")).toBe("附件内容")
      expect(await readFile(join(state.source, subpath), "utf8")).toBe("附件内容")
      const db = openSqliteFile(join(state.active, "threads", checkpoint), { readOnly: true })
      try {
        expect(db.prepare("SELECT thread_id FROM threads").get()?.thread_id).toBe("old-1")
      } finally {
        db.close()
      }
    },
    90_000
  )

  it.runIf(process.platform === "win32")(
    "restores NTFS ReadOnly after converting SQLite, JSON and renamed Git archives",
    async () => {
      const { gitHookRepoKey } = await import("../services/git-hook-context")
      const workspace = join("project-workspaces", "example")
      const gitObject = join(workspace, ".git", "objects", "ab", "object")
      const backup = "cmbcoworkagent.sqlite.bak"
      const settings = "settings.json"
      const archive = (root: string) =>
        join(
          "git-hooks",
          "events",
          gitHookRepoKey(join(root, workspace)),
          "skipped",
          "1-1-aabbccdd",
          "meta.json"
        )
      await mkdir(dirname(join(state.source, gitObject)), { recursive: true })
      await mkdir(dirname(join(state.source, archive(state.source))), { recursive: true })
      await writeFile(join(state.source, gitObject), "immutable")
      await writeFile(
        join(state.source, archive(state.source)),
        JSON.stringify({ gitRoot: join(state.source, workspace) })
      )
      await writeFile(
        join(state.source, settings),
        JSON.stringify({ workspacePath: join(state.source, workspace) })
      )
      await copyFile(join(state.source, "cmbcoworkagent.sqlite"), join(state.source, backup))
      for (const name of [gitObject, settings, backup, archive(state.source)])
        await chmod(join(state.source, name), 0o444)
      await prepareStorageMigration(parent)
      state.flushHook = async () => {
        throw new Error("interrupted after switch")
      }
      await expect(runPendingStorageMigration()).rejects.toThrow("interrupted after switch")
      state.flushHook = undefined
      const activeArchive = join(state.active, archive(state.active))
      await chmod(activeArchive, 0o600)
      await expect(runPendingStorageMigration()).rejects.toThrow("Git 历史缺失或改变")
      await chmod(activeArchive, 0o444)
      await runPendingStorageMigration()
      expect(JSON.parse(await readFile(join(state.active, settings), "utf8")).workspacePath).toBe(
        join(state.active, workspace)
      )
      for (const name of [gitObject, settings, backup, archive(state.active)])
        await expect(appendFile(join(state.active, name), "x")).rejects.toMatchObject({
          code: "EPERM"
        })
      await releasePreviousStorage()
      for (const name of [gitObject, settings, backup, archive(state.source)])
        await expect(appendFile(join(state.source, name), "x")).rejects.toMatchObject({
          code: "EPERM"
        })
    },
    60_000
  )

  it.runIf(process.platform === "win32")(
    "catches a target-only NTFS ReadOnly change during publication and cancels a protected payload",
    async () => {
      const write = filesystem.writeJsonAtomic
      const protectedName = "private-note.txt"
      await chmod(join(state.source, protectedName), 0o444)
      await prepareStorageMigration(parent)
      let stage = ""
      const watch = vi.spyOn(filesystem, "writeJsonAtomic").mockImplementation(async (p, value) => {
        await write(p, value)
        const journal = value as { phase?: string; id: string }
        if (!stage && journal.phase === "committing") {
          stage = join(parent, ".cmb-migration-" + journal.id)
          await chmod(join(stage, "payload", "logs", "main.log"), 0o444)
        }
      })
      try {
        await expect(runPendingStorageMigration()).rejects.toThrow("只读属性")
        await expect(runPendingStorageMigration()).rejects.toThrow("只读属性")
        await chmod(join(parent, "CmbCoworkAgentData", "logs", "main.log"), 0o600)
        await chmod(join(state.source, "logs", "main.log"), 0o444)
        await expect(runPendingStorageMigration()).rejects.toThrow("只读属性")
        expect(state.active).toBe(state.source)
        await cancelStorageMigration()
        expect(await filesystem.exists(stage)).toBe(false)
        expect(await filesystem.exists(join(parent, "CmbCoworkAgentData"))).toBe(false)
        await expect(appendFile(join(state.source, protectedName), "x")).rejects.toMatchObject({
          code: "EPERM"
        })
      } finally {
        watch.mockRestore()
      }
    },
    60_000
  )

  it.runIf(process.platform === "win32")(
    "recovers an older published manifest and retains a target-only NTFS ReadOnly difference",
    async () => {
      const move = await prepareStorageMigration(parent)
      state.flushHook = async () => {
        throw new Error("interrupted after switch")
      }
      await expect(runPendingStorageMigration()).rejects.toThrow("interrupted after switch")
      state.flushHook = undefined
      expect(state.active).toBe(move.target)
      const journal = JSON.parse(await readFile(join(state.control, "migration.json"), "utf8"))
      const receipt = join(state.control, "migration-" + journal.id + ".manifest.json")
      const legacy = JSON.parse(await readFile(receipt, "utf8"))
      delete legacy.targetReadOnly
      await writeFile(receipt, JSON.stringify(legacy))
      await runPendingStorageMigration()
      const log = join("logs", "main.log")
      await chmod(join(state.active, log), 0o444)
      expect((await releasePreviousStorage()).unverifiedTargetFiles).toBeGreaterThan(0)
      expect(await readFile(join(state.source, log), "utf8")).toBe("old log")
      await chmod(join(state.active, log), 0o600)
      await releasePreviousStorage()
      expect(await filesystem.exists(join(state.source, log))).toBe(false)
    },
    60_000
  )

  it.runIf(process.platform === "win32")(
    "pauses publication and commit-stage recovery for NTFS streams added after validation",
    async () => {
      const note = join(state.source, "private-note.txt")
      const write = filesystem.writeJsonAtomic
      const stream = note + ":Zone.Identifier"
      await prepareStorageMigration(parent)
      let injected = false
      const publishing = vi.spyOn(filesystem, "writeJsonAtomic").mockImplementation(async (p, v) => {
        await write(p, v)
        if (!injected && (v as { phase?: string }).phase === "committing") {
          injected = true
          await writeFile(stream, "[ZoneTransfer]\r\nZoneId=3")
        }
      })
      try {
        await expect(runPendingStorageMigration()).rejects.toThrow("NTFS 命名数据流")
        expect(state.active).toBe(state.source)
        await expect(runPendingStorageMigration()).rejects.toThrow("NTFS 命名数据流")
        expect(await readFile(stream, "utf8")).toContain("ZoneId=3")
      } finally {
        publishing.mockRestore()
      }
    },
    60_000
  )

  it.runIf(process.platform === "win32")(
    "retains NTFS streams when releasing old unversioned file receipts",
    async () => {
      await prepareStorageMigration(parent)
      await runPendingStorageMigration()
      const sourceFiles = ["cmbcoworkagent.sqlite", join("logs", "main.log")]
      const [copy] = await getReleasableStorageCopies()
      const receipt = join(state.control, "migration-" + copy.id + ".manifest.json")
      const previous = JSON.parse(await readFile(receipt, "utf8"))
      for (const name of sourceFiles) {
        await writeFile(join(state.source, name) + ":metadata", "original stream")
        // Older builds recorded the ordinary stream only, even when an ADS already existed.
        const index = previous.tree.files.findIndex((file: { name: string }) => file.name === name)
        previous.tree.files[index] = await filesystem.hashStableFile(state.source, name)
      }
      await writeFile(receipt, JSON.stringify(previous))
      expect((await releasePreviousStorage()).removedFiles).toBe(0)
      for (const name of sourceFiles)
        expect(await readFile(join(state.source, name) + ":metadata", "utf8")).toBe(
          "original stream"
        )
    },
    60_000
  )

  it("preserves an unelected backup with a readable schema and a damaged data page", async () => {
    const main = "cmbcoworkagent.sqlite"
    const backup = join(state.source, main + ".bak")
    await copyFile(join(state.source, main), backup)
    const db = new DatabaseSync(backup)
    let page: number
    let size: number
    try {
      db.exec("CREATE TABLE historical(id INTEGER PRIMARY KEY, data BLOB)")
      db.exec("INSERT INTO historical VALUES (1, zeroblob(2000))")
      page = Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='historical'").get()?.rootpage)
      size = Number(db.prepare("PRAGMA page_size").get()?.page_size)
    } finally {
      db.close()
    }
    const damaged = await readFile(backup)
    // Damage only the historical table's B-tree. SQLite can still read threads and the schema.
    damaged[(page - 1) * size] = 0
    await writeFile(backup, damaged)
    const shallow = new DatabaseSync(backup, { readOnly: true })
    try {
      expect(shallow.prepare("SELECT thread_id FROM threads").get()?.thread_id).toBe("old-1")
      expect(() => shallow.prepare("SELECT * FROM historical").all()).toThrow()
    } finally {
      shallow.close()
    }
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    expect(await readFile(join(state.active, main + ".bak"))).toEqual(damaged)
    const active = new DatabaseSync(join(state.active, main), { readOnly: true })
    try {
      expect(active.prepare("SELECT thread_id FROM threads").get()?.thread_id).toBe("old-1")
    } finally {
      active.close()
    }
  }, 60_000)

  it("verifies relocated Git archives on crash recovery and through two release generations", async () => {
    const { gitHookRepoKey } = await import("../services/git-hook-context")
    const checkout = join("project-workspaces", "retired")
    const archive = join("processed", "1712345678000-123-a1b2c3d4")
    const bucket = (root: string) =>
      join(root, "git-hooks", "events", gitHookRepoKey(join(root, checkout)))
    const sourceBucket = bucket(state.source)
    const metadata = JSON.stringify({ gitRoot: join(state.source, checkout) })
    // This unregistered checkout has already been removed. Its terminal record
    // proves the hash even on the second migration while keeping its original label.
    await mkdir(join(sourceBucket, archive, "files"), { recursive: true })
    await writeFile(join(sourceBucket, archive, "meta.json"), metadata)
    await writeFile(join(sourceBucket, archive, "files", "0000.blob"), "original")
    await writeFile(join(sourceBucket, "processed-commits.json"), JSON.stringify(["a".repeat(40)]))
    await prepareStorageMigration(parent)
    state.flushHook = async () => {
      throw new Error("interrupted after switch")
    }
    await expect(runPendingStorageMigration()).rejects.toThrow("interrupted after switch")
    state.flushHook = undefined
    const publishedBlob = join(bucket(state.active), archive, "files", "0000.blob")
    await writeFile(publishedBlob, "tampered")
    await expect(runPendingStorageMigration()).rejects.toThrow("Git 历史缺失或改变")
    await writeFile(publishedBlob, "original")
    await runPendingStorageMigration()
    const [first] = await getReleasableStorageCopies()
    const final = join(temp, "last")
    await mkdir(final)
    await prepareStorageMigration(final)
    await runPendingStorageMigration()
    expect(await readFile(join(bucket(state.active), archive, "meta.json"), "utf8")).toBe(metadata)
    expect(await readFile(join(bucket(state.active), archive, "files", "0000.blob"), "utf8")).toBe(
      "original"
    )
    expect(
      JSON.parse(await readFile(join(bucket(state.active), "processed-commits.json"), "utf8"))
    ).toEqual(["a".repeat(40)])
    await releasePreviousStorage(first.id)
    await expect(readFile(join(sourceBucket, archive, "meta.json"))).rejects.toMatchObject({
      code: "ENOENT"
    })
    await expect(readFile(join(sourceBucket, archive, "files", "0000.blob"))).rejects.toMatchObject(
      { code: "ENOENT" }
    )
  }, 120000)
  it("reserves control-volume space for both manifests before payload copying", async () => {
    const reserve = filesystem.reserveSpace
    const test = vi.spyOn(filesystem, "reserveSpace").mockImplementation(async (path, bytes) => {
      if (path === state.control) throw new Error("控制目录空间不足")
      return reserve(path, bytes)
    })
    try {
      const tree = await filesystem.scanStorageTree(state.source)
      const small = controlReceiptBytes(tree)
      tree.files[0].name += "长路径".repeat(100)
      expect(controlReceiptBytes(tree)).toBeGreaterThan(small)
      await prepareStorageMigration(parent)
      await expect(runPendingStorageMigration()).rejects.toThrow("控制目录空间不足")
      expect(test).toHaveBeenCalledWith(state.control, small, "保存迁移凭据的系统盘")
      expect(state.active).toBe(state.source)
      expect(await readFile(join(state.source, "logs", "main.log"), "utf8")).toBe("old log")
    } finally {
      test.mockRestore()
    }
  }, 30000)

  it("reports incompatible records before scanning the source tree or staging any files", async () => {
    const path = join(state.source, "cmbcoworkagent.sqlite")
    const db = new DatabaseSync(path)
    try {
      db.prepare("UPDATE threads SET metadata=?").run(JSON.stringify({ optionOne: state.source }))
      db.prepare("INSERT INTO threads VALUES(?,?)").run(
        "other",
        JSON.stringify({ optionTwo: state.source })
      )
    } finally {
      db.close()
    }
    const scan = vi.spyOn(filesystem, "scanStorageTree")
    try {
      await prepareStorageMigration(parent)
      await expect(runPendingStorageMigration()).rejects.toThrow("optionOne、optionTwo")
      expect(scan).not.toHaveBeenCalled()
    } finally {
      scan.mockRestore()
    }
    const [stage] = await readdir(parent)
    expect(await readdir(join(parent, stage))).toEqual([])
    expect(getStorageMigrationStatus().phase).toBe("prepared")
    expect(state.active).toBe(state.source)
  }, 60_000)

  it("reuses verified files without reserving the whole dataset again on a validation retry", async () => {
    const attachment = join("attachments", "old.bin")
    await mkdir(join(state.source, "attachments"))
    await writeFile(join(state.source, attachment), Buffer.alloc(4 * 1024 * 1024, 65))
    await prepareStorageMigration(parent)
    await expect(
      runPendingStorageMigration(undefined, (message) => {
        if (message.startsWith("正在验证数据库")) throw new Error("interrupted validation")
      })
    ).rejects.toThrow("interrupted validation")
    const stage = (await readdir(parent)).find((name) => name.startsWith(".cmb-migration-"))!
    const staged = join(parent, stage, "payload")
    const attachmentId = (await stat(join(staged, attachment), { bigint: true })).ino
    // Reproduce a validation failure after a bucket rename and before commit. These
    // extra target files must not survive even if a later source edit changes the receipt.
    await rename(join(staged, "logs"), join(staged, "renamed-logs"))
    await writeFile(join(staged, "converted.json"), "{}")
    await writeFile(join(state.source, "logs", "main.log"), "new log")
    const reserve = filesystem.reserveSpace
    const check = vi
      .spyOn(filesystem, "reserveSpace")
      .mockImplementation(async (path, bytes, label) => {
        if (path === join(parent, stage)) {
          throw new Error("must not reserve a second copy of the attachment")
        }
        return reserve(path, bytes, label)
      })
    try {
      const progress = vi.fn()
      await runPendingStorageMigration(undefined, progress)
      expect(progress.mock.calls.some(([message]) => /已复制 1 个，已复用 [1-9]/.test(message))).toBe(true)
      expect((await stat(join(state.active, attachment), { bigint: true })).ino).toBe(attachmentId)
      expect(await readFile(join(state.active, "logs", "main.log"), "utf8")).toBe("new log")
      expect(await filesystem.exists(join(state.active, "renamed-logs"))).toBe(false)
      expect(await filesystem.exists(join(state.active, "converted.json"))).toBe(false)
      expect(state.active).not.toBe(state.source)
    } finally {
      check.mockRestore()
    }
  }, 60000)

  it("recovers a pending validation of LLM file history from the original database", async () => {
    const workspace = join("bots", "workspaces", "history")
    const dbName = "cmbcoworkagent.sqlite"
    const snapshot = { exists: true, content: "Saved from " + state.source, ts: "2025-01-02" }
    const metadataAt = (root: string) => {
      const path = join(root, workspace, "edited.ts")
      return {
        workspacePath: join(root, workspace),
        llmModifiedFiles: [path],
        llmFileHistory: { [path]: [snapshot] },
        llmRecentlyRevertedFiles: [path]
      }
    }
    await mkdir(join(state.source, workspace), { recursive: true })
    await writeFile(join(state.source, workspace, "edited.ts"), "current contents")
    const original = new DatabaseSync(join(state.source, dbName))
    try {
      original.prepare("UPDATE threads SET metadata=? WHERE thread_id='old-1'")
        .run(JSON.stringify(metadataAt(state.source)))
    } finally {
      original.close()
    }
    const originalBytes = await readFile(join(state.source, dbName))
    const { target } = await prepareStorageMigration(parent)
    const legacyError = "会话元数据含尚未识别的托管路径字段：llmModifiedFiles"
    await expect(
      runPendingStorageMigration(undefined, (message) => {
        if (message.startsWith("正在验证数据库")) throw new Error(legacyError)
      })
    ).rejects.toThrow(legacyError)
    expect(getStorageMigrationStatus()).toMatchObject({ phase: "validating", error: legacyError })
    expect(state.active).toBe(state.source)

    // A validator may have changed the staged database before failing on a later row.
    const stage = (await readdir(parent)).find((name) => name.startsWith(".cmb-migration-"))!
    const partial = new DatabaseSync(join(parent, stage, "payload", dbName))
    try {
      partial.prepare("UPDATE threads SET metadata='{}' WHERE thread_id='old-1'").run()
    } finally {
      partial.close()
    }
    const retryProgress = vi.fn()
    await runPendingStorageMigration(undefined, retryProgress)
    expect(retryProgress).toHaveBeenCalledWith(
      "正在核对上次的暂存副本，内容一致的文件将直接复用"
    )
    expect(getStorageMigrationStatus().phase).toBe("completed")
    expect(state.active).toBe(target)
    const restored = new DatabaseSync(join(state.active, dbName), { readOnly: true })
    try {
      const row = restored.prepare("SELECT metadata FROM threads WHERE thread_id='old-1'").get()
      expect(JSON.parse(String(row?.metadata))).toEqual(metadataAt(state.active))
    } finally {
      restored.close()
    }
    expect(await readFile(join(state.source, dbName))).toEqual(originalBytes)
  }, 60_000)

  it("keeps the original active after a disconnected or replaced validation stage", async () => {
    await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration(undefined, (message) => {
      if (message.startsWith("正在验证数据库")) throw new Error("interrupted validation")
    })).rejects.toThrow("interrupted validation")
    const stage = (await readdir(parent))[0]
    const disconnected = join(temp, "offline")
    await rename(parent, disconnected)
    await expect(runPendingStorageMigration()).rejects.toThrow()
    await mkdir(join(parent, stage, "payload"), { recursive: true })
    const replacement = join(parent, stage, "payload", "other-dataset")
    await writeFile(replacement, "keep")
    await expect(runPendingStorageMigration()).rejects.toThrow("目标卷或迁移暂存目录发生变化")
    expect(await readFile(replacement, "utf8")).toBe("keep")
    expect(state.active).toBe(state.source)
    await rename(parent, join(temp, "replacement"))
    await rename(disconnected, parent)
    await runPendingStorageMigration()
    expect(getStorageMigrationStatus().phase).toBe("completed")
  }, 60_000)

  it("rejects externally linked staged bytes before touching their timestamps or contents", async () => {
    await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration(undefined, (message) => {
      if (message.startsWith("正在验证数据库")) throw new Error("interrupted validation")
    })).rejects.toThrow("interrupted validation")
    const staged = join(parent, (await readdir(parent))[0], "payload")
    const external = join(temp, "keep.txt")
    await writeFile(external, "user content")
    const candidate = join(staged, "private-note.txt")
    await rm(candidate)
    await link(external, candidate)
    const before = await stat(external, { bigint: true })
    await expect(runPendingStorageMigration()).rejects.toThrow("非独立普通文件")
    expect(state.active).toBe(state.source)
    expect((await stat(external, { bigint: true })).mtimeNs).toBe(before.mtimeNs)
    expect(await readFile(external, "utf8")).toBe("user content")
  }, 60_000)

  it.runIf(process.platform === "win32")(
    "restores read-only files across a late validation retry and rejects staged alternate streams",
    async () => {
      const original = join(state.source, "private-note.txt")
      await chmod(original, 0o444)
      try {
        await prepareStorageMigration(parent)
        await expect(runPendingStorageMigration(undefined, (message) => {
          if (message.startsWith("正在列出转换后的目标文件")) throw new Error("late interruption")
        })).rejects.toThrow("late interruption")
        const payload = join(parent, (await readdir(parent))[0], "payload")
        const note = join(payload, "private-note.txt")
        const before = await stat(note, { bigint: true })
        expect(before.mode & 0o200n).toBe(0n)
        const stream = join(payload, "logs", "main.log") + ":test-stream"
        await writeFile(stream, "extra stream")
        await expect(runPendingStorageMigration()).rejects.toThrow("NTFS 命名数据流")
        expect(state.active).toBe(state.source)
        await rm(stream)
        await runPendingStorageMigration()
        const after = await stat(join(state.active, "private-note.txt"), { bigint: true })
        expect(after.ino).toBe(before.ino)
        expect(after.mode & 0o200n).toBe(0n)
      } finally {
        await chmod(original, 0o600)
      }
    }, 60_000
  )

  it("can withdraw after the staging directory is created but its identity has not been saved", async () => {
    await prepareStorageMigration(parent)
    const stage = join(parent, (await readdir(parent))[0])
    const payload = join(stage, "payload")
    await mkdir(payload)
    const unexpected = join(payload, "preserve.txt")
    await writeFile(unexpected, "untouched")
    await expect(cancelStorageMigration()).rejects.toThrow()
    expect(await readFile(unexpected, "utf8")).toBe("untouched")
    await rm(unexpected)
    await runPendingStorageMigration()
    expect(getStorageMigrationStatus().phase).toBe("cancelled")
    expect(state.active).toBe(state.source)
    expect(await readdir(parent)).toEqual([])
  }, 30000)

  it("keeps an external edit made after validation on the authoritative source", async () => {
    const name = "private-note.txt"
    await prepareStorageMigration(parent)
    await expect(
      runPendingStorageMigration(undefined, (message) => {
        if (message.startsWith("正在提交")) writeFileSync(join(state.source, name), "latest draft")
      })
    ).rejects.toThrow("发布前源数据")
    expect(state.active).toBe(state.source)
    await expect(runPendingStorageMigration()).rejects.toThrow("发布前源数据")
    await cancelStorageMigration()
    expect(await readFile(join(state.source, name), "utf8")).toBe("latest draft")
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    expect(await readFile(join(state.active, name), "utf8")).toBe("latest draft")
  }, 60000)

  it("rejects a source edit after the final hash while Git replay is being verified", async () => {
    await prepareStorageMigration(parent)
    const original = filesystem.scanStorageTree
    const scan = vi.spyOn(filesystem, "scanStorageTree").mockImplementation(async (...args) => {
      const tree = await original(...args)
      if (args[0] === state.source && getStorageMigrationStatus().phase === "committing")
        await writeFile(join(state.source, "private-note.txt"), "edit during publication")
      return tree
    })
    try {
      await expect(runPendingStorageMigration()).rejects.toThrow("发布前源数据")
      expect(state.active).toBe(state.source)
    } finally {
      scan.mockRestore()
    }
    await cancelStorageMigration()
    expect(await readFile(join(state.source, "private-note.txt"), "utf8")).toBe("edit during publication")
  }, 60000)

  it.each(["before target verification", "after target verification"])(
    "refuses to publish a target missing a historical image %s",
    async (when) => {
      const image = join("chat-images", "saved.webp")
      await mkdir(join(state.source, "chat-images"))
      await writeFile(join(state.source, image), "saved image")
      const move = await prepareStorageMigration(parent)
      const target = move.target!
      const original = filesystem.scanStorageTree
      const scan = vi.spyOn(filesystem, "scanStorageTree").mockImplementation(async (...args) => {
        const tree = await original(...args)
        const trigger = when === "before target verification" ? state.source : target
        if (args[0] === trigger && getStorageMigrationStatus().phase === "committing")
          await rm(join(target, image), { force: true })
        return tree
      })
      try {
        await expect(runPendingStorageMigration()).rejects.toThrow("目标数据")
        expect(state.active).toBe(state.source)
      } finally {
        scan.mockRestore()
      }
      await cancelStorageMigration()
      expect(await readFile(join(state.source, image), "utf8")).toBe("saved image")
    }, 60000
  )

  it("resumes interrupted cancellation without publishing or stranding the selected target", async () => {
    await prepareStorageMigration(parent)
    await expect(
      runPendingStorageMigration(undefined, (message) => {
        if (message.startsWith("正在提交")) throw new Error("interrupted publication")
      })
    ).rejects.toThrow("interrupted publication")
    const stage = join(
      parent,
      (await readdir(parent)).find((name) => name.startsWith(".cmb-migration-"))!
    )
    const target = join(parent, "CmbCoworkAgentData")
    await rename(join(stage, "payload"), target)
    const manifest = (await readdir(state.control)).find((name) => name.endsWith(".manifest.json"))!
    expect(manifest).toBeTruthy()
    const abandoned = join(state.control, manifest + "." + randomUUID() + ".tmp")
    const unrelated = join(state.control, manifest + ".personal.tmp")
    await writeFile(abandoned, "partial manifest")
    await writeFile(unrelated, "user file")
    const unexpected = join(stage, "unrecognized-file")
    await writeFile(unexpected, "preserve unknown input")
    await expect(cancelStorageMigration()).rejects.toThrow()
    expect(getStorageMigrationStatus().phase).toBe("cancelling")
    expect(await readFile(unexpected, "utf8")).toBe("preserve unknown input")
    expect(state.active).toBe(state.source)
    await rm(unexpected)
    await runPendingStorageMigration()
    expect(getStorageMigrationStatus().phase).toBe("cancelled")
    expect(await filesystem.exists(join(state.control, manifest))).toBe(false)
    expect(await filesystem.exists(abandoned)).toBe(false)
    expect(await readFile(unrelated, "utf8")).toBe("user file")
    const [retained] = await readdir(parent)
    expect(getStorageMigrationStatus().warning).toContain(join(parent, retained))
    expect(await readFile(join(parent, retained, "private-note.txt"), "utf8")).toBe("user content")
    await prepareStorageMigration(parent)
    expect(getStorageMigrationStatus().phase).toBe("prepared")
  }, 60000)

  it("retains the published tree with target-only changes when withdrawing a whole move", async () => {
    const { target } = await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration(undefined, (message) => {
      if (message.startsWith("正在复查源文件")) {
        writeFileSync(join(target!, "private-note.txt"), "later target draft")
        writeFileSync(join(target!, "added.txt"), "only on the target")
      }
    })).rejects.toThrow("目标数据")
    expect(state.active).toBe(state.source)
    const status = await cancelStorageMigration()
    expect(status.phase).toBe("cancelled")
    const [retained] = await readdir(parent)
    expect(status.warning).toContain(join(parent, retained))
    expect(await readFile(join(parent, retained, "private-note.txt"), "utf8")).toBe("later target draft")
    expect(await readFile(join(parent, retained, "added.txt"), "utf8")).toBe("only on the target")
    expect(await readFile(join(state.source, "private-note.txt"), "utf8")).toBe("user content")
  }, 60_000)

  it("retains the readable published database if the source was truncated before withdrawal", async () => {
    const { target } = await prepareStorageMigration(parent)
    const name = "cmbcoworkagent.sqlite"
    await expect(
      runPendingStorageMigration(undefined, (message) => {
        if (message.startsWith("正在复查源文件")) writeFileSync(join(state.source, name), "")
      })
    ).rejects.toThrow("源数据")
    const status = await cancelStorageMigration()
    expect(status.phase).toBe("cancelled")
    const [retained] = await readdir(parent)
    expect(status.warning).toContain(join(parent, retained))
    expect(await filesystem.exists(target!)).toBe(false)
    expect(await readFile(join(state.source, name))).toHaveLength(0)
    const db = openSqliteFile(join(parent, retained, name), { readOnly: true })
    try {
      expect(db.prepare("SELECT thread_id FROM threads").get()?.thread_id).toBe("old-1")
    } finally {
      db.close()
    }
  }, 60_000)

  it.each(["empty", "replaced"])(
    "reports the original target when the user archives it and its path is %s",
    async (pathState) => {
      const { target } = await prepareStorageMigration(parent)
      await expect(
        runPendingStorageMigration(undefined, (message) => {
          if (message.startsWith("正在复查源文件")) throw new Error("pause after publication")
        })
      ).rejects.toThrow("pause after publication")
      const archived = join(parent, "archived")
      await rename(target!, archived)
      if (pathState === "replaced") await writeFile(target!, "replacement")
      const status = await cancelStorageMigration()
      expect(status.phase).toBe("cancelled")
      expect(status.warning).toContain("无法核实副本当前位置")
      expect(status.warning).toContain(target)
      await runPendingStorageMigration()
      if (pathState === "replaced") expect(await readFile(target!, "utf8")).toBe("replacement")
      else expect(await filesystem.exists(target!)).toBe(false)
      expect(await readFile(join(archived, "private-note.txt"), "utf8")).toBe("user content")
      expect(state.active).toBe(state.source)
    },
    60_000
  )

  it("withdraws to the source while a replacement volume occupies the original path", async () => {
    const { target } = await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration(undefined, (message) => {
      if (message.startsWith("正在复查源文件")) throw new Error("pause after publication")
    })).rejects.toThrow("pause after publication")
    const offline = join(temp, "unplugged")
    await rename(parent, offline)
    await mkdir(parent)
    const stage = (await readdir(offline)).find((name) => name.startsWith(".cmb-migration-"))!
    const foreignPayload = join(parent, stage, "payload")
    await mkdir(foreignPayload, { recursive: true })
    await writeFile(join(foreignPayload, "note.txt"), "replacement staging")
    await writeFile(target!, "replacement volume")
    const status = await cancelStorageMigration()
    expect(status.phase).toBe("cancelled")
    expect(status.warning).toContain("无法核实副本当前位置")
    expect(status.warning).toContain(target)
    expect(await readFile(target!, "utf8")).toBe("replacement volume")
    expect(await readFile(join(foreignPayload, "note.txt"), "utf8")).toBe("replacement staging")
    expect(await readFile(join(offline, basename(target!), "private-note.txt"), "utf8")).toBe("user content")
    expect(state.active).toBe(state.source)
  }, 60_000)

  it.each([
    ["正在复制文件", false],
    ["正在提交已校验", true]
  ] as const)(
    "reports private staging on an offline volume after %s",
    async (stopAt, mayBePublic) => {
      const { target } = await prepareStorageMigration(parent)
      await expect(
        runPendingStorageMigration(undefined, (message, fraction) => {
          if (message.startsWith(stopAt) && (fraction === undefined || fraction === 1))
            throw new Error("before publication")
        })
      ).rejects.toThrow("before publication")
      const [stage] = await readdir(parent)
      const offline = join(temp, "offline")
      await rename(parent, offline)
      await mkdir(parent)
      const status = await cancelStorageMigration()
      expect(status.phase).toBe("cancelled")
      expect(status.warning).toContain(join(parent, stage, "payload"))
      expect(status.warning!.includes(target!)).toBe(mayBePublic)
      expect(await readdir(parent)).toEqual([])
      expect(await readFile(join(offline, stage, "payload", "private-note.txt"), "utf8")).toBe(
        "user content"
      )
      expect(state.active).toBe(state.source)
    },
    60_000
  )

  it("withdraws without probing staging when the target volume is locked", async () => {
    const { target } = await prepareStorageMigration(parent)
    await expect(
      runPendingStorageMigration(undefined, (message) => {
        if (message.startsWith("正在复查源文件")) throw new Error("pause after publication")
      })
    ).rejects.toThrow("pause after publication")
    const identify = filesystem.directoryIdentity
    const probe = vi.spyOn(filesystem, "exists")
    const locked = vi.spyOn(filesystem, "directoryIdentity").mockImplementation(async (path) => {
      if (path === parent) throw Object.assign(new Error("volume is locked"), { code: "EACCES" })
      return identify(path)
    })
    try {
      const status = await cancelStorageMigration()
      expect(status.phase).toBe("cancelled")
      expect(status.warning).toContain("无法核实副本当前位置")
      expect(status.warning).toContain(target)
      expect(
        probe.mock.calls.some(([path]) => path.startsWith(join(parent, ".cmb-migration-")))
      ).toBe(false)
      expect(await readFile(join(target!, "private-note.txt"), "utf8")).toBe("user content")
      expect(state.active).toBe(state.source)
    } finally {
      locked.mockRestore()
      probe.mockRestore()
    }
  }, 60_000)

  it("reports the published copy even if its empty staging directory was removed", async () => {
    await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration(undefined, (message) => {
      if (message.startsWith("正在复查源文件")) throw new Error("pause after publication")
    })).rejects.toThrow("pause after publication")
    const journal = JSON.parse(await readFile(join(state.control, "migration.json"), "utf8"))
    await rm(join(parent, ".cmb-migration-" + journal.id), { recursive: true })
    const status = await cancelStorageMigration()
    const [retained] = await readdir(parent)
    expect(status.phase).toBe("cancelled")
    expect(status.warning).toContain("已保留当时发布的目标副本")
    expect(status.warning).toContain(join(parent, retained))
    expect(await readFile(join(parent, retained, "private-note.txt"), "utf8")).toBe("user content")
  }, 60_000)

  it("retains a published copy when the source manifest is unavailable at withdrawal", async () => {
    await prepareStorageMigration(parent)
    await expect(
      runPendingStorageMigration(undefined, (message) => {
        if (message.startsWith("正在复查源文件")) throw new Error("pause after publication")
      })
    ).rejects.toThrow("pause after publication")
    const manifest = (await readdir(state.control)).find((name) => name.endsWith(".manifest.json"))!
    await rm(join(state.control, manifest))
    const status = await cancelStorageMigration()
    expect(status.phase).toBe("cancelled")
    const [retained] = await readdir(parent)
    expect(status.warning).toContain(join(parent, retained))
    expect(await readFile(join(parent, retained, "private-note.txt"), "utf8")).toBe("user content")
  }, 60_000)

  it("preserves writes through an open file handle after withdrawing the published tree", async () => {
    const { target } = await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration(undefined, (message) => {
      if (message.startsWith("正在复查源文件")) throw new Error("pause after publication")
    })).rejects.toThrow("pause after publication")
    const file = await open(join(target!, "private-note.txt"), "a")
    try {
      const status = await cancelStorageMigration()
      expect(status.phase).toBe("cancelled")
      const [retained] = await readdir(parent)
      expect(status.warning).toContain(join(parent, retained))
      await file.writeFile(" and late edit")
      expect(await readFile(join(parent, retained, "private-note.txt"), "utf8")).toBe(
        "user content and late edit"
      )
    } finally {
      await file.close()
    }
  }, 60_000)

  it("clears the validated private payload if cancellation starts before publication", async () => {
    await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration(undefined, (message) => {
      if (message.startsWith("正在提交已校验")) throw new Error("pause before publication")
    })).rejects.toThrow("pause before publication")
    const status = await cancelStorageMigration()
    expect(status.phase).toBe("cancelled")
    expect(status.warning).toBeUndefined()
    expect(await readdir(parent)).toEqual([])
  }, 60_000)

  it("retains a published tree moved back into staging by an older cancellation", async () => {
    const { target } = await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration(undefined, (message) => {
      if (message.startsWith("正在复查源文件")) throw new Error("pause after publication")
    })).rejects.toThrow("pause after publication")
    const path = join(state.control, "migration.json")
    const journal = JSON.parse(await readFile(path, "utf8"))
    journal.phase = "cancelling"
    await writeFile(path, JSON.stringify(journal))
    const stage = join(parent, ".cmb-migration-" + journal.id)
    await rename(target!, join(stage, "payload"))
    const status = await cancelStorageMigration()
    expect(status.phase).toBe("cancelled")
    const [retained] = await readdir(parent)
    expect(status.warning).toContain(join(parent, retained))
    expect(await readFile(join(parent, retained, "private-note.txt"), "utf8")).toBe("user content")
  }, 60_000)

  it("retains a replacement empty directory at the published target", async () => {
    await mkdir(join(state.source, "empty"))
    const { target } = await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration(undefined, (message) => {
      if (message.startsWith("正在复查源文件")) throw new Error("pause after publication")
    })).rejects.toThrow("pause after publication")
    const dir = join(target!, "empty")
    await rename(dir, join(temp, "original-empty"))
    await mkdir(dir)
    const replacement = await filesystem.directoryIdentity(dir)
    const status = await cancelStorageMigration()
    const [retained] = await readdir(parent)
    expect(status.warning).toContain(join(parent, retained))
    expect(await filesystem.directoryIdentity(join(parent, retained, "empty"))).toBe(replacement)
  }, 60_000)

  it("retains the last checkpoint, attachment and changed database when their target proofs disappear", async () => {
    const shard = join("threads", "old-1.sqlite")
    await mkdir(join(state.source, "threads"))
    const checkpoint = new DatabaseSync(join(state.source, shard))
    checkpoint.exec(
      "CREATE TABLE checkpoints(value TEXT); INSERT INTO checkpoints VALUES('history')"
    )
    checkpoint.close()
    const attachment = join(
      "bots",
      "workspaces",
      "test",
      ".bot-deliveries",
      createHash("sha256").update("report").digest("hex"),
      "report.txt"
    )
    await mkdir(dirname(join(state.source, attachment)), { recursive: true })
    await writeFile(join(state.source, attachment), "report")
    const original = new DatabaseSync(join(state.source, "cmbcoworkagent.sqlite"))
    original.prepare("INSERT INTO threads VALUES(?,?)").run("first-to-delete", "{}")
    original.close()
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    await rm(join(state.active, shard))
    const migration = (await getReleasableStorageCopies())[0].id
    const token = createHash("sha256").update(shard).digest("hex").slice(0, 24)
    await rename(
      join(state.source, shard),
      join(state.source, dirname(shard), ".cmb-release-" + migration + "-" + token)
    )
    await rm(join(state.active, attachment))
    const db = new DatabaseSync(join(state.active, "cmbcoworkagent.sqlite"))
    db.prepare("INSERT INTO threads VALUES(?,?)").run("new", "{}")
    db.prepare("DELETE FROM threads WHERE thread_id='first-to-delete'").run()
    db.close()
    const result = await releasePreviousStorage()
    expect(result.removedFiles).toBe(1)
    expect(result.unverifiedTargetFiles).toBe(3)
    expect(await readFile(join(state.source, attachment), "utf8")).toBe("report")
    expect(await filesystem.exists(join(state.source, shard))).toBe(true)
    expect(await filesystem.exists(join(state.source, "cmbcoworkagent.sqlite"))).toBe(true)
  }, 30000)

  it("preserves the complete retired database after a late writer commits to its WAL and dies", async () => {
    const shards = join(state.source, "threads")
    await mkdir(shards)
    const path = join(shards, "late.sqlite")
    const db = new DatabaseSync(path)
    try {
      db.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE checkpoints(id INTEGER); INSERT INTO checkpoints VALUES(1)"
      )
    } finally {
      db.close()
    }
    const mainBytes = await readFile(path)
    const backup = join(shards, "backup.sqlite")
    const journal = join(shards, "rollback.sqlite")
    const nested = join(shards, "private.sqlite.bak", "unmanaged.sqlite")
    await mkdir(dirname(nested))
    await copyFile(path, nested)
    await copyFile(path, backup)
    await copyFile(path, journal)
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    const writer = spawn(
      process.execPath,
      [
        "--no-warnings",
        "-e",
        [
          "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1])",
          "db.exec('PRAGMA wal_autocheckpoint=0; INSERT INTO checkpoints VALUES(2)')",
          "process.stdout.write('committed')",
          "setInterval(() => {}, 1000)"
        ].join(";"),
        path
      ],
      { windowsHide: true }
    )
    const finished = once(writer, "exit")
    try {
      const data = await Promise.race([
        once(writer.stdout, "data"),
        finished.then(() => {
          throw new Error("SQLite writer exited before its commit")
        })
      ])
      expect(data[0].toString()).toBe("committed")
    } finally {
      writer.kill("SIGKILL")
      await finished
    }
    expect(await readFile(path)).toEqual(mainBytes)
    expect((await stat(path + "-wal")).size).toBeGreaterThan(0)
    await copyFile(backup, backup + ".bak")
    await writeFile(journal + "-journal", "new rollback journal")
    await releasePreviousStorage()
    await releasePreviousStorage()
    const recovered = new DatabaseSync(path, { readOnly: true })
    try {
      expect(recovered.prepare("SELECT id FROM checkpoints ORDER BY id").all()).toEqual([
        { id: 1 },
        { id: 2 }
      ])
    } finally {
      recovered.close()
    }
    expect(await readFile(backup)).toEqual(mainBytes)
    expect(await readFile(backup + ".bak")).toEqual(mainBytes)
    expect(await readFile(journal)).toEqual(mainBytes)
    expect(await readFile(journal + "-journal", "utf8")).toBe("new rollback journal")
    expect(await readFile(nested)).toEqual(mainBytes)
  }, 60000)

  it("retains the whole source when an empty well-formed database replaces the verified target", async () => {
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    const path = join(state.active, "cmbcoworkagent.sqlite")
    await rm(path)
    const db = new DatabaseSync(path)
    db.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY, metadata TEXT)")
    db.close()
    await expect(releasePreviousStorage()).rejects.toThrow("活动主数据库")
    expect(await readFile(join(state.source, "logs", "main.log"), "utf8")).toBe("old log")
    expect(await filesystem.exists(join(state.source, "cmbcoworkagent.sqlite"))).toBe(true)
  }, 30000)
  it
    .runIf(process.env.CMB_STORAGE_BENCHMARK === "1")
    .each([
      { files: 1024, bytes: 32 * 1024, readOnlyFiles: 0 },
      { files: 16, bytes: 16 * 1024 * 1024, readOnlyFiles: 0 },
      ...(process.platform === "win32"
        ? [{ files: 1024, bytes: 32 * 1024, readOnlyFiles: 512 }]
        : [])
    ])(
    "measures an isolated multi-file migration ($files files of $bytes bytes, $readOnlyFiles ReadOnly)",
    async ({ files, bytes, readOnlyFiles }) => {
      const bag = join(state.source, "synthetic-content")
      await mkdir(bag)
      const buffer = Buffer.alloc(bytes, 0x2e)
      for (let index = 0; index < files; index++) {
        const path = join(bag, index + ".bin")
        await writeFile(path, buffer)
        if (index < readOnlyFiles) await chmod(path, 0o444)
      }
      const loop = monitorEventLoopDelay({ resolution: 20 })
      loop.enable()
      const begin = performance.now()
      await prepareStorageMigration(parent)
      await runPendingStorageMigration()
      const seconds = (performance.now() - begin) / 1000
      loop.disable()
      const last = await readFile(join(state.active, "synthetic-content", files - 1 + ".bin"))
      expect(last.equals(buffer)).toBe(true)
      if (readOnlyFiles) {
        for (let index = 0; index < files; index++) {
          const copy = join(state.active, "synthetic-content", index + ".bin")
          expect(((await stat(copy)).mode & 0o200) === 0).toBe(index < readOnlyFiles)
        }
      }
      console.log(
        "Storage migration synthetic benchmark",
        JSON.stringify({
          files,
          readOnlyFiles,
          payloadMiB: (bytes * files) / 1048576,
          seconds,
          payloadMiBPerSecond: (bytes * files) / 1048576 / seconds,
          sameVolume:
            (await stat(state.source, { bigint: true })).dev ===
            (await stat(state.active, { bigint: true })).dev,
          eventLoopP95Ms: loop.percentile(95) / 1e6,
          eventLoopP99Ms: loop.percentile(99) / 1e6,
          eventLoopMaxMs: loop.max / 1e6
        })
      )
    },
    300000
  )
  it("copies and verifies private and ordinary files, switches once, and releases only unchanged managed files", async () => {
    const prep = await prepareStorageMigration(parent)
    expect(prep.phase).toBe("prepared")
    expect(state.active).toBe(state.source)
    await runPendingStorageMigration()
    expect(hasPendingStorageMigration()).toBe(false)
    expect(getStorageMigrationStatus().phase).toBe("completed")
    expect(await readFile(join(state.active, "private-note.txt"), "utf8")).toBe("user content")
    const db = new DatabaseSync(join(state.active, "cmbcoworkagent.sqlite"), { readOnly: true })
    try {
      expect(db.prepare("SELECT * FROM threads").get()?.thread_id).toBe("old-1")
      expect(db.prepare("SELECT content_json FROM thread_messages").get()?.content_json).toContain(
        JSON.stringify(state.source).slice(1, -1)
      )
    } finally {
      db.close()
    }
    await writeFile(join(state.source, "logs", "main.log"), "new content")
    expect((await releasePreviousStorage()).removedFiles).toBe(1)
    expect(await readFile(join(state.source, "logs", "main.log"), "utf8")).toBe("new content")
    expect(await readFile(join(state.source, "private-note.txt"), "utf8")).toBe("user content")
    expect((await releasePreviousStorage()).removedFiles).toBe(0)
    expect(await getReleasableStorageCopies()).toEqual([])
  }, 30000)

  it("opens moved project history through the runtime reader for decomposed Unicode paths", async () => {
    const workspace = join("project-workspaces", "Re\u0301sume\u0301")
    parent = join(parent, "Cafe\u0301")
    await mkdir(parent)
    await mkdir(join(state.source, workspace), { recursive: true })
    const history = (root: string) =>
      getProjectThreadDataDirectorySync(join(root, workspace), "old-1", root)
    await mkdir(history(state.source), { recursive: true })
    await writeFile(join(history(state.source), "record"), "original")
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    expect(await readFile(join(history(state.active), "record"), "utf8")).toBe("original")
  }, 60_000)

  it("preserves an unreadable hook registry that the normal hook loader treats as empty", async () => {
    const name = "trusted-workspace-hooks.json"
    const stale = "{incomplete"
    await writeFile(join(state.source, name), stale)
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    expect(await readFile(join(state.active, name), "utf8")).toBe(stale)
  }, 60_000)

  it("recovers Harness workspaces and literal titles and requires fresh trust for copied hooks", async () => {
    const subdir = join("project-workspaces", "repo")
    const workspace = join(state.source, subdir)
    const targetWorkspace = join(parent, "CmbCoworkAgentData", subdir)
    await mkdir(workspace, { recursive: true })
    const title = "检查 " + join(state.source, "logs")
    const db = new DatabaseSync(join(state.source, "cmbcoworkagent.sqlite"))
    try {
      db.prepare("UPDATE threads SET metadata=?").run(JSON.stringify({
        title, workspacePath: workspace
      }))
    } finally { db.close() }
    const grant = { fileHashes: { "hook.json": "abcd" }, trustedAt: new Date(0).toISOString() }
    const external = join(temp, "external")
    const trustFile = "trusted-workspace-hooks.json"
    await writeFile(join(state.source, trustFile), JSON.stringify({
      [workspace]: grant, [targetWorkspace]: grant, [external]: grant
    }))
    const mapping = { deployUnitIdMapping: "m1", deployUnitId: "backend", localRepoPath: workspace }
    const feature = {
      projectId: "project", featureId: "feature", selectedDeployUnitMappings: [mapping],
      sessionWorkspace: { source: "directory", path: workspace }
    }
    for (const version of [1, 2]) {
      const suffix = version === 1 ? ".json" : ".v2.json"
      const mappings = version === 1 ? [mapping] : [{ ...mapping, repositoryPaths: [
        { pathId: "p1", localRepoPath: workspace }, { pathId: "p2", localRepoPath: external }
      ] }]
      await writeFile(join(state.source, "harness-board-features" + suffix), JSON.stringify({ version, bindings: [feature] }))
      await writeFile(join(state.source, "harness-deployUnitId-mapping" + suffix), JSON.stringify({ version, mappings }))
    }
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    const read = async (name: string) => JSON.parse(await readFile(join(state.active, name), "utf8"))
    expect(await read(trustFile)).toEqual({ [external]: grant })
    for (const suffix of [".json", ".v2.json"]) {
      const { bindings } = await read("harness-board-features" + suffix)
      expect(bindings[0].sessionWorkspace.path).toBe(targetWorkspace)
      expect(bindings[0].selectedDeployUnitMappings[0].localRepoPath).toBe(targetWorkspace)
    }
    expect((await read("harness-deployUnitId-mapping.json")).mappings[0].localRepoPath).toBe(targetWorkspace)
    expect((await read("harness-deployUnitId-mapping.v2.json")).mappings[0].repositoryPaths).toEqual([
      { pathId: "p1", localRepoPath: targetWorkspace }, { pathId: "p2", localRepoPath: external }
    ])
    const { parseFeatureV2 } = await import("../harness-board/config-v2")
    expect(parseFeatureV2(await read("harness-board-features.v2.json")).bindings[0].sessionWorkspace)
      .toEqual({ source: "directory", path: targetWorkspace })
    const moved = new DatabaseSync(join(state.active, "cmbcoworkagent.sqlite"), { readOnly: true })
    try {
      expect(JSON.parse(String(moved.prepare("SELECT metadata FROM threads").get()?.metadata)))
        .toEqual({ title, workspacePath: targetWorkspace })
    } finally { moved.close() }
  }, 60_000)

  it("retains sibling external projects with the same prefix without overlooking real root references", async () => {
    const projects = ["-projects", " projects", ".other", "_旧", "'s work"].map((suffix, index) => ({
      id: String(index), workspacePath: state.source + suffix, projectDir: "project"
    }))
    await Promise.all(projects.map(project => mkdir(project.workspacePath)))
    const name = "harness-board-projects.json"
    const writeProjects = (rows: unknown[]) =>
      writeFile(join(state.source, name), JSON.stringify({ version: 1, projects: rows }))
    for (const reference of [state.source, join(state.source, "logs"), "cd " + state.source + " && run"]) {
      await writeProjects([{ ...projects[0], unknownOperation: reference }, ...projects.slice(1)])
      await prepareStorageMigration(parent)
      await expect(runPendingStorageMigration()).rejects.toThrow("仍包含未识别")
      await cancelStorageMigration()
    }
    await writeProjects(projects)
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    expect(JSON.parse(await readFile(join(state.active, name), "utf8")).projects).toEqual(projects)
  }, 60_000)

  it("remaps a managed thread workspace and its history key while preserving incarnation", async () => {
    const ws = join(state.source, "bots", "workspaces", "b")
    await mkdir(ws, { recursive: true })
    const oldKey = sanitizeHistoryPathComponent(ws)
    await mkdir(join(state.source, "projects", oldKey, "old-1"), { recursive: true })
    await writeFile(join(state.source, "projects", oldKey, "old-1", "data"), "history")
    const db = new DatabaseSync(join(state.source, "cmbcoworkagent.sqlite"))
    db.prepare("UPDATE threads SET metadata=?").run(
      JSON.stringify({ workspacePath: ws, threadIncarnation: "abc" })
    )
    const personal = join(state.source, "personal-repository")
    await mkdir(personal)
    await writeFile(join(personal, "user-note"), "private project")
    db.prepare("INSERT INTO threads VALUES(?,?)").run(
      "personal",
      JSON.stringify({ workspacePath: personal })
    )
    db.close()
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    const newWs = join(state.active, "bots", "workspaces", "b")
    expect(
      await readFile(
        join(state.active, "projects", sanitizeHistoryPathComponent(newWs), "old-1", "data"),
        "utf8"
      )
    ).toBe("history")
    const active = new DatabaseSync(join(state.active, "cmbcoworkagent.sqlite"), { readOnly: true })
    expect(
      JSON.parse(String(active.prepare("SELECT metadata FROM threads").get()?.metadata))
    ).toEqual({
      workspacePath: newWs,
      threadIncarnation: "abc"
    })
    expect(
      JSON.parse(
        String(
          active.prepare("SELECT metadata FROM threads WHERE thread_id='personal'").get()?.metadata
        )
      ).workspacePath
    ).toBe(personal)
    active.close()
  }, 30000)

  it("resumes a knowledge deposition thread in the same checkout as a new session", async () => {
    const { mergeCloudKnowledgeState, writeKnowledgeState, knowledgeDirectory } =
      await import("../services/knowledge-base-state")
    const { prepareKnowledgeDeposition } = await import("../services/knowledge-base-manager")
    const id = "知识 A"
    const knowledge = mergeCloudKnowledgeState(null, [
      {
        idKey: id,
        name: id,
        description: "",
        ownerId: "",
        ownerName: "",
        repoUrl: "https://example.org/knowledge.git",
        sshUrl: null,
        gitRef: "main"
      }
    ])
    for (const workspace of knowledge.knowledgeBases[0].workspaces) {
      workspace.status = "success"
      const checkout = knowledgeDirectory(id, workspace.role)
      await mkdir(checkout, { recursive: true })
      execFileSync("git", ["init", "--quiet", checkout], { windowsHide: true })
    }
    await writeKnowledgeState(knowledge)
    const original = (await prepareKnowledgeDeposition([id])).path
    const thread = {
      workspacePath: original,
      disableAgentsPrompt: true,
      harnessProjectSession: { projectId: "board", kind: "system-constraints-update" }
    }
    const db = new DatabaseSync(join(state.source, "cmbcoworkagent.sqlite"))
    db.prepare("UPDATE threads SET metadata=?").run(JSON.stringify(thread))
    db.close()
    const history = join("old-1", "prior-diff")
    const project = join(state.source, "projects", sanitizeHistoryPathComponent(original))
    await mkdir(dirname(join(project, history)), { recursive: true })
    await writeFile(join(project, history), "history")
    await writeFile(join(original, "draft.md"), "uncommitted")
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    await rename(state.source, state.source + "-offline")
    const moved = (await prepareKnowledgeDeposition([id])).path
    const restored = new DatabaseSync(join(state.active, "cmbcoworkagent.sqlite"), {
      readOnly: true
    })
    try {
      const saved = JSON.parse(
        String(restored.prepare("SELECT metadata FROM threads").get()?.metadata)
      )
      expect(saved).toEqual({ ...thread, workspacePath: moved })
      expect(await readFile(join(saved.workspacePath, "draft.md"), "utf8")).toBe("uncommitted")
      expect(
        await readFile(
          join(state.active, "projects", sanitizeHistoryPathComponent(moved), history),
          "utf8"
        )
      ).toBe("history")
    } finally {
      restored.close()
    }
  }, 60000)

  it("opens scoped image bytes, replays the original request, and retains project and Git identities", async () => {
    const managed = join(state.source, "project-workspaces", "owned")
    const external = join(temp, "personal")
    for (const repo of [managed, external]) {
      await mkdir(repo, { recursive: true })
      execFileSync("git", ["init", "--quiet", repo], { windowsHide: true })
    }
    let native = new DatabaseSync(join(state.source, "cmbcoworkagent.sqlite"))
    let adapter = new NativeSqliteAdapter(native)
    vi.resetModules()
    vi.doMock("../db", () => ({
      getDb: () => adapter,
      getThreadCore: (id: string) =>
        native.prepare("SELECT * FROM threads WHERE thread_id=?").get(id)
    }))
    try {
      const { initializeChatProjectTables, saveWorkspaceProject, workspaceProject } =
        await import("../db/chat-project")
      const {
        beginTaskCommitBindingEdit,
        authorizeTaskCommitBinding,
        revokeTaskCommitBinding,
        readCurrentTaskCommitBinding
      } = await import("../services/task-commit-binding")
      const { beginChatImageSubmission, getChatImageHistoryProjections, readMessageChatImages } =
        await import("../chat-images")
      const threadId = "old-1"
      const metadata = JSON.stringify({
        workspacePath: managed,
        [THREAD_INCARNATION_METADATA_KEY]: randomUUID()
      })
      native.exec(`ALTER TABLE threads ADD COLUMN created_at INTEGER DEFAULT 37;
        CREATE TABLE chat_image_messages(thread_id TEXT,message_id TEXT,request_digest TEXT,images_json TEXT);
        CREATE TABLE task_commit_bindings(thread_id TEXT PRIMARY KEY,incarnation TEXT,workspace TEXT,
          version TEXT,card TEXT,repositories TEXT,dirty_at_selection TEXT,guards TEXT);
        CREATE TRIGGER invalidate_task_commit_workspace AFTER UPDATE OF metadata ON threads
          BEGIN DELETE FROM task_commit_bindings WHERE thread_id=NEW.thread_id
            AND workspace IS NOT json_extract(NEW.metadata,'$.workspacePath'); END`)
      native.prepare("UPDATE threads SET metadata=?").run(metadata)
      native.prepare("INSERT INTO threads(thread_id,metadata) VALUES(?,?)").run(
        "external",
        JSON.stringify({
          workspacePath: external,
          [THREAD_INCARNATION_METADATA_KEY]: randomUUID()
        })
      )
      const project = { code: "P1", fromLean: true, name: "Project" }
      initializeChatProjectTables(adapter)
      for (const workspace of [managed, external]) saveWorkspaceProject(adapter, workspace, project)
      for (const [thread, workspace] of [
        [threadId, managed],
        ["external", external]
      ]) {
        const { identity } = await beginTaskCommitBindingEdit(thread)
        await authorizeTaskCommitBinding(identity, "TEST-42", [workspace], false)
        expect(readCurrentTaskCommitBinding(thread)?.cardNumber).toBe("TEST-42")
      }
      const incarnation = captureThreadIncarnation({ created_at: 37, metadata })
      const scope = {
        workspace: normalizeGitWorkspacePathKey(managed),
        incarnation: threadIncarnationKey(incarnation)
      }
      const img = { id: randomUUID(), slot: 0, filename: "test.webp" }
      const message = "Image",
        userMessageId = randomUUID()
      const request = { threadId, userMessageId, message, chatImages: [img] }
      const fingerprint = [
        message,
        [[img.id, img.slot, img.filename]],
        null,
        null,
        false,
        false,
        scope.workspace,
        scope.incarnation
      ]
      const digest = "v3:" + createHash("sha256").update(JSON.stringify(fingerprint)).digest("hex")
      const imageDir = createHash("sha256")
        .update(JSON.stringify([threadId, incarnation]))
        .digest("hex")
      const webp = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAdQvSq0vv+BiOh/AAA=", "base64")
      await mkdir(join(state.source, "chat-images", imageDir), { recursive: true })
      await writeFile(join(state.source, "chat-images", imageDir, img.id + ".webp"), webp)
      native
        .prepare("INSERT INTO chat_image_messages VALUES(?,?,?,?)")
        .run(
          threadId,
          userMessageId,
          digest,
          JSON.stringify({ images: [img], phase: "completed", submissionId: userMessageId, scope })
        )
      native.close()
      await prepareStorageMigration(parent)
      await expect(runPendingStorageMigration()).rejects.toThrow(/old-1.*提交授权/)
      expect(state.active).toBe(state.source)
      native = new DatabaseSync(join(state.source, "cmbcoworkagent.sqlite"))
      adapter = new NativeSqliteAdapter(native)
      expect(readCurrentTaskCommitBinding(threadId)?.repositoryPaths).toEqual([managed])
      revokeTaskCommitBinding((await beginTaskCommitBindingEdit(threadId)).identity)
      const neutralVersion = (await beginTaskCommitBindingEdit(threadId)).identity.version
      native.close()
      await runPendingStorageMigration()
      native = new DatabaseSync(join(state.active, "cmbcoworkagent.sqlite"))
      adapter = new NativeSqliteAdapter(native)
      const newManaged = join(state.active, "project-workspaces", "owned")
      expect((await beginTaskCommitBindingEdit(threadId)).identity).toMatchObject({
        version: neutralVersion,
        workspacePath: newManaged
      })
      expect(readCurrentTaskCommitBinding("external")?.repositoryPaths).toEqual([external])
      expect(workspaceProject(adapter, newManaged)).toEqual(project)
      expect(workspaceProject(adapter, managed)).toBeNull()
      expect(workspaceProject(adapter, external)).toEqual(project)
      expect(
        getChatImageHistoryProjections(threadId, [userMessageId]).get(userMessageId)?.images
      ).toEqual([img])
      expect(await readMessageChatImages(threadId, userMessageId, () => {})).toEqual([
        {
          filename: img.filename,
          url: "data:image/webp;base64," + webp.toString("base64")
        }
      ])
      const replay = beginChatImageSubmission(request)
      expect(replay && "replay" in replay && (await replay.replay)?.images).toEqual([img])
      expect(() => beginChatImageSubmission({ ...request, message: "different" })).toThrow(
        "不同内容"
      )
      native.prepare("UPDATE threads SET metadata=? WHERE thread_id=?").run(
        JSON.stringify({
          workspacePath: newManaged,
          [THREAD_INCARNATION_METADATA_KEY]: randomUUID()
        }),
        threadId
      )
      expect(
        getChatImageHistoryProjections(threadId, [userMessageId]).get(userMessageId)
      ).toBeNull()
    } finally {
      if (native.isOpen) native.close()
      vi.doUnmock("../db")
      vi.resetModules()
    }
  }, 60000)

  it("loads the relocated scheduled task, heartbeat, workspace card and installed MCP plugin through production readers", async () => {
    const ws = join(state.source, "project-workspaces", "p1")
    await mkdir(ws, { recursive: true })
    const prompt = "User prose refers to " + state.source
    await writeFile(
      join(state.source, "scheduled-tasks.json"),
      JSON.stringify([{ id: "job", name: "job", prompt, workDir: ws }])
    )
    await writeFile(
      join(state.source, "heartbeat-config.json"),
      JSON.stringify({ enabled: true, workDir: ws, prompt })
    )
    await writeFile(
      join(state.source, "agent-auto-commit-workspace-cards.json"),
      JSON.stringify({
        [ws.replace(/\\/g, "/").toLowerCase()]: { workspacePath: ws, cardNumber: "T1" }
      })
    )
    const plugin = join(state.source, "plugins", "sample")
    await mkdir(plugin, { recursive: true })
    await writeFile(
      join(plugin, ".mcp.json"),
      JSON.stringify({ mcpServers: { demo: { url: "http://localhost:3000" } } })
    )
    await writeFile(
      join(state.source, "plugins.json"),
      JSON.stringify([{ id: "pid", name: "demo", enabled: true, path: plugin }])
    )
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    vi.resetModules()
    const storage = await import("../storage")
    const moved = join(state.active, "project-workspaces", "p1")
    expect(storage.getScheduledTasks()[0]).toMatchObject({ prompt, workDir: moved })
    expect(storage.getHeartbeatConfig()).toMatchObject({ enabled: true, prompt, workDir: moved })
    expect(storage.getAgentAutoCommitWorkspaceCard(moved)).toMatchObject({
      workspacePath: moved,
      cardNumber: "T1"
    })
    expect(storage.getPlugins()[0].path).toBe(join(state.active, "plugins", "sample"))
    expect(storage.getEnabledPluginMcpConfigs()["plugin:pid/demo"]).toMatchObject({
      url: "http://localhost:3000"
    })
    const history = join(state.active, "cmbcoworkagent.sqlite")
    await rm(history)
    await expect(releasePreviousStorage()).rejects.toThrow("活动主数据库")
    expect(await readFile(join(state.source, "cmbcoworkagent.sqlite"))).not.toHaveLength(0)
  }, 60000)

  it("retains source authority, reports unsupported worktrees and allows a safe cancellation", async () => {
    await mkdir(join(state.source, "worktrees", "repo"), { recursive: true })
    await writeFile(join(state.source, "worktrees", "repo", ".git"), "gitdir: outside")
    await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration()).rejects.toThrow("Git 工作树")
    expect(state.active).toBe(state.source)
    await cancelStorageMigration()
    expect(hasPendingStorageMigration()).toBe(false)
    expect(await readdir(parent)).toEqual([])
  }, 30000)

  it("preserves Bot picker grants and tool receipts, and remaps project-memory IDs and searchable paths", async () => {
    const source = join(temp, "saved-Cafe\u0301")
    await rename(state.source, source)
    state.active = state.source = source
    parent = join(parent, "target-Cafe\u0301")
    await mkdir(parent)
    const { BotStore } = await import("../bots/store")
    const { verifyInputFiles, retainedInputFileIds } = await import("../bots/input-files")
    const { buildAttachmentMessageParts } = await import("../../shared/attachment-message-parts")
    await mkdir(join(state.source, "bots"))
    const control = new DatabaseSync(join(state.source, "bots", "control.sqlite"))
    const botStore = new BotStore(new NativeSqliteAdapter(control))
    const bot = botStore.create({
      name: "Demo",
      instructions: "",
      color: "#123456",
      modelRef: null
    }).id
    const group = botStore.saveGroup({ name: "Group", memberIds: [bot] }).id
    const ws = join(state.source, "bots", "workspaces", bot)
    await mkdir(join(ws, ".git"), { recursive: true })
    await writeFile(join(ws, ".git", "HEAD"), "ref: refs/heads/main")
    const harness = join(state.source, "project-workspaces")
    await mkdir(join(harness, "test-project"), { recursive: true })
    await writeFile(
      join(state.source, "harness-board-projects.json"),
      JSON.stringify({
        version: 1,
        projects: [
          { id: "p1", workspacePath: harness, projectDir: "test-project" },
          { id: "p2", workspacePath: temp, projectDir: "external" }
        ]
      })
    )
    const digest = createHash("sha256").update("report").digest("hex")
    const receiptThread = "thread-" + "1".repeat(64)
    const store = join(
      getProjectThreadDataDirectorySync(ws, "old-1", state.source),
      "attachments",
      receiptThread
    )
    const pinned = join(store, ".bot-deliveries", digest, "report.txt")
    await mkdir(join(store, ".bot-deliveries", digest), { recursive: true })
    await writeFile(pinned, "report")
    const file = {
      filename: "report.txt",
      filePath: pinned,
      mimeType: "text/plain",
      size: 6,
      truncated: false,
      content: "Original file retained at " + JSON.stringify(pinned) + "."
    }
    const picked = botStore.retainInputFile(bot, file, pinned)
    const body = buildAttachmentMessageParts([picked]).attachmentModelBlocks
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPgqvoKAAILAXrunn+yAAAAAElFTkSuQmCC",
      "base64"
    )
    const image = join(
      "bot-image-inputs",
      randomUUID(),
      ".bot-deliveries",
      createHash("sha256").update(png).digest("hex"),
      "source.png"
    )
    await mkdir(dirname(join(state.source, image)), { recursive: true })
    await writeFile(join(state.source, image), png)
    const pickedImage = botStore.retainGroupImage(
      group,
      {
        filename: "diagram.png",
        filePath: "",
        mimeType: "image/png",
        size: png.length,
        truncated: false,
        content: ""
      },
      join(state.source, image)
    )
    const request = {
      botId: bot,
      operationId: "work-create",
      title: "Inspect",
      goal: "Analyse the report"
    }
    const work = botStore.createWork(request, undefined, { kind: "default", path: ws }).work
    const delivered = {
      name: "report.txt",
      size: 6,
      filePath: join(ws, "report.txt"),
      attachmentPath: pinned,
      attachmentRoot: store
    }
    await writeFile(delivered.filePath, "report")
    const requester = botStore.create({
      name: "Requester",
      instructions: "",
      color: "#112233",
      modelRef: null
    })
    const rootTask = botStore.enqueue({
      botId: requester.id,
      requestId: "handoff",
      message: "prepare report"
    })
    botStore.transition(rootTask.id, "running")
    const peer = botStore.delegate(rootTask.id, bot, "deliver", "peer", ["report.txt"])
    botStore.transition(peer.id, "running")
    botStore.recordPeerDelivery(peer.id, [delivered], { "report.txt": delivered.filePath })
    botStore.deferTask(peer.id, "checkpoint", [delivered])
    botStore.sendGroup({
      groupId: group,
      requestId: "group-request",
      text: "Report please",
      targetBotIds: [bot]
    })
    const taskRow = control
      .prepare("SELECT id FROM bot_tasks WHERE json_extract(origin_json,'$.kind')='group'")
      .get()
    const groupTask = String(taskRow?.id)
    botStore.transition(groupTask, "running")
    botStore.publishGroupFiles(groupTask, "group-delivery", [delivered])
    await rm(delivered.filePath)
    const reportSql = "UPDATE bot_group_messages SET files_json=? WHERE files_json IS NOT NULL"
    const originalReceipt = String(
      control
        .prepare("SELECT files_json FROM bot_group_messages WHERE files_json IS NOT NULL")
        .get()?.files_json
    )
    const foreignWs = join(state.source, "bots", "workspaces", "foreign")
    await mkdir(foreignWs)
    const foreignReceipt = JSON.parse(originalReceipt)
    foreignReceipt.files[0].filePath = join(foreignWs, "missing.txt")
    control.prepare(reportSql).run(JSON.stringify(foreignReceipt))
    control.close()
    const main = new DatabaseSync(join(state.source, "cmbcoworkagent.sqlite"))
    main.exec(
      "ALTER TABLE thread_messages ADD COLUMN name TEXT; ALTER TABLE thread_messages ADD COLUMN role TEXT; " +
        "ALTER TABLE thread_messages ADD COLUMN is_error INTEGER"
    )
    const receipt = {
      kind: "bot-file-delivery",
      receiptThread,
      receiptWorkId: "work1",
      files: [
        {
          name: "report.txt",
          size: 6,
          filePath: join(temp, "external.txt"),
          attachmentPath: pinned,
          attachmentRoot: store
        }
      ]
    }
    main
      .prepare("INSERT INTO thread_messages(id,content_json,name,role) VALUES(?,?,?,?)")
      .run("delivery", JSON.stringify(JSON.stringify(receipt)), "bot_deliver_files", "tool")
    const missing = join(ws, "missing.txt")
    const failedDelivery = JSON.stringify(
      JSON.stringify({
        ok: false,
        error: `ENOENT: no such file or directory, realpath '${missing}'`,
        recovery: "Correct the file path inside this conversation's workspace."
      })
    )
    main
      .prepare("INSERT INTO thread_messages(id,content_json,name,role,is_error) VALUES(?,?,?,?,1)")
      .run("failed-delivery", failedDelivery, "bot_deliver_files", "tool")
    main.close()
    const idFor = (value: string) =>
      createHash("sha256")
        .update(process.platform === "win32" ? value.toLowerCase() : value)
        .digest("hex")
        .slice(0, 12)
    const oldId = idFor(ws),
      memory = join(state.source, "memory", "projects", oldId)
    await mkdir(memory, { recursive: true })
    await writeFile(
      join(memory, ".project.json"),
      JSON.stringify({ projectId: oldId, gitRoot: ws, updatedAt: 7 })
    )
    await writeFile(join(memory, "note.md"), "sample memory")
    const index = new DatabaseSync(join(memory, "index.sqlite"))
    index.exec("CREATE TABLE file_hashes(path TEXT PRIMARY KEY, hash TEXT)")
    index.prepare("INSERT INTO file_hashes VALUES(?,?)").run(join(memory, "note.md"), digest)
    index.close()
    await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration()).rejects.toThrow("所属工作区")
    expect(state.active).toBe(state.source)
    const restore = new DatabaseSync(join(state.source, "bots", "control.sqlite"))
    restore.prepare(reportSql).run(originalReceipt)
    restore.close()
    await runPendingStorageMigration()
    const newWs = join(state.active, "bots", "workspaces", bot),
      newId = idFor(newWs)
    const projects = JSON.parse(
      await readFile(join(state.active, "harness-board-projects.json"), "utf8")
    ).projects
    expect(projects.map((p: { workspacePath: string }) => p.workspacePath)).toEqual([
      join(state.active, "project-workspaces"),
      temp
    ])
    const newMem = join(state.active, "memory", "projects", newId)
    expect(JSON.parse(await readFile(join(newMem, ".project.json"), "utf8"))).toEqual({
      projectId: newId,
      gitRoot: newWs,
      updatedAt: 7
    })
    const newIndex = new DatabaseSync(join(newMem, "index.sqlite"), { readOnly: true })
    expect(newIndex.prepare("SELECT path FROM file_hashes").get()?.path).toBe(
      join(newMem, "note.md")
    )
    newIndex.close()
    const newMain = new DatabaseSync(join(state.active, "cmbcoworkagent.sqlite"), {
      readOnly: true
    })
    expect(
      newMain.prepare("SELECT content_json FROM thread_messages WHERE id='failed-delivery'").get()
        ?.content_json
    ).toBe(failedDelivery)
    const inner = JSON.parse(
      String(
        newMain.prepare("SELECT content_json FROM thread_messages WHERE id='delivery'").get()
          ?.content_json
      )
    )
    const parsed = parseBotHistoryFileDelivery(inner, { receiptThread, workIds: ["work1"] })
    expect(parsed?.[0].attachmentRoot).toContain(getProjectThreadDataDirectorySync(newWs, "old-1", state.active))
    expect(await readFile(parsed![0].attachmentPath!, "utf8")).toBe("report")
    expect(
      parseBotHistoryFileDelivery(inner, { receiptThread, workIds: ["different-work"] })
    ).toBeNull()
    newMain.close()
    const newBot = new DatabaseSync(join(state.active, "bots", "control.sqlite"))
    const moved = new BotStore(new NativeSqliteAdapter(newBot))
    const inputs = moved.inputFiles(bot, [picked.botInputId!])
    expect(inputs[0].file.filePath).toBe(parsed![0].attachmentPath)
    expect(inputs[0].attachment).toEqual(picked)
    expect(retainedInputFileIds(inputs, body)).toEqual([picked.botInputId])
    const groupImages = moved.groupImageInputs(group, [pickedImage.botInputId!])
    expect(groupImages[0].file.filePath).toBe(join(state.active, image))
    await verifyInputFiles([...inputs, ...groupImages], new AbortController().signal)
    expect(moved.managedImageSnapshotPaths(join(state.active, "bot-image-inputs"))).toEqual([
      join(state.active, image)
    ])
    expect(moved.getWork(bot, work.id).workspace?.path).toBe(newWs)
    expect(moved.workCreationReceipt(request)?.work.workspace?.path).toBe(newWs)
    const expectedDelivery = {
      ...delivered,
      filePath: join(newWs, "report.txt"),
      attachmentPath: inputs[0].file.filePath,
      attachmentRoot: parsed![0].attachmentRoot
    }
    expect(moved.continuationFiles(peer.id)).toEqual([expectedDelivery])
    expect(await filesystem.exists(expectedDelivery.filePath)).toBe(false)
    expect(await readFile(expectedDelivery.attachmentPath, "utf8")).toBe("report")
    expect(moved.peerHandoff(peer.id)).toMatchObject({
      files: [expectedDelivery],
      outputBindings: { "report.txt": expectedDelivery.filePath }
    })
    expect(moved.groupMessages(group).flatMap((message) => message.files ?? [])).toContainEqual(
      expectedDelivery
    )
    newBot.close()
  }, 60000)

  it("replays a committed transaction without reviving the old data after hook replay fails", async () => {
    await prepareStorageMigration(parent)
    state.flushHook = async () => {
      throw new Error("simulated replay failure")
    }
    await expect(runPendingStorageMigration()).rejects.toThrow("simulated replay")
    expect(state.active).not.toBe(state.source)
    expect(getStorageMigrationStatus().phase).toBe("committing")
    await expect(cancelStorageMigration()).rejects.toThrow("发布")
    state.flushHook = undefined
    const git = join(state.active, "git-hooks", "events", "abc")
    await mkdir(git, { recursive: true })
    await writeFile(join(git, "replayed"), "unrecognized Git write")
    const mainPath = join(state.active, "cmbcoworkagent.sqlite"),
      bytes = await readFile(mainPath)
    await rm(mainPath)
    await expect(runPendingStorageMigration()).rejects.toThrow("缺失")
    expect(getStorageMigrationStatus().phase).toBe("committing")
    await writeFile(mainPath, bytes)
    await expect(runPendingStorageMigration()).rejects.toThrow("Git 历史")
    await rm(git, { recursive: true })
    await runPendingStorageMigration()
    expect(state.generation).toBe(2)
    expect(getStorageMigrationStatus().phase).toBe("completed")
  }, 30000)

  it("retains archive dates and can reclaim the copied Git event files while the wrapper stays usable", async () => {
    const archive = join("git-hooks", "events", "a".repeat(40), "skipped", "123-456-1234abcd")
    const old = join(state.source, archive)
    await mkdir(join(old, "files"), { recursive: true })
    await writeFile(join(old, "meta.json"), '{"snapshotId":"123-456-1234abcd"}')
    await writeFile(join(old, "files", "0000.blob"), "old blob")
    await writeFile(join(state.source, "git-hooks", "cmbdevclaw-git-hook.cjs"), "shim")
    await utimes(old, new Date("2025-01-01"), new Date("2025-01-01"))
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    expect(Math.trunc((await stat(join(state.active, archive))).mtimeMs)).toBe(
      Date.parse("2025-01-01")
    )
    await releasePreviousStorage()
    expect(await readdir(join(old, "files"))).toEqual([])
    expect(await readFile(join(state.source, "git-hooks", "cmbdevclaw-git-hook.cjs"), "utf8")).toBe(
      "shim"
    )
  }, 30000)

  it.runIf(process.platform === "win32")(
    "preserves share-delete writers when releasing whole-library originals",
    async () => {
      await prepareStorageMigration(parent)
      await runPendingStorageMigration()
      const log = join(state.source, "logs", "main.log")
      const file = join(state.source, "cmbcoworkagent.sqlite")
      const logWriter = await open(log, "a")
      try {
        const dbWriter = await open(file, "r+")
        try {
          expect((await releasePreviousStorage()).removedFiles).toBe(0)
          expect((await getReleasableStorageCopies())[0].remainingFiles).toBe(2)
          await logWriter.write(" late write")
          expect(await readFile(log, "utf8")).toBe("old log late write")
          expect(await readFile(join(state.active, "logs", "main.log"), "utf8")).toBe("old log")
          expect(await stat(file)).toMatchObject({ size: (await dbWriter.stat()).size })
        } finally {
          await dbWriter.close()
        }
      } finally {
        await logWriter.close()
      }
      expect((await releasePreviousStorage()).removedFiles).toBe(1)
      expect(await readFile(log, "utf8")).toBe("old log late write")
      expect(await getReleasableStorageCopies()).toEqual([])
    }, 60_000
  )

  it.runIf(process.platform === "win32")(
    "only keeps genuinely locked source files in the cleanup retry list",
    async () => {
      await prepareStorageMigration(parent)
      await runPendingStorageMigration()
      const script =
        "$f=[IO.File]::Open($env:CMB_TEST_LOCK,'Open','Read','None');try {[Console]::WriteLine('locked');[Console]::ReadLine()|Out-Null}finally{$f.Dispose()}"
      const processHandle = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(script, "utf16le").toString("base64")
        ],
        {
          env: { ...process.env, CMB_TEST_LOCK: join(state.source, "logs", "main.log") },
          windowsHide: true
        }
      )
      const finished = once(processHandle, "exit")
      try {
        await Promise.race([
          once(processHandle.stdout, "data"),
          finished.then(() => {
            throw new Error("test file lock unavailable")
          })
        ])
        expect((await releasePreviousStorage()).removedFiles).toBe(1)
        expect((await getReleasableStorageCopies())[0].remainingFiles).toBe(1)
      } finally {
        processHandle.stdin.end("\n")
        await finished
      }
      expect((await releasePreviousStorage()).removedFiles).toBe(1)
      expect(await getReleasableStorageCopies()).toEqual([])
    },
    60000
  )

  it("blocks a managed hook registry and unregistered queued events from an old workspace", async () => {
    const ws = join(state.source, "project-workspaces", "repo")
    await mkdir(ws, { recursive: true })
    const hooks = join(state.source, "git-hooks"),
      registry = join(hooks, "repos.json")
    await mkdir(hooks)
    await writeFile(registry, JSON.stringify([{ enabled: true, gitRoot: ws }]))
    await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration()).rejects.toThrow("Git hook 仓库登记")
    await cancelStorageMigration()
    await rm(registry)
    const ready = join(hooks, "events", "f".repeat(40), "ready", "123-1-aaaaaaaa")
    await mkdir(ready, { recursive: true })
    await writeFile(join(ready, "meta.json"), JSON.stringify({ gitRoot: ws, files: [] }))
    await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration()).rejects.toThrow("待处理快照")
    expect(state.active).toBe(state.source)
  }, 60000)

  it("moves disabled hook registrations after checking for a remaining capture wrapper", async () => {
    const name = join("project-workspaces", "owned")
    const ws = join(state.source, name)
    const retired = join(state.source, "project-workspaces", "removed")
    await mkdir(ws, { recursive: true })
    execFileSync("git", ["init", "--quiet", ws], { windowsHide: true })
    const hooks = join(state.source, "git-hooks")
    await mkdir(hooks)
    const rows = [ws, retired].map((gitRoot) => ({
      enabled: false,
      gitRoot,
      updatedAt: "unchanged"
    }))
    await writeFile(join(hooks, "repos.json"), JSON.stringify(rows))
    const hook = join(ws, ".git", "hooks", "pre-commit")
    await writeFile(hook, '#!/bin/sh\nnode "$CMBDEVCLAW_HOOK_HELPER" pre-commit\n')
    await prepareStorageMigration(parent)
    await expect(runPendingStorageMigration()).rejects.toThrow("仍有 Git 采集入口")
    await cancelStorageMigration()
    await writeFile(hook, "#!/bin/sh\n# Replaces cmbdevclaw-git-hook.cjs\necho user hook\n")
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    const active = JSON.parse(await readFile(join(state.active, "git-hooks", "repos.json"), "utf8"))
    expect(active).toEqual([
      { ...rows[0], gitRoot: join(state.active, name) },
      { ...rows[1], gitRoot: join(state.active, "project-workspaces", "removed") }
    ])
    expect(
      await readFile(join(state.active, name, ".git", "hooks", "pre-commit"), "utf8")
    ).toContain("user hook")
  }, 60000)

  it.runIf(process.platform === "win32")("refuses an updater staging directory before preparing a move", async () => {
    const app = join(temp, "desktop")
    const reserved = app + ".new"
    await mkdir(reserved)
    const original = Object.getOwnPropertyDescriptor(process, "execPath")!
    try {
      Object.defineProperty(process, "execPath", { ...original, value: join(app, "app.exe") })
      await expect(prepareStorageMigration(reserved)).rejects.toThrow("回滚目录重叠")
      expect(await readdir(reserved)).toEqual([])
      expect(hasPendingStorageMigration()).toBe(false)
    } finally {
      Object.defineProperty(process, "execPath", original)
    }
  })
  it("refuses overlapping roots, existing destinations, and deployment overrides", async () => {
    await expect(prepareStorageMigration(state.source)).rejects.toThrow("独立")
    await mkdir(join(parent, "CmbCoworkAgentData"))
    await expect(prepareStorageMigration(parent)).rejects.toThrow("已存在")
    process.env.CMB_COWORK_AGENT_HOME = state.source
    await expect(prepareStorageMigration(parent)).rejects.toThrow("部署")
    expect(hasPendingStorageMigration()).toBe(false)
  }, 30000)

  it("preserves WAL-only commits and the election of a newer valid tmp candidate", async () => {
    const files = join(state.source, "threads")
    await mkdir(files)
    const scratch = join(temp, "live.sqlite")
    const writer = new DatabaseSync(scratch)
    writer.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE checkpoints(id INTEGER PRIMARY KEY); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO checkpoints VALUES(7)"
    )
    const live = join(files, "wal.sqlite")
    try {
      for (const suffix of ["", "-wal", "-shm"]) await copyFile(scratch + suffix, live + suffix)
    } finally {
      writer.close()
    }
    const branch = join(files, "branch.sqlite")
    for (const suffix of ["", ".tmp"]) {
      const candidate = new DatabaseSync(branch + suffix)
      candidate.exec("CREATE TABLE checkpoints(id INTEGER PRIMARY KEY)")
      candidate.prepare("INSERT INTO checkpoints VALUES(?)").run(suffix ? 2 : 1)
      candidate.close()
      const date = new Date(suffix ? "2025-01-02" : "2025-01-01")
      await utimes(branch + suffix, date, date)
    }
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    const restored = new DatabaseSync(join(state.active, "threads", "wal.sqlite"), {
      readOnly: true
    })
    expect(restored.prepare("SELECT id FROM checkpoints").get()?.id).toBe(7)
    restored.close()
    const { findNativeSqliteRecoverySource } = await import("../db/native-sqlite-adapter")
    const newBranch = join(state.active, "threads", "branch.sqlite")
    expect(findNativeSqliteRecoverySource(newBranch, 1e8)).toBe(newBranch + ".tmp")
  }, 60000)

  it("keeps previous cleanup receipts after two moves and resumes after a cancelled scan", async () => {
    await prepareStorageMigration(parent)
    const abort = new AbortController()
    abort.abort()
    await expect(runPendingStorageMigration(abort.signal)).rejects.toThrow()
    expect(state.active).toBe(state.source)
    await runPendingStorageMigration()
    const first = (await getReleasableStorageCopies())[0]
    const second = join(temp, "third")
    await mkdir(second)
    await prepareStorageMigration(second)
    await runPendingStorageMigration()
    expect((await getReleasableStorageCopies()).map((copy) => copy.id)).toContain(first.id)
    expect((await releasePreviousStorage(first.id)).removedFiles).toBe(2)
    expect(await readFile(join(state.source, "private-note.txt"), "utf8")).toBe("user content")
  }, 60000)

  it("does not issue a second migration witness for an unrelated healthy replacement", async () => {
    await prepareStorageMigration(parent)
    await runPendingStorageMigration()
    const active = state.active
    const main = join(active, "cmbcoworkagent.sqlite")
    await rm(main)
    const db = new DatabaseSync(main)
    db.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY, metadata TEXT)")
    db.close()
    const next = join(temp, "third")
    await mkdir(next)
    await prepareStorageMigration(next)
    await expect(runPendingStorageMigration()).rejects.toThrow()
    expect(state.active).toBe(active)
    expect(state.generation).toBe(2)
    expect(await filesystem.exists(join(state.source, "cmbcoworkagent.sqlite"))).toBe(true)
  }, 60000)
})
