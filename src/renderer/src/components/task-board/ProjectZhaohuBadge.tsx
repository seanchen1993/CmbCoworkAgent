import { ChevronDown, MessagesSquare } from "lucide-react"
import { cn } from "@/lib/utils"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotProjectConfig } from "../../../../shared/bots/work"
import { ProjectImChannels } from "./ProjectBotBindingSection"
import { useProjectBotConfig } from "./use-task-board"

export function ProjectZhaohuBadge({
  client,
  projectId,
  projectName,
  className
}: {
  client: BotClient
  projectId: string
  projectName?: string
  className?: string
}) {
  const config = useProjectBotConfig(client, projectId)
  if (!config.value) return null
  return (
    <ProjectChannelMenu
      client={client}
      config={config.value}
      refresh={config.refresh}
      projectName={projectName}
      className={className}
    />
  )
}

export function ProjectChannelMenu({ client, config, refresh, projectName, className }: {
  client: BotClient
  config: BotProjectConfig
  refresh(): void
  projectName?: string
  className?: string
}) {
  if (!client.im || !client.projectConfig) return null
  const channels = (["group", "dm"] as const).flatMap((kind) => {
    const channel = config.imChannels?.find(
      (item) => item.channelType === kind && item.state === "active" && (kind === "group" || item.syncEnabled)
    )
    if (!channel) return []
    const label = kind === "group" ? "群聊" : "私聊"
    const name = kind === "group" && channel.label ? `「${channel.label}」` : ""
    return [{ label, connected: channel.connected, status: label + name + (channel.connected ? "在线" : "离线") }]
  })
  const description = channels.map((channel) => channel.status).join("，") || "接入招乎"

  return (
    <ProjectImChannels key={JSON.stringify([client.hostId, config.projectId, config.spaceId, config.defaultBotId])}
      client={client} config={config} projectName={projectName} refresh={refresh} trigger={
      <button
        type="button"
        title={description}
        aria-label={description}
        className={cn(
          "group inline-flex h-7 shrink-0 items-center gap-2.5 rounded-lg bg-current/[0.06] px-2.5 text-xs font-medium whitespace-nowrap text-inherit",
          "transition-colors hover:bg-current/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-current/10",
          className
        )}
      >
        <MessagesSquare aria-hidden="true" className="hidden size-4 @max-[650px]/project-bar:block" />
        {channels.length === 0 && <span className="@max-[650px]/project-bar:hidden">接入招乎</span>}
        {channels.map(({ label, connected }) => (
          <span key={label} className="inline-flex items-center gap-1.5 @max-[650px]/project-bar:hidden">
            <span
              aria-hidden="true"
              className={cn("size-2 rounded-full", connected ? "bg-status-nominal" : "bg-status-warning")}
            />
            {label}
          </span>
        ))}
        <ChevronDown
          aria-hidden="true"
          className="-ml-1 size-3.5 text-muted-foreground transition-transform group-data-[state=open]:rotate-180 @max-[650px]/project-bar:hidden"
        />
      </button>
    } />
  )
}
