import {
  AlertCircle,
  CheckCircle2,
  FileCheck2,
  FilePlus2,
  Layers3,
  Loader2,
  Palette,
  Play,
  RotateCcw,
  Square,
  Upload,
  WandSparkles,
  XCircle
} from "lucide-react"
import type { LucideIcon } from "lucide-react"
import { useState } from "react"
import type {
  DesignOperationCounts,
  DesignOperationsData,
  DesignOrgDetail,
  DesignSessionDetail,
  DesignUserDetail
} from "../../../../../shared/design-mode-operations"
import { InfoHint } from "./dashboard-shared"

const number = (value: number): string => value.toLocaleString("zh-CN")

const SOURCE_LABELS: Record<string, string> = {
  blank_canvas: "空白画布",
  prompt: "自然语言设计",
  import_html: "HTML 导入",
  import_url: "网页导入",
  fig: "Fig 导入",
  pixso_zip: "Pixso 导入",
  dom_import: "网页导入",
  group_expansion: "关联页面"
}
const ENTRY_LABELS: Record<string, string> = {
  local_requirement: "本地需求",
  requirement_space: "需求空间 3.0",
  independent: "独立设计"
}
const readable = (value: string | null | undefined, labels: Record<string, string>): string =>
  value ? (labels[value] ?? value) : "-"

function PaginationControls({
  page,
  pageSize,
  total,
  onPageChange,
  label
}: {
  page: number
  pageSize: number
  total: number
  onPageChange: (page: number) => void
  label: string
}): React.JSX.Element | null {
  const pages = Math.max(1, Math.ceil(total / pageSize))
  if (pages <= 1) return null
  return (
    <nav
      aria-label={label}
      className="mt-3 flex items-center justify-end gap-2 text-[11px] text-muted-foreground"
    >
      <span>
        第 {page + 1} / {pages} 页
      </span>
      <button
        type="button"
        className="rounded-md border border-border px-2 py-1 transition-colors hover:bg-muted disabled:opacity-40"
        disabled={page <= 0}
        onClick={() => onPageChange(page - 1)}
      >
        上一页
      </button>
      <button
        type="button"
        className="rounded-md border border-border px-2 py-1 transition-colors hover:bg-muted disabled:opacity-40"
        disabled={page >= pages - 1}
        onClick={() => onPageChange(page + 1)}
      >
        下一页
      </button>
    </nav>
  )
}

function Stat({
  label,
  value,
  hint,
  icon: Icon,
  color,
  sub,
  breakdown
}: {
  label: string
  value: number | string
  hint: string
  icon: LucideIcon
  color: string
  sub?: string
  breakdown?: string
}): React.JSX.Element {
  return (
    <div className="flex min-w-0 items-center gap-3 rounded-xl border border-border bg-card px-4 py-4">
      <div className={`flex size-10 shrink-0 items-center justify-center rounded-lg ${color}`}>
        <Icon aria-hidden="true" className="size-5 text-white" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <span className="truncate">{label}</span>
          <InfoHint content={hint} />
        </div>
        <div className="mt-1 text-xl font-semibold leading-tight tabular-nums">
          {typeof value === "number" ? number(value) : value}
          {sub && <span className="ml-2 text-xs font-normal text-muted-foreground">{sub}</span>}
        </div>
        {breakdown && (
          <div className="mt-1 truncate text-[11px] text-muted-foreground">{breakdown}</div>
        )}
      </div>
    </div>
  )
}

