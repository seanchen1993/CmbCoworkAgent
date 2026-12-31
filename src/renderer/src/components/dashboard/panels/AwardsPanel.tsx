import { useEffect, useMemo, useState } from "react"
import {
  Award,
  Trophy,
  Users,
  Download,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Loader2,
  RefreshCw
} from "lucide-react"
import type { AwardRange } from "../../../../../shared/dashboard-awards"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { loadAwards } from "../load-awards"
import {
  awardSheets,
  buildAwardTables,
  formatAwardValue,
  type AwardDisplay,
  type AwardSorts,
  type AwardView
} from "../award-tables"

const tabs = [
  { name: "研发智能化技能贡献奖", icon: Award, views: ["skill", "plugin"] },
  { name: "研发智能化技能应用奖", icon: Trophy, views: ["person"] },
  { name: "研发智能化标杆团队奖", icon: Users, views: ["room", "group"] }
] satisfies Array<{ name: string; icon: typeof Award; views: AwardView[] }>
const labels: Record<AwardView, string> = {
  skill: "按 Skill",
  plugin: "按插件",
  person: "按个人",
  room: "按室",
  group: "按组"
}
const size = 20
type State = {
  key: string
  data?: AwardDisplay
  error?: string
  cancelled?: boolean
  loading?: { stage: string; stop: () => void }
}

function AwardProgress({ stage, stop }: NonNullable<State["loading"]>) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const started = Date.now()
    const timer = window.setInterval(
      () => setSeconds(Math.floor((Date.now() - started) / 1000)),
      1000
    )
    return () => window.clearInterval(timer)
  }, [])
  return (
    <div className="flex items-center gap-3 py-12 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" />
      <span role="status">{stage}…</span>
      <span className="tabular-nums">{seconds} 秒</span>
      <Button type="button" size="sm" variant="outline" onClick={stop}>
        取消查询
      </Button>
    </div>
  )
}

