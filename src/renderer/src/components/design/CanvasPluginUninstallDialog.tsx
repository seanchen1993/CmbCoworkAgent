import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { CanvasPluginRecord } from "../../../../shared/design-canvas-plugin"

export function CanvasPluginUninstallDialog({ plugin, open, onOpenChange, onConfirm }: {
  plugin?: CanvasPluginRecord
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (clearStorage: boolean) => void
}) {
  const [clearStorage, setClearStorage] = useState(false)
  useEffect(() => setClearStorage(false), [plugin?.id, open])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-cmb-modal-dialog="true">
        <DialogHeader>
          <DialogTitle>卸载 {plugin?.manifest.name ?? "画板插件"}</DialogTitle>
          <DialogDescription>运行中的插件会先等待画布保存确认，再关闭脚本、插件面板和通信端口。</DialogDescription>
        </DialogHeader>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={clearStorage} onChange={(event) => setClearStorage(event.target.checked)} />
          同时清理 clientStorage
        </label>
        <p className="text-xs text-muted-foreground">文档中的 pluginData 与 pluginRelaunchData 会永久保留。</p>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>取消</Button>
          <Button variant="destructive" onClick={() => onConfirm(clearStorage)}>确认卸载</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

