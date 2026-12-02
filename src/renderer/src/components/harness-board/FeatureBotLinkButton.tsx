import { useState } from "react"
import { ExternalLink, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { BotClient } from "../../../../shared/bots/contracts"
import { notifyFeatureImport, useFeatureImport, useImportableFeatures } from "../task-board/FeatureBatchImportDialog"
import { useProjectBotConfig } from "../task-board/use-task-board"
import { useBots } from "../bots/use-bots"

type CreateProps = {
  mode: "create"
  projectId?: string
  checked: boolean
  onCheckedChange(checked: boolean): void
  disabled?: boolean
}
type DetailProps = {
  mode: "detail"
  projectId: string
  slug: string
  disabled?: boolean
  onOpenBoardTask(workId: string): void
  onBindBot(): void
}

function CreateFeatureOption({ client, projectId, checked, onCheckedChange, disabled }: CreateProps & { client: BotClient }) {
  const { value: config } = useProjectBotConfig(client, projectId)
  const { snapshot } = useBots(client)
  const bot = snapshot?.bots.find(candidate => candidate.id === config?.defaultBotId)
  const unavailable = !client.board || !config || !bot || bot.archived || bot.deleting
  return <div className="space-y-1 text-sm">
    <label className="flex items-center gap-2">
      <input type="checkbox" checked={checked && !unavailable} disabled={disabled || unavailable}
        onChange={event => onCheckedChange(event.target.checked)} />
      同时加入本项目任务看板（生成待办卡）
    </label>
    <p className="text-xs text-muted-foreground">{unavailable ? "请先为项目绑定负责 Bot" : `负责 Bot　${bot.name}`}</p>
  </div>
}

function FeatureBoardAction({ client, projectId, slug, disabled, onOpenBoardTask, onBindBot }: DetailProps & { client: BotClient }) {
  const { value: config } = useProjectBotConfig(client, projectId)
  const { value: rows, error: catalogError, refresh } = useImportableFeatures(client, projectId)
  const { submit, busy, error } = useFeatureImport(client, projectId)
  const [recentLink, setRecentLink] = useState<{ rows: typeof rows; workId: string }>()
  const linkedWork = recentLink && recentLink.rows === rows ? recentLink.workId : rows?.find(item => item.slug === slug)?.activeWorkId
  return <div className="space-y-1">
    {linkedWork ? <Button variant="outline" size="sm" onClick={() => onOpenBoardTask(linkedWork)}>
      <ExternalLink className="size-4" />查看看板任务
    </Button> : <Button variant="outline" size="sm" disabled={disabled || busy || config === undefined || !client.board}
      onClick={async () => {
        if (!config) { onBindBot(); return }
        const result = await submit([slug])
        const workId = result?.created[0]?.id ?? result?.skippedExisting[0]?.workId
        if (workId) setRecentLink({ rows, workId })
        if (result) refresh()
      }}><Plus className="size-4" />{busy ? "正在加入…" : "加入看板任务"}</Button>}
    {(error || catalogError) && <p role="alert" className="text-xs text-destructive">{error || catalogError}</p>}
  </div>
}

export function FeatureBotLinkButton(props: CreateProps | DetailProps) {
  const client = window.api.bots
  return props.mode === "create"
    ? <CreateFeatureOption client={client} {...props} />
    : <FeatureBoardAction client={client} {...props} />
}

export async function addCreatedFeatureToBoard(projectId: string, slug: string) {
  const board = window.api.bots.board
  if (!board) throw new Error("任务看板暂不可用")
  notifyFeatureImport(await board.batchCreateFromFeatures({ projectId, slugs: [slug], requestKey: crypto.randomUUID() }))
}