function RankingCard({
  title,
  rows,
  onUserClick,
  label
}: {
  title: string
  rows: Array<{ id?: string; name: string; count: number }>
  onUserClick?: (id: string) => void
  label: string
}): React.JSX.Element {
  const pageSize = 10
  const [page, setPage] = useState(0)
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize))
  const safePage = Math.min(page, pageCount - 1)
  const visibleRows = rows.slice(safePage * pageSize, (safePage + 1) * pageSize)
  const max = Math.max(1, rows[0]?.count ?? 0)
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center gap-1 text-xs font-medium">
        {title}
        <InfoHint content="按设计会话数从高到低排序，展示当前范围内的全部数据。" />
      </div>
      <div className="mt-4 max-h-64 space-y-4 overflow-y-auto pr-2">
        {visibleRows.length ? (
          visibleRows.map((row, index) => (
            <button
              key={row.id ?? row.name}
              type="button"
              className="flex w-full items-center gap-2 text-left text-[11px] hover:text-primary focus-visible:rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
              onClick={() => row.id && onUserClick?.(row.id)}
              disabled={!row.id || !onUserClick}
            >
              <span className="w-5 shrink-0 text-amber-600">{safePage * pageSize + index + 1}</span>
              <span className="max-w-32 shrink-0 truncate" title={row.name}>
                {row.name}
              </span>
              {row.id && (
                <span className="max-w-28 shrink-0 truncate text-muted-foreground" title={row.id}>
                  ({row.id})
                </span>
              )}
              <div className="h-1 flex-1 rounded bg-muted">
                <div
                  className="h-1 rounded bg-blue-400 transition-[width]"
                  style={{ width: `${(row.count / max) * 100}%` }}
                />
              </div>
              <span className="w-10 text-right font-medium tabular-nums">{number(row.count)}</span>
            </button>
          ))
        ) : (
          <div className="py-6 text-center text-xs text-muted-foreground">暂无数据</div>
        )}
      </div>
      <PaginationControls
        page={safePage}
        pageSize={pageSize}
        total={rows.length}
        onPageChange={setPage}
        label={`${label}排行分页`}
      />
    </div>
  )
}

const detailColumns: ReadonlyArray<readonly [keyof DesignOperationCounts, string]> = [
  ["sessions", "会话"],
  ["runs", "运行"],
  ["completedRuns", "完成"],
  ["failedRuns", "失败"],
  ["cancelledRuns", "停止"],
  ["interruptedRuns", "中断"],
  ["imports", "导入"],
  ["newSessionImports", "新建导入"],
  ["insertExistingImports", "插入导入"],
  ["artifacts", "产物"]
]

