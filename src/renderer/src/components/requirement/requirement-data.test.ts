import { describe, expect, it, vi } from "vitest"
import {
  deleteOwnedRequirementDesignSessions,
  fromPersistedRequirement,
  getRequirementSourceDocumentFiles,
  getRequirementPrototypeStatus,
  getRequirementDeletionSummary,
  normalizeRequirementSpaceManifest,
  sortRequirementsByTime,
  sortRequirementsByUpdatedAt,
  type RequirementRecord
} from "./requirement-data"

describe("design-backed requirement details", () => {
  it("derives prototype status from the manifest or an existing directory-only design association", () => {
    const draft = { prdManifest: normalizeRequirementSpaceManifest({ prd: { status: "generated" } }) }
    expect(getRequirementPrototypeStatus(draft)).toEqual({ hasPrototype: false, hasPrototypeDesignSession: false })
    expect(getRequirementPrototypeStatus(draft, { ds: { htmlId: "ds" } }))
      .toEqual({ hasPrototype: false, hasPrototypeDesignSession: true })
    expect(getRequirementPrototypeStatus(draft, { ds: { htmlId: "ds", htmlFile: "/prototype.html" } }))
      .toEqual({ hasPrototype: true, hasPrototypeDesignSession: true })
    const existing = { prdManifest: normalizeRequirementSpaceManifest({ functions: [{ fr: "FR1", htmlId: "other", htmlFile: "/old.html" }] }) }
    expect(getRequirementPrototypeStatus(existing)).toEqual({ hasPrototype: true, hasPrototypeDesignSession: true })
  })

  it("hides the design material tree with either separator without hiding ordinary uploads", () => {
    const paths = [
      "/source/design",
      "/source/design/context.md",
      "source/design/runs/run-a/pages.json",
      String.raw`\source\design\runs\run-a\page.json`,
      String.raw`source\uploaded.md`,
      "/source/design-notes.md",
      "/source/background-links.md",
      "/prd/prd.md"
    ]
    const files = paths.map((path) => ({ path }))
    expect(
      getRequirementSourceDocumentFiles([...files, { path: "/source/images", is_dir: true }])
    ).toEqual([files[4], files[5], files[6]])
  })

  it("preserves generation and accepted page evidence during manifest normalization", () => {
    const designFields = {
      designGenerationId: "run-a",
      excludedDesignChanges: [{ pageKey: "page-a", changeId: "change-b", reason: "不在范围内" }]
    }
    const functionFields = {
      sourcePage: "page-a",
      designEvidence: [{ pageKey: "page-a", changeIds: ["change-a"] }],
      prototypeDesignPageKey: "page-a"
    }
    const manifest = normalizeRequirementSpaceManifest({
      ...designFields,
      prd: { status: " GENERATED " },
      functions: [{ ...functionFields, fr: "FR1" }]
    })
    expect(manifest).toMatchObject({
      ...designFields,
      prd: { status: "generated" },
      functions: [functionFields]
    })
    const design = { pages: [], lastAppliedGenerationId: "run-a" }
    const persisted = {
      reqId: "req-a",
      title: "设计需求",
      systemId: "system-a",
      prdManifest: manifest,
      source: { design, type: "text", fileName: "设计来源" },
      threadIds: [],
      developmentThreadIds: [],
      createdAt: "",
      updatedAt: "",
      requirementPath: "/requirements",
      workspaceMissing: false,
      coreFilesMissing: false,
      coreFilesMissingReason: null,
      needDesign: ""
    } satisfies Parameters<typeof fromPersistedRequirement>[0]
    expect(fromPersistedRequirement(persisted, "系统").designSource).toBe(design)
  })

  it("keeps shared design sessions when clearing either one function or the whole requirement", async () => {
    const deleteSession = vi.fn()
    const requirement = { designSource: { pages: [] } }
    await deleteOwnedRequirementDesignSessions(requirement, ["shared"], deleteSession)
    await deleteOwnedRequirementDesignSessions(requirement, ["shared", "other"], deleteSession)
    expect(deleteSession).not.toHaveBeenCalled()
    await deleteOwnedRequirementDesignSessions({}, ["forward"], deleteSession)
    expect(deleteSession).toHaveBeenCalledExactlyOnceWith("forward")
  })
})


describe("requirement table time sorting", () => {
  it("sorts the full list by exact creation or update time, leaving missing dates last", () => {
    const rows = [
      { id: "a", createdAt: "2026/12/24 09:00:00", updatedAt: "2026/12/25 08:00:00" },
      { id: "b", createdAt: "2026/12/24 10:00:00", updatedAt: "2026/12/24 09:00:00" },
      { id: "c", createdAt: "", updatedAt: "" },
      { id: "d", createdAt: "2026/12/24 10:00:00", updatedAt: "2026/12/24 10:00:00" }
    ] as RequirementRecord[]
    const ids = (items: RequirementRecord[]) => items.map((item) => item.id)
    expect(ids(sortRequirementsByUpdatedAt(rows))).toEqual(["a", "d", "b", "c"])
    expect(ids(sortRequirementsByTime(rows, "updatedAt", "asc"))).toEqual(["b", "d", "a", "c"])
    expect(ids(sortRequirementsByTime(rows, "createdAt", "desc"))).toEqual(["b", "d", "a", "c"])
    expect(ids(sortRequirementsByTime(rows, "createdAt", "asc"))).toEqual(["a", "b", "d", "c"])
    expect(ids(rows)).toEqual(["a", "b", "c", "d"])
  })
})

describe("local requirement deletion summary", () => {
  it("counts manifest artifacts, function prototype bindings, and unique conversations", () => {
    const prdManifest = normalizeRequirementSpaceManifest({
      prd: { status: "generated", file: "prd.md" },
      functions: Array.from({ length: 6 }, (_, index) => ({
        fr: `FR-00${index + 1}`,
        ...(index === 1 || index === 2 || index === 4 ? { htmlId: `design-${index}`, htmlFile: `/prototype-${index}.html` } : {})
      }))
    })
    expect(getRequirementDeletionSummary({ prdManifest, threadIds: ["a", " b ", "a", ""] })).toEqual({
      prdCount: 1,
      functionCount: 6,
      prototypeLabels: ["FR-002", "FR-003", "FR-005"],
      conversationCount: 2
    })
  })

  it("includes design-only relations but does not count manifest bindings again", () => {
    const prdManifest = normalizeRequirementSpaceManifest({
      prd: { htmlId: "full" },
      functions: [{ fr: "FR-001", htmlFile: "/prototype.html" }]
    })
    expect(getRequirementDeletionSummary({ prdManifest, threadIds: [] }, {
      full: { htmlId: "full" },
      duplicate: { htmlId: "fn", htmlFile: "/prototype.html" },
      pending: { htmlId: "pending", functionName: "FR-002" }
    })).toEqual({
      prdCount: 0,
      functionCount: 1,
      prototypeLabels: ["完整 PRD", "FR-001", "FR-002"],
      conversationCount: 0
    })
    expect(getRequirementDeletionSummary({ prdManifest: normalizeRequirementSpaceManifest({}), threadIds: [] }))
      .toEqual({ prdCount: 0, functionCount: 0, prototypeLabels: [], conversationCount: 0 })
  })
})
