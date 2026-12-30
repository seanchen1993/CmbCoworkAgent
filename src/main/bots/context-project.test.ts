import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { withFileOperation } from "../agent/file-operation-lock"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createBotProjectKnowledgeTool, readBotContextProject } from "./context-project"
import { readPreviewTextPage } from "../workspace-file-preview/reader"
import type { WorkspaceFilePreviewWorkerSource } from "../workspace-file-preview/protocol"

const catalog = vi.hoisted(() => ({
  remote: vi.fn(),
  local: vi.fn(),
  contexts: vi.fn(),
  resources: vi.fn(),
  afterPreviewRead: vi.fn(),
  cancel: vi.fn()
}))
vi.mock("../services/im/feature-binding-service", () => ({
  desktopFeatureCatalog: { listRemoteProjects: catalog.local },
  imFeatureBindingService: { listRemoteProjects: catalog.remote }
}))
vi.mock("../harness-board/catalog-client", () => ({
  readHarnessProjectContextsInWorker: catalog.contexts
}))
vi.mock("../services/knowledge-base-manager", () => ({
  resolveProjectKnowledgeBases: catalog.resources
}))
vi.mock("../workspace-file-preview/client", () => ({
  getWorkspaceFilePreviewClient: () => ({
    cancelLatest: catalog.cancel,
    readText: async (source: WorkspaceFilePreviewWorkerSource, _root: undefined, offset: number) => {
      const page = await readPreviewTextPage(source, undefined, offset, new Int32Array(new SharedArrayBuffer(4)))
      catalog.afterPreviewRead()
      return page
    }
  })
}))

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "bot-project-knowledge-"))
  await mkdir(join(directory, "docs"))
  await writeFile(join(directory, "docs", "规则.md"), "支付规则测试标记")
  await writeFile(join(directory, "私有.md"), "个人文件")
  await symlink(join(directory, "私有.md"), join(directory, "docs", "outside.md"))
  await writeFile(join(directory, "docs", ".private"), "隐藏资料")
  await symlink(join(directory, "docs", ".private"), join(directory, "docs", "alias.md"))
  catalog.local.mockResolvedValue([{ id: "p", name: "支付" }])
  catalog.remote.mockResolvedValue([{ id: "p", name: "支付" }])
  catalog.contexts.mockResolvedValue({
    projects: {
      p: {
        projectDirectoryExists: true,
        project: {
          projectId: "p",
          name: "支付",
          description: "支付项目背景",
          lifecycle: { status: "active" },
          knowledgeBaseIds: ["rules"]
        }
      }
    }
  })
  catalog.resources.mockResolvedValue([
    { id: "rules", name: "规则库", path: join(directory, "docs") }
  ])
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
  vi.clearAllMocks()
})

it("reads the selected project's documents within the approved root, without exposing the root to the model", async () => {
  const snapshot = await readBotContextProject("p", true)
  expect(snapshot.description).toBe("支付项目背景")
  expect(JSON.stringify(snapshot)).not.toContain(directory)
  const tool = createBotProjectKnowledgeTool(["p"], true, () => {})
  const list = JSON.parse(await tool.invoke({ knowledgeBaseId: "rules", action: "list" }))
  expect(list.entries.map((x: { name: string }) => x.name)).toEqual(["规则.md"])
  const page = JSON.parse(
    await tool.invoke({ knowledgeBaseId: "rules", action: "read", path: "规则.md" })
  )
  expect(page.content).toContain("支付规则测试标记")
  await expect(
    tool.invoke({ knowledgeBaseId: "rules", action: "read", path: "outside.md" })
  ).rejects.toThrow("不属于")
  await expect(tool.invoke({ knowledgeBaseId: "rules", action: "read", path: "alias.md" })).rejects.toThrow("不属于")
  await expect(tool.invoke({ knowledgeBaseId: "private", action: "list" })).rejects.toThrow(
    "授权"
  )
  expect(catalog.local).not.toHaveBeenCalled()
  expect(catalog.remote.mock.calls.every(call => call[1]?.ids?.join() === "p")).toBe(true)
})
it("revokes later reads even if a task retains its original authorized project snapshot", async () => {
  const tool = createBotProjectKnowledgeTool(["p"], true, () => {})
  catalog.contexts.mockResolvedValueOnce({
    projects: {
      p: {
        projectDirectoryExists: true,
        project: { projectId: "p", lifecycle: { status: "active" }, knowledgeBaseIds: [] }
      }
    }
  })
  await expect(
    tool.invoke({ knowledgeBaseId: "rules", action: "read", path: "规则.md" })
  ).rejects.toThrow("移除")
  catalog.remote.mockResolvedValue([])
  await expect(tool.invoke({ knowledgeBaseId: "rules", action: "list" })).rejects.toThrow(
    "无权访问"
  )
  expect((await readBotContextProject("p", false)).name).toBe("支付")
})

