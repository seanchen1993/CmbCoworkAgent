import { useEffect, useMemo, useState } from "react"
import { Check, Copy, FilePlus2, FileText, Send, PanelsTopLeft, ListTodo } from "lucide-react"
import type {
  LocalProductRequirementDetail,
  ProductRequirementDetail,
  ProductOperationCounts,
  ProductOperationsData,
  ProductRankingMetric,
  ProductCreationEntry
} from "../../../../../shared/product-mode-operations"
import { InfoHint } from "./dashboard-shared"

const PAGE_SIZE = 20
const DETAIL_PAGE_SIZE = 10

const detailMetrics: ReadonlyArray<
  readonly [key: keyof ProductOperationCounts, label: string, explanation: string]
> = [
  ["created", "新建需求", "成功创建的本地需求数，按需求 ID 去重。"],
  ["draftCreated", "草稿创建", "从创建草稿需求入口新建的需求数，按需求 ID 去重。"],
  ["prdCreated", "PRD 创建", "除草稿创建外的本地新建需求数（含历史需求），按需求 ID 去重。"],
  ["prd", "形成 PRD", "首次形成规范 PRD 的需求数，按需求 ID 去重。"],
  ["prototypes", "绑定原型", "绑定到需求的原型数，按原型 ID 去重。"],
  ["published", "发布到需求空间 3.0", "首次发布到需求空间 3.0 的需求数，按需求 ID 去重。"],
  ["localDesign", "本地进入设计", "从本地需求入口建立设计关联的需求数，按需求 ID 去重。"],
  [
    "spaceDesign",
    "需求空间 3.0 进入设计",
    "从需求空间 3.0 入口建立设计关联的需求数，按需求 ID 去重。"
  ],
  ["localDevelopment", "本地进入开发", "从本地需求入口建立开发关联的需求数，按需求 ID 去重。"],
  [
    "spaceDevelopment",
    "需求空间 3.0 进入开发",
    "从需求空间 3.0 入口建立开发关联的需求数，按需求 ID 去重。"
  ]
]

const count = (value: number): string => value.toLocaleString("zh-CN")
const percent = (value: number | null): string =>
  value == null ? "—" : `${(value * 100).toFixed(1)}%`

const entryLabels: Record<ProductCreationEntry, string> = {
  draft: "草稿创建",
  local: "PRD 创建"
}
const rowEntry = (row: ProductRequirementDetail): ProductCreationEntry =>
  isLocalRequirement(row) && row.creationEntry === "draft" ? "draft" : "local"

const splitCount = (value: number | undefined): string => (value == null ? "—" : count(value))

function Stat({
  label,
  value,
  description,
  icon: Icon,
  color,
  sub,
  breakdown
}: {
  label: string
  value: number
  description: string
  icon: typeof FileText
  color: string
  sub?: string
  breakdown?: string
}): React.JSX.Element {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-border bg-card px-4 py-4">
      <div className={`flex size-10 shrink-0 items-center justify-center rounded-lg ${color}`}>
        <Icon className="size-5 text-white" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <span>{label}</span>
          <InfoHint content={description} />
        </div>
        <div className="mt-1 text-xl font-semibold leading-tight">
          {count(value)}
          {sub && <span className="ml-2 text-xs font-normal text-muted-foreground">{sub}</span>}
        </div>
        {breakdown && <div className="mt-1 text-[11px] text-muted-foreground">{breakdown}</div>}
      </div>
    </div>
  )
}

function Row({
  label,
  value,
  description
}: {
  label: string
  value: number
  description: string
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-between border-t border-border/60 py-2 text-xs">
      <span className="flex items-center gap-1 text-muted-foreground">
        {label}
        <InfoHint content={description} />
      </span>
      <span className="font-semibold tabular-nums">{count(value)}</span>
    </div>
  )
}

