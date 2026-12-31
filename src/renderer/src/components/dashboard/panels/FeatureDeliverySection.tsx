import { useEffect, useMemo, useState } from "react"
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Search
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"
import {
  EfficiencySelectContent,
  EfficiencySelectItem,
  EfficiencySelectTrigger
} from "../EfficiencyFilterSelect"
import { EFFICIENCY_FILTER_CONTROL } from "../efficiency-filter-styles"
import { FeatureDeliveryOverview } from "./FeatureDeliveryOverview"
import { FeatureTypeFilter } from "./FeatureTypeFilter"
import { ProjectDateMetric } from "./ProjectDateMetric"
import {
  FEATURE_DELIVERY_DATE_FIELDS,
  FEATURE_DELIVERY_DATE_LABELS,
  FEATURE_DELIVERY_PHASES,
  FEATURE_DELIVERY_STATES,
  featureDeliveryPhaseDates,
  type FeatureDeliveryFilters,
  type FeatureDeliveryPage,
  type FeatureDeliveryPhase,
  type FeatureDeliveryState
} from "../../../../../shared/feature-delivery"

const PAGE_SIZE = 20
const ALL = "__all__"
const phases = Object.keys(FEATURE_DELIVERY_PHASES) as FeatureDeliveryPhase[]

function DetailIdentityCell({ name, code }: { name: string; code: string }) {
  return (
    <td className="min-w-0 overflow-hidden px-3 py-2">
      <div className="truncate whitespace-nowrap font-medium text-foreground" title={name}>
        {name || "—"}
      </div>
      {code ? (
        <div
          className="mt-0.5 truncate whitespace-nowrap font-mono text-[10px] text-muted-foreground"
          title={code}
        >
          {code}
        </div>
      ) : null}
    </td>
  )
}

