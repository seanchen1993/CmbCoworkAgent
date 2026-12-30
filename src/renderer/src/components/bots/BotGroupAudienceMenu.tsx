import { useState } from "react"
import { Check, ChevronDown, Send, UsersRound } from "lucide-react"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { groupPublicationOptions, noGroupPostLabel, publicationModeLabels } from "@/lib/bot-group-publication"
import type { BotChannelHint } from "@/lib/bot-message-channels"
import type { BotChannelMode, BotGroupComposerIntent, BotGroupPublicationMode, BotImConversation } from "../../../../shared/bots/im-channel"

export function BotGroupAudienceMenu({
  conversation, mode, intent, channelHint, disabled, oneOff, onChange, onToggleOnce
}: {
  conversation: BotImConversation
  mode?: BotChannelMode
  intent: BotGroupComposerIntent
  channelHint?: BotChannelHint
  disabled?: boolean
  oneOff?: boolean
  onChange(value: BotGroupPublicationMode): Promise<void>
  onToggleOnce?(): void
}) {
  const [changing, setChanging] = useState(false)
  async function select(value: BotGroupPublicationMode) {
    if (changing || disabled) return
    setChanging(true)
    try { await onChange(value) }
    finally { setChanging(false) }
  }
  const appGroup = intent === "app" && conversation.contextMode === "connect_current" ? conversation.title : undefined
  const audienceLabel = oneOff ? "本轮同步到「" + conversation.title + "」" :
    channelHint?.label ?? (intent === "sync" ? "同步到群" : noGroupPostLabel)
  const compact = oneOff ? "本轮同步" : channelHint?.compact
  const audienceText = compact ? <>
    <span className="bot-channel-wide truncate">{audienceLabel}</span>
    <span className="bot-channel-compact">{compact}</span>
  </> : <span className="truncate">{audienceLabel}</span>
  const className = channelHint ? "bot-im-audience bot-channel-reach" : "bot-im-audience"
  if (!mode) return channelHint || oneOff
    ? <span className={className} title={audienceLabel}>{audienceText}</span>
    : null
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><button className={className} type="button" aria-label="发群方式"
      title={oneOff || channelHint ? audienceLabel : appGroup ? `${publicationModeLabels[mode]} · ${appGroup}` : publicationModeLabels[mode]} disabled={disabled || changing}>
      {audienceText}<ChevronDown size={13}/>
    </button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" side="top" className="bot-im-audience-menu">
      {appGroup && <>
        <div className="px-2.5 py-1.5 text-xs text-muted-foreground">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <UsersRound size={14} aria-hidden="true" />
            <span className="max-w-56 truncate" title={appGroup}>{appGroup}</span>
          </div>
          <p className="mt-1">Bot 回复群消息时可能参考这里的讨论。</p>
        </div>
        <DropdownMenuSeparator />
      </>}
      <div className="px-2.5 py-1.5 text-xs font-semibold text-muted-foreground">哪些内容同步到招乎群？</div>
      {mode === "conversation_only" && <div className="px-2.5 py-1.5 text-xs text-muted-foreground">当前为「仅同步对话」，沿用旧设置</div>}
      {groupPublicationOptions(conversation).map(([value, hint]) => <DropdownMenuItem key={value} onSelect={() => void select(value)}>
        <span><strong>{publicationModeLabels[value]}</strong><small>{hint}</small></span>
        {value === mode && !oneOff && <Check size={15} aria-label="已选"/>}
      </DropdownMenuItem>)}
      {onToggleOnce && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={!oneOff && !conversation.connected}
            onSelect={onToggleOnce}
          >
            <Send size={15} />
            <span>{oneOff ? "取消本轮同步" : "本轮同步到群"}</span>
          </DropdownMenuItem>
        </>
      )}
    </DropdownMenuContent>
  </DropdownMenu>
}
