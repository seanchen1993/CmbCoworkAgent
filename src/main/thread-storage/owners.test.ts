import { randomUUID } from "node:crypto"
import { lstat, mkdtemp, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { openSqliteFile } from "../db/sqlite-file"
import { assertThreadTransferOwnership, listThreadStorageOwners } from "./owners"
import { threadArchiveAccess } from "./archive-read-alias"
import * as routes from "./routes"
import * as appRoot from "../app-data-root"
import { imageDirectoryName } from "./image-scope"
import { readOwnerRows } from "./owner-projection"

let primary = "", library: string
const assigned = new Map<string, string>()
const indexed = (id: string, created = 1) => {
  const db = openSqliteFile(join(primary, "cmbcoworkagent.sqlite"))
  try {
    db.prepare("INSERT OR REPLACE INTO threads VALUES(?,?,?,NULL)").run(id, id, created)
  } finally {
    db.close()
  }
}

beforeEach(async () => {
  primary = await mkdtemp(join(await realpath(tmpdir()), "thread-owner-"))
  library = join(primary, "lib")
  await mkdir(library)
  const db = openSqliteFile(join(primary, "cmbcoworkagent.sqlite"))
  try {
    db.exec(
      "CREATE TABLE threads(thread_id TEXT PRIMARY KEY,title TEXT,created_at INT,metadata TEXT)"
    )
  } finally {
    db.close()
  }
  vi.spyOn(routes, "threadStorageRoots").mockReturnValue([primary, library])
  vi.spyOn(routes, "threadStorageAssignments").mockReturnValue(assigned)
})
afterEach(async () => {
  vi.restoreAllMocks()
  assigned.clear()
  if (primary) await rm(primary, { recursive: true, force: true })
  primary = ""
})

describe("selective thread ownership", () => {
  it("recognizes cancelled target units until their published identity changes", async () => {
    indexed("first")
    const project = join("projects", "ws", "first")
    const checkpoint = join("threads", "first.sqlite")
    await mkdir(join(primary, project), { recursive: true })
    const [owner] = await listThreadStorageOwners(primary)
    const units = [project, owner.imageDir!, checkpoint]
    for (const directory of [project, owner.imageDir!, "threads"]) {
      await mkdir(join(library, directory), { recursive: true })
    }
    await writeFile(join(library, checkpoint), "cancelled copy")
    const id = async (path: string) => {
      const st = await lstat(path, { bigint: true })
      return [st.dev, st.ino].join(":")
    }
    const primaryId = await id(primary)
    const transaction = randomUUID()
    const publication = Object.fromEntries(
      await Promise.all(units.map(async (unit) => [unit, await id(join(library, unit))]))
    )
    await writeFile(join(primary, ".cmb-thread-abandoned-" + transaction + ".json"), JSON.stringify({
      version: 1, phase: "cancelling", primaryId, transaction, target: library,
      targetId: await id(library), publication,
      owners: [{ ...owner, source: primary, rootId: primaryId }],
      groups: [{ source: primary, units, snapshot: {
        tree: { files: [], directories: [], directoryTimes: {} }, ids: {}, reclaimable: 0
      } }]
    }))
    expect((await listThreadStorageOwners(primary))[0].blocker).toBeUndefined()
    await rename(join(library, checkpoint), join(library, "archived"))
    await writeFile(join(library, checkpoint), "different checkpoint")
    expect((await listThreadStorageOwners(primary))[0].blocker).toContain("多个存储位置")
  })

  it("indexes only database-owned history, includes worker projects and detects reincarnation", async () => {
    indexed("first")
    indexed("second")
    const checkpoint = join(primary, "threads")
    await mkdir(checkpoint)
    await writeFile(join(checkpoint, "first__worker__job.sqlite"), "")
    for (const name of ["first", "first--worker--job", "unknown", "second"]) {
      await mkdir(join(primary, "projects", "ws", name), { recursive: true })
    }
    const [first] = (await listThreadStorageOwners(primary)).filter((row) => row.id === "first")
    expect(first.blocker).toBeUndefined()
    expect(first.projectDirs.sort()).toEqual(
      ["first", "first--worker--job"].map((id) => join("projects", "ws", id))
    )
    expect(first.imageDir).toBe(
      join("chat-images", imageDirectoryName("first", { created_at: 1, metadata: null }))
    )
    await mkdir(join(library, first.projectDirs[0]), { recursive: true })
    await expect(assertThreadTransferOwnership(primary, [first], library)).resolves.toBeUndefined()
    indexed("first", 2)
    await expect(assertThreadTransferOwnership(primary, [first], library)).rejects.toThrow("归属")
  })

  it("blocks shared sanitized names, receipts, an offline owner and side-thread checkpoints individually", async () => {
    const parent = "12345678-1234-4123-abcd-123456789012"
    for (const id of ["a_b", "a-b", "has-pins", "offline", parent, "normal"]) indexed(id)
    assigned.set("offline", join(primary, "offline"))
    await mkdir(join(primary, "projects", "ws", "a-b"), { recursive: true })
    await mkdir(join(primary, "projects", "ws", "has-pins", "attachments", "work-pin"), {
      recursive: true
    })
    await mkdir(join(primary, "threads"))
    await writeFile(join(primary, "threads", "btw-" + parent + "-" + parent + ".sqlite"), "")
    const owners = new Map((await listThreadStorageOwners(primary)).map((row) => [row.id, row]))
    for (const id of ["a_b", "a-b", "has-pins", "offline", parent])
      expect(owners.get(id)?.blocker).toBeTruthy()
    expect(owners.get("normal")?.blocker).toBeUndefined()
    expect(owners.get("a_b")?.projectDirs).toEqual([])
  })

  it("lists legacy-heavy metadata without sending file history through the desktop or probing disks per row", async () => {
    const dbPath = join(primary, "cmbcoworkagent.sqlite")
    const db = openSqliteFile(dbPath)
    const payload = JSON.stringify({
      llmFileHistory: "a".repeat(768 * 1024),
      cmb_thread_incarnation: "real-token"
    })
    try {
      db.exec("BEGIN")
      const insert = db.prepare("INSERT INTO threads VALUES(?,?,?,?)")
      for (let i = 0; i < 48; i++) insert.run("heavy-" + i, "history", 42, payload)
      insert.run("invalid", null, 12, "{broken")
      insert.run("numeric", null, 13, '{"cmb_thread_incarnation":42}')
      insert.run(
        "duplicate",
        null,
        14,
        '{"cmb_thread_incarnation":"obsolete","cmb_thread_incarnation":"latest"}'
      )
      insert.run(
        "nested",
        null,
        15,
        '{"history":' +
          "[".repeat(1100) +
          "1" +
          "]".repeat(1100) +
          ',"cmb_thread_incarnation":"deep"}'
      )
      db.exec("COMMIT")
    } finally {
      db.close()
    }
    const start = performance.now()
    let ticks = 0
    const timer = setInterval(() => {
      ticks++
    }, 10)
    const rows = await readOwnerRows(dbPath).finally(() => clearInterval(timer))
    expect(rows).toHaveLength(52)
    expect(rows.filter((r) => r.token === "real-token")).toHaveLength(48)
    expect(rows.find((r) => r.thread_id === "invalid")?.token).toBeNull()
    expect(rows.find((r) => r.thread_id === "numeric")?.token).toBeNull()
    expect(Buffer.byteLength(JSON.stringify(rows))).toBeLessThan(8192)
    expect(rows.find((r) => r.thread_id === "duplicate")?.token).toBe("latest")
    expect(rows.find((r) => r.thread_id === "nested")?.token).toBe("deep")
    expect(ticks).toBeGreaterThan(0)
    const owners = await listThreadStorageOwners(primary)
    expect(owners.find((row) => row.id === "heavy-42")?.imageDir).toBe(
      join("chat-images", imageDirectoryName("heavy-42", { created_at: 42, metadata: payload }))
    )
    expect(routes.threadStorageAssignments).toHaveBeenCalledTimes(1)
    console.info(
      "[thread-storage-owners]",
      JSON.stringify({
        metadataBytes: Buffer.byteLength(payload) * 48,
        projectedBytes: Buffer.byteLength(JSON.stringify(rows)),
        elapsedMsForProjectionAndListing: Math.round(performance.now() - start),
        eventLoopTicks: ticks
      })
    )
  }, 60_000)

  it("keeps issued workflow script paths stable without blocking unrelated project files", async () => {
    for (const id of ["issued", "notes"]) indexed(id)
    for (const [id, name] of [["issued", "wf_abc123.workflow.js"], ["notes", "draft.workflow.js"]]) {
      const dir = join(primary, "projects", "workspace", id, "workflows")
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, name), "export const meta = {}")
    }
    const owners = new Map((await listThreadStorageOwners(primary)).map(row => [row.id, row]))
    expect(owners.get("issued")?.blocker).toContain("可编辑脚本")
    expect(owners.get("notes")?.blocker).toBeUndefined()
  })

  it("resolves the old absolute summary path only for this thread's generated archives", () => {
    vi.spyOn(appRoot, "getCmbCoworkAgentDataRoot").mockReturnValue(primary)
    vi.spyOn(routes, "threadStorageRegisteredRoots").mockReturnValue([primary, library])
    const suffix = join("projects", "w", "first")
    const history = join(suffix, "conversation_history", "session_1234abcd.md")
    const archive = threadArchiveAccess(join(library, suffix), "first")!
    const read = archive.readAlias
    const route = vi.spyOn(routes, "threadStorageRoot").mockReturnValue(library)
    expect(() => archive.assertAvailable()).not.toThrow()
    route.mockImplementation(() => {
      throw new Error("offline")
    })
    expect(() => archive.assertAvailable()).toThrow("offline")
    expect(read(join(primary, history))).toEqual(join(library, history))
    for (const name of [
      join("projects", "w", "second", "conversation_history", "session_1234abcd.md"),
      join(suffix, "conversation_history", "other.md"),
      join(suffix, "session_1234abcd.md")
    ]) {
      expect(read(join(primary, name))).toBe(join(primary, name))
    }
  })
})
