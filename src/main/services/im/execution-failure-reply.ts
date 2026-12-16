import type { ApiErrorSummary } from "../../agent/failover"
import { redactAndTruncateSensitiveText } from "../../log-redaction"
import { botImReplyText } from "./bot-reply-text"

export function formatImExecutionFailure(
  detail: ApiErrorSummary,
  followUp = "请在 App 查看详情。",
  workspacePath?: string
): string {
  const firstLine = detail.reason
    .trim()
    .replaceAll("\0", "\n")
    .split(/[\r\n\u2028\u2029]/u, 1)[0]
  // Some SDK messages inline the request or response payload after the reason.
  const summary = firstLine.split(/\s*(?:\{\s*"|\[\s*(?:\{|"|\])|<!doctype\b|<html\b)/i, 1)[0]
  const reason = botImReplyText(
    redactAndTruncateSensitiveText(summary, 280, "…"),
    [],
    workspacePath ? [workspacePath] : []
  ).trim()
  const status = [detail.status, detail.statusLabel].filter(Boolean).join(" ")
  return [
    `本轮处理失败${status ? `（${status}）` : ""}。`,
    reason && reason !== detail.statusLabel && reason !== "未知错误" ? `错误原因：${reason}` : "",
    followUp
  ]
    .filter(Boolean)
    .join("\n")
}
