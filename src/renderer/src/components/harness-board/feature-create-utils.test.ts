import { describe, expect, it } from "vitest"
import {
  getHarnessFeatureNameError,
  sanitizeHarnessFeatureName
} from "../../../../shared/harness-feature-name"
import type {
  HarnessDeployUnitMapping,
  HarnessProjectRequirementCandidateItem
} from "../../../../shared/harness-board-types"
import {
  filterDeployUnitMappings,
  filterRequirementCandidates,
  resolveCandidateFeatureName
} from "./feature-create-utils"

describe("feature creation UX helpers", () => {
  it("strips disallowed characters from selected candidate title so it passes feature name validation", () => {
    const candidate: HarnessProjectRequirementCandidateItem = {
      type: "fr",
      code: "F2601-20001",
      title: "订单管理-批量查询优化（支持分页与条件筛选）",
      creatorSapId: "10000001",
      creatorName: "张明"
    }

    const resolved = resolveCandidateFeatureName(candidate)
    expect(resolved).toBe("订单管理-批量查询优化支持分页与条件筛选")
    expect(getHarnessFeatureNameError(resolved)).toBeNull()
  })

  it("falls back to sanitized code if title has no allowed characters", () => {
    const candidate: HarnessProjectRequirementCandidateItem = {
      type: "pr",
      code: "P2601-1001",
      title: "（）  ",
      creatorSapId: "10000001",
      creatorName: "张明"
    }

    expect(sanitizeHarnessFeatureName(candidate.title)).toBe("")
    expect(resolveCandidateFeatureName(candidate)).toBe("P2601-1001")
  })

  it("filters deploy unit mappings by case-insensitive substring across id, description, and repo path", () => {
    const mappings: HarnessDeployUnitMapping[] = [
      {
        deployUnitIdMapping: "m1",
        deployUnitId: "DU01_demo_frontend",
        localRepoPath: "/workspace/demo-frontend/",
        description: "管理端前端"
      },
      {
        deployUnitIdMapping: "m2",
        deployUnitId: "DU02_core_gateway",
        localRepoPath: "/workspace/core-service",
        description: "核心网关"
      }
    ]

    expect(filterDeployUnitMappings(mappings, "")).toHaveLength(2)
    expect(filterDeployUnitMappings(mappings, "DEMO_FRONT")).toEqual([mappings[0]])
    expect(filterDeployUnitMappings(mappings, "核心")).toEqual([mappings[1]])
    expect(filterDeployUnitMappings(mappings, "demo-frontend")).toEqual([mappings[0]])
    expect(filterDeployUnitMappings(mappings, "不存在")).toEqual([])
  })

  it("filters requirement candidates by code, title, sanitized title, and creator", () => {
    const items: HarnessProjectRequirementCandidateItem[] = [
      {
        type: "fr",
        code: "F2601-20001",
        title: "订单管理-批量查询优化（支持分页与条件筛选）",
        creatorSapId: "10000001",
        creatorName: "张明"
      },
      {
        type: "pr",
        code: "P2601-1001",
        title: "订单批量查询与导出能力建设",
        creatorSapId: "10000002",
        creatorName: "李娜"
      }
    ]

    expect(filterRequirementCandidates(items, "")).toHaveLength(2)
    expect(filterRequirementCandidates(items, "f2601")).toEqual([items[0]])
    expect(filterRequirementCandidates(items, "批量查询优化支持分页")).toEqual([items[0]])
    expect(filterRequirementCandidates(items, "李娜")).toEqual([items[1]])
    expect(filterRequirementCandidates(items, "10000001")).toEqual([items[0]])
  })
})
