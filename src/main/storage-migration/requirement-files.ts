import { readFile } from "node:fs/promises"
import { isAbsolute, join, relative } from "node:path"
import { isWithin, writeJsonAtomic } from "./filesystem"
import { isManagedWorkspace } from "../storage-management/managed-workspace"

const configName =
  /^(?:(?:designworkbench\/)?requirements\/(?:index|settings)|designworkbench\/settings)\.json$/i
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)

/** Requirement files and prototypes can also belong to an external user workspace. Only
 * rewrite application-owned references in the copied payload. Preserve prose, URL and token fields. */
export async function migrateRequirementFiles(
  source: string,
  payload: string,
  target: string,
  names: string[],
  relocate: (path: string) => string
): Promise<void> {
  if (!names.some((name) => configName.test(name.replace(/\\/g, "/")))) return
  const read = async (file: string): Promise<unknown> => {
    const raw = await readFile(file, "utf8")
    // The product reports an invalid document or uses an empty index. Preserve such bytes.
    try {
      return JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  const files = new Map(
    names.map((name) => [process.platform === "win32" ? name.toLowerCase() : name, name])
  )
  const manifests = new Set<string>()
  const move = (row: unknown, field: string, allowRoot = false): boolean => {
    if (!object(row) || typeof row[field] !== "string") return false
    const path = (row[field] as string).trim()
    if (!isAbsolute(path)) return false
    const next = allowRoot && !relative(source, path) ? target : relocate(path)
    if (next === path) return false
    row[field] = next
    return true
  }
  const convertManifest = (manifest: unknown): boolean => {
    if (!object(manifest)) return false
    let changed = false
    const rows = [manifest.prd, ...(Array.isArray(manifest.functions) ? manifest.functions : [])]
    for (const row of rows) {
      if (move(row, "file")) changed = true
      if (move(row, "htmlFile")) changed = true
    }
    return changed
  }
  for (const name of names) {
    if (!configName.test(name.replace(/\\/g, "/"))) continue
    const path = join(payload, name)
    const index: unknown = await read(path)
    if (!object(index)) continue
    let changed = move(index, "lastWorkDir", true)
    if (Array.isArray(index.list))
      for (const item of index.list) {
        if (!object(item)) continue
        if (typeof item.requirementPath === "string" && isAbsolute(item.requirementPath.trim())) {
          const dir = item.requirementPath.trim()
          if (isWithin(source, dir) && isManagedWorkspace(relative(source, dir)))
            manifests.add(join(relative(source, dir), "prd", "prd-manifest.json"))
        }
        if (move(item, "requirementPath")) changed = true
        if (move(item, "workDir", true)) changed = true
        if (convertManifest(item.prdManifest)) changed = true
      }
    if (changed) await writeJsonAtomic(path, index)
  }
  // Versions predating explicit requirementPath derived the folder from reqId.
  for (const name of names) {
    if (
      /^(?:designworkbench\/)?requirements\/[^/]+\/prd\/prd-manifest\.json$/i.test(
        name.replace(/\\/g, "/")
      )
    )
      manifests.add(name)
  }
  for (const path of manifests) {
    const name = files.get(process.platform === "win32" ? path.toLowerCase() : path)
    if (!name) continue
    const file = join(payload, name)
    const raw: unknown = await read(file)
    if (convertManifest(raw)) await writeJsonAtomic(file, raw)
  }
}