export function FeatureDeliverySection({ filters }: { filters: FeatureDeliveryFilters }) {
  const [selectedTypes, setSelectedTypes] = useState<string[]>([])
  const [detailState, setDetailState] = useState<FeatureDeliveryState>()
  const [searchInput, setSearchInput] = useState("")
  const [detailKeyword, setDetailKeyword] = useState("")
  const [detailSort, setDetailSort] = useState<FeatureDeliveryFilters["detailSort"]>()
  const searchTerm = searchInput.trim()
  const requestFilters = useMemo(
    () => ({ ...filters, featureTypes: selectedTypes, detailState, detailKeyword, detailSort }),
    [filters, selectedTypes, detailState, detailKeyword, detailSort]
  )
  const scopeKey = JSON.stringify(filters)
  const summaryKey = JSON.stringify([scopeKey, selectedTypes])
  const filterKey = JSON.stringify([summaryKey, detailState, detailKeyword, detailSort])
  const [pagination, setPagination] = useState({ filterKey, page: 1 })
  const page = pagination.filterKey === filterKey ? pagination.page : 1
  const [retry, setRetry] = useState(0)
  const requestKey = JSON.stringify([filterKey, page, retry])
  const [result, setResult] = useState<{
    key: string
    scopeKey: string
    summaryKey: string
    data?: FeatureDeliveryPage
    error?: string
  }>()
  const [exporting, setExporting] = useState(false)

  useEffect(() => {
    if (searchTerm === detailKeyword) return
    const timeout = window.setTimeout(
      () => {
        setDetailKeyword(searchTerm)
        setPagination((current) => ({ ...current, page: 1 }))
      },
      searchTerm ? 250 : 0
    )
    return () => window.clearTimeout(timeout)
  }, [searchTerm, detailKeyword])

  useEffect(() => {
    let active = true
    const load = async (): Promise<void> => {
      try {
        const response = await window.api.dashboard.featureDelivery(requestFilters, page, PAGE_SIZE)
        if (!response.success || !response.data)
          throw new Error(response.error || "获取特性交付数据失败")
        if (active) setResult({ key: requestKey, scopeKey, summaryKey, data: response.data })
      } catch (error) {
        if (active)
          setResult({
            key: requestKey,
            scopeKey,
            summaryKey,
            error: error instanceof Error ? error.message : String(error)
          })
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [requestFilters, page, requestKey, scopeKey, summaryKey])

  const exportReport = async (): Promise<void> => {
    setExporting(true)
    try {
      const response = await window.api.dashboard.featureDeliveryExport({
        ...requestFilters,
        detailKeyword: searchTerm
      })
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
  const summaryData = result?.summaryKey === summaryKey ? result.data : undefined
  const featureTypes = result?.scopeKey === scopeKey ? (result.data?.featureTypes ?? []) : []
  const pageCount = data ? Math.max(1, Math.ceil(data.detailTotal / data.pageSize)) : 1
  const selectDetailState = (state?: FeatureDeliveryState): void => {
    setDetailState(state)
    setPagination({ filterKey, page: 1 })
  }
  const cycleSort = (phase: FeatureDeliveryPhase): void => {
    setDetailSort((current) => {
      if (current?.phase !== phase) return { phase, order: "desc" }
      return current.order === "desc" ? { phase, order: "asc" } : undefined
    })
    setPagination({ filterKey, page: 1 })
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="特性跟踪筛选">
        <FeatureTypeFilter
          options={featureTypes}
          value={selectedTypes}
          onChange={(types) => {
            setSelectedTypes(types)
            setPagination({ filterKey, page: 1 })
          }}
        />
      </div>
      <FeatureDeliveryOverview
        summary={summaryData?.summary}
        asOf={summaryData?.asOf}
        detailState={detailState}
        onSelectState={selectDetailState}
        error={current?.error}
        onRetry={() => setRetry((value) => value + 1)}
        exporting={exporting}
        onExport={() => void exportReport()}
      />

      <section className="rounded-lg border border-border bg-card p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-foreground">特性明细</h2>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-56 max-w-full">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                type="search"
                aria-label="搜索项目或特性编号、名称"
                placeholder="搜索项目或特性编号、名称"
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                className={cn(EFFICIENCY_FILTER_CONTROL, "pl-8")}
              />
            </div>
            <Select
              value={detailState ?? ALL}
              onValueChange={(value) =>
                selectDetailState(value === ALL ? undefined : (value as FeatureDeliveryState))
              }
            >
              <EfficiencySelectTrigger className="w-40" aria-label="特性进展">
                <SelectValue>{detailState ?? "全部进展"}</SelectValue>
              </EfficiencySelectTrigger>
              <EfficiencySelectContent>
                <EfficiencySelectItem value={ALL}>全部进展</EfficiencySelectItem>
                {FEATURE_DELIVERY_STATES.map((state) => (
                  <EfficiencySelectItem key={state} value={state}>
                    {state}
                  </EfficiencySelectItem>
                ))}
              </EfficiencySelectContent>
            </Select>
            {data ? (
              <span className="text-xs text-muted-foreground">
                共 {data.detailTotal.toLocaleString()} 条
              </span>
            ) : null}
          </div>
        </div>
        {data?.rows.length ? (
          <>
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full min-w-[2300px] table-fixed text-xs">
                <colgroup>
                  <col className="w-[250px]" />
                  <col className="w-[110px]" />
                  <col className="w-[190px]" />
                  <col className="w-[90px]" />
                  <col className="w-[250px]" />
                  <col className="w-[140px]" />
                  <col className="w-[130px]" span={3} />
                  <col className="w-[170px]" />
                  <col className="w-[155px]" />
                  <col className="w-[110px]" />
                  <col className="w-[165px]" />
                  <col className="w-[170px]" />
                  <col className="w-[110px]" />
                </colgroup>
                <thead className="bg-muted/40 text-left text-muted-foreground">
                  <tr>
                    {[
                      "特性编号 / 名称",
                      "特性类型",
                      "实施室 / 组",
                      "当前状态",
                      "项目编号 / 名称",
                      "项目经理"
                    ].map((label) => (
                      <th
                        key={label}
                        scope="col"
                        className="whitespace-nowrap px-3 py-2 text-left font-medium"
                      >
                        {label}
                      </th>
                    ))}
                    {phases.map((phase) => {
                      const label = FEATURE_DELIVERY_PHASES[phase]
                      const order = detailSort?.phase === phase ? detailSort.order : undefined
                      const Icon =
                        order === "asc" ? ArrowUp : order === "desc" ? ArrowDown : ArrowUpDown
                      return (
                        <th
                          key={phase}
                          scope="col"
                          aria-sort={
                            order === "asc" ? "ascending" : order === "desc" ? "descending" : "none"
                          }
                          className="whitespace-nowrap px-3 py-2 text-right font-medium"
                        >
                          <button
                            type="button"
                            onClick={() => cycleSort(phase)}
                            title={`按${label}排序`}
                            className={cn(
                              "ml-auto inline-flex items-center gap-1 whitespace-nowrap transition-colors hover:text-foreground",
                              order && "text-foreground"
                            )}
                          >
                            {label}
                            <Icon className={cn("size-3 shrink-0", !order && "opacity-40")} />
                          </button>
                        </th>
                      )
                    })}
                    {FEATURE_DELIVERY_DATE_FIELDS.map((field) => (
                      <th
                        key={field}
                        scope="col"
                        className="whitespace-nowrap px-3 py-2 text-left font-medium"
                      >
                        {FEATURE_DELIVERY_DATE_LABELS[field]}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((row) => (
                    <tr
                      key={JSON.stringify([row.featureCode, row.groupCode, row.prjCode])}
                      className="border-t border-border align-top"
                    >
                      <DetailIdentityCell name={row.featureName} code={row.featureCode} />
                      <td className="whitespace-nowrap px-3 py-2">{row.type}</td>
                      <td className="min-w-0 overflow-hidden px-3 py-2">
                        <div className="truncate" title={row.roomName}>
                          {row.roomName || "—"}
                        </div>
                        <div
                          className="mt-0.5 truncate text-[10px] text-muted-foreground"
                          title={row.groupName}
                        >
                          {row.groupName || "—"}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">{row.state}</td>
                      <DetailIdentityCell name={row.prjName} code={row.prjCode} />
                      <td className="whitespace-nowrap px-3 py-2">{row.pm || "—"}</td>
                      {phases.map((phase) => {
                        const dates = featureDeliveryPhaseDates(row, phase, data.asOf)
                        const label = FEATURE_DELIVERY_PHASES[phase]
                        return (
                          <td
                            key={phase}
                            className="whitespace-nowrap px-3 py-2 text-right tabular-nums"
                          >
                            {dates ? (
                              <ProjectDateMetric
                                value={row[phase]}
                                label={label}
                                dates={[dates.start, dates.end]}
                                issue={row.issues.find((issue) => issue.startsWith(label))}
                              />
                            ) : (
                              "—"
                            )}
                          </td>
                        )
                      })}
                      {FEATURE_DELIVERY_DATE_FIELDS.map((field) => (
                        <td key={field} className="whitespace-nowrap px-3 py-2 tabular-nums">
                          {row[field] || "—"}
                        </td>
                      ))}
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
        ) : data ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {detailKeyword ? "没有匹配的特性记录" : "所选范围内暂无特性记录"}
          </p>
        ) : current?.error && summaryData ? (
          <div className="flex items-center gap-2 text-sm text-destructive" role="alert">
            {current.error}
            <Button size="sm" variant="ghost" onClick={() => setRetry((value) => value + 1)}>
              重试
            </Button>
          </div>
        ) : !current && summaryData ? (
          <div
            className="flex min-h-24 items-center justify-center text-sm text-muted-foreground"
            role="status"
          >
            <Loader2 className="mr-2 size-4 animate-spin" /> 加载特性明细
          </div>
        ) : null}
      </section>
    </div>
  )
}