export function ProductModeOperationsPanel({
  data,
  loading,
  error,
  onUserClick
}: {
  data: ProductOperationsData | null
  loading: boolean
  error: string | null
  onUserClick: (userId: string) => void
}): React.JSX.Element {
  const [userMetric, setUserMetric] = useState<ProductRankingMetric>("created")
  const [orgMetric, setOrgMetric] = useState<ProductRankingMetric>("created")
  const [userPage, setUserPage] = useState(1)
  const [orgPage, setOrgPage] = useState(1)
  if (loading) return <div className="p-4 text-sm text-muted-foreground">正在加载产品模式数据…</div>
  if (error)
    return (
      <div role="alert" className="p-4 text-sm text-destructive">
        {error}
      </div>
    )
  if (!data) return <div className="p-4 text-sm text-muted-foreground">暂无产品模式数据</div>
  const t = data.totals
  const users = data.usersByMetric[userMetric]
  const orgs = data.orgsByMetric[orgMetric]
  const currentUserPage = Math.min(userPage, Math.max(1, Math.ceil(users.length / PAGE_SIZE)))
  const currentOrgPage = Math.min(orgPage, Math.max(1, Math.ceil(orgs.length / PAGE_SIZE)))
  const maxUser = users[0]?.count || 1
  const maxOrg = orgs[0]?.count || 1
  return (
    <div className="space-y-5">
      {t.draftCreated === undefined && (
        <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          请重启应用加载创建入口统计。
        </div>
      )}
      <section className="space-y-3">
        <div className="text-sm font-semibold">需求产出</div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-5">
          <Stat
            label="新建的需求个数"
            value={t.created}
            description="所选日期内成功创建的本地需求，按需求 ID 去重。"
            icon={FilePlus2}
            color="bg-blue-500"
            breakdown={`草稿创建 ${splitCount(t.draftCreated)} · PRD 创建 ${splitCount(t.prdCreated)}`}
          />
          <Stat
            label="形成规范 PRD 的需求个数"
            value={t.prd}
            description="所选日期内首次形成规范 PRD 的本地需求，按需求 ID 去重。占比＝本期新建需求中，截至期末已形成规范 PRD 的需求数 ÷ 本期新建需求数。"
            icon={FileText}
            color="bg-emerald-500"
            sub={percent(t.prdOfCreated)}
          />
          <Stat
            label="发布到需求空间 3.0 的需求个数"
            value={t.published}
            description="所选日期内首次成功发布到需求空间 3.0 的本地需求，按需求 ID 去重。占比＝本期首次形成规范 PRD 的需求中，截至期末已发布的需求数 ÷ 本期首次形成规范 PRD 的需求数。"
            icon={Send}
            color="bg-teal-500"
            sub={percent(t.publishedOfPrd)}
          />
          <Stat
            label="绑定到需求的原型个数"
            value={t.prototypes}
            description="所选日期内至少成功绑定过一次的原型，按原型 ID 去重；同一需求可以绑定多个原型。解绑不抹除历史绑定。"
            icon={PanelsTopLeft}
            color="bg-violet-600"
          />
          <Stat
            label="从需求空间 3.0 发起的需求个数"
            value={data.spaceRequirementDetails.length}
            description="所选日期内从需求空间 3.0 入口在应用内产生操作记录的需求数，与下方需求空间 3.0 明细总数一致。"
            icon={ListTodo}
            color="bg-indigo-500"
          />
        </div>
        <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
          已设计原型的需求个数：{count(t.prototypeRequirements)}
          <InfoHint content="所选日期内至少有一个原型成功绑定的需求，按需求 ID 去重。" />
        </div>
      </section>
      <section className="space-y-3">
        <div className="text-sm font-semibold">需求流转情况</div>
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          <div className="rounded-xl border border-border bg-card p-4">
            <div className="flex items-center gap-1 text-xs font-medium">
              进入设计的需求个数
              <InfoHint content="从需求入口成功建立设计会话关联的需求，按需求 ID 去重；本地需求和需求空间 3.0 入口分别统计。" />
            </div>
            <div className="my-3 text-xl font-semibold">{count(t.localDesign + t.spaceDesign)}</div>
            <Row
              label="从本地需求进入"
              value={t.localDesign}
              description="从本地需求详情成功建立设计关联的需求数，按需求 ID 去重。"
            />
            <Row
              label="从需求空间 3.0 进入"
              value={t.spaceDesign}
              description="从需求空间 3.0 列表或详情成功建立设计关联的需求数，按需求 ID 去重。"
            />
          </div>
          <div className="rounded-xl border border-border bg-card p-4">
            <div className="flex items-center gap-1 text-xs font-medium">
              进入开发的需求个数
              <InfoHint content="从需求入口成功建立开发会话关联的需求，按需求 ID 去重；本地需求和需求空间 3.0 入口分别统计。" />
            </div>
            <div className="my-3 text-xl font-semibold">
              {count(t.localDevelopment + t.spaceDevelopment)}
            </div>
            <Row
              label="从本地需求进入"
              value={t.localDevelopment}
              description="从本地需求详情成功建立开发关联的需求数，按需求 ID 去重。"
            />
            <Row
              label="从需求空间 3.0 进入"
              value={t.spaceDevelopment}
              description="从需求空间 3.0 列表或详情成功建立开发关联的需求数，按需求 ID 去重。"
            />
          </div>
        </div>
      </section>
      <section className="space-y-3">
        <div className="text-sm font-semibold">需求分析</div>
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          <div className="rounded-xl border border-border bg-card p-4">
            <div className="flex items-center gap-1 text-xs font-medium">
              用户分析
              <InfoHint content="按所选日期内对应事件的需求个数排序，按需求 ID 去重，展示全部用户，每页 20 位。" />
            </div>
            <MetricTabs
              value={userMetric}
              onChange={(metric) => {
                setUserMetric(metric)
                setUserPage(1)
              }}
            />
            <div className="mt-4 max-h-64 space-y-4 overflow-y-auto pr-2">
              {users
                .slice((currentUserPage - 1) * PAGE_SIZE, currentUserPage * PAGE_SIZE)
                .map((user, index) => (
                  <button
                    key={user.id}
                    type="button"
                    className="flex w-full items-center gap-2 text-left text-[11px] hover:text-primary focus-visible:rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onUserClick(user.id)}
                    aria-label={`查看${user.name}（${user.id}）的用户 Trace 分析`}
                  >
                    <span className="w-5 text-amber-600">
                      {(currentUserPage - 1) * PAGE_SIZE + index + 1}
                    </span>
                    <span className="max-w-24 shrink-0 truncate" title={user.name}>
                      {user.name}
                    </span>
                    <span
                      className="max-w-32 shrink-0 truncate text-muted-foreground"
                      title={user.id}
                    >
                      ({user.id})
                    </span>
                    <div className="h-1 flex-1 rounded bg-muted">
                      <div
                        className="h-1 rounded bg-blue-400"
                        style={{ width: `${(user.count / maxUser) * 100}%` }}
                      />
                    </div>
                    <span className="w-10 text-right font-medium">{count(user.count)}</span>
                  </button>
                ))}
            </div>
            <Pagination page={currentUserPage} total={users.length} onChange={setUserPage} />
          </div>
          <div className="rounded-xl border border-border bg-card p-4">
            <div className="flex items-center gap-1 text-xs font-medium">
              组织分布
              <InfoHint content="按对应事件发生时的室归属，统计所选日期内的需求，按需求 ID 去重。" />
            </div>
            <MetricTabs
              value={orgMetric}
              onChange={(metric) => {
                setOrgMetric(metric)
                setOrgPage(1)
              }}
            />
            <div className="mt-4 max-h-64 space-y-4 overflow-y-auto pr-2">
              {orgs
                .slice((currentOrgPage - 1) * PAGE_SIZE, currentOrgPage * PAGE_SIZE)
                .map((org) => (
                  <div key={org.name} className="flex items-center gap-2 text-[11px]">
                    <span className="w-40 shrink-0 truncate" title={org.name}>
                      {org.name}
                    </span>
                    <div className="h-1 flex-1 rounded bg-muted">
                      <div
                        className="h-1 rounded bg-blue-400"
                        style={{ width: `${(org.count / maxOrg) * 100}%` }}
                      />
                    </div>
                    <span className="w-10 text-right font-medium">{count(org.count)}</span>
                  </div>
                ))}
            </div>
            <Pagination page={currentOrgPage} total={orgs.length} onChange={setOrgPage} />
          </div>
        </div>
        <OperationsDetailTable
          title="组织明细"
          groupLabel="组织"
          groupHint="按事件发生时的室归属分组。"
          rows={data.orgDetails}
          sortTieBreak="数量相同则按组织首次出现的顺序。"
        />
        <OperationsDetailTable
          title="用户明细"
          groupLabel="用户"
          groupHint="按事件操作人的 SAP ID 分组，不含缺少 SAP ID 的事件。"
          rows={data.userDetails}
          sortTieBreak="数量相同则按 SAP ID 升序。"
          onRowClick={onUserClick}
        />
        {data.localRequirementDetails && data.spaceRequirementDetails ? (
          <>
            <RequirementDetailsTable kind="local" rows={data.localRequirementDetails} />
            <RequirementDetailsTable kind="space" rows={data.spaceRequirementDetails} />
          </>
        ) : (
          <p className="rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground">
            当前应用未加载需求明细数据，请重启应用。
          </p>
        )}
      </section>
    </div>
  )
}

