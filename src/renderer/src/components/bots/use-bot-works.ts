import { useCallback, useEffect, useRef, useState } from "react"
import { BotError, type BotClient } from "../../../../shared/bots/contracts"
import type { BotWorkItem, BotWorkSummary } from "../../../../shared/bots/work"
import { botErrorMessage } from "@/lib/bot-error-message"

function isMissingSelectedWork(cause: unknown): boolean {
  if (cause instanceof BotError) return cause.code === "NOT_FOUND"
  // Electron preserves the message but drops the BotError code.
  return cause instanceof Error &&
    cause.message === "Error invoking remote method 'bots:work:get': BotError: 工作不属于当前 Bot"
}

/** Scoped invalidation; one request chain per mounted directory, never transcript polling. */
export function useBotWorks(
  client: BotClient,
  botId: string | undefined,
  selectedId: string | null,
  revision: number,
  audience = "desktop",
  previewId?: string,
  workAudience = audience === "desktop" ? audience : `im:${audience}`,
  source: "directory" | "activity" = "directory",
  projectMainThreadId?: string
) {
  const [items, setItems] = useState<BotWorkSummary[]>([])
  const [priority, setPriority] = useState<BotWorkSummary[]>([])
  const displayed = useRef(items)
  displayed.current = items
  const [selected, setSelected] = useState<BotWorkItem | null>(null)
  const [preview, setPreview] = useState<BotWorkItem | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  // The App main conversation can share a group's tasks. Keep the read endpoint
  // (audience) distinct from the ownership key carried by task change events.
  const scope = JSON.stringify([client.hostId, botId, audience, workAudience, query, projectMainThreadId])
  const [loadedScope, setLoadedScope] = useState("")
  const pending = useRef<Promise<void> | null>(null),
    dirty = useRef(false),
    mounted = useRef(true)
  // null means explicit full refresh. Scoped events only read the changed loaded IDs.
  const changedIds = useRef<Set<string> | null>(null),
    removed = useRef(new Set<string>())
  const scopedEvents = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const generation = useRef(0),
    loadedPages = useRef(1)
  const context = { botId, selectedId, audience, ...(projectMainThreadId ? { projectMainThreadId } : {}) }
  const current = useRef(context)
  current.current = context
  const inScope = useCallback((work: BotWorkSummary) => projectMainThreadId
    ? work.botId === botId && work.parentThreadId === projectMainThreadId &&
      !!work.spaceId && `space:${work.spaceId}` === workAudience
    : !work.spaceId, [botId, projectMainThreadId, workAudience])
  const listPage = useCallback((id: string, cursor?: string) => {
    if (source === "activity") return client.works!.activityPage!(id, audience === "desktop" ? undefined : audience, cursor,
      ...(projectMainThreadId ? [projectMainThreadId] : []))
    if (projectMainThreadId) return client.works!.list(id, cursor, query, projectMainThreadId)
    if (audience === "desktop") return client.works!.list(id, cursor, query)
    if (!client.im?.conversationWorks) throw new BotError("UNSUPPORTED_HOST", "当前主机不支持查看招乎群任务")
    return client.im.conversationWorks(id, audience, cursor, query)
  }, [client, audience, query, source, projectMainThreadId])
  const load = useCallback(
    async (changed: Set<string> | null) => {
      const token = ++generation.current
      if (!botId || !client.works) {
        setItems([])
        setSelected(null)
        setCursor(null)
        return
      }
      setLoading(true)
      try {
        const readDetail =
          !!selectedId && !removed.current.has(selectedId) && (!changed || changed.has(selectedId))
        const readPreview = previewId && !removed.current.has(previewId) && (!changed || changed.has(previewId))
        const project = projectMainThreadId ? [projectMainThreadId] : []
        const [page, detail, previewDetail] = await Promise.all([
          listPage(botId),
          readDetail ? client.works.get(botId, selectedId!, ...project).then(
            work => ({ work, error: null }),
            cause => {
              if (!isMissingSelectedWork(cause)) throw cause
              return { work: null, error: botErrorMessage(cause) }
            }
          ) : Promise.resolve(undefined),
          readPreview ? client.works.get(botId, previewId, ...project).then(
            work => ({ work, error: null }),
            cause => ({ work: null, error: botErrorMessage(cause) })
          ) : undefined
        ])
        if (generation.current !== token) return
        const merged = new Map(page.items.map(item => [item.id, item]))
        let nextCursor = page.nextCursor
        if (query) {
          const seen = new Set<string>()
          for (let index = 1; index < loadedPages.current && nextCursor && !seen.has(nextCursor); index++) {
            seen.add(nextCursor)
            const next = await listPage(botId, nextCursor)
            if (generation.current !== token) return
            for (const item of next.items) merged.set(item.id, item)
            nextCursor = next.nextCursor
          }
        } else {
          const older = loadedPages.current > 1 ? displayed.current : []
          const candidates = changed ?? new Set(older.map(item => item.id))
          for (const item of older)
            if (!merged.has(item.id) && !candidates.has(item.id)) merged.set(item.id, item)
          const extra = [...candidates].filter(id => !merged.has(id) && !removed.current.has(id))
          for (let offset = 0; offset < extra.length; offset += 40) {
            const ids = extra.slice(offset, offset + 40)
            const batch = await client.works.summaries(botId, ids, true, ...project)
            if (generation.current !== token) return
            const found = new Map(batch.map(item => [item.id, item]))
            for (const id of ids) {
              const item = found.get(id)
              if (item) merged.set(id, item)
            }
          }
          if (older.length && changed) {
            // Updating the last loaded page must keep its cursor and relative order.
            const ordered = new Map(page.items.map(item => [item.id, item]))
            for (const id of [...older.map(item => item.id), ...merged.keys()]) {
              const item = merged.get(id)
              if (item) ordered.set(id, item)
            }
            merged.clear()
            for (const [id, item] of ordered) merged.set(id, item)
          }
        }
        const visible = (item: BotWorkSummary) => inScope(item) && !removed.current.has(item.id) && !item.deletionCommitted &&
          (item.conversation?.state !== "detached" || item.deletionPending)
        setLoadedScope(scope)
        setPriority(page.priority.filter(visible))
        setItems([...merged.values()].filter(visible))
        if (query || loadedPages.current === 1) setCursor(nextCursor)
        if (previewDetail) {
          setPreview(previewDetail.work)
          setPreviewError(previewDetail.error)
        } else if (previewId && removed.current.has(previewId)) {
          setPreview(null)
          setPreviewError("任务已删除。")
        }
        if (detail) setSelected(detail.work)
        if (!selectedId || removed.current.has(selectedId)) setSelected(null)
        setError(detail?.error ?? null)
      } catch (cause) {
        if (generation.current === token) {
          setSelected(null)
          setError(botErrorMessage(cause))
        }
      } finally {
        if (generation.current === token) setLoading(false)
      }
    },
    [client, botId, selectedId, previewId, query, scope, listPage, projectMainThreadId, inScope]
  )
  const latestLoad = useRef(load)
  latestLoad.current = load
  const drain = useCallback(() => {
    dirty.current = true
    if (pending.current) return pending.current
    pending.current = Promise.resolve()
      .then(async () => {
        while (dirty.current && mounted.current) {
          dirty.current = false
          const ids = changedIds.current
          changedIds.current = new Set()
          await latestLoad.current(ids)
        }
      })
      .finally(() => {
        pending.current = null
      })
    return pending.current
  }, [])
  const refresh = useCallback(() => {
    changedIds.current = null
    return drain()
  }, [drain])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      dirty.current = false
      generation.current++
    }
  }, [])
  useEffect(() => {
    if (!botId) return
    scopedEvents.current = false
    return client.subscribe((event) => {
      if (!event.workChanges) return
      scopedEvents.current = true
    })
  }, [client, botId])
  useEffect(() => {
    loadedPages.current = 1
    removed.current.clear()
    setItems([])
    setPriority([])
    setCursor(null)
    setSelected(null)
    return () => {
      generation.current++
    }
  }, [client, botId, audience, workAudience, query, projectMainThreadId])
  useEffect(() => {
    setSelected(null)
  }, [botId, selectedId])
  useEffect(() => {
    setPreview(null)
    setPreviewError(null)
  }, [client, botId, audience, previewId, projectMainThreadId])
  useEffect(() => {
    void refresh()
    return () => {
      generation.current++
    }
  }, [load, refresh])
  useEffect(() => {
    if (!scopedEvents.current) void refresh()
  }, [revision, refresh])
  useEffect(() => {
    if (!botId) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = client.subscribe((event) => {
      if (!event.workChanges) return // Legacy hosts still use the snapshot revision above.
      const changes = event.workChanges.filter(
        (change) =>
          change.botId === botId &&
          change.audience === workAudience
      )
      if (!changes.length) return
      for (const change of changes) {
        if (change.reset) {
          // Restart cursor paging explicitly when a large transaction changes the directory.
          loadedPages.current = 1
          changedIds.current = null
          removed.current.clear()
        } else {
          for (const id of change.workIds) {
            changedIds.current?.add(id)
            removed.current.delete(id)
          }
          for (const id of change.removedIds) removed.current.add(id)
        }
      }
      if (!timer)
        timer = setTimeout(() => {
          timer = undefined
          void drain()
        }, 100)
    })
    const focus = () => {
      void refresh()
    }
    window.addEventListener("focus", focus)
    return () => {
      stop()
      clearTimeout(timer)
      window.removeEventListener("focus", focus)
    }
  }, [client, botId, audience, workAudience, drain, refresh])
  const more = async () => {
    if (!botId || !cursor || !client.works || loading || pending.current) return
    const token = generation.current
    setLoading(true)
    pending.current = (async () => {
      try {
        const page = await listPage(botId, cursor)
        if (token !== generation.current) return
        if (page.nextCursor === cursor) throw new BotError("INVALID_INPUT", "任务分页游标重复")
        loadedPages.current++
        setItems((old) => {
          const ids = new Set(old.map((item) => item.id))
          return [
            ...old,
            ...page.items.filter((item) => inScope(item) && !ids.has(item.id) && !removed.current.has(item.id))
          ]
        })
        setCursor(page.nextCursor)
        setError(null)
      } catch (cause) {
        if (token === generation.current) setError(botErrorMessage(cause))
      } finally {
        if (token === generation.current) setLoading(false)
        pending.current = null
        if (dirty.current && mounted.current) void drain()
      }
    })()
    return pending.current
  }
  const selection = selected && inScope(selected) && selected.botId === botId && selected.id === selectedId ? selected : null
  return {
    priority: loadedScope === scope ? priority : [],
    items:
      loadedScope === scope
        ? selection ? items.map((item) => (selection.id === item.id ? selection : item)) : items
        : [],
    preview: preview && inScope(preview) && preview.botId === botId && preview.id === previewId ? preview : null,
    previewError: previewId ? previewError : null,
    selected: selection,
    cursor: loadedScope === scope ? cursor : null,
    query,
    setQuery,
    error,
    loading,
    refresh,
    more,
    current
  }
}
