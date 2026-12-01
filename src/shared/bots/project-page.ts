import type { BotProjectChoice } from "./feature"

export interface BotProjectPageQuery {
  query?: string
  offset?: number
  ids?: string[]
  /** The picker keeps original associations visible, including unavailable ones. */
  initialIds?: string[]
  limit: number
}

export interface BotProjectPage {
  items: (BotProjectChoice & { unavailable?: boolean; duplicate?: boolean })[]
  total: number
  matched: number
  offset: number
}

const order = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" })

export function pageBotProjects(
  candidates: BotProjectChoice[],
  input: BotProjectPageQuery,
  matchesQuery?: (id: string) => boolean
): BotProjectPage {
  const initial = new Set(input.initialIds)
  const ids = input.ids && new Set(input.ids)
  const byId = new Map(candidates.map((row) => [row.id, row]))
  const rows: BotProjectPage["items"] = [...byId.values()]
  for (const id of initial) if (!byId.has(id)) rows.push({ id, name: id, unavailable: true })
  const total = rows.length
  const needle = input.query?.trim().toLocaleLowerCase()
  const filtered = rows.filter(
    (row) =>
      (!ids || ids.has(row.id)) &&
      (!needle ||
        [row.name, row.id, row.projectCode].some((value) =>
          value?.toLocaleLowerCase().includes(needle)
        ) ||
        matchesQuery?.(row.id))
  )
  const labels = new Map<string, number>()
  if (input.initialIds) {
    for (const row of rows) {
      const label = row.name + "\n" + (row.projectCode || "")
      labels.set(label, (labels.get(label) ?? 0) + 1)
    }
    filtered.sort(
      (a, b) =>
        Number(initial.has(b.id)) - Number(initial.has(a.id)) ||
        order.compare(a.name, b.name) ||
        order.compare(a.id, b.id)
    )
  }
  const matched = filtered.length
  const offset = Math.min(
    input.offset ?? 0,
    input.initialIds ? Math.max(0, Math.ceil(matched / input.limit) - 1) * input.limit : matched
  )
  const items = filtered
    .slice(offset, offset + input.limit)
    .map((row) =>
      (labels.get(row.name + "\n" + (row.projectCode || "")) ?? 0) > 1
        ? { ...row, duplicate: true }
        : row
    )
  return { items, total, matched, offset }
}
