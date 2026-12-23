import { useEffect, useId, useRef, useState } from "react"
import { Bot, Check, ChevronDown, Plus, Search } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { BoardBotProfile } from "../../../../shared/bots/work"
import { BotAvatar } from "../bots/BotAvatar"

const PAGE_SIZE = 24

export function AssigneeName({ bot }: { bot: BoardBotProfile }) {
  return (
    <>
      <BotAvatar color={bot.color} shape={bot.shape} size={20} animated={false} className="shrink-0" />
      <span className="truncate" title={bot.name}>{bot.name}</span>
    </>
  )
}

export function TaskAssigneePicker({ bots, selected, disabled, onSelect, onCreate }: {
  bots: BoardBotProfile[]
  selected?: BoardBotProfile
  disabled: boolean
  onSelect(botId: string): void
  onCreate?(name: string): void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(0)
  const [limit, setLimit] = useState(PAGE_SIZE)
  const listId = useId()
  const list = useRef<HTMLDivElement>(null)
  const name = query.trim()
  const needle = name.toLocaleLowerCase()
  const matches = needle ? bots.filter(bot => bot.name.toLocaleLowerCase().includes(needle))
    : selected ? [selected, ...bots.filter(bot => bot.id !== selected.id)] : bots
  const index = Math.min(active, matches.length - 1)
  const pick = (bot?: BoardBotProfile) => {
    setOpen(false)
    if (bot) onSelect(bot.id)
    else onCreate?.(name)
  }
  useEffect(() => {
    if (open) list.current?.children[index]?.scrollIntoView({ block: "nearest" })
  }, [open, index, query])

  const trigger = "inline-flex h-9 min-w-0 max-w-[60%] items-center gap-2 rounded-full bg-[var(--bot-hover)]/70 px-3 text-[13px] font-medium transition-colors hover:bg-[var(--bot-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground/40 disabled:opacity-50"
  if (!bots.length && onCreate) return (
    <button type="button" className={trigger} onClick={() => onCreate("")} disabled={disabled}>
      <Plus size={16} aria-hidden="true" />新建 Bot
    </button>
  )
  return (
    <Popover open={open} onOpenChange={next => {
      setOpen(next)
      if (next) {
        setQuery("")
        setLimit(PAGE_SIZE)
        setActive(0)
      }
    }}>
      <PopoverTrigger asChild>
        <button type="button" className={trigger} disabled={disabled}
          aria-label={selected ? "负责 Bot，" + selected.name : "选择负责 Bot"}>
          {selected ? <AssigneeName bot={selected} /> : <><Bot size={17} aria-hidden="true" />选择负责 Bot</>}
          <ChevronDown size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent data-bot-settings align="start" sideOffset={7} collisionPadding={12}
        aria-label="选择负责 Bot"
        className="flex max-h-[var(--radix-popover-content-available-height)] w-72 max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-2xl bg-background p-1.5 text-sm shadow-lg">
        <label className="mx-1.5 flex h-9 shrink-0 items-center gap-2 border-b border-border px-1">
          <Search size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
          <input role="combobox" aria-label="搜索 Bot" aria-expanded={open} aria-controls={listId}
            aria-autocomplete="list" aria-activedescendant={index >= 0 ? listId + "-" + index : undefined}
            className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
            autoComplete="off" placeholder={onCreate ? "搜索 Bot，或输入新名字" : "搜索 Bot"} maxLength={80} value={query}
            onChange={event => { setQuery(event.target.value); setActive(0); setLimit(PAGE_SIZE) }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault()
                if (matches.length) setActive((index + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length)
              } else if (event.key === "Enter") {
                event.preventDefault()
                pick(matches[index])
              }
            }} />
        </label>
        {/* Fit whole 40px rows beneath the dialog. The search and create actions stay visible. */}
        <div id={listId} role="listbox" aria-label="可选 Bot" ref={list}
          className="my-1 max-h-[clamp(5rem,round(down,50dvh_-_14rem,2.5rem),12.5rem)] overflow-y-auto overscroll-contain"
          onScroll={event => {
            const el = event.currentTarget
            if (limit < matches.length && el.scrollTop + el.clientHeight >= el.scrollHeight - 40)
              setLimit(limit + PAGE_SIZE)
          }}>
          {matches.slice(0, Math.max(limit, index + 1)).map((bot, i) => (
            <button key={bot.id} id={listId + "-" + i} type="button" role="option" tabIndex={-1}
              aria-selected={selected?.id === bot.id} data-active={index === i || undefined}
              className="flex h-10 w-full items-center gap-2.5 rounded-xl px-2.5 text-left data-[active]:bg-background-interactive"
              onPointerMove={() => setActive(i)} onClick={() => pick(bot)}>
              <AssigneeName bot={bot} />
              {selected?.id === bot.id && <Check size={15} className="ml-auto shrink-0" aria-hidden="true" />}
            </button>
          ))}
          {!matches.length && <p role="status" className="py-5 text-center text-xs text-muted-foreground">没有匹配的 Bot</p>}
        </div>
        {onCreate && <div className="shrink-0 border-t pt-1">
          <button type="button" onClick={() => pick()} title={name ? "新建 Bot「" + name + "」" : undefined}
            className="flex h-9 w-full items-center gap-2.5 rounded-xl px-2.5 text-left font-medium hover:bg-background-interactive focus-visible:bg-background-interactive">
            <Plus size={18} className="shrink-0" aria-hidden="true" />
            <span className="shrink-0">新建 Bot</span>
            {name && <span className="truncate text-muted-foreground">「{name}」</span>}
          </button>
        </div>}
      </PopoverContent>
    </Popover>
  )
}
