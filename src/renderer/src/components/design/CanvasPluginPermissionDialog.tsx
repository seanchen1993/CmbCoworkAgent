import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { CANVAS_PLUGIN_PERMISSIONS, deriveCanvasPluginPermissions, type CanvasPluginManifest, type CanvasPluginPermission } from "../../../../shared/design-canvas-plugin"

export function CanvasPluginPermissionDialog({
  manifest,
  open,
  onOpenChange,
  onConfirm
}: {
  manifest?: CanvasPluginManifest
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (permissions: CanvasPluginPermission[], allowDowngrade: boolean) => void
}) {
  const [permissions, setPermissions] = useState<CanvasPluginPermission[]>([])
  const [allowDowngrade, setAllowDowngrade] = useState(false)
  useEffect(() => {
    setPermissions(manifest ? deriveCanvasPluginPermissions(manifest) : [])
    setAllowDowngrade(false)
  }, [manifest, open])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-cmb-modal-dialog="true">
        <DialogHeader>
          <DialogTitle>确认安装画板插件</DialogTitle>
          <DialogDescription>{manifest ? `${manifest.name} · ${manifest.version ?? "0.0.0"}` : "请选择一个有效插件包"}</DialogDescription>
        </DialogHeader>
        {manifest && (
          <div className="grid gap-2 text-sm">
            <p>插件 ID：{manifest.id}</p>
            <div className="grid gap-1">
              <p>确认授予权限：</p>
              {CANVAS_PLUGIN_PERMISSIONS.filter((permission) => deriveCanvasPluginPermissions(manifest).includes(permission)).map((permission) => (
                <label key={permission} className="flex items-center gap-2">
                  <input type="checkbox" checked={permissions.includes(permission)} onChange={(event) => setPermissions((current) => event.target.checked ? [...current, permission] : current.filter((item) => item !== permission))} />
                  {permission}
                </label>
              ))}
            </div>
            <p>网络：{manifest.networkAccess.mode === "allowlist" ? manifest.networkAccess.domains.join("、") || "空白名单" : "禁用"}</p>
            <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={allowDowngrade} onChange={(event) => setAllowDowngrade(event.target.checked)} />允许降级覆盖已有版本</label>
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>取消</Button>
          <Button onClick={() => onConfirm(permissions, allowDowngrade)} disabled={!manifest}>确认安装</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

