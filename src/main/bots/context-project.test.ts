import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createBotProjectKnowledgeTool, readBotContextProject } from "./context-project"
import { readPreviewTextPage } from "../workspace-file-preview/reader"
import type { WorkspaceFilePreviewWorkerSource } from "../workspace-file-preview/protocol"

const catalog = vi.hoisted(() => ({
  remote: vi.fn(),
  local: vi.fn(),
  contexts: vi.fn(),
  resources: vi.fn()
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
    readText: (source: WorkspaceFilePreviewWorkerSource, _root: undefined, offset: number) =>
      readPreviewTextPage(source, undefined, offset, new Int32Array(new SharedArrayBuffer(4)))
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
  const tool = createBotProjectKnowledgeTool(snapshot, true, () => {})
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
    "已授权"
  )
  expect(catalog.local).not.toHaveBeenCalled()
  expect(catalog.remote.mock.calls.every(call => call[1]?.ids?.join() === "p")).toBe(true)
})
it("revokes later reads even if a task retains its original authorized project snapshot", async () => {
  const snapshot = await readBotContextProject("p", true)
  const tool = createBotProjectKnowledgeTool(snapshot, true, () => {})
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
