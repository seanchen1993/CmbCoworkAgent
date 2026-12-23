import { useMemo, useState } from "react"
import { ChevronLeft, ChevronRight, Search } from "lucide-react"
import type { prepareCandidates } from "@/lib/create-zhaohu-group"
import {
  MAX_GROUP_INVITEES,
  type ZhaohuGroupCandidate
} from "../../../../shared/bots/im-create-group"

const PAGE_SIZE = 20

type Directory = ReturnType<typeof prepareCandidates>

export function ZhaohuGroupMembers({
  directory,
  selected,
  onSelect
}: {
  directory: Directory
  selected: Set<string>
  onSelect(ids: Set<string>): void
}) {
  const [onlySelected, setOnlySelected] = useState(false)
  const [query, setQuery] = useState("")
  const [page, setPage] = useState(0)
  const { candidates, invalid } = directory
  const search = query.trim().toLowerCase()
  const matches = useMemo(
    () =>
      candidates.filter(
        (member) =>
          (!onlySelected || selected.has(member.openId)) &&
          (!search ||
            [member.name, member.employeeId, member.role].some((value) =>
              value?.toLowerCase().includes(search)
            ))
      ),
    [candidates, onlySelected, selected, search]
  )
  const pages = Math.ceil(matches.length / PAGE_SIZE)
  const current = Math.max(0, Math.min(page, pages - 1))
  const unselectedCount = matches.filter((item) => !selected.has(item.openId)).length
  const all = unselectedCount === 0
  const canSelectAll = selected.size + unselectedCount <= MAX_GROUP_INVITEES
  const toggle = (members: ZhaohuGroupCandidate[], checked: boolean) => {
    const next = new Set(selected)
    for (const member of members) {
      if (!checked) next.delete(member.openId)
      else next.add(member.openId)
    }
    onSelect(next)
  }

  return (
    <section aria-label="群成员">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-sm font-semibold">群成员</strong>
        {!!candidates.length && (
          <button
            type="button"
            className="bot-im-connect-link"
            aria-pressed={onlySelected}
            onClick={() => {
              setOnlySelected(!onlySelected)
              setPage(0)
              setQuery("")
            }}
          >
            {onlySelected ? "查看全部" : "只看已选"} · {selected.size}
          </button>
        )}
      </div>
      <p className="mt-1 text-xs leading-5 text-[var(--im-muted)]">
        你将成为群主，@CMBDevClaw Bot 会自动加入。{!candidates.length && "可在招乎里邀请其他成员。"}
      </p>
      {!!invalid.length && (
        <p role="alert" className="mt-1 break-all text-xs text-destructive">
          {invalid
            .slice(0, 3)
            .map((member) => member.name || "未命名")
            .join("、")}
          {invalid.length > 3 && "等"}共 {invalid.length} 位的姓名或 OpenID 无效，无法邀请。
        </p>
      )}
      {!!candidates.length && (
        <div className="mt-2 overflow-hidden rounded-xl border border-[var(--im-line)]">
          <div className="flex items-center gap-3 border-b border-[var(--im-line)] px-3 py-2">
            <Search size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <input
              className="min-w-0 flex-1 outline-none"
              type="search"
              placeholder="搜索姓名、工号或角色"
              aria-label="搜索群成员"
              autoComplete="off"
              value={query}
              onChange={(event) => {
                setPage(0)
                setQuery(event.target.value)
              }}
            />
            <button
              type="button"
              className="bot-im-connect-link shrink-0"
              disabled={!matches.length || (!all && !canSelectAll)}
              onClick={() => toggle(matches, !all)}
            >
              {all && matches.length ? "清空" : "全选"}
              {search ? "匹配项" : ""}
            </button>
          </div>
          <div key={current + query} className="max-h-36 overflow-y-auto overscroll-contain p-1">
            {matches.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map((member) => (
              <label
                key={member.openId}
                className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-[var(--im-soft)] has-[:disabled]:cursor-default has-[:disabled]:opacity-50"
              >
                <input
                  type="checkbox"
                  className="size-3.5 shrink-0 accent-foreground"
                  disabled={!selected.has(member.openId) && selected.size >= MAX_GROUP_INVITEES}
                  checked={selected.has(member.openId)}
                  onChange={(event) => toggle([member], event.target.checked)}
                />
                <span className="min-w-0 flex-1 truncate" title={member.name}>
                  {member.name}
                  {member.employeeId && (
                    <span className="ml-2 text-xs text-[var(--im-muted)]">{member.employeeId}</span>
                  )}
                </span>
                <span
                  className="max-w-[40%] truncate text-xs text-[var(--im-muted)]"
                  title={member.role}
                >
                  {member.role}
                </span>
              </label>
            ))}
            {!matches.length && (
              <p className="p-3 text-center text-xs text-[var(--im-muted)]" role="status">
                {onlySelected && !selected.size ? "暂未选择成员" : "没有匹配的成员"}
              </p>
            )}
          </div>
          {pages > 1 && (
            <nav className="bot-im-picker-pages" aria-label="群成员分页">
              <button
                type="button"
                aria-label="上一页成员"
                disabled={!current}
                onClick={() => setPage(current - 1)}
              >
                <ChevronLeft size={15} />
              </button>
              <span>
                {current + 1} / {pages}
              </span>
              <button
                type="button"
                aria-label="下一页成员"
                disabled={current + 1 >= pages}
                onClick={() => setPage(current + 1)}
              >
                <ChevronRight size={15} />
              </button>
            </nav>
          )}
        </div>
      )}
      {(selected.size >= MAX_GROUP_INVITEES || !canSelectAll) && (
        <p role="status" className="mt-1 text-xs text-[var(--im-muted)]">
          本次最多可邀请 {MAX_GROUP_INVITEES} 位成员。
        </p>
      )}
    </section>
  )
}
