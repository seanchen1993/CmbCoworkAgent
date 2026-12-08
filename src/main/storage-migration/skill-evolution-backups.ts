import { readFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative } from "node:path"
import { getPluginSkillSearchSources, readPluginManifest } from "../plugins/manifest"
import { isPluginSkillWriteAllowed } from "../skills/plugin-skill-evolution"
import { isWithin, writeJsonAtomic } from "./filesystem"

const key = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path)

async function readJson(file: string): Promise<unknown> {
  const raw = await readFile(file, "utf8")
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

// Use the staged plugin manifest for custom source directories as well as the conventional
// layout. Include disabled installations: the rollback IPC independently checks live enablement.
async function installedSkillSources(
  source: string,
  payload: string,
  registry?: string
): Promise<string[]> {
  if (!registry) return []
  const plugins = await readJson(join(payload, registry))
  if (!Array.isArray(plugins)) return []
  return plugins.flatMap((plugin) => {
    if (
      !isRecord(plugin) ||
      typeof plugin.id !== "string" ||
      typeof plugin.name !== "string" ||
      typeof plugin.path !== "string" ||
      !isAbsolute(plugin.path)
    )
      return []
    const installName = relative(join(source, "plugins"), plugin.path)
    if (!installName || installName === ".." || basename(installName) !== installName) return []
    const staged = join(payload, "plugins", installName)
    return getPluginSkillSearchSources(staged, readPluginManifest(staged)?.manifest).map(
      (entry) => entry.sourceDir
    )
  })
}

export async function migrateSkillEvolutionBackups(
  source: string,
  payload: string,
  target: string,
  files: string[]
): Promise<void> {
  const metadataFiles = files.filter((name) =>
    /^skill-backups\/cloud-evolution\/[^/]+\/metadata\.json$/.test(key(name.replace(/\\/g, "/")))
  )
  if (!metadataFiles.length) return
  const fileKeys = new Set(files.map(key))
  let pluginSources: string[] | undefined
  for (const name of metadataFiles) {
    const backupDir = dirname(name)
    if (!fileKeys.has(key(join(backupDir, "skill", "SKILL.md")))) continue
    const file = join(payload, name)
    const metadata = await readJson(file)
    if (!isRecord(metadata) || metadata.backupId !== basename(backupDir)) continue
    const skill = metadata.originalSkillPath
    if (
      typeof skill !== "string" ||
      !isAbsolute(skill) ||
      key(basename(skill)) !== key("SKILL.md") ||
      !isWithin(source, skill) ||
      metadata.originalDirName !== basename(dirname(skill))
    )
      continue
    const skillName = relative(source, skill)
    if (metadata.inPlacePluginSkillDir != null) {
      const dir = metadata.inPlacePluginSkillDir
      if (
        typeof dir !== "string" ||
        !isAbsolute(dir) ||
        relative(dir, dirname(skill)) ||
        !fileKeys.has(key(skillName))
      )
        continue
      pluginSources ??= await installedSkillSources(
        source,
        payload,
        files.find((path) => key(path) === "plugins.json")
      )
      if (!isPluginSkillWriteAllowed(dirname(join(payload, skillName)), pluginSources)) continue
      metadata.inPlacePluginSkillDir = dirname(join(target, skillName))
    } else if (
      !isWithin(join(source, "skills"), dirname(skill)) ||
      !relative(join(source, "skills"), dirname(skill))
    ) {
      continue
    }
    // Standalone adoption can replace a skill in a differently named directory. The old
    // SKILL.md in this backup survives and restore still chooses its target under custom skills.
    metadata.originalSkillPath = join(target, skillName)
    await writeJsonAtomic(file, metadata)
  }
}
