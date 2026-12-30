import type { CSSProperties } from "react"
import { BOT_AVATAR_SHAPES, type BotAvatarShape } from "../../../../shared/bots/contracts"
import { BOT_COLORS } from "../../../../shared/bots/appearance"
import { BotAvatar } from "./BotAvatar"
import { avatarSeed } from "./animation/grok-avatar-adapter"

export function BotMarketCover({
  templateKey,
  color,
  shape
}: {
  templateKey: string
  color?: string
  shape?: BotAvatarShape
}) {
  const seed = avatarSeed(templateKey)
  const ink = color ?? BOT_COLORS[seed % BOT_COLORS.length][0]
  return (
    <div
      className="bot-market-cover"
      aria-hidden="true"
      style={{ "--bot-ink": ink } as CSSProperties}
    >
      <BotAvatar
        color={ink}
        shape={shape ?? BOT_AVATAR_SHAPES[seed % BOT_AVATAR_SHAPES.length]}
        size={60}
        animated={false}
      />
    </div>
  )
}
