import { useEffect, useState, type RefObject } from "react"
import { SystemConstraintsPanel } from "@/components/panels/SystemConstraintsPanel"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"

export function DesignSystemConstraintsDialog({
  sessionId,
  onClose,
  trigger
}: {
  sessionId: string
  onClose: () => void
  trigger: RefObject<HTMLButtonElement | null>
}) {
  const [rules, setRules] = useState<Array<{ label: string; text: string }>>()
  const load = window.api.design.sessions.getSystemConstraints
  const [error, setError] = useState(() => (load ? "" : "无法读取系统约束"))
  useEffect(() => {
    let current = true
    void load?.(sessionId)
      ?.then(({ rules }) => {
        if (current) setRules(rules)
      })
      .catch((cause) => {
        if (current) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => {
      current = false
    }
  }, [load, sessionId])

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        className="max-h-[80vh] overflow-auto bg-popover text-foreground"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          trigger.current?.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>系统约束</DialogTitle>
          <DialogDescription>当前设计会话生效的规则与来源</DialogDescription>
        </DialogHeader>
        {rules ? (
          <SystemConstraintsPanel rules={rules} />
        ) : (
          <p role={error ? "alert" : "status"} className="text-sm text-muted-foreground">
            {error || "正在读取系统约束…"}
          </p>
        )}
      </DialogContent>
    </Dialog>
  )
}
