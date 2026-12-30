import type { BotDefinition } from "../../../../shared/bots/contracts"
import "./bot-context-banner.css"

export function BotContextBanner({ bot, sync = false }: { bot: BotDefinition; sync?: boolean }) {
  const context = bot.threadContext
  if (context?.mode === "connect_current" && !sync) return null
  if (context?.mode !== "connect_current" && context?.mode !== "reuse_bot_thread") return null
  return (
    <div className="bot-context-banner">
      {context.mode === "connect_current" ? `当前交流同步到「${context.groupLabel}」` : `主对话与「${context.groupLabel}」共享`}
    </div>
  )
}
