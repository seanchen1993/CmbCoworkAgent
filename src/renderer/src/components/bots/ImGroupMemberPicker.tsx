import { type RefObject, useEffect, useId, useRef, useState } from "react"
import { AtSign, Check, ChevronLeft, ChevronRight, Loader2, Search } from "lucide-react"
import type { BotImClient } from "../../../../shared/bots/im-channel"
import { MAX_GROUP_MENTIONS, type BotImGroupMember, type BotImGroupMemberPage } from "../../../../shared/bots/im-mentions"
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { botErrorMessage } from "@/lib/bot-error-message"
import { ImMemberAvatar } from "./ImMemberAvatar"
import { ImMemberRoleFilter } from "./ImMemberRoleFilter"

interface Props {
  bindingId: string
  search: NonNullable<BotImClient["searchGroupMembers"]>
  selected: BotImGroupMember[]
  onChange: (members: BotImGroupMember[]) => void
  onDone: () => void
}

export function ImGroupMemberPicker({ anchor, open, disabled, onOpenChange, ...props }: Props & {
  anchor: RefObject<HTMLFormElement | null>
  open: boolean
  disabled: boolean
  onOpenChange: (open: boolean) => void
}) {
  const finished = useRef(false)
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverTrigger asChild>
        <button type="button" className="bot-icon-button" disabled={disabled}
          title="提醒招乎群成员" aria-label="提醒招乎群成员">
          <AtSign size={17} aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent data-bot-settings side="top" align="start" sideOffset={8} collisionPadding={12}
        aria-label="提醒招乎群成员"
        onCloseAutoFocus={event => {
          if (finished.current) {
            event.preventDefault()
            finished.current = false
            props.onDone()
          }
        }}
        className="flex bg-[var(--bot-elevated)] text-foreground border-foreground/10 max-h-[min(390px,var(--radix-popover-content-available-height))] w-[min(330px,calc(100vw-24px))] flex-col gap-1 overflow-hidden rounded-2xl p-2 text-sm">
        {open && <MemberList key={props.bindingId} {...props}
          onDone={() => { finished.current = true; onOpenChange(false) }} />}
      </PopoverContent>
    </Popover>
  )
}

