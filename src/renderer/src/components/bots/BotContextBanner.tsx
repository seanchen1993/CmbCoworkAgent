import { useState } from "react"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import "./bot-context-banner.css"

export function BotContextBanner({ client, bot }: { client: BotClient; bot: BotDefinition }) {
  const context = bot.threadContext
  const [separating, setSeparating] = useState(false)
  const [error, setError] = useState("")
  if (context?.mode !== "reuse_bot_thread" && context?.mode !== "connect_current") return null
  return (
    <div className="bot-context-banner">
      <span>{context.mode === "connect_current" ? `当前对话已接到「${context.groupLabel}」` : `主对话与「${context.groupLabel}」共享`}{context.connected ? "" : " · 群连接已断开"}</span>
      {context.groupScopeId && client.im?.separateShared && (
        <button className="bot-im-connect-link" disabled={separating} onClick={async () => {
          setSeparating(true)
          setError("")
          try { await client.im!.separateShared!(bot.id, context.groupScopeId!) }
          catch (cause) { setError(cause instanceof Error ? cause.message : "请稍后重试。") }
          finally { setSeparating(false) }
        }}>切换为独立群聊</button>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  )
}
