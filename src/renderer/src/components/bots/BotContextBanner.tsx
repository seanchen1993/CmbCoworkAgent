import type { BotDefinition } from "../../../../shared/bots/contracts"
import "./bot-context-banner.css"

export function BotContextBanner({ bot }: { bot: BotDefinition }) {
  const context = bot.threadContext
  if (context?.mode !== "reuse_bot_thread" && context?.mode !== "connect_current") return null
  return (
    <div className="bot-context-banner">
      {context.mode === "connect_current" ? `当前消息会发到「${context.groupLabel}」` : `主对话与「${context.groupLabel}」共享`}
    </div>
  )
}
