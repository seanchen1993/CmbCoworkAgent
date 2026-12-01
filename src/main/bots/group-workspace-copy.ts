import { randomUUID } from "node:crypto"
import { lstatSync, readFileSync, renameSync } from "node:fs"
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import { BotError } from "../../shared/bots/contracts"
import { botIdentifier } from "../../shared/bots/validation"
import {
  WORKSPACE_FILE_SCAN_PAGE_MAX_BYTES,
  WORKSPACE_FILE_SCAN_PAGE_MAX_ENTRIES
} from "../../shared/workspace-file-scan"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { WorkspaceFileScanSession } from "../workspace-file-scan/client"
import { exportBotFile } from "./file-copy"
import { botDirectory } from "./paths"
import { validateWorkspaceDirectory } from "../services/workspace-validation"
import { copyGroupDeliverables } from "./group-chat-copy"
import type { BotGroupCopiedWork } from "./thread-context"

const receiptName = ".bot-workspace-copy.json"
const folderName = "带入的文件"
const privateFolder = "私聊工作空间"
const catalogName = ".bot-task-folders.json"

interface TaskFolder {
  id: string
  workspaceFolder: string
  files?: string[]
}
const base = () => join(getCmbCoworkAgentDataRoot(), "bots")

function stagingPath(botId: string, threadId: string) {
  return join(botDirectory(base(), "attachments", botId), ".group-files-" + botIdentifier(threadId))
}

// A complete staging directory and the installed group folder carry the same receipt.
// A duplicate activation can therefore never overwrite files the group has already edited.
function receipt(directory: string, threadId: string, includePrivateWorkspace?: boolean): number | undefined {
  const folder = lstatSync(directory, { throwIfNoEntry: false })
  if (!folder) return undefined
  const path = join(directory, receiptName)
  const file = folder.isDirectory() && lstatSync(path, { throwIfNoEntry: false })
  if (file && file.isFile() && file.size <= 1024) {
    const saved = JSON.parse(readFileSync(path, "utf8"))
    // Older receipts always included the private workspace.
    if (saved?.threadId === threadId && Number.isSafeInteger(saved.count) && saved.count >= 0 &&
        (includePrivateWorkspace === undefined || (saved.includePrivateWorkspace ?? true) === includePrivateWorkspace))
      return saved.count
  }
  throw new BotError("CONFLICT", "工作空间副本与这次接入不一致，请重新生成指令。")
}

function contains(root: string, path: string) {
  const diff = relative(root, path)
  return diff !== ".." && !diff.startsWith(".." + sep) && !isAbsolute(diff)
}

async function copyVisibleFiles(source: string, destination: string) {
  await mkdir(destination, { recursive: true })
  // Use the same paged file list as the App library, with a private scan session.
  const scan = new WorkspaceFileScanSession(randomUUID(), source)
  let count = 0
  let continuation: string | undefined
  try {
    await scan.open()
    do {
      const page = await scan.next(WORKSPACE_FILE_SCAN_PAGE_MAX_ENTRIES, WORKSPACE_FILE_SCAN_PAGE_MAX_BYTES, continuation)
      for (const entry of page.files) {
        const from = join(source, entry.path)
        const name = relative(source, from)
        if (!name || name === ".." || name.startsWith(".." + sep) || isAbsolute(name))
          throw new BotError("CONFLICT", "工作空间文件超出范围。")
        const stat = await lstat(from)
        if (stat.isSymbolicLink() || (await realpath(from)) !== from) continue
        const to = join(destination, name)
        if (entry.is_dir && stat.isDirectory()) {
          await mkdir(to, { recursive: true })
        } else if (!entry.is_dir && stat.isFile()) {
          await mkdir(dirname(to), { recursive: true })
          await exportBotFile(source, from, to)
          // Scripts keep their executable bit without carrying permissions for other users.
          if (process.platform !== "win32" && (stat.mode & 0o111)) await chmod(to, 0o700)
          count++
        }
      }
      if (page.done) return count
      continuation = page.continuation
    } while (true)
  } finally {
    await scan.close()
  }
}

