import { runInteractiveGitPush } from "./git-push-interaction"

export async function runChatGitPush(options: {
  threadId: string
  requestId: string
  worktreePath?: string
  autoApproved: boolean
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
  const stopCancel = sandbox.onApprovalCancel(threadId, cancel)
  const stopTimeout = sandbox.onApprovalTimeout(threadId, cancel)
  const stopResolved = sandbox.onApprovalResolved(threadId, (event) => {
    if (event.decision === "reject") cancel(event)
  })
  try {
    const result = await runInteractiveGitPush(
      {
        threadId,
        label: worktreePath || "当前仓库",
        target: { worktreePath, approvalRequestId: requestId }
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
