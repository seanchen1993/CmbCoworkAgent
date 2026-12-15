import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { resolveHarnessProjectDirectory } from "../harness-board/project-workspace"
import { isAbsolute, join } from "node:path"
import { BotError } from "../../shared/bots/contracts"
import type { BotWorkWorkspacePort } from "../../shared/bots/work"
import { parseBotWorkWorkspace } from "../../shared/bots/validation"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { validateWorkspaceDirectory } from "../services/workspace-validation"
import { botDirectory } from "./paths"
import type { HarnessProjectListItem } from "../../shared/harness-board-types"

/** beta stores the parent workspace and its project folder separately. */
function projectDirectory(project: HarnessProjectListItem): string {
  const path = isAbsolute(project.workspacePath) && resolveHarnessProjectDirectory(
    project.workspacePath, project.projectDir.trim() || project.projectCode.trim())
  if (!path) throw new BotError("INVALID_INPUT", "项目登记目录无效，请检查项目配置")
  return path
}

// Reuse beta's bounded, worker-backed local catalog. No enterprise/IM request,
// directory scan, feature initialization, or project-mode run is performed.
async function catalog(input: { query?: string; projectId?: string; projectCursor?: number }) {
  const { readHarnessCatalogPageInWorker } = await import("../harness-board/catalog-client")
  return readHarnessCatalogPageInWorker(
    { ...input, includeRegistry: false, projectLimit: 20 },
    `bot-work-workspace:${randomUUID()}`
  )
}

export const localBotWorkspaces: BotWorkWorkspacePort = {
  async projectForDirectory(path) {
    const { findBotProjectDirectoryInWorker } = await import("../harness-board/catalog-client")
    try { return await findBotProjectDirectoryInWorker(path) }
    catch (error) {
      if (error instanceof Error && (error as NodeJS.ErrnoException).code === "CONFLICT")
        throw new BotError("CONFLICT", error.message)
      throw error
    }
  },
  async resolve(botId, request) {
    if (!request)
      return {
        kind: "default",
        path: botDirectory(join(getCmbCoworkAgentDataRoot(), "bots"), "workspaces", botId)
      }
    const target = parseBotWorkWorkspace(request)
    if (target.kind === "directory") {
      const path = target.path.startsWith("~/")
        ? join(homedir(), target.path.slice(2))
        : target.path
      return { kind: "directory", path: await validateWorkspaceDirectory(path) }
    }
    const page = await catalog({ projectId: target.projectId })
    const project = page.projects.find((p) => p.projectId === target.projectId)
    if (!project || project.lifecycle.status === "archived")
      throw new BotError("INVALID_INPUT", "项目不存在或已归档，请明确一个可用项目或目录")
    return {
      kind: "project",
      projectId: project.projectId,
      projectName: project.name,
      path: await validateWorkspaceDirectory(projectDirectory(project))
    }
  },
  async projects(query, cursor) {
    const filter = query?.trim() ?? ""
    if (
      filter.length > 160 ||
      (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0))
    )
      throw new BotError("INVALID_INPUT", "项目名称过长，或项目分页游标无效")
    const page = await catalog({ query: filter || undefined, projectCursor: cursor })
    return {
      items: page.projects.map((p) => ({
        projectId: p.projectId,
        name: p.name,
        path: projectDirectory(p),
        archived: p.lifecycle.status === "archived"
      })),
      nextCursor: page.projectNextCursor
    }
  }
}
