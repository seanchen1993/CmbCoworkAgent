import { describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import { flattenExpandedFileTree } from "../../src/renderer/src/components/panels/expanded-file-tree"
import { selectBoundedSidebarWindow } from "../../src/renderer/src/components/sidebar/thread-sidebar-window"
import { SidebarDirectory } from "../../src/renderer/src/lib/chat-sidebar-directory"
import { sidebarIdentity, type SidebarPreferences, type SidebarQuery } from "../../src/shared/chat-sidebar"
import type { WorkspaceFileTreeNode } from "../../src/renderer/src/lib/workspace-file-tree-projection"

const rightPanel = readFileSync(new URL("../../src/renderer/src/components/panels/RightPanel.tsx", import.meta.url), "utf8")
const navigation = readFileSync(new URL("../../src/renderer/src/components/requirement/ProductModeNavigation.tsx", import.meta.url), "utf8")

describe("product mode bounded views", () => {
  it("keeps 10,000 nested files globally paged while preserving active path and directory expansion", () => {
    const makeNode = (path: string, children: WorkspaceFileTreeNode[] = []): WorkspaceFileTreeNode => ({
      path, name: path.split("/").at(-1)!, is_dir: children.length > 0, children, revision: 0
    })
    const roots = Array.from({ length: 100 }, (_, i) => makeNode(`/group-${i}`, [
      makeNode(`/group-${i}/nested`, Array.from({ length: 100 }, (_, j) =>
        makeNode(`/group-${i}/nested/file-${j}`)))
    ]))
    const rows = flattenExpandedFileTree(roots, new Set())
    expect(rows).toHaveLength(10_200)
    expect(rows.slice(0, 200)).toHaveLength(200)
    const selected = "/group-99/nested/file-99"
    const index = rows.findIndex(({ node }) => node.path === selected)
    expect(index).toBe(10_199)
    const page = Math.floor(index / 200)
    expect(rows.slice(page * 200, (page + 1) * 200).at(-1)).toMatchObject({ node: { path: selected }, depth: 2 })
    const collapsed = new Set(["/group-99"])
    const collapsedRows = flattenExpandedFileTree(roots, collapsed)
    expect(collapsedRows).toHaveLength(10_099)
    expect(collapsedRows.some(({ node }) => node.path === selected)).toBe(false)
    collapsed.delete("/group-99")
    expect(flattenExpandedFileTree(roots, collapsed)).toEqual(rows)
    expect(rightPanel).toContain("FILE_TREE_NODE_PAGE_SIZE = 200")
    const expandedTree = readFileSync("src/renderer/src/components/panels/ExpandedFileTreeList.tsx", "utf8")
    expect(expandedTree).toContain("rows.slice(pageStart, pageEnd)")
    expect(rightPanel).toContain("defaultExpandAll ? <ExpandedFileTreeList")
    expect(rightPanel).toContain("nodes.slice(pageStart, pageEnd)")
    expect(rightPanel).toContain("!flat && node.is_dir && isExpanded")
  })

  it("keeps 1000 sidebar conversations accessible without mounting preceding rows", () => {
    const ids = Array.from({ length: 1000 }, (_, index) => `thread-${index}`)
    const selected = ids.at(-1)!
    const first = selectBoundedSidebarWindow(ids, 20, ids.indexOf(selected))
    expect(first.items).toHaveLength(21)
    expect(first.items.at(-1)).toBe(selected)
    expect(first.hiddenCount).toBe(979)
    const next = selectBoundedSidebarWindow(ids, 40, ids.indexOf(selected))
    expect(next.items).toHaveLength(41)
    expect(next.items).toContain(selected)
    expect(next.hiddenCount).toBe(959)
    expect(navigation).toContain('id: "draft", label: "草稿创建", ids: draftThreads')
    expect(navigation).toContain('id: "prd", label: "PRD 创建", ids: prdThreads')
    expect(navigation).not.toContain('id: "published", label: "已发布3.0需求"')
    expect(navigation).not.toContain('id: "design"')
    expect(navigation).toContain("selectBoundedSidebarWindow(group.ids")
    expect(navigation).not.toContain("prdRequirements")
    expect(navigation).not.toContain("threadIdsByRequirement")
  })
})

describe("product sidebar summary hydration", () => {
  it("hydrates only explicit visible batches, preserves actual titles, and discards account/reset state", async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      thread_id: `thread-${i}`, title: `Actual title ${i}`, status: "idle" as const,
      created_at: new Date(i), updated_at: new Date(i),
      metadata: { requirementId: "req", chatProject: { name: "Project" } }
    }))
    const prefs: SidebarPreferences = { session: "a", sort: "created", temporary: false, revision: 0, pins: [] }
    const api = {
      sidebarPreferences: vi.fn(async () => prefs),
      sidebarPage: vi.fn(async (query: SidebarQuery) => ({
        threads: rows.filter(row => query.ids?.includes(row.thread_id)), hasMore: false,
        beforeUpdatedAt: null, beforeThreadId: null
      }))
    }
    const dir = new SidebarDirectory(api, true)
    try {
      const visible = rows.slice(0, 20).map(row => row.thread_id)
      dir.setVisible([...visible, rows[999].thread_id])
      await dir.refresh()
      expect(api.sidebarPage).toHaveBeenCalledTimes(1)
      expect(api.sidebarPage.mock.calls[0][0]).toEqual({ sort: "created", ids: [...visible, rows[999].thread_id] })
      expect(dir.snapshot().rows.find(row => row.thread_id === "thread-999")).toMatchObject({ title: "Actual title 999", metadata: { chatProject: { name: "Project" } } })
      dir.setVisible([...visible, rows[999].thread_id])
      expect(api.sidebarPage).toHaveBeenCalledTimes(1)
      await expect(dir.change({ action: "pin", target: sidebarIdentity(rows[999]) }, dir.snapshot().preferences!, null)).rejects.toThrow("不支持")
      dir.setVisible(rows.slice(0, 300).map(row => row.thread_id))
      for (let i = 0; i < 3; i++) await dir.refresh(false)
      expect(api.sidebarPage.mock.calls.every(([query]) => Boolean(query.ids?.length) && query.ids!.length <= 128)).toBe(true)
      expect(dir.snapshot().rows.find(row => row.thread_id === "thread-299")?.title).toBe("Actual title 299")
      dir.setVisible([])
      expect(dir.snapshot().rows).toEqual([])
      dir.setVisible(visible)
      await dir.refresh(false)
      expect(dir.snapshot().rows).toHaveLength(20)
      dir.reset()
      expect(dir.snapshot().rows).toEqual([])
    } finally {
      dir.reset()
    }
    expect(navigation).toContain('useRequirementSidebar(selectedThreadId)')
    expect(navigation).toContain("directory.setVisible(visibleIds)")
    expect(navigation).not.toContain("置顶会话")
    expect(navigation).not.toContain("controls={")
    expect(navigation).not.toContain("orphanDrafts")
    expect(navigation).not.toContain("重新开始会话")
  })
})
