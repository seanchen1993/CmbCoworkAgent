import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react"
import { ChevronLeft, ChevronRight, Loader2, Search, X } from "lucide-react"
import {
  DIRECTORY_KEY_LIMIT, DIRECTORY_PAGE_SIZE, validDirectoryKey,
  type DirectoryPage, type UserDirectory
} from "../../../../shared/user-directory"
import "./user-picker.css"

export interface UserOption {
  openId: string
  name: string
  employeeId?: string
  ystId?: string
  orgName?: string
  pathName?: string
  role?: string
  directoryScope?: string
}

interface Props {
  value: readonly UserOption[]
  onChange(users: UserOption[]): void
  candidates?: readonly UserOption[]
  excludeOpenIds?: readonly string[]
  excludeSelf?: boolean
  excludeRobot?: boolean
  multiple?: boolean
  clearOnSelect?: boolean
  selectedAction?(user: UserOption): ReactNode
  max?: number
  label?: string
  hint?: string
  disabled?: boolean
  search?: UserDirectory["search"]
}

type Lookup = { key: string; search: UserDirectory["search"]; attempt: number }
type Result = { lookup: Lookup; page?: DirectoryPage; error?: string }
const none: never[] = []

function useDirectory(key: string, search: Props["search"]) {
  const [result, setResult] = useState<Result>()
  const [attempt, setAttempt] = useState(0)
  // An IPC request already sent still occupies a gateway worker. While it completes,
  // keep only the latest debounced lookup, independently for each picker instance.
  const running = useRef(false)
  const queued = useRef<(() => Promise<void>) | undefined>(undefined)
  // Re-entering the same keyword or retrying must not resurrect an older response.
  const lookup = useMemo(() => key && search ? { key, search, attempt } : undefined, [key, search, attempt])
  useEffect(() => {
    if (!lookup) return
    let current = true
    const run = async () => {
      running.current = true
      try {
        const page = await lookup.search(lookup.key)
        if (current) setResult({ lookup, page })
      } catch (err) {
        if (!current) return
        const message = err instanceof Error
          ? err.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "") : ""
        setResult({ lookup, error: message || "通讯录查询失败，请重试。" })
      } finally {
        running.current = false
        const next = queued.current
        queued.current = undefined
        void next?.()
      }
    }
    const timer = setTimeout(() => {
      if (running.current) queued.current = run
      else void run()
    }, 300)
    return () => {
      current = false
      clearTimeout(timer)
      queued.current = undefined
    }
  }, [lookup])
  return {
    result: result?.lookup === lookup ? result : undefined,
    retry: () => setAttempt(n => n + 1)
  }
}