function MemberList({ search, bindingId, selected, onChange, onDone }: Props) {
  const [query, setQuery] = useState("")
  const [role, setRole] = useState("")
  const [roles, setRoles] = useState<string[]>([])
  const [offsets, setOffsets] = useState([0])
  const offset = offsets[offsets.length - 1]
  const [showChosen, setShowChosen] = useState(false)
  const [result, setResult] = useState<BotImGroupMemberPage | null>(null)
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState(0)
  const [cursor, setCursor] = useState(-1)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const listId = useId()
  const rows = showChosen ? selected : result?.members ?? []
  const full = selected.length >= MAX_GROUP_MENTIONS

  useEffect(() => {
    let active = true
    const timer = setTimeout(async () => {
      try {
        const page = await search(bindingId, query.trim(), offset, role || undefined)
        if (active) {
          setResult(page)
          setRoles(page.availableRoles ?? [])
        }
      } catch (cause) {
        if (active) setError(botErrorMessage(cause, "无法获取群成员，请稍后重试。"))
      }
    }, query && !offset ? 220 : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [search, bindingId, query, role, offset, attempt])

  useEffect(() => {
    if (list.current) list.current.scrollTop = 0
  }, [result, showChosen])
  useEffect(() => {
    if (cursor >= 0) list.current?.children[cursor]?.scrollIntoView({ block: "nearest" })
  }, [cursor])

  function load(next: number[]) {
    setCursor(-1)
    setResult(null)
    setError("")
    setOffsets(next)
    input.current?.focus()
  }
  function toggle(member: BotImGroupMember) {
    const rest = selected.filter(m => m.memberRef !== member.memberRef)
    if (rest.length < selected.length) {
      onChange(rest)
      if (showChosen) {
        if (!rest.length) setShowChosen(false)
        setCursor(-1)
      }
    } else if (!full) onChange([...selected, member])
    input.current?.focus()
  }
  return (
    <>
      <label className="flex shrink-0 items-center gap-2 border-b px-2 pb-2 pt-1 text-muted-foreground">
        <Search size={15} aria-hidden />
        <input ref={input} className="min-w-0 flex-1 bg-transparent py-1 text-foreground outline-none"
          placeholder="搜索群成员" aria-label="搜索群成员" autoComplete="off" maxLength={64}
          role="combobox" aria-controls={listId} aria-expanded="true" aria-autocomplete="list"
          aria-activedescendant={rows[cursor] ? listId + "-" + cursor : undefined}
          value={showChosen ? "" : query}
          onChange={event => {
            const next = event.target.value
            setShowChosen(false)
            if (next === query && !offset) return
            setQuery(next)
            load([0])
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            if (event.key === "Enter") {
              event.preventDefault()
              if (rows[cursor]) toggle(rows[cursor])
              else if (rows.length === 1) toggle(rows[0])
            } else if (rows.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault()
              const step = event.key === "ArrowDown" ? 1 : -1
              setCursor(cursor < 0 ? step > 0 ? 0 : rows.length - 1 : (cursor + step + rows.length) % rows.length)
            }
          }} />
      </label>
      {!showChosen && <ImMemberRoleFilter roles={roles} value={role}
        onChange={value => { setRole(value); load([0]) }} />}
      <div role="listbox" id={listId} aria-label="招乎群成员" aria-multiselectable="true" ref={list}
        className="min-h-0 overflow-auto overscroll-contain">
        {rows.map((member, index) => {
          const checked = selected.some(m => m.memberRef === member.memberRef)
          const disabled = full && !checked
          const alias = member.nickname !== member.name && member.nickname
          const detail = [alias, ...(member.businessRoles ?? [])].filter(Boolean).join(" · ")
          return (
            <button key={member.memberRef} id={listId + "-" + index} type="button"
              role="option" aria-selected={checked} disabled={disabled} tabIndex={-1}
              title={detail ? member.name + " · " + detail : member.name} onClick={() => toggle(member)}
              data-active={cursor === index}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left hover:bg-foreground/5 disabled:opacity-45 data-[active=true]:bg-foreground/5">
              <ImMemberAvatar name={member.name} memberRef={member.memberRef} />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{member.name}</span>
                {detail && <span className="block truncate text-xs text-muted-foreground">{detail}</span>}
              </span>
              {member.role !== "member" && <span className="text-xs text-muted-foreground">
                {member.role === "owner" ? "群主" : "管理员"}
              </span>}
              {checked && <Check size={16} aria-hidden />}
            </button>
          )
        })}
      </div>
      {!showChosen && !rows.length && <div role="status" className="overflow-auto px-4 py-5 text-center text-xs text-muted-foreground">
        {error ? <>{error}<button className="ml-2 text-foreground underline" type="button"
          onClick={() => { load(offsets); setAttempt(n => n + 1) }}>重试</button></>
          : !result ? <Loader2 className="mx-auto animate-spin" aria-label="正在查询" size={16} />
            : query.trim() || role ? "没有匹配的群成员" : "暂无可选成员"}
      </div>}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t px-1 pt-2 text-xs">
        <button type="button" className="rounded-lg px-2 py-1.5 text-muted-foreground enabled:hover:bg-foreground/5"
          aria-pressed={showChosen} disabled={!selected.length}
          onClick={() => { setShowChosen(!showChosen); setCursor(-1); input.current?.focus() }}>
          {showChosen ? "返回列表" : `已选 ${selected.length}/${MAX_GROUP_MENTIONS}`}
        </button>
        {!showChosen && (!!offset || result?.hasMore) && <div className="flex items-center gap-1">
          <button type="button" aria-label="上一页" disabled={!offset} className="rounded-md p-1 enabled:hover:bg-foreground/5 disabled:opacity-30"
            onClick={() => load(offsets.slice(0, -1))}><ChevronLeft size={15}/></button>
          <span className="text-muted-foreground">{offsets.length}</span>
          <button type="button" aria-label="下一页" disabled={!result?.hasMore} className="rounded-md p-1 enabled:hover:bg-foreground/5 disabled:opacity-30"
            onClick={() => load([...offsets, offset + rows.length])}><ChevronRight size={15}/></button>
        </div>}
        <button type="button" onClick={onDone} className="rounded-full bg-foreground px-3 py-1.5 text-background">完成</button>
      </div>
    </>
  )
}
