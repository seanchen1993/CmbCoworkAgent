import { normalize, resolve } from "path"
import { normalizePathKey } from "../../hooks/path-key"
import { discoverSkillsSync } from "../../skills/discovery"

export interface SkillLifecycleMatch {
  name: string
  path: string
  rootDir: string
  pluginId?: string
  pluginName?: string
  pluginRoot?: string
}

interface SkillLifecycleEntry extends SkillLifecycleMatch {
  normalizedDocPath: string
  normalizedRootDir: string
}

export interface SkillLifecycleSource {
  sourceDir: string
  pluginId?: string
  pluginName?: string
  pluginRoot?: string
  maxDepth?: number
}

function normalizePath(input: string): string {
  return normalizePathKey(normalize(input))
}

function normalizeSkillName(input: string | undefined | null): string {
  return input?.trim().toLowerCase() ?? ""
}

/** Stable aliases shared by renderer/runtime allowlists and plugin skill identities. */
export function skillIdentityKeys(
  name: string | undefined | null,
  pluginId?: string,
  pluginName?: string
): string[] {
  const skill = normalizeSkillName(name)
  if (!skill) return []
  const keys = new Set([skill])
  for (const plugin of [pluginId, pluginName]) {
    const normalized = normalizeSkillName(plugin)
    if (!normalized) continue
    keys.add(`${normalized}/${skill}`)
    keys.add(`plugin:${normalized}/${skill}`)
  }
  return [...keys]
}

function normalizeSource(source: string | SkillLifecycleSource): SkillLifecycleSource {
  return typeof source === "string" ? { sourceDir: source } : source
}

function collectSkillEntriesFromSource(
  rawSource: string | SkillLifecycleSource
): SkillLifecycleEntry[] {
  const source = normalizeSource(rawSource)
  const sourcePath = resolve(source.sourceDir)
  return discoverSkillsSync(sourcePath, source.maxDepth).map(
    (skill): SkillLifecycleEntry => ({
      name: skill.name,
      path: skill.skillMdPath,
      rootDir: skill.rootDir,
      pluginId: source.pluginId,
      pluginName: source.pluginName,
      pluginRoot: source.pluginRoot,
      normalizedDocPath: normalizePath(skill.skillMdPath),
      normalizedRootDir: normalizePath(skill.rootDir)
    })
  )
}

export class SkillLifecycleRegistry {
  private readonly entries: SkillLifecycleEntry[]
  private readonly allowedNames?: ReadonlySet<string>

  constructor(sources: Array<string | SkillLifecycleSource>, allowedSkillNames?: readonly string[]) {
    this.allowedNames = allowedSkillNames === undefined
      ? undefined
      : new Set(allowedSkillNames.flatMap((name) => skillIdentityKeys(name)).filter(Boolean))
    const seen = new Set<string>()
    const entries: SkillLifecycleEntry[] = []
    for (const source of sources) {
      for (const entry of collectSkillEntriesFromSource(source)) {
        const key = entry.normalizedRootDir
        if (seen.has(key)) continue
        seen.add(key)
        entries.push(entry)
      }
    }
    this.entries = entries.sort((a, b) => b.normalizedRootDir.length - a.normalizedRootDir.length)
  }

  private toMatch(entry: SkillLifecycleEntry): SkillLifecycleMatch {
    return {
      name: entry.name,
      path: entry.path,
      rootDir: entry.rootDir,
      pluginId: entry.pluginId,
      pluginName: entry.pluginName,
      pluginRoot: entry.pluginRoot
    }
  }

  private isAllowed(entry: SkillLifecycleEntry): boolean {
    return this.allowedNames === undefined ||
      skillIdentityKeys(entry.name, entry.pluginId, entry.pluginName).some((key) => this.allowedNames!.has(key))
  }

  exactNameMatches(name: string): SkillLifecycleMatch[] {
    return this.entries.filter(entry => entry.name === name && this.isAllowed(entry)).map(entry => this.toMatch(entry))
  }

  names(): string[] {
    return [...new Set(this.entries.filter(entry => this.isAllowed(entry)).map(entry => entry.name))]
  }

  resolveExplicit(input: {
    skillName?: string | null
    skillPath?: string | null
  }): SkillLifecycleMatch | null {
    const hasSkillPath = Boolean(input.skillPath?.trim())
    const pathCandidates = [
      input.skillPath ? normalizePath(resolve(input.skillPath)) : "",
      input.skillPath ? normalizePath(input.skillPath) : ""
    ].filter(Boolean)

    for (const candidate of pathCandidates) {
      for (const entry of this.entries) {
        if (this.isAllowed(entry) && (candidate === entry.normalizedDocPath || candidate === entry.normalizedRootDir)) {
          return this.toMatch(entry)
        }
      }
    }
    if (hasSkillPath) return null

    const requestedName = normalizeSkillName(input.skillName)
    if (!requestedName) return null
    for (const entry of this.entries) {
        if (this.isAllowed(entry) && normalizeSkillName(entry.name) === requestedName) return this.toMatch(entry)
    }
    return null
  }

  resolveRead(rawPath: string, resolvedPath?: string): SkillLifecycleMatch | null {
    const candidates = [
      resolvedPath ? normalizePath(resolvedPath) : "",
      rawPath ? normalizePath(resolve(rawPath)) : "",
      rawPath ? normalizePath(rawPath) : ""
    ].filter(Boolean)

    for (const candidate of candidates) {
      for (const entry of this.entries) {
        if (
          candidate === entry.normalizedDocPath ||
          candidate === entry.normalizedRootDir ||
          candidate.startsWith(`${entry.normalizedRootDir}/`)
        ) {
          return this.toMatch(entry)
        }
      }
    }
    return null
  }
}
