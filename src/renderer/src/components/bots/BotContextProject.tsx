import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Check, ChevronLeft, ChevronRight, Folder, FolderSearch, Search, X } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import type { BotFeatureClient } from "../../../../shared/bots/feature"
import type { BotProjectPage } from "../../../../shared/bots/project-page"
import type { BotImConversation } from "../../../../shared/bots/im-channel"
import { BotDetailRow } from "./BotDetailsPane"
import "./bot-context-project.css"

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

const pageSize = 24

export function BotContextProject({ client, bot, conversation }: {
  client: BotClient; bot: BotDefinition; conversation?: BotImConversation
}) {
  const context = conversation && conversation.threadId !== bot.threadId ? conversation : bot.threadContext
  const linked = context?.projectIds ?? (context?.projectId ? [context.projectId] : [])
  const group = !!conversation || !!bot.threadContext?.groupScopeId
  const [edit, setEdit] = useState<{ version: number; initial: string[] }>()
  const trigger = useRef<HTMLButtonElement>(null)
  const api = client.features

  if (!api || !client.changeThreadProject) return null
  const summary = linked.length ? `已关联 ${linked.length} 个` : "未关联"
  return <>
    <BotDetailRow ref={trigger} label="关联项目" icon={<Folder size={16} />} aria-haspopup="dialog"
      trailing={<span className="bot-context-current"><span>{summary}</span><ChevronRight size={14} /></span>}
      onClick={() => setEdit({ version: bot.version, initial: [...linked] })} />
    {edit && <ProjectPicker api={api} botId={bot.id} group={group} initialIds={edit.initial}
      scopeName={conversation?.title || (group && bot.threadContext?.groupLabel) || bot.name}
      save={ids => client.changeThreadProject!(bot.id, edit.version, ids, conversation?.threadId)}
      close={() => setEdit(undefined)} restoreFocus={() => trigger.current?.focus({ preventScroll: true })} />}
  </>
}

