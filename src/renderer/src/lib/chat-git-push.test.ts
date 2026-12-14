import { afterEach, expect, it, vi } from "vitest"
import { runChatGitPush } from "./chat-git-push"
import { runInteractiveGitPush } from "./git-push-interaction"

vi.mock("./git-push-interaction", () => ({ runInteractiveGitPush: vi.fn() }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

it.each(["cancel", "timeout", "external rejection"])(
  "closes recovery for the matching %s",
  async (reason) => {
    let onCancel!: (event: { requestId: string }) => void
    let onTimeout!: typeof onCancel
    let onResolved!: (event: { requestId: string; decision: "reject" | "approve" }) => void
    const unsubscribe = vi.fn()
    vi.stubGlobal("window", {
      api: {
        sandbox: {
          onApprovalCancel: (_thread: string, fn: typeof onCancel) => {
            onCancel = fn
            return unsubscribe
          },
          onApprovalTimeout: (_thread: string, fn: typeof onTimeout) => {
            onTimeout = fn
            return unsubscribe
          },
          onApprovalResolved: (_thread: string, fn: typeof onResolved) => {
            onResolved = fn
            return unsubscribe
          }
        }
      }
    })
    vi.stubGlobal("document", { hasFocus: () => true })
    const visibleThread = { current: "a" as string | null }
    const interrupt = vi.fn()
    vi.mocked(runInteractiveGitPush).mockImplementation(async (context, interaction) => {
      expect(context.target).toEqual({ worktreePath: "/a/repo", approvalRequestId: "approval" })
      expect(interaction?.canPrompt?.()).toBe(true)
      visibleThread.current = "b"
      expect(interaction?.canPrompt?.()).toBe(false)
      visibleThread.current = null
      expect(interaction?.canPrompt?.()).toBe(false)
      onCancel({ requestId: "other" })
      onTimeout({ requestId: "other" })
      onResolved({ requestId: "other", decision: "reject" })
      onResolved({ requestId: "approval", decision: "approve" })
      expect(interrupt).not.toHaveBeenCalled()
      if (reason === "external rejection") onResolved({ requestId: "approval", decision: "reject" })
      if (reason === "timeout") onTimeout({ requestId: "approval" })
      if (reason === "cancel") onCancel({ requestId: "approval" })
      expect(interaction?.controller?.signal.aborted).toBe(true)
      onCancel({ requestId: "approval" })
      return { success: false, kind: "cancelled" }
    })
    await expect(
      runChatGitPush({
        threadId: "a",
        requestId: "approval",
        worktreePath: "/a/repo",
        autoApproved: false,
        visibleThread,
        interrupt
      })
    ).resolves.toBeNull()
    expect(interrupt).toHaveBeenCalledOnce()
    expect(unsubscribe).toHaveBeenCalledTimes(3)
  }
)