const requirementTime = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "short",
  timeStyle: "medium",
  hour12: false
})

const operationRecorded = (value: boolean): React.JSX.Element => (
  <span role="img" aria-label={value ? "有记录" : "无记录"} className="inline-flex items-center">
    {value ? (
      <Check aria-hidden="true" className="size-4 text-emerald-600 dark:text-emerald-400" />
    ) : (
      <span aria-hidden="true" className="text-muted-foreground">
        -
      </span>
    )}
  </span>
)

const isLocalRequirement = (row: ProductRequirementDetail): row is LocalProductRequirementDetail =>
  "prd" in row

function CopyRequirementName({ name }: { name: string }): React.JSX.Element {
  const [feedback, setFeedback] = useState<{ success: boolean } | null>(null)
  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(null), 1500)
    return () => window.clearTimeout(timer)
  }, [feedback])

  const copyName = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(name)
      setFeedback({ success: true })
    } catch {
      setFeedback({ success: false })
    }
  }
  const label = feedback?.success
    ? "已复制需求名称"
    : feedback
      ? "复制失败，点击重试"
      : "复制需求名称"

  return (
    <>
      <button
        type="button"
        className="rounded p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={label}
        title={label}
        onClick={() => void copyName()}
      >
        {feedback?.success ? (
          <Check aria-hidden="true" className="size-3.5 text-emerald-600 dark:text-emerald-400" />
        ) : (
          <Copy aria-hidden="true" className="size-3.5" />
        )}
      </button>
      <span role="status" className="sr-only">
        {feedback ? label : ""}
      </span>
    </>
  )
}