export function AwardsPanel({
  range,
  rooms,
  refreshKey
}: {
  range: AwardRange
  rooms: string[]
  refreshKey: number
}) {
  const [view, setView] = useState<AwardView>("skill")
  const [sorts, setSorts] = useState<AwardSorts>({})
  const [page, setPage] = useState(1)
  const [state, setState] = useState<State>()
  const [retry, setRetry] = useState(0)
  const [exporting, setExporting] = useState(false)
  const [message, setMessage] = useState<{ key: string; text: string; error?: boolean }>()
  const { from, to } = range
  const roomKey = JSON.stringify(rooms)
  const key = JSON.stringify([from, to, roomKey, refreshKey, retry])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    signal.addEventListener(
      "abort",
      () => {
        void window.api.dashboard
          .cancelRequests?.([
            "dashboard:awardsReport",
            "dashboard:awardsTeamSkillCoverage",
            "dashboard:userProfiles:awards-market"
          ])
          .catch(() => undefined)
      },
      { once: true }
    )
    function stop() {
      controller.abort()
      setState({ key, cancelled: true })
    }
    function progress(stage: string) {
      if (!signal.aborted) setState({ key, loading: { stage, stop } })
    }
    setPage(1)
    progress("正在读取技能和插件")
    setMessage(undefined)
    // Only a change of values should restart a long query, not a new array reference.
    void loadAwards({ from, to }, JSON.parse(roomKey), signal, progress)
      .then((data) => {
        if (!signal.aborted) setState({ key, data })
      })
      .catch((e) => {
        if (signal.aborted) return
        controller.abort()
        setState({ key, error: e instanceof Error ? e.message : String(e) })
      })
    return () => controller.abort()
  }, [key, from, to, roomKey])
  const current = state?.key === key ? state : undefined
  const report = current?.data
  const tables = useMemo(
    () => (report ? buildAwardTables(report, sorts) : undefined),
    [report, sorts]
  )
  const table = tables?.[view]
  const pages = Math.max(1, Math.ceil((table?.rows.length ?? 0) / size))
  const tab = tabs.find((t) => t.views.some((v) => v === view))!
  function changeView(v: AwardView) {
    setView(v)
    setPage(1)
  }
  async function download() {
    if (!report || !tables || exporting) return
    setExporting(true)
    setMessage(undefined)
    try {
      const sheets = awardSheets(report, tables, range, rooms)
      const result = await window.api.dashboard.exportExcel(sheets, {
        fileName: "评奖辅助看板数据"
      })
      if (result.success) setMessage({ key, text: "已导出 Excel" })
      else if (!result.canceled) throw new Error(result.error || "导出失败")
    } catch (e) {
      setMessage({ key, error: true, text: e instanceof Error ? e.message : String(e) })
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-1 flex-wrap gap-1 rounded-md bg-muted/50 p-1">
          {tabs.map((t) => (
            <Button
              type="button"
              size="sm"
              key={t.name}
              aria-pressed={t === tab}
              variant="ghost"
              className={cn(
                "gap-1.5",
                t === tab ? "bg-background shadow-sm" : "text-muted-foreground"
              )}
              onClick={() => {
                if (t !== tab) changeView(t.views[0])
              }}
            >
              <t.icon className="size-4" />
              {t.name}
            </Button>
          ))}
        </div>
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5 text-xs"
          disabled={!report || exporting}
          onClick={() => void download()}
        >
          {exporting ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Download className="size-3.5" />
          )}
          导出 Excel
        </Button>
      </div>
      {message?.key === key && (
        <p
          role="status"
          className={cn(
            "text-right text-xs",
            message.error ? "text-destructive" : "text-muted-foreground"
          )}
        >
          {message.text}
        </p>
      )}
      {current?.error || current?.cancelled ? (
        <div
          role={current.error ? "alert" : "status"}
          className={cn(
            "flex items-center gap-3 text-sm",
            current.error ? "text-destructive" : "text-muted-foreground"
          )}
        >
          {current.error ?? "已取消查询"}
          <Button size="sm" variant="outline" onClick={() => setRetry((n) => n + 1)}>
            <RefreshCw className="mr-1 size-3.5" />
            {current.cancelled ? "重新查询" : "重试"}
          </Button>
        </div>
      ) : !table ? (
        current?.loading && <AwardProgress key={key} {...current.loading} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            {tab.views.length > 1 && (
              <div className="flex rounded-md border p-0.5">
                {tab.views.map((v) => (
                  <button
                    key={v}
                    aria-pressed={view === v}
                    className={cn(
                      "rounded px-3 py-1.5 text-xs",
                      v === view ? "bg-muted font-medium" : "text-muted-foreground"
                    )}
                    onClick={() => changeView(v)}
                  >
                    {labels[v]}
                  </button>
                ))}
              </div>
            )}
            <span className="text-xs text-muted-foreground">
              共 {table.rows.length.toLocaleString()} 条
            </span>
            {report?.warnings.map((w) => (
              <span className="text-xs text-amber-600" key={w}>
                {w}
              </span>
            ))}
          </div>
          <div className="max-h-[65vh] overflow-auto rounded-md border border-border bg-card">
            <table className="w-full border-separate border-spacing-0 whitespace-nowrap text-sm tabular-nums">
              <thead className="sticky top-0 z-10 bg-card text-xs text-muted-foreground">
                <tr>
                  {table.header.map((label, index) => {
                    const active = label === table.sort.column
                    const Arrow = !active ? ArrowUpDown : table.sort.desc ? ArrowDown : ArrowUp
                    return (
                      <th
                        key={label}
                        aria-sort={active ? (table.sort.desc ? "descending" : "ascending") : "none"}
                        className={cn(
                          "border-b bg-muted/40 px-3 py-2 text-right font-medium",
                          !index && "sticky left-0 bg-card text-left shadow-sm",
                          active && "text-foreground"
                        )}
                      >
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 hover:text-foreground"
                          onClick={() => {
                            setSorts((old) => ({
                              ...old,
                              [view]: { column: label, desc: active ? !table.sort.desc : true }
                            }))
                            setPage(1)
                          }}
                        >
                          {label}
                          <Arrow className={cn("size-3", !active && "opacity-40")} />
                        </button>
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {table.rows.slice((page - 1) * size, page * size).map((r, i) => (
                  <tr key={i} className="group">
                    {table.header.map((h, index) => {
                      const text = formatAwardValue(h, r[h])
                      return (
                        <td
                          key={h}
                          title={text}
                          className={cn(
                            "max-w-72 truncate border-b px-3 py-2.5 text-right group-hover:bg-muted",
                            !index && "sticky left-0 bg-card text-left font-medium shadow-sm",
                            text === "—" && "text-muted-foreground"
                          )}
                        >
                          {text}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            {!table.rows.length && (
              <p className="p-10 text-center text-sm text-muted-foreground">当前范围暂无数据</p>
            )}
          </div>
          {pages > 1 && (
            <div className="flex items-center justify-end gap-3 text-xs text-muted-foreground">
              <Button
                size="sm"
                variant="outline"
                disabled={page <= 1}
                onClick={() => setPage(page - 1)}
              >
                上一页
              </Button>
              {page} / {pages}
              <Button
                size="sm"
                variant="outline"
                disabled={page >= pages}
                onClick={() => setPage(page + 1)}
              >
                下一页
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
