import { useState } from "react"
import { MessageCircle } from "lucide-react"
import { cn } from "@/lib/utils"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import { ProjectImBindingDialog } from "./ProjectImBindingDialogs"
import { useProjectBotConfig } from "./use-task-board"

export function ProjectZhaohuBadge({
  client,
  projectId,
  projectName,
  onOpenOverview,
  className
}: {
  client: BotClient
  projectId: string
  projectName?: string
  onOpenOverview?(): void
  className?: string
}) {
  const config = useProjectBotConfig(client, projectId)
  const [dialogBot, setDialogBot] = useState<BotDefinition | null>(null)
  const [loadingDialog, setLoadingDialog] = useState(false)

  const value = config.value
  if (!client.im || !client.projectConfig || !value) return null

  const group = value.imChannels?.find(channel => channel.channelType === "group" && channel.state === "active")
  const dmActive = value.imChannels?.some(
    channel => channel.channelType === "dm" && channel.syncEnabled && channel.state === "active"
  )

  const handleClick = async () => {
    if (loadingDialog) return
    setLoadingDialog(true)
    try {
      const snapshot = await client.snapshot()
      const bot = snapshot?.bots?.find(candidate => candidate.id === value.defaultBotId)
      if (bot) {
        setDialogBot(bot)
      } else {
        onOpenOverview?.()
      }
    } catch {
      onOpenOverview?.()
    } finally {
      setLoadingDialog(false)
    }
  }

  const label = group
    ? `招乎群「${group.label || "已接入"}」${group.connected ? "" : " · 离线"}`
    : dmActive
      ? "私聊同步中"
      : "接入招乎"

  return (
    <>
      <button
        type="button"
        disabled={loadingDialog}
        onClick={() => void handleClick()}
        title={group ? "管理项目招乎群接入" : dmActive ? "配置项目招乎群或私聊同步" : "为项目接入招乎"}
        className={cn(
          "inline-flex max-w-52 shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
          group
            ? group.connected
              ? "border-status-nominal/30 bg-status-nominal/10 text-foreground"
              : "border-status-warning/30 bg-status-warning/10 text-muted-foreground"
            : dmActive
              ? "border-status-info/30 bg-status-info/10 text-foreground"
              : "border-border bg-muted/40 text-muted-foreground hover:text-foreground",
          className
        )}
      >
        {group ? (
          <span
            aria-hidden="true"
            className={cn(
              "size-2 shrink-0 rounded-full",
              group.connected ? "bg-status-nominal" : "bg-status-warning"
            )}
          />
        ) : dmActive ? (
          <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-status-info" />
        ) : (
          <MessageCircle className="size-3 shrink-0" aria-hidden="true" />
        )}
        <span className="truncate">{label}</span>
      </button>
      {dialogBot && (
        <ProjectImBindingDialog
          client={client}
          bot={dialogBot}
          onClose={() => setDialogBot(null)}
          target={{
            projectId,
            projectName: projectName || projectId,
            spaceId: value.spaceId,
            initialKind: "group",
            replaceBindingId: group?.externalBindingId,
            onBound: () => {
              setDialogBot(null)
              config.refresh()
            }
          }}
        />
      )}
    </>
  )
}
