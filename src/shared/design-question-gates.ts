import type { DesignGateStage } from "./design-gates"

export const KEEP_ALL_PAGES_OPTION = "__keep_all_pages__"

export type DesignInsightSolutionMode = "insight-and-solution" | "insight-only" | "solution-only"

export interface DesignQuestionGate {
  stage: DesignGateStage
  allowMultiple: boolean
  questions: Array<{
    id: string
    header: string
    question: string
    options: Array<{ label: string; description: string; value?: string }>
    allowMultiple?: boolean
  }>
}

export function createStageMinusOneGate(): DesignQuestionGate {
  return {
    stage: "stage-minus-one",
    allowMultiple: false,
    questions: [{
      id: "output_mode",
      header: "输出模式",
      question: "请选择本次交付内容",
      options: [
        { label: "Design Insight + Solution", description: "同时生成设计洞察和多页解决方案" },
        { label: "Insight Only", description: "只生成设计洞察" },
        { label: "Solution Only", description: "只生成解决方案页面" }
      ]
    }]
  }
}

export function createStageTwoGate(pageNames: string[]): DesignQuestionGate | null {
  const names = [...new Set(pageNames.map((name) => name.trim()).filter(Boolean))]
  if (names.length < 2) return null
  return {
    stage: "stage-two",
    allowMultiple: true,
    questions: [{
      id: "pages",
      header: "页面选择",
      question: "请选择要保留的页面",
      allowMultiple: true,
      options: [
        ...names.map((name) => ({ label: name, value: name, description: `保留 ${name}` })),
        { label: "保留全部", value: KEEP_ALL_PAGES_OPTION, description: "保留所有生成页面", }
      ]
    }]
  }
}

export function parseInsightSolutionMode(value: unknown): DesignInsightSolutionMode {
  if (value === "Insight Only" || value === "insight-only") return "insight-only"
  if (value === "Solution Only" || value === "solution-only") return "solution-only"
  if (value === "Design Insight + Solution" || value === "insight-and-solution") return "insight-and-solution"
  throw new Error("Stage -1 输出模式无效")
}

export function validateStageTwoSelection(selection: unknown, pageNames: readonly string[]): string[] {
  const names = [...new Set(pageNames.map((name) => name.trim()).filter(Boolean))]
  if (names.length < 2) return names
  if (selection === KEEP_ALL_PAGES_OPTION || selection === "保留全部") return names
  if (!Array.isArray(selection) || selection.length === 0) throw new Error("至少保留一个页面，或选择保留全部")
  const values = selection.filter((item): item is string => typeof item === "string")
  if (values.length !== selection.length) throw new Error("页面选择无效")
  if (values.includes(KEEP_ALL_PAGES_OPTION) || values.includes("保留全部")) return names
  const allowed = new Set(names)
  if (values.some((item) => !allowed.has(item))) throw new Error("页面选择包含未知页面")
  return [...new Set(values)]
}

