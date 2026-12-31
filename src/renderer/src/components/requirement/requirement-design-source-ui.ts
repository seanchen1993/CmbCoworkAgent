import type { DesignSourceBindingState } from "../../../../shared/requirement-design-source"

export const designSourceStateLabel: Record<DesignSourceBindingState, string> = {
  ready: "可用",
  unchanged: "无变更",
  baseline_missing: "缺少原始导入基线",
  origin_ambiguous: "无法确认导入来源",
  busy: "设计正在编辑或保存",
  missing: "来源页面缺失",
  moved: "来源工作区已移动",
  replaced: "来源页面已替换",
  over_budget: "页面超出分析限制",
  incomplete: "无法完整比较变更",
  stale: "页面已变更，请重新检查"
}