function RequirementDetailsTable(
  props:
    | { kind: "local"; rows: LocalProductRequirementDetail[] }
    | { kind: "space"; rows: ProductRequirementDetail[] }
): React.JSX.Element {
  const local = props.kind === "local"
  const [entryFilter, setEntryFilter] = useState<ProductCreationEntry | "all">("all")
  const rows = useMemo(
    () =>
      local && entryFilter !== "all"
        ? props.rows.filter((row) => rowEntry(row) === entryFilter)
        : props.rows,
    [local, props.rows, entryFilter]
  )
  const timeLabel = local ? "创建时间" : "最近操作时间"
  const labels = [
    local ? "创建时需求名称" : "需求名称",
    ...(local
      ? ["创建入口", "形成 PRD", "发布至 3.0", "从本地进入设计", "从本地进入开发"]
      : ["从 3.0 进入设计", "从 3.0 进入开发"]),
    "绑定原型数",
    timeLabel,
    local ? "创建人" : "最近操作人",
    local ? "创建时所属组织" : "最近操作时所属组织"
  ]
  return (
    <PaginatedDetailTable<ProductRequirementDetail>
      key={entryFilter}
      headerAction={
        local ? (
          <div className="flex flex-wrap gap-1" aria-label="筛选创建入口">
            {(["all", "draft", "local"] as const).map((entry) => (
              <button
                key={entry}
                type="button"
                aria-pressed={entryFilter === entry}
                onClick={() => setEntryFilter(entry)}
                className={`rounded-md px-2.5 py-1 text-[11px] ${entryFilter === entry ? "bg-primary/10 font-medium text-primary" : "text-muted-foreground hover:bg-muted"}`}
              >
                {entry === "all" ? "全部" : entryLabels[entry]}
              </button>
            ))}
          </div>
        ) : undefined
      }
      title={local ? "本地需求明细" : "需求空间 3.0 明细"}
      description={`按${timeLabel}从新到旧排序。动作和原型数仅统计所选期间的记录。${
        local ? "未记录创建时间的需求排在末尾。" : "仅显示在应用内有操作记录的需求。"
      }`}
      columns={labels.map((label) => ({ label }))}
      sortedBy={timeLabel}
      rows={rows}
      rowKey={(row) => row.id}
      renderCells={(row) => (
        <>
          <td className="px-3 py-2">
            <div className="flex min-w-40 items-center gap-1">
              <span
                className="max-w-64 truncate"
                title={row.name ?? (local ? "未记录创建时名称" : "未记录名称")}
              >
                {row.name ?? row.id}
              </span>
              {row.name && <CopyRequirementName name={row.name} />}
            </div>
          </td>
          {isLocalRequirement(row) && (
            <>
              <td className="px-3 py-2 whitespace-nowrap">
                <span
                  className={`rounded px-2 py-0.5 text-[11px] ${rowEntry(row) === "draft" ? "bg-blue-500/10 text-blue-600 dark:text-blue-400" : "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"}`}
                >
                  {entryLabels[rowEntry(row)]}
                </span>
              </td>
              <td className="px-3 py-2 whitespace-nowrap">{operationRecorded(row.prd)}</td>
              <td className="px-3 py-2 whitespace-nowrap">{operationRecorded(row.published)}</td>
            </>
          )}
          <td className="px-3 py-2 whitespace-nowrap">{operationRecorded(row.designed)}</td>
          <td className="px-3 py-2 whitespace-nowrap">{operationRecorded(row.developed)}</td>
          <td className="px-3 py-2 tabular-nums">{count(row.prototypes)}</td>
          <td className="px-3 py-2 whitespace-nowrap">
            {row.time ? requirementTime.format(new Date(row.time)) : "未记录"}
          </td>
          <td className="px-3 py-2 whitespace-nowrap">{row.user ?? "未记录"}</td>
          <td className="px-3 py-2 whitespace-nowrap">{row.org ?? "未记录"}</td>
        </>
      )}
    />
  )
}

