import { useCallback, useEffect, useState } from "react"
import { ChevronRight, Loader2, Search, X } from "lucide-react"
import { List, type RowComponentProps } from "react-window"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotImGroupMember } from "../../../../shared/bots/im-mentions"
import { botErrorMessage } from "@/lib/bot-error-message"
import { ImMemberAvatar } from "./ImMemberAvatar"
import { ImMemberRoleEditor } from "./ImMemberRoleEditor"
import { ImMemberRoleFilter } from "./ImMemberRoleFilter"

interface Props {
  client: BotClient
  bindingId: string
  bindingVersion: number
}

interface RowProps extends Props {
  members: BotImGroupMember[]
  roles: string[]
  saved(memberRef: string, roles: string[], availableRoles?: string[]): void
}

function MemberRow({ ariaAttributes, style, index, members, roles, saved, ...props }: RowComponentProps<RowProps>) {
  const { name, memberRef, nickname, role, businessRoles = [] } = members[index]
  const alias = nickname && nickname !== name ? nickname : ""
  const editable = !!props.client.im?.setMemberRoles
  const content = <>
    <ImMemberAvatar name={name} memberRef={memberRef} size={32} />
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-1.5">
        <span className="truncate text-sm font-medium">{name}</span>
        {role !== "member" && <span className="shrink-0 text-xs text-muted-foreground">{role === "owner" ? "群主" : "管理员"}</span>}
      </span>
      {alias && <span className="block truncate text-xs text-muted-foreground">{alias}</span>}
    </span>
    {businessRoles.length
      ? <span className="flex max-w-[42%] items-center gap-1 text-xs">
          {businessRoles.slice(0, 2).map(item => <span key={item}
            className="truncate rounded-md bg-foreground/5 px-2 py-1 text-foreground/80">{item}</span>)}
          {businessRoles.length > 2 && <span className="shrink-0 text-muted-foreground">+{businessRoles.length - 2}</span>}
        </span>
      : editable && <span className="text-xs text-muted-foreground">添加角色</span>}
    {editable && <ChevronRight className="shrink-0 text-muted-foreground/75" size={14} aria-hidden />}
  </>
  const title = [name, alias, ...businessRoles].filter(Boolean).join(" · ")
  const row = "flex h-full w-full items-center gap-2 rounded-lg px-2 text-left"
  return <div {...ariaAttributes} style={style}>
    {editable
      ? <ImMemberRoleEditor {...props} key={memberRef} memberRef={memberRef} name={name}
          businessRoles={businessRoles} availableRoles={roles} onSaved={(next, available) => saved(memberRef, next, available)}>
          <button type="button" title={title} aria-label={title + "，编辑角色"}
            className={row + " hover:bg-foreground/[0.04] focus-visible:outline-offset-[-2px] data-[state=open]:bg-foreground/[0.04]"}>
            {content}
          </button>
        </ImMemberRoleEditor>
      : <div title={title} className={row}>{content}</div>}
  </div>
}

export function BotImGroupMembers(props: Props) {
  const [query, setQuery] = useState("")
  const [role, setRole] = useState("")
  const [roles, setRoles] = useState<string[]>([])
  const updateRoles = useCallback((available: string[]) => {
    setRoles(available)
    setRole(selected => available.includes(selected) ? selected : "")
  }, [])
  const keyword = query.trim()
  return <div className="flex h-[clamp(235px,calc(100dvh-226px),460px)] flex-col gap-2">
    <div className="flex shrink-0 items-center gap-2 rounded-lg border border-foreground/10 px-3 text-muted-foreground focus-within:border-foreground/40">
      <Search size={15} aria-hidden />
      <input type="text" data-member-search maxLength={64} value={query} onChange={event => setQuery(event.target.value)}
        placeholder="搜索姓名或群昵称" aria-label="搜索姓名或群昵称" autoComplete="off"
        className="min-w-0 flex-1 bg-transparent py-2 text-foreground outline-none"
        onKeyDown={event => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing) setQuery("")
        }} />
      {query && <button type="button" aria-label="清空搜索" onClick={() => setQuery("")}><X size={14} /></button>}
    </div>
    <ImMemberRoleFilter roles={roles} value={role} onChange={setRole} />
    <Directory key={JSON.stringify([keyword, role])} {...props} keyword={keyword} role={role} roles={roles} onRoles={updateRoles} />
    <p className="shrink-0 border-t pt-3 text-xs text-muted-foreground">
      {props.client.im?.setMemberRoles ? "业务角色仅在本机的当前群聊生效。" : "更新 App 后可在本群标记业务角色。"}
    </p>
  </div>
}

function Directory({ client, bindingId, bindingVersion, keyword, role, roles, onRoles }: Props & {
  keyword: string
  role: string
  roles: string[]
  onRoles(roles: string[]): void
}) {
  const search = client.im!.searchGroupMembers!
  const [members, setMembers] = useState<BotImGroupMember[]>([])
  const [request, setRequest] = useState({ offset: 0 })
  const [next, setNext] = useState<number>()
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const { offset } = request
    let active = true
    const timer = setTimeout(async () => {
      try {
        const page = await search(bindingId, keyword, offset, role || undefined)
        if (!active) return
        onRoles(page.availableRoles ?? [])
        setMembers(previous => [...new Map([...previous, ...page.members].map(item => [item.memberRef, item])).values()])
        setNext(page.hasMore && page.members.length ? offset + page.members.length : undefined)
      } catch (cause) {
        if (active) setError(botErrorMessage(cause, "无法获取群成员，请稍后重试。"))
      } finally {
        if (active) setLoading(false)
      }
    }, keyword && !offset ? 220 : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [bindingId, search, keyword, role, onRoles, request])

  const load = (offset: number) => {
    setError("")
    setLoading(true)
    setRequest({ offset })
  }
  const saved = (ref: string, values: string[], available?: string[]) => {
    if (available) onRoles(available)
    const removed = !!role && !values.includes(role)
    setMembers(rows => rows.flatMap(member => member.memberRef !== ref ? [member]
      : removed ? [] : [{ ...member, businessRoles: values }]))
    // A pending page predates the edit. Replace it at the corrected offset.
    // Older hosts need a page refresh to supply the binding-wide filters.
    if (loading || error) load(Math.max(0, request.offset - (removed ? 1 : 0)))
    else if (!available) load(request.offset)
    else if (removed && next !== undefined) {
      if (members.length === 1) load(0)
      else setNext(next - 1)
    }
  }
  return <>
    {members.length > 0 && <List className="min-h-0 flex-1 overscroll-contain" aria-label="招乎群成员"
      rowCount={members.length} rowHeight={56} rowComponent={MemberRow}
      rowProps={{ members, roles, client, bindingId, bindingVersion, saved }}
      onRowsRendered={({ stopIndex }) => {
        if (next && !error && !loading && stopIndex >= members.length - 3) load(next)
      }} />}
    {(error || loading || !members.length) && <div role="status" className={
      "flex items-center justify-center gap-2 py-1 text-xs text-muted-foreground " + (members.length ? "" : "flex-1")
    }>
      {error ? <>{error}<button type="button" className="shrink-0 underline"
        onClick={() => load(request.offset)}>重试</button></>
        : loading ? <Loader2 size={16} className="animate-spin" aria-label="正在查询群成员" />
          : keyword || role ? "没有匹配的群成员" : "暂未获取到群成员"}
    </div>}
  </>
}
