import type { BotDefinition } from "../../../../shared/bots/contracts"
import "./bot-context-banner.css"

export function BotContextBanner({ bot, sync = false }: { bot: BotDefinition; sync?: boolean }) {
  const context = bot.threadContext
  if (context?.mode !== "reuse_bot_thread" && context?.mode !== "connect_current") return null
  return (
    <div className="bot-context-banner">
      {context.mode === "connect_current" ? (sync ? `当前交流同步到「${context.groupLabel}」` : `在 App 中和「${bot.name}」讨论。Bot 回答「${context.groupLabel}」时仍可能参考这段对话。`) : `主对话与「${context.groupLabel}」共享`}
    </div>
  )
}
