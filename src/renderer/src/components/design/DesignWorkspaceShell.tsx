import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { validateDesignTitle } from "../../../../shared/design-title"
import type { DesignGroupDefaults } from "../../../../shared/managed-design-session"
import { GroupDefaultsEditor } from "./DesignGroupOverview"
import { DesignView } from "./DesignView"
import type { DesignAction, DesignDirectory } from "./DesignSidebarItem"
import { getDesignSessionClient } from "./session-client"
import { cleanupDeletedDesigns } from "./use-persistent-requirement-design-entry"
import { guardDesignNavigation, reportDesignError, useDesignWorkspaceController } from "./use-design-workspace-controller"
import { getDesignWorkspaceContentKey, type DesignWorkspaceShellState } from "./use-design-workspace-shell"
import { CanvasPluginManagerDialog } from "./CanvasPluginManagerDialog"

function DirectoryDialog({
  action,
  directory,
  close
}: {
  action: DesignAction
  directory: DesignDirectory
  close: () => void
}) {
  const client = getDesignSessionClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [progress, setProgress] = useState("")
  const [name, setName] = useState(action.kind === "name" ? action.value : "")
  const [defaults, setDefaults] = useState<DesignGroupDefaults | null>(() => {
    if (action.kind !== "defaults") return null
    const {
      defaultDesignSystemId,
      defaultWorkspaceParentPath,
      defaultRequirementContext,
      defaultModelId,
      defaultOutputMode
    } = action.group
    return {
      defaultDesignSystemId,
      defaultWorkspaceParentPath,
      defaultRequirementContext,
      defaultModelId,
      defaultOutputMode
    }
  })
  const [confirmed, setConfirmed] = useState(false)
  const [retryIds, setRetryIds] = useState<string[]>()
  const cleanup = useRef<string[]>([])
  const [finished, setFinished] = useState(false)
  const [requestId] = useState(() => crypto.randomUUID())
  useEffect(
    () =>
      client.onGroupDeleteProgress((event) => {
        if (event.requestId === requestId) setProgress(`删除中 ${event.completed}/${event.total}`)
      }),
    [client, requestId]
  )
  const title =
    action.kind === "name"
      ? action.title
      : action.kind === "defaults"
        ? "分组设置"
        : action.kind === "delete"
          ? `删除选中的 ${(retryIds ?? action.ids).length} 个设计？`
          : action.kind === "dissolve"
            ? "解散分组"
            : "删除分组及全部设计"
  const save = async () => {
    if (action.kind === "name") return void (await action.submit(validateDesignTitle(name)))
    if (action.kind === "defaults") {
      if (defaults) await client.setGroupDefaults({ id: action.group.id, defaults })
      return
    }
    const ids =
      action.kind === "delete"
        ? (retryIds ?? action.ids)
        : directory.sessions
            .filter((item) => item.groupId === action.group.id)
            .map((item) => item.id)
    const target = useDesignWorkspaceController.getState().target
    if (
      !finished &&
      action.kind !== "dissolve" &&
      target.kind === "session" &&
      ids.includes(target.id)
    ) {
      if (!(await guardDesignNavigation(() => {}))) throw new Error("当前编辑尚未保存，已暂停删除")
    }
    const failed: string[] = []
    let reason = ""
    if (!finished && action.kind === "delete") {
      for (const [index, id] of ids.entries()) {
        try {
          await client.remove(id)
          cleanup.current.push(id)
        } catch (cause) {
          failed.push(id)
          reason ||= String(cause)
        }
        setProgress(`删除中 ${index + 1}/${ids.length}`)
      }
    } else if (!finished && action.kind !== "delete") {
      const result = await client.removeGroup({
        id: action.group.id,
        requestId,
        mode: action.kind === "cascade" ? "delete-children" : "dissolve",
        retryIds
      })
      if (result.busy) throw new Error("分组正在处理其他操作，请稍后重试")
      cleanup.current.push(...result.deletedIds)
      failed.push(...result.failures.map((item) => item.id))
      reason = result.failures[0]?.reason ?? ""
      if (!result.groupDeleted && !failed.length) reportDesignError("分组中仍有其他设计，已保留分组")
    }
    setRetryIds(failed)
    setFinished(!failed.length)
    if (directory.selection) directory.select(failed.length ? new Set(failed) : null)
    try {
      await cleanupDeletedDesigns(cleanup.current)
      cleanup.current = []
    } catch (cause) {
      throw new Error("本地需求关联清理待重试 · " + String(cause))
    }
    if (failed.length) throw new Error(`${failed.length} 个删除失败 · ${reason}`)
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <DialogContent className="max-h-[85vh] overflow-auto">
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (busy) return
            if (action.kind === "cascade" && !confirmed) {
              setConfirmed(true)
              return
            }
            setBusy(true)
            setError("")
            setProgress("")
            void save()
              .then(close)
              .catch((cause) => setError(String(cause)))
              .finally(() => setBusy(false))
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {action.kind === "name"
                ? "请输入名称"
                : action.kind === "defaults"
                  ? "只应用于之后新建的草稿。"
                  : action.kind === "dissolve"
                    ? `「${action.group.title}」中的 ${action.group.childCount} 个设计将移至未分组，设计内容会保留。`
                    : action.kind === "cascade" && !confirmed
                      ? `将永久删除「${action.group.title}」及其中的 ${action.group.childCount} 个设计。若希望保留设计，请选择解散分组。`
                      : "确认永久删除？正在运行的任务将停止，此操作无法撤销。"}
            </DialogDescription>
          </DialogHeader>
          {action.kind === "name" && (
            <Input
              autoFocus
              aria-label="名称"
              required
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          )}
          {defaults && <GroupDefaultsEditor defaults={defaults} update={setDefaults} />}
          {error && (
            <p role="alert" className="break-words text-sm text-destructive">
              {error}
            </p>
          )}
          {retryIds?.map((id) => (
            <p key={id} className="text-xs">
              {directory.sessions.find((item) => item.id === id)?.title ?? id}
            </p>
          ))}
          <DialogFooter>
            <Button variant="ghost" type="button" disabled={busy} onClick={close}>
              取消
            </Button>
            <Button
              variant={
                action.kind === "delete" || action.kind === "cascade" ? "destructive" : "default"
              }
              disabled={busy}
            >
              {busy
                ? progress || "处理中…"
                : error
                  ? "重试"
                  : action.kind === "cascade"
                    ? confirmed
                      ? "确认永久删除"
                      : "继续删除"
                    : action.kind === "delete"
                      ? "删除"
                      : action.kind === "dissolve"
                        ? "解散"
                        : "保存"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function DesignWorkspaceShell({ workspace }: { workspace: DesignWorkspaceShellState }): React.JSX.Element {
  const { target, error, conversationOpen, onConversationOpenChange, confirmImportCancellation, ready, loadFailed, retry, action, act, directory, showToast, toast, isVectorCanvas } = workspace
  const key = getDesignWorkspaceContentKey(workspace)
  const [pluginManagerOpen, setPluginManagerOpen] = useState(false)
  useEffect(() => {
    const open = () => setPluginManagerOpen(true)
    window.addEventListener("cmb-open-canvas-plugin-manager", open)
    const stopIpc = window.api.designCanvasPlugins?.onOpenManager?.(open)
    return () => {
      window.removeEventListener("cmb-open-canvas-plugin-manager", open)
      stopIpc?.()
    }
  }, [])
  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {error && (
          <div role="alert" className="flex justify-between border-b p-2 text-xs text-destructive">
            {error}
            <button onClick={() => useDesignWorkspaceController.setState({ error: "" })}>关闭</button>
          </div>
        )}
        {ready ? (
          <DesignView
            key={key}
            target={target}
            directory={directory}
            showToast={showToast}
            entryIntent={target.kind === "session" ? target.entryIntent : "restore"}
            conversationOpen={conversationOpen}
            onConversationOpenChange={onConversationOpenChange}
          />
        ) : loadFailed ? (
          <Button className="m-auto" onClick={retry}>重试加载设计记录</Button>
        ) : (
          <p className="m-auto text-sm text-muted-foreground">正在恢复设计记录…</p>
        )}
      </div>
      {toast && (
        <div
          role="status"
          className={
            isVectorCanvas
              ? "pointer-events-none fixed bottom-24 left-4 z-[99999] max-w-[388px] whitespace-normal break-words rounded-xl bg-foreground px-4 py-2 text-[13px] font-medium text-background shadow-lg"
              : "pointer-events-none fixed bottom-28 left-1/2 z-[99999] max-w-[90vw] -translate-x-1/2 whitespace-nowrap rounded-full bg-foreground px-4 py-2 text-[13px] font-medium text-background shadow-lg"
          }
        >
          {toast.message}
        </div>
      )}
      {confirmImportCancellation && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) confirmImportCancellation(false)
          }}
        >
          <DialogContent className="z-[1001]">
            <DialogHeader>
              <DialogTitle>取消导入并离开？</DialogTitle>
              <DialogDescription>离开将取消本次导入并清理暂存的文件。</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => confirmImportCancellation(false)}>继续导入</Button>
              <Button onClick={() => confirmImportCancellation(true)}>取消导入并离开</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {action && <DirectoryDialog action={action} directory={directory} close={() => act(null)} />}
      <CanvasPluginManagerDialog open={pluginManagerOpen} onOpenChange={setPluginManagerOpen} />
    </div>
  )
}
