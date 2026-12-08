import { readFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative } from "node:path"
import { writeJsonAtomic } from "./filesystem"

type Kind = "system" | "template"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The market starts by deleting unindexed installs. Publish its index and sidecars
 * with the new paths before the first store constructor can inspect the copied tree. */
export async function migrateDesignMarketFile(
  payload: string,
  relativeName: string,
  source: string,
  target: string
): Promise<void> {
  const name = relativeName.replaceAll("\\", "/")
  const index = /^design-market-local\/index\.json$/i.test(name)
  const sidecar =
    /^design-market-local\/(systems|templates)\/([^/]+)\/(meta|manifest)\.json$/i.exec(name)
  if (!index && !sidecar) return
  const path = join(payload, relativeName)
  const raw = await readFile(path, "utf8")
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    // Preserve unreadable historical metadata for recovery.
    return
  }
  if (!isRecord(data)) return
  let changed = false
  function relocate(record: unknown, kind: Kind, field: string, install?: string): void {
    if (!isRecord(record)) return
    const value = record[field]
    if (typeof value !== "string" || !isAbsolute(value)) return
    const area = join("design-market-local", kind + "s")
    const leaf = kind === "system" ? "DESIGN.md" : "files"
    if (field !== "dir" && basename(value) !== leaf) return
    const folder = field === "dir" ? value : dirname(value)
    const folderName = relative(join(source, area), folder)
    if (!folderName || folderName === ".." || basename(folderName) !== folderName) return
    // The sidecar describes its own installation. Never authorize another folder through it.
    if (install !== undefined && relative(folder, join(source, area, install)) !== "") return
    record[field] = join(target, area, relative(join(source, area), value))
    changed = true
  }
  if (index) {
    if (isRecord(data.systems)) {
      for (const record of Object.values(data.systems)) relocate(record, "system", "markdownPath")
    }
    if (isRecord(data.templates)) {
      for (const record of Object.values(data.templates)) relocate(record, "template", "rootDir")
    }
    if (Array.isArray(data.pendingCleanupDirs)) {
      for (const record of data.pendingCleanupDirs) {
        if (isRecord(record) && (record.kind === "system" || record.kind === "template")) {
          relocate(record, record.kind, "dir")
        }
      }
    }
    if (changed && data.version !== undefined && data.version !== 1) {
      throw new Error("设计市场索引版本不受支持，请升级应用后迁移")
    }
  } else if (sidecar) {
    const [, area, install, type] = sidecar
    if (area.toLowerCase() === "systems" && type.toLowerCase() === "meta") {
      relocate(data, "system", "markdownPath", install)
    }
    if (area.toLowerCase() === "templates" && type.toLowerCase() === "manifest") {
      relocate(data, "template", "rootDir", install)
    }
  }
  if (changed) await writeJsonAtomic(path, data)
}
