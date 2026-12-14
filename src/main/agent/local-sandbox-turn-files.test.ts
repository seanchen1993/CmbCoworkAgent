import fs, {
  access,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  stat,
  writeFile
} from "node:fs/promises"
import { constants, existsSync, lstatSync, renameSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { Worker, type MessagePort } from "node:worker_threads"
import { parsePatch } from "diff"
import * as iconv from "iconv-lite"
import type { IpcMain, IpcMainInvokeEvent } from "electron"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { registerTurnFileHandlers } from "../ipc/turn-files"
import { MARKET_CONTENT_MARKER } from "../services/market-content"
import {
  createFileObserver,
  fallbackIncompleteTurns,
  getTurnPatch,
  setCompactEditCaptureEnabled,
  waitForTurnCaptures
} from "../services/turn-file-client"
import { prepareTurnFileCaptureCleanup } from "../services/turn-file-sidecars"
import {
  evidenceIdentity,
  MAX_IMAGE_BYTES,
  MAX_TURN_EVENTS,
  TURN_FILE_CHECKOUT_TIMEOUT_MS,
  TURN_FILE_DELAYED_IDENTITY_TIMEOUT_MS,
  TURN_FILE_PATCH_TIMEOUT_MS,
  TURN_FILE_REQUEST_TIMEOUT_MS,
  TURN_FILES_SCHEMA
} from "../services/turn-file-schema"
import * as historyStore from "../services/turn-file-store"
import { LocalSandbox } from "./local-sandbox"

let root: string
let databasePath: string
let sqlite: DatabaseSync
let database: NativeSqliteAdapter
const workers: Worker[] = []
let auditWorkerGit: { git: string; fifo: string } | undefined
let auditDeniedGitPath: string | undefined
let auditWorkerFile: string | undefined
let auditWindowsWrite: { file: string; identityGate: string; marketGate?: string } | undefined
let workerStartupDelayMs = 0
const auditGitWorkers: string[] = []
const auditFs = vi.hoisted(() => ({
  git: "", fifo: "", started: 0, stallWrittenPath: false,
  delayedWindowsPath: "", delayedWindowsLstats: 0
}))
vi.mock("electron", async (importOriginal) => {
  const actual = await importOriginal<typeof import("electron")>()
  return { ...actual, shell: { ...actual.shell, trashItem: (file: string) => rm(file) } }
})
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return { ...actual, existsSync: vi.fn(actual.existsSync), lstatSync: vi.fn(actual.lstatSync) }
})
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    access: vi.fn(actual.access),
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const [file] = args
      if (file === auditFs.delayedWindowsPath && args[1]?.bigint) auditFs.delayedWindowsLstats++
      if ((!auditFs.stallWrittenPath && file === auditFs.git) || (auditFs.stallWrittenPath && typeof file === "string" &&
        file.startsWith(auditFs.git + path.sep) && file.endsWith(".txt") &&
        args[1]?.bigint && existsSync(file))) {
        auditFs.started++
        const fd = await actual.open(auditFs.fifo, "r")
        await fd.close()
      }
      return actual.lstat(...args)
    }
  }
})
vi.mock("../db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db")>()),
  getDb: () => database,
  getThreadCore: (id: string) => sqlite.prepare("SELECT * FROM threads WHERE thread_id=?").get(id)
}))
vi.mock("../storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../storage")>()),
  getDbPath: () => databasePath
}))
vi.mock("../services/turn-file-worker?nodeWorker", () => ({
  default: (options: ConstructorParameters<typeof Worker>[1]) => {
    const target = fileURLToPath(new URL("../services/turn-file-worker.ts", import.meta.url))
    const auditHook = auditWorkerGit || auditWorkerFile || auditWindowsWrite || auditDeniedGitPath ? `
      const audit = ${JSON.stringify(auditWorkerGit)};
      const deniedGit = ${JSON.stringify(auditDeniedGitPath)};
      const auditFile = ${JSON.stringify(auditWorkerFile)};
      const auditWrite = ${JSON.stringify(auditWindowsWrite)};
      const files = require('node:fs/promises');
      const exists = require('node:fs').existsSync;
      const path = require('node:path');
      const original = files.lstat.bind(files);
      const { parentPort } = require('node:worker_threads');
      async function waitForRelease(path) {
        while (!exists(path)) await new Promise(resolve => setTimeout(resolve, 1));
      }
      let checked = false;
      files.lstat = async function(file, opts) {
        if (file === deniedGit) {
          parentPort.postMessage({ auditSlowGit: file });
          throw Object.assign(new Error('access denied'), { code: 'EACCES' });
        } else if (auditWrite && file === auditWrite.file && !checked) {
          checked = true;
          parentPort.postMessage({ auditSlowGit: file });
          await waitForRelease(auditWrite.identityGate);
        } else if (auditFile && file === auditFile) {
          parentPort.postMessage({ auditSlowGit: file });
          await new Promise(resolve => setTimeout(resolve, 1800));
        } else if (audit && ['objects', 'config', 'reftable', 'HEAD'].some(name => file === require('node:path').join(audit.git, name))) {
          parentPort.postMessage({ auditSlowGit: file });
          const fd = await files.open(audit.fifo, 'r');
          await fd.close();
        }
        return original(file, opts);
      }
      if (auditWrite && auditWrite.marketGate) {
        const access = files.access.bind(files);
        const marker = path.join(auditWrite.file, ${JSON.stringify(MARKET_CONTENT_MARKER)});
        files.access = async function(file, mode) {
          if (file === marker) {
            parentPort.postMessage({ auditSlowGit: marker });
            await waitForRelease(auditWrite.marketGate);
          }
          return access(file, mode);
        }
      }
      require('node:module').syncBuiltinESMExports();
    ` : ""
    const startupDeadline = Date.now() + workerStartupDelayMs
    const delayStartup = workerStartupDelayMs
      ? `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ${startupDeadline} - Date.now()));`
      : ""
    const worker = new Worker(`${auditHook}require('tsx/cjs'); ${delayStartup} require(${JSON.stringify(target)});`, {
      ...options,
      eval: true
    })
    worker.on("message", (message) => {
      if (message?.auditSlowGit) auditGitWorkers.push(message.auditSlowGit)
    })
    workers.push(worker)
    return worker
  }
}))

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "sandbox-turn-files-")))
  databasePath = path.join(root, "history.sqlite")
  sqlite = new DatabaseSync(databasePath)
  sqlite.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE threads(thread_id TEXT PRIMARY KEY,created_at INTEGER,metadata TEXT);
    CREATE TABLE thread_messages(thread_id TEXT,message_id TEXT,role TEXT,ordinal INTEGER);
    CREATE TABLE thread_graph_transcript_boundaries(thread_id TEXT,graph_user_id TEXT,ordinal INTEGER);
    INSERT INTO threads VALUES ('main',1,'{}'), ('side',2,'{}');`)
  sqlite.exec(TURN_FILES_SCHEMA)
  database = new NativeSqliteAdapter(sqlite)
})
afterAll(async () => {
  await Promise.all(workers.map((worker) => worker.terminate()))
  sqlite?.close()
  if (root) await rm(root, { recursive: true, force: true })
})

async function sandbox(
  thread: string,
  turn: string,
  workspace?: string,
  internalArtifactRoots?: string[]
) {
  const folder = workspace ?? path.join(root, turn)
  await mkdir(folder, { recursive: true })
  return {
    folder,
    tools: new LocalSandbox({
      rootDir: folder,
      runId: thread,
      windowsSandbox: "none",
      internalArtifactRoots,
      turnFileObserver: createFileObserver(thread, turn, folder, () => "same-provider-call")
    })
  }
}

function row(thread: string, turn: string, file: string) {
  return sqlite
    .prepare(`SELECT * FROM turn_file_changes WHERE thread=? AND turn=? AND path=?`)
    .get(thread, turn, file)
}

it("reviews a GBK edit using the file tool's detected encoding", async () => {
  const turn = "gbk-edit"
  const { folder, tools } = await sandbox("main", turn)
  const file = path.join(folder, "legacy.txt")
  const original = "这个文档使用简体中文编码，并包含足够的中文以供编码检测。\n旧内容\n"
  await writeFile(file, iconv.encode(original, "gbk"))
  expect(await tools.read("legacy.txt")).toContain("旧内容")
  expect((await tools.edit("legacy.txt", "旧内容", "新内容")).error).toBeUndefined()
  expect(iconv.decode(await readFile(file), "gbk")).toContain("新内容")
  await waitForTurnCaptures("main", [turn])
  const stored = row("main", turn, "legacy.txt")!
  expect(stored).toMatchObject({ added: 1, removed: 1 })
  await expect(getTurnPatch("main", turn, Number(stored.id))).resolves.toContain("+新内容")
  // Prior builds never stored encoding proof for GBK or other legacy code pages.
  sqlite.prepare("UPDATE turn_file_changes SET added=NULL,removed=NULL,text_encodings=NULL WHERE id=?")
    .run(stored.id)
  await expect(getTurnPatch("main", turn, Number(stored.id))).rejects.toThrow(/没有可显示的文本差异/)
})

it("reviews a turn whose first and last versions use different text encodings", async () => {
  const turn = "text-encoding-transition"
  const { folder, tools } = await sandbox("main", turn)
  const file = path.join(folder, "legacy.txt")
  const original = "这个文档使用简体中文编码，并包含足够的中文以供编码检测。\n旧内容\n"
  await writeFile(file, iconv.encode(original, "gbk"))
  expect((await tools.edit("legacy.txt", original, "ascii\n")).error).toBeUndefined()
  expect((await tools.edit("legacy.txt", "ascii", "新的中文内容")).error).toBeUndefined()
  expect(await readFile(file, "utf8")).toBe("新的中文内容\n")
  await waitForTurnCaptures("main", [turn])
  const stored = row("main", turn, "legacy.txt")!
  expect(stored).toMatchObject({ added: 1, removed: 2 })
  const patch = await getTurnPatch("main", turn, Number(stored.id))
  expect(patch).toContain("-旧内容")
  expect(patch).toContain("+新的中文内容")
})

it("reviews newly generated non-ASCII text in its known UTF-8 encoding", async () => {
  const turn = "created-utf8"
  const { tools } = await sandbox("main", turn)
  expect((await tools.write("created.txt", "新建文件\n")).error).toBeUndefined()
  await waitForTurnCaptures("main", [turn])
  const stored = row("main", turn, "created.txt")!
  await expect(getTurnPatch("main", turn, Number(stored.id))).resolves.toContain("+新建文件")
})

it.each([
  ["write", false],
  ["edit", false],
  ["write", true],
  ["edit", true]
] as const)("captures a Windows %s after close with replacement=%s", async (kind, replace) => {
  const turn = `windows-close-${kind}-${replace}`
  const { folder, tools } = await sandbox("main", turn)
  const target = path.join(folder, "note.txt")
  const replacement = path.join(folder, "replacement.txt")
  if (kind === "edit") await writeFile(target, "before\n")
  if (replace) await writeFile(replacement, "after\n")
  const openFile = fs.open.bind(fs)
  const open = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
    const handle = await openFile(file, flags, mode)
    if (file !== target || typeof flags !== "number" || !(flags & constants.O_WRONLY)) return handle

    const before = await handle.stat({ bigint: true })
    const write = handle.writeFile.bind(handle)
    const stat = handle.stat.bind(handle)
    const close = handle.close.bind(handle)
    let written = false
    vi.spyOn(handle, "writeFile").mockImplementation(async (bytes, options) => {
      await write(bytes, options)
      written = true
    })
    vi.spyOn(handle, "stat").mockImplementation(async (options) => {
      const result = await stat(options)
      if (written && options?.bigint) {
        Object.defineProperty(result, "mtimeNs", { value: before.mtimeNs })
      }
      return result
    })
    vi.spyOn(handle, "close").mockImplementation(async () => {
      await close()
      if (!written) return
      // Emulate NTFS publishing the final timestamp when the writer closes.
      const finalTime = new Date(Date.now() + 1000)
      await fs.utimes(target, finalTime, finalTime)
      if (replace) await rename(replacement, target)
    })
    return handle
  })
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  try {
    const result = kind === "write"
      ? await tools.write("note.txt", "after\n")
      : await tools.edit("note.txt", "before", "after")
    expect(result.error).toBeUndefined()
    await waitForTurnCaptures("main", [turn])
    const stored = row("main", turn, "note.txt")!
    if (replace) {
      expect(stored).toMatchObject({ guard: null, result: null, note: "无法验证实际写入的文件身份" })
      expect(await readFile(target, "utf8")).toBe("after\n")
    } else {
      expect(stored).toMatchObject({ note: "", added: 1 })
      await expect(getTurnPatch("main", turn, Number(stored.id))).resolves.toContain("+after")
    }
  } finally {
    Object.defineProperty(process, "platform", platform)
    open.mockRestore()
  }
})

it.each([
  ["write", "unchanged"],
  ["edit", "unchanged"],
  ["write", "external-save"],
  ["edit", "external-save"],
  ["write", "replacement"],
  ["edit", "replacement"]
] as const)("handles a delayed Windows %s close before editing again: %s", async (tool, change) => {
  const turn = `delayed-write-close-${tool}-${change}`
  const { folder, tools } = await sandbox("main", turn)
  const target = path.join(folder, "notes.txt")
  const replacement = path.join(folder, "replacement.txt")
  if (tool === "edit") await writeFile(target, "before\n")
  if (change === "replacement") await writeFile(replacement, "after\n")
  const release = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const openFile = fs.open.bind(fs)
  let firstWriter = true
  const open = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
    const handle = await openFile(file, flags, mode)
    if (file !== target || typeof flags !== "number" || !(flags & constants.O_WRONLY) || !firstWriter) return handle
    firstWriter = false
    const write = handle.writeFile.bind(handle)
    const stat = handle.stat.bind(handle)
    const close = handle.close.bind(handle)
    let written = false
    vi.spyOn(handle, "writeFile").mockImplementation(async (bytes, options) => {
      await write(bytes, options)
      written = true
    })
    vi.spyOn(handle, "stat").mockImplementation(async (options) => {
      if (written) await release.promise
      return stat(options)
    })
    vi.spyOn(handle, "close").mockImplementation(async () => {
      await release.promise
      await close()
      if (change === "external-save") await writeFile(target, "after with user's edit\n")
      if (change === "replacement") await rename(replacement, target)
      const closedTime = new Date(Date.now() + 1000)
      await fs.utimes(target, closedTime, closedTime)
      auditFs.delayedWindowsPath = target
      auditFs.delayedWindowsLstats = 0
      closed.resolve()
    })
    return handle
  })
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  try {
    const first = tool === "write"
      ? await tools.write("notes.txt", "after\n")
      : await tools.edit("notes.txt", "before", "after")
    expect(first.error).toBeUndefined()
    release.resolve()
    await closed.promise
    await waitForTurnCaptures("main", [turn])
    expect(auditFs.delayedWindowsLstats).toBe(0)

    const saved = row("main", turn, "notes.txt")!
    if (change === "unchanged") {
      expect(saved).toMatchObject({ note: "", added: 1 })
      await expect(getTurnPatch("main", turn, Number(saved.id))).resolves.toContain("+after")
    } else {
      expect(saved).toMatchObject({
        note: "无法验证实际写入的文件身份", result: null, guard: null
      })
    }

    const next = await tools.edit("notes.txt", "after", "again")
    if (change === "unchanged") {
      expect(next.error).toBeUndefined()
      expect(await readFile(target, "utf8")).toBe("again\n")
    } else {
      expect(next.error).toContain("File has been modified externally")
      expect(await readFile(target, "utf8")).toBe(change === "replacement" ? "after\n" : "after with user's edit\n")
    }
  } finally {
    release.resolve()
    auditFs.delayedWindowsPath = ""
    Object.defineProperty(process, "platform", platform)
    open.mockRestore()
  }
})

it.each([false, true])("uses the Windows edit boundary when Git discovery is pending (marker changed=%s)", async (markerChanged) => {
  const turn = `windows-edit-pending-git-${markerChanged}`
  const { folder } = await sandbox("main", turn)
  const file = path.join(folder, "note.txt")
  const git = path.join(folder, ".git")
  const before = Buffer.from("before\n")
  const after = Buffer.from("after\n")
  await writeFile(file, before)
  const staleTime = new Date(Date.now() - 60_000)
  await fs.utimes(file, staleTime, staleTime)
  const beforeIdentity = evidenceIdentity(await stat(file, { bigint: true }))
  const discovery = Promise.withResolvers<undefined>()
  const discover = vi.spyOn(historyStore, "findFileGitRoot").mockImplementation(async (_root, _path, onMissing) => {
    onMissing?.(folder)
    return discovery.promise
  })
  const allowSnapshot = vi.spyOn(historyStore, "canKeepTurnFileSnapshot").mockResolvedValue(true)
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  const metadata = sqlite.prepare("UPDATE threads SET metadata=? WHERE thread_id='main'")
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>()
  const event = {} as IpcMainInvokeEvent
  registerTurnFileHandlers(
    { handle: (channel, handler) => { handlers.set(channel, handler) } } as IpcMain,
    (sender, thread) => sender === event && thread === "main",
    () => false
  )
  metadata.run(JSON.stringify({ workspacePath: folder }))
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  try {
    const observer = createFileObserver("main", turn, folder, () => "edit")
    const write = await observer.begin(file)
    expect(write?.canSnapshot).toBe(true)
    // Separate the initial directory timestamp from the write's millisecond boundary.
    await new Promise(resolve => setTimeout(resolve, 10))
    write?.beforeWrite?.()
    if (markerChanged) await mkdir(git)
    await writeFile(file, after)
    const written = evidenceIdentity(await stat(file, { bigint: true }))
    if (markerChanged) await rm(git, { recursive: true })
    await write?.complete(before, after, [written[0], written[1], written[2], beforeIdentity[3]], beforeIdentity)
    await waitForTurnCaptures("main", [turn])

    expect(row("main", turn, "note.txt")).toMatchObject({ note: "", added: 1 })
    const preview = await handlers.get("turnFiles:preview")!(event, "main", turn)
    expect(preview, JSON.stringify(preview)).toMatchObject({ canApply: !markerChanged })
    if (!markerChanged) {
      await handlers.get("turnFiles:rewind")!(event, "main", turn)
      expect(await readFile(file)).toEqual(before)
    }
  } finally {
    discovery.resolve(undefined)
    metadata.run("{}")
    Object.defineProperty(process, "platform", platform)
    discover.mockRestore()
    allowSnapshot.mockRestore()
  }
})

it.each(["steady", "added", "removed", "replaced", "nested removed", "branch switched", "access denied", "indirect replaced"])(
  "verifies a pending Windows edit checkout only from unchanged evidence: %s",
  async (scenario) => {
    const turn = `pending-windows-checkout-${scenario}`
    const { folder, tools } = await sandbox("main", turn)
    const child = path.join(folder, "child")
    const relative = path.join("child", "note.txt")
    const file = path.join(folder, relative)
    const marker = path.join(folder, ".git")
    const spare = path.join(root, `${turn}-spare`)
    const moved = path.join(root, `${turn}-moved`)
    const externalGitDir = path.join(root, `${turn}-git-dir`)
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })
    function init(cwd: string, ...args: string[]) {
      git(cwd, "init", "-qb", "original", ...args)
      git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
        "commit", "--allow-empty", "-qm", "initial")
    }
    await mkdir(child)
    await writeFile(file, "before\n")
    if (scenario === "indirect replaced") init(folder, "--separate-git-dir", externalGitDir)
    else if (scenario !== "added") init(folder)
    if (scenario === "nested removed") init(child)
    if (scenario === "replaced" || scenario === "indirect replaced") {
      await mkdir(spare)
      init(spare)
      git(spare, "branch", "-m", "replacement")
    }
    if (scenario === "branch switched") git(folder, "branch", "other")
    if (scenario === "access denied") {
      await Promise.all(workers.map((worker) => worker.terminate()))
      auditDeniedGitPath = marker
    }
    // Directory timestamps must precede the millisecond write cutoff.
    await new Promise(resolve => setTimeout(resolve, 10))
    const discovery = Promise.withResolvers<undefined>()
    const discover = vi.spyOn(historyStore, "findFileGitRoot").mockImplementation(() => discovery.promise)
    const send = Worker.prototype.postMessage
    const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function(this: Worker, message, transfer) {
      if (message.change?.turn === turn) {
        if (scenario === "added") init(folder)
        if (scenario === "removed" || scenario === "replaced") renameSync(marker, moved)
        if (scenario === "replaced") renameSync(path.join(spare, ".git"), marker)
        if (scenario === "indirect replaced") {
          renameSync(externalGitDir, moved)
          renameSync(path.join(spare, ".git"), externalGitDir)
        }
        if (scenario === "nested removed") renameSync(path.join(child, ".git"), moved)
        if (scenario === "branch switched") git(folder, "symbolic-ref", "HEAD", "refs/heads/other")
      }
      return send.call(this, message, transfer)
    })
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>()
    const event = {} as IpcMainInvokeEvent
    registerTurnFileHandlers(
      { handle: (channel, handler) => { handlers.set(channel, handler) } } as IpcMain,
      (sender, thread) => sender === event && thread === "main",
      () => false
    )
    const metadata = sqlite.prepare("UPDATE threads SET metadata=? WHERE thread_id='main'")
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!
    metadata.run(JSON.stringify({ workspacePath: folder }))
    Object.defineProperty(process, "platform", { ...platform, value: "win32" })
    try {
      expect((await tools.edit(relative, "before", "after")).error).toBeUndefined()
      await waitForTurnCaptures("main", [turn])
      const observation = post.mock.calls.find(([message]) => message.change?.turn === turn)?.[0].change
      expect(observation).toMatchObject({ path: relative, windowsEditStartedAt: expect.any(Number) })
      expect(observation.checkoutAt).toBeUndefined()
      const canApply = scenario === "steady"
      expect(row("main", turn, relative)).toMatchObject({
        note: "", added: 1, guard: canApply ? expect.any(String) : null
      })
      if (scenario === "access denied") expect(auditGitWorkers).toContain(marker)
      expect(await handlers.get("turnFiles:preview")!(event, "main", turn)).toMatchObject({ canApply })
      if (canApply) {
        await handlers.get("turnFiles:rewind")!(event, "main", turn)
        expect(await readFile(file, "utf8")).toBe("before\n")
      }
    } finally {
      discovery.resolve(undefined)
      auditDeniedGitPath = undefined
      metadata.run("{}")
      Object.defineProperty(process, "platform", platform)
      discover.mockRestore()
      post.mockRestore()
    }
  }
)

it.for(["same file", "cold worker", "external replacement", "cancelled", "case alias", "distinct case"])(
  "coordinates a second Windows edit with deferred identity evidence: %s",
  { timeout: 10000 },
  async (scenario, { skip }) => {
    const coldWorker = scenario === "cold worker"
    const caseAlias = scenario === "case alias"
    const distinctCase = scenario === "distinct case"
    const turn = `windows-write-handoff-${scenario}`
    const folder = path.join(root, turn)
    const file = path.join(folder, "note.txt")
    const alternate = "NOTE.txt"
    const alternatePath = path.join(folder, alternate)
    const replacement = path.join(folder, "replacement.txt")
    const separate = path.join(folder, "separate.txt")
    const identityGate = path.join(root, `${turn}.identity`)
    const marketGate = path.join(root, `${turn}.market`)
    const abort = new AbortController()
    await mkdir(folder)
    await writeFile(file, "before\n")
    if (caseAlias && !existsSync(alternatePath)) skip("Fixture volume distinguishes filename case")
    if (distinctCase && existsSync(alternatePath)) skip("Fixture volume folds filename case")
    if (distinctCase) await writeFile(alternatePath, "independent\n", { flag: "wx" })
    await writeFile(replacement, "after\n")
    await writeFile(separate, "independent\n")
    const originalInode = (await stat(file, { bigint: true })).ino
    execFileSync("git", ["init", "-q"], { cwd: folder })
    await Promise.all(workers.map((worker) => worker.terminate()))
    if (coldWorker) workerStartupDelayMs = 650
    auditWindowsWrite = { file, identityGate, marketGate: scenario === "same file" ? marketGate : undefined }
    const observer = createFileObserver("main", turn, folder, () => "edit")
    const waited = vi.fn(observer.waitForPendingWrite!)
    observer.waitForPendingWrite = waited
    const tools = new LocalSandbox({
      rootDir: folder, runId: "main", windowsSandbox: "none", abortSignal: abort.signal,
      turnFileObserver: observer
    })
    const separateTurn = `${turn}-separate`
    const otherObserver = createFileObserver("main", separateTurn, folder, () => "edit")
    const otherTools = new LocalSandbox({
      rootDir: folder, runId: "main", windowsSandbox: "none",
      turnFileObserver: otherObserver
    })
    const releaseStat = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    const openFile = fs.open.bind(fs)
    let firstWriter = true
    const open = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
      const handle = await openFile(target, flags, mode)
      if (target !== file || typeof flags !== "number" || !(flags & constants.O_WRONLY) || !firstWriter) return handle
      firstWriter = false
      const statHandle = handle.stat.bind(handle)
      const write = handle.writeFile.bind(handle)
      const close = handle.close.bind(handle)
      let written = false
      vi.spyOn(handle, "writeFile").mockImplementation(async (...args) => {
        await write(...args)
        written = true
      })
      vi.spyOn(handle, "stat").mockImplementation(async (options) => {
        if (written) await releaseStat.promise
        return statHandle(options)
      })
      vi.spyOn(handle, "close").mockImplementation(async () => {
        await releaseStat.promise
        await close()
        const finalTime = new Date(Date.now() + 1000)
        await fs.utimes(file, finalTime, finalTime)
        closed.resolve()
      })
      return handle
    })
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!
    Object.defineProperty(process, "platform", { ...platform, value: "win32" })
    let next: ReturnType<LocalSandbox["edit"]> | undefined
    try {
      expect((await tools.edit("note.txt", "before", "after")).error).toBeUndefined()
      if (caseAlias) {
        next = tools.edit(alternate, "after", "again")
        await vi.waitFor(() => expect(waited.mock.results.at(-1)?.value).toBeInstanceOf(Promise), { interval: 5 })
        const proof = waited.mock.results.at(-1)!.value!
        const handoffPending = await Promise.race([
          proof.then(() => false), new Promise<boolean>((resolve) => setTimeout(resolve, 75, true))
        ])
        expect(handoffPending).toBe(true)
      }
      if (distinctCase) {
        const otherWaited = vi.spyOn(otherObserver, "waitForPendingWrite")
        expect((await otherTools.edit(alternate, "independent", "separate")).error).toBeUndefined()
        expect(otherWaited).toHaveReturnedWith(undefined)
      }
      releaseStat.resolve()
      await closed.promise
      const waitForIdentityProbe = () => vi.waitFor(
        () => expect(auditGitWorkers).toContain(file), { timeout: 5000, interval: 5 }
      )
      if (!coldWorker) await waitForIdentityProbe()
      if (scenario === "external replacement") {
        await rename(replacement, file)
        expect(await tools.read("note.txt")).toContain("after")
      }
      waited.mockClear()
      let nextFinished = false
      if (!distinctCase) {
        next = (next ?? tools.edit("note.txt", "after", "again")).finally(() => { nextFinished = true })
        if (!caseAlias) {
          await vi.waitFor(() => expect(waited.mock.results.at(-1)?.value).toBeInstanceOf(Promise), { interval: 5 })
        }
      }
      if (scenario === "cancelled") {
        abort.abort()
        expect((await next!).error).toBe("文件编辑已取消。")
        await writeFile(identityGate, "")
      } else if (!distinctCase) {
        expect((await otherTools.edit("separate.txt", "independent", "separate")).error).toBeUndefined()
        if (coldWorker) await waitForIdentityProbe()
        expect(await readFile(file, "utf8")).toBe("after\n")
        expect(nextFinished).toBe(false)
        await writeFile(identityGate, "")
        await vi.waitFor(() => expect(nextFinished).toBe(true), { timeout: 350, interval: 5 })
        expect((await next!).error).toBeUndefined()
        if (scenario === "same file") {
          expect(auditGitWorkers).toContain(path.join(file, MARKET_CONTENT_MARKER))
          expect(row("main", turn, "note.txt")).toBeUndefined()
        }
      } else {
        await writeFile(identityGate, "")
      }
      await writeFile(marketGate, "")
      await waitForTurnCaptures("main", [turn, separateTurn])
      const saved = row("main", turn, "note.txt")
      expect((await stat(file, { bigint: true })).ino === originalInode).toBe(scenario !== "external replacement")
      if (scenario === "external replacement") {
        expect(saved).toMatchObject({ note: expect.any(String), result: null, guard: null })
        expect(saved?.note).not.toBe("")
      } else {
        expect(saved).toMatchObject({ note: "", guard: expect.any(String) })
        expect(Buffer.from(saved?.original as Uint8Array).toString()).toBe("before\n")
        expect(Buffer.from(saved?.result as Uint8Array).toString()).toBe(
          scenario === "cancelled" || distinctCase ? "after\n" : "again\n"
        )
      }
      expect(await readFile(file, "utf8")).toBe(scenario === "cancelled" || distinctCase ? "after\n" : "again\n")
      if (scenario === "same file" || coldWorker || caseAlias || distinctCase) {
        const metadata = sqlite.prepare("UPDATE threads SET metadata=? WHERE thread_id='main'")
        metadata.run(JSON.stringify({ workspacePath: folder }))
        const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>()
        const event = {} as IpcMainInvokeEvent
        registerTurnFileHandlers(
          { handle: (channel, handler) => { handlers.set(channel, handler) } } as IpcMain,
          (sender, thread) => sender === event && thread === "main",
          () => false
        )
        try {
          await handlers.get("turnFiles:rewind")!(event, "main", turn)
          expect(await readFile(file, "utf8")).toBe("before\n")
          expect(await readFile(distinctCase ? alternatePath : separate, "utf8")).toBe("separate\n")
        } finally {
          metadata.run("{}")
        }
      }
    } finally {
      releaseStat.resolve()
      await Promise.all([writeFile(identityGate, ""), writeFile(marketGate, "")])
      await next
      await waitForTurnCaptures("main", [turn, separateTurn])
      auditWindowsWrite = undefined
      workerStartupDelayMs = 0
      Object.defineProperty(process, "platform", platform)
      open.mockRestore()
    }
  }
)

it("keeps another workspace undoable during a delayed Windows proof", async () => {
  const turn = "delayed-worker-proof"
  const otherTurn = "healthy-during-delayed-worker-proof"
  const { folder } = await sandbox("main", turn)
  const { folder: otherFolder, tools: other } = await sandbox("side", otherTurn)
  const file = path.join(folder, "delayed.txt")
  await writeFile(path.join(otherFolder, "healthy.txt"), "before\n")
  execFileSync("git", ["init", "-q"], { cwd: otherFolder })
  await Promise.all(workers.map((worker) => worker.terminate()))
  auditWorkerFile = file
  try {
    const observer = createFileObserver("main", turn, folder, () => "delayed-proof")
    const write = await observer.begin(file)
    expect(write?.canSnapshot).toBe(true)
    write?.beforeWrite?.()
    const written = Buffer.from("saved\n")
    await writeFile(file, written)
    const identity = evidenceIdentity(await stat(file, { bigint: true }))
    await write?.complete(null, written, Promise.resolve(identity))
    await vi.waitFor(() => expect(auditGitWorkers).toContain(file), { timeout: 12_000 })

    expect((await other.edit("healthy.txt", "before", "after")).error).toBeUndefined()
    await waitForTurnCaptures("side", [otherTurn])
    expect(row("side", otherTurn, "healthy.txt")).toMatchObject({ note: "", added: 1, guard: expect.any(String) })
    expect(row("main", turn, "delayed.txt")).toMatchObject({ result: null, guard: null })
  } finally {
    auditWorkerFile = undefined
    await waitForTurnCaptures("main", [turn])
    await waitForTurnCaptures("side", [otherTurn])
  }
}, 20_000)

it("does not take history fingerprints for an allowed edit outside the workspace", async () => {
  const turn = "external-edit"
  const { tools } = await sandbox("main", turn)
  const target = path.join(root, "external-edit.txt")
  await writeFile(target, "before\n")
  const openFile = fs.open.bind(fs)
  const statOptions: unknown[] = []
  const open = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
    const handle = await openFile(file, flags, mode)
    if (file === target) {
      const stat = handle.stat.bind(handle)
      vi.spyOn(handle, "stat").mockImplementation(async (options) => {
        statOptions.push(options)
        return stat(options)
      })
    }
    return handle
  })
  try {
    expect((await tools.edit(target, "before", "after")).error).toBeUndefined()
    expect(await readFile(target, "utf8")).toBe("after\n")
    expect(statOptions).toEqual([undefined])
    expect(waitForTurnCaptures("main", [turn])).toBeUndefined()
  } finally {
    open.mockRestore()
  }
})

it("captures actual disk bytes through the worker and separates absent and empty files", async () => {
  const { folder, tools } = await sandbox("main", "bytes")
  execFileSync("git", ["init", "-q"], { cwd: folder })
  const original = Buffer.from("\ufeffbefore\r\nkeep\r\n", "utf16le")
  await writeFile(path.join(folder, "encoded.txt"), original)
  expect((await tools.edit("encoded.txt", "before", "after")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["bytes"])
  const encoded = row("main", "bytes", "encoded.txt")!
  expect(Buffer.from(encoded.original as Uint8Array)).toEqual(original)
  expect(Buffer.from(encoded.result as Uint8Array)).toEqual(
    await readFile(path.join(folder, "encoded.txt"))
  )
  expect(encoded).toMatchObject({ added: 1, removed: 1 })
  const encodedPatch = await getTurnPatch("main", "bytes", Number(encoded.id))
  expect(parsePatch(encodedPatch)[0].hunks[0].lines.map((line) => line.trimEnd()))
    .toEqual(["-before", "+after", " keep"])
  expect(encoded.guard).toBeTruthy()

  expect((await tools.write("empty.txt", "")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["bytes"])
  expect(row("main", "bytes", "empty.txt")).toMatchObject({
    original: null,
    result: new Uint8Array(),
    added: 0
  })
  expect((await tools.write("empty.txt", "another file")).error).toContain("already exists")
  expect(await readFile(path.join(folder, "empty.txt"), "utf8")).toBe("")

  const editor = await sandbox("main", "present", folder)
  expect((await editor.tools.edit("empty.txt", "", "now present\r\n")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["present"])
  expect(row("main", "present", "empty.txt")).toMatchObject({
    original: new Uint8Array(),
    added: 1
  })
})

it("stores and reviews a UTF-16BE edit without transcoding its snapshots", async () => {
  const turn = "utf16be-edit"
  const { folder, tools } = await sandbox("main", turn)
  const file = path.join(folder, "encoded.txt")
  const original = Buffer.from("\ufeff中文保留\n旧内容\n", "utf16le").swap16()
  await writeFile(file, original)
  expect(await tools.read("encoded.txt")).toContain("旧内容")
  expect((await tools.edit("encoded.txt", "旧内容", "新内容")).error).toBeUndefined()
  await waitForTurnCaptures("main", [turn])
  const change = row("main", turn, "encoded.txt")!
  expect(change).toMatchObject({
    original: new Uint8Array(original),
    result: new Uint8Array(await readFile(file)),
    added: 1,
    removed: 1
  })
  expect(await getTurnPatch("main", turn, Number(change.id))).toContain("-旧内容\n+新内容")
})

it.each(["LE", "BE"])("opens legacy UTF-16%s history on demand without repairing counts or probing unrelated rows", async (endian) => {
  const turn = `legacy-utf16-${endian}`
  const add = sqlite.prepare(`INSERT INTO turn_file_changes(thread,turn,root,path,note,shell,added,removed,bytes,original,result)
    VALUES ('main',?,?,?,?,0,NULL,NULL,?,?,?)`)
  const before = Buffer.from("\ufeffbefore\r\nkeep\r\n", "utf16le")
  const after = Buffer.from("after\r\nkeep\r\n", "utf16le")
  if (endian === "BE") {
    before.swap16()
    after.swap16()
  }
  add.run(turn, root, "utf16.txt", "", before.length + after.length, before, after)
  add.run(turn, root, "binary.txt", "", 8, Buffer.from([0, 1, 2, 3]), Buffer.from([0, 1, 4, 3]))
  add.run(turn, root, "pruned.txt", "历史快照已清理", 0, null, null)
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>()
  registerTurnFileHandlers({
    handle: (channel, handler) => { handlers.set(channel, handler) }
  } as IpcMain, () => true, () => false)
  const event = {} as IpcMainInvokeEvent
  const workersStarted = workers.length
  const messages = workers.map((worker) => vi.spyOn(worker, "postMessage"))
  try {
    expect(await handlers.get("turnFiles:summaries")!(event, "main", [turn, "pure"])).toEqual([
      expect.objectContaining({ turnId: turn, files: 3, unknown: 3 })
    ])
    expect(await handlers.get("turnFiles:files")!(event, "main", turn)).toEqual([
      expect.objectContaining({ path: "binary.txt", reviewable: false }),
      expect.objectContaining({ path: "pruned.txt", reviewable: false }),
      expect.objectContaining({ path: "utf16.txt", reviewable: true, added: null, removed: null })
    ])
    expect(workers).toHaveLength(workersStarted)
    for (const spy of messages) expect(spy).not.toHaveBeenCalled()
  } finally {
    for (const spy of messages) spy.mockRestore()
  }
  const utf16 = row("main", turn, "utf16.txt")!
  const readPatch = (id: unknown) => handlers.get("turnFiles:patch")!(event, "main", turn, id)
  const patch = await readPatch(utf16.id) as string
  expect(parsePatch(patch)[0].hunks[0].lines.map((line) => line.trimEnd())).toEqual(["-before", "+after", " keep"])
  expect(row("main", turn, "utf16.txt")).toMatchObject({
    original: new Uint8Array(before), result: new Uint8Array(after), added: null, removed: null
  })
  await expect(readPatch(row("main", turn, "binary.txt")!.id)).rejects.toThrow(/没有可显示的文本差异/)
})

it("preserves a real second edit sharing the provider id and drops mingled bytes", async () => {
  const { folder, tools } = await sandbox("main", "sequence")
  expect((await tools.write("same.txt", "first\n")).error).toBeUndefined()
  expect((await tools.edit("same.txt", "first", "second")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["sequence"])
  const main = row("main", "sequence", "same.txt")!
  expect(main).toMatchObject({ original: null, added: 1, removed: 0 })
  expect(await getTurnPatch("main", "sequence", Number(main.id))).toContain("+second")
  expect(
    sqlite
      .prepare(
        `SELECT COUNT(*) count FROM turn_file_capture_events
    WHERE thread='main' AND turn='sequence' AND state='recorded'`
      )
      .get()?.count
  ).toBe(2)

  const side = await sandbox("side", "sequence", folder)
  expect((await side.tools.edit("same.txt", "second", "foreign")).error).toBeUndefined()
  const resumed = await sandbox("main", "sequence", folder)
  expect((await resumed.tools.edit("same.txt", "foreign", "last")).error).toBeUndefined()
  await Promise.all([waitForTurnCaptures("main", ["sequence"]), waitForTurnCaptures("side", ["sequence"])])
  expect(row("main", "sequence", "same.txt")).toMatchObject({
    note: "两次写入之间文件发生变化",
    added: null,
    result: null
  })
  expect(row("side", "sequence", "same.txt")).toMatchObject({ added: 1, removed: 1 })
})

it("archives individual edits only while compact capture is enabled", async () => {
  const turn = "compact-edit-capture-toggle"
  const name = "notes.txt"
  const { folder, tools } = await sandbox("main", turn)
  execFileSync("git", ["init", "-q"], { cwd: folder })
  execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "initial"
  ], { cwd: folder })
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>()
  registerTurnFileHandlers({
    handle: (channel, handler) => { handlers.set(channel, handler) }
  } as IpcMain, () => true, () => false)
  const event = {} as IpcMainInvokeEvent
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(`turnFiles:${channel}`)!(event, "main", ...args)
  const captures = sqlite.prepare(`
    SELECT event,state,edit_counts FROM turn_file_capture_events WHERE thread='main' AND turn=? ORDER BY event
  `)
  const metadata = sqlite.prepare("UPDATE threads SET metadata=? WHERE thread_id='main'")
  const previous = sqlite.prepare("SELECT metadata FROM threads WHERE thread_id='main'").get()?.metadata
  metadata.run(JSON.stringify({ workspacePath: folder }))
  try {
    expect((await tools.write(name, "initial\nkeep\n")).error).toBeUndefined()
    await waitForTurnCaptures("main", [turn])
    expect(captures.all(turn)).toMatchObject([{ state: "recorded", edit_counts: null }])
    expect(row("main", turn, name)?.edit_patches).toBeNull()

    setCompactEditCaptureEnabled(true)
    expect((await tools.edit(name, "initial", "intermediate\nextra")).error).toBeUndefined()
    expect((await tools.edit(name, "intermediate", "later")).error).toBeUndefined()
    await waitForTurnCaptures("main", [turn])
    const savedEdits = captures.all(turn).filter(({ edit_counts }) => edit_counts !== null)
    const storedPatches = row("main", turn, name)?.edit_patches
    expect(savedEdits).toHaveLength(2)
    expect(storedPatches).toEqual(expect.any(String))
    const patches = JSON.parse(String(storedPatches)) as Record<string, unknown>
    expect(savedEdits.map(({ event, edit_counts }) => ({
      counts: JSON.parse(String(edit_counts)),
      hunks: patches[String(event)]
    }))).toEqual(expect.arrayContaining([
      {
        counts: expect.objectContaining({ added: 2, removed: 1 }),
        hunks: [expect.objectContaining({ lines: expect.arrayContaining(["-initial", "+intermediate", "+extra"]) })]
      },
      {
        counts: expect.objectContaining({ added: 1, removed: 1 }),
        hunks: [expect.objectContaining({ lines: expect.arrayContaining(["-intermediate", "+later"]) })]
      }
    ]))

    setCompactEditCaptureEnabled(false)
    expect((await tools.edit(name, "later\nextra", "final")).error).toBeUndefined()
    await waitForTurnCaptures("main", [turn])
    const finalCaptures = captures.all(turn)
    expect(finalCaptures).toHaveLength(4)
    expect(finalCaptures.every(({ state }) => state === "recorded")).toBe(true)
    expect(finalCaptures.filter(({ edit_counts }) => edit_counts !== null)).toEqual(savedEdits)
    const change = row("main", turn, name)
    expect(change).toMatchObject({ edit_patches: storedPatches, guard: expect.any(String) })
    await expect(invoke("summaries", [turn])).resolves.toMatchObject([{ files: 1, added: 2, removed: 0 }])
    await expect(invoke("patch", turn, Number(change?.id))).resolves.toContain("+final\n+keep\n")
    await expect(invoke("preview", turn)).resolves.toMatchObject({ canApply: true })
    await invoke("rewind", turn)
    await expect(access(path.join(folder, name))).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    setCompactEditCaptureEnabled(false)
    metadata.run(previous ?? "{}")
  }
})

it("uses the physical file spelling for net edits and rewind without folding distinct files", async () => {
  const { folder, tools } = await sandbox("main", "path-spelling")
  const relative = path.join("nested", "notes.txt")
  const alternative = path.join("NESTED", "NOTES.TXT")
  const target = path.join(folder, relative)
  const aliased = path.join(folder, alternative)
  await mkdir(path.dirname(target))
  await writeFile(target, "base\nkeep\n")
  const sameFile = (await realpath(aliased).catch(() => null)) === target
  if (!sameFile) {
    await mkdir(path.dirname(aliased), { recursive: true })
    await writeFile(aliased, "other\n")
  }
  expect((await tools.edit(alternative, sameFile ? "base" : "other", "temporary")).error).toBeUndefined()
  expect((await tools.edit(relative, sameFile ? "temporary" : "base", "final")).error).toBeUndefined()

  await waitForTurnCaptures("main", ["path-spelling"])
  const change = row("main", "path-spelling", relative)!
  expect(change).toMatchObject({ added: 1, removed: 1, note: "" })
  const patch = await getTurnPatch("main", "path-spelling", Number(change.id))
  expect(patch).toContain("-base\n+final\n")
  expect(patch).not.toContain("temporary")
  expect(row("main", "path-spelling", alternative)?.added).toBe(sameFile ? undefined : 1)

  const event = {} as IpcMainInvokeEvent
  type Handler = (sender: IpcMainInvokeEvent, ...input: unknown[]) => unknown
  const handlers = new Map<string, Handler>()
  registerTurnFileHandlers(
    {
      handle: (channel: string, handler: Handler) => {
        handlers.set(channel, handler)
      }
    } as IpcMain,
    (sender, thread) => sender === event && thread === "main",
    () => false
  )
  const metadata = sqlite.prepare("UPDATE threads SET metadata=? WHERE thread_id='main'")
  metadata.run(JSON.stringify({ workspacePath: folder }))
  try {
    expect(await handlers.get("turnFiles:summaries")!(event, "main", ["path-spelling"])).toMatchObject([
      { files: sameFile ? 1 : 2, added: sameFile ? 1 : 2, removed: sameFile ? 1 : 2 }
    ])
    await handlers.get("turnFiles:rewind")!(event, "main", "path-spelling")
    expect(await readFile(target, "utf8")).toBe("base\nkeep\n")
    if (!sameFile) expect(await readFile(aliased, "utf8")).toBe("other\n")
  } finally {
    metadata.run("{}")
  }
})

it("excludes artifact bytes and external symlink targets, and records over-limit paths", async () => {
  const folder = path.join(root, "bounded")
  const internal = path.join(folder, "artifacts")
  const { tools } = await sandbox("main", "bounded", folder, [internal])
  expect((await tools.write("artifacts/cache.txt", "managed secret")).error).toBeUndefined()
  expect(row("main", "bounded", "artifacts/cache.txt")).toBeUndefined()
  expect((await tools.write("large.txt", "a".repeat(MAX_IMAGE_BYTES + 1))).error).toBeUndefined()
  await waitForTurnCaptures("main", ["bounded"])
  expect(row("main", "bounded", "large.txt")).toMatchObject({
    added: null,
    result: null,
    note: "超过快照上限或缺少原文"
  })
  if (process.platform !== "win32") {
    const outside = path.join(root, "external")
    await mkdir(outside)
    await symlink(outside, path.join(folder, "alias"))
    expect((await tools.write("alias/source.txt", "outside")).error).toBeUndefined()
    await waitForTurnCaptures("main", ["bounded"])
    expect(row("main", "bounded", "alias/source.txt")).toMatchObject({ added: null, result: null })

    const inside = path.join(folder, "inside")
    await mkdir(inside)
    await symlink(inside, path.join(folder, "inside-alias"))
    expect((await tools.write("inside-alias/source.txt", "inside")).error).toBeUndefined()
    await waitForTurnCaptures("main", ["bounded"])
    expect(row("main", "bounded", "inside-alias/source.txt")).toMatchObject({ added: null, result: null })
    expect(row("main", "bounded", "inside/source.txt")).toBeUndefined()
  }
})

it("skips Git evidence for oversized writes and keeps later edits in the same turn blocked", async () => {
  const warm = await sandbox("main", "oversized-worker-warm")
  expect((await warm.tools.write("warm.txt", "worker ready")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["oversized-worker-warm"])

  const turn = "oversized-in-git"
  const { folder, tools } = await sandbox("main", turn)
  const git = (...args: string[]) => execFileSync("git", args, { cwd: folder })
  git("init", "-q", "-b", "initial")
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "baseline", "--allow-empty")

  const worker = vi.spyOn(workers.at(-1)!, "postMessage")
  const oversized = "a".repeat(MAX_IMAGE_BYTES + 1)
  try {
    const created = path.join(folder, "created.txt")
    expect((await tools.write("created.txt", "é".repeat(MAX_IMAGE_BYTES / 2 + 1))).error)
      .toBeUndefined()
    expect((await readFile(created)).length).toBe(MAX_IMAGE_BYTES + 2)
    await writeFile(created, "externally shortened")
    expect((await tools.edit("created.txt", "externally", "agent")).error).toBeUndefined()

    const shrunk = path.join(folder, "shrunk.txt")
    const grown = path.join(folder, "grown.txt")
    await writeFile(shrunk, oversized)
    await writeFile(grown, "small")
    const descriptorStats = vi.fn()
    const grownWriteStat = vi.fn()
    const openFile = fs.open.bind(fs)
    const openShrunk = vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
      const handle = await openFile(filePath, flags, mode)
      if (filePath === shrunk && typeof flags === "number" && !(flags & constants.O_WRONLY)) {
        const descriptorStat = handle.stat.bind(handle)
        vi.spyOn(handle, "stat").mockImplementation((options) => {
          descriptorStats()
          return descriptorStat(options)
        })
      }
      if (filePath === grown && typeof flags === "number" && (flags & constants.O_WRONLY)) {
        const descriptorStat = handle.stat.bind(handle)
        vi.spyOn(handle, "stat").mockImplementation((options) => {
          grownWriteStat()
          return descriptorStat(options)
        })
      }
      return handle
    })
    try {
      expect((await tools.edit("shrunk.txt", oversized, "small")).error).toBeUndefined()
      expect(descriptorStats).toHaveBeenCalledTimes(1)
      expect((await tools.edit("grown.txt", "small", oversized)).error).toBeUndefined()
      expect(grownWriteStat).not.toHaveBeenCalled()
    } finally {
      openShrunk.mockRestore()
    }
    expect((await tools.edit("shrunk.txt", "small", "smaller")).error).toBeUndefined()

    await waitForTurnCaptures("main", [turn])
    for (const file of ["created.txt", "shrunk.txt", "grown.txt"]) {
      expect(row("main", turn, file)).toMatchObject({
        original: null, result: null, guard: null, note: "超过快照上限或缺少原文"
      })
    }

    const cancelled = path.join(folder, "cancelled.txt")
    const open = vi.spyOn(fs, "open").mockImplementation((filePath, flags, mode) => {
      if (filePath === cancelled) return Promise.reject(new Error("write could not open"))
      return openFile(filePath, flags, mode)
    })
    try {
      expect((await tools.write("cancelled.txt", oversized)).error).toContain("write could not open")
    } finally {
      open.mockRestore()
    }
    expect(row("main", turn, "cancelled.txt")).toBeUndefined()
    expect((await tools.write("cancelled.txt", "small\n")).error).toBeUndefined()
    await waitForTurnCaptures("main", [turn])
    expect(row("main", turn, "cancelled.txt")).toMatchObject({ added: 1, note: "" })
    expect(row("main", turn, "cancelled.txt")?.guard).toBeTruthy()

    expect((await tools.write("ordinary.txt", "before\n")).error).toBeUndefined()
    expect((await tools.edit("ordinary.txt", "before", "after")).error).toBeUndefined()
    await waitForTurnCaptures("main", [turn])
    expect(row("main", turn, "ordinary.txt")).toMatchObject({ added: 1, note: "" })
    expect(row("main", turn, "ordinary.txt")?.guard).toBeTruthy()

    expect(worker.mock.calls.flatMap(([message]) =>
      message.change?.checkoutAt ? [message.change.path] : []
    )).toEqual([
      "cancelled.txt", "ordinary.txt", "ordinary.txt"
    ])
    const stripped = worker.mock.calls.flatMap(([message]) => {
      const change = message.change
      if (!change || !["created.txt", "shrunk.txt", "grown.txt"].includes(change.path)) return []
      return [{ before: change.before, after: change.after }]
    })
    expect(stripped).toEqual(
      Array.from({ length: 5 }, () => ({ before: undefined, after: undefined }))
    )
  } finally {
    worker.mockRestore()
  }
})

it("keeps a same-SHA branch change from reusing the prior turn baseline", async () => {
  const { folder, tools } = await sandbox("main", "git")
  const git = (...args: string[]) => execFileSync("git", args, { cwd: folder })
  git("init", "-q", "-b", "initial")
  await writeFile(path.join(folder, "guarded.txt"), "base\n")
  git("add", ".")
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "initial"
  )
  expect((await tools.edit("guarded.txt", "base", "first")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["git"])
  expect(row("main", "git", "guarded.txt")?.guard).toBeTruthy()
  git("switch", "-qc", "other")
  const resumed = await sandbox("main", "git", folder)
  expect((await resumed.tools.edit("guarded.txt", "first", "second")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["git"])
  expect(row("main", "git", "guarded.txt")).toMatchObject({
    guard: null,
    added: null,
    note: "两次写入之间工作区或检出发生变化"
  })
})

it("writes and saves a historical diff even when Git directory discovery has not returned", async () => {
  const turn = "stalled-git-directory"
  const { folder, tools } = await sandbox("main", turn)
  execFileSync("git", ["init", "-q"], { cwd: folder })
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const discover = historyStore.findFileGitRoot
  const lookup = vi.spyOn(historyStore, "findFileGitRoot").mockImplementation(async (...args) => {
    started.resolve()
    await release.promise
    return discover(...args)
  })
  try {
    const writing = tools.write("done.txt", "real bytes\n")
    await started.promise
    expect((await writing).error).toBeUndefined()
    expect(await readFile(path.join(folder, "done.txt"), "utf8")).toBe("real bytes\n")
    await waitForTurnCaptures("main", [turn])
    const saved = row("main", turn, "done.txt")!
    expect(saved).toMatchObject({ guard: null, added: 1 })
    expect(await getTurnPatch("main", turn, Number(saved.id))).toContain("+real bytes")
  } finally {
    release.resolve()
    lookup.mockRestore()
  }
})

it("samples the branch and commit for later files in the same turn", async () => {
  const turn = "git-checkout-cache"
  const { folder, tools } = await sandbox("main", turn)
  const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, encoding: "utf8" })
  const commit = (message: string) =>
    git(
      "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", message
    )
  git("init", "-q", "-b", "initial")
  const names = ["first.txt", "branch.txt", "commit.txt", "index.txt", "packed.txt"]
  await Promise.all(names.map((name) => writeFile(path.join(folder, name), "base\n")))
  git("add", ".")
  commit("initial")
  const original = git("rev-parse", "HEAD").trim()
  async function edit(name: string, before = "base") {
    expect((await tools.edit(name, before, "edited")).error).toBeUndefined()
    await waitForTurnCaptures("main", [turn])
    const guard = row("main", turn, name)?.guard
    expect(guard).toBeTypeOf("string")
    return JSON.parse(String(guard))
  }

  expect((await edit("first.txt")).head).toEqual(["refs/heads/initial", original])
  git("switch", "-qc", "other")
  expect((await edit("branch.txt")).head).toEqual(["refs/heads/other", original])
  commit("advanced on the same branch")
  const advanced = git("rev-parse", "HEAD").trim()
  expect((await edit("commit.txt")).head).toEqual(["refs/heads/other", advanced])
  await writeFile(path.join(folder, "index.txt"), "staged\n")
  git("add", "index.txt")
  expect((await edit("index.txt", "staged")).head).toEqual(["refs/heads/other", advanced])
  expect(git("show", ":index.txt")).toBe("staged\n")
  git("pack-refs", "--all")
  expect((await edit("packed.txt")).head).toEqual(["refs/heads/other", advanced])

  // Advancing a branch changes its tip even when .git/HEAD keeps the same inode.
  commit("different commit on the same branch")
  expect((await tools.edit("commit.txt", "edited", "later")).error).toBeUndefined()
  await waitForTurnCaptures("main", [turn])
  git("reset", "--soft", advanced)
  expect(row("main", turn, "commit.txt")).toMatchObject({
    guard: null, note: "两次写入之间工作区或检出发生变化"
  })
})

it("keeps a durable incomplete marker when the history worker drops a successful tool write", async () => {
  const { folder, tools } = await sandbox("main", "worker-failure")
  expect((await tools.write("once.txt", "first\n")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["worker-failure"])
  const worker = workers.at(-1)!
  const post = vi.spyOn(worker, "postMessage").mockImplementationOnce(() => {
    throw new Error("test write handoff interrupted")
  })
  try {
    expect((await tools.edit("once.txt", "first", "second")).error).toBeUndefined()
    await waitForTurnCaptures("main", ["worker-failure"])
  } finally {
    post.mockRestore()
  }
  expect(await readFile(path.join(folder, "once.txt"), "utf8")).toBe("second\n")
  expect(row("main", "worker-failure", "once.txt")).toMatchObject({
    result: new Uint8Array(Buffer.from("first\n"))
  })
  const reopened = new DatabaseSync(databasePath)
  try {
    expect(
      reopened
        .prepare(
          `SELECT state FROM turn_file_capture_events
      WHERE thread='main' AND turn='worker-failure' AND state='pending'`
        )
        .get()?.state
    ).toBe("pending")
  } finally {
    reopened.close()
  }
})

it("keeps writes responsive and blocks rewind while SQLite cannot persist an incomplete capture", async () => {
  const turn = "busy-capture-event"
  const { folder, tools } = await sandbox("main", turn)
  expect((await tools.write("recorded.txt", "first\n")).error).toBeUndefined()
  await waitForTurnCaptures("main", [turn])
  type Handler = (sender: IpcMainInvokeEvent, ...input: unknown[]) => unknown
  const handlers = new Map<string, Handler>()
  registerTurnFileHandlers(
    {
      handle: (channel: string, handler: Handler) => {
        handlers.set(channel, handler)
      }
    } as IpcMain,
    () => true,
    () => false
  )
  const event = {} as IpcMainInvokeEvent
  const metadata = sqlite.prepare("UPDATE threads SET metadata=? WHERE thread_id='main'")
  metadata.run(JSON.stringify({ workspacePath: folder }))
  const writer = new DatabaseSync(databasePath)
  const markerDirectory = path.join(root, "turn-file-incomplete")
  const sqliteMarker = sqlite.prepare(
    "SELECT state FROM turn_file_capture_events WHERE thread='main' AND turn=? AND state='pending'"
  )
  sqlite.exec("PRAGMA busy_timeout=5000")
  try {
    writer.exec("BEGIN IMMEDIATE")
    const openFile = fs.open.bind(fs)
    const cancelledPath = path.join(folder, "cancelled.txt")
    const open = vi.spyOn(fs, "open").mockImplementation((filePath, flags, mode) => {
      if (filePath === cancelledPath) return Promise.reject(new Error("write could not open"))
      return openFile(filePath, flags, mode)
    })
    try {
      expect((await tools.write("cancelled.txt", "never written")).error).toContain("write could not open")
    } finally {
      open.mockRestore()
    }
    expect(await handlers.get("turnFiles:summaries")!(event, "main", [turn])).toMatchObject([
      { files: 1, incomplete: false }
    ])

    const started = performance.now()
    const timer = new Promise<number>((resolve) => setTimeout(() => resolve(performance.now() - started), 25))
    const [timerDelay, result] = await Promise.all([timer, tools.write("missing.txt", "second\n")])
    expect(timerDelay).toBeLessThan(1000)
    expect(performance.now() - started).toBeLessThan(2500)
    expect(result.error).toBeUndefined()
    expect(await readFile(path.join(folder, "missing.txt"), "utf8")).toBe("second\n")
    expect(sqliteMarker.get(turn)).toBeUndefined()
    expect(await readdir(markerDirectory)).toHaveLength(1)
    expect(await handlers.get("turnFiles:summaries")!(event, "main", [turn])).toMatchObject([
      { files: 1, reverted: false, incomplete: true }
    ])
    await expect(handlers.get("turnFiles:preview")!(event, "main", turn)).resolves.toMatchObject({
      canApply: false
    })
    await expect(handlers.get("turnFiles:rewind")!(event, "main", turn)).rejects.toThrow(/记录不完整/)
    expect(await readFile(path.join(folder, "recorded.txt"), "utf8")).toBe("first\n")
    expect(sqliteMarker.get(turn)).toBeUndefined()
    expect(sqlite.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: 5000 })

    writer.exec("ROLLBACK")
    expect(await handlers.get("turnFiles:summaries")!(event, "main", [turn])).toMatchObject([
      { files: 1, reverted: false, incomplete: true }
    ])
    expect(sqliteMarker.get(turn)?.state).toBe("pending")
    await vi.waitFor(async () => expect(await readdir(markerDirectory)).toHaveLength(0))
  } finally {
    writer.close()
    sqlite.exec("PRAGMA busy_timeout=0")
    metadata.run("{}")
  }
}, 10000)

it("reserves fallback history before a write and keeps another attempt's marker on cancel", async () => {
  const turn = "concurrent-fallback-markers"
  const { folder, tools } = await sandbox("main", turn)
  const writer = new DatabaseSync(databasePath)
  const markerDirectory = path.join(root, "turn-file-incomplete")
  const cancelReached = Promise.withResolvers<void>()
  const allowCancel = Promise.withResolvers<void>()
  const openFile = fs.open.bind(fs)
  const open = vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
    if (filePath === path.join(folder, "cancelled.txt")) {
      cancelReached.resolve()
      await allowCancel.promise
      throw new Error("write could not open")
    }
    if (filePath === path.join(folder, "written.txt")) {
      // Both attempts have a durable marker before this file can be modified.
      expect(await readdir(markerDirectory)).toHaveLength(2)
    }
    return openFile(filePath, flags, mode)
  })
  writer.exec("BEGIN IMMEDIATE")
  const cancelled = tools.write("cancelled.txt", "never written")
  try {
    await Promise.race([
      cancelReached.promise,
      cancelled.then(() => {
        throw new Error("cancelled write never reached its open")
      })
    ])
    writer.exec("ROLLBACK")
    expect(fallbackIncompleteTurns("main", [turn], true)).toEqual([turn])
    expect(sqlite.prepare("SELECT event FROM turn_file_capture_events WHERE turn=?").get(turn))
      .toBeUndefined()
    writer.exec("BEGIN IMMEDIATE")
    expect((await tools.write("written.txt", "written")).error).toBeUndefined()
    allowCancel.resolve()
    expect((await cancelled).error).toContain("write could not open")
    expect(await readFile(path.join(folder, "written.txt"), "utf8")).toBe("written")
    expect(await readdir(markerDirectory)).toHaveLength(1)
    expect(fallbackIncompleteTurns("main", [turn])).toEqual([turn])
    writer.exec("ROLLBACK")
    expect(fallbackIncompleteTurns("main", [turn], true)).toEqual([turn])
    await vi.waitFor(async () => expect(await readdir(markerDirectory)).toHaveLength(0))
  } finally {
    allowCancel.resolve()
    await cancelled
    open.mockRestore()
    writer.close()
  }
})

it("keeps the history worker available after a single review request times out", async () => {
  const { tools } = await sandbox("main", "review-timeout")
  expect((await tools.write("once.txt", "first\n")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["review-timeout"])
  const id = Number(row("main", "review-timeout", "once.txt")?.id)
  const worker = workers.at(-1)!
  const post = vi.spyOn(worker, "postMessage").mockImplementationOnce(() => {})
  try {
    const timedOut = expect(getTurnPatch("main", "review-timeout", id)).rejects.toThrow(/超时/)
    expect((await tools.write("other.txt", "second\n")).error).toBeUndefined()
    await waitForTurnCaptures("main", ["review-timeout"])
    expect(row("main", "review-timeout", "other.txt")?.added).toBe(1)
    await timedOut
    expect(await getTurnPatch("main", "review-timeout", id)).toContain("+first")
    expect(workers.at(-1)).toBe(worker)
  } finally {
    post.mockRestore()
  }
})

it("saves and reviews an observation when the worker is slow to start", async () => {
  await Promise.all(workers.map((worker) => worker.terminate()))
  const turn = "slow-history-startup"
  const { tools } = await sandbox("main", turn)
  workerStartupDelayMs = TURN_FILE_REQUEST_TIMEOUT_MS + TURN_FILE_CHECKOUT_TIMEOUT_MS + 150
  try {
    expect((await tools.write("first.txt", "first saved file\n")).error).toBeUndefined()
    expect(sqlite.prepare("SELECT state FROM turn_file_capture_events WHERE turn=?").get(turn))
      .toEqual({ state: "pending" })
    await waitForTurnCaptures("main", [turn])
    const saved = row("main", turn, "first.txt")
    expect(saved).toMatchObject({ note: "", added: 1, removed: 0 })
    await workers.at(-1)!.terminate()
    await expect(getTurnPatch("main", turn, Number(saved?.id))).resolves.toContain("+first saved file")
  } finally {
    workerStartupDelayMs = 0
  }
}, 12_000)

it("does not start abandoned history workers after a slow worker exit", async () => {
  const turn = "slow-history-exit"
  const { tools } = await sandbox("main", turn)
  expect((await tools.write("first.txt", "saved before exit\n")).error).toBeUndefined()
  await waitForTurnCaptures("main", [turn])
  const id = Number(row("main", turn, "first.txt")?.id)
  const worker = workers.at(-1)!
  const terminate = worker.terminate.bind(worker)
  const release = Promise.withResolvers<void>()
  const exit = vi.spyOn(worker, "terminate").mockImplementation(() => release.promise.then(terminate))
  const workerCount = workers.length
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    expect(await getTurnPatch("main", turn, id)).toContain("+saved before exit")
    await vi.advanceTimersByTimeAsync(5000)
    expect(exit).toHaveBeenCalledTimes(1)
    for (let wave = 0; wave < 3; wave++) {
      const review = expect(getTurnPatch("main", turn, id)).rejects.toThrow(/超时/)
      await vi.advanceTimersByTimeAsync(5000)
      await review
    }
    expect(workers).toHaveLength(workerCount)
    release.resolve()
    await exit.mock.results[0]?.value
    await new Promise<void>((resolve) => setImmediate(resolve))
    await expect(getTurnPatch("main", turn, id)).resolves.toContain("+saved before exit")
    expect(workers).toHaveLength(workerCount + 1)
  } finally {
    release.resolve()
    exit.mockRestore()
    vi.useRealTimers()
  }
})

it.each([true, false])("recovers a stalled save worker only without further progress (%s)", async (
  progress
) => {
  const turn = `save-timeout-${progress}`
  const { tools } = await sandbox("main", turn)
  expect((await tools.write("once.txt", "first\n")).error).toBeUndefined()
  await waitForTurnCaptures("main", [turn])
  const id = Number(row("main", turn, "once.txt")?.id)
  const worker = workers.at(-1)!
  const send = worker.postMessage.bind(worker)
  const dropped = Promise.withResolvers<void>()
  const post = vi.spyOn(worker, "postMessage").mockImplementation((message, transfer) => {
    if (message.change?.path === "stalled.txt") dropped.resolve()
    else send(message, transfer)
  })
  vi.useFakeTimers()
  try {
    const write = tools.write("stalled.txt", "stalled observation\n")
    await dropped.promise
    await vi.advanceTimersByTimeAsync(TURN_FILE_REQUEST_TIMEOUT_MS + TURN_FILE_CHECKOUT_TIMEOUT_MS + 1)
    expect((await write).error).toBeUndefined()
    expect(await getTurnPatch("main", turn, id)).toContain("+first")
    if (progress) {
      expect((await tools.write("healthy.txt", "healthy observation\n")).error).toBeUndefined()
      await waitForTurnCaptures("main", [turn])
    }
    const exit = progress ? undefined : once(worker, "exit")
    await vi.advanceTimersByTimeAsync(TURN_FILE_REQUEST_TIMEOUT_MS + 1)
    await exit
    expect(await getTurnPatch("main", turn, id)).toContain("+first")
    expect(workers.at(-1) === worker).toBe(progress)
  } finally {
    vi.useRealTimers()
    post.mockRestore()
  }
})

it("lets a queued save finish after a stalled save times out", async () => {
  const turn = "queued-file-history"
  const { tools } = await sandbox("main", turn)
  await tools.write("warm.txt", "ready")
  await waitForTurnCaptures("main", [turn])
  const worker = workers.at(-1)!
  const send = worker.postMessage.bind(worker)
  const queued = Promise.withResolvers<() => void>()
  const post = vi.spyOn(worker, "postMessage").mockImplementation((message, transfer) => {
    if (message.change?.path === "first.txt") return
    if (message.change?.path === "second.txt") queued.resolve(() => send(message, transfer))
    else send(message, transfer)
  })
  vi.useFakeTimers()
  try {
    expect((await tools.write("first.txt", "first")).error).toBeUndefined()
    expect((await tools.write("second.txt", "second")).error).toBeUndefined()
    const deliver = await queued.promise
    await vi.advanceTimersByTimeAsync(TURN_FILE_REQUEST_TIMEOUT_MS + TURN_FILE_CHECKOUT_TIMEOUT_MS + 1)
    deliver()
    await waitForTurnCaptures("main", [turn])
    expect(row("main", turn, "second.txt")?.added).toBe(1)
    expect(sqlite.prepare("SELECT count(*) n FROM turn_file_capture_events WHERE turn=? AND state='pending'")
      .get(turn)).toEqual({ n: 1 })
  } finally {
    vi.useRealTimers()
    post.mockRestore()
  }
})

it("allows a delayed Windows save and its FIFO successors one shared evidence budget", async () => {
  const turn = "delayed-windows-save-budget"
  const { folder, tools } = await sandbox("main", turn)
  // An earlier observation can finish while its stalled identity read still holds the worker lane.
  await workers.at(-1)?.terminate()
  await tools.write("warm.txt", "ready")
  await waitForTurnCaptures("main", [turn])

  const observer = createFileObserver("main", turn, folder, () => "save-budget")
  const worker = workers.at(-1)!
  const send = worker.postMessage.bind(worker)
  type HeldObservation = { budget: number; deliver(): void }
  const submissions = new Map<string, PromiseWithResolvers<HeldObservation>>()
  const heldPorts = new Set<MessagePort>()
  const post = vi.spyOn(worker, "postMessage").mockImplementation((message, transfer) => {
    const submission = submissions.get(message.change?.path)
    if (!submission) return send(message, transfer)
    const port: MessagePort = message.port
    heldPorts.add(port)
    submission.resolve({ budget: message.deadline - Date.now(), deliver() {
      send(message, transfer)
      heldPorts.delete(port)
    } })
  })
  const content = Buffer.from("saved contents\n")
  async function capture(name: string, delayed: boolean) {
    const submission = Promise.withResolvers<HeldObservation>()
    submissions.set(name, submission)
    const file = path.join(folder, name)
    const observation = await observer.begin(file, true, undefined, { marketChecked: true })
    expect(observation?.canSnapshot).toBe(true)
    await writeFile(file, content)
    const identity = evidenceIdentity(await stat(file, { bigint: true }))
    await observation!.complete(null, content, delayed ? Promise.resolve(identity) : identity)
    return submission.promise
  }

  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  try {
    const first = await capture("first.txt", true)
    const second = await capture("second.txt", true)
    const following = await capture("following.txt", false)
    const saveMs = TURN_FILE_REQUEST_TIMEOUT_MS + TURN_FILE_CHECKOUT_TIMEOUT_MS
    const evidenceMs = TURN_FILE_DELAYED_IDENTITY_TIMEOUT_MS + historyStore.HISTORY_DISK_TIMEOUT_MS
    expect([first.budget, second.budget, following.budget]).toEqual([
      saveMs + evidenceMs,
      saveMs + evidenceMs + TURN_FILE_PATCH_TIMEOUT_MS,
      saveMs + evidenceMs + 2 * TURN_FILE_PATCH_TIMEOUT_MS
    ])

    await vi.advanceTimersByTimeAsync(saveMs + 2 * TURN_FILE_PATCH_TIMEOUT_MS + 1)
    for (const observation of [first, second, following]) observation.deliver()
    await waitForTurnCaptures("main", [turn])
    for (const name of ["first.txt", "second.txt", "following.txt"]) {
      expect(row("main", turn, name)).toMatchObject({ note: "", result: new Uint8Array(content) })
    }

    const later = await capture("later.txt", false)
    expect(later.budget).toBe(saveMs)
    later.deliver()
  } finally {
    for (const port of heldPorts) port.close()
    post.mockRestore()
    vi.useRealTimers()
    await waitForTurnCaptures("main", [turn])
  }
})

it("uses the hook-adjusted write arguments even if a post-write hook fails", async () => {
  const { folder, tools } = await sandbox("main", "hooks")
  const fixture = tools as unknown as {
    runPreToolUseHook: (name: string, args: unknown) => Promise<unknown>
    runHooks: (name: string, args: unknown) => Promise<unknown>
  }
  vi.spyOn(fixture, "runPreToolUseHook").mockResolvedValueOnce({
    updatedInput: { filePath: "effective.txt", content: "actual\r\n" }
  })
  vi.spyOn(fixture, "runHooks").mockRejectedValueOnce(new Error("post write hook failed"))
  expect((await tools.write("requested.txt", "requested")).error).toBeUndefined()
  expect(await readFile(path.join(folder, "effective.txt"), "utf8")).toBe("actual\r\n")
  await waitForTurnCaptures("main", ["hooks"])
  expect(row("main", "hooks", "effective.txt")).toMatchObject({
    result: new Uint8Array(Buffer.from("actual\r\n"))
  })
  expect(row("main", "hooks", "requested.txt")).toBeUndefined()
})

it("does no capture work for a read-only round", async () => {
  const { folder, tools } = await sandbox("main", "read")
  await writeFile(path.join(folder, "readme.txt"), "plain")
  const started = workers.length
  expect(await tools.read("readme.txt")).toContain("plain")
  expect(workers).toHaveLength(started)
  expect(
    sqlite.prepare("SELECT event FROM turn_file_capture_events WHERE turn='read'").get()
  ).toBeUndefined()
})

it("only rechecks market protection for recorded file mutations", async () => {
  const { folder, tools } = await sandbox("main", "market-probes")
  const withoutHistory = new LocalSandbox({ rootDir: folder, windowsSandbox: "none" })
  const marker = path.join(folder, MARKET_CONTENT_MARKER)
  const countProbes = () => vi.mocked(existsSync).mock.calls.filter(([file]) => file === marker).length

  vi.mocked(existsSync).mockClear()
  vi.mocked(access).mockClear()
  expect((await withoutHistory.write("baseline.txt", "baseline")).error).toBeUndefined()
  const baselineWrite = countProbes()
  expect(baselineWrite).toBeGreaterThan(0)
  expect(vi.mocked(access).mock.calls.filter(([file]) => file === marker)).toHaveLength(0)

  vi.mocked(existsSync).mockClear()
  vi.mocked(access).mockClear()
  expect((await tools.write("with-history.txt", "recorded")).error).toBeUndefined()
  expect(countProbes()).toBe(baselineWrite)
  await waitForTurnCaptures("main", ["market-probes"])
  expect(vi.mocked(access).mock.calls.filter(([file]) => file === marker)).toHaveLength(1)

  vi.mocked(existsSync).mockClear()
  vi.mocked(access).mockClear()
  expect((await withoutHistory.edit("baseline.txt", "baseline", "updated")).error).toBeUndefined()
  const baselineEdit = countProbes()
  expect(vi.mocked(access).mock.calls.filter(([file]) => file === marker)).toHaveLength(0)

  vi.mocked(existsSync).mockClear()
  vi.mocked(access).mockClear()
  expect((await tools.edit("with-history.txt", "recorded", "updated")).error).toBeUndefined()
  expect(countProbes()).toBe(baselineEdit)
  await waitForTurnCaptures("main", ["market-probes"])
  expect(vi.mocked(access).mock.calls.filter(([file]) => file === marker)).toHaveLength(1)
  expect(row("main", "market-probes", "with-history.txt")).toMatchObject({
    original: null,
    result: new Uint8Array(Buffer.from("updated"))
  })
})

it.each(["present", "unreadable"])("does not store file bytes when market protection is %s after an edit", async (markerState) => {
  const turn = `market-reclassified-${markerState}`
  const { folder, tools } = await sandbox("main", turn)
  const file = path.join(folder, "notes.txt")
  const marker = path.join(folder, MARKET_CONTENT_MARKER)
  await writeFile(file, "private preimage")
  const openFile = fs.open.bind(fs)
  const open = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
    if (target === file && typeof flags === "number" && (flags & constants.O_WRONLY)) {
      await writeFile(marker, "{}")
    }
    return openFile(target, flags, mode)
  })
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  if (markerState === "unreadable") {
    vi.mocked(access).mockImplementation(async (target, mode) => {
      if (target === marker) throw Object.assign(new Error("volume unavailable"), { code: "EIO" })
      return actual.access(target, mode)
    })
  }
  const post = vi.spyOn(Worker.prototype, "postMessage")
  try {
    expect((await tools.edit("notes.txt", "preimage", "result")).error).toBeUndefined()
    await waitForTurnCaptures("main", [turn])
    expect(row("main", turn, "notes.txt")).toMatchObject({
      original: null,
      result: null,
      guard: null,
      note: markerState === "present" ? "文件受市场资源保护" : "无法验证文件的市场资源保护状态"
    })
    const postedChange = post.mock.calls.map(([message]) => message.change)
      .find((change) => change?.turn === turn)
    expect(postedChange).toMatchObject({ before: undefined, after: undefined, target: null })
    expect(await readFile(file, "utf8")).toBe("private result")
  } finally {
    post.mockRestore()
    open.mockRestore()
    vi.mocked(access).mockImplementation(actual.access)
  }
})

it("excludes protected market paths reached through a rewritten symbolic alias", async () => {
  const turn = "market-alias"
  const { folder, tools } = await sandbox("main", turn)
  const market = path.join(folder, "market")
  const child = path.join(market, "child")
  await mkdir(child, { recursive: true })
  await writeFile(path.join(market, MARKET_CONTENT_MARKER), "{}")
  await symlink(child, path.join(folder, "alias"), "junction")

  const observer = createFileObserver("main", turn, folder, () => "market-alias")
  await expect(observer.begin(path.join(folder, "alias", "target.txt"))).resolves.toBeUndefined()
  const fixture = tools as unknown as {
    runPreToolUseHook: (name: string, args: unknown) => Promise<unknown>
  }
  vi.spyOn(fixture, "runPreToolUseHook").mockResolvedValueOnce({
    updatedInput: { filePath: "alias/target.txt" }
  })
  expect((await tools.write("ordinary.txt", "secret")).error).toContain("受保护")
  expect(await readdir(child)).toEqual([])
  expect(sqlite.prepare("SELECT event FROM turn_file_capture_events WHERE turn=?").get(turn))
    .toBeUndefined()
})

it("reuses the file lock's physical path for hidden-skill history without another synchronous probe", async () => {
  const folder = path.join(root, "skill-history")
  const hidden = path.join(folder, "disabled")
  const alias = path.join(root, "skill-history-alias")
  await mkdir(hidden, { recursive: true })
  await symlink(folder, alias, "junction")
  const begin = vi.fn(async () => undefined)
  const tools = new LocalSandbox({
    rootDir: alias,
    windowsSandbox: "none",
    turnFileObserver: { begin }
  })
  tools.setHiddenSkillDirs([hidden])

  expect((await tools.write("disabled/secret.txt", "secret")).error).toBeUndefined()
  expect((await tools.edit("disabled/secret.txt", "secret", "changed")).error).toBeUndefined()
  expect(begin).not.toHaveBeenCalled()
  expect(await readFile(path.join(hidden, "secret.txt"), "utf8")).toBe("changed")

  const file = path.join(alias, "ordinary.txt")
  await writeFile(file, "before")
  vi.mocked(lstatSync).mockClear()
  expect((await tools.edit("ordinary.txt", "before", "after")).error).toBeUndefined()
  expect(begin).toHaveBeenCalledOnce()
  expect(vi.mocked(lstatSync).mock.calls.filter(([candidate]) => candidate === file)).toHaveLength(2)
})

it.each([
  { operation: "edit", failure: "open", code: "EIO", expectedText: "original\n", pending: false },
  { operation: "edit", failure: "truncate", code: "EPERM", expectedText: "original\n", pending: false },
  { operation: "edit", failure: "truncate", code: "EIO", expectedText: "original\n", pending: true },
  { operation: "edit", failure: "writeFile", code: "EPERM", expectedText: "", pending: true },
  { operation: "write", failure: "writeFile", code: "EIO", expectedText: "", pending: true }
] as const)("tracks mutation uncertainty when $operation fails at $failure with $code", async (scenario) => {
  const turn = `failed-${scenario.operation}-${scenario.failure}-${scenario.code}`
  const { folder, tools } = await sandbox("main", turn)
  const file = "target.txt"
  const target = path.join(folder, file)
  if (scenario.operation === "edit") await writeFile(target, "original\n")

  const openFile = fs.open.bind(fs)
  const error = Object.assign(new Error("injected file I/O error"), { code: scenario.code })
  const open = vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
    const writing = filePath === target && typeof flags === "number" && (flags & constants.O_WRONLY)
    if (writing && scenario.failure === "open") throw error
    const handle = await openFile(filePath, flags, mode)
    if (writing && scenario.failure === "truncate") vi.spyOn(handle, "truncate").mockRejectedValueOnce(error)
    if (writing && scenario.failure === "writeFile") vi.spyOn(handle, "writeFile").mockRejectedValueOnce(error)
    return handle
  })
  try {
    const result = scenario.operation === "edit"
      ? await tools.edit(file, "original", "replacement")
      : await tools.write(file, "new content")
    expect(result.error).toContain(error.message)
  } finally {
    open.mockRestore()
  }

  expect(await readFile(target, "utf8")).toBe(scenario.expectedText)
  expect(row("main", turn, file)).toBeUndefined()
  const captureStates = sqlite
    .prepare("SELECT state FROM turn_file_capture_events WHERE thread=? AND turn=?")
    .all("main", turn)
  expect(captureStates).toEqual(scenario.pending ? [{ state: "pending" }] : [])
})

it.each(["write", "edit"] as const)("publishes a successful %s and runs PostToolUse while history is pending", async (kind) => {
  const { StateGraph, Annotation, END, START } = await import("@langchain/langgraph")
  const turn = `stop-before-file-capture-${kind}`
  const { folder } = await sandbox("main", turn)
  const onFileMutation = vi.fn()
  if (kind === "edit") await writeFile(path.join(folder, "stop.txt"), "before\n")
  const warm = await sandbox("main", "post-tool-worker-warm-" + kind)
  expect((await warm.tools.write("warm.txt", "worker ready")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["post-tool-worker-warm-" + kind])
  const saveStarted = Promise.withResolvers<void>()
  const saveGate = Promise.withResolvers<void>()
  const runGate = Promise.withResolvers<void>()
  const postHookStarted = Promise.withResolvers<void>()
  const worker = workers.at(-1)!
  const send = worker.postMessage.bind(worker)
  const post = vi.spyOn(worker, "postMessage").mockImplementation((message, transfer) => {
    if (message.change?.turn !== turn) {
      send(message, transfer)
      return
    }
    saveStarted.resolve()
    void saveGate.promise.then(() => send(message, transfer))
  })
  const observer = createFileObserver("main", turn, folder, () => "stopped-file-write")
  const tools = new LocalSandbox({
    rootDir: folder,
    runId: "main",
    onFileMutation,
    windowsSandbox: "none",
    turnFileObserver: observer
  })
  const fixture = tools as unknown as { runHooks: (event: string) => Promise<null> }
  vi.spyOn(fixture, "runHooks").mockImplementation(async (event) => {
    if (event === "PostToolUse") postHookStarted.resolve()
    return null
  })
  let toolResult: ReturnType<typeof tools.write> | undefined
  const graph = new StateGraph(Annotation.Root({ done: Annotation<boolean>() }))
    .addNode("write", async () => {
      toolResult = kind === "write"
        ? tools.write("stop.txt", "already on disk\n")
        : tools.edit("stop.txt", "before", "already on disk")
      await toolResult
      await runGate.promise
      return { done: true }
    })
    .addEdge(START, "write")
    .addEdge("write", END)
    .compile()
  const controller = new AbortController()
  const stopped = vi.fn()
  const settlement = graph
    .invoke({ done: false }, { signal: controller.signal })
    .then(() => undefined, stopped)
  try {
    await Promise.race([
      Promise.all([saveStarted.promise, postHookStarted.promise]),
      settlement.then(() => { throw new Error("Graph stopped before the file write") })
    ])
    expect(await toolResult).toMatchObject({ path: "stop.txt" })
    controller.abort()
    await vi.waitFor(() => expect(stopped).toHaveBeenCalled(), { timeout: 1000 })
    expect(await readFile(path.join(folder, "stop.txt"), "utf8")).toBe("already on disk\n")
    expect(row("main", turn, "stop.txt")).toBeUndefined()
    await vi.waitFor(() => expect(onFileMutation).toHaveBeenCalledExactlyOnceWith("stop.txt", kind))

    type Handler = (sender: IpcMainInvokeEvent, ...args: unknown[]) => unknown
    const handlers = new Map<string, Handler>()
    registerTurnFileHandlers(
      { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) } } as IpcMain,
      () => true,
      () => false,
      () => settlement
    )
    const summaries = (id: string) =>
      handlers.get("turnFiles:summaries")!({} as IpcMainInvokeEvent, "main", [id])
    const loaded = vi.fn()
    const summary = Promise.resolve(summaries(turn)).then(loaded)
    await expect(summaries("unrelated")).resolves.toEqual([])
    expect(loaded).not.toHaveBeenCalled()
    saveGate.resolve()
    await summary
    expect(loaded).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ turnId: turn, files: 1, incomplete: false })
    ])
    expect(waitForTurnCaptures("main", [turn])).toBeUndefined()
  } finally {
    saveGate.resolve()
    runGate.resolve()
    await toolResult
    await settlement
    await waitForTurnCaptures("main", [turn])
    post.mockRestore()
  }
})

it("clears the in-flight capture when history preparation fails before returning a ticket", async () => {
  const turn = "failed-file-capture-preparation"
  const { folder } = await sandbox("main", turn)
  const observer = createFileObserver("main", turn, folder, () => "unavailable-history")
  const failingRead = vi.spyOn(database, "exec").mockImplementationOnce(() => {
    throw new Error("Cannot read the history owner")
  })
  try {
    const preparing = observer.begin(path.join(folder, "missing.txt"))
    const pending = waitForTurnCaptures("main", [turn])
    expect(pending).toBeDefined()
    await expect(preparing).resolves.toBeUndefined()
    await pending
    expect(waitForTurnCaptures("main", [turn])).toBeUndefined()
  } finally {
    failingRead.mockRestore()
  }
})

it("rejects an external replacement and clears the cancelled marker through a transient database lock", async () => {
  const folder = path.join(root, "replace-race")
  await mkdir(folder)
  const target = path.join(folder, "race.txt")
  await writeFile(target, "original\n")
  const observer = createFileObserver("main", "replace-race", folder, () => "race")
  const writer = new DatabaseSync(databasePath)
  type Handler = (sender: IpcMainInvokeEvent, ...input: unknown[]) => unknown
  const handlers = new Map<string, Handler>()
  registerTurnFileHandlers(
    {
      handle: (channel: string, handler: Handler) => {
        handlers.set(channel, handler)
      }
    } as IpcMain,
    () => true,
    () => false
  )
  const summaries = (turn: string) =>
    handlers.get("turnFiles:summaries")!({} as IpcMainInvokeEvent, "main", [turn])
  const tools = new LocalSandbox({
    rootDir: folder,
    runId: "main",
    windowsSandbox: "none",
    turnFileObserver: {
      ...observer,
      async begin(file) {
        const ticket = await observer.begin(file)
        const supplied = path.join(folder, "other.txt")
        await writeFile(supplied, "external replacement\n")
        await rename(supplied, file)
        writer.exec("BEGIN IMMEDIATE")
        return ticket
      }
    }
  })
  try {
    expect((await tools.edit("race.txt", "original", "modified")).error).toContain(
      "modified externally"
    )
    expect(await readFile(target, "utf8")).toBe("external replacement\n")
    expect(row("main", "replace-race", "race.txt")).toBeUndefined()
    const marker = sqlite.prepare("SELECT event FROM turn_file_capture_events WHERE turn='replace-race'")
    expect(marker.get()).toBeDefined()
    const resolved = vi.fn()
    const afterCancellation = Promise.resolve(summaries("replace-race")).then(resolved)
    await expect(summaries("unrelated-turn")).resolves.toEqual([])
    expect(resolved).not.toHaveBeenCalled()
    expect(writer.isTransaction).toBe(true)
    writer.exec("ROLLBACK")
    await afterCancellation
    expect(resolved).toHaveBeenCalledExactlyOnceWith([])
    expect(marker.get()).toBeUndefined()
  } finally {
    writer.close()
  }
})

it.skipIf(process.platform === "win32")("keeps Shell telemetry out of the file-tool history", async () => {
  const turn = "file-history-with-shell"
  const folder = path.join(root, turn)
  await mkdir(folder)
  execFileSync("git", ["init", "-q", "-b", "initial"], { cwd: folder })
  const onFileMutation = vi.fn()
  const tools = new LocalSandbox({
    rootDir: folder,
    runId: "main",
    windowsSandbox: "none",
    shellFileTelemetry: true,
    onFileMutation,
    turnFileObserver: createFileObserver("main", turn, folder, () => "provider-call")
  })
  const startedWorkers = workers.length
  expect((await tools.execute("printf 'shell\\n' > shell.ts")).exitCode).toBe(0)
  expect(onFileMutation).toHaveBeenCalledWith(path.join(folder, "shell.ts"), "shell")
  expect(workers).toHaveLength(startedWorkers)
  expect(row("main", turn, "shell.ts")).toBeUndefined()

  expect((await tools.write("tracked.ts", "file tool\n")).error).toBeUndefined()
  await waitForTurnCaptures("main", [turn])
  const captured = row("main", turn, "tracked.ts")
  expect(captured).toMatchObject({
    shell: 0, added: 1, removed: 0, result: new Uint8Array(Buffer.from("file tool\n"))
  })
  expect((await tools.execute("printf 'replacement\\n' > tracked.ts")).exitCode).toBe(0)
  expect(await readFile(path.join(folder, "tracked.ts"), "utf8")).toBe("replacement\n")
  expect(row("main", turn, "tracked.ts")).toEqual(captured)
  expect(
    sqlite.prepare("SELECT state FROM turn_file_capture_events WHERE thread=? AND turn=?").all("main", turn)
  ).toEqual([{ state: "recorded" }])
})

it("creates the file when no history identity is available", async () => {
  const { folder, tools } = await sandbox("missing-thread", "without-history")
  expect(await tools.write("plain.txt", "tool output")).toMatchObject({ path: "plain.txt" })
  expect(await readFile(path.join(folder, "plain.txt"), "utf8")).toBe("tool output")
  expect(row("missing-thread", "without-history", "plain.txt")).toBeUndefined()
})

it.skipIf(process.platform === "win32")("can review a file whose name contains a newline", async () => {
  const { folder, tools } = await sandbox("main", "newline-name")
  const file = "two\nlines.txt"
  await writeFile(path.join(folder, file), "one\n")
  expect((await tools.edit(file, "one", "two")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["newline-name"])
  const patch = await getTurnPatch("main", "newline-name", Number(row("main", "newline-name", file)!.id))
  expect(parsePatch(patch)[0]?.hunks[0]?.lines).toEqual(["-one", "+two"])
})

it("loads the latest difference when three file selections arrive before the worker replies", async () => {
  const turn = "three-patch-selections"
  const { tools } = await sandbox("main", turn)
  const filenames = ["first.txt", "second.txt", "third.txt"]
  const ids: number[] = []
  for (const filename of filenames) {
    expect((await tools.write(filename, `${filename}\n`)).error).toBeUndefined()
    await waitForTurnCaptures("main", [turn])
    ids.push(Number(row("main", turn, filename)!.id))
  }

  const reviews = await Promise.allSettled(ids.map((id) => getTurnPatch("main", turn, id)))
  expect(reviews).toEqual(
    filenames.map((filename) => ({
      status: "fulfilled",
      value: expect.stringContaining(`+${filename}\n`)
    }))
  )
})

it("releases the idle worker and reopens its persisted history on demand", async () => {
  const { tools } = await sandbox("main", "worker-idle")
  expect((await tools.write("persisted.txt", "survives restart\n")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["worker-idle"])
  const change = row("main", "worker-idle", "persisted.txt")!
  const id = Number(change.id)
  vi.useFakeTimers()
  try {
    expect(await getTurnPatch("main", "worker-idle", id)).toContain("+survives restart")
    const stopped = once(workers.at(-1)!, "exit")
    await vi.advanceTimersByTimeAsync(5001)
    await stopped
  } finally {
    vi.useRealTimers()
  }
  const before = workers.length
  expect(await getTurnPatch("main", "worker-idle", id)).toContain("+survives restart")
  expect(workers).toHaveLength(before + 1)
})

it("records 128 small concurrent file-tool writes in a Git turn", async () => {
  const turn = "parallel-git-history"
  const { folder, tools } = await sandbox("main", turn)
  execFileSync("git", ["init", "-q"], { cwd: folder })
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "-qm", "initial"],
    { cwd: folder }
  )
  const results = await Promise.all(
    Array.from({ length: 128 }, (_, index) => tools.write(`file-${index}.txt`, `fixture ${index}\n`))
  )
  expect(results.every((result) => !result.error)).toBe(true)
  await waitForTurnCaptures("main", [turn])
  expect(sqlite.prepare("SELECT count(guard) AS n FROM turn_file_changes WHERE thread=? AND turn=?")
    .get("main", turn)).toEqual({ n: 128 })
  expect(sqlite.prepare("SELECT count(*) AS n FROM turn_file_capture_events WHERE thread=? AND turn=? AND state='pending'")
    .get("main", turn)).toEqual({ n: 0 })
})

function fillTurnCaptureEvents(turn: string, existing: number) {
  const insert = sqlite.prepare(
    "INSERT INTO turn_file_capture_events(thread,turn,event,state) VALUES ('main',?,?,'recorded')"
  )
  for (let index = existing; index < MAX_TURN_EVENTS; index++) insert.run(turn, `previous-${index}`)
}

it("keeps recorded changes rewindable after an over-limit edit fails before writing", async () => {
  const turn = "over-limit-failed-write"
  const { folder, tools } = await sandbox("main", turn)
  const target = path.join(folder, "unchanged.txt")
  await writeFile(target, "user content")
  expect((await tools.write("recorded.txt", "recorded content")).error).toBeUndefined()
  await waitForTurnCaptures("main", [turn])
  fillTurnCaptureEvents(turn, 1)

  type Handler = (sender: IpcMainInvokeEvent, ...input: unknown[]) => unknown
  const handlers = new Map<string, Handler>()
  registerTurnFileHandlers(
    { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) } } as IpcMain,
    () => true,
    () => false
  )
  const invoke = (channel: string, argument: unknown) =>
    handlers.get(`turnFiles:${channel}`)!({} as IpcMainInvokeEvent, "main", argument)
  const metadata = sqlite.prepare("UPDATE threads SET metadata=? WHERE thread_id='main'")
  const previous = sqlite.prepare("SELECT metadata FROM threads WHERE thread_id='main'").get()?.metadata
  metadata.run(JSON.stringify({ workspacePath: folder }))
  try {
    await expect(invoke("preview", turn)).resolves.toMatchObject({ canApply: true })
    const openFile = fs.open.bind(fs)
    const denyWrite = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
      if (file === target && typeof flags === "number" && (flags & constants.O_WRONLY)) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" })
      }
      return openFile(file, flags, mode)
    })
    try {
      expect((await tools.edit("unchanged.txt", "user content", "replacement")).error)
        .toContain("permission denied")
    } finally {
      denyWrite.mockRestore()
    }
    expect(await readFile(target, "utf8")).toBe("user content")
    await expect(invoke("summaries", [turn])).resolves.toMatchObject([{ files: 1, incomplete: false }])
    await expect(invoke("preview", turn)).resolves.toMatchObject({ canApply: true })

    expect((await tools.write("extra.txt", "unrecorded content")).error).toBeUndefined()
    await expect(invoke("summaries", [turn])).resolves.toMatchObject([{ files: 1, incomplete: true }])
    expect(row("main", turn, "")?.note).toBe("其余文件超过本轮记录上限")
    await expect(invoke("preview", turn)).resolves.toMatchObject({ canApply: false })
  } finally {
    metadata.run(previous ?? "{}")
  }
})

it("retains the durable over-limit capture for an uncertain write after another attempt cancels", async () => {
  const turn = "over-limit-uncertain-write"
  const { folder } = await sandbox("main", turn)
  fillTurnCaptureEvents(turn, 0)
  const observer = createFileObserver("main", turn, folder, () => "tool-call")
  const uncertainPath = path.join(folder, "uncertain.txt")
  const [uncertain, cancelled] = await Promise.all([
    observer.begin(uncertainPath),
    observer.begin(path.join(folder, "cancelled.txt"))
  ])
  const reader = new DatabaseSync(databasePath)
  try {
    const pending = reader.prepare(
      "SELECT count(*) AS n FROM turn_file_capture_events WHERE turn=? AND state='pending'"
    )
    expect(uncertain?.canSnapshot).toBe(false)
    expect(cancelled?.canSnapshot).toBe(false)
    expect(pending.get(turn)).toEqual({ n: 2 })
    await cancelled!.cancel()
    expect(pending.get(turn)).toEqual({ n: 1 })
    await writeFile(uncertainPath, "possibly partial data")
    await uncertain!.complete(undefined, undefined)
    await waitForTurnCaptures("main", [turn])
    expect(pending.get(turn)).toEqual({ n: 1 })
    expect(row("main", turn, "")).toBeUndefined()
  } finally {
    reader.close()
  }
})

it("keeps file tools and historical diffs available while the history queue is full", async () => {
  const warm = "queue-warmup"
  const { folder, tools } = await sandbox("main", warm)
  expect((await tools.write("once.txt", "first\n")).error).toBeUndefined()
  await waitForTurnCaptures("main", [warm])
  const id = Number(row("main", warm, "once.txt")?.id)
  const worker = workers.at(-1)!
  const send = worker.postMessage.bind(worker)
  const resume = Promise.withResolvers<void>()
  const post = vi.spyOn(worker, "postMessage").mockImplementation((message, transfer) => {
    if (message.change?.turn.startsWith("capture-queue-")) {
      void resume.promise.then(() => send(message, transfer))
    } else send(message, transfer)
  })
  const pending = sqlite.prepare("SELECT count(*) AS n FROM turn_file_capture_events WHERE turn=?")
  const turns = ["capture-queue-first", "capture-queue-second"]
  const active = 24
  const numberPerTurn = (128 + active) / turns.length
  try {
    for (const turn of turns) {
      const fixture = await sandbox("main", turn, folder)
      const writes = await Promise.all(Array.from({ length: numberPerTurn }, (_, index) =>
        fixture.tools.write(`${turn}-${index}.txt`, "ready\n")
      ))
      expect(writes.every((write) => !write.error)).toBe(true)
      expect(pending.get(turn)).toEqual({ n: numberPerTurn })
    }
    await vi.waitFor(() => expect(post.mock.calls.filter(([message]) => message.change)).toHaveLength(active))
    await expect(getTurnPatch("main", warm, id)).resolves.toContain("+first")
    const overflowTurn = "capture-queue-overflow"
    const overflow = await sandbox("side", overflowTurn)
    expect((await overflow.tools.write("overflow.txt", "still written\n")).error).toBeUndefined()
    expect(await readFile(path.join(overflow.folder, "overflow.txt"), "utf8")).toBe("still written\n")
    expect(pending.get(overflowTurn)).toEqual({ n: 1 })
    expect(row("side", overflowTurn, "overflow.txt")).toBeUndefined()
    expect(post.mock.calls.filter(([message]) => message.change)).toHaveLength(active)
  } finally {
    resume.resolve()
    await waitForTurnCaptures("main", turns)
    await waitForTurnCaptures("side", ["capture-queue-overflow"])
    post.mockRestore()
  }

  expect((await tools.write("after.txt", "second\n")).error).toBeUndefined()
  await waitForTurnCaptures("main", [warm])
  expect(row("main", warm, "after.txt")?.added).toBe(1)
  expect(workers.at(-1)).toBe(worker)
})

it("records edits in order when a brief SQLite write blocks capture admission", async () => {
  const turn = "brief-write-contention"
  const { folder, tools } = await sandbox("main", turn)
  const target = path.join(folder, "notes.txt")
  await writeFile(target, "before\n")
  expect((await tools.edit("notes.txt", "before", "temporary")).error).toBeUndefined()
  await waitForTurnCaptures("main", [turn])
  const writer = new DatabaseSync(databasePath)
  writer.exec("BEGIN IMMEDIATE")
  try {
    expect((await tools.edit("notes.txt", "temporary", "final")).error).toBeUndefined()
    expect(await readFile(target, "utf8")).toBe("final\n")
    // The file tool must return while the database is still locked.
    expect(await readdir(path.join(root, "turn-file-incomplete"))).toHaveLength(1)
    writer.exec("ROLLBACK")
    expect((await tools.edit("notes.txt", "final", "last")).error).toBeUndefined()
    await waitForTurnCaptures("main", [turn])
    const change = row("main", turn, "notes.txt")!
    expect(await getTurnPatch("main", turn, Number(change.id))).toContain("-before\n+last\n")
    expect(fallbackIncompleteTurns("main", [turn])).toEqual([])
  } finally {
    writer.close()
  }
})

it("recovers capture admission after SQLite unlocks without holding other file tools", async () => {
  const turn = "deferred-capture-admission"
  const otherTurn = "deferred-capture-neighbor"
  const { folder, tools } = await sandbox("main", turn)
  const other = await sandbox("side", otherTurn, folder)
  await writeFile(path.join(folder, "first.txt"), "original\n")
  const writer = new DatabaseSync(databasePath)
  writer.exec("BEGIN IMMEDIATE")
  let unlocked = false
  const timer = setTimeout(() => {
    writer.exec("ROLLBACK")
    unlocked = true
  }, 650)
  try {
    expect((await tools.edit("first.txt", "original", "middle")).error).toBeUndefined()
    const [edit, create, read] = await Promise.all([
      tools.edit("first.txt", "middle", "final"),
      other.tools.write("neighbor.txt", "other thread\n"),
      other.tools.read("first.txt")
    ])
    expect(edit.error).toBeUndefined()
    expect(create.error).toBeUndefined()
    expect(read).toMatch(/middle|final/)
    expect(unlocked).toBe(false)
    await Promise.all([waitForTurnCaptures("main", [turn]), waitForTurnCaptures("side", [otherTurn])])
    const change = row("main", turn, "first.txt")!
    expect(await getTurnPatch("main", turn, Number(change.id))).toContain("-original\n+final")
    expect(row("side", otherTurn, "neighbor.txt")?.added).toBe(1)
    expect(fallbackIncompleteTurns("main", [turn])).toEqual([])
    expect(fallbackIncompleteTurns("side", [otherTurn])).toEqual([])
  } finally {
    clearTimeout(timer)
    writer.close()
  }
}, 10000)

it("deletes a thread's deferred captures and keeps other threads' markers", async () => {
  const deletedThread = "deleted-sidecar-owner"
  const turn = "deleted-sidecar-turn"
  sqlite.prepare("INSERT INTO threads VALUES (?,3,'{}')").run(deletedThread)
  const deleted = await sandbox(deletedThread, turn)
  const retained = await sandbox("side", "retained-sidecar-turn")
  const writer = new DatabaseSync(databasePath)
  const markerDirectory = path.join(root, "turn-file-incomplete")
  try {
    writer.exec("BEGIN IMMEDIATE")
    expect((await deleted.tools.write("deleted.txt", "saved")).error).toBeUndefined()
    expect((await retained.tools.write("retained.txt", "saved")).error).toBeUndefined()
    await waitForTurnCaptures(deletedThread, [turn])
    await waitForTurnCaptures("side", ["retained-sidecar-turn"])
    expect(await readdir(markerDirectory)).toHaveLength(2)
    writer.exec("ROLLBACK")
    const cleanup = prepareTurnFileCaptureCleanup(database, deletedThread)
    sqlite.prepare("DELETE FROM threads WHERE thread_id=?").run(deletedThread)
    cleanup?.()
    await vi.waitFor(async () => expect(await readdir(markerDirectory)).toHaveLength(1))
    expect(fallbackIncompleteTurns("side", ["retained-sidecar-turn"], true))
      .toEqual(["retained-sidecar-turn"])
    await vi.waitFor(async () => expect(await readdir(markerDirectory)).toHaveLength(0))
  } finally {
    writer.close()
  }
})

it("cancels a file-tool write while waiting for SQLite capture admission", async () => {
  const turn = "stop-capture-admission"
  const { folder } = await sandbox("main", turn)
  const controller = new AbortController()
  const tools = new LocalSandbox({
    rootDir: folder,
    runId: "main",
    windowsSandbox: "none",
    abortSignal: controller.signal,
    turnFileObserver: createFileObserver("main", turn, folder, () => "cancelled-edit")
  })
  const target = path.join(folder, "notes.txt")
  await writeFile(target, "before\n")
  const writer = new DatabaseSync(databasePath)
  writer.exec("BEGIN IMMEDIATE")
  const exec = database.exec.bind(database)
  let abort: ReturnType<typeof setImmediate> | undefined
  const writeAttempt = vi.spyOn(database, "exec").mockImplementation((sql, parameters) => {
    if (!abort && sql.includes("INSERT INTO turn_file_capture_events")) {
      abort = setImmediate(() => controller.abort())
    }
    return exec(sql, parameters)
  })
  try {
    expect((await tools.edit("notes.txt", "before", "after")).error).toContain("取消")
    expect(await readFile(target, "utf8")).toBe("before\n")
    expect(waitForTurnCaptures("main", [turn])).toBeUndefined()
    expect(fallbackIncompleteTurns("main", [turn])).toEqual([])
  } finally {
    writeAttempt.mockRestore()
    clearImmediate(abort)
    writer.close()
  }
})

const hasSpareFilesystemThreads =
  process.platform !== "win32" && (Number(process.env.UV_THREADPOOL_SIZE) || 4) >= 4

it.each([false, true])("respects stop=%s when an edit's optional pre-write fingerprint stalls", async (stop) => {
  const turn = `pre-write-fingerprint-${stop}`
  const { folder } = await sandbox("main", turn)
  const controller = new AbortController()
  const tools = new LocalSandbox({
    rootDir: folder, runId: "main", windowsSandbox: "none", abortSignal: controller.signal,
    turnFileObserver: createFileObserver("main", turn, folder, () => "edit-call")
  })
  const file = path.join(folder, "source.txt")
  await writeFile(file, "original\n")
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const openFile = fs.open.bind(fs)
  const open = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
    const handle = await openFile(target, flags, mode)
    if (target === file && typeof flags === "number" && (flags & constants.O_WRONLY)) {
      vi.spyOn(handle, "stat").mockImplementationOnce(async () => {
        entered.resolve()
        await release.promise
        throw new Error("fingerprint unavailable")
      })
    }
    return handle
  })
  const edit = tools.edit("source.txt", "original", "updated")
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await entered.promise
    if (stop) controller.abort()
    const result = await Promise.race([
      edit, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("edit waited for optional evidence")), 2000)
      })
    ])
    if (stop) expect(result.error).toContain("取消")
    else expect(result.error).toBeUndefined()
    expect(await readFile(file, "utf8")).toBe(stop ? "original\n" : "updated\n")
  } finally {
    clearTimeout(timer)
    release.resolve()
    await edit
    open.mockRestore()
  }
  await waitForTurnCaptures("main", [turn])
  if (stop) expect(row("main", turn, "source.txt")).toBeUndefined()
  else expect(row("main", turn, "source.txt")).toMatchObject({ original: null, result: null, guard: null })
})

function releaseBlockedFilesystem(fifo: string) {
  const helper = spawn(process.execPath, [
    "-e",
    "const fs=require('node:fs'); fs.openSync(process.argv[1],fs.constants.O_RDWR); setTimeout(()=>{},500)",
    fifo
  ])
  return once(helper, "exit")
}

it.runIf(hasSpareFilesystemThreads).each(["preimage", "written-path", "written-descriptor"] as const)(
  "bounds extra %s evidence while eight file tools and an unrelated workspace continue",
  async (stage) => {
    const turn = `capture-stall-${stage}`
    const otherTurn = `healthy-during-${stage}`
    const { folder, tools } = await sandbox("main", turn)
    const { folder: otherFolder, tools: other } = await sandbox("side", otherTurn)
    const plain = new LocalSandbox({ rootDir: otherFolder, runId: "without-history", windowsSandbox: "none" })
    expect((await plain.write("baseline.txt", "healthy baseline\n")).error).toBeUndefined()
    const fifo = path.join(root, `optional-evidence-${stage}`)
    execFileSync("mkfifo", [fifo])
    auditFs.started = 0
    auditFs.fifo = fifo
    auditFs.git = stage === "written-descriptor" ? "" : folder
    auditFs.stallWrittenPath = stage === "written-path"
    const actualOpen = fs.open.bind(fs)
    let stallDescriptor = stage === "written-descriptor"
    const open = vi.spyOn(fs, "open").mockImplementation(async (candidate, flags, mode) => {
      const handle = await actualOpen(candidate, flags, mode)
      if (stallDescriptor && typeof candidate === "string" && candidate.startsWith(folder + path.sep) &&
        typeof flags === "number" && flags & constants.O_WRONLY) {
        const realStat = handle.stat.bind(handle)
        vi.spyOn(handle, "stat").mockImplementation(async (options) => {
          auditFs.started++
          const held = await actualOpen(fifo, "r")
          await held.close()
          return realStat(options)
        })
      }
      return handle
    })
    const startedAt = performance.now()
    const writes = Promise.all(Array.from({ length: 8 }, (_, index) =>
      tools.write(`write-${index}.txt`, "file-tool output\n")))
    let healthy: Promise<unknown> | undefined
    try {
      await vi.waitFor(() => expect(auditFs.started).toBe(1))
      const healthyStartedAt = performance.now()
      healthy = Promise.all([
        plain.read("baseline.txt"),
        plain.write("ordinary.txt", "ordinary tool output\n"),
        other.write("tracked.txt", "healthy history\n")
      ])
      const [read, ordinary, tracked] = await Promise.race([
        healthy as Promise<[string, object, object]>,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("healthy workspace timed out")), 750))
      ])
      expect(read).toContain("healthy baseline")
      expect(ordinary).toMatchObject({ path: "ordinary.txt" })
      expect(tracked).toMatchObject({ path: "tracked.txt" })
      expect(await readFile(path.join(otherFolder, "ordinary.txt"), "utf8")).toBe("ordinary tool output\n")
      const healthyToolsMs = Math.round(performance.now() - healthyStartedAt)
      const results = await Promise.race([
        writes,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("file tools waited for summary metadata")), 750))
      ])
      expect(results.every((result) => !result.error)).toBe(true)
      expect(await Promise.all(results.map((_, index) => readFile(path.join(folder, `write-${index}.txt`), "utf8"))))
        .toEqual(Array.from({ length: 8 }, () => "file-tool output\n"))
      await Promise.all([waitForTurnCaptures("main", [turn]), waitForTurnCaptures("side", [otherTurn])])
      const saved = row("side", otherTurn, "tracked.txt")!
      expect(saved).toMatchObject({ note: "", added: 1 })
      await expect(getTurnPatch("side", otherTurn, Number(saved.id))).resolves.toContain("+healthy history")
      expect(sqlite.prepare(
        "SELECT count(*) AS count FROM turn_file_changes WHERE thread='main' AND turn=? AND guard IS NULL AND result IS NULL"
      ).get(turn)).toEqual({ count: 8 })
      const nextStartedAt = performance.now()
      const next = await tools.write("next.txt", "the disk check is still stalled\n")
      const nextWriteMs = Math.round(performance.now() - nextStartedAt)
      expect(next).toMatchObject({ path: "next.txt" })
      expect(nextWriteMs).toBeLessThan(125)
      expect(await readFile(path.join(folder, "next.txt"), "utf8")).toBe("the disk check is still stalled\n")
      expect(auditFs.started).toBe(1)
      console.log(`Capture I/O (${stage}): healthy tools ${healthyToolsMs} ms, eight writes and history ${Math.round(nextStartedAt - startedAt)} ms, next write on the known slow workspace ${nextWriteMs} ms`)
    } finally {
      stallDescriptor = false
      auditFs.stallWrittenPath = false
      auditFs.git = ""
      await releaseBlockedFilesystem(fifo)
      await Promise.allSettled([writes, healthy])
      open.mockRestore()
      await Promise.all([waitForTurnCaptures("main", [turn]), waitForTurnCaptures("side", [otherTurn])])
    }
  }
)

it.runIf(hasSpareFilesystemThreads)(
  "keeps ordinary tools and two turns of same-workspace diffs available when only Git discovery stalls",
  async () => {
    const turn = "stalled-git-discovery"
    const { folder, tools } = await sandbox("main", turn)
    const plain = new LocalSandbox({ rootDir: folder, runId: "no-summary", windowsSandbox: "none" })
    expect((await plain.write("baseline-before.txt", "baseline before")).error).toBeUndefined()
    const fifo = path.join(root, "mounted-git-stall")
    execFileSync("mkfifo", [fifo])
    auditFs.git = path.join(folder, ".git")
    auditFs.fifo = fifo
    auditFs.started = 0
    // Only the Git marker uses the FIFO. Opening it occupies a real libuv worker.
    const writes = Promise.all(Array.from({ length: 8 }, (_, index) =>
      tools.write(`tracked-${index}.txt`, "captured contents")))
    try {
      await vi.waitFor(() => expect(auditFs.started).toBeGreaterThanOrEqual(1))
      const previous = await Promise.race([
        Promise.all([
          plain.write("baseline-after.txt", "baseline after"),
          tools.read("baseline-before.txt")
        ]),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 500))
      ])
      expect(previous?.[0]).toMatchObject({ path: "baseline-after.txt" })
      expect(previous?.[1]).toContain("baseline before")
      expect((await writes).every((result) => !result.error)).toBe(true)
      const secondTurn = `${turn}-follow-up`
      const followup = await sandbox("main", secondTurn, folder)
      expect((await followup.tools.edit("tracked-0.txt", "captured", "follow-up")).error).toBeUndefined()
      await waitForTurnCaptures("main", [turn, secondTurn])
      for (const [turnId, line] of [[turn, "+captured contents"], [secondTurn, "+follow-up contents"]]) {
        const saved = row("main", turnId, "tracked-0.txt")!
        await expect(getTurnPatch("main", turnId, Number(saved.id))).resolves.toContain(line)
      }
      expect(auditFs.started).toBe(1)
    } finally {
      auditFs.git = ""
      await releaseBlockedFilesystem(fifo)
      const results = await writes
      expect(results.every((result) => !result.error)).toBe(true)
      await waitForTurnCaptures("main", [turn])
    }
  }
)

it.runIf(hasSpareFilesystemThreads)(
  "keeps ordinary tools and another workspace's historical diff available during stalled Git evidence",
  async () => {
    const turn = "stalled-worker-git"
    const { folder, tools } = await sandbox("main", turn)
    const otherTurn = "healthy-workspace-during-worker-git-stall"
    const { folder: otherFolder, tools: other } = await sandbox("side", otherTurn)
    const plain = new LocalSandbox({ rootDir: folder, runId: "no-summary", windowsSandbox: "none" })
    const fifo = path.join(root, "worker-mounted-git-stall")
    execFileSync("mkfifo", [fifo])
    execFileSync("git", ["init", "-q"], { cwd: folder })
    execFileSync("git", ["init", "-q"], { cwd: otherFolder })
    expect((await plain.write("baseline-before.txt", "baseline before")).error).toBeUndefined()
    await Promise.all(workers.map((worker) => worker.terminate()))
    auditGitWorkers.length = 0
    auditWorkerGit = { git: path.join(folder, ".git"), fifo }
    try {
      expect((await tools.write("tracked.txt", "from history\n")).error).toBeUndefined()
      // This worker was just restarted. Measure isolation after its Git read begins.
      await vi.waitFor(() => expect(auditGitWorkers).toHaveLength(1), { timeout: 5000 })
      const previous = await Promise.race([
        Promise.all([
          plain.write("baseline-after.txt", "baseline after"),
          tools.read("baseline-before.txt"),
          other.write("other.txt", "from the healthy workspace\n")
        ]),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 500))
      ])
      expect(previous?.[0]).toMatchObject({ path: "baseline-after.txt" })
      expect(previous?.[1]).toContain("baseline before")
      expect(previous?.[2]).toMatchObject({ path: "other.txt" })
      expect(auditGitWorkers).toHaveLength(1)
      await waitForTurnCaptures("main", [turn])
      await waitForTurnCaptures("side", [otherTurn])
      const saved = row("main", turn, "tracked.txt")!
      expect(saved).toMatchObject({ guard: null, added: 1 })
      const otherSaved = row("side", otherTurn, "other.txt")!
      expect(otherSaved).toMatchObject({ guard: null, added: 1, note: "" })
      await expect(getTurnPatch("side", otherTurn, Number(otherSaved.id))).resolves.toContain(
        "+from the healthy workspace"
      )
      const originalWorker = workers.at(-1)
      // Reset the main worker idle timer using a normal successful review.
      vi.useFakeTimers()
      try {
        await expect(getTurnPatch("main", turn, Number(saved.id))).resolves.toContain("+from history")
        await vi.advanceTimersByTimeAsync(5100)
        await expect(getTurnPatch("main", turn, Number(saved.id))).resolves.toContain("+from history")
        expect(workers.at(-1)).toBe(originalWorker)
      } finally {
        vi.useRealTimers()
      }
    } finally {
      auditWorkerGit = undefined
      await releaseBlockedFilesystem(fifo)
      await Promise.all([waitForTurnCaptures("main", [turn]), waitForTurnCaptures("side", [otherTurn])])
    }
  }
)

it.each([
  { nextReadMs: 80, outcome: { status: "fulfilled", value: "available" } },
  {
    nextReadMs: 200,
    outcome: { status: "rejected", reason: expect.any(historyStore.TurnFileVerificationTimeoutError) }
  }
])("settles queued captures after the total budget while a read takes $nextReadMs ms", async ({ nextReadMs, outcome }) => {
  const { folder } = await sandbox("main", "compound-evidence-timeout")
  const readAfter = (ms: number) => () => new Promise<void>((resolve) => setTimeout(resolve, ms))
  const finishedQueuedCheck = vi.fn()
  vi.useFakeTimers()
  try {
    const checks = Promise.allSettled([
      historyStore.verifyTurnFileCapture(folder, async ({ read }) => {
        await read(readAfter(80))
        await read(readAfter(nextReadMs))
      }),
      historyStore.verifyTurnFileCapture(folder, ({ read }) => read(async () => "available"))
        .finally(finishedQueuedCheck)
    ])
    await vi.advanceTimersByTimeAsync(150)
    expect(finishedQueuedCheck).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(80 + nextReadMs - 150)
    const [expired, queued] = await checks
    expect(expired).toEqual({ status: "rejected", reason: expect.any(historyStore.TurnFileVerificationTimeoutError) })
    expect(queued).toEqual(outcome)
  } finally {
    vi.useRealTimers()
  }
})

it("allows the post-write market lookup to finish within its background budget", async () => {
  const { folder } = await sandbox("main", "slow-market-recheck")
  await writeFile(path.join(folder, "tracked.txt"), "recorded contents")
  const target = await historyStore.filePathGuard(folder, "tracked.txt")
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  const marker = path.join(folder, MARKET_CONTENT_MARKER)
  const entered = Promise.withResolvers<void>()
  vi.mocked(access).mockImplementation(async (file, mode) => {
    if (file === marker) {
      entered.resolve()
      await new Promise<void>((resolve) => setTimeout(resolve, 200))
    }
    return actual.access(file, mode)
  })
  vi.useFakeTimers()
  try {
    const result = historyStore.canKeepTurnFileSnapshot(folder, "tracked.txt", target)
    await entered.promise
    await vi.advanceTimersByTimeAsync(200)
    await expect(result).resolves.toBe(true)
  } finally {
    vi.useRealTimers()
    vi.mocked(access).mockImplementation(actual.access)
  }
})

it("can review and rewind an edit when several ancestor marker reads complete slowly", async () => {
  const turn = "slow-ancestor-markers"
  const { folder, tools } = await sandbox("main", turn)
  const relative = path.join("a", "b", "c", "d", "sample.txt")
  const file = path.join(folder, relative)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, "original\nkeep\n")
  execFileSync("git", ["init", "-q"], { cwd: path.dirname(file) })
  execFileSync("git", ["add", "sample.txt"], { cwd: path.dirname(file) })
  execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "initial"
  ], { cwd: path.dirname(file) })
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  const markers = new Set([file, path.dirname(file), path.dirname(path.dirname(file))].map(
    (ancestor) => path.join(ancestor, MARKET_CONTENT_MARKER)
  ))
  const metadata = sqlite.prepare("UPDATE threads SET metadata=? WHERE thread_id='main'")
  const previous = sqlite.prepare("SELECT metadata FROM threads WHERE thread_id='main'").get()?.metadata
  metadata.run(JSON.stringify({ workspacePath: folder }))
  const event = {} as IpcMainInvokeEvent
  const handlers = new Map<string, (sender: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>()
  registerTurnFileHandlers(
    { handle: (channel, handler) => { handlers.set(channel, handler) } } as IpcMain,
    (sender, thread) => sender === event && thread === "main",
    () => false
  )
  try {
    vi.mocked(access).mockImplementation(async (name, mode) => {
      if (typeof name === "string" && markers.delete(name)) {
        await new Promise((resolve) => setTimeout(resolve, 185))
      }
      return actual.access(name, mode)
    })
    expect((await tools.edit(relative, "original", "edited")).error).toBeUndefined()
    await waitForTurnCaptures("main", [turn])
    expect(markers.size).toBe(0)
    const saved = row("main", turn, relative)!
    expect(saved).toMatchObject({ added: 1, removed: 1, note: "", guard: expect.any(String) })
    await expect(getTurnPatch("main", turn, Number(saved.id))).resolves.toContain("-original\n+edited")
    await handlers.get("turnFiles:rewind")!(event, "main", turn)
    expect(await readFile(file, "utf8")).toBe("original\nkeep\n")
  } finally {
    metadata.run(previous ?? "{}")
    vi.mocked(access).mockImplementation(actual.access)
  }
})

it.runIf(hasSpareFilesystemThreads)("verifies queued captures after a transient post-write market stall", async () => {
  const turn = "transient-market-stall"
  const { folder } = await sandbox("main", turn)
  const warm = await sandbox("main", "warm-transient-market", folder)
  expect((await warm.tools.write("warm.txt", "worker ready")).error).toBeUndefined()
  await waitForTurnCaptures("main", ["warm-transient-market"])

  const observer = createFileObserver("main", turn, folder, () => "concurrent-writes")
  const files = ["stalled.txt", "healthy.txt"].map((name) => path.join(folder, name))
  const captures = await Promise.all(files.map((file) => observer.begin(file, true, undefined, { marketChecked: true })))
  expect(captures.map((capture) => capture?.canSnapshot)).toEqual([true, true])
  const content = Buffer.from("written text\n")
  const identities = await Promise.all(files.map(async (file) => {
    await writeFile(file, content, { flag: "wx" })
    return evidenceIdentity(await stat(file, { bigint: true }))
  }))

  const fifo = path.join(root, "transient-market-marker")
  execFileSync("mkfifo", [fifo])
  const [stalledMarker, healthyMarker] = files.map((file) => path.join(file, MARKET_CONTENT_MARKER))
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  const entered = Promise.withResolvers<void>()
  const healthyLookup = vi.fn()
  let blocked = false
  vi.mocked(access).mockImplementation(async (file, mode) => {
    if (file === stalledMarker) {
      blocked = true
      entered.resolve()
      const handle = await actual.open(fifo, "r")
      await handle.close()
    }
    if (file === healthyMarker) healthyLookup()
    return actual.access(file, mode)
  })
  try {
    await Promise.all(captures.map((capture, index) => capture!.complete(null, content, identities[index])))
    await entered.promise
    await vi.waitFor(() => expect(row("main", turn, "stalled.txt")).toMatchObject({
      added: null, result: null, note: "无法验证文件的市场资源保护状态"
    }))
    expect(healthyLookup).not.toHaveBeenCalled()
    expect(sqlite.prepare("SELECT count(*) n FROM turn_file_capture_events WHERE turn=? AND state='pending'").get(turn))
      .toEqual({ n: 1 })
    await releaseBlockedFilesystem(fifo)
    blocked = false

    await waitForTurnCaptures("main", [turn])
    expect(healthyLookup).toHaveBeenCalledTimes(1)
    expect(row("main", turn, "healthy.txt")).toMatchObject({
      added: 1, removed: 0, result: new Uint8Array(content), note: ""
    })
  } finally {
    vi.mocked(access).mockImplementation(actual.access)
    if (blocked) await releaseBlockedFilesystem(fifo)
    await waitForTurnCaptures("main", [turn])
  }
})

it.runIf(hasSpareFilesystemThreads)(
  "bounds post-write market checks and drops snapshots when protection cannot be verified",
  async () => {
    const turn = "stalled-market-recheck"
    const { folder, tools } = await sandbox("main", turn)
    const otherTurn = "healthy-workspace-during-market-stall"
    const { folder: otherFolder, tools: other } = await sandbox("side", otherTurn)
    const otherFile = path.join(otherFolder, "other.txt")
    await writeFile(otherFile, "original\n")
    execFileSync("git", ["init", "-q"], { cwd: otherFolder })
    execFileSync("git", ["add", "--", "other.txt"], { cwd: otherFolder })
    execFileSync("git", [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
      "commit", "-qm", "initial"
    ], { cwd: otherFolder })
    const plain = new LocalSandbox({ rootDir: folder, runId: "no-summary", windowsSandbox: "none" })
    const fifo = path.join(root, "post-write-marker-stall")
    execFileSync("mkfifo", [fifo])
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const marker = path.join(folder, MARKET_CONTENT_MARKER)
    const entered = vi.fn()
    vi.mocked(access).mockImplementation(async (file, mode) => {
      if (file === marker) {
        entered()
        const blocked = await actual.open(fifo, "r")
        await blocked.close()
      }
      return actual.access(file, mode)
    })
    const metadata = sqlite.prepare("UPDATE threads SET metadata=? WHERE thread_id='side'")
    metadata.run(JSON.stringify({ workspacePath: otherFolder }))
    const writes = Promise.all(Array.from({ length: 8 }, (_, index) =>
      tools.write(`tracked-${index}.txt`, "sensitive contents")))
    try {
      await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(1))
      const previous = await Promise.race([
        Promise.all([
          plain.write("plain.txt", "ordinary write"),
          other.edit("other.txt", "original", "healthy history")
        ]),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 500))
      ])
      expect(previous).toMatchObject([{ path: "plain.txt" }, { path: "other.txt" }])
      const finished = await Promise.race([
        writes,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 250))
      ])
      expect(finished?.every((result) => !result.error)).toBe(true)
      await Promise.all([waitForTurnCaptures("main", [turn]), waitForTurnCaptures("side", [otherTurn])])
      expect(entered).toHaveBeenCalledTimes(1)
      const rows = sqlite.prepare(
        "SELECT note, result FROM turn_file_changes WHERE thread=? AND turn=?"
      ).all("main", turn)
      expect(rows).toHaveLength(8)
      expect(rows.every(({ result }) => result === null)).toBe(true)
      expect(rows).toContainEqual({ result: null, note: "无法验证文件的市场资源保护状态" })
      const followup = await Promise.race([
        tools.write("follow-up.txt", "follow-up write"),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 150))
      ])
      expect(followup).toMatchObject({ path: "follow-up.txt" })
      const saved = row("side", otherTurn, "other.txt")
      expect(saved).toMatchObject({ note: "", added: 1, guard: expect.any(String) })
      await expect(getTurnPatch("side", otherTurn, Number(saved?.id))).resolves.toContain("+healthy history")

      const event = {} as IpcMainInvokeEvent
      const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>()
      registerTurnFileHandlers(
        { handle: (channel, handler) => { handlers.set(channel, handler) } } as IpcMain,
        (sender, thread) => sender === event && thread === "side",
        () => false
      )
      await handlers.get("turnFiles:rewind")!(event, "side", otherTurn)
      expect(await readFile(otherFile, "utf8")).toBe("original\n")
    } finally {
      metadata.run("{}")
      vi.mocked(access).mockImplementation(actual.access)
      await releaseBlockedFilesystem(fifo)
      await writes
      await Promise.all([waitForTurnCaptures("main", [turn]), waitForTurnCaptures("side", [otherTurn])])
    }
  }
)

it("records Git evidence for 128 concurrent writes in newly created directories", async () => {
  const turn = "parallel-git-history-different-dirs"
  const { folder, tools } = await sandbox("main", turn)
  execFileSync("git", ["init", "-q"], { cwd: folder })
  execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "initial"
  ], { cwd: folder })
  const results = await Promise.all(
    Array.from({ length: 128 }, (_, index) => tools.write(`nested-${index}/file.txt`, `fixture ${index}\n`))
  )
  expect(results.every((result) => !result.error)).toBe(true)
  await waitForTurnCaptures("main", [turn])
  const saved = sqlite.prepare("SELECT count(guard) AS n, count(*) as actual FROM turn_file_changes WHERE thread=? AND turn=?").get("main", turn)
  expect(saved).toMatchObject({ n: 128 })
})

it.each(["written", ""])("blocks late no-Git evidence when a repository disappears after writing %j", async (contents) => {
  const { folder } = await sandbox("main", contents ? "late-git-removal" : "late-empty-git-removal")
  const git = path.join(folder, ".git")
  await mkdir(git)
  const file = path.join(folder, "sample.txt")
  await writeFile(file, contents, { flag: "wx" })
  const { mtimeNs, ctimeNs } = await stat(file, { bigint: true })
  await rm(git, { recursive: true })
  expect(await historyStore.wasOutsideGitAtWrite(
    folder, String(mtimeNs), new AbortController().signal, undefined, contents ? undefined : String(ctimeNs)
  )).toBe(false)
})

it("uses a sibling's completed parent check when creating the first empty file in a deep directory", async () => {
  const turn = "deep-no-git-empty"
  const { folder, tools } = await sandbox("main", turn)
  const relative = path.join("new", "nested", "empty.txt")
  const parent = path.dirname(path.join(folder, relative))
  const observer = createFileObserver("main", turn, folder, () => "sibling")
  let sibling: Awaited<ReturnType<typeof observer.begin>>
  const directMarkerChecked = Promise.withResolvers<void>()
  const finishDiscovery = Promise.withResolvers<void>()
  const discover = vi.spyOn(historyStore, "findFileGitRoot").mockImplementation(async (base, relative, onMissing) => {
    const checked = path.dirname(path.join(await realpath(base), relative))
    await expect(fs.lstat(path.join(checked, ".git"))).rejects.toMatchObject({ code: "ENOENT" })
    onMissing?.(checked)
    if (checked === parent) directMarkerChecked.resolve()
    await finishDiscovery.promise
    return undefined
  })
  const sent = vi.spyOn(Worker.prototype, "postMessage")
  const guard = historyStore.filePathGuard
  const readBeforeWrite = vi.spyOn(historyStore, "filePathGuard").mockImplementationOnce(async (...args) => {
    sibling = await observer.begin(path.join(parent, "sibling.txt"))
    await directMarkerChecked.promise
    return guard(...args)
  })
  try {
    expect((await tools.write(relative, "")).error).toBeUndefined()
    await sibling?.cancel()
    await waitForTurnCaptures("main", [turn])
    expect(sent).toHaveBeenCalledWith(
      expect.objectContaining({ change: expect.objectContaining({ turn, absentGitParent: parent }) }),
      expect.any(Array)
    )
    expect(row("main", turn, relative)).toMatchObject({ original: null, result: new Uint8Array() })
  } finally {
    finishDiscovery.resolve()
    await sibling?.cancel()
    sent.mockRestore()
    readBeforeWrite.mockRestore()
    discover.mockRestore()
  }
})

it("blocks late non-Git evidence for an unobserved ancestor whose Git marker disappeared", async () => {
  const { folder } = await sandbox("main", "late-ancestor-git-removal")
  const parent = path.join(folder, "child")
  const git = path.join(folder, ".git")
  await mkdir(parent)
  await mkdir(git)
  const file = path.join(parent, "file.txt")
  await writeFile(file, "edited")
  const { mtimeNs } = await stat(file, { bigint: true })
  await rm(git, { recursive: true })
  expect(await historyStore.wasOutsideGitAtWrite(
    parent, String(mtimeNs), new AbortController().signal, parent
  )).toBe(false)
})


it.each([
  { holdMs: 650, savesHistory: true },
  { holdMs: 2400, savesHistory: false }
])("retries a busy worker without saving expired file history ($holdMs ms)", async ({ holdMs, savesHistory }) => {
  const turn = `worker-write-contention-${holdMs}`
  const { folder, tools } = await sandbox("main", turn)
  expect((await tools.write("warm.txt", "warm\n")).error).toBeUndefined()
  await waitForTurnCaptures("main", [turn])
  const worker = workers.at(-1)!
  const writer = new DatabaseSync(databasePath)
  const send = worker.postMessage.bind(worker)
  const released = Promise.withResolvers<void>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const post = vi.spyOn(worker, "postMessage").mockImplementation((message, transfer) => {
    if (message.change?.turn === turn && message.change.path === "retained.txt") {
      // The marker and actual file already exist. Contend only with the worker
      // saving the snapshot, after the model's file operation has succeeded.
      writer.exec("BEGIN IMMEDIATE")
      timer = setTimeout(() => {
        writer.exec("ROLLBACK")
        released.resolve()
      }, holdMs)
    }
    return send(message, transfer)
  })
  try {
    expect((await tools.write("retained.txt", "new fixture value\n")).error).toBeUndefined()
    expect(await readFile(path.join(folder, "retained.txt"), "utf8")).toBe("new fixture value\n")
    await vi.waitFor(() => expect(timer).toBeDefined())
    await Promise.all([waitForTurnCaptures("main", [turn]), released.promise])
    const change = row("main", turn, "retained.txt")
    const event = sqlite.prepare(
      "SELECT state FROM turn_file_capture_events WHERE turn=? AND state='pending'"
    ).get(turn)
    if (savesHistory) {
      expect(change?.added).toBe(1)
      expect(await getTurnPatch("main", turn, Number(change?.id))).toContain("+new fixture value")
      expect(event).toBeUndefined()
    } else {
      expect(change).toBeUndefined()
      expect(event?.state).toBe("pending")
    }
  } finally {
    clearTimeout(timer)
    post.mockRestore()
    writer.close()
  }
}, 10000)
