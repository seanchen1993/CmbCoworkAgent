import { expect, it } from "vitest"
import * as XLSX from "xlsx"
import { makeMockRunAnalysis } from "./project-run-analysis-mock"
import { DEFAULT_RUN_ANALYSIS_FILTERS } from "../../shared/project-run-analysis-metrics"
import { buildRunAnalysisWorkbook } from "./project-run-analysis-workbook"

it("每个插件以特性为行，以配置阶段和历史阶段为列，分开未知值和已知零", () => {
  const data = makeMockRunAnalysis({ from: "2020-01-01", to: "2030-01-01" })
  const names = ["A/B", "A/B", "a:b", "研".repeat(28) + "🧑‍💻", "研".repeat(28) + "2", null]
  data.rows = names.map((adapterName, i) => ({
    ...data.rows[i],
    projectId: String(i),
    lastExecutedAt: null,
    featureSlug: "same",
    featureTitle: `特性${i}`,
    adapterName,
    conversationCount: i < 2 ? 3 : 0,
    completedNodeConversationCount: i < 2 ? 1 : 0,
    unattributedSkillConversationCount: i === 0 ? null : 0
  }))
  data.workflowStageNamesByProject = { "0": ["设计", "未执行"], "2": ["取数"] }
  data.rows[0].stageTurns = [
    {
      nodeName: null,
      conversationCount: 1,
      completedNodeConversationCount: null,
      unattributedSkillConversationCount: null
    },
    {
      nodeName: "设计",
      conversationCount: 2,
      completedNodeConversationCount: 1,
      unattributedSkillConversationCount: null
    }
  ]
  data.rows[1].stageTurns = [
    {
      nodeName: "历史阶段",
      conversationCount: 3,
      completedNodeConversationCount: 1,
      unattributedSkillConversationCount: 0
    }
  ]
  const { buffer } = buildRunAnalysisWorkbook(data, {
    filters: DEFAULT_RUN_ANALYSIS_FILTERS,
    sort: "idle",
    desc: false,
    mode: "feature"
  })
  const book = XLSX.read(buffer, { type: "buffer", cellNF: true })
  const sheets = book.SheetNames.filter((name) => name.startsWith("插件-"))
  expect(new Set(sheets.map((name) => name.toLowerCase())).size).toBe(5)
  expect(
    sheets.every(
      (name) => name.length <= 31 && !Array.from(name).some((ch) => "\\/:?*[]".includes(ch))
    )
  ).toBe(true)
  const all = sheets.map((name) =>
    XLSX.utils.sheet_to_json<Record<string, unknown>>(book.Sheets[name], { defval: null })
  )
  const rows = all.find((rows) => rows[0].插件名称 === "A/B")!
  expect(rows.map((r) => r.特性名称)).toEqual(["特性0", "特性1"])
  expect(Object.keys(rows[0]).filter((k) => k.endsWith(" · 主对话（轮）"))).toEqual(
    ["设计", "未执行", "历史阶段", "未记录阶段"].map((name) => name + " · 主对话（轮）")
  )
  expect(rows[0]).toMatchObject({
    "设计 · 主对话（轮）": 2,
    "设计 · 节点完成后（次）": 1,
    "设计 · 无 Skill 归因（次）": null,
    "未记录阶段 · 主对话（轮）": 1,
    "未记录阶段 · 节点完成后（次）": null,
    "未执行 · 无 Skill 归因（次）": 0,
    "历史阶段 · 主对话（轮）": 0
  })
  expect(rows[1]).toMatchObject({
    "历史阶段 · 主对话（轮）": 3,
    "历史阶段 · 节点完成后（次）": 1,
    "历史阶段 · 无 Skill 归因（次）": 0,
    "设计 · 主对话（轮）": 0
  })
  const dataRow = all.find((rows) => rows[0].插件名称 === "a:b")![0]
  expect(dataRow["取数 · 主对话（轮）"]).toBe(0)
  expect(dataRow).not.toHaveProperty("设计 · 主对话（轮）")
  const full = XLSX.utils.sheet_to_json(book.Sheets["匹配特性"])
  expect(full).toHaveLength(data.rows.length)
  expect(full[0]).not.toHaveProperty("设计 · 主对话（轮）")
  for (const name of sheets) expect(book.Sheets[name]["!autofilter"]).toBeDefined()
})

it("从导出时的新名单匹配全部页，按筛选、排序和查看方式生成原有各表", () => {
  const data = makeMockRunAnalysis(
    { from: "2020-01-01", to: "2030-01-01" },
    { membership: "all" },
    true
  )
  const request = {
    filters: DEFAULT_RUN_ANALYSIS_FILTERS,
    sort: "idle" as const,
    desc: true,
    mode: "project" as const
  }
  const result = buildRunAnalysisWorkbook(data, request)
  const book = XLSX.read(result.buffer, { type: "buffer" })
  expect(result.matchedCount).toBe(36)
  expect(result.pluginCount).toBe(2)
  expect(book.SheetNames.slice(0, 3)).toEqual(["匹配特性", "项目汇总", "统计口径"])
  expect(XLSX.utils.sheet_to_json(book.Sheets["项目汇总"])).toHaveLength(12)
  const filtered = buildRunAnalysisWorkbook(data, {
    ...request,
    filters: { ...request.filters, keyword: "LEAN-000003" }
  })
  expect(filtered.matchedCount).toBe(3)
  expect(filtered.pluginCount).toBe(1)
  expect(() =>
    buildRunAnalysisWorkbook(data, {
      ...request,
      filters: { ...request.filters, keyword: "没有匹配的特性" }
    })
  ).toThrow("无匹配记录")
})