it("withholds a completed file read when the caller lost its project grant during the read", async () => {
  let granted = true
  const tool = createBotProjectKnowledgeTool(["p"], false, () => {
    if (!granted) throw new Error("项目已换绑")
  })
  catalog.afterPreviewRead.mockImplementationOnce(() => { granted = false })
  await expect(tool.invoke({ knowledgeBaseId: "rules", action: "read", path: "规则.md" })).rejects.toThrow("项目已换绑")
  expect(catalog.afterPreviewRead).toHaveBeenCalledOnce()
})

it("discovers new resources on the same tool and withholds removed resources", async () => {
  const ids: string[] = []
  catalog.contexts.mockImplementation(async () => ({
    projects: { p: { projectDirectoryExists: true, project: {
      projectId: "p", name: "支付", lifecycle: { status: "active" }, knowledgeBaseIds: [...ids]
    } } }
  }))
  catalog.resources.mockImplementation(async (requested: string[]) => requested.map(id => ({
    id, name: id, path: join(directory, "docs")
  })))
  const tool = createBotProjectKnowledgeTool(["p"], false, () => {})
  const discover = async () => JSON.parse(await tool.invoke({ action: "catalog" })).projects[0].knowledgeBases
  expect(await discover()).toEqual([])
  ids.push("rules", "settlement")
  expect(await discover()).toEqual([{ id: "rules", name: "rules" }, { id: "settlement", name: "settlement" }])
  expect(JSON.parse(await tool.invoke({ action: "read", knowledgeBaseId: "rules", path: "规则.md" })).content)
    .toContain("支付规则测试标记")
  ids.shift()
  expect(await discover()).toEqual([{ id: "settlement", name: "settlement" }])
  await expect(tool.invoke({ action: "list", knowledgeBaseId: "rules" })).rejects.toThrow("移除")
  expect(JSON.parse(await tool.invoke({ action: "list", knowledgeBaseId: "settlement" })).entries)
    .toEqual([{ name: "规则.md", directory: false }])
})

it("waits only for the requested document and reads the committed bytes", async () => {
  const root = join(directory, "docs"),
    source = join(root, "规则.md")
  const tool = createBotProjectKnowledgeTool(["p"], true, () => {})
  const enter = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  await writeFile(join(root, "other.md"), "other")
  const writing = withFileOperation(root, source, "write", async () => {
    enter.resolve()
    await release.promise
    await writeFile(source, "committed")
  })
  await enter.promise
  const read = (path: string) => tool.invoke({ knowledgeBaseId: "rules", action: "read", path })
  const pending = read("规则.md")
  try {
    await vi.waitFor(() => expect(catalog.resources).toHaveBeenCalled())
    expect(JSON.parse(await read("other.md")).content).toContain("other")
    await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 60))])
    expect(catalog.afterPreviewRead).toHaveBeenCalledOnce()
    release.resolve()
    expect(JSON.parse(await pending).content).toContain("committed")
  } finally {
    release.resolve()
    await Promise.allSettled([pending, writing])
  }
})

it("cancels an individual document read while queued and releases the waiter", async () => {
  const root = join(directory, "docs"),
    source = join(root, "规则.md")
  const controller = new AbortController()
  const tool = createBotProjectKnowledgeTool(["p"], true, () => {}, controller.signal)
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  const owner = withFileOperation(root, source, "write", async () => {
    entered.resolve()
    await release.promise
  })
  await entered.promise
  const pending = tool
    .invoke({ action: "read", path: "规则.md", knowledgeBaseId: "rules" })
    .catch((error) => error)
  try {
    await vi.waitFor(() => expect(catalog.resources).toHaveBeenCalled())
    controller.abort(new Error("cancel test"))
    expect(await Promise.race([pending, new Promise((r) => setTimeout(r, 300))])).toMatchObject({
      message: "cancel test"
    })
    expect(catalog.afterPreviewRead).not.toHaveBeenCalled()
    expect(catalog.cancel).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await Promise.all([owner, pending])
  }
})
