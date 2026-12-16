import { runInteractiveGitPush } from "./git-push-interaction"

export async function runChatGitPush(options: {
  threadId: string
  requestId: string
  worktreePath?: string
  autoApproved: boolean
  design?: boolean
  approvalThreadId?: string
  visibleThread: { current: string | null }
  interrupt: () => void
}) {
  const { threadId, requestId, worktreePath } = options
  const controller = new AbortController()
  let approvalCancelled = false
  const cancel = (event: { requestId: string }) => {
    if (event.requestId !== requestId || approvalCancelled) return
    approvalCancelled = true
    controller.abort()
    options.interrupt()
  }
  const sandbox = window.api.sandbox
  const approvalThreadId = options.approvalThreadId ?? threadId
  const stopCancel = sandbox.onApprovalCancel(approvalThreadId, cancel)
  const stopTimeout = sandbox.onApprovalTimeout(approvalThreadId, cancel)
  const stopResolved = sandbox.onApprovalResolved(approvalThreadId, (event) => {
    if (event.decision === "reject") cancel(event)
  })
  try {
    const result = await runInteractiveGitPush(
      {
        threadId,
        label: worktreePath || "当前仓库",
        target: { worktreePath, approvalRequestId: requestId,
          designPush: options.design, designAutoApproved: options.design && options.autoApproved }
      },
      {
        controller,
        canPrompt: () =>
          !options.autoApproved && options.visibleThread.current === threadId && document.hasFocus()
      }
    )
    return approvalCancelled ? null : result
  } finally {
    stopCancel()
    stopTimeout()
    stopResolved()
  }
}
