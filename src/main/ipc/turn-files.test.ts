import { beforeEach, afterEach, describe, expect, it, vi } from "vitest"
import { DatabaseSync } from "node:sqlite"
import fs, {
  appendFile,
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
  lstat
} from "node:fs/promises"
import { constants, ftruncateSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { EventEmitter, once } from "node:events"
import { Worker } from "node:worker_threads"
import path from "node:path"
import { execFileSync } from "node:child_process"
import type { IpcMain, IpcMainInvokeEvent } from "electron"
import ts from "typescript"
import type { TurnFileItem, TurnFileToolReview } from "../../shared/turn-file-changes"
import { INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX } from "../../shared/graph-transcript-boundary"
import { buildMessageSameRoleDuplicateId } from "../../shared/message-role-collision"
import { getWorkerToolUiKey, resolveToolResultOwnership } from "../../shared/tool-result-ownership"
import { beginGitCheckoutWrite } from "../services/git-worktree-write-gate"
import { withFileOperation } from "../agent/file-operation-lock"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { runGitProcessTree } from "../services/git-graph-process"
import { findProtectedMarketRoot, MARKET_CONTENT_MARKER } from "../services/market-content"
import { TRUSTED_TOOL_FILE_PREVIEW_MAX_SOURCES, TURN_FILES_SCHEMA } from "../services/turn-file-schema"
import { getArchivedToolFile, getHistoricalReplacementCounts } from "../services/turn-file-client"
import { THREAD_INCARNATION_METADATA_KEY } from "../services/thread-incarnation"
import { findArchivedToolFiles, type ArchivedToolOccurrence } from "../services/turn-file-tool-history"
import { resolveTrustedToolFilePreviewSource } from "../services/trusted-tool-file-preview"
import {
  fileGuard,
  filePathGuard,
  historicalReplacementCounts,
  readCompactWriteTargets,
  savedPatch,
  storeObservation,
  TurnFileVerificationTimeoutError,
  verifyTurnFileCapture
} from "../services/turn-file-store"
import { registerTurnFileHandlers } from "./turn-files"
import { withThreadRunMutationLock } from "./thread-run-mutation-lock"

let db: DatabaseSync
let adapter: NativeSqliteAdapter
let root: string
let trashDirectory: string | undefined
let busy = false
let historyAccess = true
let stopping: Promise<void> | undefined
type WaitForLiveToolResult = NonNullable<Parameters<typeof registerTurnFileHandlers>[4]>
let waitForLiveToolResult: WaitForLiveToolResult | undefined
let threadMetadata: Record<string, unknown>
const fileActionMocks = vi.hoisted(() => ({
  showSaveDialog: vi.fn(),
  showItemInFolder: vi.fn(),
  openPath: vi.fn(async (_file: string) => ""),
  trashItem: vi.fn<(file: string) => Promise<void>>(),
  openIde: vi.fn(),
  fromWebContents: vi.fn(() => ({}))
}))
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: fileActionMocks.fromWebContents },
  dialog: { showSaveDialog: fileActionMocks.showSaveDialog },
  shell: {
    showItemInFolder: fileActionMocks.showItemInFolder,
    openPath: fileActionMocks.openPath,
    trashItem: fileActionMocks.trashItem
  }
}))
vi.mock("../utils/open-in-ide", () => ({ openIde: fileActionMocks.openIde }))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    link: vi.fn(actual.link),
    lstat: vi.fn(actual.lstat),
    open: vi.fn(actual.open),
    rename: vi.fn(actual.rename),
    unlink: vi.fn(actual.unlink)
  }
})
vi.mock("../db", () => ({
  getDb: () => adapter,
  getThreadCore: () => ({ created_at: 1, metadata: JSON.stringify(threadMetadata) })
}))
vi.mock("../services/git-graph-process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/git-graph-process")>()
  return { ...actual, runGitProcessTree: vi.fn(actual.runGitProcessTree) }
})
vi.mock("../services/turn-file-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/turn-file-client")>()),
  getArchivedToolFile: vi.fn(async (thread: string, turn: string, occurrence: ArchivedToolOccurrence) =>
    findArchivedToolFiles(adapter, thread, turn, [occurrence])[0]
  ),
  getCompactWriteTargets: (thread: string, calls: Parameters<typeof readCompactWriteTargets>[2], cutoff: number) =>
    Promise.resolve(readCompactWriteTargets(db, thread, calls, cutoff)),
  getHistoricalReplacementCounts: vi.fn((thread: string, turn: string, id?: number) =>
    historicalReplacementCounts(db, thread, turn, { id })
  ),
  getTurnPatch: (thread: string, turn: string, id: number) => savedPatch(db, thread, turn, id)
}))
vi.mock("../services/trusted-tool-file-preview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/trusted-tool-file-preview")>()),
  resolveTrustedToolFilePreviewSource: vi.fn()
}))
type Handler = (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
const sender = Object.assign(new EventEmitter(), { id: 1 })
const event = { sender } as unknown as IpcMainInvokeEvent
const itWithBackup = it.skipIf(process.platform === "win32")
function invoke(action: string, ...args: unknown[]) {
  return Promise.resolve().then(() =>
    handlers.get("turnFiles:" + action)!(event, "session", ...args)
  )
}

async function changedFiles() {
  const chunks = await invoke("workspaceStatus", "changes") as string[]
  const rows = chunks.flatMap(chunk => chunk.split("\0").filter(Boolean))
  return Object.fromEntries(rows.map(row => [row.slice(1), row[0]]))
}
async function record(
  name: string,
  before: string | null,
  after: string,
  turn = "one",
  mode?: number,
  edit?: { call: string; capturedAt: number }
) {
  const target = path.join(root, name)
  if (before !== null && (await readFile(target, "utf8").catch(() => null)) !== before) {
    await writeFile(target, before)
  }
  const physicalRoot = await realpath(root)
  const event = randomUUID()
  db.prepare("INSERT INTO turn_file_capture_events(thread,turn,event,state) VALUES ('session', ?, ?, 'pending')").run(
    turn,
    event
  )
  await writeFile(target, after, { mode })

  await storeObservation(db, {
    thread: "session",
    turn,
    incarnation: "1",
    root,
    path: name,
    before: before === null ? null : Buffer.from(before),
    after: Buffer.from(after),
    event,
    physicalRoot,
    edit
  })
}
function git(...args: string[]) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
}
function initializeDatabase(file: string) {
  db = new DatabaseSync(file)
  db.exec(`CREATE TABLE threads(thread_id TEXT,created_at INTEGER,metadata TEXT);
    INSERT INTO threads VALUES ('session',1,'{}');
    CREATE TABLE thread_messages(thread_id TEXT, message_id TEXT, role TEXT, ordinal INTEGER);
    CREATE TABLE thread_graph_transcript_boundaries(thread_id TEXT, graph_user_id TEXT, ordinal INTEGER);`)
  db.exec(TURN_FILES_SCHEMA)
  adapter = new NativeSqliteAdapter(db)
}

function useDiskDatabase() {
  const file = path.join(root, "history.sqlite")
  db.close()
  initializeDatabase(file)
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000")
  return file
}

async function holdWriteLock(file: string) {
  const writer = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads")
    const db = new (require("node:sqlite").DatabaseSync)(workerData)
    db.exec("BEGIN IMMEDIATE")
    parentPort.postMessage("locked")
    parentPort.once("message", () => setTimeout(() => {
      db.close()
      parentPort.close()
    }, 650))
  `, { eval: true, workerData: file })
  await once(writer, "message")
  const started = performance.now()
  const timer = new Promise<number>((resolve) =>
    setTimeout(() => resolve(performance.now() - started), 25)
  )
  writer.postMessage("release")
  return { writer, timer }
}

async function moveToFixtureTrash(file: string) {
  trashDirectory ??= await mkdtemp(path.join(tmpdir(), "turn-rewind-trash-"))
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  await actual.rename(file, path.join(trashDirectory, path.basename(file)))
}

beforeEach(async () => {
  busy = false
  historyAccess = true
  stopping = undefined
  waitForLiveToolResult = undefined
  trashDirectory = undefined
  fileActionMocks.trashItem.mockReset().mockImplementation(moveToFixtureTrash)
  root = await realpath(await mkdtemp(path.join(tmpdir(), "turn-rewind-")))
  threadMetadata = { workspacePath: root }
  initializeDatabase(":memory:")
  registerTurnFileHandlers(
    {
      handle: (channel: string, handler: Handler) => {
        handlers.set(channel, handler)
      }
    } as IpcMain,
    (e, t) => historyAccess && e === event && t === "session",
    () => busy,
    () => stopping,
    (...args) => waitForLiveToolResult?.(...args),
    e => e === event
  )
})
afterEach(async () => {
  db.close()
  await rm(root, { recursive: true, force: true })
  if (trashDirectory) await rm(trashDirectory, { recursive: true, force: true })
})

it("accepts a compact capture preference only from the trusted renderer as a boolean", () => {
  const update = handlers.get("turnFiles:setCompactEditCapture")!
  expect(() => update({ ...event } as IpcMainInvokeEvent, true)).toThrow()
  expect(() => update(event, "false")).toThrow()
  expect(() => update(event, false)).not.toThrow()
})

it("uses the current authorized workspace file for document and editor actions", async () => {
  const filePath = path.join(root, "report.txt")
  await writeFile(filePath, "current version")
  const file = { path: "report.txt", currentPath: filePath }
  fileActionMocks.showItemInFolder.mockClear()
  fileActionMocks.openPath.mockClear()
  fileActionMocks.openIde.mockClear()
  await expect(invoke("fileAction", { ...file, action: "reveal" })).resolves.toBe(true)
  expect(fileActionMocks.showItemInFolder).toHaveBeenCalledExactlyOnceWith(filePath)
  await expect(invoke("fileAction", { ...file, action: "open-default" })).resolves.toBe(true)
  expect(fileActionMocks.openPath).toHaveBeenCalledExactlyOnceWith(filePath)
  fileActionMocks.openIde.mockResolvedValueOnce({ mode: "workspace+file" })
  await expect(invoke("fileAction", { ...file, action: "open-in-ide", editor: "vscode" })).resolves.toBe(true)
  expect(fileActionMocks.openIde).toHaveBeenCalledExactlyOnceWith({
    ide: "vscode", workspacePath: root, filePath
  }, { noShell: true })
  const needsExecutable = { status: "needs-executable-path", message: "请选择 IDE 的 .exe 文件完整路径。" }
  fileActionMocks.openIde.mockResolvedValueOnce(needsExecutable)
  await expect(invoke("fileAction", { ...file, action: "open-in-ide", editor: "vscode" })).resolves.toEqual(needsExecutable)
  fileActionMocks.openIde.mockResolvedValueOnce({ mode: "workspace" })
  await expect(invoke("fileAction", { ...file, action: "open-in-ide", editor: "vscode" }))
    .rejects.toThrow("已在 IDE 中打开工作区，未能打开此文件")

  const executable = path.join(root, "run.cmd")
  await writeFile(executable, "echo no")
  await expect(invoke("fileAction", { path: "run.cmd", currentPath: executable, action: "open-default" }))
    .rejects.toThrow("只能在应用内预览")
  expect(fileActionMocks.openPath).toHaveBeenCalledTimes(1)
})

it("saves current raw bytes under the selected name and keeps the source untouched", async () => {
  const filePath = path.join(root, "report.bin")
  const copy = path.join(root, "copy.bin")
  const bytes = Buffer.from([255, 0, 13, 10, 128])
  await writeFile(filePath, bytes)
  const action = { path: "report.bin", currentPath: filePath, action: "save-as" }
  fileActionMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: copy })
  await expect(invoke("fileAction", action)).resolves.toBe(true)
  expect(await readFile(copy)).toEqual(bytes)
  expect(await readFile(filePath)).toEqual(bytes)

  await writeFile(copy, "previous file")
  fileActionMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: copy })
  await expect(invoke("fileAction", action)).resolves.toBe(true)
  expect(await readFile(copy)).toEqual(bytes)

  const canceled = path.join(root, "canceled.bin")
  fileActionMocks.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: canceled })
  await expect(invoke("fileAction", action)).resolves.toBe(false)
  await expect(lstat(canceled)).rejects.toMatchObject({ code: "ENOENT" })

  const alias = path.join(root, "alias.bin")
  await link(filePath, alias)
  fileActionMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: alias })
  await expect(invoke("fileAction", action)).rejects.toThrow("选择其他位置")
  expect((await lstat(alias, { bigint: true })).ino).toEqual((await lstat(filePath, { bigint: true })).ino)
  expect(await readFile(filePath)).toEqual(bytes)
})

it("saves a new copy on a volume without hard links", async () => {
  const filePath = path.join(root, "report.txt")
  const copy = path.join(root, "copy.txt")
  await writeFile(filePath, "workspace version")
  fileActionMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: copy })
  await vi.mocked(link).withImplementation(async () => {
    throw Object.assign(new Error("Hard links unavailable"), { code: "ENOTSUP" })
  }, async () => {
    await expect(invoke("fileAction", { path: "report.txt", currentPath: filePath, action: "save-as" }))
      .resolves.toBe(true)
  })
  expect(await readFile(copy, "utf8")).toBe("workspace version")
  expect((await readdir(root)).sort()).toEqual(["copy.txt", "report.txt"])
})

it.each([
  { exists: false, noHardLinks: false },
  { exists: false, noHardLinks: true },
  { exists: true, noHardLinks: false }
])("preserves a concurrent destination save (exists=$exists, noHardLinks=$noHardLinks)", async ({ exists, noHardLinks }) => {
  const filePath = path.join(root, "report.txt")
  const copy = path.join(root, "copy.txt")
  const userSave = "independent user save"
  await writeFile(filePath, "workspace version")
  if (exists) {
    await writeFile(copy, "-".repeat(userSave.length))
    await utimes(copy, 1, 1)
  }
  fileActionMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: copy })
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  async function saveCopy() {
    await vi.mocked(open).withImplementation(async (target, flags, mode) => {
      const handle = await actual.open(target, flags, mode)
      if (typeof target === "string" && target.endsWith(".part")) {
        await writeFile(copy, userSave, { flag: exists ? "w" : "wx" })
      }
      return handle
    }, async () => {
      await expect(invoke("fileAction", { path: "report.txt", currentPath: filePath, action: "save-as" }))
        .rejects.toThrow("目标位置的文件已变化")
    })
  }
  if (noHardLinks) {
    await vi.mocked(link).withImplementation(async () => {
      throw Object.assign(new Error("Hard links unavailable"), { code: "ENOTSUP" })
    }, saveCopy)
  } else {
    await saveCopy()
  }
  expect(await readFile(copy, "utf8")).toBe(userSave)
  expect(await readFile(filePath, "utf8")).toBe("workspace version")
  expect((await readdir(root)).sort()).toEqual(["copy.txt", "report.txt"])
})

it("denies file actions outside the current workspace and rechecks ownership during save", async () => {
  const workspace = path.join(root, "workspace")
  await mkdir(workspace)
  threadMetadata = { workspacePath: workspace }
  const filePath = path.join(workspace, "report.txt")
  const outside = path.join(root, "outside.txt")
  await writeFile(filePath, "workspace")
  await writeFile(outside, "outside")
  const file = { path: "report.txt", currentPath: filePath, action: "reveal" }
  await expect(invoke("fileAction", { ...file, currentPath: outside })).rejects.toThrow("工作区已切换")
  await expect(invoke("fileAction", { ...file, path: "../outside.txt" })).rejects.toThrow("无效的文件操作")
  if (process.platform !== "win32") {
    const alias = path.join(workspace, "alias.txt")
    await symlink(outside, alias)
    await expect(invoke("fileAction", { ...file, path: "alias.txt", currentPath: alias }))
      .rejects.toThrow("不是独立的普通文件")
  }
  const otherThread = Promise.resolve().then(() => handlers.get("turnFiles:fileAction")!(event, "btw-other", file))
  await expect(otherThread).rejects.toThrow("无法访问此会话的文件历史")
  const destination = path.join(workspace, "would-save.txt")
  fileActionMocks.showSaveDialog.mockImplementationOnce(async () => {
    threadMetadata = { workspacePath: root }
    return { canceled: false, filePath: destination }
  })
  await expect(invoke("fileAction", { ...file, action: "save-as" })).rejects.toThrow("工作区已变化")
  await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" })
})

it("marks files with an unmerged Git index as modified", async () => {
  git("init", "-q")
  await writeFile(path.join(root, "content"), "unmerged\n")
  const oid = git("hash-object", "-w", "content")
  const stages = { UU: [1, 2, 3], AA: [2, 3], DD: [1], AU: [2], UA: [3], UD: [1, 2], DU: [1, 3] }
  const index = Object.entries(stages).flatMap(([file, entries]) =>
    entries.map(stage => `100644 ${oid} ${stage}\t${file}\n`)).join("")
  execFileSync("git", ["update-index", "--index-info"], { cwd: root, input: index })
  expect(await invoke("workspaceStatus", Object.keys(stages))).toEqual({
    UU: "M", AA: "M", DD: "M", AU: "M", UA: "M", UD: "M", DU: "M"
  })
})

it("confirms workspace file spelling without confusing separate names", async () => {
  const original = path.join(root, "Report.txt")
  const renamed = path.join(root, "report.txt")
  await writeFile(original, "tracked spelling")
  await rename(original, path.join(root, "temporary.txt"))
  await rename(path.join(root, "temporary.txt"), renamed)
  const sameEntry = await lstat(original).then(() => true, () => false)
  const aliases = await invoke("workspaceStatusPathSpellings", ["Report.txt", "report.txt", "absent.txt"])
  expect(aliases).toEqual(sameEntry && (process.platform === "darwin" || process.platform === "win32")
    ? { "Report.txt": "report.txt" } : {})
  if (!sameEntry) {
    await writeFile(original, "distinct file")
    expect(await invoke("workspaceStatusPathSpellings", ["Report.txt", "report.txt"])).toEqual({})
  }
  await expect(invoke("workspaceStatusPathSpellings", ["../outside.txt"])).rejects.toThrow("无效的文件路径列表")
})

it("reads workspace Git status for only the literal files requested inside a subdirectory", async () => {
  git("init")
  const workspace = path.join(root, "workspace")
  const modified = path.join("nested", "原文.txt")
  const added = "新增.txt"
  const intent = "intent.txt"
  const untracked = "[草稿]-e\u0301.txt"
  const posixLiteral = process.platform === "win32" ? [] : ["a\\b[glob]*?.txt", ":literal\nfile.txt"]
  const deleted = path.join("nested", "已删除.txt")
  await mkdir(path.join(workspace, "nested"), { recursive: true })
  await writeFile(path.join(workspace, modified), "before\n")
  await writeFile(path.join(workspace, deleted), "before\n")
  git("add", "--", "workspace/nested")
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "base")
  await writeFile(path.join(workspace, modified), "after\n")
  await unlink(path.join(workspace, deleted))
  await writeFile(path.join(workspace, added), "added\n")
  git("add", "--", "workspace/新增.txt")
  await writeFile(path.join(workspace, intent), "intent\n")
  git("add", "-N", "--", "workspace/intent.txt")
  await writeFile(path.join(workspace, untracked), "untracked\n")
  for (const name of posixLiteral) await writeFile(path.join(workspace, name), "untracked literal\n")
  await writeFile(path.join(workspace, "ignore-me.txt"), "unrequested\n")
  await writeFile(path.join(workspace, "nested", "another.txt"), "unrequested\n")
  await mkdir(path.join(workspace, "[目录]"))
  await writeFile(path.join(workspace, "[目录]", "deep.txt"), "unrequested\n")
  await writeFile(path.join(root, "outside.txt"), "outside\n")
  threadMetadata = { workspacePath: workspace }
  const index = await readFile(path.join(root, ".git", "index"))

  expect(await invoke("workspaceStatus", [modified, added, intent, deleted, untracked, ...posixLiteral, "nested", "missing.txt"]))
    .toEqual({ [modified]: "M", [added]: "A", [intent]: "A", [deleted]: "D", [untracked]: "U",
      ...Object.fromEntries(posixLiteral.map((name) => [name, "U"])) })
  expect(await invoke("workspaceStatus", ["nested", "[目录]"])).toEqual({})
  expect(await invoke("workspaceStatus", [])).toEqual({})
  await writeFile(path.join(workspace, ".gitignore"), "ignored.txt\n")
  await writeFile(path.join(workspace, "ignored.txt"), "ignored")
  expect(await changedFiles()).toEqual({
    [modified.split(path.sep).join("/")]: "M", [added]: "A", [intent]: "A", [deleted.split(path.sep).join("/")]: "D",
    [process.platform === "darwin" ? untracked.normalize("NFC") : untracked]: "U",
    ...Object.fromEntries(posixLiteral.map(name => [name, "U"])),
    ".gitignore": "U", "ignore-me.txt": "U", "nested/another.txt": "U", "[目录]/deep.txt": "U"
  })
  expect(await readFile(path.join(root, ".git", "index"))).toEqual(index)
})

it("reads ordinary side-tree status without starting a named Git clean filter", async () => {
  git("init")
  const workspace = path.join(root, "workspace")
  await mkdir(workspace)
  const filtered = "filtered.txt"
  const ordinary = ["plain.txt", "enabled.txt", "disabled.txt"]
  await writeFile(path.join(root, ".gitattributes"),
    "filtered.txt filter=fixture\nenabled.txt filter\ndisabled.txt -filter\n")
  git("config", "filter.fixture.clean", "printf ran >> filter-invocations && cat")
  for (const file of [filtered, ...ordinary]) await writeFile(path.join(workspace, file), "before\n")
  git("add", "--", ".gitattributes", "workspace")
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "base")
  const invocations = path.join(root, "filter-invocations")
  expect(await readFile(invocations, "utf8")).toContain("ran")
  await unlink(invocations)

  // Change just the timestamp, which normally makes Git invoke the clean filter.
  await utimes(path.join(workspace, filtered), 10, 10)
  for (const file of ordinary) await writeFile(path.join(workspace, file), "changed\n")
  threadMetadata = { workspacePath: workspace }
  const gitCalls = vi.mocked(runGitProcessTree).mock.calls.length
  expect(await invoke("workspaceStatus", [filtered, ...ordinary]))
    .toEqual({ "plain.txt": "M", "enabled.txt": "M", "disabled.txt": "M" })
  const [statusArgs] = vi.mocked(runGitProcessTree).mock.calls.slice(gitCalls).find(([args]) => args.includes("status"))!
  expect(statusArgs.some(arg => arg.includes(filtered))).toBe(false)
  expect(await changedFiles()).toEqual(Object.fromEntries(ordinary.map(name => [name, "M"])))
  await expect(lstat(invocations)).rejects.toMatchObject({ code: "ENOENT" })

  await writeFile(path.join(workspace, filtered), "staged edit\n")
  git("add", "--", "workspace/filtered.txt")
  await unlink(invocations)
  await mkdir(path.join(workspace, "nested"))
  await writeFile(path.join(workspace, "nested", filtered), "new file\n")
  const nested = path.join("nested", filtered)
  const index = await readFile(path.join(root, ".git", "index"))
  expect(await invoke("workspaceStatus", [filtered, nested])).toEqual({ [filtered]: "M", [nested]: "U" })
  expect(await changedFiles()).toEqual({
    ...Object.fromEntries(ordinary.map(name => [name, "M"])), [filtered]: "M", ["nested/" + filtered]: "U"
  })
  expect(await readFile(path.join(root, ".git", "index"))).toEqual(index)
  await expect(lstat(invocations)).rejects.toMatchObject({ code: "ENOENT" })
})

it("returns large changed-file lists in independently decodable chunks", async () => {
  const names = Array.from({ length: 2049 }, (_, index) => `文件 ${index}\n说明.txt`)
  await vi.mocked(runGitProcessTree).withImplementation(async args => {
    if (args.includes("rev-parse")) return "true\n"
    if (args.includes("ls-files")) return names.join("\0") + "\0"
    return ""
  }, async () => {
    const chunks = await invoke("workspaceStatus", "changes") as string[]
    expect(chunks.map(chunk => chunk.split("\0").slice(0, -1).length)).toEqual([2048, 1])
    expect(chunks.join("")).toBe(names.map(name => "U" + name + "\0").join(""))
  })
})

it("reads every exact badge with at most four status subprocesses", async () => {
  git("init", "--quiet")
  const names = Array.from({ length: 128 }, (_, i) => `f${i}.txt`)
  const readGit = vi.mocked(runGitProcessTree)
  const actualGit = readGit.getMockImplementation()!
  let active = 0
  let peak = 0
  let statusCalls = 0
  await readGit.withImplementation(async (args, options) => {
    if (!args.includes("status")) return actualGit(args, options)
    statusCalls++
    expect(args).toContain("--untracked-files=normal")
    const specs = args.slice(args.indexOf("--") + 1)
    expect(specs).toHaveLength(32)
    const outputs = specs.filter((_, i) => i % 2 === 0).map(spec => {
      const name = spec.match(/^:\(literal,attr:!filter\)(f\d+\.txt)$/)?.[1]
      expect(name).toBeDefined()
      return ` M ${name}\0`
    })
    peak = Math.max(peak, ++active)
    await new Promise<void>(resolve => setImmediate(resolve))
    active--
    return outputs.join("")
  }, async () => {
    expect(await invoke("workspaceStatus", names)).toEqual(Object.fromEntries(names.map(name => [name, "M"])))
  })
  expect(statusCalls).toBe(8)
  expect(peak).toBe(4)
})

it("shows unstaged LFS changes without running a repository filter or listing clean checkouts", async () => {
  git("init", "--quiet")
  const workspace = path.join(root, "assets")
  await mkdir(workspace)
  const original = Buffer.alloc(8192, 17)
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(original).digest("hex")}\nsize ${original.length}\n`
  const tracked = ["changed.bin", "touched.bin", "pointer.bin", "deleted.bin"]
  for (const name of tracked) await writeFile(path.join(workspace, name), pointer)
  const withLinks = process.platform !== "win32"
  if (withLinks) {
    await mkdir(path.join(workspace, "nested"))
    await writeFile(path.join(workspace, "nested", "pointer.bin"), pointer)
    await symlink("pointer.bin", path.join(workspace, "link.bin"))
    await symlink("pointer.bin", path.join(workspace, "retarget.bin"))
  }
  git("add", "assets")
  await writeFile(path.join(root, ".gitattributes"), "*.bin filter=lfs -text\n")
  git("add", ".gitattributes")
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "base")
  git("config", "filter.lfs.clean", "printf ran >> filter-invocations && cat")
  git("config", "filter.lfs.process", "printf ran >> filter-invocations")
  await writeFile(path.join(workspace, "changed.bin"), Buffer.alloc(original.length, 19))
  await writeFile(path.join(workspace, "touched.bin"), original)
  await utimes(path.join(workspace, "pointer.bin"), 10, 10)
  await unlink(path.join(workspace, "deleted.bin"))
  await writeFile(path.join(workspace, "new.bin"), "untracked")
  threadMetadata = { workspacePath: workspace }
  const index = await readFile(path.join(root, ".git", "index"))
  expect(await changedFiles()).toEqual({ "new.bin": "U" })
  const changes: Record<string, string> = { "changed.bin": "M", "deleted.bin": "D" }
  if (withLinks) {
    await rm(path.join(workspace, "nested"), { recursive: true })
    await symlink(".", path.join(workspace, "nested"))
    await unlink(path.join(workspace, "link.bin"))
    await writeFile(path.join(workspace, "link.bin"), original)
    await unlink(path.join(workspace, "retarget.bin"))
    await symlink("changed.bin", path.join(workspace, "retarget.bin"))
    changes["nested/pointer.bin"] = "D"
    changes["link.bin"] = "M"
    changes["retarget.bin"] = "M"
  }
  expect(await invoke("workspaceStatus", "lfs")).toEqual({
    values: changes, incomplete: false
  })
  // One unreadable asset must not hide the other confirmed results.
  const openFile = vi.mocked(open)
  const realOpen = openFile.getMockImplementation()!
  await openFile.withImplementation(async (...args) => {
    if (String(args[0]).endsWith("touched.bin")) throw new Error("unavailable asset")
    return realOpen(...args)
  }, async () => {
    expect(await invoke("workspaceStatus", "lfs")).toEqual({
      values: changes, incomplete: true
    })
  })
  expect(await readFile(path.join(root, ".git", "index"))).toEqual(index)
  await expect(lstat(path.join(root, "filter-invocations"))).rejects.toMatchObject({ code: "ENOENT" })
})

