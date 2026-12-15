import { useState } from "react"
import { FilePlus2, FileText, Send, PanelsTopLeft } from "lucide-react"
import type { ProductOperationsData, ProductRankingMetric } from "../../../../../shared/product-mode-operations"
import { InfoHint } from "./dashboard-shared"

const PAGE_SIZE = 20

const count = (value: number): string => value.toLocaleString("zh-CN")
const percent = (value: number | null): string =>
  value == null ? "—" : `${(value * 100).toFixed(1)}%`

function Stat({
  label,
  value,
  description,
  icon: Icon,
  color,
  sub
}: {
  label: string
  value: number
  description: string
  icon: typeof FileText
  color: string
  sub?: string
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
  const maxUser = Math.max(1, ...users.map((item) => item.count))
  const maxOrg = Math.max(1, ...orgs.map((item) => item.count))
  return (
    <div className="space-y-5">
      <section className="space-y-3">
        <div className="text-sm font-semibold">需求产出</div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <Stat
            label="新建的需求个数"
            value={t.created}
            description="所选日期内成功创建的本地需求，按需求 ID 去重。"
            icon={FilePlus2}
            color="bg-blue-500"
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
            <MetricTabs value={userMetric} onChange={(metric) => { setUserMetric(metric); setUserPage(1) }} />
            <div className="mt-4 max-h-64 space-y-4 overflow-y-auto pr-2">
              {users.slice((currentUserPage - 1) * PAGE_SIZE, currentUserPage * PAGE_SIZE).map((user, index) => (
                <button
                  key={user.id}
                  type="button"
                  className="flex w-full items-center gap-2 text-left text-[11px] hover:text-primary focus-visible:rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => onUserClick(user.id)}
                  aria-label={`查看${user.name}（${user.id}）的用户 Trace 分析`}
                >
                  <span className="w-5 text-amber-600">{(currentUserPage - 1) * PAGE_SIZE + index + 1}</span>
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
            <MetricTabs value={orgMetric} onChange={(metric) => { setOrgMetric(metric); setOrgPage(1) }} />
            <div className="mt-4 max-h-64 space-y-4 overflow-y-auto pr-2">
              {orgs.slice((currentOrgPage - 1) * PAGE_SIZE, currentOrgPage * PAGE_SIZE).map((org) => (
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
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <div className="p-4 text-xs font-medium">组织明细</div>
          <table className="w-full text-xs">
            <thead className="bg-muted/40 text-muted-foreground">
              <tr>
                {[
                  ["组织", "按事件发生时的室归属分组。"],
                  ["新建需求", "成功创建的本地需求数，按需求 ID 去重。"],
                  ["形成 PRD", "首次形成规范 PRD 的需求数，按需求 ID 去重。"],
                  ["绑定原型", "绑定到需求的原型数，按原型 ID 去重。"],
                  ["发布到需求空间 3.0", "首次发布到需求空间 3.0 的需求数，按需求 ID 去重。"],
                  ["本地进入设计", "从本地需求入口建立设计关联的需求数，按需求 ID 去重。"],
                  [
                    "需求空间 3.0 进入设计",
                    "从需求空间 3.0 入口建立设计关联的需求数，按需求 ID 去重。"
                  ],
                  ["本地进入开发", "从本地需求入口建立开发关联的需求数，按需求 ID 去重。"],
                  [
                    "需求空间 3.0 进入开发",
                    "从需求空间 3.0 入口建立开发关联的需求数，按需求 ID 去重。"
                  ]
                ].map(([label, explanation]) => (
                  <th key={label} className="px-3 py-2 text-left font-medium whitespace-nowrap">
                    {label}
                    <InfoHint content={explanation} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.orgDetails.map((org) => (
                <tr key={org.name} className="border-t border-border/60">
                  <td className="px-3 py-2">{org.name}</td>
                  {(
                    [
                      "created",
                      "prd",
                      "prototypes",
                      "published",
                      "localDesign",
                      "spaceDesign",
                      "localDevelopment",
                      "spaceDevelopment"
                    ] as const
                  ).map((key) => (
                    <td key={key} className="px-3 py-2 tabular-nums">
                      {count(org[key])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}

function MetricTabs({ value, onChange }: { value: ProductRankingMetric; onChange: (value: ProductRankingMetric) => void }): React.JSX.Element {
  const tabs: Array<[ProductRankingMetric, string]> = [["created", "新建需求"], ["prd", "生成规范PRD"], ["published", "发布需求空间3.0"]]
  return (
    <div role="tablist" className="mt-3 flex flex-wrap gap-1 border-b border-border">
      {tabs.map(([metric, label]) => (
        <button key={metric} type="button" role="tab" aria-selected={value === metric} onClick={() => onChange(metric)}
          className={`px-2 py-1.5 text-[11px] ${value === metric ? "border-b-2 border-primary font-medium text-primary" : "text-muted-foreground hover:text-foreground"}`}>
          {label}
        </button>
      ))}
    </div>
  )
}

function Pagination({ page, total, onChange }: { page: number; total: number; onChange: (page: number) => void }): React.JSX.Element {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  return (
    <div className="mt-3 flex items-center justify-between border-t border-border pt-3 text-[11px] text-muted-foreground">
      <span>共 {count(total)} 条 · 每页 {PAGE_SIZE} 条</span>
      <div className="flex items-center gap-2">
        <button type="button" disabled={page <= 1} onClick={() => onChange(page - 1)} className="rounded border border-border px-2 py-1 enabled:hover:text-foreground disabled:opacity-40">上一页</button>
        <span>{page} / {pages}</span>
        <button type="button" disabled={page >= pages} onClick={() => onChange(page + 1)} className="rounded border border-border px-2 py-1 enabled:hover:text-foreground disabled:opacity-40">下一页</button>
      </div>
    </div>
  )
}
