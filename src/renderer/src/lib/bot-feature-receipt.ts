import type { ToolCall, ToolResult } from "@/types"

const stopLabels = {
  stopped: "已停止特性托管",
  already_idle: "当前无特性托管",
  stopping_requested: "正在停止特性执行",
  partial_background_active: "特性仍有后台活动",
  unverified: "特性停止结果待确认"
}

export function parseBotFeatureStopReceipt(
  tool: ToolCall,
  result: Pick<ToolResult, "content" | "is_error">
): { projectId: string; slug: string; label: string } | null {
  if (
    tool.name !== "bot_feature_update" ||
    tool.args.action !== "stop" ||
    result.is_error ||
    typeof result.content !== "string" ||
    result.content.length > 100000
  )
    return null
  try {
    const value = JSON.parse(result.content)
    const receipt = value?.receipt
    if (
      value?.kind !== "bot-work-receipt" ||
      value.operation !== tool.name ||
      receipt?.action !== "stop"
    )
      return null
    const { projectId, slug, outcome, verifiedIdle } = receipt
    if (
      typeof projectId !== "string" ||
      !projectId.trim() ||
      typeof tool.args.slug !== "string" ||
      tool.args.slug.trim() !== slug ||
      !slug ||
      (typeof tool.args.projectId === "string" && tool.args.projectId.trim() !== projectId) ||
      typeof outcome !== "string" ||
      !Object.hasOwn(stopLabels, outcome)
    )
      return null
    let label = stopLabels[outcome as keyof typeof stopLabels]
    if (outcome === "stopped" || outcome === "already_idle") {
      if (verifiedIdle !== true) label = stopLabels.unverified
      else if (tool.args.threadId) label = outcome === "stopped" ? "已停止指定会话" : "指定会话当前空闲"
    }
    return { projectId, slug, label }
  } catch {
    return null
  }
}