function OperationDetailTable({
  title,
  rows,
  onUserClick
}: {
  title: string
  rows: Array<DesignUserDetail | DesignOrgDetail>
  onUserClick?: (id: string) => void
}): React.JSX.Element {
  const pageSize = 10
  const [page, setPage] = useState(0)
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize))
  const safePage = Math.min(page, pageCount - 1)
  const visibleRows = rows.slice(safePage * pageSize, (safePage + 1) * pageSize)
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="border-b border-border px-4 py-3">
        <h3 className="text-sm font-semibold">{title}</h3>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[860px] text-left text-xs">
          <thead className="bg-muted/40 text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">{onUserClick ? "用户" : "组织"}</th>
              {detailColumns.map(([key, label]) => (
                <th key={key} className="px-3 py-2 text-right font-medium">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.length ? (
              visibleRows.map((row) => (
                <tr key={"id" in row ? row.id : row.name} className="border-t border-border/60">
                  <td className="px-3 py-2">
                    {onUserClick && "id" in row ? (
                      <button
                        type="button"
                        className="text-left hover:text-primary hover:underline"
                        onClick={() => onUserClick(row.id)}
                      >
                        {row.name} <span className="text-muted-foreground">({row.id})</span>
                      </button>
                    ) : (
                      row.name
                    )}
                  </td>
                  {detailColumns.map(([key]) => (
                    <td key={key} className="px-3 py-2 text-right tabular-nums">
                      {number(row[key])}
                    </td>
                  ))}
                </tr>
              ))
            ) : (
              <tr>
                <td
                  colSpan={detailColumns.length + 1}
                  className="p-6 text-center text-muted-foreground"
                >
                  暂无数据
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="px-4 pb-3">
        <PaginationControls
          page={safePage}
          pageSize={pageSize}
          total={rows.length}
          onPageChange={setPage}
          label={`${title}分页`}
        />
      </div>
    </section>
  )
}

function SessionTable({ rows }: { rows: DesignSessionDetail[] }): React.JSX.Element {
  const pageSize = 20
  const [page, setPage] = useState(0)
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize))
  const safePage = Math.min(page, pageCount - 1)
  const visibleRows = rows.slice(safePage * pageSize, (safePage + 1) * pageSize)
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="border-b border-border px-4 py-3">
        <div className="flex items-center gap-1 text-sm font-semibold">
          设计会话明细
          <InfoHint content="只展示安全元数据，不展示提示词、HTML、附件内容或绝对路径。" />
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[960px] text-left text-xs">
          <thead className="bg-muted/40 text-muted-foreground">
            <tr>
              {[
                "会话",
                "时间",
                "用户",
                "组织",
                "会话类型",
                "来源",
                "进入方式",
                "需求归因",
                "运行",
                "产物",
                "状态"
              ].map((label) => (
                <th key={label} className="px-3 py-2 font-medium">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.length ? (
              visibleRows.map((row) => (
                <tr key={row.id} className="border-t border-border/60">
                  <td className="px-3 py-2 font-mono">{row.id}</td>
                  <td className="px-3 py-2">{row.time || "-"}</td>
                  <td className="px-3 py-2">{row.user || "-"}</td>
                  <td className="px-3 py-2">{row.org || "-"}</td>
                  <td className="px-3 py-2">
                    {readable(row.sessionKind, {
                      canvas: "画布",
                      prompt: "提示词",
                      import: "导入",
                      group: "关联页面"
                    })}
                  </td>
                  <td className="px-3 py-2">{readable(row.sourceKind, SOURCE_LABELS)}</td>
                  <td className="px-3 py-2">{readable(row.entrySurface, ENTRY_LABELS)}</td>
                  <td className="px-3 py-2">
                    {readable(row.requirementAttribution, ENTRY_LABELS)}
                  </td>
                  <td className="px-3 py-2 tabular-nums">{number(row.runs)}</td>
                  <td className="px-3 py-2 tabular-nums">{number(row.artifacts)}</td>
                  <td className="px-3 py-2">{row.deleted ? "已删除" : "正常"}</td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={11} className="p-6 text-center text-muted-foreground">
                  暂无数据
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="px-4 pb-3">
        <PaginationControls
          page={safePage}
          pageSize={pageSize}
          total={rows.length}
          onPageChange={setPage}
          label="设计会话明细分页"
        />
      </div>
    </section>
  )
}

export function DesignModeOperationsPanel({
  data,
  loading,
  error,
  openUserDetail
}: {
  data: DesignOperationsData | null
  loading: boolean
  error: string | null
  openUserDetail?: (sapId: string) => void
}): React.JSX.Element {
  if (loading) {
    return (
      <div className="flex min-h-[360px] items-center justify-center text-muted-foreground">
        <Loader2 className="mr-2 size-5 animate-spin" />
        加载中…
      </div>
    )
  }
  if (error) {
    return (
      <div
        role="alert"
        className="flex min-h-[240px] items-center justify-center gap-2 text-status-critical"
      >
        <AlertCircle className="size-4" />
        {error}
      </div>
    )
  }
  if (!data) return <div className="p-8 text-muted-foreground">暂无设计模式数据</div>

  const runCards: Array<readonly [string, number, string, LucideIcon, string]> = [
    ["运行失败", data.totals.failedRuns, "生成失败的运行。", XCircle, "bg-rose-500"],
    ["主动停止", data.totals.cancelledRuns, "用户主动停止的运行。", Square, "bg-slate-500"],
    [
      "启动恢复中断",
      data.totals.interruptedRuns,
      "应用恢复时标记为中断的运行。",
      RotateCcw,
      "bg-amber-500"
    ]
  ]
  const sourceModes = data.sourceModes
  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <div className="text-sm font-semibold">设计产出</div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-6">
          <Stat
            label="新建设计会话"
            value={data.totals.sessions}
            hint="成功持久化的新设计会话，按会话 ID 去重。"
            icon={FilePlus2}
            color="bg-blue-500"
          />
          <Stat
            label="设计运行次数"
            value={data.totals.runs}
            hint="已持久化启动的设计运行，按会话、运行 ID 去重。"
            icon={Play}
            color="bg-emerald-500"
          />
          <Stat
            label="导入完成会话"
            value={data.totals.imports}
            hint="成功完成的外部导入，按会话、任务、命令和导入模式去重。"
            icon={Upload}
            color="bg-teal-500"
          />
          <Stat
            label="新建会话导入"
            value={data.totals.newSessionImports}
            hint="导入创建新设计会话的次数。"
            icon={WandSparkles}
            color="bg-violet-600"
          />
          <Stat
            label="插入已有会话"
            value={data.totals.insertExistingImports}
            hint="导入插入已有设计会话的次数。"
            icon={Layers3}
            color="bg-indigo-500"
          />
          <Stat
            label="提交设计产物"
            value={data.totals.artifacts}
            hint="成功提交的设计产物修订，按会话和产物修订号去重。"
            icon={FileCheck2}
            color="bg-orange-500"
          />
        </div>
      </section>

      <section className="space-y-3">
        <div className="text-sm font-semibold">设计流转</div>
        <div className="text-xs text-muted-foreground">
          当前版本统计上游需求进入方式，导出与代码生成作为后续确认点，暂不计入流转卡片。
        </div>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <Stat
            label="从本地需求进入"
            value={data.totals.localRequirement}
            hint="带有 local_requirement 归因的设计会话。"
            icon={FilePlus2}
            color="bg-blue-500"
          />
          <Stat
            label="从需求空间 3.0 进入"
            value={data.totals.requirementSpace}
            hint="带有 requirement_space 归因的设计会话。"
            icon={Layers3}
            color="bg-teal-500"
          />
          <Stat
            label="独立设计进入"
            value={data.totals.independent}
            hint="没有上游需求归因的设计会话。"
            icon={Palette}
            color="bg-violet-600"
          />
        </div>
      </section>

      <section className="space-y-3">
        <div className="text-sm font-semibold">生成运行结果</div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-5">
          <Stat
            label="完成运行"
            value={data.totals.completedRuns}
            hint="生成成功的运行，按会话、运行 ID 和事件名去重。"
            icon={CheckCircle2}
            color="bg-emerald-500"
          />
          <Stat
            label="运行成功率"
            value={
              data.totals.runs
                ? `${((data.totals.completedRuns / data.totals.runs) * 100).toFixed(1)}%`
                : "—"
            }
            hint="完成运行数除以启动运行数。没有运行时显示 —。"
            icon={CheckCircle2}
            color="bg-blue-500"
          />
          {runCards.map(([label, value, hint, icon, color]) => (
            <Stat key={label} label={label} value={value} hint={hint} icon={icon} color={color} />
          ))}
        </div>
      </section>

      <section className="space-y-3">
        <div className="text-sm font-semibold">来源方式分析</div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {sourceModes.length ? (
            sourceModes.map((row, index) => (
              <Stat
                key={row.name}
                label={readable(row.name, SOURCE_LABELS)}
                value={row.count}
                hint="按设计会话的安全来源类型统计。"
                icon={index % 2 ? Upload : Palette}
                color={index % 2 ? "bg-indigo-500" : "bg-cyan-500"}
              />
            ))
          ) : (
            <div className="rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground">
              暂无来源数据
            </div>
          )}
        </div>
      </section>

      <section className="space-y-3">
        <div className="text-sm font-semibold">用户 / 组织排行</div>
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          <RankingCard title="用户" rows={data.users} onUserClick={openUserDetail} label="用户" />
          <RankingCard title="组织" rows={data.orgs} label="组织" />
        </div>
      </section>

      <OperationDetailTable title="组织明细" rows={data.orgDetails} />
      <OperationDetailTable title="用户明细" rows={data.userDetails} onUserClick={openUserDetail} />
      <SessionTable rows={data.sessionDetails} />
    </div>
  )
}
