import { useEffect, useState } from "react"
import { ChevronLeft, ChevronRight, Download, Loader2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  FEATURE_DELIVERY_PHASES,
  FEATURE_DELIVERY_STATES,
  type FeatureDeliveryFilters,
  type FeatureDeliveryPage,
  type FeatureDeliveryPhase
} from "../../../../../shared/feature-delivery"

const PAGE_SIZE = 20
const phases = Object.keys(FEATURE_DELIVERY_PHASES) as FeatureDeliveryPhase[]
const formatDays = (value: number | null): string => (value === null ? "—" : value.toFixed(2))

export function FeatureDeliverySection({ filters }: { filters: FeatureDeliveryFilters }) {
  const filterKey = JSON.stringify(filters)
  const [pagination, setPagination] = useState({ filterKey, page: 1 })
  const page = pagination.filterKey === filterKey ? pagination.page : 1
  const [retry, setRetry] = useState(0)
  const requestKey = JSON.stringify([filterKey, page, retry])
  const [result, setResult] = useState<{
    key: string
    data?: FeatureDeliveryPage
    error?: string
  }>()
  const [exporting, setExporting] = useState(false)

  useEffect(() => {
    let active = true
    const load = async (): Promise<void> => {
      try {
        const response = await window.api.dashboard.featureDelivery(filters, page, PAGE_SIZE)
        if (!response.success || !response.data)
          throw new Error(response.error || "获取特性交付数据失败")
        if (active) setResult({ key: requestKey, data: response.data })
      } catch (error) {
        if (active)
          setResult({
            key: requestKey,
            error: error instanceof Error ? error.message : String(error)
          })
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [filters, page, requestKey])

  const exportReport = async (): Promise<void> => {
    setExporting(true)
    try {
      const response = await window.api.dashboard.featureDeliveryExport(filters)
      if (response.success) toast.success("已导出特性交付明细")
      else if (!response.canceled) throw new Error(response.error || "导出特性交付明细失败")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setExporting(false)
    }
  }

  const current = result?.key === requestKey ? result : undefined
  const data = current?.data
  const pageCount = data ? Math.max(1, Math.ceil(data.summary.total / data.pageSize)) : 1

  return (
    <div className="space-y-4">
      <section className="rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-foreground">交付概况</h2>
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs"
            disabled={exporting || !data}
            onClick={() => void exportReport()}
          >
            {exporting ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : (
              <Download className="mr-1.5 size-3.5" />
            )}
            导出特性交付明细
          </Button>
        </div>
        {!current ? (
          <div
            className="flex min-h-24 items-center justify-center text-sm text-muted-foreground"
            role="status"
          >
            <Loader2 className="mr-2 size-4 animate-spin" /> 加载特性交付数据
          </div>
        ) : current.error ? (
          <div
            className="mt-3 flex flex-wrap items-center gap-2 text-sm text-destructive"
            role="alert"
          >
            {current.error}
            <Button size="sm" variant="ghost" onClick={() => setRetry((value) => value + 1)}>
              重试
            </Button>
          </div>
        ) : data ? (
          <>
            <dl className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
              {FEATURE_DELIVERY_STATES.map((state) => (
                <div className="rounded-md border border-border bg-muted/30 px-4 py-3" key={state}>
                  <dt className="text-xs text-muted-foreground">{state}</dt>
                  <dd className="mt-1 text-xl font-semibold tabular-nums">
                    {data.summary.counts[state].toLocaleString()}
                  </dd>
                </div>
              ))}
            </dl>
            <div className="mt-4 rounded-md border border-border">
              <table className="w-full text-xs">
                <thead className="bg-muted/40 text-muted-foreground">
                  <tr>
                    <th scope="col" className="px-3 py-2 text-left font-medium">
                      已交付耗时（工作日）
                    </th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">
                      均值
                    </th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">
                      P90
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {phases.map((phase) => (
                    <tr key={phase} className="border-t border-border">
                      <th scope="row" className="px-3 py-2 text-left font-medium">
                        {FEATURE_DELIVERY_PHASES[phase]}
                      </th>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {formatDays(data.summary.durations[phase].mean)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {formatDays(data.summary.durations[phase].p90)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </section>

      {data ? (
        <section className="rounded-lg border border-border bg-card p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">特性明细</h2>
            <span className="text-xs text-muted-foreground">
              共 {data.summary.total.toLocaleString()} 条
            </span>
          </div>
          {data.rows.length ? (
            <>
              <div className="overflow-x-auto rounded-md border border-border">
                <table className="w-full text-xs">
                  <thead className="bg-muted/40 text-muted-foreground">
                    <tr>
                      {[
                        "特性",
                        "类型",
                        "实施室／组",
                        "当前状态",
                        "承载项目",
                        "项目经理",
                        ...Object.values(FEATURE_DELIVERY_PHASES),
                        "审批通过时间",
                        "项目立项日期",
                        "首次发起 ST/UAT 时间",
                        "首次上线日期"
                      ].map((label) => (
                        <th
                          key={label}
                          scope="col"
                          className="whitespace-nowrap px-3 py-2 text-left font-medium"
                        >
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((row) => (
                      <tr
                        key={JSON.stringify([row.featureCode, row.groupCode])}
                        className="border-t border-border hover:bg-muted/30"
                      >
                        <td className="max-w-72 px-3 py-2" title={row.featureName}>
                          <div className="truncate font-medium">{row.featureName || "—"}</div>
                          <div className="text-muted-foreground">{row.featureCode}</div>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2">{row.type}</td>
                        <td className="whitespace-nowrap px-3 py-2">
                          <div>{row.roomName || "—"}</div>
                          <div className="text-muted-foreground">{row.groupName || "—"}</div>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2">{row.state}</td>
                        <td className="max-w-60 px-3 py-2" title={row.prjName}>
                          <div className="truncate">{row.prjName || "—"}</div>
                          {row.prjCode ? (
                            <div className="text-muted-foreground">{row.prjCode}</div>
                          ) : null}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2">{row.pm || "—"}</td>
                        {phases.map((phase) => (
                          <td
                            key={phase}
                            className="px-3 py-2 text-right tabular-nums"
                            title={row.issues.join("、")}
                          >
                            {formatDays(row[phase])}
                          </td>
                        ))}
                        {[row.approvedDate, row.createDate, row.testDate, row.onlineDate].map(
                          (value, index) => (
                            <td key={index} className="whitespace-nowrap px-3 py-2 tabular-nums">
                              {value || "—"}
                            </td>
                          )
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <nav
                className="mt-3 flex items-center justify-end gap-2 text-xs text-muted-foreground"
                aria-label="特性明细分页"
              >
                <Button
                  variant="outline"
                  size="sm"
                  disabled={data.page <= 1}
                  onClick={() => setPagination({ filterKey, page: data.page - 1 })}
                >
                  <ChevronLeft className="size-3.5" /> 上一页
                </Button>
                <span className="tabular-nums">
                  {data.page} / {pageCount}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={data.page >= pageCount}
                  onClick={() => setPagination({ filterKey, page: data.page + 1 })}
                >
                  下一页 <ChevronRight className="size-3.5" />
                </Button>
              </nav>
            </>
          ) : (
            <p className="py-6 text-center text-sm text-muted-foreground">所选范围内暂无特性记录</p>
          )}
        </section>
      ) : null}
    </div>
  )
}
