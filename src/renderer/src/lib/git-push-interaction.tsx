import { createRoot } from "react-dom/client"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type { GitPanelPushOptions } from "../../../shared/git-panel-repository"
import type { GitPushOutcome, GitPushRequest } from "../../../shared/git-push-recovery"

type PushMode = NonNullable<GitPushRequest["mode"]>

interface PushContext {
  threadId: string
  label: string
  target?: GitPanelPushOptions
}

interface PushInteraction {
  controller?: AbortController
  firstMode?: PushMode
  canPrompt?: () => boolean
  failure?: GitPushOutcome
}

const cancelled: GitPushOutcome = { success: false, kind: "cancelled", error: "已取消推送" }

// A push may originate from a chat, the Git panel, or a background commit notification.
// The dialog lives for the original request even if its initiating view is no longer mounted.
function chooseRecoveryMode(
  context: PushContext,
  failure: GitPushOutcome,
  signal: AbortSignal
): Promise<PushMode | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  return new Promise((resolve) => {
    let closed = false
    const close = (choice?: PushMode): void => {
      if (closed) return
      closed = true
      signal.removeEventListener("abort", abort)
      root.unmount()
      host.remove()
      resolve(choice)
    }
    const abort = (): void => close()
    signal.addEventListener("abort", abort, { once: true })
    root.render(
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close()
        }}
      >
        <DialogContent>
          <DialogTitle>恢复 Git 推送</DialogTitle>
          <DialogDescription className="break-all">
            {context.label} · {failure.error || "远端推送需要处理"}
            <span className="block">本地提交已保留。</span>
          </DialogDescription>
          <Button onClick={() => close("system")}>使用系统登录并重试推送</Button>
          <Button variant="outline" onClick={() => close("terminal")}>
            在交互终端推送
          </Button>
          <details>
            <summary className="cursor-pointer text-xs text-muted-foreground">
              HTTPS 密码或访问令牌
            </summary>
            <Button variant="ghost" onClick={() => close("terminal-basic")}>
              本次跳过凭证助手，在终端输入
            </Button>
          </details>
          <Button variant="ghost" onClick={() => close()}>
            取消本次推送
          </Button>
        </DialogContent>
      </Dialog>
    )
  })
}

export function offerGitPushRecovery(context: PushContext, failure: GitPushOutcome): void {
  if (!failure.retryId) return
  const id = `git-push-recovery-${failure.retryId}`
  let started = false
  toast.warning(`${context.label} · 本地提交已保留`, {
    id,
    description: failure.error || "推送需要处理",
    duration: Infinity,
    action: {
      label: "处理推送",
      onClick: () => {
        if (started) return
        started = true
        toast.dismiss(id)
        void runInteractiveGitPush(context, { failure }).then((result) => {
          if (result.success) toast.success(`${context.label} · 推送成功`)
          else if (result.kind !== "cancelled") toast.error(result.error || "推送失败")
        })
      }
    }
  })
}

export async function runInteractiveGitPush(
  context: PushContext,
  interaction: PushInteraction = {}
): Promise<GitPushOutcome> {
  const controller = interaction.controller ?? new AbortController()
  const { signal } = controller
  const operationId = crypto.randomUUID()
  const progressId = `git-push-progress-${operationId}`
  let active = false
  const cancelOperation = (): void => {
    if (active) {
      void window.api.workspace.cancelPushWorktree(context.threadId, operationId).catch(() => {})
    }
  }
  signal.addEventListener("abort", cancelOperation)
  let failure = interaction.failure
  let mode = interaction.firstMode
  try {
    while (!signal.aborted) {
      if (failure) {
        if (!failure.retryId) return failure
        if (interaction.canPrompt && !interaction.canPrompt()) {
          offerGitPushRecovery(context, failure)
          return failure
        }
        mode = await chooseRecoveryMode(context, failure, signal)
        if (!mode || signal.aborted) return cancelled
      }

      if (mode || !interaction.canPrompt || interaction.canPrompt()) {
        toast.loading(`${context.label} · 正在推送`, {
          id: progressId,
          description:
            mode === "system"
              ? "请在系统凭证窗口完成登录"
              : mode
                ? "请在交互终端完成认证"
                : undefined,
          action: { label: "取消推送", onClick: () => controller.abort() }
        })
      }
      active = true
      const result = await window.api.workspace.pushWorktree(context.threadId, {
        ...context.target,
        pushRequest: { operationId, mode, retryId: failure?.retryId }
      })
      active = false
      toast.dismiss(progressId)
      if (result.success || !result.retryId) return result
      failure = result
    }
    return cancelled
  } catch {
    return { success: false, error: "推送连接已中断，请重新打开 Git 面板核对远端状态" }
  } finally {
    active = false
    signal.removeEventListener("abort", cancelOperation)
    toast.dismiss(progressId)
  }
}
