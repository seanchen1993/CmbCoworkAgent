import { useAppStore } from "@/lib/store"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import { BotImChannelDialog, type SpaceImDialogTarget } from "./BotImChannelDialog"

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
