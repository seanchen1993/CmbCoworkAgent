import { readFile } from "node:fs/promises"
import { writeJsonAtomic } from "./filesystem"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function migrateBrowserScriptLibrary(
  file: string,
  relocateWorkspace: (value: string) => string
): Promise<void> {
  const raw = await readFile(file, "utf8")
  let manifest: unknown
  try {
    manifest = JSON.parse(raw)
  } catch {
    // The library cannot read this file either. Preserve the original for recovery.
    return
  }
  const entries = Array.isArray(manifest) ? manifest : isRecord(manifest) && manifest.entries
  if (!Array.isArray(entries)) return

  let changed = false
  for (const entry of entries) {
    // Match the records accepted by the library reader, leaving opaque metadata intact.
    if (!isRecord(entry) || typeof entry.workspacePath !== "string") continue
    if (
      ![entry.fileName, entry.displayName, entry.createdAt].every(
        (value) => typeof value === "string" && value.trim()
      )
    )
      continue
    const workspace = entry.workspacePath.trim()
    const mapped = relocateWorkspace(workspace)
    if (mapped === workspace) continue
    if (isRecord(manifest) && manifest.version !== undefined && manifest.version !== 1)
      throw new Error("不支持迁移此版本的内置浏览器录制库，请先升级应用")
    entry.workspacePath = mapped
    changed = true
  }
  if (changed) await writeJsonAtomic(file, manifest)
}
