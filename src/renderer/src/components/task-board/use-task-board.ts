import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BoardBotProfile, BotBoardPage, BotBoardQuery, BotWorkBoardStatus } from "../../../../shared/bots/work"
import { botErrorMessage } from "@/lib/bot-error-message"
import { readBoardWork } from "./board-actions"
import { BOARD_COLUMNS } from "./board-format"

const REFRESH_DELAY = 150

export function useBoardRead<T>(
  client: BotClient | undefined,
  read: ((signal: AbortSignal) => Promise<T>) | null,
  errorMessage: string,
  retainWithin?: object
) {
  const [response, setResponse] = useState<{ read: typeof read; retainWithin?: object; value?: T; error?: string }>()
  const [generation, setGeneration] = useState(0)
  const refresh = useCallback(() => setGeneration(value => value + 1), [])
  useEffect(() => {
    if (!client || !read) return
    const controller = new AbortController()
    const { signal } = controller
    let pending = false
    let dirty = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const run = async () => {
      if (pending) {
        dirty = true
        return
      }
      pending = true
      try {
        const value = await read(signal)
        if (!signal.aborted) setResponse({ read, retainWithin, value })
      } catch (cause) {
        if (!signal.aborted) setResponse(previous => ({
          read, retainWithin,
          value: previous && (previous.read === read || (retainWithin && previous.retainWithin === retainWithin))
            ? previous.value : undefined,
          error: botErrorMessage(cause, errorMessage)
        }))
      } finally {
        pending = false
        if (dirty && !signal.aborted) {
          dirty = false
          schedule()
        }
      }
    }
    const schedule = () => {
      if (timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        void run()
      }, REFRESH_DELAY)
    }
    const unsubscribe = client.subscribe(event => {
      if (event.hostId === client.hostId && (event.workChanges?.length || (!event.memoryBotId && !event.reactionTarget))) schedule()
    })
    window.addEventListener("focus", schedule)
    void run()
    return () => {
      controller.abort()
      clearTimeout(timer)
      unsubscribe()
      window.removeEventListener("focus", schedule)
    }
  }, [client, read, generation, errorMessage, retainWithin])
  const matchesRead = response?.read === read
  const matchesScope = retainWithin && response?.retainWithin === retainWithin
  return { value: matchesRead || matchesScope ? response?.value : undefined,
    error: matchesRead ? response?.error : undefined, refresh }
}

export function useBoardSidebar(client: BotClient, expanded: string[]) {
  const read = useMemo(() => client.board ? () => client.board!.sidebar(expanded) : null, [client, expanded])
  return useBoardRead(client, read, "无法读取看板导航。", client)
}

export function useBoardAttention(client?: BotClient) {
  const read = useMemo(() => {
    const board = client?.board
    return board ? async () => board.hasAttention ? board.hasAttention() : (await board.sidebar()).attentionCount > 0 : null
  }, [client])
  return useBoardRead(client, read, "无法读取待处理任务。").value ?? false
}

export function useBoardBots(client: BotClient) {
  const read = useCallback(async (): Promise<BoardBotProfile[]> => client.board?.bots ? client.board.bots() : (await client.snapshot()).bots, [client])
  return useBoardRead(client, read, "无法读取 Bot 列表。")
}

export function useProjectActiveCount(client: BotClient, projectId?: string) {
  const read = useMemo(() => {
    if (!client.board || !projectId) return null
    return async () => {
      if (client.board!.projectActiveCount) return String(await client.board!.projectActiveCount(projectId))
      const page = await client.board!.query({ scope: "project", projectId })
      const active = [page.todo, page.in_progress, page.in_review, page.blocked]
      const count = active.reduce((total, column) => total + column.items.length, 0)
      return `${count}${active.some(column => column.nextCursor) ? "+" : ""}`
    }
  }, [client, projectId])
  return useBoardRead(client, read, "无法读取项目任务数。").value
}

export function useBoardWork(client: BotClient, workId: string | null, projectId?: string) {
  const read = useMemo(() => client.board && workId
    ? () => readBoardWork(client.board!, workId, projectId) : null, [client, workId, projectId])
  return useBoardRead(client, read, "无法读取任务详情。")
}

export function useProjectBotConfig(client: BotClient, projectId?: string) {
  const read = useMemo(() => client.projectConfig && projectId
    ? () => client.projectConfig!.get(projectId) : null, [client, projectId])
  return useBoardRead(client, read, "无法读取项目负责 Bot。")
}