it("skips clean LFS content reads for an older same-second stat and verifies racy or coarse timestamps", async () => {
  git("init", "--quiet")
  git("config", "filter.lfs.clean", "")
  git("config", "filter.lfs.process", "")
  git("config", "filter.lfs.required", "false")
  const asset = path.join(root, "asset.bin")
  const index = path.join(root, ".git", "index")
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 8192\n`
  const seconds = 1_700_000_000
  const nanosecondsPerSecond = 1_000_000_000n
  const openFile = vi.mocked(open)

  async function expectStatus(values: Record<string, string>, readAsset: boolean) {
    openFile.mockClear()
    await expect(invoke("workspaceStatus", "lfs")).resolves.toEqual({ values, incomplete: false })
    expect(openFile.mock.calls.some(([file]) => String(file).endsWith("asset.bin"))).toBe(readAsset)
  }

  await writeFile(asset, pointer)
  await utimes(asset, seconds + 0.25, seconds + 0.25)
  git("add", "asset.bin")
  await writeFile(path.join(root, ".gitattributes"), "*.bin filter=lfs -text\n")
  await utimes(index, seconds + 0.75, seconds + 0.75)
  const [fileStat, indexStat] = await Promise.all([lstat(asset, { bigint: true }), lstat(index, { bigint: true })])
  const debug = git("ls-files", "--debug", "asset.bin")
  const hasMatchingSubseconds = (label: string, time: bigint) => {
    const nanos = time % nanosecondsPerSecond
    return nanos !== 0n && debug.includes(`${label}: ${time / nanosecondsPerSecond}:${nanos}\n`)
  }
  const precise = fileStat.dev === indexStat.dev && indexStat.mtimeNs % nanosecondsPerSecond !== 0n &&
    hasMatchingSubseconds("mtime", fileStat.mtimeNs) && hasMatchingSubseconds("ctime", fileStat.ctimeNs)
  await expectStatus({}, !precise)

  await utimes(index, seconds + 0.25, seconds + 0.25)
  await expectStatus({}, true)
  await writeFile(asset, pointer.replace("size 8192", "size 8193"))
  await utimes(asset, seconds + 0.25, seconds + 0.25)
  await utimes(index, seconds + 0.75, seconds + 0.75)
  await expectStatus({ "asset.bin": "M" }, true)

  await writeFile(asset, pointer)
  await utimes(asset, seconds, seconds)
  git("add", "asset.bin")
  await utimes(index, seconds + 0.75, seconds + 0.75)
  await expectStatus({}, true)
})

it("does not run a Git clean filter assigned after checking attributes", async () => {
  git("init")
  const changing = "changing.txt"
  const ordinary = "ordinary.txt"
  const attributes = path.join(root, ".gitattributes")
  const invocations = path.join(root, "filter-invocations")
  git("config", "filter.fixture.clean", "printf ran >> filter-invocations && cat")
  for (const file of [changing, ordinary]) await writeFile(path.join(root, file), "before\n")
  git("add", "--", changing, ordinary)
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "base")
  for (const file of [changing, ordinary]) await writeFile(path.join(root, file), "changed\n")

  const readGit = vi.mocked(runGitProcessTree)
  const runGit = readGit.getMockImplementation()!
  let changed = false
  await readGit.withImplementation(async (args, options) => {
    const output = await runGit(args, options)
    if (args.includes("check-attr")) {
      await writeFile(attributes, "changing.txt filter=fixture\n")
      changed = true
    }
    return output
  }, async () => {
    expect(await invoke("workspaceStatus", [changing, ordinary])).toEqual({ [ordinary]: "M" })
  })
  expect(changed).toBe(true)
  await expect(lstat(invocations)).rejects.toMatchObject({ code: "ENOENT" })
})

it("batches long Windows Git status arguments without splitting any file's pathspecs", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  const shortPaths = Array.from({ length: 128 }, (_, index) => `suite${index}/file.txt`)
  const directory = Array.from({ length: 36 }, () => "nested directory for feature previews").join("/")
  const longPaths = shortPaths.map(file => `${directory}/${file}`)
  const readGit = vi.mocked(runGitProcessTree)
  const start = readGit.mock.calls.length
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  try {
    await readGit.withImplementation(async (args, options) => {
      if (args[2] === "rev-parse") return "true\n\n"
      if (args[2] === "check-attr") return options.input!.split("\0").filter(Boolean)
        .map(file => `${file}\0filter\0unspecified\0`).join("")
      const minCommandLength = ["git", ...args].join(" ").length + 1
      if (minCommandLength > 32767) throw new Error("CreateProcessW command line is too long")
      const pathspecs = args.slice(args.indexOf("--") + 1)
      const groups: string[] = []
      for (let at = 0; at < pathspecs.length; at += 2) {
        const file = pathspecs[at].slice(":(literal,attr:!filter)".length)
        expect(pathspecs.slice(at, at + 2)).toEqual([
          `:(literal,attr:!filter)${file}`, `:(glob,exclude)${file}/**`
        ])
        groups.push(`?? ${file}\0`)
      }
      return groups.join("")
    }, async () => {
      await expect(invoke("workspaceStatus", shortPaths))
        .resolves.toEqual(Object.fromEntries(shortPaths.map(file => [file, "U"])))
      expect(readGit.mock.calls.slice(start).filter(([args]) => args.includes("status"))).toHaveLength(8)
      const beforeLong = readGit.mock.calls.length
      await expect(invoke("workspaceStatus", longPaths))
        .resolves.toEqual(Object.fromEntries(longPaths.map(file => [file, "U"])))
      const calls = readGit.mock.calls.slice(beforeLong)
      expect(calls.filter(([args]) => args.includes("status")).length).toBeGreaterThan(8)
      expect(new Set(calls.map(([, options]) => options.signal)).size).toBe(1)
    })
  } finally {
    Object.defineProperty(process, "platform", platform)
  }
})

it("keeps verified file badges when a status batch times out", async () => {
  git("init", "--quiet")
  const paths = Array.from({ length: 65 }, (_, i) => `suite-${i}/file.txt`)
  for (const file of paths) {
    await mkdir(path.dirname(path.join(root, file)))
    await writeFile(path.join(root, file), "new")
  }
  threadMetadata = { workspacePath: root }
  const readGit = vi.mocked(runGitProcessTree)
  const runGit = readGit.getMockImplementation()!
  let batches = 0
  await readGit.withImplementation(async (args, options) => {
    if (args.includes("status") && ++batches === 2) throw new Error("timeout")
    return runGit(args, options)
  }, async () => {
    expect(await invoke("workspaceStatus", paths))
      .toEqual(Object.fromEntries(paths.filter((_, i) => i < 16 || i >= 32).map(file => [file, "U"])))
    expect(batches).toBe(5)
  })
})

it("leaves history capture available while two workspace Git status queries stall", async () => {
  const slow = path.join(root, "slow")
  const healthy = path.join(root, "healthy")
  const slowFile = path.join(slow, "existing.txt")
  await mkdir(slow)
  await mkdir(healthy)
  git("-C", slow, "init", "--quiet")
  await writeFile(slowFile, "data")
  await writeFile(path.join(healthy, "capture.txt"), "data")
  threadMetadata = { workspacePath: slow }

  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let waiting = 0
  async function stall() {
    if (++waiting === 2) entered.resolve()
    await release.promise
  }
  const runGit = vi.mocked(runGitProcessTree).getMockImplementation()!
  const statFile = vi.mocked(lstat).getMockImplementation()!
  vi.mocked(runGitProcessTree).mockImplementation(async (args, options) => {
    if (args[0] === "-C" && args[1] === slow && args[2] === "rev-parse") await stall()
    return runGit(args, options)
  })
  vi.mocked(lstat).mockImplementation((async (file, options) => {
    if (file === slowFile) await stall()
    return statFile(file, options)
  }) as typeof lstat)

  const statuses = Promise.all([
    invoke("workspaceStatus", ["existing.txt"]),
    invoke("workspaceStatus", ["existing.txt"])
  ])
  try {
    await entered.promise
    await expect(verifyTurnFileCapture(healthy, (verification) =>
      filePathGuard(healthy, "capture.txt", false, { verification })
    )).resolves.toMatchObject({ file: expect.any(Array) })
    // A Git child may still be in a native filesystem call after cancellation.
    await expect(statuses).resolves.toEqual([null, null])
  } finally {
    release.resolve()
    await statuses
    vi.mocked(runGitProcessTree).mockImplementation(runGit)
    vi.mocked(lstat).mockImplementation(statFile)
  }
})

it("validates workspace Git status paths and handles workspaces without a repository", async () => {
  await writeFile(path.join(root, "file.txt"), "none\n")
  expect(await invoke("workspaceStatus", ["file.txt"])).toBeNull()
  for (const paths of [
    new Array(1), Array(129).fill("file.txt"), [3], ["."], ["../outside.txt"],
    ["nested//file.txt"], [".git/index"], [path.join(root, "file.txt")], ["nul\0.txt"]
  ]) {
    await expect(invoke("workspaceStatus", paths)).rejects.toThrow("无效的文件路径列表")
  }
  git("init", "--bare", "--quiet", "bare.git")
  threadMetadata = { workspacePath: path.join(root, "bare.git") }
  expect(await invoke("workspaceStatus", [])).toBeNull()
})
it.each([["changes"], [["a.txt"]]] as const)("cancels only the matching Git status query %j and releases its listener", async (paths) => {
  git("init", "--quiet")
  const entered = Promise.withResolvers<AbortSignal>()
  const runGit = vi.mocked(runGitProcessTree)
  const original = runGit.getMockImplementation()!
  await runGit.withImplementation(async (args, options) => {
    if (!args.includes("status")) return original(args, options)
    const signal = options.signal!
    entered.resolve(signal)
    return new Promise<string>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  }, async () => {
    const pending = invoke("workspaceStatus", paths, "active-query")
    const ended = paths === "changes" ? expect(pending).rejects.toThrow() : expect(pending).resolves.toEqual({})
    const signal = await entered.promise
    await invoke("cancelStatusFilter", "earlier-query")
    expect(signal.aborted).toBe(false)
    await invoke("cancelStatusFilter", "active-query")
    await ended
    expect(signal.aborted).toBe(true)
    expect(sender.listenerCount("destroyed")).toBe(0)
  })
})
it("preserves the user's dirty preimage, counts net lines, keeps the historical patch and tolerates a second apply", async () => {
  await record("A.txt", "user\r\n", "user\r\nfirst\r\n")
  await record("A.txt", "user\r\nfirst\r\n", "user\r\nlast\r\n")
  await record("new.txt", null, "new\n")
  expect(await invoke("summaries", ["one"])).toMatchObject([{ files: 2, added: 2, removed: 0 }])
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  await expect(invoke("rewind", "one")).resolves.toEqual({
    workspacePath: root,
    paths: ["A.txt", "new.txt"]
  })
  await expect(invoke("rewind", "one")).resolves.toEqual({ workspacePath: root, paths: [] })
  expect(await readFile(path.join(root, "A.txt"), "utf8")).toBe("user\r\n")
  await expect(lstat(path.join(root, "new.txt"))).rejects.toMatchObject({ code: "ENOENT" })
  expect(await invoke("patch", "one", 1)).toContain("+last")
  expect(await invoke("summaries", ["one"])).toMatchObject([{ reverted: true }])
  const [edited, created] = await invoke("files", "one") as TurnFileItem[]
  expect(edited.recoveryPath).toBeUndefined()
  expect(created.recoveryPath).toBeUndefined()
  expect(await readdir(root)).toEqual(["A.txt"])
})

it("reviews a whole-file rewrite even when its saved counts predate the fix", async () => {
  const before = Array.from({ length: 1600 }, (_, i) => `line ${i + 1} OLD_SCOPE`).join("\r\n")
  const after = before.replaceAll("OLD_SCOPE", "NEW_SCOPE") + "\r\n"
  await record("bulk.txt", before, after)
  expect(await invoke("summaries", ["one"])).toMatchObject([{ added: 1600, removed: 1600, unknown: 0 }])
  const { applyPatch } = await import("diff")
  for (const encoding of [undefined, '["utf-8","utf-8"]', null]) {
    if (encoding !== undefined) db.prepare("UPDATE turn_file_changes SET added=NULL, removed=NULL, text_encodings=?")
      .run(encoding)
    const [file] = await invoke("files", "one") as TurnFileItem[]
    expect(file).toMatchObject({ reviewable: true, added: 1600, removed: 1600 })
    const patch = await invoke("patch", "one", file.id) as string
    expect(patch).toContain("@@ -1,1600 +1,1600 @@")
    expect(applyPatch(before, patch, { autoConvertLineEndings: false })).toBe(after)
  }
})

it("preserves shared lines in large edits and does not invent counts for unsupported historical rows", async () => {
  const before = "heading\n" + "old\n".repeat(800) + "\n".repeat(8) + "old\n".repeat(800) + "footer"
  const after = before.replaceAll("old", "new").replace("new\nnew\n", "new\n\n")
  await record("partial.txt", before, after)
  expect(await invoke("summaries", ["one"])).toMatchObject([{ added: 1600, removed: 1600 }])
  const patch = await invoke("patch", "one", 1) as string
  const { applyPatch, parsePatch } = await import("diff")
  expect(parsePatch(patch)[0].hunks).toHaveLength(2)
  expect(applyPatch(before, patch)).toBe(after)
  const blankSeparated = ("old\n".repeat(10) + "\n").repeat(160)
  const halfAsManyBlanks = ("new\n".repeat(20) + "\n").repeat(80)
  await record("separators.txt", blankSeparated, halfAsManyBlanks, "separators")
  expect(await invoke("summaries", ["separators"])).toMatchObject([{ added: 1600, removed: 1680 }])
  await record("binary.bin", "x\0one", "x\0two", "binary")
  expect(await invoke("files", "binary")).toMatchObject([{ added: null, reviewable: false }])
})

it("keeps a one-sided historical diff readable when the worker loses its time slice", async () => {
  const contents = "line\n".repeat(5000)
  await record("new.txt", null, contents)
  await record("cleared.txt", contents, "")
  let clock = Date.now()
  const now = vi.spyOn(Date, "now").mockImplementation(() => (clock += 100))
  try {
    await expect(savedPatch(db, "session", "one", 1)).resolves.toContain("@@ -0,0 +1,5000 @@")
    await expect(savedPatch(db, "session", "one", 2)).resolves.toContain("@@ -1,5000 +0,0 @@")
  } finally {
    now.mockRestore()
  }
})

it.skipIf(process.platform === "win32" || process.geteuid?.() === 0)("does not overwrite an existing file made read-only after editing", async () => {
  await record("note", "old", "new")
  const file = path.join(root, "note")
  await chmod(file, 0o444)
  try {
    expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
    await expect(invoke("rewind", "one")).rejects.toThrow()
    expect(await readFile(file, "utf8")).toBe("new")
  } finally {
    await chmod(file, 0o644)
  }
})

it.skipIf(process.platform === "win32")("can remove a newly created read-only file in a writable directory", async () => {
  await record("read-only.txt", null, "created", "one", 0o444)
  const file = path.join(root, "read-only.txt")
  expect((await lstat(file)).mode & 0o777).toBe(0o444)
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  await invoke("rewind", "one")
  await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" })
})

it("restores an empty file before undoing the turn that created it", async () => {
  const file = path.join(root, "empty.txt")
  await record("empty.txt", null, "")
  await record("empty.txt", "", "filled", "two")
  await invoke("rewind", "two")
  expect(await readFile(file, "utf8")).toBe("")
  await invoke("rewind", "one")
  await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" })
})

itWithBackup("persists the exact named backup for every file before the first rename", async () => {
  const databasePath = useDiskDatabase()
  const longName = "长".repeat(70) + ".txt"
  await record("ordinary.txt", "old ordinary", "new ordinary")
  await record(longName, "old long", "new long")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  const history = new DatabaseSync(databasePath, { readOnly: true })
  try {
    let renamed = 0
    await vi.mocked(rename).withImplementation(async (source, destination) => {
      const targetName = path.basename(String(source))
      const rows = history.prepare(
        "SELECT path,state,recovery_path FROM turn_file_changes ORDER BY path"
      ).all()
      expect(rows).toHaveLength(2)
      expect(rows.every((row) => row.state === "applying" && row.recovery_path)).toBe(true)
      expect(rows.find((row) => row.path === targetName)?.recovery_path).toBe(String(destination))
      const backupName = path.basename(String(destination))
      expect(backupName).toContain(targetName === longName ? "长".repeat(40) : targetName)
      expect(Buffer.byteLength(backupName.normalize("NFD"))).toBeLessThanOrEqual(255)
      await actual.rename(source, destination)
      renamed++
    }, () => invoke("rewind", "one"))
    expect(renamed).toBe(2)
  } finally {
    history.close()
  }
})

it("rewinds successive turns on the same file newest first", async () => {
  const file = path.join(root, "a")
  await record("a", "original", "first", "one")
  await record("a", "first", "second", "two")
  await record("a", "second", "third", "two")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  await invoke("rewind", "two")
  expect(await readFile(file, "utf8")).toBe("first")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  await invoke("rewind", "one")
  expect(await readFile(file, "utf8")).toBe("original")
})

it.each([false, true])(
  "keeps an earlier rewind available after a turn restores the same bytes (other file: %s)",
  async (anotherFile) => {
    const file = path.join(root, "a")
    await record("a", "original", "first", "one")
    await record("a", "first", "interim", "two")
    await record("a", "interim", "first", "two")
    if (anotherFile) await record("b", "old", "new", "two")
    expect(await invoke("preview", "two")).toMatchObject({
      canApply: anotherFile,
      files: expect.arrayContaining([{ path: "a", state: "ignored", reason: "没有净变化" }])
    })
    if (anotherFile) await invoke("rewind", "two")
    const identity = await fileGuard(root, "a")
    expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
    expect(await fileGuard(root, "a")).toEqual(identity)
    await invoke("rewind", "one")
    expect(await readFile(file, "utf8")).toBe("original")
  }
)

it.each(["two", "three"])(
  "keeps rewind continuity when the same file changes again in turn %s after a net-zero round",
  async (later) => {
    const file = path.join(root, "a")
    await record("a", "original", "first", "one")
    await record("a", "first", "interim", "two")
    await record("a", "interim", "first", "two")
    await record("a", "first", "last", later)
    expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
    await invoke("rewind", later)
    expect(await readFile(file, "utf8")).toBe("first")
    expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
    await invoke("rewind", "one")
    expect(await readFile(file, "utf8")).toBe("original")
  }
)

it("rewinds matching content after an atomic save following a net-zero turn", async () => {
  await record("a", "original", "first", "one")
  await record("a", "first", "interim", "two")
  await record("a", "interim", "first", "two")
  const file = path.join(root, "a")
  const replacement = path.join(root, "external")
  await writeFile(replacement, "first")
  await rename(replacement, file)
  await invoke("rewind", "one")
  expect(await readFile(file, "utf8")).toBe("original")
})

it("rewinds successive turns across a same-byte external replacement", async () => {
  const file = path.join(root, "a")
  await record("a", "original", "first", "one")
  const replacement = path.join(root, "external")
  await writeFile(replacement, "first")
  await rename(replacement, file)
  await record("a", "first", "second", "two")
  await invoke("rewind", "two")
  expect(await readFile(file, "utf8")).toBe("first")
  await invoke("rewind", "one")
  expect(await readFile(file, "utf8")).toBe("original")
})

it("does not start a rewind with a stale list while the last edit is being saved", async () => {
  await record("a", "old", "new")
  await record("b", "old", "old")
  db.exec("INSERT INTO turn_file_capture_events VALUES ('session','one','saving','pending',NULL)")
  const a = path.join(root, "a")
  const b = path.join(root, "b")
  await writeFile(b, "last edit")
  let request: Promise<unknown>
  await withFileOperation(root, a, "write", async () => {
    request = invoke("rewind", "one").catch(error => error)
    await new Promise(resolve => setImmediate(resolve))
    // The save finishes while the workspace is locked. The directory didn't change.
    db.exec(`UPDATE turn_file_changes SET result=CAST('last edit' AS BLOB) WHERE path='b';
      UPDATE turn_file_capture_events SET state='recorded' WHERE event='saving'`)
  })
  expect(await request!).toMatchObject({ message: expect.stringContaining("不完整") })
  expect(await readFile(a, "utf8")).toBe("new")
  await invoke("rewind", "one")
  expect(await readFile(a, "utf8")).toBe("old")
  expect(await readFile(b, "utf8")).toBe("old")
})

it("rejects a stale rewind if a net-zero file changes while waiting for the workspace lock", async () => {
  await record("a", "old", "new")
  await record("b", "old", "old")
  const a = path.join(root, "a")
  const b = path.join(root, "b")
  let request: Promise<unknown>
  await withFileOperation(root, b, "write", async () => {
    request = invoke("rewind", "one").catch(error => error)
    await new Promise(resolve => setImmediate(resolve))
    await record("b", "old", "end")
  })
  expect(await request!).toMatchObject({ message: "本轮文件记录已变化" })
  expect(await readFile(a, "utf8")).toBe("new")
  expect(await readFile(b, "utf8")).toBe("end")
  await invoke("rewind", "one")
  expect(await readFile(a, "utf8")).toBe("old")
  expect(await readFile(b, "utf8")).toBe("old")
})

it("records rewind intent without blocking the main thread on a SQLite writer", async () => {
  const file = useDiskDatabase()
  await record("a", "old", "new")
  const { writer, timer } = await holdWriteLock(file)
  try {
    await Promise.all([
      invoke("rewind", "one"),
      timer.then((elapsed) => {
        expect(elapsed).toBeLessThan(400)
        expect(db.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: 5000 })
      })
    ])
  } finally {
    await writer.terminate()
  }

  expect(await readFile(path.join(root, "a"), "utf8")).toBe("old")
  expect(await invoke("summaries", ["one"])).toMatchObject([{ reverted: true }])
})

itWithBackup("retries a contended rewind confirmation after the file has been published", async () => {
  const file = useDiskDatabase()
  await record("a", "old", "new")
  const target = path.join(root, "a")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  let lock: Awaited<ReturnType<typeof holdWriteLock>> | undefined
  vi.mocked(link).mockImplementationOnce(actual.link).mockImplementationOnce(async (source, destination) => {
    expect(destination).toBe(target)
    await actual.link(source, destination)
    lock = await holdWriteLock(file)
  })

  try {
    await invoke("rewind", "one")
    expect(lock).toBeDefined()
    expect(await lock!.timer).toBeLessThan(400)
    expect(db.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: 5000 })
    expect(await readFile(target, "utf8")).toBe("old")
    expect(await invoke("summaries", ["one"])).toMatchObject([{ reverted: true }])
  } finally {
    await lock?.writer.terminate()
  }
})

it("reads the final file record when stop clears renderer loading before the tool settles", async () => {
  let finish!: () => void
  stopping = new Promise<void>((resolve) => { finish = resolve })
  const result = invoke("summaries", ["one"])
  await record("last.txt", null, "saved\n")
  finish()
  expect(await result).toMatchObject([{ files: 1, added: 1, incomplete: false }])
})

it("rewinds an in-workspace basename beginning with two dots", async () => {
  await record("..notes.txt", "before", "after")
  await invoke("rewind", "one")
  expect(await readFile(path.join(root, "..notes.txt"), "utf8")).toBe("before")
})

it("keeps the recorded line counts when a newer turn evicts the file images", async () => {
  db.prepare("UPDATE threads SET metadata=? WHERE thread_id='session'").run(JSON.stringify(threadMetadata))
  await record("old.txt", "old\n", "new\nextra\n")
  await record("empty.txt", null, "", "empty-creation")
  expect(await invoke("preview", "empty-creation")).toMatchObject({ canApply: true })
  await record("restored.txt", "", "edited\n", "rewound")
  await record("removed.txt", null, "created\n", "rewound")
  await invoke("rewind", "rewound")
  db.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1023)
    INSERT INTO turn_file_changes(thread,turn,root,path,note,shell,bytes,result)
    SELECT 'session','other','/tmp',printf('file-%d',i),'',0,0,x'' FROM seq`)
  await record("recent.txt", null, "recent\n", "latest")
  expect(await invoke("summaries", ["one"])).toMatchObject([{ added: 2, removed: 1, unknown: 0 }])
  expect(await invoke("files", "one")).toMatchObject([{ reviewable: false, note: "历史快照已清理" }])
  await expect(invoke("patch", "one", 1)).rejects.toThrow("历史快照已清理")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  expect(await invoke("preview", "empty-creation")).toMatchObject({ canApply: false })
  expect(db.prepare("SELECT count(*) AS n FROM turn_file_changes WHERE result IS NOT NULL").get()).toEqual({ n: 1024 })
  expect(await invoke("files", "rewound")).toMatchObject([
    { path: "removed.txt", currentPath: path.join(root, "removed.txt"), reviewable: false },
    { path: "restored.txt", currentPath: path.join(root, "restored.txt"), reviewable: false }
  ])
})

it("returns a single summary at the latest guided message and keeps its original file owner", async () => {
  db.prepare("INSERT INTO turn_file_guidance VALUES ('session','one','first-guide')").run()
  await record("first.txt", null, "first\n")
  db.prepare("UPDATE turn_file_guidance SET last_guide='last-guide' WHERE thread='session'").run()
  await record("last.txt", null, "last\n")

  expect(await invoke("summaries", ["one", "first-guide"])).toEqual([])
  const expected = [{ turnId: "one", anchorUserId: "last-guide", files: 2, added: 2, removed: 0 }]
  expect(await invoke("summaries", ["one", "first-guide", "last-guide"])).toMatchObject(expected)
  // A restored history window may contain the final guide but omit the initiating message.
  expect(await invoke("summaries", ["last-guide"])).toMatchObject(expected)
  await invoke("rewind", "one")
  expect(await invoke("summaries", ["last-guide"])).toMatchObject([{ ...expected[0], reverted: true }])
})

it("retrieves the summary for the user immediately before a restored page", async () => {
  db.exec(`INSERT INTO thread_messages VALUES
    ('session','one','user',10), ('session','alpha','user',11), ('session','guide','user',11),
    ('session','first-on-page','tool',100), ('session','final','assistant',101),
    ('session','notification','assistant',103), ('session','next','user',104),
    ('other','foreign-page','assistant',105);`)
  db.exec("INSERT INTO turn_file_guidance VALUES ('session','one','guide')")
  await record("page.txt", null, "saved\n")
  const expected = { turnId: "one", anchorUserId: "guide", files: 1, added: 1 }

  expect(await invoke("summaries", [], "first-on-page")).toMatchObject([
    { ...expected, leadingMessageId: "first-on-page" }
  ])
  const completePage = await invoke("summaries", ["guide"], "first-on-page") as unknown[]
  expect(completePage).toMatchObject([expected])
  expect(completePage[0]).not.toHaveProperty("leadingMessageId")
  db.prepare("INSERT INTO thread_graph_transcript_boundaries VALUES ('session',?,102)")
    .run(`${INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX}detached`)
  expect(await invoke("summaries", [], "first-on-page")).toMatchObject([
    { ...expected, notificationBoundary: { ordinal: 102, lastOwnedMessageId: "final" } }
  ])
  expect(await invoke("summaries", [], "notification")).toEqual([])
  expect(await invoke("summaries", [], "next")).toEqual([])
  expect(await invoke("summaries", [], "foreign-page")).toEqual([])
  await expect(invoke("summaries", [], { messageId: "first-on-page" })).rejects.toThrow("无效的分页起始消息")
})

it("bounds the final guide at its detached notification and leaves unrelated or unmarked boundaries alone", async () => {
  db.exec(`INSERT INTO thread_messages VALUES
    ('session','one','user',0), ('session','before-first-guide','assistant',1),
    ('session','last-guide','user',2), ('session','interim','assistant',4),
    ('session','final','assistant',5), ('session','report','assistant',7),
    ('session','next','user',8), ('session','next-answer','assistant',9),
    ('session','later','user',10), ('session','later-answer','assistant',11);`)
  const reserve = db.prepare("INSERT INTO thread_graph_transcript_boundaries VALUES ('session',?,?)")
  reserve.run("legacy-goal-boundary", 3)
  reserve.run(`${INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX}first`, 6)
  reserve.run("unmarked-boundary", 12)
  db.prepare("INSERT INTO turn_file_guidance VALUES ('session','one','last-guide')").run()
  // A search page may have the final guide without the original user message.
  await record("first.txt", null, "first\n")
  await record("second.txt", null, "second\n", "next")
  await record("third.txt", null, "third\n", "later")
  const summaries = await invoke("summaries", ["last-guide", "next", "later"]) as Array<{
    turnId: string
    notificationBoundary?: unknown
  }>
  expect(new Map(summaries.map(({ turnId, notificationBoundary }) => [turnId, notificationBoundary])))
    .toEqual(new Map([
      ["one", { ordinal: 6, lastOwnedMessageId: "final" }],
      ["next", undefined],
      ["later", undefined]
    ]))
})
it("keeps the current-file shortcut with the recorded workspace after a managed session moves", async () => {
  await record("same.txt", "first project\n", "edited in first project\n")
  const bind = db.prepare("UPDATE threads SET metadata=? WHERE thread_id='session'")
  bind.run(JSON.stringify({ workspacePath: root }))
  const [file] = await invoke("files", "one") as TurnFileItem[]
  expect(file.currentPath).toBe(path.join(root, "same.txt"))

  const other = path.join(root, "other-project")
  await mkdir(other)
  await writeFile(path.join(other, "same.txt"), "second project\n")
  bind.run(JSON.stringify({ workspacePath: other }))
  expect(await invoke("files", "one")).toMatchObject([{ id: file.id, currentPath: null, reviewable: true }])
  expect(await invoke("patch", "one", file.id)).toContain("+edited in first project")
})

describe("saved tool file review", () => {
  const reviewTime = 1_700_000_000_000

  function addMessage(id: string, role: string, ordinal: number, callId?: string, filePath?: string, toolName = "edit_file") {
    const calls = role === "assistant" && callId
      ? JSON.stringify([{ id: callId, name: toolName, args: { path: filePath } }]) : null
    db.prepare(`INSERT INTO thread_messages(thread_id,message_id,role,ordinal,tool_calls_json,tool_call_id,created_at)
      VALUES ('session',?,?,?,?,?,?)`)
      .run(id, role, ordinal, calls, role === "tool" ? callId ?? null : null, reviewTime + ordinal * 1000)
  }

  function confirmEdit(callId: string, file: string, requestOrdinal: number) {
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValueOnce({
      id: "source-" + callId, threadId: "session", toolCallId: callId, toolName: "edit_file",
      operation: "edit", filePath: path.join(root, file), updatedAt: reviewTime + requestOrdinal * 1000 + 500
    })
  }

  beforeEach(() => {
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReset().mockReturnValue(null)
    db.exec("ALTER TABLE thread_messages ADD COLUMN tool_calls_json TEXT")
    db.exec("ALTER TABLE thread_messages ADD COLUMN tool_call_id TEXT")
    db.exec("ALTER TABLE thread_messages ADD COLUMN is_error INTEGER")
    db.exec("ALTER TABLE thread_messages ADD COLUMN status TEXT")
    db.exec("ALTER TABLE thread_messages ADD COLUMN created_at INTEGER")
    db.exec(`
      ALTER TABLE thread_messages ADD COLUMN provider_source_id TEXT;
      ALTER TABLE thread_messages ADD COLUMN provider_occurrence INTEGER;
      ALTER TABLE thread_messages ADD COLUMN stream_authority INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE thread_messages ADD COLUMN content_json TEXT;
      ALTER TABLE thread_messages ADD COLUMN name TEXT;
      ALTER TABLE thread_messages ADD COLUMN reasoning TEXT;
      ALTER TABLE thread_messages ADD COLUMN goal_id TEXT;
      ALTER TABLE thread_messages ADD COLUMN active_window_id TEXT;
      CREATE UNIQUE INDEX message_id_lookup ON thread_messages(thread_id, message_id);
      CREATE TABLE thread_message_fragment_states (
        thread_id TEXT, message_id TEXT, PRIMARY KEY(thread_id, message_id)
      );
      CREATE TABLE trusted_tool_file_preview_sources (
        thread_id TEXT, tool_call_id TEXT, file_path_key TEXT, source_id TEXT,
        tool_name TEXT, operation TEXT, file_path TEXT, updated_at INTEGER,
        PRIMARY KEY(thread_id, tool_call_id, file_path_key)
      );
      CREATE INDEX idx_trusted_tool_file_preview_sources_updated
        ON trusted_tool_file_preview_sources(updated_at);`)
    db.exec(`CREATE INDEX idx_thread_messages_role_order
      ON thread_messages(thread_id, role, ordinal DESC, created_at DESC, message_id DESC);
      CREATE INDEX idx_thread_messages_tool_call_order
      ON thread_messages(thread_id, tool_call_id, ordinal) WHERE role='tool' AND tool_call_id IS NOT NULL`)
    addMessage("one", "user", 1)
  })

  it("batches actual write targets and skips requests without an unambiguous successful receipt", async () => {
    const addReceipt = (call: string, file: string, ordinal: number) => {
      const target = path.join(root, file)
      db.prepare(`INSERT INTO trusted_tool_file_preview_sources
        VALUES ('session', ?, ?, ?, 'edit_file', 'edit', ?, ?)`)
        .run(call, target, randomUUID(), target, reviewTime + ordinal * 1000 + 500)
    }
    addMessage("first", "assistant", 2, "edit-one", "requested.txt")
    addMessage("first-result", "tool", 3, "edit-one")
    addReceipt("edit-one", "actual.txt", 2)
    addMessage("second", "assistant", 4, "edit-two", "other.txt")
    addMessage("second-result", "tool", 5, "edit-two")
    addReceipt("edit-two", "actual.txt", 4)
    addMessage("reused-first", "assistant", 6, "reused", "requested.txt")
    addMessage("reused-second", "assistant", 7, "reused", "requested.txt")
    addMessage("reused-result", "tool", 8, "reused")
    addReceipt("reused", "second-actual.txt", 7)
    addMessage("failed", "assistant", 9, "failed-call", "requested.txt")
    addMessage("failed-result", "tool", 10, "failed-call")
    addReceipt("failed-call", "ignored.txt", 9)
    db.exec("UPDATE thread_messages SET status='error' WHERE message_id='failed-result'")
    addMessage("nested", "assistant", 11, "outer", "requested.txt")
    db.prepare("UPDATE thread_messages SET tool_calls_json=? WHERE message_id='nested'").run(
      JSON.stringify([{ id: "outer", name: "edit_file", args: [{ id: "inner", name: "edit_file" }] }])
    )
    addMessage("nested-result", "tool", 12, "inner")
    addReceipt("inner", "ignored.txt", 11)
    const calls = [
      ["first", "edit-one"], ["second", "edit-two"], ["first", "edit-two"],
      ["reused-first", "reused"], ["reused-second", "reused"], ["failed", "failed-call"],
      ["nested", "inner"]
    ]
    const clock = vi.spyOn(Date, "now").mockReturnValue(reviewTime + 20_000)
    try {
      addReceipt("edit-one", "old.txt", -24 * 60 * 60)
      expect(await invoke("compactWriteTargets", calls)).toEqual([
        path.join(root, "actual.txt"), path.join(root, "actual.txt"), null,
        null, path.join(root, "second-actual.txt"), null, null
      ])
      addReceipt("edit-one", "still-current.txt", 1)
      expect(await invoke("compactWriteTargets", [["first", "edit-one"]])).toEqual([null])
      addMessage("extra-result", "tool", 13, "reused")
      expect(await invoke("compactWriteTargets", [["reused-second", "reused"]])).toEqual([null])
      await expect(invoke("compactWriteTargets", new Array(1))).rejects.toThrow("无效的文件工具列表")
      await expect(invoke("compactWriteTargets", [["first", "bad\0id"]])).rejects.toThrow("无效的文件工具列表")
      await expect(handlers.get("turnFiles:compactWriteTargets")!(event, "other-thread", calls))
        .rejects.toThrow("无法访问此会话的文件历史")
    } finally {
      clock.mockRestore()
    }
  })

  it("only shows retained batch preview receipts at the global source cutoff", () => {
    const evictedPath = path.resolve(root, "..", "evicted.txt")
    const retainedPath = path.resolve(root, "..", "retained.txt")
    addMessage("edit-calls", "assistant", 2)
    db.prepare("UPDATE thread_messages SET tool_calls_json=? WHERE message_id='edit-calls'").run(JSON.stringify([
      { id: "evicted", name: "edit_file", args: { path: evictedPath } },
      { id: "retained", name: "edit_file", args: { path: retainedPath } }
    ]))
    addMessage("evicted-result", "tool", 3, "evicted")
    addMessage("retained-result", "tool", 4, "retained")

    const updatedAt = reviewTime + 2500
    const addReceipt = db.prepare(`INSERT INTO trusted_tool_file_preview_sources
      VALUES ('session', ?, ?, ?, 'edit_file', 'edit', ?, ?)`)
    addReceipt.run("evicted", evictedPath, randomUUID(), evictedPath, updatedAt)
    addReceipt.run("retained", retainedPath, randomUUID(), retainedPath, updatedAt)
    db.prepare(`WITH RECURSIVE newer(n) AS (
      VALUES(1) UNION ALL SELECT n+1 FROM newer WHERE n<?
    ) INSERT INTO trusted_tool_file_preview_sources
      SELECT 'other-thread', 'newer-'||n, ?, 'source-'||n, 'edit_file', 'edit', ?, ? FROM newer`
    ).run(TRUSTED_TOOL_FILE_PREVIEW_MAX_SOURCES - 1, retainedPath, retainedPath, updatedAt)

    expect(readCompactWriteTargets(db, "session", [
      ["edit-calls", "evicted"], ["edit-calls", "retained"]
    ], reviewTime)).toEqual([null, retainedPath])
    expect(db.prepare("SELECT count(*) AS total FROM trusted_tool_file_preview_sources").get()?.total)
      .toBe(TRUSTED_TOOL_FILE_PREVIEW_MAX_SOURCES + 1)
  })

  it("distinguishes successive edit counts and patches from the net file changes", async () => {
    addMessage("first", "assistant", 2, "edit-first", "requested.txt")
    addMessage("first-result", "tool", 3, "edit-first")
    addMessage("second", "assistant", 4, "edit-second", "requested.txt")
    addMessage("second-result", "tool", 5, "edit-second")
    await record("actual.txt", "start\n", "middle\n", "one", undefined, {
      call: "edit-first", capturedAt: reviewTime + 2_250
    })
    // A concurrent writer can take the lock immediately after COMMIT.
    // The first committed version of the event must already include its counts.
    db.exec(`CREATE TEMP TRIGGER check_edit_counts AFTER UPDATE OF state ON turn_file_capture_events
      WHEN NEW.state='recorded' AND NEW.edit_counts IS NULL
      BEGIN SELECT RAISE(ABORT, 'missing counts at publication'); END`)
    await record("actual.txt", "middle\n", "final\nextra\n", "one", undefined, {
      call: "edit-second", capturedAt: reviewTime + 4_250
    })
    confirmEdit("edit-first", "actual.txt", 2)
    expect(await invoke("reviewForTool", "first", "edit-first")).toMatchObject({
      file: { path: "actual.txt", added: 2, removed: 1 },
      editCounts: { added: 1, removed: 1 }
    })
    confirmEdit("edit-first", "actual.txt", 2)
    expect(await invoke("reviewForTool", "first", "edit-first", true)).toMatchObject({
      editPatch: [{ oldStart: 1, newStart: 1, lines: ["-start", "+middle"] }]
    })
    confirmEdit("edit-second", "actual.txt", 4)
    expect(await invoke("reviewForTool", "second", "edit-second", true)).toMatchObject({
      file: { path: "actual.txt", added: 2, removed: 1 },
      editCounts: { added: 2, removed: 1 },
      editPatch: [{ oldStart: 1, newStart: 1, lines: ["-middle", "+final", "+extra"] }]
    })
    confirmEdit("edit-second", "actual.txt", 4)
    expect(await invoke("reviewForTool", "second", "edit-second")).not.toHaveProperty("editPatch")
    await expect(invoke("reviewForTool", "second", "edit-second", "yes")).rejects.toThrow("无效的差异选项")
    db.exec(`UPDATE turn_file_capture_events
      SET edit_counts=json_set(edit_counts,'$.capturedAt',0)
      WHERE json_extract(edit_counts,'$.call')='edit-second'`)
    confirmEdit("edit-second", "actual.txt", 4)
    const stale = await invoke("reviewForTool", "second", "edit-second", true)
    expect(stale).not.toHaveProperty("editCounts")
    expect(stale).not.toHaveProperty("editPatch")
  })

  it.each(["traditional", "mixed"])("keeps the net diff out of an individual review of %s edit history", async (history) => {
    const file = "same.txt"
    const context = Array.from({ length: 8 }, (_, index) => `context-${index}\n`).join("")
    const original = `OLD\n${context}OLD\nEND\n`
    const first = `OLD\n${context}BLOCKED\nEND\n`
    const second = `NEW\n${context}BLOCKED\nEND\n`
    const final = `OLD\n${context}NEW\nEND\n`
    const changes = [
      { call: "move-match", before: original, after: first, oldString: "OLD\nEND", newString: "BLOCKED\nEND" },
      { call: "legacy-edit", before: first, after: second, oldString: "OLD", newString: "NEW" },
      { call: "swap-match", before: second, after: final, oldString: second, newString: final }
    ]
    const updateCall = db.prepare("UPDATE thread_messages SET tool_calls_json=? WHERE message_id=?")
    for (const [index, change] of changes.entries()) {
      const ordinal = index * 2 + 2
      addMessage(change.call, "assistant", ordinal, change.call, file)
      addMessage(change.call + "-result", "tool", ordinal + 1, change.call)
      updateCall.run(JSON.stringify([{
        id: change.call, name: "edit_file",
        args: { path: file, old_string: change.oldString, new_string: change.newString }
      }]), change.call)
      const capture = history === "mixed" && change.call !== "legacy-edit"
        ? { call: change.call, capturedAt: reviewTime + ordinal * 1000 + 250 } : undefined
      await record(file, change.before, change.after, "one", undefined, capture)
    }

    const [archived] = await invoke("files", "one") as TurnFileItem[]
    expect(archived).toMatchObject({ path: file, added: 1, removed: 1, reviewable: true })
    const net = await invoke("patch", "one", archived.id)
    // The net hunk contains the legacy edit's submitted replacement only at the other location.
    expect(net).toContain("@@ -7,5 +7,5 @@")
    expect(net).toContain("-OLD\n+NEW\n END\n")

    const trustedPreviewPath = path.join(root, file)
    confirmEdit("legacy-edit", file, 4)
    expect(await invoke("reviewForTool", "legacy-edit", "legacy-edit")).toEqual({ trustedPreviewPath })
    confirmEdit("legacy-edit", file, 4)
    expect(await invoke("reviewForTool", "legacy-edit", "legacy-edit", true)).toEqual({ trustedPreviewPath })

    if (history === "mixed") {
      confirmEdit("swap-match", file, 6)
      expect(await invoke("reviewForTool", "swap-match", "swap-match", true)).toMatchObject({
        editCounts: { added: 2, removed: 2 },
        editPatch: [
          { oldStart: 1, newStart: 1, lines: expect.arrayContaining(["-NEW", "+OLD"]) },
          { oldStart: 7, newStart: 7, lines: expect.arrayContaining(["-BLOCKED", "+NEW"]) }
        ]
      })
    }
  })

  it("shows single creation counts after switching from detailed to compact without attributing later edits to creation", async () => {
    await record("check.yaml", "before\n", "during\n")
    await record("demo_a.py", null, "value = 17\n")
    await record("demo_c.md", null, "# D17\n")
    addMessage("create", "assistant", 2, "write", "requested.txt", "write_file")
    addMessage("written", "tool", 3, "write")
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue({
      id: "source-write", threadId: "session", toolCallId: "write", toolName: "write_file",
      operation: "write", filePath: path.join(root, "demo_c.md"), updatedAt: reviewTime + 2_500
    })
    const review = (expanded?: true) => invoke("reviewForTool", "create", "write", expanded)
    for (const expanded of [undefined, true] as const) {
      expect(await review(expanded)).toMatchObject({
        file: { path: "demo_c.md" }, editCounts: { added: 1, removed: 0 }
      })
    }
    await record("demo_c.md", "# D17\n", "# D17\nsecond\n")
    const changed = await review()
    expect(changed).toMatchObject({ file: { added: 2, removed: 0 } })
    expect(changed).not.toHaveProperty("editCounts")
  })

  it.each([false, true])("returns the edit and turn diff, with the creation preview retained when it fits (%s)", async (large) => {
    addMessage("create", "assistant", 2, "first-write", "requested.txt", "write_file")
    addMessage("written", "tool", 3, "first-write")
    addMessage("replace", "assistant", 4, "first-edit", "actual.txt")
    addMessage("replaced", "tool", 5, "first-edit")
    const prefix = large ? "x".repeat(110 * 1024) + "\n" : ""
    await record("actual.txt", null, prefix + "initial\n", "one", undefined, {
      call: "first-write", capturedAt: reviewTime + 2_250
    })
    await record("actual.txt", prefix + "initial\n", prefix + "final\n", "one", undefined, {
      call: "first-edit", capturedAt: reviewTime + 4_250
    })
    db.prepare("UPDATE thread_messages SET content_json=? WHERE message_id='written'")
      .run(JSON.stringify("Successfully wrote to 'actual.txt'"))
    const archivedPath = path.join(root, "actual.txt")
    expect(await invoke("compactWriteTargets", [["create", "first-write"]]))
      .toEqual([archivedPath])
    if (large) {
      expect(await invoke("reviewForTool", "create", "first-write")).toEqual({ archivedPath })
      expect(await invoke("reviewForTool", "create", "first-write", true)).toEqual({ archivedPath })
    }
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValueOnce({
      id: "source-write", threadId: "session", toolCallId: "first-write", toolName: "write_file",
      operation: "write", filePath: path.join(root, "actual.txt"), updatedAt: reviewTime + 2_500
    })
    const write = await invoke("reviewForTool", "create", "first-write", true) as TurnFileToolReview
    expect(write.file).toMatchObject({ path: "actual.txt", added: large ? 2 : 1, removed: 0 })
    if (large) expect(write.editPatch).toBeUndefined()
    else expect(write.editPatch).toMatchObject([{ lines: ["+initial"] }])
    confirmEdit("first-edit", "actual.txt", 4)
    expect(await invoke("reviewForTool", "replace", "first-edit", true)).toMatchObject({
      editPatch: [{ lines: expect.arrayContaining(["-initial", "+final"]) }]
    })
    const net = await invoke("patch", "one", write.file.id)
    expect(net).toContain("+final")
    expect(net).not.toContain("initial")
    db.prepare("UPDATE turn_file_changes SET result=NULL, edit_patches=NULL, note='历史快照已清理' WHERE id=?")
      .run(write.file.id)
    expect(await invoke("reviewForTool", "create", "first-write", true)).toEqual({ archivedPath })
  })

  it("keeps the individual patch after a later edit returns the file to its original contents", async () => {
    addMessage("first", "assistant", 2, "edit-first", "same.txt")
    addMessage("first-result", "tool", 3, "edit-first")
    addMessage("second", "assistant", 4, "edit-second", "requested.txt")
    addMessage("second-result", "tool", 5, "edit-second")
    await record("same.txt", "start\n", "middle\n", "one", undefined, {
      call: "edit-first", capturedAt: reviewTime + 2_250
    })
    await record("same.txt", "middle\n", "start\n", "one", undefined, {
      call: "edit-second", capturedAt: reviewTime + 4_250
    })
    confirmEdit("edit-second", "same.txt", 4)
    expect(await invoke("reviewForTool", "second", "edit-second", true)).toMatchObject({
      file: { added: 0, removed: 0 },
      editPatch: [{ oldStart: 1, newStart: 1, lines: ["-middle", "+start"] }]
    })
    const resultContent = db.prepare("UPDATE thread_messages SET content_json=? WHERE message_id='second-result'")
    const success = JSON.stringify("Successfully replaced 1 occurrence(s) in 'same.txt'")
    resultContent.run(success)
    db.prepare("UPDATE thread_messages SET content_json=? WHERE message_id='first-result'").run(success)
    const actualPath = path.join(root, "same.txt")
    // After the preview grant expires the exact archived edit still identifies the file.
    db.prepare(`INSERT INTO trusted_tool_file_preview_sources
      VALUES ('session', 'edit-second', ?, ?, 'edit_file', 'edit', ?, ?)`)
      .run(actualPath, randomUUID(), actualPath, reviewTime + 4_500)
    const summaryPaths = () => invoke("compactWriteTargets", [["second", "edit-second"], ["first", "edit-first"]])
    expect(await summaryPaths()).toEqual([actualPath, actualPath])
    const stats = await invoke("reviewForTool", "second", "edit-second")
    expect(stats).toMatchObject({
      file: { added: 0, removed: 0 }, hasEditPatch: true,
      editCounts: { added: 1, removed: 1 }
    })
    expect(stats).not.toHaveProperty("editPatch")
    expect(stats).not.toHaveProperty("trustedPreviewPath")
    threadMetadata = { workspacePath: path.join(root, "another-workspace") }
    const historical = await invoke("reviewForTool", "second", "edit-second", true)
    expect(historical).toMatchObject({
      file: { added: 0, removed: 0 },
      archivedPath: path.join(root, "same.txt"),
      editPatch: [{ oldStart: 1, newStart: 1, lines: ["-middle", "+start"] }]
    })
    expect(historical).not.toHaveProperty("trustedPreviewPath")
    resultContent.run(JSON.stringify("Error editing file 'same.txt'"))
    expect(await invoke("reviewForTool", "second", "edit-second", true)).toBeNull()
    expect(await summaryPaths()).toEqual([null, actualPath])
    resultContent.run(success)
    db.exec(`UPDATE thread_messages SET tool_calls_json=json_insert(tool_calls_json,'$[#]',json('{"id":"child","name":"task"}'))
             WHERE message_id='second'`)
    expect(await invoke("reviewForTool", "second", "edit-second", true)).toBeNull()
    expect(await summaryPaths()).toEqual([null, actualPath])
    db.exec("UPDATE thread_messages SET tool_calls_json=json_remove(tool_calls_json,'$[#-1]') WHERE message_id='second'")
    addMessage("retry-without-result", "assistant", 3, "edit-second", "other.txt")
    expect(await invoke("reviewForTool", "second", "edit-second", true)).toBeNull()
    expect(await summaryPaths()).toEqual([null, actualPath])
  })

  it("finds a saved edit before, between or after guidance without moving the summary anchor", async () => {
    addMessage("before", "assistant", 2, "edit-first", "first.txt")
    addMessage("result-first", "tool", 3, "edit-first")
    addMessage("first-guide", "user", 4)
    addMessage("between", "assistant", 5, "edit-between", "between.txt")
    addMessage("result-between", "tool", 6, "edit-between")
    addMessage("last-guide", "user", 7)
    addMessage("after", "assistant", 8, "edit-last", "last.txt")
    addMessage("result-last", "tool", 9, "edit-last")
    db.exec("INSERT INTO turn_file_guidance VALUES ('session','one','last-guide')")
    await record("first.txt", null, "first\n")
    await record("between.txt", null, "between\n")
    await record("last.txt", null, "last\n")

    expect(await invoke("summaries", [], "before")).toEqual([])
    expect(await invoke("summaries", ["last-guide"])).toMatchObject([{ turnId: "one", files: 3 }])
    for (const [message, call, file, ordinal] of [
      ["before", "edit-first", "first.txt", 2],
      ["between", "edit-between", "between.txt", 5],
      ["after", "edit-last", "last.txt", 8]
    ] as const) {
      confirmEdit(call, file, ordinal)
      expect(await invoke("reviewForTool", message, call)).toMatchObject({
        turn: "one", file: { path: file, currentPath: path.join(root, file) }
      })
    }
  })

  it("preserves an edit before guidance when its exact streamed result is replayed", async () => {
    const call = "edit-before-guide"
    const result = `run-${randomUUID()}-tool-${call}`
    const replay = buildMessageSameRoleDuplicateId(result, "tool")
    const actualPath = path.join(root, "actual.txt")
    addMessage("before-guide", "assistant", 2, call, "requested.txt")
    addMessage(result, "tool", 3, call)
    addMessage("guide", "user", 4)
    addMessage(replay, "tool", 5, call)
    db.prepare(`UPDATE thread_messages SET provider_source_id=?, provider_occurrence=?,
      stream_authority=?, content_json='"edited"', name='edit_file' WHERE message_id=?`)
      .run(result, 1, 1, result)
    db.prepare(`UPDATE thread_messages SET provider_source_id=?, provider_occurrence=2,
      content_json='"edited"', name='edit_file' WHERE message_id=?`).run(result, replay)
    db.exec("INSERT INTO turn_file_guidance VALUES ('session','one','guide')")
    await record("actual.txt", "start\n", "middle\n", "one", undefined, {
      call, capturedAt: reviewTime + 2_250
    })
    db.prepare(`INSERT INTO trusted_tool_file_preview_sources
      VALUES ('session', ?, ?, ?, 'edit_file', 'edit', ?, ?)`)
      .run(call, actualPath, randomUUID(), actualPath, reviewTime + 2_500)
    const clock = vi.spyOn(Date, "now").mockReturnValue(reviewTime + 10_000)
    const calls = [["before-guide", call]]
    try {
      confirmEdit(call, "actual.txt", 2)
      expect(await invoke("reviewForTool", "before-guide", call, true)).toMatchObject({
        file: { path: "actual.txt", currentPath: actualPath },
        editCounts: { added: 1, removed: 1 },
        editPatch: [{ lines: ["-start", "+middle"] }]
      })
      expect(await invoke("compactWriteTargets", calls)).toEqual([actualPath])

      db.prepare("UPDATE thread_messages SET stream_authority=1 WHERE message_id=?").run(replay)
      expect(await invoke("reviewForTool", "before-guide", call, true)).toBe("ambiguous")
      expect(await invoke("compactWriteTargets", calls)).toEqual([null])

      db.prepare("UPDATE thread_messages SET stream_authority=0, content_json='\"different\"' WHERE message_id=?")
        .run(replay)
      expect(await invoke("reviewForTool", "before-guide", call, true)).toBe("ambiguous")
      expect(await invoke("compactWriteTargets", calls)).toEqual([null])
    } finally {
      clock.mockRestore()
    }
  })

  it("only uses a reused read receipt for its own successful tool occurrence", async () => {
    addMessage("read-a", "assistant", 2, "same", "A.txt", "read_file")
    addMessage("result-a", "tool", 3, "same")
    addMessage("two", "user", 4)
    addMessage("read-b", "assistant", 5, "same", "B-requested.txt", "read_file")
    addMessage("result-b", "tool", 6, "same")
    const actualPath = path.join(root, "outside", "B.txt")
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue({
      id: "new-read-receipt", threadId: "session", toolCallId: "same", toolName: "read_file",
      operation: "read", filePath: actualPath, updatedAt: reviewTime + 5500
    })

    expect(await invoke("reviewForTool", "read-a", "same")).toBe("ambiguous")
    // Completed reads return a path receipt without querying historical diffs.
    db.exec("DROP TABLE turn_file_changes")
    stopping = new Promise(() => {})
    expect(await invoke("reviewForTool", "read-b", "same")).toEqual({ trustedPreviewPath: actualPath })
    db.prepare("UPDATE thread_messages SET created_at=? WHERE message_id='result-a'").run(reviewTime + 5500)
    expect(await invoke("reviewForTool", "read-a", "same")).toBe("ambiguous")
    expect(await invoke("reviewForTool", "read-b", "same")).toBe("ambiguous")
    db.prepare("UPDATE thread_messages SET created_at=? WHERE message_id='result-a'").run(reviewTime + 3000)
    db.exec("UPDATE thread_messages SET is_error=1 WHERE message_id='result-b'")
    expect(await invoke("reviewForTool", "read-b", "same")).toBe("ambiguous")
  })

  it.each([["write_file", "write"], ["edit_file", "edit"]] as const)(
    "opens the verified external file for only the latest sequential %s with the same ID", async (name, operation) => {
      const outside = path.join(path.dirname(root), "external-notes.txt")
      addMessage("first", "assistant", 2, "same", outside, name)
      addMessage("result-a", "tool", 3, "same")
      addMessage("next", "user", 4)
      addMessage("second", "assistant", 5, "same", outside, name)
      addMessage("result-b", "tool", 6, "same")
      vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue({
        id: "latest", threadId: "session", toolCallId: "same", toolName: name, operation,
        filePath: outside, updatedAt: reviewTime + 5500
      })
      db.prepare(`INSERT INTO trusted_tool_file_preview_sources
        VALUES ('session','same',?,'latest',?,?,?,?)`)
        .run(outside, name, operation, outside, reviewTime + 5500)
      const summaryPaths = () => readCompactWriteTargets(db, "session", [
        ["first", "same"], ["second", "same"]
      ], reviewTime)
      expect(await invoke("reviewForTool", "first", "same")).toBe("ambiguous")
      expect(await invoke("reviewForTool", "second", "same")).toEqual({ trustedPreviewPath: outside })
      expect(summaryPaths()).toEqual([null, outside])
      db.exec("UPDATE thread_messages SET created_at='invalid' WHERE message_id='result-b'")
      expect(await invoke("reviewForTool", "second", "same")).toBe("ambiguous")
      expect(summaryPaths()).toEqual([null, null])
      db.prepare("UPDATE thread_messages SET created_at=? WHERE message_id='result-b'").run(reviewTime + 6000)
      db.prepare("UPDATE thread_messages SET created_at=? WHERE message_id='result-a'").run(reviewTime + 5000)
      expect(await invoke("reviewForTool", "second", "same")).toBe("ambiguous")
      expect(summaryPaths()).toEqual([null, null])
      db.prepare("UPDATE thread_messages SET created_at=? WHERE message_id='result-a'").run(reviewTime + 3000)
      addMessage("z-unknown-call", "assistant", 5)
      db.exec("UPDATE thread_messages SET tool_calls_json='{' WHERE message_id='z-unknown-call'")
      expect(await invoke("reviewForTool", "second", "same")).toBe("ambiguous")
      expect(summaryPaths()).toEqual([null, null])
      db.exec("DELETE FROM thread_messages WHERE message_id='z-unknown-call'")
      db.prepare("UPDATE thread_messages SET tool_calls_json=? WHERE message_id='second'")
        .run(JSON.stringify([{ id: "same", name }, { id: "same" }]))
      expect(await invoke("reviewForTool", "second", "same")).toBe("ambiguous")
      expect(summaryPaths()).toEqual([null, null])
    }
  )

  it.each([
    { previousResultTime: reviewTime + 3000, verified: true },
    { previousResultTime: reviewTime + 8500, verified: false },
    { previousResultTime: null, verified: false }
  ])("checks every older reused read result for nonoverlapping evidence ($previousResultTime)", async ({
    previousResultTime, verified
  }) => {
    for (const [ordinal, id] of [[2, "first"], [5, "second"], [8, "third"]] as const) {
      if (ordinal !== 2) addMessage(`user-${id}`, "user", ordinal - 1)
      addMessage(`read-${id}`, "assistant", ordinal, "reused", "requested.txt", "read_file")
      addMessage(`result-${id}`, "tool", ordinal + 1, "reused")
    }
    addMessage("unrelated-result", "tool", 3, "other-call")
    db.prepare("UPDATE thread_messages SET created_at=? WHERE message_id='unrelated-result'").run(reviewTime + 8500)
    db.prepare("UPDATE thread_messages SET created_at=? WHERE message_id='result-first'").run(previousResultTime)
    const actualPath = path.join(root, "outside", "actual.txt")
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue({
      id: "latest-read", threadId: "session", toolCallId: "reused", toolName: "read_file",
      operation: "read", filePath: actualPath, updatedAt: reviewTime + 8500
    })

    expect(await invoke("reviewForTool", "read-third", "reused")).toEqual(
      verified ? { trustedPreviewPath: actualPath } : "ambiguous"
    )
    expect(await invoke("reviewForTool", "read-first", "reused")).toBe("ambiguous")
  })

  function setLiveTranscript(messages: Array<{
    id: string; role: "assistant" | "tool"; tool_call_id?: string; tool_calls?: { id: string }[]
  }>, boundary = 1) {
    // Bind the production wait to a physical-run fixture without starting Electron.
    const source = ts.createSourceFile("agent.ts", readFileSync("src/main/ipc/agent.ts", "utf8"), ts.ScriptTarget.Latest, true)
    const waitDeclaration = source.statements.find((statement) =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === "waitForLiveToolResultForPreview"
    )!
    const code = ts.transpileModule(waitDeclaration.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    }).outputText
    const pending = { messages, timer: true, filePreviewFlushed: undefined as PromiseWithResolvers<void> | undefined }
    const bindings = {
      turnStates: new Map([["session", { runToken: "run", userMessageId: "active-user" }]]),
      activeRuns: new Map([["session", new AbortController()]]),
      isCurrentRunMessageQueueOwner: () => true,
      pendingStreamTranscriptKey: () => "session-run",
      pendingStreamTranscriptMessages: new Map([["session-run", pending]]),
      getAbortingForegroundSettlement: () => stopping,
      streamTranscriptAssistantIdentities: new Map(),
      streamTranscriptBoundaries: new Map(),
      getMessageProviderOccurrence: () => undefined,
      getThreadTranscriptBoundaryOrdinal: () => boundary
    }
    const wait = new Function("exports", ...Object.keys(bindings),
      `${code}\nreturn exports.waitForLiveToolResultForPreview`
    )({}, ...Object.values(bindings)) as WaitForLiveToolResult
    waitForLiveToolResult = vi.fn(wait)
    return pending
  }

  it.each([
    { toolName: "read_file", operation: "read", assistantReady: false },
    { toolName: "read_file", operation: "read", assistantReady: true },
    { toolName: "write_file", operation: "write", assistantReady: true },
    { toolName: "edit_file", operation: "edit", assistantReady: true }
  ] as const)("waits for the ordinary live $toolName write (assistant ready=$assistantReady)", async ({
    toolName, operation, assistantReady
  }) => {
    if (assistantReady) addMessage("live-assistant", "assistant", 2, "live", "requested.txt", toolName)
    const isRead = operation === "read"
    const actualPath = path.join(root, "actual.txt")
    if (!isRead) {
      await record("requested.txt", "original\n", "changed by another call\n")
      await record("actual.txt", operation === "write" ? null : "original\n", "changed by the live call\n")
    }
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue({
      id: "live-receipt", threadId: "session", toolCallId: "live", toolName,
      operation, filePath: actualPath, updatedAt: reviewTime + 2500
    })
    const pending = setLiveTranscript([
      ...(assistantReady ? [] : [{ id: "live-assistant", role: "assistant" as const, tool_calls: [{ id: "live" }] }]),
      { id: "live-result", role: "tool", tool_call_id: "live" }
    ])
    const reviewPromise = invoke("reviewForTool", "live-assistant", "live")
    await Promise.resolve()
    expect(pending.filePreviewFlushed).toBeDefined()
    expect(db.prepare("SELECT 1 FROM thread_messages WHERE message_id='live-result'").get()).toBeUndefined()

    if (!assistantReady) addMessage("live-assistant", "assistant", 2, "live", "requested.txt", toolName)
    addMessage("live-result", "tool", 3, "live")
    pending.filePreviewFlushed?.resolve()
    const review = await reviewPromise
    if (isRead) expect(review).toEqual({ trustedPreviewPath: actualPath })
    else expect(review).toMatchObject({ turn: "one", file: { path: "actual.txt", currentPath: actualPath } })
    expect(waitForLiveToolResult).toHaveBeenCalledExactlyOnceWith(
      "session", "live-assistant", "live", assistantReady ? 2 : undefined, toolName !== "read_file" || !assistantReady
    )
  })

  it.each([false, true])("only waits for the current occurrence of a reused tool ID (request saved: %s)", async (saved) => {
    addMessage("old-read", "assistant", 2, "reused", "old.txt", "read_file")
    addMessage("old-result", "tool", 3, "reused")
    addMessage("unanswered", "assistant", 4, "reused", "unfinished.txt", "read_file")
    addMessage("active-user", "user", 5)
    if (saved) addMessage("new-read", "assistant", 6, "reused", "new.txt", "read_file")
    const pending = setLiveTranscript([
      ...(saved ? [] : [{ id: "new-read", role: "assistant" as const, tool_calls: [{ id: "reused" }] }]),
      { id: "new-result", role: "tool", tool_call_id: "reused" }
    ], 5)
    stopping = new Promise(() => {})
    const actualPath = path.join(root, "old.txt")
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue({
      id: "old-receipt", threadId: "session", toolCallId: "reused", toolName: "read_file",
      operation: "read", filePath: actualPath, updatedAt: reviewTime + 2500
    })

    expect(await invoke("reviewForTool", "old-read", "reused")).toEqual({ trustedPreviewPath: actualPath })
    expect(waitForLiveToolResult).not.toHaveBeenCalled()
    expect(await invoke("reviewForTool", "unanswered", "reused")).toBe("ambiguous")
    expect(await invoke("reviewForTool", "missing", "reused")).toBeNull()
    expect(pending.filePreviewFlushed).toBeUndefined()
    expect(db.prepare("SELECT 1 FROM thread_messages WHERE message_id='new-result'").get()).toBeUndefined()
  })

  it.each([true, false])("never assigns the requested file's patch to a redirected edit after its receipt expires (actual snapshot retained: %s)", async (retained) => {
    addMessage("first", "assistant", 2, "call-a", "requested.txt")
    addMessage("first-result", "tool", 3, "call-a")
    addMessage("redirected", "assistant", 4, "call-b", "requested.txt")
    addMessage("second-result", "tool", 5, "call-b")
    await record("requested.txt", "old\n", "first change\n")
    if (retained) await record("actual.txt", "old\n", "second change\n")

    confirmEdit("call-b", "actual.txt", 4)
    const fresh = await invoke("reviewForTool", "redirected", "call-b")
    expect(fresh).toMatchObject(retained
      ? { file: { path: "actual.txt" } }
      : { trustedPreviewPath: path.join(root, "actual.txt") })
    expect(await invoke("reviewForTool", "redirected", "call-b")).toBeNull()
    expect(await invoke("files", "one")).toHaveLength(retained ? 2 : 1)
  })

  it("recovers only the selected file's legacy counts for an individual tool review", async () => {
    addMessage("assistant", "assistant", 2, "edit", "selected.txt")
    addMessage("result", "tool", 3, "edit")
    confirmEdit("edit", "selected.txt", 2)
    await record("selected.txt", "selected old\n".repeat(400), "selected new\n".repeat(450))
    await record("adjacent.txt", "adjacent old\n".repeat(600), "adjacent new\n".repeat(650))
    db.exec("UPDATE turn_file_changes SET added=NULL, removed=NULL")
    const selected = db.prepare("SELECT id FROM turn_file_changes WHERE path='selected.txt'").get()!
    const adjacent = db.prepare("SELECT id FROM turn_file_changes WHERE path='adjacent.txt'").get()!
    const id = Number(selected.id)

    vi.mocked(getHistoricalReplacementCounts).mockClear()
    expect(await invoke("reviewForTool", "assistant", "edit")).toMatchObject({
      turn: "one", file: { id, added: 450, removed: 400 }
    })
    expect(getHistoricalReplacementCounts).toHaveBeenCalledExactlyOnceWith("session", "one", id)
    await expect(historicalReplacementCounts(db, "session", "one", { id })).resolves.toEqual({
      [id]: { added: 450, removed: 400 }
    })
    await expect(historicalReplacementCounts(db, "session", "one")).resolves.toEqual({
      [id]: { added: 450, removed: 400 },
      [Number(adjacent.id)]: { added: 650, removed: 600 }
    })
    await expect(historicalReplacementCounts(db, "session", "other", { id })).resolves.toEqual({})
    await expect(historicalReplacementCounts(db, "other", "one", { id })).resolves.toEqual({})

    let current = true
    const pending = historicalReplacementCounts(db, "session", "one", { id, current: () => current })
    current = false
    await expect(pending).resolves.toEqual({})
  })

  it("keeps a single traditional edit reviewable alongside repeated compact edits to another file", async () => {
    addMessage("assistant", "assistant", 2, "edit", "selected.txt")
    addMessage("result", "tool", 3, "edit")
    await record("selected.txt", "before\n", "after\n")
    await record("other.txt", "one\n", "two\n", "one", undefined, {
      call: "other-1", capturedAt: reviewTime + 4250
    })
    await record("other.txt", "two\n", "three\n", "one", undefined, {
      call: "other-2", capturedAt: reviewTime + 6250
    })
    confirmEdit("edit", "selected.txt", 2)
    expect(await invoke("reviewForTool", "assistant", "edit", true)).toMatchObject({
      turn: "one", file: { path: "selected.txt", added: 1, removed: 1 }
    })
  })

  it("preserves a short legacy UTF-16 patch without requiring historical counts", async () => {
    addMessage("assistant", "assistant", 2, "edit", "wide.txt")
    addMessage("result", "tool", 3, "edit")
    confirmEdit("edit", "wide.txt", 2)
    await record("wide.txt", "before\n", "after\n")
    const before = Buffer.from("\uFEFFbefore\n", "utf16le")
    const after = Buffer.from("\uFEFFafter\n", "utf16le")
    db.prepare(`UPDATE turn_file_changes SET original=?, result=?, bytes=?, added=NULL,
      removed=NULL, text_encodings=NULL WHERE path='wide.txt'`).run(before, after, before.length + after.length)

    vi.mocked(getHistoricalReplacementCounts).mockClear()
    const saved = await invoke("reviewForTool", "assistant", "edit") as TurnFileToolReview
    expect(saved).toMatchObject({ turn: "one", file: { path: "wide.txt", added: null, removed: null } })
    expect(getHistoricalReplacementCounts).not.toHaveBeenCalled()
    expect(await invoke("patch", "one", saved.file.id)).toContain("+after")
  })

  it("keeps a hook-adjusted saved edit after rebind without a current file shortcut", async () => {
    addMessage("assistant", "assistant", 2, "edit", "before-hook.txt")
    addMessage("result", "tool", 3, "edit")
    const receipt = {
      id: "receipt", threadId: "session", toolCallId: "edit", toolName: "edit_file",
      operation: "edit" as const, filePath: path.join(root, "after-hook.txt"), updatedAt: reviewTime + 2500
    }
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue(receipt)
    threadMetadata = { workspacePath: path.join(root, "new-project") }
    expect(await invoke("reviewForTool", "assistant", "edit")).toEqual({
      trustedPreviewPath: receipt.filePath
    })
    expect(resolveTrustedToolFilePreviewSource).toHaveBeenCalledWith("session", "edit", { cache: false })
    await record("after-hook.txt", "before\n", "historic edit\n")
    const saved = await invoke("reviewForTool", "assistant", "edit") as TurnFileToolReview
    expect(saved).toMatchObject({
      turn: "one", file: { path: "after-hook.txt", currentPath: null, added: 1, removed: 1 },
      trustedPreviewPath: receipt.filePath
    })
    expect(await invoke("patch", saved.turn, saved.file.id)).toContain("+historic edit")

    const withoutPatch = path.join(root, "other", "after-hook.txt")
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue({ ...receipt, filePath: withoutPatch })
    expect(await invoke("reviewForTool", "assistant", "edit")).toEqual({
      trustedPreviewPath: withoutPatch
    })
  })

  it("chooses the exact historical path for two Windows files with distinct casing", async () => {
    addMessage("assistant", "assistant", 2, "edit", "report.txt")
    addMessage("result", "tool", 3, "edit")
    await record("Report.txt", "upper old\n", "upper new\n")
    await record("separate.txt", "lower old\n", "lower new\n")
    // Supply two archived paths even if the host test volume cannot store both spellings.
    db.exec("UPDATE turn_file_changes SET path='report.txt' WHERE path='separate.txt'")
    confirmEdit("edit", "report.txt", 2)
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!
    Object.defineProperty(process, "platform", { ...platform, value: "win32" })
    try {
      const saved = await invoke("reviewForTool", "assistant", "edit") as TurnFileToolReview
      expect(saved.file.path).toBe("report.txt")
      expect(await invoke("patch", saved.turn, saved.file.id)).toContain("+lower new")
    } finally {
      Object.defineProperty(process, "platform", platform)
    }
  })

  it.skipIf(process.platform !== "darwin")("checks the on-disk spelling of a trusted macOS path before opening its saved diff", async () => {
    const recorded = "Report.txt"
    const alias = "report.txt"
    const recordedPath = path.join(root, recorded)
    const aliasPath = path.join(root, alias)
    addMessage("assistant", "assistant", 2, "edit", alias)
    addMessage("result", "tool", 3, "edit")
    await record(recorded, "before\n", "historic edit\n")

    // A submitted path alone cannot use the spelling fallback.
    expect(await invoke("reviewForTool", "assistant", "edit")).toBeNull()
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue({
      id: "receipt", threadId: "session", toolCallId: "edit", toolName: "edit_file",
      operation: "edit", filePath: aliasPath, updatedAt: reviewTime + 2500
    })
    if (await realpath(aliasPath).catch(() => undefined) !== recordedPath) {
      await writeFile(aliasPath, "a distinct file\n", { flag: "wx" })
      expect(await invoke("reviewForTool", "assistant", "edit")).toEqual({ trustedPreviewPath: aliasPath })
      return
    }

    threadMetadata = { workspacePath: root }
    const saved = await invoke("reviewForTool", "assistant", "edit") as TurnFileToolReview
    expect(saved).toMatchObject({
      turn: "one", file: { path: recorded, currentPath: recordedPath }, trustedPreviewPath: aliasPath
    })
    expect(await invoke("patch", saved.turn, saved.file.id)).toContain("+historic edit")

    await unlink(recordedPath)
    expect(await invoke("reviewForTool", "assistant", "edit")).toEqual({ trustedPreviewPath: aliasPath })
    const other = path.join(root, "other.txt")
    await writeFile(other, "another file\n")
    await symlink(other, aliasPath)
    expect(await invoke("reviewForTool", "assistant", "edit")).toEqual({ trustedPreviewPath: aliasPath })
  })

  it("requires the durable assistant and its own successful result before returning a receipt", async () => {
    const receipt = {
      id: "old-receipt", threadId: "session", toolCallId: "same", toolName: "edit_file",
      operation: "edit" as const, filePath: path.join(root, "previous.txt"), updatedAt: reviewTime + 2500
    }
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue(receipt)
    expect(await invoke("reviewForTool", "new-assistant", "same")).toBeNull()
    addMessage("new-assistant", "assistant", 2, "same", "requested.txt")
    expect(await invoke("reviewForTool", "new-assistant", "same")).toBeNull()
    addMessage("result", "tool", 3, "same")
    db.exec("UPDATE thread_messages SET status='error',is_error=0 WHERE message_id='result'")
    expect(await invoke("reviewForTool", "new-assistant", "same")).toBe("ambiguous")
    db.exec("UPDATE thread_messages SET status=NULL,is_error=1 WHERE message_id='result'")
    expect(await invoke("reviewForTool", "new-assistant", "same")).toBe("ambiguous")
    expect(resolveTrustedToolFilePreviewSource).not.toHaveBeenCalled()

    db.exec("UPDATE thread_messages SET is_error=0 WHERE message_id='result'")
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue({
      ...receipt, toolName: "read_file", operation: "read"
    })
    expect(await invoke("reviewForTool", "new-assistant", "same")).toBeNull()
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue(receipt)
    addMessage("two", "user", 4)
    expect(await invoke("reviewForTool", "still-not-durable", "same")).toBeNull()
    addMessage("still-not-durable", "assistant", 5, "same", "another.txt")
    expect(await invoke("reviewForTool", "still-not-durable", "same")).toBe("ambiguous")
  })

  it("opens an older saved edit while a later turn is still stopping", async () => {
    addMessage("assistant", "assistant", 2, "edit", "one.txt")
    addMessage("result", "tool", 3, "edit")
    addMessage("two", "user", 4)
    addMessage("later", "assistant", 5, "next-edit", "two.txt")
    confirmEdit("edit", "one.txt", 2)
    await record("one.txt", "before\n", "after\n")
    const settlement = Promise.withResolvers<void>()
    stopping = settlement.promise
    try {
      const review = invoke("reviewForTool", "assistant", "edit")
      const nextTick = new Promise<string>((resolve) => setImmediate(() => resolve("pending")))
      expect(await Promise.race([review, nextTick])).toMatchObject({
        turn: "one", file: { path: "one.txt" }
      })
    } finally {
      settlement.resolve()
    }
  })

  it("waits for the selected edit's pending result", async () => {
    addMessage("assistant", "assistant", 2, "edit", "one.txt")
    const settlement = Promise.withResolvers<void>()
    stopping = settlement.promise
    setLiveTranscript([])
    const review = invoke("reviewForTool", "assistant", "edit")
    const nextTick = new Promise<string>((resolve) => setImmediate(() => resolve("pending")))
    expect(await Promise.race([review, nextTick])).toBe("pending")
    addMessage("result", "tool", 3, "edit")
    confirmEdit("edit", "one.txt", 2)
    settlement.resolve()
    await expect(review).resolves.toEqual({ trustedPreviewPath: path.join(root, "one.txt") })
  })

  it("does not return a receipt when the thread changes during settlement", async () => {
    addMessage("assistant", "assistant", 2, "edit", "requested.txt")
    const settlement = Promise.withResolvers<void>()
    stopping = settlement.promise
    setLiveTranscript([])
    const review = invoke("reviewForTool", "assistant", "edit")
    await Promise.resolve()
    threadMetadata.cmb_thread_incarnation = "replacement"
    settlement.resolve()
    expect(await review).toBeNull()
    expect(resolveTrustedToolFilePreviewSource).not.toHaveBeenCalled()
  })

  it("scopes reused provider IDs to their durable messages and excludes detached notifications", async () => {
    addMessage("assistant", "assistant", 2, "same", "one.txt")
    addMessage("result", "tool", 3, "same")
    addMessage("notification", "assistant", 5, "notification-edit", "one.txt")
    addMessage("two", "user", 6)
    addMessage("next-assistant", "assistant", 7, "same", "two.txt")
    addMessage("next-result", "tool", 8, "same")
    db.prepare("INSERT INTO thread_graph_transcript_boundaries VALUES ('session',?,4)")
      .run(`${INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX}detached`)
    await record("one.txt", null, "one\n")
    await record("two.txt", null, "two\n", "two")
    threadMetadata = { workspacePath: path.join(root, "new-project") }
    const first = await invoke("reviewForTool", "assistant", "same")
    const second = await invoke("reviewForTool", "next-assistant", "same")
    expect(first).toBe("ambiguous")
    expect(second).toBe("ambiguous")
    expect(await invoke("files", "one")).toMatchObject([{ path: "one.txt", currentPath: null }])
    expect(await invoke("files", "two")).toMatchObject([{ path: "two.txt", currentPath: null }])
    expect(resolveTrustedToolFilePreviewSource).toHaveBeenCalledTimes(1)
    expect(await invoke("reviewForTool", "notification", "notification-edit")).toBeNull()
    expect(await invoke("reviewForTool", "assistant", "other")).toBeNull()
    await expect(invoke("reviewForTool", "assistant", "bad\0id")).rejects.toThrow("无效的工具调用")
    await expect(handlers.get("turnFiles:reviewForTool")!(event, "other", "assistant", "same")).rejects.toThrow("无法访问")
  })

  it("reviews an expired edit captured in the result millisecond unless another call can own it", async () => {
    const filePath = path.join(root, "actual.txt")
    const capturedAt = reviewTime + 4000
    addMessage("request", "assistant", 2, "edit", "actual.txt")
    addMessage("result", "tool", 4, "edit")
    db.prepare("UPDATE thread_messages SET content_json=? WHERE message_id='result'")
      .run(JSON.stringify(`Successfully replaced 1 occurrence(s) in '${filePath}'`))
    await record("actual.txt", "before\n", "after\n", "one", undefined, { call: "edit", capturedAt })
    // The archived capture is the only evidence after the preview receipt has gone.
    const targets = () => invoke("compactWriteTargets", [["request", "edit"]])
    const review = () => invoke("reviewForTool", "request", "edit", true)
    expect(await targets()).toEqual([filePath])
    const saved = await review()
    expect(saved).toMatchObject({ file: { path: "actual.txt" }, editPatch: [{ lines: ["-before", "+after"] }] })
    expect(saved).not.toHaveProperty("trustedPreviewPath")

    addMessage("parallel-task", "assistant", 3, "spawn", undefined, "task")
    expect(await targets()).toEqual([null])
    expect(await review()).toBeNull()
    db.exec("DELETE FROM thread_messages WHERE message_id='parallel-task'")

    db.exec(`WITH RECURSIVE tail(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM tail WHERE i<1000)
      INSERT INTO thread_messages (thread_id,message_id,role,ordinal,created_at)
      SELECT 'session','tail-' || i,'assistant',4+i,${capturedAt}+i FROM tail`)
    expect(await targets()).toEqual([null])
    expect(await review()).toBeNull()
    const setCaptureTime = db.prepare(`UPDATE turn_file_capture_events
      SET edit_counts=json_set(edit_counts,'$.capturedAt',?) WHERE thread='session' AND turn='one' AND state='recorded'`)
    setCaptureTime.run(capturedAt - 1)
    expect(await targets()).toEqual([filePath])
    expect(await review()).toMatchObject({ file: { path: "actual.txt" } })
    setCaptureTime.run(capturedAt)
    db.exec("DELETE FROM thread_messages WHERE message_id GLOB 'tail-*'")

    addMessage("another-request", "assistant", 5, "edit", "actual.txt")
    db.prepare("UPDATE thread_messages SET created_at=? WHERE message_id='another-request'").run(capturedAt)
    expect(await targets()).toEqual([null])
    expect(await review()).toBeNull()

    // A second capture must remain ambiguous even if only its timestamp precedes the result.
    await record("other.txt", "old\n", "new\n", "one", undefined, { call: "edit", capturedAt: capturedAt - 1 })
    expect(await targets()).toEqual([null])
    expect(await review()).toBeNull()
  })

  it("recovers expired edits with the same call ID in separate turns without borrowing overlapping results", async () => {
    addMessage("first", "assistant", 2, "reused-edit", "first-request.txt")
    addMessage("first-result", "tool", 3, "reused-edit")
    addMessage("guide", "user", 5)
    addMessage("second-turn", "user", 7)
    addMessage("second", "assistant", 8, "reused-edit", "second-request.txt")
    addMessage("second-result", "tool", 9, "reused-edit")
    db.exec("INSERT INTO turn_file_guidance VALUES ('session','one','guide')")
    const setResult = db.prepare("UPDATE thread_messages SET content_json=? WHERE message_id=?")
    const receipt = db.prepare(`INSERT INTO trusted_tool_file_preview_sources
      VALUES ('session','reused-edit',?,?,'edit_file','edit',?,?)`)
    const expected: string[] = []
    const calls = [["first", "reused-edit"], ["second", "reused-edit"]]
    for (const [message, turn, ordinal] of [["first", "one", 2], ["second", "second-turn", 8]] as const) {
      const file = `${message}-actual.txt`
      const filePath = path.join(root, file)
      const capturedAt = reviewTime + ordinal * 1000 + 250
      await record(file, "original\n", `${message}\n`, turn, undefined, { call: "reused-edit", capturedAt })
      setResult.run(JSON.stringify(`Successfully replaced 1 occurrence(s) in '${message}-request.txt'`), `${message}-result`)
      receipt.run(filePath, randomUUID(), filePath, capturedAt + 100)
      expected.push(filePath)
    }

    const clock = vi.spyOn(Date, "now").mockReturnValue(reviewTime + 24 * 60 * 60 * 1000 + 10_000)
    try {
      expect(await invoke("compactWriteTargets", calls)).toEqual(expected)
      for (const [message, turn] of [["first", "one"], ["second", "second-turn"]]) {
        const review = await invoke("reviewForTool", message, "reused-edit", true)
        expect(review).toMatchObject({
          turn, file: { path: `${message}-actual.txt` },
          editPatch: [{ lines: ["-original", `+${message}`] }]
        })
        expect(review).not.toHaveProperty("trustedPreviewPath")
      }

      // A result within the first turn's wrapped guidance still makes it ambiguous.
      addMessage("duplicate", "tool", 6, "reused-edit")
      expect(await invoke("compactWriteTargets", calls)).toEqual([null, expected[1]])
      expect(await invoke("reviewForTool", "first", "reused-edit", true)).toBe("ambiguous")
      db.exec("DELETE FROM thread_messages WHERE message_id='duplicate'")

      db.prepare("UPDATE thread_messages SET created_at=? WHERE message_id='second-result'").run(reviewTime + 2500)
      expect(await invoke("compactWriteTargets", calls)).toEqual([null, null])
      expect(await invoke("reviewForTool", "first", "reused-edit", true)).toBe("ambiguous")
      expect(await invoke("reviewForTool", "second", "reused-edit", true)).toBe("ambiguous")
    } finally {
      clock.mockRestore()
    }
  })

  it.each(["lost history access", "replaced thread", "worker failure"])(
    "handles %s during an archived file lookup", async (outcome) => {
      addMessage("archived-assistant", "assistant", 2, "edit", "request.txt")
      addMessage("archived-result", "tool", 3, "edit")
      const reply = Promise.withResolvers<Awaited<ReturnType<typeof getArchivedToolFile>>>()
      const entered = Promise.withResolvers<void>()
      vi.mocked(getArchivedToolFile).mockImplementationOnce(() => {
        entered.resolve()
        return reply.promise
      })

      const review = invoke("reviewForTool", "archived-assistant", "edit")
      await entered.promise
      if (outcome === "lost history access") historyAccess = false
      if (outcome === "replaced thread") threadMetadata[THREAD_INCARNATION_METADATA_KEY] = randomUUID()
      const expected = outcome === "lost history access"
        ? expect(review).rejects.toThrow("无法访问此会话的文件历史") : expect(review).resolves.toBeNull()
      if (outcome === "worker failure") reply.reject(new Error("文件历史处理超时"))
      else reply.resolve({ root, relative: "actual.txt", id: 1, patchKey: "edit",
        added: 1, removed: 1, netAdded: 1, netRemoved: 1 })
      await expected
    }
  )

  it("keeps an expired edit receipt when a detached notification reuses its call ID", async () => {
    addMessage("foreground", "assistant", 2, "shared-edit", "request.txt")
    addMessage("foreground-result", "tool", 3, "shared-edit")
    db.prepare("INSERT INTO thread_graph_transcript_boundaries VALUES ('session',?,4)")
      .run(`${INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX}report`)
    addMessage("report", "assistant", 5, "shared-edit", "report.txt")
    addMessage("report-result", "tool", 6, "shared-edit")
    const setResult = db.prepare("UPDATE thread_messages SET content_json=? WHERE message_id=?")
    setResult.run(JSON.stringify("Successfully replaced 1 occurrence(s) in 'request.txt'"), "foreground-result")
    setResult.run(JSON.stringify("Successfully replaced 1 occurrence(s) in 'report.txt'"), "report-result")
    const capturedAt = reviewTime + 2250
    const filePath = path.join(root, "actual.txt")
    await record("actual.txt", "before\n", "after\n", "one", undefined, { call: "shared-edit", capturedAt })
    db.prepare(`INSERT INTO trusted_tool_file_preview_sources
      VALUES ('session','shared-edit',?,?,'edit_file','edit',?,?)`)
      .run(filePath, randomUUID(), filePath, capturedAt + 100)

    const clock = vi.spyOn(Date, "now").mockReturnValue(reviewTime + 24 * 60 * 60 * 1000 + 10_000)
    try {
      expect(await invoke("compactWriteTargets", [["foreground", "shared-edit"], ["report", "shared-edit"]]))
        .toEqual([filePath, null])
      const review = await invoke("reviewForTool", "foreground", "shared-edit", true)
      expect(review).toMatchObject({
        turn: "one", file: { path: "actual.txt" }, editPatch: [{ lines: ["-before", "+after"] }]
      })
      expect(review).not.toHaveProperty("trustedPreviewPath")
      expect(await invoke("reviewForTool", "report", "shared-edit", true)).toBe("ambiguous")
    } finally {
      clock.mockRestore()
    }
  })

  it("opens a detached report's verified file without borrowing the preceding user's diff", async () => {
    addMessage("report", "assistant", 5, "report-write", "one.txt")
    addMessage("report-result", "tool", 6, "report-write")
    db.prepare("INSERT INTO thread_graph_transcript_boundaries VALUES ('session',?,4)")
      .run(`${INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX}report`)
    await record("one.txt", null, "foreground contents\n")
    const filePath = path.join(root, "one.txt")
    expect(await invoke("reviewForTool", "report", "report-write")).toBeNull()
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue({
      id: "report-receipt", threadId: "session", toolCallId: "report-write", toolName: "edit_file",
      operation: "edit", filePath, updatedAt: reviewTime + 5500
    })
    expect(await invoke("reviewForTool", "report", "report-write")).toEqual({ trustedPreviewPath: filePath })
    db.exec("UPDATE thread_messages SET is_error=1 WHERE message_id='report-result'")
    expect(await invoke("reviewForTool", "report", "report-write")).toBe("ambiguous")
  })

  it("opens both saved edits when different tools finish in reverse order", async () => {
    addMessage("assistant-a", "assistant", 2, "call-a", "a.txt")
    addMessage("assistant-b", "assistant", 3, "call-b", "b.txt")
    addMessage("result-b", "tool", 4, "call-b")
    addMessage("result-a", "tool", 5, "call-a")
    for (const file of ["a.txt", "b.txt"]) await record(file, null, "updated\n")
    for (const suffix of ["a", "b"]) {
      confirmEdit(`call-${suffix}`, `${suffix}.txt`, suffix === "a" ? 2 : 3)
      expect(await invoke("reviewForTool", `assistant-${suffix}`, `call-${suffix}`)).toMatchObject({
        turn: "one", file: { path: `${suffix}.txt` }
      })
    }
  })

  it("does not resolve the earlier call to the later call's only result in the same turn", async () => {
    addMessage("earlier", "assistant", 2, "same", "one.txt")
    addMessage("later", "assistant", 3, "same", "two.txt")
    addMessage("result", "tool", 4, "same")
    await record("one.txt", null, "content from other action\n")
    await record("two.txt", null, "success\n")
    const projections = resolveToolResultOwnership([
      { id: "one", role: "user" },
      { id: "earlier", role: "assistant", tool_calls: [{ id: "same", name: "edit_file" }] },
      { id: "later", role: "assistant", tool_calls: [{ id: "same", name: "edit_file" }] },
      { id: "result", role: "tool", tool_call_id: "same" }
    ])
    // The ordinary transcript exposes the first tool's file button in this sequence.
    expect(projections.has(getWorkerToolUiKey("earlier", "same", 0))).toBe(true)
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue({
      id: "receipt", threadId: "session", toolCallId: "same", toolName: "edit_file",
      operation: "edit", filePath: path.join(root, "two.txt"), updatedAt: reviewTime + 3500
    })
    expect(await invoke("reviewForTool", "earlier", "same")).toBe("ambiguous")
    expect(resolveTrustedToolFilePreviewSource).not.toHaveBeenCalled()
    expect(await invoke("reviewForTool", "later", "same")).toMatchObject({
      turn: "one", file: { path: "two.txt" }
    })
  })

  it.each(["earlier", "later"])("keeps both turn summaries accessible when the %s call has no matching receipt", async (completed) => {
    addMessage("earlier", "assistant", 2, "same", "one.txt")
    addMessage("two", "user", 4)
    addMessage("later", "assistant", 5, "same", "two.txt")
    addMessage("result", "tool", completed === "earlier" ? 3 : 6, "same")
    await record("one.txt", null, "first\n")
    await record("two.txt", null, "second\n", "two")
    const receiptPath = path.join(root, completed === "earlier" ? "two.txt" : "one.txt")
    vi.mocked(resolveTrustedToolFilePreviewSource).mockReturnValue({
      id: "other-receipt", threadId: "session", toolCallId: "same", toolName: "edit_file",
      operation: "edit", filePath: receiptPath, updatedAt: reviewTime + (completed === "earlier" ? 5500 : 2500)
    })

    expect(await invoke("reviewForTool", completed, "same")).toBeNull()
    expect(await invoke("files", "one")).toMatchObject([{ path: "one.txt" }])
    expect(await invoke("files", "two")).toMatchObject([{ path: "two.txt" }])
  })
})

it("keeps review on the saved turn and opens the current path after undo", async () => {
  db.prepare("UPDATE threads SET metadata=? WHERE thread_id='session'").run(JSON.stringify(threadMetadata))
  await record("created.txt", null, "created in this turn\n")
  await record("edited.txt", "before\n", "after\n")
  const [created, edited] = await invoke("files", "one") as TurnFileItem[]
  expect(created.currentPath).toBe(path.join(root, "created.txt"))
  expect(edited.currentPath).toBe(path.join(root, "edited.txt"))

  await invoke("rewind", "one")
  await expect(lstat(path.join(root, "created.txt"))).rejects.toMatchObject({ code: "ENOENT" })
  expect(await invoke("files", "one")).toMatchObject([
    { id: created.id, currentPath: created.currentPath, reviewable: true },
    { id: edited.id, currentPath: path.join(root, "edited.txt"), reviewable: true }
  ])
  await writeFile(path.join(root, "created.txt"), "a later creation\n")
  const [live] = await invoke("files", "one") as TurnFileItem[]
  expect(live.currentPath).toBe(created.currentPath)
  expect(await readFile(live.currentPath!, "utf8")).toBe("a later creation\n")
  expect(await invoke("patch", "one", created.id)).toContain("+created in this turn")
})

it("blocks the whole rewind after a user edit, or a side write between two observations", async () => {
  await record("a", "old", "new")
  await record("b", "old", "new")
  await invoke("preview", "one")
  await writeFile(path.join(root, "b"), "manual")
  expect(await invoke("preview", "one")).toMatchObject({
    canApply: false,
    files: [
      { path: "a", state: "restore" },
      { path: "b", state: "blocked", reason: "文件在本轮之后已被修改或替换" }
    ]
  })
  await expect(invoke("rewind", "one")).rejects.toThrow()
  expect(await readFile(path.join(root, "a"), "utf8")).toBe("new")
  await record("a", "interleaved", "next")
  expect(await invoke("files", "one")).toMatchObject([{ note: "两次写入之间文件发生变化" }, {}])
})

it("blocks rewind when market protection is added after a file was recorded", async () => {
  await record("target.txt", "before", "after")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  await writeFile(path.join(root, MARKET_CONTENT_MARKER), "{}")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  await expect(invoke("rewind", "one")).rejects.toThrow()
  expect(await readFile(path.join(root, "target.txt"), "utf8")).toBe("after")
})

it("rejects lookalike paths, other threads, and busy sessions", async () => {
  await record("a", null, "file")
  await expect(invoke("patch", "other", 1)).rejects.toThrow()
  await expect(invoke("summaries", new Array(257).fill("one"))).rejects.toThrow()
  await expect(
    Promise.resolve().then(() =>
      handlers.get("turnFiles:rewind")!({} as IpcMainInvokeEvent, "session", "one")
    )
  ).rejects.toThrow()
  await record("b", "old", "new")
  busy = true
  await expect(invoke("rewind", "one")).rejects.toThrow(/忙碌/)
  busy = false
  await rm(path.join(root, "b"))
  await symlink(path.join(root, "a"), path.join(root, "b"))
  await expect(invoke("rewind", "one")).rejects.toThrow()
})

it("rewinds matching contents on a different branch and preserves the staged version", async () => {
  git("init", "-q", "-b", "original")
  await writeFile(path.join(root, "a"), "base")
  git("add", "a")
  git(
    "-c",
    "user.name=Tester",
    "-c",
    "user.email=t@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "init"
  )
  await record("a", "base", "new")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  git("switch", "-qc", "other")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  git("add", "a")
  const index = path.join(root, ".git", "index")
  const staged = await readFile(index)
  await expect(invoke("rewind", "one")).resolves.toMatchObject({ paths: ["a"] })
  expect(await readFile(index)).toEqual(staged)
  expect(await readFile(path.join(root, "a"), "utf8")).toBe("base")
  expect(git("show", ":a")).toBe("new")
})

it.each([
  ["large", Array.from({ length: 256 }, (_, i) =>
    `[branch "topic-${i}"]\n  remote = origin\n  merge = refs/heads/customer-delivery-and-review-${i}\n`
  ).join("")],
  ["with a comment", "# refstorage = reftable\n"],
  ["with a key in another section", "[other]\n  refstorage = reftable\n"]
])("rewinds when the repository config is %s", async (_label, contents) => {
  git("init", "-q", "-b", "original")
  await appendFile(path.join(root, ".git", "config"), contents)
  await record("notes.txt", "user draft\n", "edited\n")
  git("add", "--", "notes.txt")
  const index = path.join(root, ".git", "index")
  const staged = await readFile(index)

  await expect(invoke("preview", "one")).resolves.toMatchObject({ canApply: true })
  await expect(invoke("rewind", "one")).resolves.toMatchObject({ paths: ["notes.txt"] })
  expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("user draft\n")
  expect(await readFile(index)).toEqual(staged)
})

it.each(["reftable", "unknown"])("blocks rewind with a %s ref storage setting", async (storage) => {
  git("init", "-q", "-b", "original")
  await record("notes.txt", "user draft\n", "edited\n")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  git("config", "--local", "extensions.refstorage", storage)

  await expect(invoke("preview", "one")).resolves.toMatchObject({ canApply: false })
  await expect(invoke("rewind", "one")).rejects.toThrow(/无法验证当前 Git 检出/)
  expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("edited\n")
})

it("shares same-directory checkout evidence but rechecks it before preview returns", async () => {
  git("init", "-q", "-b", "original")
  git("-c", "user.name=Tester", "-c", "user.email=t@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "initial")
  git("branch", "other")
  await record("a", null, "first")
  await record("b", null, "second")
  git("add", "--", "a", "b")
  const head = path.join(root, ".git", "HEAD")
  const second = path.join(root, "b")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  let headReads = 0
  let switchDuringSecond = false
  await vi.mocked(lstat).withImplementation((file, options) => {
    if (file === head) headReads++
    if (file === second && switchDuringSecond) {
      switchDuringSecond = false
      git("switch", "-q", "other")
      git("switch", "-q", "original")
    }
    return actual.lstat(file, options)
  }, async () => {
    await expect(invoke("preview", "one")).resolves.toMatchObject({ canApply: true })
    // Read and validate the checkout once, then check its stamp at the end of the preview.
    expect(headReads).toBe(3)
    switchDuringSecond = true
    await expect(invoke("preview", "one")).rejects.toThrow(/无法验证当前 Git 检出/)
  })
  expect(switchDuringSecond).toBe(false)
  expect(await readFile(second, "utf8")).toBe("second")
  expect(git("show", ":a")).toBe("first")
  expect(git("show", ":b")).toBe("second")
})

it("rewinds a new file staged on an unborn branch without changing the index", async () => {
  git("init", "-q", "-b", "original")
  const name = "new.txt"
  const target = path.join(root, name)
  await record(name, null, "new\n")
  git("add", "--", name)
  const index = path.join(root, ".git", "index")
  const staged = await readFile(index)
  await expect(invoke("rewind", "one")).resolves.toMatchObject({ paths: [name] })
  await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" })
  expect(await readFile(index)).toEqual(staged)
  expect(git("show", `:${name}`)).toBe("new")
  expect(await invoke("patch", "one", 1)).toContain("+new")
})

it.each(["separate Git directory", "submodule"])("rewinds a worktree with a %s", async (kind) => {
  const workspace = "workspace"
  if (kind === "separate Git directory") {
    await mkdir(path.join(root, workspace))
    git("-C", workspace, "init", "-q", "-b", "original", "--separate-git-dir", path.join(root, "metadata"))
    git("-C", workspace, "-c", "user.name=Tester", "-c", "user.email=t@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "init")
  } else {
    git("init", "-q", "-b", "original")
    git("init", "-q", "-b", "original", "source")
    git("-C", "source", "-c", "user.name=Tester", "-c", "user.email=t@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "init")
    git("-c", "protocol.file.allow=always", "submodule", "add", "-q", "--", "./source", workspace)
  }
  const name = path.join(workspace, "a")
  await record(name, "base", "new")
  git("-C", workspace, "add", "--", "a")
  git("-C", workspace, "switch", "-qc", "other")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  const admin = git("-C", workspace, "rev-parse", "--absolute-git-dir")
  const index = path.join(admin, "index")
  const staged = await readFile(index)

  await expect(invoke("rewind", "one")).resolves.toMatchObject({ paths: [name] })
  expect(await readFile(path.join(root, name), "utf8")).toBe("base")
  expect(await readFile(index)).toEqual(staged)
  expect(git("-C", workspace, "show", ":a")).toBe("new")
})

it("rewinds a linked worktree with a large packed refs file while preserving its index", async () => {
  git("init", "-q", "-b", "original")
  const target = path.join(root, "a")
  await writeFile(target, "base")
  git("add", "a")
  git("-c", "user.name=Tester", "-c", "user.email=t@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-qm", "init")
  git("worktree", "add", "-qb", "linked-branch", "linked")
  git("pack-refs", "--all")
  const admin = git("-C", "linked", "rev-parse", "--absolute-git-dir")
  await expect(lstat(path.join(root, ".git", "refs", "heads", "linked-branch")))
    .rejects.toMatchObject({ code: "ENOENT" })

  const initialTip = git("-C", "linked", "rev-parse", "HEAD")
  const packed = path.join(root, ".git", "packed-refs")
  const tags = Array.from({ length: 100_000 }, (_, index) =>
    initialTip + " refs/tags/test-" + String(index).padStart(5, "0") + "\n"
  ).join("")
  await writeFile(packed, (await readFile(packed, "utf8")) + tags)
  expect(git("for-each-ref", "--format=x", "refs/tags").split("\n")).toHaveLength(100_000)

  await record(path.join("linked", "a"), "base", "new")
  git("-C", "linked", "-c", "user.name=Tester", "-c", "user.email=t@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "advance linked branch")
  git("pack-refs", "--all")
  git("-C", "linked", "add", "a")
  const staged = await readFile(path.join(admin, "index"))
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  await expect(invoke("rewind", "one")).resolves.toMatchObject({
    paths: [path.join("linked", "a")]
  })
  expect(await readFile(path.join(admin, "index"))).toEqual(staged)
  expect(await readFile(path.join(root, "linked", "a"), "utf8")).toBe("base")
  expect(git("-C", "linked", "show", ":a")).toBe("new")
})

it("reserves the current worktree even when the saved change has no Git metadata", async () => {
  git("init", "-q", "-b", "original")
  await record("a", null, "written")
  const release = beginGitCheckoutWrite(path.join(root, ".git"))
  try {
    await expect(invoke("rewind", "one")).rejects.toThrow(/Git 写入/)
    expect(await readFile(path.join(root, "a"), "utf8")).toBe("written")
  } finally {
    release(false)
  }
  await invoke("rewind", "one")
  await expect(lstat(path.join(root, "a"))).rejects.toMatchObject({ code: "ENOENT" })
})

it("rechecks all contents after an in-place save", async () => {
  await record("a", "original", "model result")
  await record("b", null, "created")
  const file = path.join(root, "a")
  await writeFile(file, "manual edit")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  await writeFile(file, "model result")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  await invoke("rewind", "one")
  expect(await readFile(file, "utf8")).toBe("original")
  await expect(lstat(path.join(root, "b"))).rejects.toMatchObject({ code: "ENOENT" })
})

it("ignores obsolete file identity and Git data in legacy history", async () => {
  await record("a", "original", "model result")
  const file = path.join(root, "a")
  const guard = await fileGuard(root, "a")
  guard.file![2] = "1"
  guard.head = ["refs/heads/old", "old-commit"]
  db.prepare("UPDATE turn_file_changes SET guard=? WHERE path='a'").run(JSON.stringify(guard))
  await invoke("rewind", "one")
  expect(await readFile(file, "utf8")).toBe("original")
})

it.each([true, false])("rewinds matching content in a rebuilt directory only for new records (legacy=%s)", async legacy => {
  await mkdir(path.join(root, "lib"))
  const name = path.join("lib", "a")
  await record(name, null, "same")
  if (legacy) db.prepare("UPDATE turn_file_changes SET guard=?").run(JSON.stringify(await fileGuard(root, name)))
  await rename(path.join(root, "lib"), path.join(root, "old"))
  await mkdir(path.join(root, "lib"))
  await writeFile(path.join(root, name), "same")
  if (legacy) {
    await expect(invoke("rewind", "one")).rejects.toThrow(/目录已变化/)
    expect(await readFile(path.join(root, name), "utf8")).toBe("same")
  } else {
    await expect(invoke("rewind", "one")).resolves.toMatchObject({ paths: [name] })
    await expect(lstat(path.join(root, name))).rejects.toMatchObject({ code: "ENOENT" })
  }
  expect(await readFile(path.join(root, "old", "a"), "utf8")).toBe("same")
})

it("blocks a redirected workspace alias and refreshes the real workspace after rewind", async () => {
  const folder = root
  const first = path.join(folder, "first")
  const second = path.join(folder, "second")
  const alias = path.join(folder, "alias")
  await mkdir(first)
  await mkdir(second)
  await symlink(first, alias, "junction")
  try {
    root = alias
    threadMetadata = { workspacePath: alias }
    await record("a", "original", "same")
    await record("b", "original", "same", "two")
    await writeFile(path.join(second, "a"), "same")
    await unlink(alias)
    await symlink(second, alias, "junction")
    await expect(invoke("rewind", "one")).rejects.toThrow(/工作区/)
    expect(await readFile(path.join(second, "a"), "utf8")).toBe("same")
    // A matching intermediate value must not join two workspaces into one diff.
    await record("b", "same", "updated", "two")
    await expect(invoke("files", "two")).resolves.toMatchObject([
      { reviewable: false, note: expect.stringContaining("工作区") }
    ])
    await unlink(alias)
    await symlink(first, alias, "junction")
    await expect(invoke("rewind", "one")).resolves.toMatchObject({ canonicalWorkspaceRoot: first })
    expect(await readFile(path.join(first, "a"), "utf8")).toBe("original")
  } finally {
    root = folder
  }
})

it.each(["one", "two"])("keeps rewind history after an in-place resave and another edit in turn %s", async turn => {
  await record("a", "original", "first")
  const file = path.join(root, "a")
  await writeFile(file, "manual draft")
  await writeFile(file, "first")
  await record("a", "first", "second", turn)
  if (turn === "two") {
    await invoke("rewind", "two")
    expect(await readFile(file, "utf8")).toBe("first")
  }
  await invoke("rewind", "one")
  expect(await readFile(file, "utf8")).toBe("original")
})

it("rewinds an atomic save of a newly created file with the exact recorded content", async () => {
  await record("a", null, "new")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  const replacement = path.join(root, "replacement")
  await writeFile(replacement, "new")
  await rename(replacement, path.join(root, "a"))
  await invoke("rewind", "one")
  await expect(lstat(path.join(root, "a"))).rejects.toMatchObject({ code: "ENOENT" })
})

itWithBackup("preserves both file identities when a mixed rewind cannot create hard links", async () => {
  await record("0-created", null, "created")
  await record("a", "old", "new")
  const target = path.join(root, "a")
  const guard = await fileGuard(root, "a")
  const createdGuard = await fileGuard(root, "0-created")
  const mockedLink = vi.mocked(link).mockRejectedValue(
    Object.assign(new Error("hard links are unavailable"), { code: "ENOTSUP" })
  )
  try {
    await expect(invoke("rewind", "one")).rejects.toThrow(/无法在目标目录创建安全撤销所需的硬链接/)
    expect(mockedLink).toHaveBeenLastCalledWith(
      expect.stringContaining(path.join(root, ".cmb-rewind-original-")),
      expect.stringContaining(path.join(root, ".cmb-rewind-link-"))
    )
  } finally {
    mockedLink.mockReset()
  }
  expect(await readFile(target, "utf8")).toBe("new")
  expect(await fileGuard(root, "a")).toEqual(guard)
  expect(await fileGuard(root, "0-created")).toEqual(createdGuard)
  expect((await readdir(root)).sort()).toEqual(["0-created", "a"])
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
})

it.each([{ paths: ["a"] }, { paths: ["a", "b"] }])(
  "unlinks new entries directly on a volume without hard links and preserves the staged copy: %j",
  async ({ paths }) => {
    git("init", "-q", "-b", "initial")
    for (const name of paths) await record(name, null, "new " + name)
    git("add", "--", ...paths)
    const index = await readFile(path.join(root, ".git", "index"))
    const mockedLink = vi.mocked(link)
    const unlinkCalls = vi.mocked(unlink).mock.calls.length
    await mockedLink.withImplementation(async () => {
      throw Object.assign(new Error("hard links are unavailable"), { code: "ENOTSUP" })
    }, async () => {
      await vi.mocked(rename).withImplementation(async () => {
        throw new Error("New files must not be renamed during rewind")
      }, async () => {
        await expect(invoke("preview", "one")).resolves.toMatchObject({ canApply: true })
        await expect(invoke("rewind", "one")).resolves.toMatchObject({ paths })
      })
    })
    expect(vi.mocked(unlink).mock.calls.slice(unlinkCalls).filter(([file]) =>
      !path.basename(String(file)).startsWith(".cmb-rewind-original-")
    )).toEqual(
      paths.map((name) => [path.join(root, name)])
    )
    expect(await readdir(root)).toEqual([".git"])
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(index)
    for (const name of paths) expect(git("show", ":" + name)).toBe("new " + name)
    expect(await invoke("summaries", ["one"])).toMatchObject([{ reverted: true }])
  }
)

it("keeps a reviewable snapshot without directory evidence but refuses to rewind the batch", async () => {
  await record("a", null, "created\n")
  await record("b", "old\n", "new\n")
  db.prepare("UPDATE turn_file_changes SET guard=NULL WHERE path='b'").run()
  const files = await invoke("files", "one") as TurnFileItem[]
  expect(files[1]).toMatchObject({ path: "b", added: 1, removed: 1, reviewable: true })
  await expect(invoke("patch", "one", files[1].id)).resolves.toContain("+new")
  expect(await invoke("preview", "one")).toMatchObject({
    canApply: false, files: [{ state: "delete" }, { state: "blocked", reason: expect.stringContaining("目录") }]
  })
  await expect(invoke("rewind", "one")).rejects.toThrow(/目录/)
  expect(await readFile(path.join(root, "a"), "utf8")).toBe("created\n")
  expect(await readFile(path.join(root, "b"), "utf8")).toBe("new\n")
})

it("keeps a new file replaced during the actual rewind even with matching bytes", async () => {
  await record("a", null, "written")
  const target = path.join(root, "a")
  const replacement = path.join(root, "replacement")
  await writeFile(replacement, "written")
  db.function("replace_during_apply", () => {
    renameSync(replacement, target)
    return 1
  })
  db.exec(`CREATE TRIGGER replace_file AFTER UPDATE OF state ON turn_file_changes
    WHEN new.state='applying' BEGIN SELECT replace_during_apply(); END`)
  await expect(invoke("rewind", "one")).rejects.toThrow(/已变化/)
  expect(await readFile(target, "utf8")).toBe("written")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
})

it.each([false, true])("preserves a manual save before deleting a new file (replacement: %s)", async (replace) => {
  await record("a", null, "new", "one", 0o644)
  const target = path.join(root, "a")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  if (replace) {
    const replacement = path.join(root, "replacement")
    await writeFile(replacement, "user save", { mode: 0o600 })
    await rename(replacement, target)
  } else {
    await writeFile(target, "user save")
  }
  await expect(invoke("rewind", "one")).rejects.toThrow("a（文件在本轮之后已被修改或替换）")
  expect(await readFile(target, "utf8")).toBe("user save")
  expect(await readdir(root)).toEqual(["a"])
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
})

it("retains the historical snapshot when compensation cannot recreate a deleted file on an unlink-only volume", async () => {
  vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("no hard links"), { code: "ENOTSUP" }))
  await record("a", null, "new")
  db.exec(`CREATE TRIGGER fail_rewind BEFORE UPDATE OF state ON turn_file_changes
    WHEN new.state='reverted' BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END`)
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  await vi.mocked(open).withImplementation(async (file, flags, mode) => {
    if (file === path.join(root, "a") && flags === "wx") {
      throw Object.assign(new Error("creation denied"), { code: "EACCES" })
    }
    return actual.open(file, flags, mode)
  }, async () => {
    await expect(invoke("rewind", "one")).rejects.toThrow(/请核对当前文件和本轮历史差异/)
  })
  expect(await readdir(root)).toEqual([])
  expect(await invoke("files", "one")).toMatchObject([{ path: "a", reviewable: true }])
  await expect(invoke("patch", "one", 1)).resolves.toContain("+new")
  expect(await invoke("summaries", ["one"])).toMatchObject([{ reverted: false }])
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
})

itWithBackup.each(["old", null])("preserves a replacement between checking and moving a file (original: %s)", async (before) => {
  await record("a", before, "new")
  const target = path.join(root, "a")
  const replacement = path.join(root, "external")
  await writeFile(replacement, "saved by the user")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  vi.mocked(rename).mockImplementationOnce(async (source, destination) => {
    expect(source).toBe(target)
    await actual.rename(replacement, target)
    await actual.rename(source, destination)
  })
  await expect(invoke("rewind", "one")).rejects.toThrow(/撤销时被修改/)
  expect(await readFile(target, "utf8")).toBe("saved by the user")
  expect(await readdir(root)).toEqual(["a"])
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
})

itWithBackup.each([false, true])("returns a file moved from a replacement workspace when the target stays empty (concurrent save: %s)", async (concurrentSave) => {
  await record("a", "old", "new")
  const target = path.join(root, "a")
  const relocated = `${root}-relocated`
  const replacement = `${root}-replacement`
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  const replacementContent = "saved in the replacement workspace"
  const laterSave = "saved while compensation was publishing"
  let backup = ""

  try {
    await mkdir(replacement)
    await writeFile(path.join(replacement, "a"), replacementContent)
    await expect(invoke("preview", "one")).resolves.toMatchObject({ canApply: true })
    vi.mocked(rename).mockImplementationOnce(async (source, destination) => {
      expect(source).toBe(target)
      backup = String(destination)
      await actual.rename(root, relocated)
      await actual.rename(replacement, root)
      await actual.rename(source, destination)
    })
    await vi.mocked(link).withImplementation(async (source, destination) => {
      if (concurrentSave && source === backup && destination === target) {
        await writeFile(target, laterSave, { flag: "wx" })
      }
      await actual.link(source, destination)
    }, async () => {
      await expect(invoke("rewind", "one")).rejects.toThrow(
        concurrentSave ? /请核对保留的文件/ : /文件在撤销时被修改/
      )
    })
    expect(await readFile(path.join(relocated, "a"), "utf8")).toBe("new")
    expect(await readFile(target, "utf8")).toBe(concurrentSave ? laterSave : replacementContent)
    if (concurrentSave) {
      expect(await readFile(backup, "utf8")).toBe(replacementContent)
      expect(await invoke("files", "one")).toMatchObject([{ path: "a", recoveryPath: backup }])
    } else {
      expect(await readdir(root)).toEqual(["a"])
      expect((await invoke("files", "one") as TurnFileItem[])[0].recoveryPath).toBeUndefined()
    }
    expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  } finally {
    await rm(relocated, { recursive: true, force: true })
    await rm(replacement, { recursive: true, force: true })
  }
})

itWithBackup("keeps both copies and reports the recovery path if a save occupies the emptied target", async () => {
  await record("a", "old", "new")
  const target = path.join(root, "a")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  let backup = ""
  vi.mocked(rename).mockImplementationOnce(async (source, destination) => {
    expect(source).toBe(target)
    backup = String(destination)
    await actual.rename(source, destination)
    await writeFile(target, "saved by the user")
  })
  await expect(invoke("rewind", "one")).rejects.toThrow(/请核对保留的文件 .*\.cmb-rewind-original-/)
  expect(await readFile(target, "utf8")).toBe("saved by the user")
  expect(await readFile(backup, "utf8")).toBe("new")
  expect(await invoke("files", "one")).toMatchObject([{ path: "a", recoveryPath: backup }])
  expect(await invoke("preview", "one")).toMatchObject({
    canApply: false,
    files: [{ state: "blocked", reason: expect.stringContaining(backup) }]
  })
})

it.skipIf(process.platform !== "darwin")("preserves extended attributes on a restored file", async () => {
  const target = path.join(root, "a")
  const attribute = "com.example.turn-rewind"
  await writeFile(target, "old")
  execFileSync("/usr/bin/xattr", ["-w", attribute, "User metadata", target])
  await record("a", "old", "new")
  const getAttribute = () =>
    execFileSync("/usr/bin/xattr", ["-p", attribute, target], { encoding: "utf8" }).trim()
  expect(getAttribute()).toBe("User metadata")

  await invoke("rewind", "one")
  expect(await readFile(target, "utf8")).toBe("old")
  expect(getAttribute()).toBe("User metadata")
})

describe("Windows existing-file rewind", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!

  beforeEach(() => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  })
  afterEach(() => {
    Object.defineProperty(process, "platform", platform)
  })

  it("restores bytes and keeps the file identity, named stream and staged version", async () => {
    git("init", "-q", "-b", "initial")
    const target = path.join(root, "a.txt")
    const stream = target + ":cmb-rewind-test"
    if (platform.value === "win32") {
      await writeFile(target, "old")
      await writeFile(stream, "other stream")
    }
    await record("a.txt", "old", "a longer edited version")
    git("add", "--", "a.txt")
    const index = await readFile(path.join(root, ".git", "index"))
    const identity = await lstat(target, { bigint: true })

    await expect(invoke("rewind", "one")).resolves.toMatchObject({ paths: ["a.txt"] })
    expect(await readFile(target, "utf8")).toBe("old")
    expect(await lstat(target, { bigint: true })).toMatchObject({ ino: identity.ino, mode: identity.mode })
    if (platform.value === "win32") expect(await readFile(stream, "utf8")).toBe("other stream")
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(index)
    expect((await readdir(root)).sort()).toEqual([".git", "a.txt"])
  })

  it("compensates an existing-file restore on the same inode and restores a deleted file", async () => {
    await record("a", "", "edited")
    await record("b", null, "created")
    const target = path.join(root, "a")
    const { ino } = await lstat(target, { bigint: true })
    const created = await lstat(path.join(root, "b"), { bigint: true })
    db.exec(`CREATE TRIGGER fail_rewind BEFORE UPDATE OF state ON turn_file_changes
      WHEN new.state='reverted' BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END`)

    await expect(invoke("rewind", "one")).rejects.toThrow("simulated database failure")
    expect(await readFile(target, "utf8")).toBe("edited")
    expect(await lstat(target, { bigint: true })).toMatchObject({ ino })
    expect(await readFile(path.join(root, "b"), "utf8")).toBe("created")
    expect(await lstat(path.join(root, "b"), { bigint: true })).toMatchObject({ ino: created.ino, nlink: 1n })
    expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  })

  it.each([false, true])(
    "compensates a known partial write while preserving a concurrent save (save: %s)",
    async (externalSave) => {
      await record("a", "before", "new version")
      const target = path.join(root, "a")
      const { ino } = await lstat(target, { bigint: true })
      const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
      let failed = false
      await vi.mocked(open).withImplementation(async (file, flags, mode) => {
        const handle = await actual.open(file, flags, mode)
        if (file === target && flags === constants.O_RDWR && !failed) {
          const write = handle.write.bind(handle)
          let started = false
          Object.defineProperty(handle, "write", {
            async value() {
              if (!started) {
                started = true
                return write(Buffer.from("be"), 0, 2, 0)
              }
              if (externalSave) await writeFile(target, "user saved")
              failed = true
              throw new Error("simulated partial write")
            }
          })
        }
        return handle
      }, async () => {
        await expect(invoke("rewind", "one")).rejects.toThrow(
          externalSave ? "请核对当前文件和本轮历史差异" : "simulated partial write"
        )
      })

      expect(failed).toBe(true)
      expect(await readFile(target, "utf8")).toBe(externalSave ? "user saved" : "new version")
      expect(await lstat(target, { bigint: true })).toMatchObject({ ino })
      expect(await invoke("preview", "one")).toMatchObject({ canApply: !externalSave })
    }
  )
})

it.skipIf(process.platform !== "linux")("preserves Linux metadata after restoring bytes", async (ctx) => {
  const target = path.join(root, "a")
  await writeFile(target, "old", { mode: 0o640 })
  const runPython = (code: string) =>
    execFileSync("python3", ["-c", "import os, sys; " + code, target], { encoding: "utf8" })
  try {
    runPython("os.setxattr(sys.argv[1], 'user.turn-rewind', b'metadata')")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ctx.skip()
    throw error
  }
  await record("a", "old", "new")
  const { uid, gid, mode } = await lstat(target)

  await invoke("rewind", "one")
  expect(await readFile(target, "utf8")).toBe("old")
  expect(await lstat(target)).toMatchObject({ uid, gid, mode })
  expect(runPython("print(os.getxattr(sys.argv[1], 'user.turn-rewind').decode())").trim()).toBe(
    "metadata"
  )
})

it.skipIf(process.platform !== "darwin")(
  "restores the original file if the system cannot copy Linux metadata",
  async () => {
    const target = path.join(root, "a")
    await record("a", "old", "new")
    const originalPlatform = process.platform
    try {
      Object.defineProperty(process, "platform", { value: "linux" })
      await expect(invoke("rewind", "one")).rejects.toThrow(/无法保留文件权限和扩展属性/)
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform })
    }
    expect(await readFile(target, "utf8")).toBe("new")
    expect(await readdir(root)).toEqual(["a"])
    expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  }
)

itWithBackup("compensates a commit failure for restored and deleted files and keeps the rewind retryable", async () => {
  const file = useDiskDatabase()
  await record("existing", "original", "edited")
  await record("new", null, "created", "one", 0o640)
  const existing = path.join(root, "existing")
  const existingInode = (await lstat(existing)).ino
  const createdMode = (await lstat(path.join(root, "new"))).mode
  db.exec(`CREATE TRIGGER fail_rewind BEFORE UPDATE OF state ON turn_file_changes
    WHEN new.state='reverted' BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END`)

  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  let lock: Awaited<ReturnType<typeof holdWriteLock>> | undefined
  try {
    await vi.mocked(link).withImplementation(async (source, destination) => {
      await actual.link(source, destination)
      if (destination === existing && path.basename(String(source)).startsWith(".cmb-rewind-original-")) {
        lock = await holdWriteLock(file)
      }
    }, async () => {
      await expect(invoke("rewind", "one")).rejects.toThrow("simulated database failure")
    })
    expect(lock).toBeDefined()
    expect(await lock!.timer).toBeLessThan(400)
    expect(db.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: 5000 })
  } finally {
    await lock?.writer.terminate()
  }
  expect(await readFile(existing, "utf8")).toBe("edited")
  expect(await readFile(path.join(root, "new"), "utf8")).toBe("created")
  expect((await lstat(existing)).ino).toBe(existingInode)
  expect((await lstat(path.join(root, "new"))).mode).toBe(createdMode)
  expect(db.prepare("SELECT state,recovery_path FROM turn_file_changes ORDER BY path").all()).toEqual([
    { state: "active", recovery_path: null }, { state: "active", recovery_path: null }
  ])
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })

  db.exec("DROP TRIGGER fail_rewind")
  await invoke("rewind", "one")
  expect(await readFile(existing, "utf8")).toBe("original")
  await expect(lstat(path.join(root, "new"))).rejects.toMatchObject({ code: "ENOENT" })
})

itWithBackup("preserves an edit through an open descriptor after the first file is published", async () => {
  await record("a", "old", "new")
  await record("b", null, "created")
  const target = path.join(root, "a")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  const editor = await open(target, "r+")
  try {
    await vi.mocked(rename).withImplementation(async (file, destination) => {
      if (file === path.join(root, "b")) {
        await editor.truncate(0)
        await editor.writeFile("late edit through the original inode")
      }
      await actual.rename(file, destination)
    }, async () => {
      await expect(invoke("rewind", "one")).rejects.toThrow(/撤销时被修改/)
    })
  } finally {
    await editor.close()
  }
  expect(await readFile(target, "utf8")).toBe("late edit through the original inode")
  expect(await readFile(path.join(root, "b"), "utf8")).toBe("created")
  expect(await readdir(root)).toEqual(["a", "b"])
  expect(await invoke("summaries", ["one"])).toMatchObject([{ reverted: false }])
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
})

it.skipIf(process.platform === "win32")("directly removes a newly created file even if an editor still has it open", async () => {
  await record("new.txt", null, "new")
  const target = path.join(root, "new.txt")
  const editor = await open(target, "r+")
  try {
    await invoke("rewind", "one")
    expect(fileActionMocks.trashItem).not.toHaveBeenCalled()
    expect((await editor.stat()).nlink).toBe(0)
    await editor.writeFile("late save")
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readdir(root)).toEqual([])
  } finally {
    await editor.close()
  }
})

it.skipIf(process.platform === "win32")("exposes a save through an existing file before backup cleanup", async () => {
  await record("a", "old", "new")
  const target = path.join(root, "a")
  const editor = await open(target, "r+")
  db.function("save_through_old_descriptor", () => {
    ftruncateSync(editor.fd, 0)
    writeSync(editor.fd, "late save", 0, "utf8")
    return 0
  })
  db.exec(`CREATE TRIGGER save_during_rewind_commit BEFORE UPDATE OF state ON turn_file_changes
    WHEN new.state='reverted' BEGIN SELECT save_through_old_descriptor(); END`)

  try {
    await expect(invoke("rewind", "one")).resolves.toEqual({ workspacePath: root, paths: ["a"] })
    const [entry] = await invoke("files", "one") as TurnFileItem[]
    expect(entry.recoveryPath).toBeTruthy()
    expect(await readFile(entry.recoveryPath!, "utf8")).toBe("late save")
    expect(await readFile(target, "utf8")).toBe("old")
  } finally {
    await editor.close()
  }
})

itWithBackup("keeps a save through the old open file after the final backup check in the trash", async () => {
  await record("a", "old", "new")
  const target = path.join(root, "a")
  const editor = await open(target, "r+")
  try {
    await fileActionMocks.trashItem.withImplementation(async (original) => {
      await editor.truncate(0)
      await editor.writeFile("late save")
      await editor.sync()
      expect(await readFile(original, "utf8")).toBe("late save")
      await moveToFixtureTrash(original)
    }, async () => {
      await expect(invoke("rewind", "one")).resolves.toEqual({ workspacePath: root, paths: ["a"] })
    })
    expect(fileActionMocks.trashItem).toHaveBeenCalledTimes(1)
    const [original] = fileActionMocks.trashItem.mock.calls[0]
    const trashed = path.join(trashDirectory!, path.basename(original))
    expect(await readFile(trashed, "utf8")).toBe("late save")
    expect((await lstat(trashed)).ino).toBe((await editor.stat()).ino)
    expect(await readFile(target, "utf8")).toBe("old")
    const [entry] = await invoke("files", "one") as TurnFileItem[]
    expect(entry.recoveryPath).toBeUndefined()
  } finally {
    await editor.close()
  }
})

itWithBackup("leaves a replacement at the backup path alone after committing the rewind", async () => {
  await record("a", "old A", "new")
  let replacement = ""
  db.function("replace_backup_entry", (location) => {
    replacement = String(location)
    renameSync(replacement, replacement + ".moved")
    writeFileSync(replacement, "external replacement")
    return 0
  })
  db.exec(`CREATE TRIGGER replace_backup_during_commit BEFORE UPDATE OF state ON turn_file_changes
    WHEN new.state='reverted' BEGIN SELECT replace_backup_entry(old.recovery_path); END`)

  await expect(invoke("rewind", "one")).resolves.toEqual({ workspacePath: root, paths: ["a"] })
  expect(await readFile(replacement, "utf8")).toBe("external replacement")
  expect(await readFile(path.join(root, "a"), "utf8")).toBe("old A")
})

itWithBackup("retains committed recovery paths until trash succeeds, and only lists originals still in the workspace", async () => {
  const databasePath = useDiskDatabase()
  await record("a", "old A", "keep")
  await record("b", "old B", "discard")
  db.exec(`CREATE TRIGGER fail_cleanup_update BEFORE UPDATE OF recovery_path ON turn_file_changes
    WHEN old.state='reverted' BEGIN SELECT RAISE(ABORT, 'simulated cleanup database failure'); END`)
  const history = new DatabaseSync(databasePath, { readOnly: true })
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
  let committed: unknown
  try {
    await fileActionMocks.trashItem.withImplementation(async (file) => {
      if (path.basename(file).startsWith(".cmb-rewind-original-a-")) {
        committed = history.prepare("SELECT state,recovery_path FROM turn_file_changes WHERE path='a'").get()
        throw Object.assign(new Error("simulated cleanup failure"), { code: "EACCES" })
      }
      await moveToFixtureTrash(file)
    }, async () => {
      await expect(invoke("rewind", "one")).resolves.toEqual({ workspacePath: root, paths: ["a", "b"] })
    })
    expect(warn).toHaveBeenCalled()
  } finally {
    history.close()
    warn.mockRestore()
  }
  const [retained, removed] = await invoke("files", "one") as TurnFileItem[]
  expect(await readFile(retained.recoveryPath!, "utf8")).toBe("keep")
  expect(committed).toEqual({ state: "reverted", recovery_path: retained.recoveryPath })
  expect(removed.recoveryPath).toBeUndefined()
  expect(await invoke("summaries", ["one"])).toMatchObject([{ reverted: true }])
  expect(await readFile(path.join(root, "a"), "utf8")).toBe("old A")
})

itWithBackup.each(["rewind", "files"])("stops optional backup checks after the first volume timeout in %s", async (action) => {
  const files = ["a.txt", "b.txt", "c.txt"]
  for (const file of files) await record(file, "original", "changed")
  if (action === "files") {
    for (const file of files) {
      const backup = path.join(root, `.cmb-rewind-original-${file}`)
      await writeFile(backup, "changed")
      db.prepare("UPDATE turn_file_changes SET state='reverted',recovery_path=? WHERE path=?").run(backup, file)
    }
  }
  const finished = db.prepare("SELECT count(*) AS n FROM turn_file_changes WHERE state='reverted'")
  const visited = new Set<string>()
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  await vi.mocked(lstat).withImplementation((async (file, options) => {
    if (typeof file === "string" && path.basename(file).startsWith(".cmb-rewind-original-") &&
      finished.get()?.n === files.length) {
      visited.add(file)
      throw new TurnFileVerificationTimeoutError()
    }
    return actual.lstat(file, options)
  }) as typeof lstat, async () => {
    await invoke(action, "one")
    expect(visited.size).toBe(1)
    expect(db.prepare("SELECT count(*) AS n FROM turn_file_changes WHERE recovery_path IS NOT NULL").get())
      .toEqual({ n: files.length })
  })
})

itWithBackup("keeps recovery files when checkout changes after publication", async () => {
  git("init", "-q", "-b", "original")
  await record("a", "old", "new")
  const target = path.join(root, "a")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  vi.mocked(link).mockImplementationOnce(actual.link).mockImplementationOnce(async (source, destination) => {
    expect(destination).toBe(target)
    await actual.link(source, destination)
    git("symbolic-ref", "HEAD", "refs/heads/other")
  })

  await expect(invoke("rewind", "one")).rejects.toThrow(/未恢复的文件：a.*请核对保留的文件/)
  expect(git("symbolic-ref", "--short", "HEAD")).toBe("other")
  expect(await readFile(target, "utf8")).toBe("old")
  const backup = (await readdir(root)).find((name) => name.startsWith(".cmb-rewind-original-"))
  expect(backup).toBeTruthy()
  expect(await readFile(path.join(root, backup!), "utf8")).toBe("new")
  expect(await invoke("summaries", ["one"])).toMatchObject([{ reverted: false }])
})

itWithBackup("rechecks the checkout after validating published backups", async () => {
  git("init", "-q", "-b", "original")
  await record("a", "old", "new")
  const target = path.join(root, "a")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  let published = false
  let switched = false
  await vi.mocked(link).withImplementation(async (source, destination) => {
    await actual.link(source, destination)
    if (destination === target) published = true
  }, async () => {
    await vi.mocked(lstat).withImplementation(async (...args) => {
      const [file] = args
      if (published && !switched && typeof file === "string" &&
          path.basename(file).startsWith(".cmb-rewind-original-a-")) {
        switched = true
        git("symbolic-ref", "HEAD", "refs/heads/other")
      }
      return actual.lstat(...args)
    }, async () => {
      await expect(invoke("rewind", "one")).rejects.toThrow(/未恢复的文件/)
    })
  })
  expect(switched).toBe(true)
  expect(await invoke("summaries", ["one"])).toMatchObject([{ reverted: false }])
  const [file] = await invoke("files", "one") as TurnFileItem[]
  expect(await readFile(file.recoveryPath!, "utf8")).toBe("new")
})

itWithBackup.each(["after first publication", "during final verification"] as const)(
  "keeps independent checkout gates %s",
  async (switchAt) => {
    git("init", "-q", "-b", "original")
    git("-c", "user.name=Tester", "-c", "user.email=t@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "initial")
    git("branch", "other")
    await record("a", "old A", "new A")
    await record("b", "old B", "new B")
    const first = path.join(root, "a")
    const second = path.join(root, "b")
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    let secondPublished = false
    let switched = false
    const switchBranch = () => {
      git("switch", "-q", "other")
      switched = true
    }
    await vi.mocked(link).withImplementation(async (source, destination) => {
      await actual.link(source, destination)
      if (destination === second) secondPublished = true
      if (destination === first && switchAt === "after first publication") switchBranch()
    }, async () => {
      await vi.mocked(lstat).withImplementation((file, options) => {
        if (file === second && secondPublished && !switched) switchBranch()
        return actual.lstat(file, options)
      }, async () => {
        await expect(invoke("rewind", "one")).rejects.toThrow(/未恢复的文件/)
      })
    })
    expect(switched).toBe(true)
    expect(git("symbolic-ref", "--short", "HEAD")).toBe("other")
    expect(secondPublished).toBe(switchAt === "during final verification")
    expect(await readFile(second, "utf8")).toBe(secondPublished ? "old B" : "new B")
    const [firstFile, secondFile] = await invoke("files", "one") as TurnFileItem[]
    expect(await readFile(firstFile.recoveryPath!, "utf8")).toBe("new A")
    if (secondPublished) expect(await readFile(secondFile.recoveryPath!, "utf8")).toBe("new B")
    expect(await invoke("summaries", ["one"])).toMatchObject([{ reverted: false }])
  }
)

it("preserves a user replacement during compensation and leaves the interrupted row blocked", async () => {
  await record("a", "old", "new")
  await record("b", null, "created")
  db.function("simulate_user_replacement", () => {
    writeFileSync(path.join(root, "b"), "the user's replacement")
    return 0
  })
  db.exec(`CREATE TRIGGER fail_rewind BEFORE UPDATE OF state ON turn_file_changes
    WHEN new.state='reverted' BEGIN
      SELECT simulate_user_replacement();
      SELECT RAISE(ABORT, 'simulated database failure');
    END`)

  await expect(invoke("rewind", "one")).rejects.toThrow(/未恢复的文件：b/)
  expect(await readFile(path.join(root, "a"), "utf8")).toBe("new")
  expect(await readFile(path.join(root, "b"), "utf8")).toBe("the user's replacement")
  const [restored, interrupted] = await invoke("files", "one") as TurnFileItem[]
  expect(restored.recoveryPath).toBeUndefined()
  expect(await readFile(interrupted.recoveryPath!, "utf8")).toBe("created")
  await expect(invoke("patch", "one", interrupted.id)).resolves.toContain("+created")
  expect(await invoke("preview", "one")).toMatchObject({
    canApply: false,
    files: [{ state: "restore" }, { state: "blocked", reason: expect.stringMatching(/中断/) }]
  })
  await expect(invoke("rewind", "one")).rejects.toThrow(/中断/)
})

itWithBackup("records the remaining backup when an editor saves through the compensating inode", async () => {
  await record("a", "old", "new")
  db.exec(`CREATE TRIGGER fail_rewind BEFORE UPDATE OF state ON turn_file_changes
    WHEN new.state='reverted' BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END`)
  const target = path.join(root, "a")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  let preserved: string | undefined
  await vi.mocked(link).withImplementation(async (source, destination) => {
    await actual.link(source, destination)
    if (destination !== target || !path.basename(String(source)).startsWith(".cmb-rewind-original-a-")) return
    const backups = (await readdir(root)).map((name) => path.join(root, name))
    preserved = backups.find((file) =>
      file !== source && path.basename(file).startsWith(".cmb-rewind-original-a-")
    )
    // The renamed entry still represents the inode an external editor had open.
    await writeFile(preserved!, "saved during compensation")
  }, async () => {
    await expect(invoke("rewind", "one")).rejects.toThrow(/未恢复的文件：a/)
  })
  expect(await readFile(target, "utf8")).toBe("new")
  expect(await invoke("files", "one")).toMatchObject([{ path: "a", recoveryPath: preserved }])
  expect(await readFile(preserved!, "utf8")).toBe("saved during compensation")
  expect(await invoke("preview", "one")).toMatchObject({
    canApply: false,
    files: [{ state: "blocked", reason: expect.stringContaining(preserved!) }]
  })
})

it("blocks unfinished capture and persisted rewind intents even before a file has changed", async () => {
  await record("a", "old", "new")
  db.exec("INSERT INTO turn_file_capture_events(thread,turn,event,state) VALUES ('session','one','capture','pending')")
  expect(await invoke("summaries", ["one"])).toMatchObject([
    { files: 1, unknown: 0, reverted: false, incomplete: true }
  ])
  expect(await invoke("files", "one")).toMatchObject([
    {},
    { currentPath: null, note: "本轮的文件记录不完整" }
  ])
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  await expect(invoke("rewind", "one")).rejects.toThrow(/记录不完整/)

  db.exec("DELETE FROM turn_file_capture_events; UPDATE turn_file_changes SET state='applying'")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  await expect(invoke("rewind", "one")).rejects.toThrow(/中断/)
  expect(await readFile(path.join(root, "a"), "utf8")).toBe("new")
})

it("validates required renderer arguments and rejects queued rewind on a replaced session", async () => {
  await record("a", "old", "new")
  await expect(invoke("files")).rejects.toThrow(/无效的轮次/)
  await expect(invoke("patch", undefined, 1)).rejects.toThrow(/无效的轮次/)
  await expect(invoke("patch", "one", "1")).rejects.toThrow(/无效的文件记录/)
  threadMetadata = { ...threadMetadata, remoteReadOnly: true }
  await expect(invoke("rewind", "one")).rejects.toThrow(/只读/)
  threadMetadata = { workspacePath: root }

  let announce!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => {
    announce = resolve
  })
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const holding = withThreadRunMutationLock("session", () => {
    announce()
    return held
  })
  await entered
  const rewind = invoke("rewind", "one")
  await Promise.resolve()
  threadMetadata.cmb_thread_incarnation = "replacement"
  release()
  await holding
  await expect(rewind).rejects.toThrow(/changed/)
  expect(await readFile(path.join(root, "a"), "utf8")).toBe("new")
})

it("rewinds several literal worktree paths while preserving the staged copy", async () => {
  git("init", "-q", "-b", "original")
  const nested = path.join(root, "nested")
  const literalName = "name [literal].txt"
  await mkdir(nested)
  await writeFile(path.join(nested, "in-index.txt"), "original\n")
  await writeFile(path.join(root, literalName), "before\n")
  git("add", "--", "nested", literalName)
  await rm(nested, { recursive: true })

  await record("nested", "now a file\n", "edited\n")
  await record(literalName, "before\n", "after\n")
  await record("untracked.txt", null, "created\n")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })

  git("add", "--", literalName)
  const index = path.join(root, ".git", "index")
  const staged = await readFile(index)
  await expect(invoke("rewind", "one")).resolves.toMatchObject({
    paths: [literalName, "nested", "untracked.txt"].sort()
  })
  expect(await readFile(index)).toEqual(staged)
  expect(git("show", ":" + literalName)).toBe("after")
  expect(await readFile(path.join(root, literalName), "utf8")).toBe("before\n")
})

itWithBackup.each(["backup", "target"])("keeps an atomic replacement at the %s after publishing compensation", async (location) => {
  await record("a", "old", "new")
  db.exec(`CREATE TRIGGER fail_rewind BEFORE UPDATE OF state ON turn_file_changes
    WHEN new.state='reverted' BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END`)
  const target = path.join(root, "a")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  let recovery: string | undefined
  await vi.mocked(link).withImplementation(async (source, destination) => {
    await actual.link(source, destination)
    if (destination !== target || !path.basename(String(source)).startsWith(".cmb-rewind-original-a-")) return
    recovery = String(source)
    const save = path.join(root, "saved.tmp")
    await writeFile(save, "user replacement")
    await actual.rename(save, location === "backup" ? recovery : target)
  }, async () => {
    await expect(invoke("rewind", "one")).rejects.toThrow(/未恢复的文件：a.*请核对保留的文件/)
  })
  expect(recovery).toBeTruthy()
  expect(await readFile(target, "utf8")).toBe(location === "backup" ? "new" : "user replacement")
  expect(await readFile(recovery!, "utf8")).toBe(location === "backup" ? "user replacement" : "new")
  expect((await readdir(root)).sort()).toEqual([path.basename(recovery!), "a"].sort())
  expect(await invoke("files", "one")).toMatchObject([{ path: "a", recoveryPath: recovery }])
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
})

itWithBackup("keeps a backup replacement when publishing the requested restoration fails", async () => {
  await record("a", "old", "new")
  const target = path.join(root, "a")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  let recovery: string | undefined
  await vi.mocked(link).withImplementation(async (source, destination) => {
    if (destination !== target) return actual.link(source, destination)
    if (!path.basename(String(source)).startsWith(".cmb-rewind-original-a-")) {
      throw new Error("simulated publication failure")
    }
    recovery = String(source)
    await actual.link(source, target)
    const save = path.join(root, "saved.tmp")
    await writeFile(save, "user replacement")
    await actual.rename(save, recovery)
  }, async () => {
    await expect(invoke("rewind", "one")).rejects.toThrow(/未恢复的文件：a.*请核对保留的文件/)
  })
  expect(recovery).toBeTruthy()
  expect(await readFile(target, "utf8")).toBe("new")
  expect(await readFile(recovery!, "utf8")).toBe("user replacement")
  expect((await readdir(root)).sort()).toEqual([path.basename(recovery!), "a"].sort())
  expect(await invoke("files", "one")).toMatchObject([{ path: "a", recoveryPath: recovery }])
})

it("rewinds a card saved by an older build and preserves the staged contents", async () => {
  git("init", "-q")
  const target = path.join(root, "new.txt")
  await record("new.txt", null, "from the agent\n")
  db.prepare("UPDATE turn_file_changes SET guard=?").run(JSON.stringify({ ...await fileGuard(root, "new.txt"), index: "" }))
  git("add", "--", "new.txt")
  const stagedIndex = path.join(root, ".git", "index")
  const staged = await readFile(stagedIndex)
  await expect(invoke("preview", "one")).resolves.toMatchObject({ canApply: true })
  await expect(invoke("rewind", "one")).resolves.toMatchObject({ paths: ["new.txt"] })
  await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" })
  expect(await readFile(stagedIndex)).toEqual(staged)
  expect(git("show", ":new.txt")).toBe("from the agent")
})

it("preserves a manual save after staging and lets a new turn link to an older card", async () => {
  git("init", "-q")
  const target = path.join(root, "notes.txt")
  await record("notes.txt", "user draft\n", "first edit\n", "one")
  db.prepare("UPDATE turn_file_changes SET guard=?").run(
    JSON.stringify({ ...await fileGuard(root, "notes.txt"), index: "legacy entry" })
  )
  git("add", "--", "notes.txt")
  await record("notes.txt", "first edit\n", "second edit\n", "two")
  await expect(invoke("rewind", "two")).resolves.toMatchObject({ paths: ["notes.txt"] })
  await expect(invoke("preview", "one")).resolves.toMatchObject({ canApply: true })
  await writeFile(target, "user saved after staging\n")
  await expect(invoke("preview", "one")).resolves.toMatchObject({ canApply: false })
  await expect(invoke("rewind", "one")).rejects.toThrow()
  expect(await readFile(target, "utf8")).toBe("user saved after staging\n")
  expect(git("show", ":notes.txt")).toBe("first edit")
})

it("blocks rewind after protection is added to a lexical ancestor of the workspace", async () => {
  const testRoot = root
  const physical = path.join(testRoot, "actual-workspace")
  const market = path.join(testRoot, "lexical-market")
  const alias = path.join(market, "workspace-link")
  await mkdir(physical)
  await mkdir(market)
  await symlink(physical, alias, process.platform === "win32" ? "junction" : "dir")
  try {
    root = alias
    threadMetadata = { workspacePath: alias }
    await record("a", "old", "tool value")
    await writeFile(path.join(market, MARKET_CONTENT_MARKER), "")
    expect(findProtectedMarketRoot(path.join(alias, "a"))).toBe(market)
    const plan = await invoke("preview", "one")
    const applied = await invoke("rewind", "one").then(() => "yes", () => "no")
    expect({ plan, applied, actual: await readFile(path.join(physical, "a"), "utf8") })
      .toMatchObject({ plan: { canApply: false }, applied: "no", actual: "tool value" })
  } finally {
    root = testRoot
  }
})

describe("history filesystem isolation", () => {
  it("stops a stalled rewind admission before looking up more files or mutating the workspace", async () => {
    await record("a.txt", "old A", "new A")
    await record("b.txt", "old B", "new B")
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const actual = fs.realpath.bind(fs)
    const visited: string[] = []
    const lookup = vi.spyOn(fs, "realpath").mockImplementation(async target => {
      if (target === path.join(root, "a.txt") || target === path.join(root, "b.txt")) {
        visited.push(String(target))
        entered.resolve()
        await release.promise
      }
      return actual(target)
    })
    const request = invoke("rewind", "one").catch((error: unknown) => error)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await entered.promise
      const result = await Promise.race([
        request, new Promise(resolve => { timer = setTimeout(resolve, 3500, "still waiting") })
      ])
      expect(result).toMatchObject({ message: "验证文件状态超时" })
      expect(visited).toEqual([path.join(root, "a.txt")])
    } finally {
      clearTimeout(timer)
      lookup.mockRestore()
      release.resolve()
      await request
    }
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("new A")
    expect(await readFile(path.join(root, "b.txt"), "utf8")).toBe("new B")
  })

  it("bounds the read before the first rewind write and releases the workspace lock", async () => {
    await record("a.txt", "before", "after")
    const file = path.join(root, "a.txt")
    const other = path.join(root, "other.txt")
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const drained = Promise.withResolvers<void>()
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const applying = db.prepare("SELECT state FROM turn_file_changes WHERE path='a.txt'")
    const renameCalls = vi.mocked(rename).mock.calls.length
    vi.mocked(lstat).mockImplementation((async (filePath, options) => {
      if (filePath === file && applying.get()?.state === "applying") {
        entered.resolve()
        await release.promise
        return actual.lstat(filePath, options).finally(drained.resolve)
      }
      return actual.lstat(filePath, options)
    }) as typeof lstat)
    const rewind = invoke("rewind", "one").catch((error: unknown) => error)
    let timer: ReturnType<typeof setTimeout> | undefined
    let write: Promise<void> | undefined
    try {
      await Promise.race([entered.promise, rewind.then(() => {
        throw new Error("Expected the publication check to have started")
      })])
      write = withFileOperation(root, other, "write", () => writeFile(other, "unrelated"))
      const outcome = await Promise.race([
        Promise.all([rewind, write]).then(([result]) => result),
        new Promise((resolve) => { timer = setTimeout(resolve, 3400, "still waiting") })
      ])
      expect(outcome).toMatchObject({ message: "验证文件状态超时" })
      expect(applying.get()?.state).toBe("active")
      expect(await readFile(other, "utf8")).toBe("unrelated")
      release.resolve()
      await drained.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(vi.mocked(rename).mock.calls).toHaveLength(renameCalls)
      expect(await readFile(file, "utf8")).toBe("after")
    } finally {
      clearTimeout(timer)
      release.resolve()
      await rewind
      await write
      vi.mocked(lstat).mockImplementation(actual.lstat)
    }
  })

  it("previews another workspace while a Git probe is stalled", async () => {
    await record("notes.txt", "before", "after")
    const slow = path.join(root, "slow-workspace")
    await mkdir(slow)
    const healthy = root
    root = slow
    try {
      await record("notes.txt", "before", "after", "slow-turn")
    } finally {
      root = healthy
    }
    db.prepare("INSERT INTO threads VALUES ('slow-session',1,'{}')").run()
    db.prepare("UPDATE turn_file_changes SET thread='slow-session' WHERE turn='slow-turn'").run()
    const sessions = new Map<string, Handler>()
    registerTurnFileHandlers(
      { handle: (channel: string, handler: Handler) => { sessions.set(channel, handler) } } as IpcMain,
      (e, thread) => e === event && (thread === "session" || thread === "slow-session"),
      () => false
    )
    const previewIn = (thread: string, turn: string) =>
      Promise.resolve(sessions.get("turnFiles:preview")!(event, thread, turn))
    const store = await import("../db")
    const originalCore = store.getThreadCore
    const core = vi.spyOn(store, "getThreadCore").mockImplementation((thread) => {
      const row = originalCore(thread)
      return thread === "slow-session" && row
        ? { ...row, metadata: JSON.stringify({ workspacePath: slow }) }
        : row
    })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(lstat).mockImplementation((async (file, options) => {
      if (file === path.join(slow, ".git")) {
        entered.resolve()
        await release.promise
      }
      return actual.lstat(file, options)
    }) as typeof lstat)
    const stalled = previewIn("slow-session", "slow-turn")
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([entered.promise, stalled.then(() => {
        throw new Error("Expected the slow .git lookup to have started")
      })])
      await expect(Promise.race([
        previewIn("session", "one"),
        new Promise((resolve) => { timer = setTimeout(resolve, 500, "preview stalled") })
      ])).resolves.toMatchObject({ canApply: true })
    } finally {
      clearTimeout(timer)
      release.resolve()
      await stalled.catch(() => undefined)
      vi.mocked(lstat).mockImplementation(actual.lstat)
      core.mockRestore()
    }
  })

  it("ends a multi-file preview when the first path lookup stalls and skips subsequent files", async () => {
    for (const relative of ["one.txt", "two.txt", "three.txt"]) {
      await record(relative, "before", "after")
    }
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const drained = Promise.withResolvers<void>()
    const laterLookup = vi.fn()
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(lstat).mockImplementation((async (file, options) => {
      if (file === path.join(root, "one.txt")) {
        entered.resolve()
        await release.promise
        return actual.lstat(file, options).finally(drained.resolve)
      }
      if (file === path.join(root, "two.txt") || file === path.join(root, "three.txt")) laterLookup()
      return actual.lstat(file, options)
    }) as typeof lstat)
    const request = invoke("preview", "one").catch((error: unknown) => error)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await entered.promise
      await expect(Promise.race([
        request,
        new Promise((resolve) => { timer = setTimeout(resolve, 3000, "whole preview stalled") })
      ])).resolves.toMatchObject({ message: "验证文件状态超时" })
      release.resolve()
      await drained.promise
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(laterLookup).not.toHaveBeenCalled()
    } finally {
      clearTimeout(timer)
      release.resolve()
      await request
      vi.mocked(lstat).mockImplementation(actual.lstat)
    }
  })
})

it.skipIf(process.platform === "win32" || process.geteuid?.() === 0)(
  "blocks all rewind targets when a created file cannot be deleted from a read-only directory",
  async () => {
    const restricted = path.join(root, "restricted")
    await mkdir(restricted)
    await record("ordinary.txt", null, "first file")
    await record("restricted/generated.txt", null, "second file")
    const ordinary = path.join(root, "ordinary.txt")
    const before = await lstat(ordinary, { bigint: true })
    await chmod(restricted, 0o555)
    try {
      await expect(invoke("preview", "one")).resolves.toMatchObject({
        canApply: false,
        files: [
          { path: "ordinary.txt", state: "delete" },
          { path: "restricted/generated.txt", state: "blocked", reason: "目标目录禁止删除本轮新建文件" }
        ]
      })
      await expect(invoke("rewind", "one")).rejects.toThrow("目标目录禁止删除本轮新建文件")
      expect((await lstat(ordinary, { bigint: true })).ino).toBe(before.ino)
      expect(await readFile(ordinary, "utf8")).toBe("first file")
      expect(await readFile(path.join(restricted, "generated.txt"), "utf8")).toBe("second file")
    } finally {
      await chmod(restricted, 0o755)
    }
  }
)

it.runIf(process.platform === "darwin").each([false, true])(
  "directly deletes a new file when the directory forbids adding entries (history failure: %s)",
  async (historyFailure) => {
    git("init", "-q", "-b", "initial")
    const folder = path.join(root, "restricted")
    const target = path.join(folder, "created.txt")
    const replacement = path.join(root, "replacement")
    await mkdir(folder)
    await record("restricted/created.txt", null, "from the agent\n")
    git("add", "--", "restricted/created.txt")
    await writeFile(replacement, "a user save")
    if (historyFailure) {
      db.exec(`CREATE TRIGGER fail_rewind BEFORE UPDATE OF state ON turn_file_changes
        WHEN new.state='reverted' BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END`)
    }
    execFileSync("/bin/chmod", ["+a", "everyone deny add_file", folder])
    try {
      // An atomic replacement by the same user needs the same add-file permission.
      await expect(rename(replacement, target)).rejects.toMatchObject({ code: "EACCES" })
      await expect(invoke("preview", "one")).resolves.toMatchObject({ canApply: true })
      if (historyFailure) {
        await expect(invoke("rewind", "one")).rejects.toThrow(/请核对当前文件和本轮历史差异/)
        expect(db.prepare("SELECT state,recovery_path FROM turn_file_changes").get()).toEqual({
          state: "applying", recovery_path: null
        })
        await expect(invoke("patch", "one", 1)).resolves.toContain("+from the agent")
      } else {
        await expect(invoke("rewind", "one")).resolves.toMatchObject({ paths: ["restricted/created.txt"] })
        await expect(invoke("summaries", ["one"])).resolves.toMatchObject([{ reverted: true }])
      }
      await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" })
      expect(await readdir(folder)).toEqual([])
      expect(git("show", ":restricted/created.txt")).toBe("from the agent")
      expect(await readFile(replacement, "utf8")).toBe("a user save")
    } finally {
      execFileSync("/bin/chmod", ["-N", folder])
    }
  }
)


it("can remove a created file when only the backup path is too long", async () => {
  await record("a", null, "created")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  await vi.mocked(open).withImplementation(async (file, flags, mode) => {
    if (path.basename(String(file)).startsWith(".cmb-rewind-original-")) {
      throw Object.assign(new Error("backup path too long"), { code: "ENAMETOOLONG" })
    }
    return actual.open(file, flags, mode)
  }, async () => {
    await invoke("rewind", "one")
  })
  await expect(lstat(path.join(root, "a"))).rejects.toMatchObject({ code: "ENOENT" })
})

itWithBackup("preserves an existing file when its backup cannot be created", async () => {
  await record("a", "old", "new")
  const target = path.join(root, "a")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  await vi.mocked(open).withImplementation(async (file, flags, mode) => {
    if (path.basename(String(file)).startsWith(".cmb-rewind-original-")) {
      throw Object.assign(new Error("backup name denied"), { code: "EACCES" })
    }
    return actual.open(file, flags, mode)
  }, async () => {
    await expect(invoke("rewind", "one")).rejects.toThrow(/系统拒绝修改文件/)
  })
  expect(await readFile(target, "utf8")).toBe("new")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
})

it.runIf(process.platform === "darwin").each([false, true])(
  "checks the required directory permissions (restoring an existing file: %s)",
  async (restore) => {
    git("init", "-q", "-b", "initial")
    const folder = path.join(root, "restricted")
    await mkdir(folder)
    await record("restricted/a.txt", restore ? "first original" : null, "first created")
    if (!restore) await record("restricted/b.txt", null, "second created")
    const paths = restore ? ["a.txt"] : ["a.txt", "b.txt"]
    const relativePaths = paths.map((name) => `restricted/${name}`)
    git("add", "--", ...relativePaths)
    const index = await readFile(path.join(root, ".git", "index"))
    execFileSync("/bin/chmod", ["+a", "everyone deny add_file", folder])
    try {
      if (restore) {
        await expect(invoke("preview", "one")).resolves.toMatchObject({
          canApply: false,
          files: [{ path: "restricted/a.txt", state: "blocked", reason: "目标目录禁止创建撤销所需的文件" }]
        })
        await expect(invoke("rewind", "one")).rejects.toThrow(/目标目录禁止创建撤销所需的文件/)
        expect(await readdir(folder)).toEqual(paths)
      } else {
        await expect(invoke("preview", "one")).resolves.toMatchObject({ canApply: true })
        await expect(invoke("rewind", "one")).resolves.toMatchObject({ paths: relativePaths })
        expect(await readdir(folder)).toEqual([])
      }
      expect(await readFile(path.join(root, ".git", "index"))).toEqual(index)
    } finally {
      execFileSync("/bin/chmod", ["-N", folder])
    }
  }
)

it("restores the original directory entry when a later deletion fails", async () => {
  await record("a", null, "first")
  await record("b", null, "second")
  const first = path.join(root, "a")
  const replacement = path.join(root, "replacement")
  await writeFile(replacement, "first")
  await rename(replacement, first)
  const attribute = "com.example.turn-rewind"
  if (process.platform === "darwin") execFileSync("/usr/bin/xattr", ["-w", attribute, "keep", first])
  const original = await lstat(first, { bigint: true })
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  await vi.mocked(rename).withImplementation(async (file, destination) => {
    if (file === path.join(root, "b")) throw Object.assign(new Error("busy"), { code: "EBUSY" })
    await actual.rename(file, destination)
  }, async () => {
    await expect(invoke("rewind", "one")).rejects.toThrow("busy")
  })
  expect((await readdir(root)).sort()).toEqual(["a", "b"])
  expect(await readFile(first, "utf8")).toBe("first")
  expect(await lstat(first, { bigint: true })).toMatchObject({ ino: original.ino, nlink: 1n })
  if (process.platform === "darwin") {
    expect(execFileSync("/usr/bin/xattr", ["-p", attribute, first], { encoding: "utf8" }).trim()).toBe("keep")
  }
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
})

it("compensates the first deletion when a later one fails on a volume without hard links", async () => {
  git("init", "-q", "-b", "initial")
  await record("a", null, "first new file", "one", 0o640)
  await record("b", null, "second new file")
  git("add", "--", "a", "b")
  const index = await readFile(path.join(root, ".git", "index"))
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  const first = path.join(root, "a")
  const second = path.join(root, "b")
  const mode = (await lstat(first)).mode
  await vi.mocked(link).withImplementation(async () => {
    throw Object.assign(new Error("hard links are unavailable"), { code: "ENOTSUP" })
  }, async () => {
    await vi.mocked(unlink).withImplementation(async (target) => {
      if (target === second) {
        await expect(lstat(first)).rejects.toMatchObject({ code: "ENOENT" })
        throw Object.assign(new Error("unlink denied"), { code: "EACCES" })
      }
      await actual.unlink(target)
    }, async () => {
      await expect(invoke("rewind", "one")).rejects.toThrow(/系统拒绝修改文件/)
    })
  })
  expect(await readFile(first, "utf8")).toBe("first new file")
  expect((await lstat(first)).mode).toBe(mode)
  expect(await readFile(second, "utf8")).toBe("second new file")
  expect(await readFile(path.join(root, ".git", "index"))).toEqual(index)
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  await expect(invoke("rewind", "one")).resolves.toMatchObject({ paths: ["a", "b"] })
})

it("keeps a manual save that occupies the target just before compensating a deletion on an unlink-only volume", async () => {
  vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("no hard links"), { code: "ENOTSUP" }))
  await record("a", null, "new")
  db.exec(`CREATE TRIGGER fail_rewind BEFORE UPDATE OF state ON turn_file_changes
    WHEN new.state='reverted' BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END`)
  const target = path.join(root, "a")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  await vi.mocked(open).withImplementation(async (file, flags, mode) => {
    if (file === target && flags === "wx") {
      await actual.writeFile(target, "a user save", { flag: "wx" })
    }
    return actual.open(file, flags, mode)
  }, async () => {
    await expect(invoke("rewind", "one")).rejects.toThrow(/请核对当前文件和本轮历史差异/)
  })
  expect(await readFile(target, "utf8")).toBe("a user save")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  await expect(invoke("patch", "one", 1)).resolves.toContain("+new")
})

it("keeps a partial compensation readable and the complete content in history on an unlink-only volume", async () => {
  vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("no hard links"), { code: "ENOTSUP" }))
  await record("a", null, "complete content", "one", 0o640)
  db.exec(`CREATE TRIGGER fail_rewind BEFORE UPDATE OF state ON turn_file_changes
    WHEN new.state='reverted' BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END`)
  const target = path.join(root, "a")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  await vi.mocked(open).withImplementation(async (file, flags, mode) => {
    const fd = await actual.open(file, flags, mode)
    if (file === target && flags === "wx") {
      vi.spyOn(fd, "writeFile").mockImplementationOnce(async () => {
        await fd.write("part")
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" })
      })
    }
    return fd
  }, async () => {
    await expect(invoke("rewind", "one")).rejects.toThrow(/请核对当前文件和本轮历史差异/)
  })
  expect(await readFile(target, "utf8")).toBe("part")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  await expect(invoke("patch", "one", 1)).resolves.toContain("+complete content")
})

itWithBackup.each(["volume", "file", "after cleanup"])("keeps valid recovery paths when compensation stalls: %s", async (scope) => {
  const files = ["a.txt", "b.txt", "c.txt", "d.txt"]
  for (const file of files) await record(file, file === "a.txt" ? null : "original", "changed")
  let stalled = false
  db.function("stall_volume_on_commit", () => { stalled = true; return 0 })
  db.exec(`CREATE TRIGGER lost_volume_before_commit BEFORE UPDATE OF state ON turn_file_changes
    WHEN new.state='reverted' BEGIN SELECT stall_volume_on_commit(); SELECT RAISE(ABORT, 'simulated lost workspace'); END`)
  const pending: (() => void)[] = []
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  try {
    await vi.mocked(lstat).withImplementation((async (file, options) => {
      if (stalled && typeof file === "string") {
        const blocked = scope === "volume"
          ? file === root || file.startsWith(root + path.sep)
          : file === path.join(root, "d.txt") && (scope === "file" ||
            !(await readdir(root)).some(name => name.startsWith(".cmb-rewind-original-d.txt-")))
        if (blocked) await new Promise<void>(resolve => pending.push(resolve))
      }
      return actual.lstat(file, options)
    }) as typeof lstat, async () => {
      const start = performance.now()
      await expect(invoke("rewind", "one")).rejects.toThrow(/请核对未恢复的文件/)
      expect(performance.now() - start).toBeLessThan(scope === "volume" ? 6500 : 4500)
      expect(pending).toHaveLength(scope === "volume" ? 2 : 1)
    })
  } finally {
    for (const release of pending) release()
  }
  const rows = db.prepare("SELECT path,state,recovery_path FROM turn_file_changes ORDER BY path").all()
  for (const [index, file] of files.entries()) {
    const unresolved = scope === "volume" || file === "d.txt"
    const recovery = rows[index].recovery_path
    expect(rows[index]).toMatchObject({ path: file, state: unresolved ? "applying" : "active" })
    if (unresolved && scope !== "after cleanup") {
      expect(typeof recovery).toBe("string")
      expect(await readFile(String(recovery), "utf8")).toBe("changed")
    } else expect(recovery).toBeNull()
    const live = await readFile(path.join(root, file), "utf8").catch(() => null)
    expect(live).toBe(unresolved && scope !== "after cleanup" ? (file === "a.txt" ? null : "original") : "changed")
  }
}, 22000)
