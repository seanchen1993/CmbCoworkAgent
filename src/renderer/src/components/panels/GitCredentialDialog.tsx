import { useState, type ReactElement, type ReactNode } from "react"
import type { GitPushRequest } from "../../../../shared/git-push-recovery"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger
} from "@/components/ui/dialog"

type GitLoginMode = NonNullable<GitPushRequest["mode"]>

export function GitCredentialDialog({
  operation,
  trigger,
  children,
  disabled = false,
  onClose
}: {
  operation: "push" | "update"
  trigger?: ReactElement
  children: ReactNode
  disabled?: boolean
  onClose: (mode?: GitLoginMode) => void
}): React.JSX.Element {
  const push = operation === "push"
  const systemLogin = push || window.electron.process.platform !== "linux"
  const [open, setOpen] = useState(push)
  const close = (mode?: GitLoginMode): void => {
    setOpen(false)
    onClose(mode)
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent>
        <DialogTitle>{push ? "恢复 Git 推送" : "配置 Git 凭据"}</DialogTitle>
        <DialogDescription className="break-all">{children}</DialogDescription>
        {systemLogin && (
          <Button disabled={disabled} onClick={() => close("system")}>
            {push ? "使用系统登录并重试推送" : "使用系统登录并更新"}
          </Button>
        )}
        <Button
          variant={systemLogin ? "outline" : "default"}
          disabled={disabled}
          onClick={() => close("terminal")}
        >
          {push ? "在交互终端推送" : "在交互终端更新"}
        </Button>
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">
            HTTPS 密码或访问令牌
          </summary>
          <Button variant="ghost" disabled={disabled} onClick={() => close("terminal-basic")}>
            本次跳过凭证助手，在终端输入
          </Button>
        </details>
        <Button variant="ghost" onClick={() => close()}>
          {push ? "取消本次推送" : "取消"}
        </Button>
      </DialogContent>
    </Dialog>
  )
}