/** Controlled picker. Only confirmed options survive changes to the remote search. */
export function UserPicker({
  value, onChange, candidates = none, excludeOpenIds = none, excludeSelf, excludeRobot,
  multiple = true, clearOnSelect, selectedAction, max = Infinity, label = "成员", hint, disabled,
  search = typeof window === "undefined" ? undefined : window.api?.userDirectory?.search
}: Props) {
  const id = useId()
  const field = useRef<HTMLInputElement>(null)
  const picked = useRef<HTMLDivElement>(null)
  const lastPicked = value.at(-1)?.openId
  useEffect(() => {
    if (picked.current) picked.current.scrollTop = picked.current.scrollHeight
  }, [lastPicked])
  const [query, setQuery] = useState("")
  const [composing, setComposing] = useState(false)
  const [onlySelected, setOnlySelected] = useState(false)
  const [page, setPage] = useState(0)
  const [highlight, setHighlight] = useState(-1)
  const key = query.trim()
  const remote = !onlySelected && !composing && validDirectoryKey(key) ? key : ""
  const { result, retry } = useDirectory(remote, search)
  const pending = !!remote && !!search && !result
  const selected = useMemo(() => new Set(value.map(user => user.openId)), [value])
  const matches = useMemo(() => {
    const found = new Map<string, UserOption>()
    const excluded = new Set(excludeOpenIds)
    const lower = key.toLowerCase()
    for (const item of onlySelected ? value : candidates) {
      if (!item.openId || (!onlySelected && excluded.has(item.openId))) continue
      if (!lower || [item.name, item.employeeId, item.ystId, item.role, item.orgName, item.pathName]
          .some(part => part?.toLowerCase().includes(lower))) found.set(item.openId, item)
    }
    if (result?.page) {
      for (const user of result.page.users) {
        const { openId, userName, isSelf, isRobot, ...details } = user
        if ((excludeSelf && isSelf) || (excludeRobot && isRobot) || excluded.has(openId)) {
          found.delete(openId)
          continue
        }
        const existing = found.get(openId)
        found.set(openId, { ...details, ...existing, name: userName, openId, directoryScope: result.page.scope })
      }
    }
    return [...found.values()]
  }, [key, onlySelected, value, candidates, result, excludeOpenIds, excludeSelf, excludeRobot])
  const pages = Math.ceil(matches.length / DIRECTORY_PAGE_SIZE)
  const current = Math.max(0, Math.min(page, pages - 1))
  const rows = matches.slice(current * DIRECTORY_PAGE_SIZE, (current + 1) * DIRECTORY_PAGE_SIZE)
  const count = matches.filter(user => !selected.has(user.openId)).length
  const atLimit = multiple && value.length >= max
  const canToggle = (user: UserOption) => selected.has(user.openId) || !atLimit
  const toggle = (items: UserOption[], checked: boolean) => {
    if (disabled) return
    const next = new Map(value.map(user => [user.openId, user]))
    if (!multiple) next.clear()
    for (const user of items) {
      if (!checked) next.delete(user.openId)
      else if (next.size < max && (!selectedAction || !next.has(user.openId))) next.set(user.openId, user)
    }
    onChange([...next.values()])
    setHighlight(-1)
  }
  const changeQuery = (text: string) => {
    setQuery(text)
    setHighlight(-1)
    setPage(0)
  }
  const clear = () => { changeQuery(""); field.current?.focus() }
  const choose = (user: UserOption) => {
    const adding = !selected.has(user.openId)
    if (disabled || !canToggle(user)) return
    toggle([user], adding)
    if (clearOnSelect && adding && multiple && !onlySelected) clear()
  }
  const offline = remote && !search
  const error = result?.error || (offline ? "当前版本仅支持从已有候选人中选择。" : "")
  const showList = !!(key || candidates.length || onlySelected)
  const short = !onlySelected && key && !composing && !validDirectoryKey(key)
  const rowId = (index: number) => id + "-row-" + index

  return (
    <section className="directory-picker" aria-label={label}>
      <div className="directory-heading">
        <strong>{label}</strong>
        {(candidates.length > 0 || value.length > 0 || onlySelected) && multiple && (
          <button type="button" disabled={disabled} aria-pressed={onlySelected}
            onClick={() => { setOnlySelected(!onlySelected); clear() }}>
            {onlySelected ? "查看全部" : "只看已选"} · {value.length}
          </button>
        )}
      </div>
      {hint && <p className="directory-hint">{hint}</p>}
      <div className="directory-field">
        <div className="directory-search">
          {pending ? <Loader2 size={15} className="animate-spin" aria-label="正在查询通讯录" /> :
            <Search size={15} aria-hidden="true" />}
          <input ref={field} aria-label={"搜索" + label} type="search" autoComplete="off"
            maxLength={DIRECTORY_KEY_LIMIT} disabled={disabled} data-composing={composing || undefined}
            placeholder={onlySelected ? "搜索已选人员" : "搜索姓名、员工号或一号通"}
            value={query} onChange={event => changeQuery(event.target.value)}
            role="combobox" aria-expanded={showList} aria-controls={id}
            aria-activedescendant={rows[highlight] ? rowId(highlight) : undefined}
            onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || composing || event.nativeEvent.keyCode === 229) return
              if (event.key === "Escape" && query) {
                event.preventDefault()
                event.stopPropagation()
                clear()
              } else if (rows.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                event.preventDefault()
                const index = event.key === "ArrowDown" ? (highlight + 1) % rows.length
                  : highlight <= 0 ? rows.length - 1 : highlight - 1
                setHighlight(index)
                document.getElementById(rowId(index))?.scrollIntoView({ block: "nearest" })
              } else if (event.key === "Enter") {
                event.preventDefault()
                const user = rows[highlight]
                if (user) choose(user)
              }
            }} />
          {query && <button type="button" aria-label="清空搜索" onClick={clear} disabled={disabled}><X size={14} /></button>}
          {multiple && !!matches.length && !pending && !result?.page?.hasMore && (onlySelected || !!candidates.length) && (
            <button type="button" disabled={disabled || value.length + count > max}
              onClick={() => toggle(matches, !!count)}>
              {count ? "全选" : "清空"}{key ? "匹配项" : ""}
            </button>
          )}
        </div>
        <div id={id} role="listbox" aria-label={label} aria-multiselectable={multiple} hidden={!showList}>
          <div className="directory-list" key={current + ":" + query + ":" + onlySelected}>
            {rows.map((user, i) => {
              const path = user.pathName?.split("/").filter(Boolean).slice(-2).join(" / ") || user.orgName
              const checked = selected.has(user.openId)
              const option = (
                <button key={user.openId} id={rowId(i)} type="button" role="option"
                  aria-selected={checked} data-highlight={highlight === i || undefined}
                  disabled={disabled || !canToggle(user)} onClick={() => choose(user)}>
                  <span className="directory-choice" data-radio={!multiple || undefined} aria-hidden="true" />
                  <span className="directory-info" title={[user.name, user.employeeId, user.pathName].filter(Boolean).join(" · ")}>
                    <span className="directory-name"><span>{user.name}</span>
                      <small>{user.employeeId || user.ystId}</small></span>
                    {path && <small>{path}</small>}
                  </span>
                  {user.role && <small className="directory-role" title={user.role}>{user.role}</small>}
                </button>
              )
              return onlySelected && selectedAction ? (
                <div key={user.openId} className="directory-selected-row">{option}{selectedAction(user)}</div>
              ) : option
            })}
          </div>
        </div>
        {error ? (
          <div className="directory-feedback" role="alert">
            <span>{error}</span>
            {!offline && <button type="button" onClick={retry} disabled={disabled}>重试</button>}
          </div>
        ) : showList && !pending && !composing && (short || !matches.length || result?.page?.hasMore) && (
          <div className="directory-feedback" role="status">
            {short ? "输入至少 2 个字或数字以搜索通讯录" : result?.page?.hasMore
              ? `通讯录仅显示前 ${DIRECTORY_PAGE_SIZE} 人，请补充姓名或工号缩小范围。`
              : onlySelected && !value.length ? "暂未选择成员" : "没有匹配的可选人员"}
          </div>
        )}
        {pages > 1 && (
          <nav className="directory-pages" aria-label={label + "分页"}>
            <button type="button" aria-label="上一页成员" disabled={disabled || !current}
              onClick={() => { setPage(current - 1); setHighlight(-1) }}><ChevronLeft size={15} /></button>
            <span>{current + 1} / {pages}</span>
            <button type="button" aria-label="下一页成员" disabled={disabled || current + 1 >= pages}
              onClick={() => { setPage(current + 1); setHighlight(-1) }}><ChevronRight size={15} /></button>
          </nav>
        )}
      </div>
      {!onlySelected && value.length > 0 && selectedAction && (
        <div ref={picked} className="directory-selected" role="group" aria-label="已选成员">
          {value.map(user => (
            <div className="directory-selected-row" key={user.openId}>
              <span className="directory-info" title={[user.name, user.employeeId, user.pathName].filter(Boolean).join(" · ")}>
                <span className="directory-name">
                  <span>{user.name}</span>
                  <small>{user.employeeId || user.ystId || user.orgName}</small>
                </span>
              </span>
              {selectedAction(user)}
              <button className="directory-remove" type="button" disabled={disabled}
                aria-label={"移除 " + user.name + (user.employeeId ? " " + user.employeeId : "")}
                onClick={() => toggle([user], false)}><X size={14} /></button>
            </div>
          ))}
        </div>
      )}
      {!onlySelected && value.length > 0 && !selectedAction && (
        <div className="directory-picked">
          {value.slice(0, 4).map(user => <button type="button" key={user.openId}
            title={[user.name, user.employeeId, user.pathName].filter(Boolean).join(" · ")}
            disabled={disabled} aria-label={"移除 " + user.name + (user.employeeId ? " " + user.employeeId : "")}
            onClick={() => toggle([user], false)}>
            <span>{user.name}{value.some(other => other !== user && other.name === user.name)
              ? " " + (user.employeeId || user.ystId || user.orgName || "") : ""}</span><X size={12} />
          </button>)}
          {value.length > 4 && <button type="button" disabled={disabled}
            onClick={() => { setOnlySelected(true); clear() }}>+{value.length - 4}</button>}
        </div>
      )}
      {atLimit && <p role="status" className="directory-hint">最多可选 {max} 人，请移除后再添加。</p>}
    </section>
  )
}
