import { randomUUID } from "node:crypto"
import { opendir, realpath } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { tool } from "langchain"
import { z } from "zod"
import { BotError } from "../../shared/bots/contracts"
import { withFileOperation, withWorkspaceExecution } from "../agent/file-operation-lock"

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

type BotContextProject = Awaited<ReturnType<typeof readBotContextProject>>

/** The tool declaration is stable. Discover resources on demand and authorize every read against live grants. */
export function createBotProjectKnowledgeTool(
  projectIds: readonly string[],
  remote: boolean,
  checkRequest: (projectId: string) => void,
  signal?: AbortSignal
) {
  return tool(
    async ({ knowledgeBaseId, path = ".", action, offset = 0 }) => {
      if (action === "catalog") {
        const projects: BotContextProject[] = []
        for (const id of projectIds) {
          checkRequest(id)
          projects.push(await readBotContextProject(id, remote))
        }
        for (const project of projects) checkRequest(project.projectId)
        return JSON.stringify({ projects })
      }
      if (!knowledgeBaseId)
        throw new BotError("INVALID_INPUT", "请先查看项目资料库，再选择要读取的资料库。")
      const check = async () => {
        let owner: string | undefined
        let denied: BotError | undefined
        for (const projectId of projectIds) {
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
          throw denied ?? new BotError("CONFLICT", "这份资料未获当前项目授权或已被移除。")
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
      // A binding or symlink may change while this caller waits behind a writer.
      const revalidate = async () => {
        signal?.throwIfAborted()
        checkRequest(owner)
        if ((await realpath(resolve(root, path))) !== target || (await realpath(target)) !== target)
          throw new BotError("CONFLICT", "项目资料已变化，请重新打开。")
      }
      const result =
        action === "list"
          ? await withWorkspaceExecution(
              root,
              "search",
              async () => {
                await revalidate()
                const entries: { name: string; directory: boolean }[] = []
                let index = 0
                const dir = await opendir(target)
                for await (const entry of dir) {
                  signal?.throwIfAborted()
                  if (entry.name.startsWith(".") || (!entry.isFile() && !entry.isDirectory()))
                    continue
                  if (index++ < offset) continue
                  if (entries.length === 64) break
                  entries.push({ name: entry.name, directory: entry.isDirectory() })
                }
                return {
                  entries,
                  nextOffset: index > offset + entries.length ? offset + entries.length : null
                }
              },
              signal
            )
          : await withFileOperation(
              root,
              target,
              "read",
              async (_, physical) => {
                if (physical !== target)
                  throw new BotError("CONFLICT", "项目资料已变化，请重新打开。")
                const { getWorkspaceFilePreviewClient } =
                  await import("../workspace-file-preview/client")
                await revalidate()
                const client = getWorkspaceFilePreviewClient()
                const requestId = randomUUID()
                const cancel = () => client.cancelLatest(requestId)
                signal?.throwIfAborted()
                signal?.addEventListener("abort", cancel, { once: true })
                try {
                  const { result: page } = await client.readText(
                    { knowledgeBaseRootPath: root, filePath: target },
                    undefined,
                    offset,
                    requestId,
                    /\.(docx|xlsx)$/i.test(path) || undefined
                  )
                  return { content: page.office ?? page.content, nextOffset: page.nextOffset }
                } finally {
                  signal?.removeEventListener("abort", cancel)
                }
              },
              signal
            )
      signal?.throwIfAborted()
      const current = await check()
      if (
        current.root !== root ||
        (await realpath(resolve(root, path))) !== target ||
        (await realpath(target)) !== target
      )
        throw new BotError("CONFLICT", "项目资料已变化，请重新打开。")
      checkRequest(current.owner)
      return JSON.stringify(result)
    },
    {
      name: "bot_project_knowledge",
      description:
        "Use catalog to discover the authorized projects and their current knowledge bases. Use list or read with a returned knowledgeBaseId and a relative path. Use nextOffset for another page.",
      schema: z
        .object({
          knowledgeBaseId: z.string().min(1).max(512).optional(),
          action: z.enum(["catalog", "list", "read"]),
          path: z.string().max(2048).optional(),
          offset: z.number().int().nonnegative().optional()
        })
        .strict()
    }
  )
}
