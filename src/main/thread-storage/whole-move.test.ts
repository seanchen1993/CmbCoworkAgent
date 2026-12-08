import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import { stageThreadPublication } from "../ipc/thread-publication"
import { getStorageLocation, registerFirstStorageRoot } from "../storage-management/location"
import { refreshWindowsStorageLocation } from "../storage-management/runtime-location"
import { initializeFirstSelectedDatabase } from "../db/native-sqlite-adapter"
import { getProjectThreadDataDirectory, getProjectThreadDataDirectorySync } from "../agent/context-history-path"
import { threadArchiveAccess } from "./archive-read-alias"
import { botSnapshotSourceRoot } from "../bots/attachment-storage"
import { prepareStorageMigration, releasePreviousStorage, runPendingStorageMigration } from "../storage-migration"
import {
  assertWholeMoveWithThreadLibraries, closeThreadStorageRegistry, registerThreadLibrary,
  reserveNewThreadStorage, setDefaultThreadStorage, setThreadStorageRoutes, threadStorageRoot
} from "./routes"

function save(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

it.skipIf(process.platform !== "win32")("moves the primary dataset while keeping fixed external receipts, workspaces and BTW checkpoints writable", async () => {
  const fixture = realpathSync.native(mkdtempSync(join(tmpdir(), "cmb-whole-route-")))
  const primary = join(fixture, "primary")
  const parent = join(fixture, "libraries")
  const destination = join(fixture, "destination")
  for (const dir of [primary, destination, parent]) mkdirSync(dir)
  vi.stubEnv("LOCALAPPDATA", join(fixture, "control"))
  vi.stubEnv("HOME", fixture)
  vi.stubEnv("USERPROFILE", fixture)
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(fixture, "gitconfig"))
  vi.stubEnv("CMB_COWORK_AGENT_HOME", "")
  vi.stubEnv("CMB_STORAGE_RECOVERY_SESSION", "")
  try {
    registerFirstStorageRoot(primary, initializeFirstSelectedDatabase)
    refreshWindowsStorageLocation()
    const library = await registerThreadLibrary(primary, parent)
    const id = randomUUID(), side = "btw-" + id + "-" + randomUUID()
    const orphan = randomUUID()
    setDefaultThreadStorage(primary, library)
    setThreadStorageRoutes(primary, [id, orphan], library)
    const finish = stageThreadPublication(id)
    try {
      expect(() => assertWholeMoveWithThreadLibraries(primary, destination)).toThrow("正在创建")
    } finally { finish() }
    expect(() => assertWholeMoveWithThreadLibraries(primary, join(library, "child"))).toThrow("重叠")

    const wsName = join("bots", "workspaces", "example")
    const workspace = join(primary, wsName)
    mkdirSync(workspace, { recursive: true })
    const project = getProjectThreadDataDirectorySync(workspace, id, primary)
    const historyName = join("conversation_history", "session_1234abcd.md")
    save(join(project, historyName), "archived summary")
    const script = join(project, "workflows", "wf_abc123.workflow.js")
    save(script, "export const meta = {}; // " + primary)
    const content = "pinned report"
    const digest = createHash("sha256").update(content).digest("hex")
    const receiptThread = "thread-" + createHash("sha256").update(id).digest("hex")
    const attachmentRoot = join(project, "attachments", receiptThread)
    const attachmentPath = join(attachmentRoot, ".bot-deliveries", digest, "report.txt")
    save(attachmentPath, content)
    const receipt = { kind: "bot-file-delivery", receiptThread, receiptWorkId: "work1", files: [{
      name: "report.txt", size: content.length, filePath: join(workspace, "deleted-report.txt"), attachmentPath, attachmentRoot
    }] }
    const main = new DatabaseSync(join(primary, "cmbcoworkagent.sqlite"))
    try {
      const insert = main.prepare("INSERT INTO threads(thread_id,created_at,updated_at,metadata) VALUES(?,1,1,?)")
      insert.run(id, JSON.stringify({ workspacePath: workspace }))
      insert.run(side, JSON.stringify({ workspacePath: workspace, btwParentId: id }))
      main.exec("CREATE TABLE thread_messages(content_json TEXT,role TEXT,name TEXT,is_error INTEGER)")
      main.prepare("INSERT INTO thread_messages VALUES(?, 'tool', 'bot_deliver_files', 0)").run(JSON.stringify(JSON.stringify(receipt)))
    } finally { main.close() }
    const checkpoint = join(library, "threads", side + ".sqlite")
    mkdirSync(dirname(checkpoint))
    const db = new DatabaseSync(checkpoint)
    db.exec("CREATE TABLE history(value TEXT); INSERT INTO history VALUES ('existing')")
    db.close()

    await prepareStorageMigration(destination)
    await expect(runPendingStorageMigration()).rejects.toThrow("脚本或恢复缓存引用旧数据目录")
    expect(getStorageLocation().root).toBe(primary)
    save(script, "export const meta = {}")
    save(attachmentPath, "wrong content")
    await expect(runPendingStorageMigration()).rejects.toThrow("摘要")
    save(attachmentPath, content)
    await runPendingStorageMigration()
    closeThreadStorageRegistry()
    refreshWindowsStorageLocation()
    const target = getStorageLocation().root
    expect(target).toBe(join(destination, "CmbCoworkAgentData"))
    await releasePreviousStorage()
    expect(existsSync(join(primary, "cmbcoworkagent.sqlite"))).toBe(false)
    const workspaceNow = join(target, wsName)
    const moved = new DatabaseSync(join(target, "cmbcoworkagent.sqlite"))
    try {
      expect(JSON.parse(String(moved.prepare("SELECT metadata FROM threads WHERE thread_id=?").get(id)?.metadata)).workspacePath).toBe(workspaceNow)
      const delivered = JSON.parse(JSON.parse(String(moved.prepare("SELECT content_json FROM thread_messages").get()?.content_json))).files[0]
      expect(delivered.filePath).toBe(join(workspaceNow, "deleted-report.txt"))
      expect(delivered.attachmentPath).toBe(attachmentPath)
      expect(botSnapshotSourceRoot(delivered)).toBe(attachmentRoot)
      expect(readFileSync(delivered.attachmentPath, "utf8")).toBe(content)
    } finally { moved.close() }
    expect(await getProjectThreadDataDirectory(workspaceNow, id)).toBe(project)
    expect(getProjectThreadDataDirectorySync(workspaceNow, id)).toBe(project)
    expect(readFileSync(script, "utf8")).toBe("export const meta = {}")
    const oldArchive = join(primary, relative(library, project), historyName)
    const archive = threadArchiveAccess(project, id, workspaceNow)!
    expect(readFileSync(archive.readAlias(oldArchive), "utf8")).toBe("archived summary")
    expect(threadStorageRoot(target, orphan)).toBe(library)
    expect(reserveNewThreadStorage(target, randomUUID())).toBe(library)
    const reopened = new DatabaseSync(join(threadStorageRoot(target, side), "threads", side + ".sqlite"))
    try {
      expect(reopened.prepare("SELECT value FROM history").get()?.value).toBe("existing")
      reopened.exec("INSERT INTO history VALUES ('after-move')")
    } finally { reopened.close() }
    expect(existsSync(join(target, "threads", side + ".sqlite"))).toBe(false)
    expect(existsSync(join(primary, "threads", side + ".sqlite"))).toBe(false)
  } finally {
    closeThreadStorageRegistry()
    vi.unstubAllEnvs()
    rmSync(fixture, { recursive: true, force: true })
  }
}, 120_000)