export function nextBoardQuery(query: BotBoardQuery, status: BotWorkBoardStatus, cursor: string): BotBoardQuery {
  if (status === "done") return { ...query, doneCursor: cursor }
  if (status === "cancelled") return { ...query, cancelledCursor: cursor }
  return { ...query, activeCursor: { ...query.activeCursor, [status]: cursor } }
}

function appendColumn(previous: BotBoardPage[BotWorkBoardStatus], next: BotBoardPage[BotWorkBoardStatus]) {
  const known = new Set(previous.items.map(work => work.id))
  return { items: [...previous.items, ...next.items.filter(work => !known.has(work.id))], nextCursor: next.nextCursor }
}

type ColumnDepth = Partial<Record<BotWorkBoardStatus, number>>

export function makeBoardQuery(scope: BotBoardQuery["scope"], projectId: string | undefined,
  search: string, hideChatOrigin: boolean): BotBoardQuery {
  return { scope, projectId, search: search.trim(), ...(hideChatOrigin ? { hideChatOrigin: true } : {}) }
}

export function useTaskBoard(client: BotClient, scope: BotBoardQuery["scope"], projectId: string | undefined,
  search: string, hideChatOrigin: boolean, workId: string | null) {
  const boardKey = `${scope}:${projectId ?? ""}`
  const boardIdentity = useMemo(() => ({ client, boardKey }), [client, boardKey])
  const query = useMemo(() => makeBoardQuery(scope, projectId, search, hideChatOrigin),
    [scope, projectId, search, hideChatOrigin])
  const current = useRef<{ query: BotBoardQuery; page: BotBoardPage; depth: ColumnDepth }>(undefined)
  const next = useRef<{ query: BotBoardQuery; status: BotWorkBoardStatus; cursor: string }>(undefined)
  const [loading, setLoading] = useState<{ query: BotBoardQuery; status: BotWorkBoardStatus }>()
  const read = useMemo(() => {
    const board = client.board
    if (!board) return null
    return async (signal: AbortSignal) => {
      const previous = current.current?.query === query ? current.current : undefined
      const request = next.current?.query === query ? next.current : undefined
      if (request && previous) {
        next.current = undefined
        const { status, cursor } = request
        try {
          const more = await board.query(nextBoardQuery(query, status, cursor))
          signal.throwIfAborted()
          const page = { ...previous.page, [status]: appendColumn(previous.page[status], more[status]) }
          const depth = { ...previous.depth, [status]: (previous.depth[status] ?? 1) + 1 }
          current.current = { query, page, depth }
          return { query, page }
        } finally {
          if (!signal.aborted) setLoading(undefined)
        }
      }

      const page = await board.query(query)
      signal.throwIfAborted()
      const depth = previous?.depth ?? {}
      // Refresh the pages already visible to the user, starting with new cursors
      // so a task that changes status is removed from its old column.
      for (let pageIndex = 1; ; pageIndex++) {
        let nextQuery = query
        const statuses = BOARD_COLUMNS.filter(status => (depth[status] ?? 1) > pageIndex && page[status].nextCursor)
        if (!statuses.length) break
        for (const status of statuses) nextQuery = nextBoardQuery(nextQuery, status, page[status].nextCursor!)
        const more = await board.query(nextQuery)
        signal.throwIfAborted()
        for (const status of statuses) page[status] = appendColumn(page[status], more[status])
      }
      current.current = { query, page, depth }
      setLoading(undefined)
      return { query, page }
    }
  }, [client, query])
  const { value, error, refresh } = useBoardRead(client, read, "无法读取任务看板。", boardIdentity)
  const page = value?.page
  const filtersPending = value !== undefined && value.query !== query
  const detail = useBoardWork(client, workId, scope === "project" ? projectId : undefined)
  const loadingMore = loading?.query === query ? loading.status : null
  const loadMore = (status: BotWorkBoardStatus) => {
    const cursor = page?.[status].nextCursor
    if (!cursor || loadingMore || filtersPending) return
    next.current = { query, status, cursor }
    setLoading({ query, status })
    refresh()
  }
  return { page, error, refresh, loadMore, loadingMore, filtersPending, detail,
    appliedHideChatOrigin: value ? Boolean(value.query.hideChatOrigin) : hideChatOrigin }
}
