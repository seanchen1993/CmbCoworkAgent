import { BotError, type BotTask } from "../../shared/bots/contracts"
import type { BotBoardPendingApproval, BotBoardWorkItem } from "../../shared/bots/work"
import { approvalDecisionBroker, type ApprovalBrokerRegistration } from "../agent/approval-decision-broker"
import { getLocalThreadRunLease } from "../agent/thread-run-lease"
import type { ApprovalRequest } from "../types"
import type { BotRunPort } from "./host"

const MAX_SUMMARY_CHARS = 240
const MAX_DETAIL_CHARS = 600

function truncatePreview(value: string, maxChars: number): string {
  const trimmed = value.trim()
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, maxChars - 1)}…`
}

function ownedPendingApprovalHead(
  task: Pick<BotTask, "id" | "threadId">,
  requestIds: ReadonlySet<string>
): Readonly<ApprovalBrokerRegistration> | undefined {
  const lease = getLocalThreadRunLease(task.threadId)
  if (lease?.owner !== "bot" || lease.runId !== task.id) return undefined
  const [head] = approvalDecisionBroker.list(task.threadId)
  return head?.runtimeThreadId === task.threadId && requestIds.has(head.request.id)
    ? head : undefined
}

function formatToolArgsPreview(args: Record<string, unknown> | undefined): string | undefined {
  if (!args || Object.keys(args).length === 0) return undefined
  try {
    const serialized = JSON.stringify(args, null, 2)
    if (!serialized || serialized === "{}") return undefined
    return truncatePreview(serialized, MAX_DETAIL_CHARS)
  } catch {
    return undefined
  }
}

export function projectBoardPendingApproval(
  work: Pick<BotBoardWorkItem, "id" | "threadId" | "workspace">,
  request: ApprovalRequest,
  options: {
    threadId?: string
    source?: "work" | "feature_session"
    independentWork?: boolean
  } = {}
): BotBoardPendingApproval {
  const kind: BotBoardPendingApproval["kind"] = request.operation === "git_commit" ? "git_commit" : "tool"
  const toolName = request.tool_call?.name?.trim() || request.operation || "tool"
  const summary = kind === "git_commit"
    ? truncatePreview(request.suggestedCommitMessage?.trim() || request.reason?.trim() || "请求提交 Git 变更", MAX_SUMMARY_CHARS)
    : truncatePreview(
        request.command?.trim() ||
        request.filePath?.trim() ||
        (request.operation === "git_push" && request.gitPushArgs?.length ? `git ${request.gitPushArgs.join(" ")}` : "") ||
        request.savedToolName?.trim() ||
        request.reason?.trim() ||
        `调用工具 ${toolName}`,
        MAX_SUMMARY_CHARS
      )

  const detailParts: string[] = []
  if (request.reason?.trim() && request.reason.trim() !== summary) {
    detailParts.push(request.reason.trim())
  }
  if (kind === "tool") {
    if (request.cwd?.trim()) detailParts.push(`工作目录: ${request.cwd.trim()}`)
    if (request.code?.trim()) {
      detailParts.push(truncatePreview(request.code, 320))
    } else if (!request.command?.trim() && !request.filePath?.trim()) {
      const argsPreview = formatToolArgsPreview(request.tool_call?.args)
      if (argsPreview) detailParts.push(argsPreview)
    }
  }
  const detail = detailParts.length ? truncatePreview(detailParts.join("\n"), MAX_DETAIL_CHARS) : undefined

  return {
    requestId: request.id,
    workId: work.id,
    threadId: options.threadId ?? work.threadId,
    kind,
    toolName,
    summary,
    ...(detail ? { detail } : {}),
    ...(options.source ? { source: options.source } : {}),
    ...(kind === "git_commit"
      ? {
          gitCommit: {
            workspacePath: work.workspace?.path ?? request.cwd,
            independentWork: options.independentWork ?? true,
            ...(request.suggestedCommitMessage !== undefined ? { suggestedMessage: request.suggestedCommitMessage } : {}),
            ...(request.suggestedCommitFilePaths !== undefined ? { suggestedFilePaths: [...request.suggestedCommitFilePaths] } : {}),
            ...(request.suggestedCommitFileBasePath !== undefined ? { suggestedFileBasePath: request.suggestedCommitFileBasePath } : {}),
            ...(request.suggestedGitWorktreePath !== undefined ? { suggestedGitWorktreePath: request.suggestedGitWorktreePath } : {}),
            ...(request.commitBindingVersion !== undefined ? { commitBindingVersion: request.commitBindingVersion } : {}),
            ...(typeof request.reason === "string" ? { reviewReason: request.reason } : {}),
            ...(request.suggestedGitRepositories !== undefined
              ? { suggestedGitRepositories: request.suggestedGitRepositories.map(repo => ({ ...repo })) }
              : {}),
            ...(request.suggestedCommitFileSelectionSource !== undefined
              ? { suggestedFileSelectionSource: request.suggestedCommitFileSelectionSource }
              : {})
          }
        }
      : {})
  }
}

function findFeatureSessionPendingApproval(
  threadIds: readonly string[],
  requestId?: string
): Readonly<ApprovalBrokerRegistration> | undefined {
  for (const threadId of threadIds) {
    const entries = approvalDecisionBroker.list(threadId)
    if (!entries.length) continue
    if (requestId) {
      const matched = entries.find((entry) => entry.request.id === requestId)
      if (matched) return matched
    } else {
      return entries[0]
    }
  }
  return undefined
}

function resolveBrokerApproval(
  head: Readonly<ApprovalBrokerRegistration>,
  requestId: string,
  decision: "approve" | "reject",
  webContentsId: number
): void {
  const { request } = head
  if (request.operation === "git_commit" && decision === "approve") {
    throw new BotError("CONFLICT", "Git 提交确认请使用提交确认弹窗完成。")
  }
  if (!request.allowed_approval_types.includes(decision)) {
    throw new BotError("CONFLICT", "当前审批不支持此操作，请打开完整对话处理。")
  }
  const result = approvalDecisionBroker.decide({
    source: { kind: "desktop", webContentsId },
    requestId,
    decision: {
      type: decision,
      tool_call_id: request.tool_call.id
    }
  })
  if (!result.accepted) {
    if (result.reasonCode === "APPROVAL_COMMIT_IN_PROGRESS") {
      throw new BotError("CONFLICT", "当前 Git 提交正在执行，请稍候。")
    }
    throw new BotError("CONFLICT", "审批已处理或已失效，请刷新后核对。")
  }
}

/** Project only the approval the native conversation will show first. */
export const botWorkApprovals = {
  pendingApproval(task, requestIds) {
    return ownedPendingApprovalHead(task, requestIds)?.request.id
  },
  pendingApprovalDetail(task, requestIds, work) {
    const head = ownedPendingApprovalHead(task, requestIds)
    return head ? projectBoardPendingApproval(work, head.request) : null
  },
  decideApproval(task, requestIds, requestId, decision, webContentsId) {
    const head = ownedPendingApprovalHead(task, requestIds)
    if (!head || head.request.id !== requestId) {
      throw new BotError("CONFLICT", "当前没有匹配此标识的待审批操作，请刷新后核对。")
    }
    resolveBrokerApproval(head, requestId, decision, webContentsId)
  },
  pendingFeatureApproval(threadIds) {
    return findFeatureSessionPendingApproval(threadIds)?.request.id
  },
  pendingFeatureApprovalDetail(threadIds, work) {
    const head = findFeatureSessionPendingApproval(threadIds)
    return head
      ? projectBoardPendingApproval(work, head.request, {
          threadId: head.threadId,
          source: "feature_session",
          independentWork: false
        })
      : null
  },
  decideFeatureApproval(threadIds, requestId, decision, webContentsId) {
    const head = findFeatureSessionPendingApproval(threadIds, requestId)
    if (!head) {
      throw new BotError("CONFLICT", "当前没有匹配此标识的待审批操作，请刷新后核对。")
    }
    resolveBrokerApproval(head, requestId, decision, webContentsId)
  },
  subscribeApprovalChanges(listener) {
    const pending = approvalDecisionBroker.subscribePending(({ request }) => listener(request.id))
    // A different runtime's queue head can hide a later approval owned by this run.
    const removed = approvalDecisionBroker.subscribeRemoved(() => listener())
    return () => {
      pending()
      removed()
    }
  }
} satisfies Pick<
  BotRunPort,
  | "pendingApproval"
  | "pendingApprovalDetail"
  | "decideApproval"
  | "pendingFeatureApproval"
  | "pendingFeatureApprovalDetail"
  | "decideFeatureApproval"
  | "subscribeApprovalChanges"
>