function ProjectPicker({ api, botId, group, scopeName, initialIds, save, close, restoreFocus }: {
  api: BotFeatureClient; botId: string; group: boolean; scopeName: string; initialIds: string[]
  save(ids: string[]): Promise<unknown>; close(): void; restoreFocus(): void
}) {
  const [result, setResult] = useState<{ request: object; page: BotProjectPage }>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [selected, setSelected] = useState(() => new Set(initialIds))
  const [query, setQuery] = useState("")
  const [onlySelected, setOnlySelected] = useState(false)
  const [page, setPage] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const restoreRow = useRef<number | null>(null)

  const needle = query.trim()
  const selectedFilter = onlySelected ? selected : undefined
  const request = useMemo(() => ({
    query: needle, offset: page * pageSize, limit: pageSize, initialIds,
    ids: selectedFilter && [...selectedFilter]
  }), [needle, page, initialIds, selectedFilter])
  useEffect(() => {
    let current = true
    setLoadFailed(false)
    const load = () => {
      void api.projectPage(botId, group, request).then(page => {
        if (current) setResult({ request, page })
      }).catch(() => { if (current) setLoadFailed(true) })
    }
    const timer = needle ? setTimeout(load, 100) : undefined
    if (!timer) load()
    return () => { current = false; clearTimeout(timer) }
  }, [api, botId, group, request, needle, retry])

  const catalog = result?.request === request ? result.page : undefined
  const currentPage = catalog ? Math.floor(catalog.offset / pageSize) : page
  const lastPage = Math.max(0, Math.ceil((catalog?.matched ?? 0) / pageSize) - 1)
  const rows = (catalog?.items ?? []).map(project => ({
    ...project, available: !project.unavailable,
    detail: [project.projectCode === project.name ? "" : project.projectCode,
      project.duplicate && project.id !== project.projectCode ? project.id : ""].filter(Boolean).join(" · ")
  }))
  const removed = initialIds.some(id => !selected.has(id))
  const dirty = removed || selected.size !== initialIds.length

  useLayoutEffect(() => { list.current?.scrollTo(0, 0) }, [currentPage, query, onlySelected])

  useLayoutEffect(() => {
    if (!catalog || restoreRow.current === null) return
    const inputs = list.current?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    const target = inputs?.[Math.min(restoreRow.current, inputs.length - 1)] ?? search.current
    restoreRow.current = null
    target?.focus()
  }, [catalog])

  const changeFilter = (value: boolean) => {
    if (onlySelected === value) return
    setOnlySelected(value)
    setQuery("")
    setPage(0)
  }
  const changeQuery = (value: string) => { setQuery(value); setPage(0) }
  const saveSelection = async () => {
    setSaving(true)
    setError("")
    try { await save([...selected]); close() }
    catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败，请重试。")
      setSaving(false)
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !saving) close() }}>
    <DialogContent data-bot-settings className="bot-project-picker"
      onOpenAutoFocus={event => { event.preventDefault(); search.current?.focus() }}
      onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }}>
      <header className="bot-project-picker-head">
        <DialogTitle>关联项目</DialogTitle>
        <DialogDescription>{group ? `选择「${scopeName}」可以使用的项目。` : selected.size ?
          `为与「${scopeName}」的私聊选择项目，Bot 会按任务选用。` : `也可以在与「${scopeName}」的私聊里直接点名项目。`}</DialogDescription>
      </header>

      <div className="bot-project-picker-tools">
        <div className="bot-project-picker-search">
          <Search size={17} aria-hidden="true" />
          <input ref={search} aria-label="搜索项目" maxLength={512} placeholder="搜索项目名称或编号" value={query}
            onChange={event => changeQuery(event.target.value)} />
          {query && <button type="button" aria-label="清除搜索" onClick={() => { changeQuery(""); search.current?.focus() }}>
            <X size={14} aria-hidden="true" /></button>}
        </div>
        <div className="bot-project-picker-filters" role="group" aria-label="筛选项目">
          <button type="button" aria-pressed={!onlySelected} onClick={() => changeFilter(false)}>
            全部项目 {result && <span>{result.page.total.toLocaleString("zh-CN")}</span>}
          </button>
          <button type="button" aria-pressed={onlySelected} aria-label={`已选 ${selected.size} 个`} onClick={() => changeFilter(true)}>
            已选 <span>{selected.size.toLocaleString("zh-CN")}</span>
          </button>
          {needle && catalog && <small role="status">{catalog.matched.toLocaleString("zh-CN")} 个结果</small>}
        </div>
      </div>

      <div className="bot-project-picker-list" ref={list} role="region" aria-label="项目列表"
        style={{ height: 48 * Math.max(2, Math.min(6, result?.page.total ?? 3)) + 10 }}>
        {rows.length > 0 ? <ul>{rows.map((project, index) =>
          <li key={project.id}><label className="bot-project-picker-row" data-selected={selected.has(project.id)}>
            <span className="bot-project-picker-folder"><Folder size={17} strokeWidth={1.6} aria-hidden="true" /></span>
            <span className="bot-project-picker-name">
              <span title={project.name}>{project.name}</span>
              {project.detail && <small title={project.detail}>{project.detail}</small>}
            </span>
            {!project.available && <small className="bot-project-picker-unavailable">已不可用</small>}
            <span className="bot-project-picker-check">
              <input type="checkbox" aria-label={[project.name, project.detail].filter(Boolean).join(" ")}
                checked={selected.has(project.id)} disabled={saving} onChange={event => {
                  const checked = event.target.checked
                  if (onlySelected && !checked && event.currentTarget.matches(":focus-visible"))
                    restoreRow.current = index
                  setSelected(previous => {
                    const next = new Set(previous)
                    if (checked) next.add(project.id)
                    else next.delete(project.id)
                    return next
                  })
                }} />
              <Check size={12} strokeWidth={2.8} aria-hidden="true" />
            </span>
          </label></li>)}</ul> :
          <div className="bot-project-picker-empty" role={loadFailed ? "alert" : "status"}>
            <FolderSearch size={24} strokeWidth={1.4} aria-hidden="true" />
            {loadFailed ? <>暂时无法读取项目。<button type="button" onClick={() => setRetry(n => n + 1)}>重试</button></> :
              !catalog ? "正在读取项目…" : needle ? "没有匹配的项目" : onlySelected ? "还没有选择项目" : "暂无可关联的项目"}
            {!loadFailed && !needle && onlySelected && !selected.size && catalog &&
              <button type="button" onClick={() => changeFilter(false)}>查看全部项目</button>}
          </div>}
      </div>

      {removed && <p className="bot-project-picker-note">取消关联只影响新任务，已有任务可以继续。</p>}
      {error && <p className="bot-project-picker-note" role="alert">{error}</p>}
      <footer className="bot-project-picker-footer">
        {lastPage > 0 && <nav aria-label="项目分页">
          <button type="button" aria-label="上一页项目" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}><ChevronLeft size={15} /></button>
          <span aria-live="polite">{currentPage + 1} / {lastPage + 1}</span>
          <button type="button" aria-label="下一页项目" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}><ChevronRight size={15} /></button>
        </nav>}
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={close}>取消</Button>
        <Button type="button" size="sm" disabled={saving || !dirty || !catalog || loadFailed} onClick={saveSelection}>
          {saving ? "保存中…" : "保存"}
        </Button>
      </footer>
    </DialogContent>
  </Dialog>
}
