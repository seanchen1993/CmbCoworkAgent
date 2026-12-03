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
import { constants, ftruncateSync, renameSync, writeFileSync, writeSync } from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { EventEmitter, once } from "node:events"
import { Worker } from "node:worker_threads"
import path from "node:path"
import { execFileSync } from "node:child_process"
import type { IpcMain, IpcMainInvokeEvent } from "electron"
import type { TurnFileItem } from "../../shared/turn-file-changes"
import { INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX } from "../../shared/graph-transcript-boundary"
import { withFileOperation } from "../agent/file-operation-lock"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { runGitProcessTree } from "../services/git-graph-process"
import { findProtectedMarketRoot, MARKET_CONTENT_MARKER } from "../services/market-content"
import { TURN_FILES_SCHEMA } from "../services/turn-file-schema"
import {
  captureForWrite,
  fileGuard,
  filePathGuard,
  findFileGitRoot,
  historicalReplacementCounts,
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
let stopping: Promise<void> | undefined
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
  getHistoricalReplacementCounts: (thread: string, turn: string) => historicalReplacementCounts(db, thread, turn),
  getTurnPatch: (thread: string, turn: string, id: number) => savedPatch(db, thread, turn, id)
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
  mode?: number
) {
  const target = path.join(root, name)
  if (before !== null && (await readFile(target, "utf8").catch(() => null)) !== before) {
    await writeFile(target, before)
  }
  const baseline = await fileGuard(root, name, { allowMissing: true })
  const event = randomUUID()
  db.prepare("INSERT INTO turn_file_capture_events VALUES ('session', ?, ?, 'pending')").run(
    turn,
    event
  )
  await writeFile(target, after, { mode })
  const written = await fileGuard(root, name)
  const identity = written.file!

  await storeObservation(db, {
    thread: "session",
    turn,
    incarnation: "1",
    root,
    path: name,
    before: before === null ? null : Buffer.from(before),
    after: Buffer.from(after),
    event,
    target: written,
    baseline,
    beforeIdentity: baseline.file ?? undefined,
    identity,
    checkoutVerified: true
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
  stopping = undefined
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
    (e, t) => e === event && t === "session",
    () => busy,
    () => stopping
  )
})
afterEach(async () => {
  db.close()
  await rm(root, { recursive: true, force: true })
  if (trashDirectory) await rm(trashDirectory, { recursive: true, force: true })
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
      filePathGuard(healthy, "capture.txt", false, { verification, deferMarketCheck: true })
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

it("blocks an earlier rewind after an external same-byte save following a net-zero turn", async () => {
  await record("a", "original", "first", "one")
  await record("a", "first", "interim", "two")
  await record("a", "interim", "first", "two")
  const file = path.join(root, "a")
  const replacement = path.join(root, "external")
  await writeFile(replacement, "first")
  await rename(replacement, file)
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  expect(await readFile(file, "utf8")).toBe("first")
})

it("does not link successive turns across a same-byte external replacement", async () => {
  const file = path.join(root, "a")
  await record("a", "original", "first", "one")
  const replacement = path.join(root, "external")
  await writeFile(replacement, "first")
  await rename(replacement, file)
  await record("a", "first", "second", "two")
  await invoke("rewind", "two")
  expect(await readFile(file, "utf8")).toBe("first")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  await expect(invoke("rewind", "one")).rejects.toThrow("a（文件在本轮之后已被修改或替换）")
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

it("rejects a same-SHA checkout switch and preserves the staged version when rewinding", async () => {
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
  expect(await invoke("preview", "one")).toMatchObject({
    canApply: false,
    files: [{ path: "a", state: "blocked", reason: expect.stringContaining("分支或提交") }]
  })
  await expect(invoke("rewind", "one")).rejects.toThrow()
  git("switch", "-q", "original")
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

it("rewinds an unborn branch when staging finishes before checkout evidence is recorded", async () => {
  git("init", "-q", "-b", "original")
  const name = "new.txt"
  const target = path.join(root, name)
  const context = await filePathGuard(root, name, true)
  const repository = (await findFileGitRoot(root, name))!
  // Capture distinguishes Git metadata changes in the write's starting millisecond.
  await new Promise((resolve) => setTimeout(resolve, 15))
  const startedAt = Date.now()
  const bytes = Buffer.from("new\n")
  await writeFile(target, bytes)
  const written = await filePathGuard(root, name)
  git("add", "--", name)
  const index = path.join(root, ".git", "index")
  const staged = await readFile(index)
  const checkout = await captureForWrite(context, name, startedAt, repository)
  expect(checkout).toMatchObject({ verified: true, context: { head: ["refs/heads/original", ""] } })
  const event = randomUUID()
  db.prepare("INSERT INTO turn_file_capture_events VALUES ('session','one',?,'pending')").run(event)
  await storeObservation(db, {
    thread: "session",
    turn: "one",
    incarnation: "1",
    root,
    path: name,
    before: null,
    after: bytes,
    event,
    target: written,
    baseline: checkout.context,
    identity: written.file!,
    checkoutVerified: checkout.verified
  })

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
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  git("-C", workspace, "switch", "-q", "original")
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
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  git("-C", "linked", "reset", "--soft", initialTip)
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

it("does not attribute a write to a replacement Git directory with older metadata", async () => {
  git("init", "-q", "-b", "original")
  git("init", "-q", "-b", "incoming", "replacement")
  git("-C", "replacement", "-c", "user.name=Tester", "-c", "user.email=t@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "replacement")
  const context = await filePathGuard(root, "a", true)
  const repository = (await findFileGitRoot(root, "a"))!
  const startedAt = Date.now()
  await writeFile(path.join(root, "a"), "written")
  await rename(path.join(root, ".git"), path.join(root, ".original-git"))
  await rename(path.join(root, "replacement", ".git"), path.join(root, ".git"))

  expect(git("symbolic-ref", "--short", "HEAD")).toBe("incoming")
  await expect(captureForWrite(context, "a", startedAt, repository)).resolves.toEqual({
    context,
    verified: false
  })
})

it.each([false, true])("restores an existing file after an in-place resave (legacy card: %s)", async (legacy) => {
  await record("a", "original", "model result")
  await record("b", null, "created")
  if (legacy) db.exec("UPDATE turn_file_changes SET guard=json_remove(guard, '$.fileBirthNs')")
  const file = path.join(root, "a")
  await writeFile(file, "manual edit")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  await writeFile(file, "model result")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  await invoke("rewind", "one")
  expect(await readFile(file, "utf8")).toBe("original")
  await expect(lstat(path.join(root, "b"))).rejects.toMatchObject({ code: "ENOENT" })
})

it("keeps a file whose creation postdates the recorded inode", async () => {
  await record("a", "original", "model result")
  const file = path.join(root, "a")
  const guard = await fileGuard(root, "a")
  const { birthtimeNs } = await lstat(file, { bigint: true })
  guard.file![2] = String(birthtimeNs - 1n)
  db.prepare("UPDATE turn_file_changes SET guard=? WHERE path='a'").run(JSON.stringify(guard))
  expect(await invoke("preview", "one")).toMatchObject({ canApply: false })
  await expect(invoke("rewind", "one")).rejects.toThrow()
  expect(await readFile(file, "utf8")).toBe("model result")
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

it("blocks rewind after a same-byte replacement and preserves the replacement", async () => {
  await record("a", "old", "new")
  expect(await invoke("preview", "one")).toMatchObject({ canApply: true })
  const replacement = path.join(root, "replacement")
  await writeFile(replacement, "new")
  await rename(replacement, path.join(root, "a"))
  await expect(invoke("rewind", "one")).rejects.toThrow("a（文件在本轮之后已被修改或替换）")
  expect(await readFile(path.join(root, "a"), "utf8")).toBe("new")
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
    expect(vi.mocked(unlink).mock.calls.slice(unlinkCalls)).toEqual(
      paths.map((name) => [path.join(root, name)])
    )
    expect(await readdir(root)).toEqual([".git"])
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(index)
    for (const name of paths) expect(git("show", ":" + name)).toBe("new " + name)
    expect(await invoke("summaries", ["one"])).toMatchObject([{ reverted: true }])
  }
)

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

it("retains the historical snapshot when compensation cannot recreate a deleted file", async () => {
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

itWithBackup("preserves a replacement between checking and moving an existing file", async () => {
  await record("a", "old", "new")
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
    db.exec(`CREATE TRIGGER fail_rewind BEFORE UPDATE OF state ON turn_file_changes
      WHEN new.state='reverted' BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END`)

    await expect(invoke("rewind", "one")).rejects.toThrow("simulated database failure")
    expect(await readFile(target, "utf8")).toBe("edited")
    expect(await lstat(target, { bigint: true })).toMatchObject({ ino })
    expect(await readFile(path.join(root, "b"), "utf8")).toBe("created")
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
    await vi.mocked(unlink).withImplementation(async (file) => {
      if (file === path.join(root, "b")) {
        await editor.truncate(0)
        await editor.writeFile("late edit through the original inode")
      }
      await actual.unlink(file)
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
  expect(interrupted.recoveryPath).toBeUndefined()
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
  db.exec("INSERT INTO turn_file_capture_events VALUES ('session','one','capture','pending')")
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
  db.prepare("UPDATE turn_file_changes SET guard=json_insert(guard,'$.index','')").run()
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
  db.prepare("UPDATE turn_file_changes SET guard=json_insert(guard,'$.index','legacy entry')").run()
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

  it.each(["background", "preview"])("previews another workspace while a %s Git probe is stalled", async (source) => {
    await record("notes.txt", "before", "after")
    const slow = path.join(root, "slow-workspace")
    await mkdir(slow)
    const healthy = root
    if (source === "preview") {
      root = slow
      try {
        await record("notes.txt", "before", "after", "slow-turn")
      } finally {
        root = healthy
      }
      db.prepare("INSERT INTO threads VALUES ('slow-session',1,'{}')").run()
      db.prepare("UPDATE turn_file_changes SET thread='slow-session' WHERE turn='slow-turn'").run()
    }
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
    const stalled = source === "background"
      ? findFileGitRoot(slow, "notes.txt")
      : previewIn("slow-session", "slow-turn")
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
    const user = execFileSync("id", ["-un"], { encoding: "utf8" }).trim()
    execFileSync("/bin/chmod", ["+a", `user:${user} deny add_file`, folder])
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
    const user = execFileSync("id", ["-un"], { encoding: "utf8" }).trim()
    execFileSync("/bin/chmod", ["+a", `user:${user} deny add_file`, folder])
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

it("keeps a manual save that occupies the target just before compensating a deletion", async () => {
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

it("keeps a partial compensation readable and the complete content in history", async () => {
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
    if (unresolved && file !== "a.txt" && scope !== "after cleanup") {
      expect(typeof recovery).toBe("string")
      expect(await readFile(String(recovery), "utf8")).toBe("changed")
    } else expect(recovery).toBeNull()
    const live = await readFile(path.join(root, file), "utf8").catch(() => null)
    expect(live).toBe(unresolved && scope !== "after cleanup" ? (file === "a.txt" ? null : "original") : "changed")
  }
}, 22000)
