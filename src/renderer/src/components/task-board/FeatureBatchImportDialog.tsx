import { useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { botErrorMessage } from "@/lib/bot-error-message"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BatchCreateFromFeaturesResult, BotBoardImportableFeature } from "../../../../shared/bots/work"
import { useBoardRead } from "./use-task-board"

const MAX_FEATURE_IMPORT = 100
export function useImportableFeatures(client: BotClient, projectId: string | undefined) {
  const read = useMemo(() => client.board && projectId
    ? () => client.board!.listImportableFeatures(projectId) : null, [client, projectId])
  return useBoardRead(client, read, "无法读取项目特性。")
}

export function useFeatureImport(client: BotClient, projectId: string) {
  const attempt = useRef<{ slugs: string; key: string } | undefined>(undefined)
  const busyRef = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const submit = async (slugs: string[]): Promise<BatchCreateFromFeaturesResult | undefined> => {
    if (!client.board || !slugs.length || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError("")
    const fingerprint = JSON.stringify([...slugs].sort())
    if (attempt.current?.slugs !== fingerprint) attempt.current = { slugs: fingerprint, key: crypto.randomUUID() }
    try {
      const result = await client.board.batchCreateFromFeatures({ projectId, slugs: [...slugs].sort(), requestKey: attempt.current.key })
      attempt.current = undefined
      notifyFeatureImport(result)
      return result
    } catch (cause) {
      setError(botErrorMessage(cause, "导入失败，请重试。"))
      return
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  return { busy, error, submit }
}

export function notifyFeatureImport(result: BatchCreateFromFeaturesResult) {
  const summary = `已导入 ${result.created.length} 项，跳过 ${result.skippedExisting.length} 项`
  if (result.failed.length) toast.error(`${summary}，失败 ${result.failed.length} 项`, {
    description: result.failed.map(({ slug, error }) => `${slug}：${error}`).join("\n")
  })
  else toast.success(summary)
}

export function useFeatureSelection(items: readonly BotBoardImportableFeature[]) {
  const [picked, setPicked] = useState<string[]>([])
  const available = new Set(items.filter(item => !item.activeWorkId).map(item => item.slug))
  const selected = picked.filter(slug => available.has(slug))
  const setChecked = (slugs: string[], checked: boolean) => setPicked(current => {
    if (!checked) return current.filter(slug => !slugs.includes(slug))
    return [...new Set([...current.filter(slug => available.has(slug)), ...slugs.filter(slug => available.has(slug))])]
      .slice(0, MAX_FEATURE_IMPORT)
  })
  return { selected, setChecked, clear: () => setPicked([]), atLimit: selected.length >= MAX_FEATURE_IMPORT }
}

export function FeatureBatchImportDialog({ client, projectId, onClose, onImported }: {
  client: BotClient
  projectId: string
  onClose(): void
  onImported(): void
}) {
  const [search, setSearch] = useState("")
  const { value, error: readError, refresh } = useImportableFeatures(client, projectId)
  const selection = useFeatureSelection(value ?? [])
  const { busy, error, submit } = useFeatureImport(client, projectId)
  const needle = search.trim().toLowerCase()
  const visible = (value ?? []).filter(item => `${item.title} ${item.slug}`.toLowerCase().includes(needle))
  const selectable = visible.filter(item => !item.activeWorkId).map(item => item.slug)
  const allChecked = !!selectable.length && selectable.every(slug => selection.selected.includes(slug))
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <DialogContent>
      <DialogHeader><DialogTitle>从 Feature 导入</DialogTitle></DialogHeader>
      <Input aria-label="搜索特性" placeholder="搜索特性" value={search} onChange={event => setSearch(event.target.value)} />
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={allChecked} disabled={busy || !selectable.length || (!allChecked && selection.atLimit)}
          onChange={event => selection.setChecked(selectable, event.target.checked)} />全选当前结果
      </label>
      <div className="max-h-72 space-y-1 overflow-y-auto">
        {visible.map(({ slug, title, activeWorkId }) => <label key={slug} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-2 text-sm">
          <input type="checkbox" checked={selection.selected.includes(slug)}
            disabled={busy || !!activeWorkId || (selection.atLimit && !selection.selected.includes(slug))}
            onChange={event => selection.setChecked([slug], event.target.checked)} />
          <span className="min-w-0 flex-1 truncate" title={slug}>{title}</span>
          {activeWorkId && <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs">已关联</span>}
        </label>)}
        {!visible.length && !readError && <p className="py-2 text-sm text-muted-foreground">
          {value ? "没有匹配的特性" : "正在读取项目特性…"}
        </p>}
      </div>
      {selection.atLimit && <p className="text-xs text-muted-foreground">每次最多导入 100 项</p>}
      {readError && <div role="alert" className="text-sm text-destructive">{readError} <Button variant="ghost" size="sm" onClick={refresh}>重试</Button></div>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={busy}>取消</Button>
        <Button disabled={busy || !selection.selected.length} onClick={async () => {
          if (await submit(selection.selected)) { onImported(); onClose() }
        }}>{busy ? "正在导入…" : `导入 ${selection.selected.length} 项`}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
