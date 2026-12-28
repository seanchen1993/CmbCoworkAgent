import { useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { CANVAS_PLUGIN_PERMISSIONS, deriveCanvasPluginPermissions, type CanvasPluginPermission, type CanvasPluginRecord } from "../../../../shared/design-canvas-plugin"
import { CanvasPluginPermissionDialog } from "./CanvasPluginPermissionDialog"
import { CanvasPluginUninstallDialog } from "./CanvasPluginUninstallDialog"

type Tab = "installed" | "dev" | "diagnostics"

export function CanvasPluginManagerDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [plugins, setPlugins] = useState<CanvasPluginRecord[]>([])
  const [tab, setTab] = useState<Tab>("installed")
  const [query, setQuery] = useState("")
  const [pendingInstall, setPendingInstall] = useState<{ buffer: ArrayBuffer; manifest: any }>()
  const [pendingUninstall, setPendingUninstall] = useState<CanvasPluginRecord>()
  const [error, setError] = useState("")
  const [logs, setLogs] = useState<Record<string, string[]>>({})
  const [domainDrafts, setDomainDrafts] = useState<Record<string, string>>({})
  const api = window.api?.designCanvasPlugins
  const refresh = () => {
    const request = api?.list?.()
    if (!request) return
    void request.then((items) => {
      setPlugins(items)
      setDomainDrafts(Object.fromEntries(items.map((item) => [item.id, item.networkDomains.join(", ")])))
    }).catch((reason) => setError(String(reason)))
  }
  useEffect(() => { if (open) refresh() }, [open])
  useEffect(() => {
    if (!api?.onState) return
    return api.onState((event) => {
      setPlugins((current) => {
        const next = current.filter((item) => item.id !== event.plugin.id)
        if (event.plugin.status !== "not_installed") next.push(event.plugin)
        return next.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name))
      })
      setDomainDrafts((current) => event.plugin.status === "not_installed"
        ? Object.fromEntries(Object.entries(current).filter(([id]) => id !== event.plugin.id))
        : { ...current, [event.plugin.id]: event.plugin.networkDomains.join(", ") })
    })
  }, [api])
  useEffect(() => {
    if (!api?.onCrash) return
    return api.onCrash((event) => {
      const value = event && typeof event === "object" ? event as { pluginId?: unknown; crash?: { message?: unknown } } : undefined
      setError(`插件崩溃${value?.pluginId ? `（${String(value.pluginId)}）` : ""}：${String(value?.crash?.message ?? "运行时异常")}`)
    })
  }, [api])
  const visible = useMemo(() => plugins.filter((plugin) => {
    if (tab === "dev" && plugin.source !== "dev_link") return false
    if (tab === "installed" && plugin.source === "dev_link") return false
    const text = `${plugin.manifest.name} ${plugin.id}`.toLowerCase()
    return text.includes(query.toLowerCase())
  }), [plugins, query, tab])
  if (!api) return null
  const importZip = async () => {
    try {
      const selected = await api.pickZip?.()
      if (!selected) return
      if (selected.canceled || !selected.buffer || !selected.inspection) return
      const inspection = selected.inspection as { manifest: any }
      setPendingInstall({ buffer: selected.buffer, manifest: inspection.manifest })
    } catch (reason) { setError(String(reason)) }
  }
  const install = async (permissions: CanvasPluginPermission[], allowDowngrade: boolean) => {
    if (!pendingInstall) return
    try {
      await api.installZip?.(pendingInstall.buffer, { grantedPermissions: permissions, allowDowngrade })
      setPendingInstall(undefined)
      refresh()
    } catch (reason) { setError(String(reason)) }
  }
  const linkDev = async () => {
    const selected = await api.pickDevDir?.()
    if (!selected) return
    try { if (!selected.canceled && selected.rootDir) await api.linkDev?.(selected.rootDir) }
    catch (reason) { setError(String(reason)) }
    refresh()
  }
  const togglePermission = async (plugin: CanvasPluginRecord, permission: CanvasPluginPermission, enabled: boolean) => {
    try {
      const next = enabled ? await api.grantPermission?.(plugin.id, permission) : await api.revokePermission?.(plugin.id, permission)
      if (!next) return
      setPlugins((items) => items.map((item) => item.id === next.id ? next : item))
    } catch (reason) { setError(String(reason)) }
  }
  const saveDomains = async (plugin: CanvasPluginRecord) => {
    if (plugin.manifest.networkAccess.mode === "none") {
      setDomainDrafts((current) => ({ ...current, [plugin.id]: "" }))
      return
    }
    try {
      const next = await api.setNetworkDomains?.(plugin.id, (domainDrafts[plugin.id] ?? "").split(",").map((item) => item.trim()).filter(Boolean))
      if (!next) return
      setPlugins((items) => items.map((item) => item.id === next.id ? next : item))
    } catch (reason) { setError(String(reason)) }
  }
  const loadLogs = async (plugin: CanvasPluginRecord) => {
    try {
      const nextLogs = await api.logs?.(plugin.id)
      if (!nextLogs) return
      setLogs((current) => ({ ...current, [plugin.id]: nextLogs }))
    }
    catch (reason) { setError(String(reason)) }
  }
  const run = async (action: () => Promise<unknown>) => { try { await action(); refresh() } catch (reason) { setError(String(reason)) } }
  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[85vh] max-w-3xl overflow-auto" data-cmb-modal-dialog="true">
          <DialogHeader>
            <DialogTitle>画板插件管理</DialogTitle>
            <DialogDescription>画布插件独立于 Agent / DevOps 插件管理。</DialogDescription>
          </DialogHeader>
          {error && <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-sm text-destructive">{error}<button className="ml-2 underline" onClick={() => setError("")}>关闭</button></div>}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void importZip()}>导入 ZIP</Button>
            <Button variant="outline" onClick={() => void linkDev()}>关联目录</Button>
            <input className="min-w-48 flex-1 rounded-md border bg-background px-2 text-sm" placeholder="搜索插件" value={query} onChange={(event) => setQuery(event.target.value)} />
          </div>
          <div className="flex gap-1 border-b">
            {([["installed", "已安装"], ["dev", "开发链接"], ["diagnostics", "权限与日志"]] as const).map(([value, label]) => (
              <button key={value} className={`px-3 py-2 text-sm ${tab === value ? "border-b-2 border-primary font-medium" : "text-muted-foreground"}`} onClick={() => setTab(value)}>{label}</button>
            ))}
          </div>
          <div className="grid gap-3">
            {visible.length === 0 && <p className="py-8 text-center text-sm text-muted-foreground">暂无插件</p>}
            {visible.map((plugin) => (
              <div key={plugin.id} className="rounded-lg border p-3">
                <div className="flex items-start justify-between gap-3">
                  <div><div className="font-medium">{plugin.manifest.name}</div><div className="text-xs text-muted-foreground">{plugin.id} · {plugin.version} · {plugin.status}</div></div>
                  <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={plugin.enabled} onChange={(event) => void run(() => api.setEnabled?.(plugin.id, event.target.checked) ?? Promise.resolve())} />启用</label>
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  {plugin.status === "running" ? <Button size="sm" variant="outline" onClick={() => void run(() => api.stop?.(plugin.id) ?? Promise.resolve())}>停止</Button> : <Button size="sm" disabled={!plugin.enabled} onClick={() => void run(() => api.start?.(plugin.id) ?? Promise.resolve())}>运行</Button>}
                  <Button size="sm" variant="outline" disabled={!plugin.enabled} onClick={() => void run(() => api.restart?.(plugin.id) ?? Promise.resolve())}>重启</Button>
                  {plugin.previousVersion && plugin.source === "local_zip" && <Button size="sm" variant="outline" onClick={() => void run(() => api.rollback?.(plugin.id) ?? Promise.resolve())}>回滚到 {plugin.previousVersion}</Button>}
                  {plugin.source === "dev_link" ? <Button size="sm" variant="outline" onClick={() => void run(() => api.unlinkDev?.(plugin.id) ?? Promise.resolve())}>取消关联</Button> : plugin.source !== "builtin" ? <Button size="sm" variant="destructive" onClick={() => setPendingUninstall(plugin)}>卸载</Button> : null}
                  {tab === "diagnostics" && <Button size="sm" variant="outline" onClick={() => void loadLogs(plugin)}>刷新日志</Button>}
                </div>
                {tab === "diagnostics" && <div className="mt-3 grid gap-2 border-t pt-3 text-xs">
                  <div className="grid gap-1"><span className="font-medium">权限</span>{CANVAS_PLUGIN_PERMISSIONS.filter((permission) => deriveCanvasPluginPermissions(plugin.manifest).includes(permission)).map((permission) => <label key={permission} className="flex items-center gap-2"><input type="checkbox" checked={plugin.grantedPermissions.includes(permission)} onChange={(event) => void togglePermission(plugin, permission, event.target.checked)} />{permission}</label>)}</div>
                  <label className="grid gap-1"><span className="font-medium">网络域名白名单（逗号分隔）</span><input className="rounded border bg-background px-2 py-1" disabled={plugin.manifest.networkAccess.mode !== "allowlist"} value={domainDrafts[plugin.id] ?? ""} onChange={(event) => setDomainDrafts((current) => ({ ...current, [plugin.id]: event.target.value }))} onBlur={() => void saveDomains(plugin)} /></label>
                  <pre className="max-h-40 overflow-auto rounded bg-muted p-2 whitespace-pre-wrap">{(logs[plugin.id] ?? []).slice(-50).join("\n") || "暂无日志，点击刷新日志"}</pre>
                </div>}
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
      <CanvasPluginPermissionDialog manifest={pendingInstall?.manifest} open={Boolean(pendingInstall)} onOpenChange={(value) => { if (!value) setPendingInstall(undefined) }} onConfirm={(permissions, allowDowngrade) => void install(permissions, allowDowngrade)} />
      <CanvasPluginUninstallDialog plugin={pendingUninstall} open={Boolean(pendingUninstall)} onOpenChange={(value) => { if (!value) setPendingUninstall(undefined) }} onConfirm={(clearStorage) => {
        if (!pendingUninstall) return
        void api.uninstall?.(pendingUninstall.id, clearStorage).then(() => {
          setPendingUninstall(undefined)
          refresh()
        }).catch((reason) => setError(String(reason)))
      }} />
    </>
  )
}

