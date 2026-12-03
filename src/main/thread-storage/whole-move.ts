import { createHash } from "node:crypto"
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs"
import { lstat, readdir } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { openSqliteFile } from "../db/sqlite-file"
import { getStorageLocation } from "../storage-management/location"
import { storageRootReference } from "../storage-management/root-reference"
import { isWithin } from "../storage-migration/filesystem"
import { validateWorkflowHistory } from "../storage-migration/workflow-history"
import { threadStorageAssignments, threadStorageOwnerId, threadStorageRegisteredRoots, validateThreadStorageRoot } from "./routes"

async function entries(path: string) {
  try {
    const st = await lstat(path)
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("无法核对外置会话目录：" + path)
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

/** External libraries are never rewritten. Their executable workflow inputs must satisfy
 * the same retired-path check as the files inside a whole-move payload. */
export async function verifyExternalWorkflows(primary: string, mainDatabase: () => string): Promise<void> {
  if (!getStorageLocation().threadRegistryId) return
  const assignments = threadStorageAssignments(primary)
  if (!assignments.size) return
  const roots = new Set<string>()
  const db = openSqliteFile(mainDatabase(), { readOnly: true })
  try {
    for (const row of db.prepare("SELECT thread_id FROM threads").iterate()) {
      const root = assignments.get(threadStorageOwnerId(String(row.thread_id)))
      if (root) roots.add(root)
    }
  } finally { db.close() }
  const hasOldRoot = storageRootReference(primary)
  for (const root of roots) {
    validateThreadStorageRoot(primary, root)
    const projects = join(root, "projects")
    for (const workspace of await entries(projects)) {
      if (!workspace.isDirectory() && !workspace.isSymbolicLink()) continue
      for (const thread of await entries(join(projects, workspace.name))) {
        if (!thread.isDirectory() && !thread.isSymbolicLink()) continue
        const threadDir = join(projects, workspace.name, thread.name)
        if (thread.isSymbolicLink()) throw new Error("外置会话目录指向其他位置：" + threadDir)
        const workflows = join(threadDir, "workflows")
        for (const file of await entries(workflows)) {
          if (file.isSymbolicLink()) throw new Error("外置工作流指向其他位置：" + join(workflows, file.name))
          if (file.isFile()) {
            await validateWorkflowHistory(root, ["projects", workspace.name, thread.name, "workflows", file.name].join("/"), primary, hasOldRoot)
          }
        }
      }
    }
  }
}

/** Only exact content-addressed pinned snapshots from a registered library can prove
 * historical output ownership when the original workspace file was already deleted. */
export function externalReceiptBucket(primary: string, path: string, size?: number, owner?: string) {
  if (!getStorageLocation().threadRegistryId) return
  const root = threadStorageRegisteredRoots(primary).find(r => relative(primary, r) && isWithin(r, path))
  if (!root) return
  validateThreadStorageRoot(primary, root)
  const parts = relative(root, path).split(/[\\/]/)
  if (parts.length !== 8 || parts[0] !== "projects" || parts[3] !== "attachments" ||
      !/^(?:thread-[a-f0-9]{64}|work-[a-zA-Z0-9_-]+)$/.test(parts[4]) ||
      parts[5] !== ".bot-deliveries" || !/^[a-f0-9]{64}$/.test(parts[6]) ||
      (owner && relative(owner, dirname(dirname(dirname(path))))) ||
      relative(realpathSync.native(path), path) || !lstatSync(path).isFile()) {
    throw new Error("外置附件回执无法证明原工作区归属")
  }
  const fd = openSync(path, "r")
  try {
    const st = fstatSync(fd)
    const hash = createHash("sha256")
    const buffer = Buffer.allocUnsafe(256 * 1024)
    let n: number
    while ((n = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, n))
    if ((size !== undefined && size !== st.size) || hash.digest("hex") !== parts[6]) {
      throw new Error("外置附件副本与原回执内容摘要不匹配")
    }
    return { bucket: parts[1], size: st.size }
  } finally { closeSync(fd) }
}