function OperationsDetailTable({
  title,
  groupLabel,
  groupHint,
  rows,
  sortTieBreak,
  onRowClick
}: {
  title: string
  groupLabel: string
  groupHint: string
  rows: ReadonlyArray<ProductOperationCounts & { name: string; id?: string }>
  sortTieBreak: string
  onRowClick?: (id: string) => void
}): React.JSX.Element {
  return (
    <PaginatedDetailTable
      title={title}
      description={"按新建需求数从高到低排序。" + sortTieBreak}
      columns={[
        { label: groupLabel, hint: groupHint },
        ...detailMetrics.map(([, label, hint]) => ({ label, hint }))
      ]}
      sortedBy={detailMetrics[0][1]}
      rows={rows}
      rowKey={({ id, name }) => id ?? name}
      renderCells={(row) => {
        const { id, name } = row
        const label = id && id !== name ? name + "（" + id + "）" : name
        return (
          <>
            <td className="px-3 py-2 whitespace-nowrap">
              {id && onRowClick ? (
                <button
                  type="button"
                  className="text-left text-primary hover:underline focus-visible:underline"
                  onClick={() => onRowClick(id)}
                >
                  {label}
                </button>
              ) : (
                label
              )}
            </td>
            {detailMetrics.map(([metric]) => (
              <td key={metric} className="px-3 py-2 tabular-nums">
                {splitCount(row[metric])}
              </td>
            ))}
          </>
        )
      }}
    />
  )
}

