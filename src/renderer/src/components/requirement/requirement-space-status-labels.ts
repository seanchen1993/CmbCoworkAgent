export const REQUIREMENT_SPACE_STATUS_LABELS: Record<string, string> = {
  CREATED: "已创建",
  IN_ANALYSIS: "分析中",
  TO_BE_SUPPLEMENTED: "待补充",
  TO_BE_REVIEWED: "待评审",
  IN_REVIEW: "评审中",
  REVIEWED: "评审通过",
  TO_BE_CHECKED: "待送审",
  CHECKING: "审批中",
  CHECKED_FAILURE: "审批不通过",
  CHECKED_SUCCESS: "审批通过",
  PROJECT_INITIATING: "立项中",
  PROJECT_REJECTED: "立项不通过",
  IN_OPERATION: "实施中",
  PARTIALLY_RELEASED: "部分上线",
  RELEASED: "已交付",
  COMPLETED: "已完成",
  ARCHIVED: "已归档",
  ABANDONED: "已删除",
  UNKNOWN: "未知",
  DEVELOPING: "开发中",
  CHECKING_SUCCESS: "审批通过"
}

// Only statuses accepted by the delivery requirements list API belong in these groups.
export const REQUIREMENT_SPACE_STATUS_GROUPS = [
  {
    value: "preparation",
    label: "创建与分析",
    statuses: ["CREATED", "IN_ANALYSIS", "TO_BE_SUPPLEMENTED"]
  },
  {
    value: "review",
    label: "评审与审批",
    statuses: [
      "TO_BE_REVIEWED",
      "IN_REVIEW",
      "REVIEWED",
      "TO_BE_CHECKED",
      "CHECKING",
      "CHECKED_FAILURE",
      "CHECKED_SUCCESS"
    ]
  },
  {
    value: "delivery",
    label: "立项与交付",
    statuses: [
      "PROJECT_INITIATING",
      "PROJECT_REJECTED",
      "IN_OPERATION",
      "PARTIALLY_RELEASED",
      "RELEASED",
      "COMPLETED"
    ]
  },
  { value: "other", label: "归档与其他", statuses: ["ARCHIVED", "ABANDONED", "UNKNOWN"] }
] as const
