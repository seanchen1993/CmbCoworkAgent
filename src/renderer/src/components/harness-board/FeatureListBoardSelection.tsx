import { useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import type { BotClient } from "../../../../shared/bots/contracts"
import { useFeatureImport, useFeatureSelection, useImportableFeatures } from "../task-board/FeatureBatchImportDialog"
import { useProjectBotConfig } from "../task-board/use-task-board"

export function FeatureListBoardSelection({ client, projectId, disabled, onBindBot, onImported, children }: {
  client: BotClient
  projectId: string
  disabled?: boolean
  onBindBot(): void
  onImported(workId?: string): void
  children(renderCheckbox: (slug: string, title: string) => ReactNode): ReactNode
}) {
  const [selecting, setSelecting] = useState(false)
  const { value: config } = useProjectBotConfig(client, disabled ? undefined : projectId)
  const catalog = useImportableFeatures(client, selecting ? projectId : undefined)
  const selection = useFeatureSelection(catalog.value ?? [])
  const { submit, busy, error } = useFeatureImport(client, projectId)
  const features = new Map(catalog.value?.map(item => [item.slug, item]))
  const checkbox = (slug: string, title: string) => {
    if (!selecting || disabled) return null
    const item = features.get(slug)
    const checked = selection.selected.includes(slug)
    return <label className="flex items-center gap-2 px-2 pb-1 text-xs text-muted-foreground">
      <input type="checkbox" aria-label={`选择 ${title}`} checked={checked}
        disabled={busy || !item || !!item.activeWorkId || (selection.atLimit && !checked)}
        onChange={event => selection.setChecked([slug], event.target.checked)} />
      {item?.activeWorkId ? "已关联" : "加入任务看板"}
    </label>
  }
  return <>
    {!disabled && client.board && <div className="mb-3 flex flex-wrap items-center gap-2">
      {selecting ? <>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => { selection.clear(); setSelecting(false) }}>取消多选</Button>
        <Button size="sm" disabled={busy || !selection.selected.length} onClick={async () => {
          const result = await submit(selection.selected)
          if (result) {
            selection.clear()
            catalog.refresh()
            setSelecting(false)
            if (result.created.length) onImported(result.created.length === 1 ? result.created[0].id : undefined)
          }
        }}>{busy ? "正在加入…" : `批量加入任务看板 (${selection.selected.length})`}</Button>
        {!catalog.value && !catalog.error && <span role="status" className="text-xs text-muted-foreground">正在读取关联状态…</span>}
        {selection.atLimit && <span className="text-xs text-muted-foreground">每次最多导入 100 项</span>}
      </> : <Button size="sm" variant="outline" disabled={config === undefined} onClick={() => {
        if (config) setSelecting(true)
        else onBindBot()
      }}>多选加入任务看板</Button>}
      {(error || catalog.error) && <span role="alert" className="text-xs text-destructive">{error || catalog.error}</span>}
    </div>}
    {children(checkbox)}
  </>
}