function PaginatedDetailTable<Row>({
  title,
  description,
  columns,
  sortedBy,
  rows,
  rowKey,
  renderCells,
  headerAction
}: {
  title: string
  description: string
  columns: ReadonlyArray<{ label: string; hint?: string }>
  sortedBy: string
  rows: readonly Row[]
  rowKey: (row: Row) => string
  renderCells: (row: Row) => React.ReactNode
  headerAction?: React.ReactNode
}): React.JSX.Element {
  const [page, setPage] = useState(1)
  const currentPage = Math.min(page, Math.max(1, Math.ceil(rows.length / DETAIL_PAGE_SIZE)))
  const visibleRows = rows.slice(
    (currentPage - 1) * DETAIL_PAGE_SIZE,
    currentPage * DETAIL_PAGE_SIZE
  )
  return (
    <section aria-label={title} className="rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 p-4">
        <div className="space-y-1">
          <h3 className="text-xs font-medium">{title}</h3>
          <p className="text-[11px] text-muted-foreground">{description}</p>
        </div>
        {headerAction}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-muted/40 text-muted-foreground">
            <tr>
              {columns.map(({ label, hint }) => (
                <th
                  key={label}
                  scope="col"
                  aria-sort={label === sortedBy ? "descending" : undefined}
                  className="px-3 py-2 text-left font-medium whitespace-nowrap"
                >
                  {label}
                  {hint && <InfoHint content={hint} />}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row) => (
              <tr key={rowKey(row)} className="border-t border-border/60">
                {renderCells(row)}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr className="border-t border-border/60">
                <td
                  colSpan={columns.length}
                  className="px-3 py-6 text-center text-muted-foreground"
                >
                  暂无{title}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {rows.length > 0 && (
        <div className="px-3 pb-3">
          <Pagination
            page={currentPage}
            total={rows.length}
            pageSize={DETAIL_PAGE_SIZE}
            onChange={setPage}
          />
        </div>
      )}
    </section>
  )
}

function MetricTabs({
  value,
  onChange
}: {
  value: ProductRankingMetric
  onChange: (value: ProductRankingMetric) => void
}): React.JSX.Element {
  const tabs: Array<[ProductRankingMetric, string]> = [
    ["created", "新建需求"],
    ["prd", "生成规范PRD"],
    ["published", "发布需求空间3.0"]
  ]
  return (
    <div role="tablist" className="mt-3 flex flex-wrap gap-1 border-b border-border">
      {tabs.map(([metric, label]) => (
        <button
          key={metric}
          type="button"
          role="tab"
          aria-selected={value === metric}
          onClick={() => onChange(metric)}
          className={`px-2 py-1.5 text-[11px] ${value === metric ? "border-b-2 border-primary font-medium text-primary" : "text-muted-foreground hover:text-foreground"}`}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

function Pagination({
  page,
  total,
  pageSize = PAGE_SIZE,
  onChange
}: {
  page: number
  total: number
  pageSize?: number
  onChange: (page: number) => void
}): React.JSX.Element {
  const pages = Math.max(1, Math.ceil(total / pageSize))
  return (
    <div className="mt-3 flex items-center justify-between border-t border-border pt-3 text-[11px] text-muted-foreground">
      <span>
        共 {count(total)} 条 · 每页 {pageSize} 条
      </span>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={page <= 1}
          onClick={() => onChange(page - 1)}
          className="rounded border border-border px-2 py-1 enabled:hover:text-foreground disabled:opacity-40"
        >
          上一页
        </button>
        <span>
          {page} / {pages}
        </span>
        <button
          type="button"
          disabled={page >= pages}
          onClick={() => onChange(page + 1)}
          className="rounded border border-border px-2 py-1 enabled:hover:text-foreground disabled:opacity-40"
        >
          下一页
        </button>
      </div>
    </div>
  )
}