// Name collisions, including two selected tasks that use the same directory, never replace a live draft.
async function deliveryFolder(workspace: string) {
  for (let index = 1; ; index++) {
    const name = index === 1 ? "已交付附件" : "已交付附件 " + index
    try {
      await mkdir(join(workspace, name))
      return name
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
  }
}

function preparedWorks(works: BotGroupCopiedWork[], folders: TaskFolder[]) {
  const toCopy = works.filter(work => !work.workspaceReference)
  if (!Array.isArray(folders) || folders.length !== toCopy.length)
    throw new BotError("CONFLICT", "任务文件副本与所选任务不一致。")
  let copied = 0
  return works.map(({ retained, retainedWorkspace, sourceWorkspace, ...work }) => {
    if (work.workspaceReference) return work
    const folder = folders[copied++]
    if (folder?.id !== work.id || (folder.workspaceFolder !== privateFolder &&
      !/^任务工作空间\/\d+-[^/\\<>:"|?*\x00-\x1f]+$/u.test(folder.workspaceFolder)))
      throw new BotError("CONFLICT", "找不到所选任务的工作目录副本。")
    return { ...work, workspaceFolder: folder.workspaceFolder, ...(folder.files?.length ? { files: folder.files } : {}) }
  })
}

export const groupWorkspaceCopy = {
  async prepare(botId: string, threadId: string, works: BotGroupCopiedWork[], includePrivateWorkspace: boolean) {
    const staged = stagingPath(botId, threadId)
    const saved = receipt(staged, threadId, includePrivateWorkspace)
    if (saved !== undefined) {
      const folders: TaskFolder[] = JSON.parse(await readFile(join(staged, catalogName), "utf8"))
      return { count: saved, works: preparedWorks(works, folders) }
    }
    const temporary = staged + ".partial"
    // Only one preparation per operation runs on this host. A restart may leave an unfinished copy.
    await rm(temporary, { recursive: true, force: true })
    await mkdir(temporary, { mode: 0o700 })
    try {
      const privateRoot = botDirectory(base(), "workspaces", botId)
      const botsRoot = dirname(dirname(privateRoot))
      const sources = new Map<string, string>()
      const folders: TaskFolder[] = []
      let count = 0
      if (includePrivateWorkspace) {
        count = await copyVisibleFiles(privateRoot, join(temporary, privateFolder))
        sources.set(privateRoot, privateFolder)
      }
      for (const [index, work] of works.entries()) {
        if (work.workspaceReference) continue
        const source = work.sourceWorkspace ? await validateWorkspaceDirectory(work.sourceWorkspace) : privateRoot
        if (work.sourceWorkspace && (await lstat(work.sourceWorkspace)).isSymbolicLink())
          throw new BotError("CONFLICT", `「${work.title}」的工作目录已变化，请重新选择。`)
        if (contains(source, botsRoot) || (contains(botsRoot, source) && !contains(privateRoot, source)))
          throw new BotError("CONFLICT", `「${work.title}」的目录包含其他 Bot 的数据，请缩小任务的工作目录。`)
        const usesPrivateRoot = relative(privateRoot, source) === ""
        let folder = sources.get(usesPrivateRoot ? privateRoot : source)
        if (!folder) {
          const label = Array.from(work.title.replace(/[<>:"/\\|?*\x00-\x1f]/gu, "-")).slice(0, 40).join("").trim().replace(/[. ]+$/u, "")
          folder = `任务工作空间/${index + 1}-${label || "任务"}`
          if (usesPrivateRoot) {
            // A default task has no directory of its own. Only its acknowledged attachments
            // belong to this fork unless the user also chose the private Bot's workspace.
            await mkdir(join(temporary, folder), { recursive: true })
          } else {
            count += await copyVisibleFiles(source, join(temporary, folder))
            sources.set(source, folder)
          }
        }
        const entry: TaskFolder = { id: work.id, workspaceFolder: folder }
        if (work.retained?.length) {
          const directory = join(temporary, folder)
          const name = await deliveryFolder(directory)
          const files = await copyGroupDeliverables(work.retained, work.retainedWorkspace ?? source, join(directory, name))
          entry.files = files.map(file => name + "/" + file)
        }
        folders.push(entry)
      }
      const result = { count, works: preparedWorks(works, folders) }
      await writeFile(join(temporary, catalogName), JSON.stringify(folders), { flag: "wx", mode: 0o600 })
      await writeFile(join(temporary, receiptName), JSON.stringify({ threadId, count, includePrivateWorkspace }), { flag: "wx", mode: 0o600 })
      await rename(temporary, staged)
      return result
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  },
  install(botId: string, threadId: string, scopeId: string, count: number) {
    const staged = stagingPath(botId, threadId)
    const destination = join(botDirectory(base(), "workspaces", "mock-" + scopeId), folderName)
    const installed = receipt(destination, threadId)
    if (installed === count) return destination
    if (installed !== undefined || receipt(staged, threadId) !== count)
      throw new BotError("CONFLICT", "工作空间文件副本未就绪，请重新生成指令。")
    // The bytes are already in the same App data directory. Activation only publishes the completed folder.
    renameSync(staged, destination)
    return destination
  },
  async discard(botId: string, threadId: string) {
    const staged = stagingPath(botId, threadId)
    await Promise.all([staged, staged + ".partial"].map(path => rm(path, { recursive: true, force: true })))
  }
}
