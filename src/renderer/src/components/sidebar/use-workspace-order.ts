import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { flushSync } from "react-dom"
import { WORKSPACE_SORT_KEY, readWorkspaceSort } from "./workspace-sort"
import {
  WORKSPACE_ORDER_KEY,
  commitWorkspaceOrder,
  decodeWorkspaceOrder,
  digestWorkspaceKeys,
  mergeWorkspaceMove,
  planWorkspaceMove,
  projectWorkspaceOrder,
  readWorkspaceOrder,
  workspaceRanks
} from "./workspace-order"

interface Inputs {
  keys: string[]
  pinned: ReadonlySet<string>
  pinsRaw: string | null
  enabled: boolean
  context: string
}

function subscribe(reload: () => void) {
  function onStorage(event: StorageEvent) {
    if (event.key === null || event.key === WORKSPACE_ORDER_KEY || event.key === WORKSPACE_SORT_KEY)
      reload()
  }
  window.addEventListener("storage", onStorage)
  window.addEventListener(WORKSPACE_ORDER_KEY, reload)
  window.addEventListener(WORKSPACE_SORT_KEY, reload)
  return () => {
    window.removeEventListener("storage", onStorage)
    window.removeEventListener(WORKSPACE_ORDER_KEY, reload)
    window.removeEventListener(WORKSPACE_SORT_KEY, reload)
  }
}

const emptyOrder = () => null

export function useWorkspaceSort() {
  return useSyncExternalStore(subscribe, readWorkspaceSort)
}

export function useWorkspaceOrder({ keys, pinned, pinsRaw, enabled, context }: Inputs) {
  const raw = useSyncExternalStore(subscribe, enabled ? readWorkspaceOrder : emptyOrder)
  const [error, setError] = useState<string | null>(null)
  const [failedOrder, setFailedOrder] = useState<string | null>(null)
  const [savingFor, setSavingFor] = useState<symbol | null>(null)
  const active = useRef<{ snapshot: symbol; controller: AbortController; busy: boolean } | null>(
    null
  )

  // Keep cached digests only for members of this directory. Most updates change no keys.
  const [hashes, setHashes] = useState(() => new Map<string, string>())
  const members = useMemo(() => new Set(keys), [keys])
  if (hashes.size && (!enabled || [...hashes.keys()].some((key) => !members.has(key)))) {
    setHashes(enabled ? new Map([...hashes].filter(([key]) => members.has(key))) : new Map())
  }

  const failed = raw != null && raw === failedOrder
  const order = useMemo(
    () => (enabled && !failed ? decodeWorkspaceOrder(raw) : null),
    [enabled, failed, raw]
  )
  const ranks = useMemo(() => workspaceRanks(order), [order])
  const view = useMemo(
    () => projectWorkspaceOrder(keys, pinned, ranks, hashes),
    [keys, pinned, ranks, hashes]
  )
  const missing = JSON.stringify(view.missing)
  const membership = useMemo(() => JSON.stringify(keys), [keys])
  // Do not cancel an action just because a thread updated and recreated the group objects.
  const scope = useMemo(
    () => ({ snapshot: Symbol(), enabled, membership, context, pinsRaw, raw, missing, failed }),
    [enabled, membership, context, pinsRaw, raw, missing, failed]
  )
  const { snapshot } = scope

  useLayoutEffect(() => {
    const { snapshot, raw, missing } = scope
    const controller = new AbortController()
    const { signal } = controller
    active.current = { snapshot, controller, busy: false }
    if (missing !== "[]" && raw != null) {
      void digestWorkspaceKeys(JSON.parse(missing), signal).then(
        (batch) => {
          if (!signal.aborted) setHashes((current) => new Map([...current, ...batch]))
        },
        () => {
          if (!signal.aborted) setFailedOrder(raw)
        }
      )
    }
    return () => {
      active.current = null
      controller.abort()
    }
  }, [scope])

  const saving = snapshot === savingFor
  const canReset = enabled && !saving && raw != null
  const canMove = !saving && Boolean(order)
  function canMoveKey(key: string) {
    return canMove && !view.waiting.has(pinned.has(key) ? "pinned" : "regular")
  }

  function retry() {
    setError(null)
    setFailedOrder(null)
    window.dispatchEvent(new Event(WORKSPACE_ORDER_KEY))
  }

  function commit(next: ReturnType<typeof decodeWorkspaceOrder>, publish?: () => void) {
    if (active.current?.snapshot !== snapshot || raw === undefined) return false
    const failure = commitWorkspaceOrder(raw, pinsRaw, next)
    if (failure) {
      setError(failure)
      window.dispatchEvent(new Event(WORKSPACE_ORDER_KEY))
      window.dispatchEvent(new Event("threads:pinnedProjects"))
      return false
    }
    // External-store subscribers render synchronously. Publish the new hash cache, window
    // extension and order together so that a newly ranked group never disappears for a frame.
    flushSync(() => {
      publish?.()
      setSavingFor(null)
      retry()
    })
    return true
  }

  async function move(
    visiblePrefix: string[],
    source: string,
    target: string,
    side: "before" | "after",
    isCurrent: () => boolean,
    beforeCommit?: () => void
  ): Promise<boolean> {
    const action = active.current
    if (
      !order ||
      action?.snapshot !== snapshot ||
      action.busy ||
      !canMoveKey(source) ||
      !isCurrent()
    )
      return false
    const plan = planWorkspaceMove(view.keys, pinned, visiblePrefix, source, target, side)
    if (!plan) return false
    const needed = plan.loaded.filter((key) => !hashes.has(key))
    if (!needed.length) return commit(mergeWorkspaceMove(order, plan, hashes), beforeCommit)

    action.busy = true
    setSavingFor(snapshot)
    const { signal } = action.controller
    try {
      const batch = await digestWorkspaceKeys(needed, signal)
      if (signal.aborted || !isCurrent()) return false
      const next = new Map([...hashes, ...batch])
      return commit(mergeWorkspaceMove(order, plan, next), () => {
        setHashes(next)
        beforeCommit?.()
      })
    } catch {
      if (!signal.aborted) setError("无法计算工作区标识，顺序未保存，请重试")
      return false
    } finally {
      action.busy = false
      if (!signal.aborted) setSavingFor(null)
    }
  }

  const storageError =
    raw === undefined
      ? "无法读取工作区顺序，请检查本地存储权限"
      : failed
        ? "暂时无法恢复工作区顺序，已按默认顺序显示"
        : !order
          ? "工作区顺序数据异常，请重试或恢复默认排序"
          : null

  return {
    keys: view.keys,
    snapshot,
    canReset,
    canMove,
    canMoveKey,
    saving,
    pending: view.missing.length > 0,
    error: enabled ? (error ?? storageError) : null,
    retry,
    move,
    reset: () => canReset && !active.current?.busy && commit(null)
  }
}
