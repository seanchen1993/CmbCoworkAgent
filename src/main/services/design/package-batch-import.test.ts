import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import AdmZip from "adm-zip"
import { afterEach, describe, expect, it } from "vitest"
import { DesignPackageBatchImporter, checkBatchBudget } from "./package-batch-import"
import { DesignPackageService } from "./design-package"
import { DesignSessionWorkspaces } from "./session-workspace"

const roots: string[] = []
function temp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "design-batch-"))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
function packageFile(root: string) {
  const zip = new AdmZip()
  zip.addFile("index.html", Buffer.from("<title>首页</title><h1>Index</h1>"))
  zip.addFile("admin/home.html", Buffer.from("<title>首页</title><h1>Admin</h1>"))
  zip.addFile("style.css", Buffer.from("h1 { color: red }"))
  const file = path.join(root, "prototype.zip")
  zip.writeZip(file)
  return file
}
function importer(
  root: string,
  saveHtml: (page: { entryPath: string; title: string }) => Promise<{ sessionId: string }>,
  withGroupCreation: <T>(id: string, work: () => Promise<T>) => Promise<T> = async (_id, work) =>
    work()
) {
  const packages = new DesignPackageService()
  const workspaces = new DesignSessionWorkspaces(path.join(root, "workspaces"))
  const groups = new Map<string, { id: string; title: string }>()
  let next = 0
  const batch = new DesignPackageBatchImporter({
    packages,
    workspaces,
    createGroup: (title) => {
      const group = { id: "group_" + ++next, title }
      groups.set(group.id, group)
      return group as never
    },
    requireGroup: (id) => {
      const group = groups.get(id)
      if (!group) throw new Error("分组不存在")
      return group as never
    },
    deleteEmptyGroup: (id) => {
      groups.delete(id)
    },
    lastPosition: () => 0,
    withGroupCreation
  })
  return { packages, workspaces, batch, groups, saveHtml }
}
describe("DesignPackageBatchImporter", () => {
  it("previews titles, creates pages in order and shares duplicate-title disambiguation", async () => {
    const root = temp()
    const { packages, workspaces, batch, groups } = importer(root, async (page) => ({
      sessionId: page.entryPath
    }))
    const stage = await packages.stageImport(1, packageFile(root), root)
    expect(stage.pages).toEqual(["index.html", "admin/home.html"])
    expect(stage.batchInfo?.pageTitles).toMatchObject({
      "index.html": "首页",
      "admin/home.html": "首页 · admin"
    })
    const result = await batch.commit(
      1,
      {
        stageId: stage.stageId,
        commandId: "batch-1",
        target: "html",
        entryPaths: stage.pages,
        destination: { kind: "new-group", title: "原型包" }
      },
      {
        workspace: root,
        parent: () => root,
        validate() {},
        progress() {},
        saveHtml: (page) => Promise.resolve({ sessionId: page.id }),
        saveCanvas: async () => {
          throw new Error("unexpected canvas")
        }
      }
    )
    expect(result.status).toBe("success")
    expect(result.created.map((page) => page.entryPath)).toEqual(stage.pages)
    expect(result.created.map((page) => page.title[0])).toEqual(["首", "首"])
    expect(result.groupCreated).toBe(true)
    expect(groups.has(result.groupId!)).toBe(true)
    expect(workspaces.get(1, "unused")).toBeUndefined()
  })

  it("reuses the running promise and retries only failed pages", async () => {
    const root = temp()
    const { packages, batch } = importer(root, async (page) => ({ sessionId: page.entryPath }))
    const stage = await packages.stageImport(2, packageFile(root), root)
    let calls = 0
    let fail = true
    const context = {
      workspace: root,
      parent: () => root,
      validate() {},
      progress() {},
      saveHtml: async (page: { id: string; entryPath: string; title: string }) => {
        calls++
        if (fail && page.entryPath === "admin/home.html") throw new Error("页面失败")
        return { sessionId: page.id }
      },
      saveCanvas: async () => {
        throw new Error("unexpected canvas")
      }
    }
    const params = {
      stageId: stage.stageId,
      commandId: "retry-1",
      target: "html" as const,
      entryPaths: stage.pages,
      destination: { kind: "new-group" as const, title: "重试包" }
    }
    const first = await batch.commit(2, params, context)
    expect(first.status).toBe("partial")
    expect(first.failures).toHaveLength(1)
    const afterFirst = calls
    fail = false
    const second = await batch.commit(2, params, context)
    expect(second.status).toBe("success")
    expect(calls).toBe(afterFirst + 1)
    expect(second.created).toHaveLength(2)
  })

  it("shares an in-flight receipt promise for an identical submit", async () => {
    const root = temp()
    const { packages, batch } = importer(root, async (page) => ({ sessionId: page.entryPath }))
    const stage = await packages.stageImport(3, packageFile(root), root)
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>((resolve) => (started = resolve))
    const gate = new Promise<void>((resolve) => (release = resolve))
    const context = {
      workspace: root,
      parent: () => root,
      validate() {},
      progress() {},
      saveHtml: async (page: { id: string }) => {
        started()
        await gate
        return { sessionId: page.id }
      },
      saveCanvas: async () => {
        throw new Error("unexpected canvas")
      }
    }
    const params = {
      stageId: stage.stageId,
      commandId: "same-submit",
      target: "html" as const,
      entryPaths: stage.pages,
      destination: { kind: "new-group" as const, title: "幂等包" }
    }
    const first = batch.commit(3, params, context)
    await ready
    const second = batch.commit(3, params, context)
    expect(second).toBe(first)
    release()
    expect((await first).status).toBe("success")
  })

  it("removes a newly created empty group after every page fails", async () => {
    const root = temp()
    const { packages, batch, groups } = importer(root, async (page) => ({ sessionId: page.entryPath }))
    const stage = await packages.stageImport(4, packageFile(root), root)
    const result = await batch.commit(
      4,
      {
        stageId: stage.stageId,
        commandId: "all-failed",
        target: "html",
        entryPaths: stage.pages,
        destination: { kind: "new-group", title: "失败包" }
      },
      {
        workspace: root,
        parent: () => root,
        validate() {},
        progress() {},
        saveHtml: async () => {
          throw new Error("页面失败")
        },
        saveCanvas: async () => {
          throw new Error("unexpected canvas")
        }
      }
    )
    expect(result.status).toBe("failed")
    expect(result.created).toHaveLength(0)
    expect(result.failures).toHaveLength(2)
    expect(groups.size).toBe(0)
  })

  it("keeps already committed pages when a batch is canceled", async () => {
    const root = temp()
    const { packages, batch } = importer(root, async (page) => ({ sessionId: page.entryPath }))
    const stage = await packages.stageImport(5, packageFile(root), root)
    let canceled = false
    const result = await batch.commit(
      5,
      {
        stageId: stage.stageId,
        commandId: "cancel-mid-batch",
        target: "html",
        entryPaths: stage.pages,
        destination: { kind: "new-group", title: "取消包" }
      },
      {
        workspace: root,
        parent: () => root,
        validate() {},
        progress: (event) => {
          if (!canceled && event.completed === 1) {
            canceled = true
            void packages.cancelStage(5, stage.stageId)
          }
        },
        saveHtml: async (page) => ({ sessionId: page.id }),
        saveCanvas: async () => {
          throw new Error("unexpected canvas")
        }
      }
    )
    expect(result.status).toBe("canceled")
    expect(result.created).toHaveLength(1)
  })

  it("holds the group creation lease around every page commit", async () => {
    const root = temp()
    let occupied = false
    let observedDuringSave = false
    const { packages, batch } = importer(
      root,
      async (page) => ({ sessionId: page.entryPath }),
      async (_id, work) => {
        expect(occupied).toBe(false)
        occupied = true
        try {
          return await work()
        } finally {
          occupied = false
        }
      }
    )
    const stage = await packages.stageImport(6, packageFile(root), root)
    const result = await batch.commit(
      6,
      {
        stageId: stage.stageId,
        commandId: "group-lock",
        target: "html",
        entryPaths: stage.pages,
        destination: { kind: "new-group", title: "锁定包" }
      },
      {
        workspace: root,
        parent: () => root,
        validate() {},
        progress() {},
        saveHtml: async (page) => {
          observedDuringSave ||= occupied
          return { sessionId: page.id }
        },
        saveCanvas: async () => {
          throw new Error("unexpected canvas")
        }
      }
    )
    expect(result.status).toBe("success")
    expect(observedDuringSave).toBe(true)
    expect(occupied).toBe(false)
  })

  it("rejects budgets before creating a group", () => {
    expect(() => checkBatchBudget("canvas", 9, 10, 1)).toThrow("8")
    expect(() => checkBatchBudget("html", 2, 1024 ** 3, 1)).toThrow("1")
    expect(() => checkBatchBudget("html", 1, 10, 1)).toThrow("2")
  })

  it("marks canvas batch members with the canvas page role", async () => {
    const root = temp()
    const { packages, batch } = importer(root, async (page) => ({ sessionId: page.entryPath }))
    const stage = await packages.stageImport(7, packageFile(root), root)
    const result = await batch.commit(7, {
      stageId: stage.stageId,
      commandId: "canvas-role",
      target: "canvas",
      entryPaths: stage.pages,
      destination: { kind: "new-group", title: "画布包" }
    }, {
      workspace: root,
      parent: () => root,
      validate() {},
      progress() {},
      saveHtml: async () => { throw new Error("unexpected html") },
      saveCanvas: async (page) => ({ sessionId: page.id })
    })
    expect(result.status).toBe("success")
    expect(result.created.every((page) => page.pageRole === "canvas")).toBe(true)
  })
})
