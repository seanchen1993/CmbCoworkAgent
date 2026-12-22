import { useState } from "react"
import { ArrowUpRight } from "lucide-react"
import type { BotClient } from "../../../../shared/bots/contracts"
import { botProjectBrowserScope, botWorkBrowserScope, type BotWorkSummary } from "../../../../shared/bots/work"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { BotDetailCard } from "./BotDetailsPane"
import { BotBrowserPanel } from "./BotBrowserPanel"
import { botWorkStatus } from "@/lib/bot-work-status"

/** Only the selected owner mounts a preview; task choice never changes page ownership. */
export function BotTaskBrowser({
  client,
  botId,
  mainScope,
  projectMainThreadId,
  works,
  selectedWork,
  onWork
}: {
  client: BotClient
  botId: string
  mainScope: string
  projectMainThreadId?: string
  works: BotWorkSummary[]
  selectedWork?: BotWorkSummary | null
  onWork(id: string): void
}) {
  const [chosen, setChosen] = useState<string | null>(null)
  const eligible = (item: BotWorkSummary) =>
    item.botId === botId && !item.deletionCommitted && !item.deletionPending &&
    (projectMainThreadId !== undefined
      ? !!item.spaceId && !item.source && item.parentThreadId === projectMainThreadId &&
        item.boardStatus !== "todo" && item.threadInitialized !== false
      : !item.spaceId && (!item.source || item.source.transport === "im"))
  const available = works.filter(eligible)
  if (selectedWork && !eligible(selectedWork)) return null
  const suggested = available.find((item) =>
    item.execution?.waitingFor.some((wait) => wait.kind === "browser")
  ) ?? available[0]
  const work = selectedWork ?? (chosen === "other"
    ? undefined
    : available.find((item) => item.id === chosen) ?? suggested)
  const scope = projectMainThreadId !== undefined
    ? botProjectBrowserScope(projectMainThreadId, botId, work?.id)
    : work ? botWorkBrowserScope(work.id, botId) : mainScope
  const mainTitle = projectMainThreadId ? "项目主对话" : "例行与后台工作"
  return (
    <BotDetailCard title="工作浏览器" className="bot-computer-card">
      <div className="bot-computer-source">
        {selectedWork || available.length === 0 ? (
          <p>{selectedWork?.title ?? mainTitle}</p>
        ) : (
          <Select value={work?.id ?? "other"} onValueChange={setChosen}>
            <SelectTrigger aria-label="查看任务浏览器" className="w-full rounded-lg shadow-none">
              <SelectValue />
            </SelectTrigger>
            <SelectContent data-bot-popup className="bot-workspace-select rounded-xl">
              {available.map(item => (
                <SelectItem key={item.id} value={item.id}>{item.title}</SelectItem>
              ))}
              <SelectItem value="other">{mainTitle}</SelectItem>
            </SelectContent>
          </Select>
        )}
        {work && !selectedWork && (
          <button
            className="mt-2 flex items-center gap-1 text-xs text-muted-foreground"
            onClick={() => onWork(work.id)}
          >
            {botWorkStatus(work)} · 打开任务
            <ArrowUpRight size={12} />
          </button>
        )}
        {projectMainThreadId && <p className="mt-2">仅显示本项目的页面。网站登录状态由 Bot 浏览器共享。</p>}
      </div>
      <BotBrowserPanel key={scope} botId={scope} client={client} taskPages={Boolean(work)} />
    </BotDetailCard>
  )
}
