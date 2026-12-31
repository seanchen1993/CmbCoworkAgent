import { useState } from "react"
import { Loader2, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"

export function RequirementResetDialog({ open, onOpenChange, kind, onReset, functionOnly, preserveDesign, onBusyChange }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  kind: "development" | "design"
  onReset: () => void | Promise<void>
  functionOnly?: boolean
  preserveDesign?: boolean
  onBusyChange?: (busy: boolean) => void
}): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const development = kind === "development"
  const setResetting = (value: boolean): void => {
    setBusy(value)
    onBusyChange?.(value)
  }
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next) }}>
      <DialogContent className={development ? "sm:max-w-md" : "rounded-2xl sm:max-w-[460px]"}>
        <DialogHeader>
          <DialogTitle>{development ? "确认重置需求开发？" : functionOnly ? "确认重置这个功能的设计？" : "确认重置全部设计？"}</DialogTitle>
          <DialogDescription className="pt-2 leading-6">
            {development ? "重置后仅解除需求与开发会话的关联。开发会话及其历史记录仍会保留。"
              : preserveDesign ? "清除当前需求的原型关联，来源设计及其历史记录会保留。"
                : functionOnly ? "重置后将删除工作区中与这个功能原型相关的文件和文件夹，同时删除关联的设计会话及全部历史记录。此操作不可恢复。"
                  : "重置后将删除工作区中与当前需求原型相关的文件和文件夹，同时删除所有关联的设计会话及全部历史记录。此操作不可恢复。"}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>取消</Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={() => {
            setResetting(true)
            void Promise.resolve().then(onReset).then(() => {
              onOpenChange(false)
              toast.success(development ? "需求开发已重置" : "设计已重置")
            }).catch((error) => {
              toast.error(error instanceof Error ? error.message : development ? "重置需求开发失败" : "重置设计失败")
            }).finally(() => setResetting(false))
          }}>
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            确认重置
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
