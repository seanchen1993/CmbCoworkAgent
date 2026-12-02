import { randomUUID } from "node:crypto"
import { opendir, realpath } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { tool } from "langchain"
import { z } from "zod"
import { BotError } from "../../shared/bots/contracts"

async function authorizedProject(projectId: string, remote: boolean) {
  const { imFeatureBindingService, desktopFeatureCatalog } =
    await import("../services/im/feature-binding-service")
  const catalog = remote ? imFeatureBindingService : desktopFeatureCatalog
  if (!(await catalog.listRemoteProjects(undefined, { ids: [projectId] })).some((project) => project.id === projectId))
    throw new BotError("CONFLICT", "关联项目不存在、已归档或当前会话无权访问，请检查项目设置。")
  const { readHarnessProjectContextsInWorker } = await import("../harness-board/catalog-client")
  const { projects } = await readHarnessProjectContextsInWorker(
    [projectId],
    "bot-context:" + randomUUID()
  )
  const item = projects[projectId]
  if (
    !item?.projectDirectoryExists ||
    item.project.projectId !== projectId ||
    item.project.lifecycle.status !== "active"
  )
    throw new BotError("CONFLICT", "关联项目或项目目录不可用，请检查项目设置。")
  return item.project
}

export async function readBotContextProject(projectId: string, remote: boolean) {
  const project = await authorizedProject(projectId, remote)
  const { resolveProjectKnowledgeBases } = await import("../services/knowledge-base-manager")
  const ids = project.knowledgeBaseIds ?? []
  const resources = await resolveProjectKnowledgeBases(ids)
  return {
    projectId,
    name: project.name,
    description: (project.description ?? "").slice(0, 2000),
    knowledgeBases: resources.map(({ id, name }) => ({ id, name })),
    unavailableKnowledgeBases: ids.length - resources.length
  }
}

export type BotContextProject = Awaited<ReturnType<typeof readBotContextProject>>

/** Freeze discovery per native thread. Each tool call still checks the current grants. */
export async function spaceKnowledgeForThread(threadId: string, projectIds: string[]): Promise<BotContextProject[]> {
  const { getThreadCore, updateThread } = await import("../db")
  const readMetadata = () => JSON.parse(getThreadCore(threadId)?.metadata || "{}") as Record<string, unknown>
  const initial = readMetadata().botSpaceKnowledge
  if (Array.isArray(initial)) return initial as BotContextProject[]
  const snapshot: BotContextProject[] = []
  for (const projectId of projectIds) {
    try {
      snapshot.push(await readBotContextProject(projectId, false))
    } catch (error) {
      if (!(error instanceof BotError && error.code === "CONFLICT")) throw error
    }
  }
  const metadata = readMetadata()
  if (Array.isArray(metadata.botSpaceKnowledge)) return metadata.botSpaceKnowledge as BotContextProject[]
  updateThread(threadId, { metadata: JSON.stringify({ ...metadata, botSpaceKnowledge: snapshot }) })
  return snapshot
}

/** The model receives relative names. Every read requires both the frozen project and current resource grants. */
export function createBotProjectKnowledgeTool(
  snapshot: BotContextProject | BotContextProject[],
  remote: boolean,
  checkRequest: (projectId: string) => void
) {
  return tool(
    async ({ knowledgeBaseId, path = ".", action, offset = 0 }) => {
      const check = async () => {
        const owners = (Array.isArray(snapshot) ? snapshot : [snapshot])
          .filter(project => project.knowledgeBases.some(item => item.id === knowledgeBaseId))
        if (!owners.length)
          throw new BotError("CONFLICT", "这份资料不在本次会话已授权的项目内。")
        let owner: string | undefined
        let denied: BotError | undefined
        for (const { projectId } of owners) {
          try {
            checkRequest(projectId)
            const project = await authorizedProject(projectId, remote)
            if (project.knowledgeBaseIds?.includes(knowledgeBaseId)) {
              owner = projectId
              break
            }
          } catch (error) {
            if (!(error instanceof BotError && error.code === "CONFLICT")) throw error
            denied = error
          }
        }
        if (!owner)
          throw denied ?? new BotError("CONFLICT", "这份资料已从项目移除。")
        const { resolveProjectKnowledgeBases } = await import("../services/knowledge-base-manager")
        const [resource] = await resolveProjectKnowledgeBases([knowledgeBaseId])
        if (!resource) throw new BotError("CONFLICT", "项目资料当前不可用，请检查同步状态。")
        return { owner, root: await realpath(resource.path) }
      }
      const { owner, root } = await check()
      if (
        isAbsolute(path) ||
        path.includes("\0") ||
        path.split(/[\\/]/).some((part) => part.startsWith(".") && part !== "." && part !== "")
      )
        throw new BotError("INVALID_INPUT", "请使用已关联资料库内的相对路径。")
      const target = await realpath(resolve(root, path))
      const part = relative(root, target)
      if (isAbsolute(part) || part.split(sep).some((segment) => segment.startsWith(".")))
        throw new BotError("INVALID_INPUT", "资料路径不属于此项目资料库。")
      checkRequest(owner)
      let result
      if (action === "list") {
        const entries: { name: string; directory: boolean }[] = []
        let index = 0
        const dir = await opendir(target)
        for await (const entry of dir) {
          if (entry.name.startsWith(".") || (!entry.isFile() && !entry.isDirectory())) continue
          if (index++ < offset) continue
          if (entries.length === 64) break
          entries.push({ name: entry.name, directory: entry.isDirectory() })
        }
        result = {
          entries,
          nextOffset: index > offset + entries.length ? offset + entries.length : null
        }
      } else {
        const { getWorkspaceFilePreviewClient } = await import("../workspace-file-preview/client")
        const office = /\.(docx|xlsx)$/i.test(path) || undefined
        const { result: page } = await getWorkspaceFilePreviewClient().readText(
          { knowledgeBaseRootPath: root, filePath: target },
          undefined,
          offset,
          randomUUID(),
          office
        )
        result = { content: page.office ?? page.content, nextOffset: page.nextOffset }
      }
      const current = await check()
      if (current.root !== root || (await realpath(target)) !== target)
        throw new BotError("CONFLICT", "项目资料已变化，请重新打开。")
      checkRequest(current.owner)
      return JSON.stringify(result)
    },
    {
      name: "bot_project_knowledge",
      description:
        "List or read a project knowledge base explicitly available to this conversation. Use relative paths and the returned nextOffset for another page.",
      schema: z
        .object({
          knowledgeBaseId: z.string().min(1).max(512),
          action: z.enum(["list", "read"]),
          path: z.string().max(2048).optional(),
          offset: z.number().int().nonnegative().optional()
        })
        .strict()
    }
  )
}
