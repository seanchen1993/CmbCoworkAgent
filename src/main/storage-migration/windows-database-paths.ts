import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { SQLITE_FAMILY_SUFFIXES, sqliteDurableVariantBase } from "../utils/sqlite-durable-file"
import { directoryIdentity } from "./filesystem"

const uuid = "00000000-0000-0000-0000-000000000000"
const recoverySuffixLength = Math.max(...SQLITE_FAMILY_SUFFIXES.map((suffix) => suffix.length))

export const migrationStageDirectory = (parent: string, id: string) =>
  join(parent, ".cmb-migration-" + id)

// The desktop opens ordinary Win32 paths in SQLite, including its recovery files and journals.
// MAX_PATH includes the final NUL. Ordinary files copied by Node do not share this limit.
function assertDatabasePath(path: string, suffixLength = recoverySuffixLength): void {
  if (path.length + suffixLength >= 260) {
    throw new Error(
      "目标路径过长，请选择更靠近盘根的目录，以便 SQLite 打开数据库和恢复文件：" + path
    )
  }
}

export function assertWindowsDataRootPaths(root: string): void {
  if (process.platform !== "win32") return
  assertDatabasePath(join(root, ".cmb-initial-main-" + uuid), 0)
  assertDatabasePath(join(root, "threads", uuid + ".sqlite"))
}

async function entries(directory: string) {
  try {
    await directoryIdentity(directory)
    return await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

export async function assertWindowsMigrationDatabasePaths(source: string, parent: string) {
  if (process.platform !== "win32") return
  assertWindowsDataRootPaths(join(parent, "CmbCoworkAgentData"))
  const payload = join(migrationStageDirectory(parent, uuid), "payload")
  // The longest fixed layout covers the main, adoption, Bot and global memory databases.
  assertDatabasePath(join(payload, "memory", "global", "index.sqlite"))
  for (const entry of await entries(join(source, "threads"))) {
    if (!entry.isFile()) continue
    const id = sqliteDurableVariantBase(entry.name.replace(/-journal$/, ""))
    if (id && /^[A-Za-z0-9_-]+$/.test(id)) {
      assertDatabasePath(join(payload, "threads", id + ".sqlite"))
    }
  }
  const projects = join(source, "memory", "projects")
  for (const project of await entries(projects)) {
    if (!project.isDirectory()) continue
    const database = join("memory", "projects", project.name, "index.sqlite")
    if (join(payload, database).length + recoverySuffixLength < 260) continue
    const files = await entries(join(projects, project.name))
    if (
      files.some(
        (file) =>
          file.isFile() && sqliteDurableVariantBase(file.name.replace(/-journal$/, "")) === "index"
      )
    ) {
      assertDatabasePath(join(payload, database))
    }
  }
}
