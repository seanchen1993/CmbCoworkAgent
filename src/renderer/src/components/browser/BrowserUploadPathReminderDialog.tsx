import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"

interface BrowserUploadPathReminderDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onContinue: () => void
}

export function BrowserUploadPathReminderDialog({
  open,
  onOpenChange,
  onContinue
}: BrowserUploadPathReminderDialogProps): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>确认上传文件路径</DialogTitle>
          <DialogDescription className="pt-2 text-sm leading-6">
            检测到脚本包含文件上传步骤。请确认已在脚本的 <code>setInputFiles()</code> 中填写待上传文件的完整路径；路径不正确会导致回放失败。
          </DialogDescription>
        </DialogHeader>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>返回修改</Button>
          <Button type="button" onClick={onContinue}>继续保存</Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
