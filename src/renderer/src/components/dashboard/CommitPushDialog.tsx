import { useEffect, useState } from "react"
import { GitCommit, Loader2 } from "lucide-react"
import { toast } from "sonner"
import type { CommitPushPreview } from "../../../../shared/dashboard-commit-push"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import type { DashboardCommitDetail } from "./use-dashboard"

export function CommitPushDialog({
  item,
  onClose,
  onSuccess
}: {
  item: DashboardCommitDetail
  onClose: () => void
  onSuccess: () => void
}): React.JSX.Element {
  const [preview, setPreview] = useState<CommitPushPreview>()
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [time, setTime] = useState("")
  useEffect(() => {
    let active = true
    void window.api.dashboard
      .previewCommitPush({
        eventId: item.eventId,
        commitSha: item.commitSha ?? "",
        sapId: item.sapId,
        ystId: item.ystId
      })
      .then((result) => {
        if (!active) return
        if (result.success) setPreview(result.data)
        else setError(result.error)
      })
      .catch(() => {
        if (active) setError("读取提交信息失败，请关闭后重试")
      })
    return () => {
      active = false
    }
  }, [item])

  async function apply(): Promise<void> {
    if (!preview || busy || error) return
    if (time && (!Number.isFinite(Date.parse(time)) || Date.parse(time) > Date.now())) {
      toast.error("Push 时间不能晚于当前时间")
      return
    }
    setBusy(true)
    try {
      const result = await window.api.dashboard.markCommitPushed(
        preview.ticket,
        time ? new Date(time).toISOString() : undefined
      )
      if (!result.success) {
        setError(result.error)
        return
      }
      toast.success(`补标成功，已更新 ${result.data.updated} 条记录`)
      onSuccess()
    } catch {
      setError("未能确认补标结果，请刷新明细核对")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>标记为已 Push</DialogTitle>
          <DialogDescription>仅修改运营统计，不向远端仓库推送代码。</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5 rounded-lg border bg-muted/30 p-3 text-xs">
          <div className="font-medium">
            {item.userName} · {item.sapId || item.ystId}
          </div>
          <div className="break-all text-muted-foreground">
            {item.repositoryFullName || item.repositoryName || item.repoPath} ·{" "}
            {item.branch || "未知分支"}
          </div>
          <div className="flex items-center gap-1.5 break-all font-mono">
            <GitCommit className="size-4 shrink-0" />
            {item.commitSha}
          </div>
        </div>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : preview ? (
          <div className="space-y-3 text-sm">
            <p>将更新该提交及其 {preview.pendingAdoptions} 条未标记的采纳记录。</p>
            {preview.pushedAt ? (
              <p className="text-xs text-muted-foreground">
                沿用已有 Push 时间 {new Date(preview.pushedAt).toLocaleString()}
              </p>
            ) : (
              <label className="block space-y-1.5">
                <span>
                  Push 时间
                  <span className="ml-2 text-xs text-muted-foreground">选填，留空使用当前时间</span>
                </span>
                <Input
                  type="datetime-local"
                  step="1"
                  disabled={busy}
                  value={time}
                  onChange={(e) => setTime(e.target.value)}
                />
              </label>
            )}
          </div>
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            正在核对提交和采纳记录…
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {error ? "关闭" : "取消"}
          </Button>
          {!error && (
            <Button disabled={busy || !preview} onClick={() => void apply()}>
              {busy && <Loader2 className="mr-1 size-4 animate-spin" />}
              {busy ? "正在补标…" : "确认标记"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
