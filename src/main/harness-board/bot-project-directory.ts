import { readdir, realpath, stat } from "node:fs/promises"
import { BotError } from "../../shared/bots/contracts"
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path"
import type { HarnessProjectMetadata } from "../../shared/harness-board-types"
import { resolveHarnessProjectDirectory } from "./project-workspace"

type ProjectLifecycle = HarnessProjectMetadata["lifecycle"]
type Project = Pick<
  HarnessProjectMetadata,
  "projectId" | "name" | "workspacePath" | "projectDir" | "projectCode"
> & { lifecycle: Pick<ProjectLifecycle, "status"> }

function contains(parent: string, child: string): boolean {
  const part = relative(parent, child)
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep)
}

async function canonical(path: string) {
  try {
    return await realpath(path)
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" ||
      (error as NodeJS.ErrnoException).code === "ENOTDIR"
    )
      return path
    throw error
  }
}

/** Recheck parent identity and timestamps before reusing plain child names.
 * Always resolve links again: a link target can move outside the parent. */
export function indexBotProjectDirectories(projects: Iterable<Project>) {
  const parents = new Map<string, { root: string; project: Project }[]>()
  for (const project of projects) {
    if (!isAbsolute(project.workspacePath)) continue
    const root = resolveHarnessProjectDirectory(
      project.workspacePath,
      project.projectDir.trim() || project.projectCode.trim()
    )
    if (!root) continue
    const parent = dirname(root)
    const list = parents.get(parent) ?? []
    list.push({ root, project })
    parents.set(parent, list)
  }

  const groups = [...parents]
  const listings = new Map<string, { stamp: string; names: Set<string> }>()
  async function plainChildren(parent: string, base: string, entries: { root: string }[]) {
    const info = await stat(base, { bigint: true })
    const stamp = [base, info.dev, info.ino, info.mtimeNs, info.ctimeNs].join(":")
    const cached = listings.get(parent)
    if (cached?.stamp === stamp) return cached.names
    const registered = new Set(entries.map((entry) => basename(entry.root)))
    const children = await readdir(base, { withFileTypes: true })
    const names = new Set(
      children
        .filter((entry) => entry.isDirectory() && registered.has(entry.name))
        .map((entry) => entry.name)
    )
    listings.set(parent, { stamp, names })
    return names
  }

  return async (path: string) => {
    const matches: Project[] = []
    const inspect = async ([parent, entries]: (typeof groups)[number]) => {
      let ordinary: Set<string> | undefined
      let base = parent
      let missing = false
      if (entries.length > 1) {
        base = await canonical(parent)
        try {
          ordinary = await plainChildren(parent, base, entries)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === "ENOENT" || code === "ENOTDIR") missing = true
          else if (code !== "EACCES" && code !== "EPERM") throw error
          // A searchable but non-listable parent still permits exact realpath checks.
        }
      }
      for (const { project, root } of entries) {
        const name = basename(root)
        const resolved = missing
          ? root
          : ordinary?.has(name)
            ? join(base, name)
            : await canonical(root)
        if (relative(path, resolved) && contains(path, resolved))
          throw new BotError("CONFLICT", "所选目录包含项目工作区，请选择具体项目或项目内的目录。")
        if (contains(resolved, path)) matches.push(project)
      }
    }
    // Bound a single lookup's outstanding filesystem operations across unrelated mounts.
    for (let i = 0; i < groups.length; i += 32)
      await Promise.all(groups.slice(i, i + 32).map(inspect))
    if (!matches.length) return undefined
    if (matches.length !== 1)
      throw new BotError("CONFLICT", "此目录属于多个登记项目，请按项目名称选择。")
    const [project] = matches
    if (project.lifecycle.status === "archived")
      throw new BotError("CONFLICT", "此目录所属项目已归档。")
    return {
      kind: "project" as const,
      projectId: project.projectId,
      projectName: project.name,
      path
    }
  }
}
