import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DesignGroupExpansionService } from "./group-expansion"
import { createDesignState, type DesignGroupMeta, type DesignSessionSnapshot } from "../../../shared/managed-design-session"
import type { DesignGroupRoute } from "../../../shared/design-group-route"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe("DesignGroupExpansionService", () => {
  it("registers a missing primary route when expanding an existing group", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "design-group-expansion-"))
    roots.push(root)
    const group: DesignGroupMeta = {
      id: "dg_existing",
      title: "已有分组",
      createdAt: 1,
      updatedAt: 1,
      sortOrder: 0,
      pinned: false,
      defaultDesignSystemId: null,
      defaultWorkspaceParentPath: null,
      defaultModelId: null,
      defaultRequirementContext: null,
      defaultOutputMode: "html"
    }
    const primary = {
      id: "ds_primary",
      seq: 1,
      meta: { id: "ds_primary", title: "主页面", kind: "import_html", groupId: group.id, createdAt: 1, updatedAt: 1 },
      state: { ...createDesignState(), html: "<html><body>primary</body></html>", artifactPackage: { version: "pkg_primary", entryPath: "index.html", assetCount: 0, sourceKind: "html" } },
      workspacePath: root,
      activeRunId: null,
      lastSeenSeq: 1
    } as DesignSessionSnapshot
    const routes = new Map<string, DesignGroupRoute>()
    const manager = {
      get: vi.fn(() => primary),
      getGroup: vi.fn(() => group),
      promoteSessionToGroup: vi.fn(() => { throw new Error("不应创建新分组") }),
      commitImportedDesign: vi.fn((id: string, options: Record<string, unknown>) => {
        routes.set(id, {
          groupId: String(options.groupId),
          routePath: String(options.routePath),
          sessionId: id,
          pageRole: options.pageRole as "screen",
          sourceEntryPath: String(options.routePath),
          revision: 1,
          createdAt: 1,
          updatedAt: 1
        })
        return primary
      }),
      remove: vi.fn(),
      deleteEmptyGroup: vi.fn()
    }
    const store = {
      getSessionRoute: vi.fn((id: string) => routes.get(id) ?? null),
      listGroupRoutes: vi.fn(() => [...routes.values()]),
      updateSessionRoute: vi.fn(({ sessionId, routePath, pageRole }: { sessionId: string; routePath: string; pageRole?: "screen" }) => {
        const route: DesignGroupRoute = { groupId: group.id, routePath, sessionId, pageRole: pageRole ?? "screen", sourceEntryPath: "index.html", revision: 1, createdAt: 1, updatedAt: 1 }
        routes.set(sessionId, route)
        return route
      }),
      removeSessionRoute: vi.fn((id: string) => routes.delete(id))
    }
    const workspaces = {
      allocate: vi.fn((id: string) => path.join(root, id)),
      commitAllocation: vi.fn(),
      discardEmpty: vi.fn()
    }
    const service = new DesignGroupExpansionService({ manager, store, workspaces })
    const result = service.expand({
      sessionId: primary.id,
      requestId: "expand-existing",
      pages: [{ title: "详情", routePath: "detail.html" }]
    })
    expect(manager.getGroup).toHaveBeenCalledWith(group.id)
    expect(store.updateSessionRoute).toHaveBeenCalledWith({ sessionId: primary.id, routePath: "index.html", pageRole: "screen" })
    expect(result.group).toEqual(group)
    expect(result.primaryRoute.routePath).toBe("index.html")
    expect(result.addedRoutes[0].groupId).toBe(group.id)
    expect(manager.promoteSessionToGroup).not.toHaveBeenCalled()
  })
})
