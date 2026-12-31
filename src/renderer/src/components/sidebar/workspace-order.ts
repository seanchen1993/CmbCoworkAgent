import { readWorkspaceSort } from "./workspace-sort"

export const WORKSPACE_ORDER_KEY = "threads:workspaceOrder:v1"
const MAX_LENGTH = 512 * 1024

interface WorkspaceOrder {
  pinned: string[]
  regular: string[]
}

function validList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)) &&
    new Set(value).size === value.length
  )
}

// Missing (null), inaccessible (undefined) and corrupt values require different recovery actions.
export function readWorkspaceOrder(): string | null | undefined {
  try {
    return localStorage.getItem(WORKSPACE_ORDER_KEY)
  } catch {
    return undefined
  }
}

export function decodeWorkspaceOrder(raw: string | null | undefined): WorkspaceOrder | null {
  if (raw === null) return { pinned: [], regular: [] }
  if (!raw || raw.length > MAX_LENGTH) return null
  try {
    const value = JSON.parse(raw)
    return value &&
      Object.keys(value).length === 2 &&
      validList(value.pinned) &&
      validList(value.regular)
      ? value
      : null
  } catch {
    return null
  }
}

export function commitWorkspaceOrder(
  expected: string | null,
  pinsRaw: string | null,
  next: WorkspaceOrder | null
): string | null {
  try {
    const value = next && JSON.stringify(next)
    if (value && value.length > MAX_LENGTH) return "工作区顺序超过本地长度限制，未保存"
    if (
      localStorage.getItem(WORKSPACE_ORDER_KEY) !== expected ||
      readWorkspaceSort() !== "manual" ||
      localStorage.getItem("threads:pinnedProjects") !== pinsRaw
    ) {
      return "工作区置顶或顺序已变化，请重新操作"
    }
    if (value === null) localStorage.removeItem(WORKSPACE_ORDER_KEY)
    else localStorage.setItem(WORKSPACE_ORDER_KEY, value)
    return null
  } catch {
    return next ? "工作区顺序保存失败，请检查本地存储权限和空间" : "工作区顺序重置失败，请重试"
  }
}

// Only hash missing members. A stalled digest cannot block the sidebar or publish a late result.
export async function digestWorkspaceKeys(keys: string[], signal: AbortSignal) {
  const hashes = new Map<string, string>()
  const encoder = new TextEncoder()
  let index = 0
  let stopped = false
  async function worker() {
    while (!stopped && !signal.aborted && index < keys.length) {
      const key = keys[index++]
      const bytes = encoder.encode(JSON.stringify(["workspace-order-v1", key]))
      const digest = await crypto.subtle.digest("SHA-256", bytes)
      hashes.set(
        key,
        Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, "0")).join("")
      )
    }
  }
  signal.throwIfAborted()
  let abort!: () => void
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(new Error("Workspace digest interrupted"))
  })
  const timer = setTimeout(abort, 2000)
  signal.addEventListener("abort", abort)
  try {
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(keys.length, 8) }, worker)),
      interrupted
    ])
    return hashes
  } finally {
    stopped = true
    clearTimeout(timer)
    signal.removeEventListener("abort", abort)
  }
}

export function workspaceRanks(order: WorkspaceOrder | null) {
  const rank = (list: string[] = []) => new Map(list.map((id, index) => [id, index]))
  return { pinned: rank(order?.pinned), regular: rank(order?.regular) }
}

function section(key: string, pinned: ReadonlySet<string>): keyof WorkspaceOrder {
  return pinned.has(key) ? "pinned" : "regular"
}

// Input already has pinned-first and default path order. Keep unknown peers in that order.
export function projectWorkspaceOrder(
  keys: string[],
  pinned: ReadonlySet<string>,
  ranks: ReturnType<typeof workspaceRanks>,
  hashes: ReadonlyMap<string, string>
) {
  const missing: string[] = []
  const waiting = new Set<keyof WorkspaceOrder>()
  if (!ranks.pinned.size && !ranks.regular.size) return { keys, missing, waiting }
  const positions = new Map<string, number>()
  const visible = keys.filter((key) => {
    const group = section(key, pinned)
    const hash = hashes.get(key)
    if (!hash && ranks[group].size) {
      missing.push(key)
      waiting.add(group)
      return false
    }
    positions.set(key, ranks[group].get(hash ?? "") ?? ranks[group].size)
    return true
  })
  visible.sort(
    (a, b) => Number(pinned.has(b)) - Number(pinned.has(a)) || positions.get(a)! - positions.get(b)!
  )
  return { keys: visible, missing, waiting }
}

export function planWorkspaceMove(
  keys: string[],
  pinned: ReadonlySet<string>,
  prefix: string[],
  source: string,
  target: string,
  side: "before" | "after"
) {
  if (
    source === target ||
    pinned.has(source) !== pinned.has(target) ||
    !prefix.every((key, i) => keys[i] === key)
  )
    return null
  const group = section(source, pinned)
  const member = (key: string) => section(key, pinned) === group
  const moved = prefix.filter(member)
  const from = moved.indexOf(source)
  if (from < 0 || !moved.includes(target)) return null
  moved.splice(from, 1)
  const to = moved.indexOf(target) + Number(side === "after")
  if (to === from) return null
  moved.splice(to, 0, source)
  return { group, loaded: keys.filter(member), moved }
}

// Reorder only the slots occupied by the participating prefix. Absent and out-of-window
// members keep their exact positions, including keys temporarily pinned in the other section.
export function mergeWorkspaceMove(
  order: WorkspaceOrder,
  plan: NonNullable<ReturnType<typeof planWorkspaceMove>>,
  hashes: ReadonlyMap<string, string>
): WorkspaceOrder {
  const hash = (key: string) => hashes.get(key)!
  const slots = new Set(order[plan.group])
  for (const key of plan.loaded) slots.add(hash(key))
  const moved = plan.moved.map(hash)
  const active = new Set(moved)
  let next = 0
  return {
    ...order,
    [plan.group]: Array.from(slots, (id) => (active.has(id) ? moved[next++] : id))
  }
}
