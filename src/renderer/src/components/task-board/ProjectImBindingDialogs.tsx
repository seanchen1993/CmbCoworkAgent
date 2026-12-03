import { useState } from "react"
import { useAppStore } from "@/lib/store"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import type { BotProjectConfig } from "../../../../shared/bots/work"
import { BotImChannelDialog, type SpaceImDialogTarget } from "../bots/BotImChannelDialog"
import { useBots } from "../bots/use-bots"

export type CreateProjectImOptions = { dm: boolean; group: boolean }
export const EMPTY_PROJECT_IM_OPTIONS: CreateProjectImOptions = { dm: false, group: false }
type BindingKind = "dm" | "group"

export interface ProjectImBindingFlow {
  config: BotProjectConfig
  projectName: string
  kinds: readonly BindingKind[]
}

export async function prepareCreatedProjectIm(
  client: BotClient, config: BotProjectConfig, projectName: string, options: CreateProjectImOptions
): Promise<ProjectImBindingFlow> {
  const kinds: BindingKind[] = []
  if (options.dm && client.projectConfig) {
    const snapshot = await client.snapshot()
    if (snapshot.personalIm?.some(item => item.botId === config.defaultBotId))
      await client.projectConfig.setSpaceImDmSync(config.projectId, true)
    else kinds.push("dm")
  }
  if (options.group) kinds.push("group")
  return { config, projectName, kinds }
}

export function ProjectImBindingDialog({ client, bot, target, onClose }: {
  client: BotClient
  bot: BotDefinition
  target: SpaceImDialogTarget
  onClose(): void
}) {
  if (!client.im) return null
  return <BotImChannelDialog client={client} bot={bot} spaceProject={target} onClose={onClose}
    onOpenWork={() => {}} onOpenSettings={() => useAppStore.getState().setShowCustomizeView(true, "robot")} />
}

export function CreatedProjectImDialogs({ client, flow, onClose }: {
  client: BotClient
  flow: ProjectImBindingFlow
  onClose(): void
}) {
  const { snapshot } = useBots(client)
  const [index, setIndex] = useState(0)
  const bot = snapshot?.bots.find(item => item.id === flow.config.defaultBotId)
  const kind = flow.kinds[index]
  if (!bot || !kind || !client.im || !client.projectConfig) return null
  const advance = () => {
    if (index + 1 < flow.kinds.length) setIndex(index + 1)
    else onClose()
  }
  return <ProjectImBindingDialog key={kind} client={client} bot={bot} onClose={advance}
    target={{ projectId: flow.config.projectId, projectName: flow.projectName, spaceId: flow.config.spaceId,
      initialKind: kind, onBound: async () => {
        if (kind === "dm") await client.projectConfig!.setSpaceImDmSync(flow.config.projectId, true)
        advance()
      } }} />
}
