import { useMemo } from "react"
import { ExternalLink } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useBoardRead } from "../task-board/use-task-board"

export function FeatureBotLinkButton({ projectId, slug, disabled, onOpenBoardTask }: {
  projectId: string
  slug: string
  disabled?: boolean
  onOpenBoardTask(workId: string): void
}) {
  const client = window.api.bots
  const board = client.board
  const read = useMemo(() => board ? () => board.featureWorkId(projectId, slug) : null, [board, projectId, slug])
  const { value: workId } = useBoardRead(client, read, "无法读取特性卡。")
  if (!workId) return null
  return (
    <Button variant="outline" size="sm" disabled={disabled} onClick={() => onOpenBoardTask(workId)}>
      <ExternalLink className="size-4" />查看看板任务
    </Button>
  )
}
