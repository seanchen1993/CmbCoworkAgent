import { lstat, readdir } from "node:fs/promises"
import { join, relative } from "node:path"
import { WORKFLOW_RUN_ID_PATTERN } from "../agent/workflow/types"
import { sanitizeHistoryPathComponent } from "../agent/context-history-path"
import { readOwnerRows } from "./owner-projection"
import { cancelledDestinationUnits } from "./transfer"
import { imageDirectoryForIncarnation } from "./image-scope"
import { threadStorageAssignments, threadStorageOwnerId, threadStorageRoots } from "./routes"
import { sqliteDurableVariantBase, sqliteQuarantineVariantBase } from "../utils/sqlite-durable-file"

export interface ThreadStorageOwner {
  id: string
  title: string
  root: string
  imagePresent?: boolean
  projectDirs: string[]
  imageDir?: string
  blocker?: string
}

async function entries(path: string) {
  try {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("会话存储目录无法安全核验：" + path)
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

const key = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s)
const sideThreadBlocker = "该会话含有独立保存的旁支数据，请保留在当前位置。"

export async function listThreadStorageOwners(primary: string): Promise<ThreadStorageOwner[]> {
  return readOwners(primary)
}

async function readOwners(primary: string, destination?: string): Promise<ThreadStorageOwner[]> {
  const dbPath = join(primary, "cmbcoworkagent.sqlite")
  if (!(await lstat(dbPath)).isFile()) throw new Error("会话索引位置无效。")
  const rows = await readOwnerRows(dbPath)
  const assignments = threadStorageAssignments(primary)
  const owners = new Map<string, ThreadStorageOwner>()
  const projects = new Map<string, Set<string>>()
  const images = new Map<string, string>()
  const onlineRoots = threadStorageRoots(primary)
  const sourceRoots = onlineRoots.filter(
    (root) => !destination || relative(root, destination) !== ""
  )
  const isCancelledCopy = await cancelledDestinationUnits(primary, sourceRoots)
  const assigned = new Map<string, string>()
  for (const row of rows) {
    const { thread_id: raw, title, created_at: created, token } = row
    const id = String(raw)
    const family = threadStorageOwnerId(id)
    const imageName = imageDirectoryForIncarnation(id, {
      token: token || null,
      legacyCreatedAt: Number(created)
    })
    if (id === family) {
      const root = assignments.get(id) ?? primary
      assigned.set(id, root)
      const owner: ThreadStorageOwner = {
        id,
        root,
        title: String(title || id),
        projectDirs: [],
        imageDir: join("chat-images", imageName)
      }
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) owner.blocker = "该历史会话的标识不支持按会话迁移。"
      if (!onlineRoots.some((online) => relative(root, online) === ""))
        owner.blocker = "原会话存储盘离线，请接回后重试。"
      owners.set(id, owner)
    }
    const component = key(sanitizeHistoryPathComponent(id))
    const candidates = projects.get(component) ?? new Set<string>()
    candidates.add(family)
    projects.set(component, candidates)
    images.set(imageName, id)
  }
  const aliases = new Map<string, ThreadStorageOwner>()
  for (const owner of owners.values()) {
    const alias = aliases.get(key(owner.id))
    if (alias) {
      alias.blocker = owner.blocker = "多个会话以相同的文件系统名称保存，无法单独迁移。"
    } else {
      aliases.set(key(owner.id), owner)
    }
  }
  for (const { thread_id } of rows) {
    const id = String(thread_id)
    const owner = owners.get(threadStorageOwnerId(id))
    if (owner && id !== owner.id) owner.blocker ??= sideThreadBlocker
  }
  for (const root of sourceRoots) {
    for (const item of await entries(join(root, "threads"))) {
      const id =
        sqliteDurableVariantBase(item.name) ??
        sqliteQuarantineVariantBase(item.name) ??
        /^(.+)\.sqlite(?:\.bak|\.tmp)?-journal$/.exec(item.name)?.[1]
      if (!id) continue
      const family = threadStorageOwnerId(id)
      const owner = owners.get(family)
      if (!owner) continue
      if (relative(owner.root, root) && await isCancelledCopy(root, join("threads", item.name))) continue
      if (!id.startsWith(family) && id !== family) owner.blocker ??= sideThreadBlocker
      if (relative(assigned.get(family)!, root))
        owner.blocker ??= "多个存储位置含有该会话的数据，请先核对来源。"
      // A worker need not have its own threads row. Only a checkpoint filename supplies
      // its original, unsanitized ID, so a project folder alone cannot establish ownership.
      const component = key(sanitizeHistoryPathComponent(id))
      const candidates = projects.get(component) ?? new Set<string>()
      candidates.add(family)
      projects.set(component, candidates)
    }
  }
  for (const root of sourceRoots) {
    for (const workspace of await entries(join(root, "projects"))) {
      if (workspace.isSymbolicLink()) throw new Error("项目数据目录含链接，无法核验会话归属。")
      if (!workspace.isDirectory()) continue
      const workspaceDir = join("projects", workspace.name)
      for (const thread of await entries(join(root, workspaceDir))) {
        const component = key(thread.name)
        const candidates = new Set(projects.get(component))
        // An expired worker checkpoint may have left a project tree behind. A
        // sanitized prefix is insufficient evidence to transfer its contents.
        const childMarker = /--worker--|--wf-/.exec(component)
        if (childMarker) {
          for (const family of projects.get(component.slice(0, childMarker.index)) ?? []) {
            if (!candidates.has(family)) {
              const owner = owners.get(family)
              if (owner) owner.blocker ??= "子会话目录的归属无法确认。"
              candidates.add(family)
            }
          }
        }
        for (const id of candidates) {
          const owner = owners.get(id)
          if (!owner) continue
          if (candidates.size > 1 || thread.isSymbolicLink() || !thread.isDirectory()) {
            owner.blocker ??= "项目数据目录名称相同、类型异常或由多个会话共用。"
            continue
          }
          if (relative(assigned.get(id)!, root)) {
            if (await isCancelledCopy(root, join(workspaceDir, thread.name))) continue
            owner.blocker ??= "多个存储位置含有该会话的数据，请先核对来源。"
            continue
          }
          const dir = join(workspaceDir, thread.name)
          if ((await entries(join(root, dir, "attachments"))).length) {
            owner.blocker ??= "该会话已有使用固定路径的任务附件或交付回执，请保留在当前位置。"
          }
          if (
            (await entries(join(root, dir, "workflows"))).some((entry) =>
              entry.name.endsWith(".workflow.js") && WORKFLOW_RUN_ID_PATTERN.test(entry.name.slice(0, -".workflow.js".length))
            )
          ) {
            owner.blocker ??= "该会话的工作流已保存可编辑脚本，历史工具结果使用该脚本的固定路径。"
          }
          owner.projectDirs.push(dir)
        }
      }
    }
    for (const entry of await entries(join(root, "chat-images"))) {
      const id = images.get(entry.name)
      if (!id) continue
      const owner = owners.get(id)
      if (!owner) continue
      if (relative(owner.root, root) && await isCancelledCopy(root, join("chat-images", entry.name))) continue
      if (entry.isSymbolicLink() || !entry.isDirectory() || relative(assigned.get(id)!, root)) {
        owner.blocker ??= "会话图片在异常目录或多个存储位置中，请先核对来源。"
      } else {
        owner.imagePresent = true
      }
    }
  }
  return [...owners.values()]
}

export async function assertThreadTransferOwnership(
  primary: string,
  selected: ReadonlyArray<Pick<ThreadStorageOwner, "id" | "projectDirs" | "imageDir">>,
  target: string
): Promise<void> {
  const current = new Map((await readOwners(primary, target)).map((owner) => [owner.id, owner]))
  for (const saved of selected) {
    const owner = current.get(saved.id)
    if (owner?.blocker) throw new Error(owner.blocker)
    if (
      !owner ||
      owner.imageDir !== saved.imageDir ||
      JSON.stringify([...owner.projectDirs].sort()) !==
        JSON.stringify([...saved.projectDirs].sort())
    ) {
      throw new Error("会话归属或数据目录已改变，请重新选择会话。")
    }
  }
}
