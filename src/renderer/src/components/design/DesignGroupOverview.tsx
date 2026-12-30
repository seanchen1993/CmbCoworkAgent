import { useEffect, useRef, useState } from "react"
import { PenTool, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { setRequirementNavigation } from "@/lib/requirement-product-store"
import { BatchControls, DesignSidebarItem, type DesignDirectory } from "./DesignSidebarItem"
import { getDesignSessionClient } from "./session-client"
import { newDesignDraft, openDesignSession, reportDesignError } from "./use-design-workspace-controller"
import type { DesignGroupSummary, DesignSystemInfo } from "./types"
import type { DesignGroupDefaults } from "../../../../shared/managed-design-session"
import { validateDesignTitle } from "../../../../shared/design-title"
import type { DesignGroupFlowMap } from "../../../../shared/design-group-flow"

function pageRoleLabel(role: string): string {
  if (role === "guide") return "操作说明"
  if (role === "insight") return "设计洞察"
  if (role === "screen") return "主页面"
  if (role === "modal") return "弹层"
  if (role === "canvas") return "画布"
  return role
}

export function GroupTitle({ group }: { group: DesignGroupSummary }) {
  const [name, edit] = useState<string | null>(null)
  if (name === null)
    return (
      <button className="truncate" title="重命名分组" onClick={() => edit(group.title)}>
        {group.title}
      </button>
    )
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void Promise.resolve()
          .then(() =>
            getDesignSessionClient().renameGroup({
              id: group.id,
              title: validateDesignTitle(name),
              expectedTitle: group.title
            })
          )
          .then(() => edit(null))
          .catch(reportDesignError)
      }}
    >
      <Input
        autoFocus
        aria-label="分组名称"
        value={name}
        onChange={(event) => edit(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") edit(null)
        }}
      />
    </form>
  )
}

export function GroupDefaultsEditor({
  defaults,
  update
}: {
  defaults: DesignGroupDefaults
  update: (value: DesignGroupDefaults) => void
}) {
  const [systems, setSystems] = useState<DesignSystemInfo[]>([])
  const [models, setModels] = useState<{ id: string; name: string }[]>([])
  useEffect(() => {
    void window.api.design.listSystems().then(setSystems).catch(reportDesignError)
    void (async () => {
      const catalog = await window.api.models.getCatalog?.()
      setModels(catalog?.models ?? (await window.api.models.list()))
    })().catch(reportDesignError)
  }, [])
  const context = defaults.defaultRequirementContext
  const field = "mt-1 block h-9 w-full rounded-md border bg-background px-2"
  return (
    <div className="grid gap-3 text-sm">
      <label>
        默认设计系统
        <select
          className={field}
          value={defaults.defaultDesignSystemId ?? ""}
          onChange={(e) => update({ ...defaults, defaultDesignSystemId: e.target.value || null })}
        >
          <option value="">不指定</option>
          {systems
            .filter((s) => !s.removedFromPicker)
            .map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
        </select>
      </label>
      <div>
        默认保存目录
        <button
          type="button"
          className={field + " truncate text-left"}
          onClick={async () => {
            const path = (await window.api.file.selectDirectory({ title: "选择默认保存目录" }))
              .filePaths[0]
            if (path) update({ ...defaults, defaultWorkspaceParentPath: path })
          }}
        >
          {defaults.defaultWorkspaceParentPath || "选择目录"}
        </button>
        {defaults.defaultWorkspaceParentPath && (
          <button
            type="button"
            onClick={() => update({ ...defaults, defaultWorkspaceParentPath: null })}
          >
            清除目录
          </button>
        )}
      </div>
      <label>
        默认模型
        <select
          className={field}
          value={defaults.defaultModelId ?? ""}
          onChange={(e) => update({ ...defaults, defaultModelId: e.target.value || null })}
        >
          <option value="">使用上次选择</option>
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        默认输出格式
        <select
          className={field}
          value={defaults.defaultOutputMode}
          onChange={(e) =>
            update({
              ...defaults,
              defaultOutputMode: e.target.value === "vector" ? "vector" : "html"
            })
          }
        >
          <option value="html">HTML</option>
          <option value="vector">矢量图</option>
        </select>
      </label>
      <fieldset className="grid gap-2">
        <legend>参考需求（仅预填）</legend>
        {(["requirementId", "title", "summary"] as const).map((key, i) => (
          <Input
            key={key}
            aria-label={["需求 ID", "需求标题", "需求摘要"][i]}
            placeholder={["需求 ID", "需求标题", "需求摘要"][i]}
            value={context?.[key] ?? ""}
            onChange={(event) => {
              const value = { requirementId: "", title: "", ...context, [key]: event.target.value }
              update({
                ...defaults,
                defaultRequirementContext: Object.values(value).some(Boolean) ? value : null
              })
            }}
          />
        ))}
      </fieldset>
    </div>
  )
}

export function DesignGroupOverview({
  directory,
  group,
  systems,
  onCanvas,
  busy
}: {
  directory: DesignDirectory
  group: DesignGroupSummary
  systems: DesignSystemInfo[]
  onCanvas: () => void
  busy: boolean
}) {
  const items = directory.sessions.filter((s) => s.groupId === group.id)
  const context = group.defaultRequirementContext
  const [exporting, setExporting] = useState<"zip" | "folder" | null>(null)
  const [exportError, setExportError] = useState("")
  const [failedExport, setFailedExport] = useState<"zip" | "folder" | null>(null)
  const [flow, setFlow] = useState<DesignGroupFlowMap | null>(null)
  const [flowLoading, setFlowLoading] = useState(false)
  const [flowError, setFlowError] = useState("")
  const flowRequest = useRef(0)
  useEffect(() => {
    const request = ++flowRequest.current
    let cancelled = false
    setFlowLoading(true)
    setFlowError("")
    void getDesignSessionClient()
      .getGroupFlowMap(group.id)
      .then((map) => {
        if (!cancelled && request === flowRequest.current && map.groupId === group.id) setFlow(map)
      })
      .catch((error) => {
        if (!cancelled) setFlowError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (!cancelled) setFlowLoading(false)
      })
    return () => { cancelled = true }
  }, [group.id, items.length])
  const exportGroup = async (format: "zip" | "folder") => {
    setExporting(format)
    setExportError("")
    setFailedExport(null)
    try {
      const result = format === "zip"
        ? await getDesignSessionClient().exportGroupZip({ groupId: group.id })
        : await getDesignSessionClient().exportGroupFolder({ groupId: group.id })
      if (!result.success && !result.canceled) {
        setExportError(result.error || "导出失败")
        setFailedExport(format)
      }
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error))
    } finally {
      setExporting(null)
    }
  }
  return (
    <section data-testid="design-workspace" className="min-h-0 flex-1 overflow-auto bg-background">
      <div className="mx-auto max-w-4xl space-y-6 px-6 py-10 text-sm">
        <h1 className="break-words text-2xl font-semibold">{group.title}</h1>
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 rounded-xl border p-5 [&_dt]:text-muted-foreground">
          <dt>默认设计系统</dt>
          <dd>
            {systems.find((s) => s.id === group.defaultDesignSystemId)?.name ||
              group.defaultDesignSystemId ||
              "未指定"}
          </dd>
          <dt>保存目录</dt>
          <dd className="break-all">{group.defaultWorkspaceParentPath || "默认位置"}</dd>
          <dt>参考需求</dt>
          <dd>
            {context ? (
              <button
                className="text-left text-primary"
                onClick={() =>
                  setRequirementNavigation({
                    target: "requirement",
                    requirementId: context.requirementId
                  })
                }
              >
                {context.title} · {context.summary || context.requirementId}
              </button>
            ) : (
              "未指定"
            )}
          </dd>
          <dt>设计</dt>
          <dd>
            {items.length} 项 · {group.approvalCount} 待审批 · {group.runningCount} 运行中 ·{" "}
            {group.unreadCount} 未读
          </dd>
          <dt>最近活动</dt>
          <dd>{new Date(group.lastActivityAt).toLocaleString()}</dd>
        </dl>
        <div className="flex flex-wrap gap-2">
          <Button aria-label="在分组中新建设计" onClick={() => void newDesignDraft(group)}>
            <Plus size={14} />
            新建设计
          </Button>
          <Button disabled={busy} variant="outline" onClick={onCanvas}>
            <PenTool size={14} />
            {busy ? "正在打开画布…" : "新建空白画布"}
          </Button>
          <Button disabled={Boolean(exporting)} variant="outline" onClick={() => void exportGroup("zip")}>
            {exporting === "zip" ? "正在导出 ZIP…" : "导出组 ZIP"}
          </Button>
          <Button disabled={Boolean(exporting)} variant="outline" onClick={() => void exportGroup("folder")}>
            {exporting === "folder" ? "正在导出目录…" : "导出离线目录"}
          </Button>
        </div>
        {exportError && (
          <div className="flex items-center gap-2 text-xs text-destructive">
            <span>{exportError}</span>
            {failedExport && (
              <Button variant="ghost" size="sm" onClick={() => void exportGroup(failedExport)}>
                重试
              </Button>
            )}
          </div>
        )}
        <section className="rounded-xl border p-4" aria-label="设计组流程图">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-medium">页面流程图</h2>
            {flowLoading && <span className="text-xs text-muted-foreground">加载中…</span>}
          </div>
          {flowError && <p className="text-xs text-destructive">{flowError}</p>}
          {!flowLoading && !flowError && flow && (
            <div className="grid gap-3">
              <svg viewBox={`0 0 ${Math.max(640, flow.nodes.length * 220)} 180`} className="h-44 w-full" role="img" aria-label="设计组页面流程">
                <defs><marker id={`design-flow-arrow-${group.id}`} markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto"><path d="M0,0 L0,6 L7,3 z" fill="currentColor" /></marker></defs>
                {flow.edges.map((edge, index) => {
                  const from = flow.nodes.findIndex((node) => node.sessionId === edge.fromSessionId)
                  const to = flow.nodes.findIndex((node) => node.sessionId === edge.toSessionId)
                  if (from < 0 || to < 0) return null
                  const x1 = 100 + from * 210
                  const x2 = 100 + to * 210
                  const label = [edge.label, edge.search, edge.hash].filter(Boolean).join(" ")
                  const middle = (x1 + x2) / 2
                  return (
                    <g key={`${edge.fromSessionId}-${edge.toSessionId}-${index}`}>
                      <path d={`M${x1} 76 C${middle} 30,${middle} 30,${x2} 76`} fill="none" stroke="currentColor" markerEnd={`url(#design-flow-arrow-${group.id})`} />
                      {label && <text x={middle} y="28" textAnchor="middle" className="fill-muted-foreground text-[10px]">{label}</text>}
                    </g>
                  )
                })}
              </svg>
              <div
                className="grid min-w-max gap-2 overflow-x-auto"
                style={{ gridTemplateColumns: `repeat(${Math.max(1, flow.nodes.length)}, minmax(180px, 1fr))` }}
              >
                {flow.nodes.map((node) => (
                  <button key={node.sessionId} type="button" className="rounded-lg border p-3 text-left hover:border-primary" onClick={() => void openDesignSession(node.sessionId)}>
                    <div className="flex items-center justify-between gap-2"><strong className="truncate">{node.title}</strong><span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">{pageRoleLabel(node.pageRole)}</span></div>
                    <div className="mt-1 truncate text-xs text-muted-foreground">{node.routePath}</div>
                    {node.brokenLinks.length > 0 && <div className="mt-1 text-xs text-destructive">⚠ {node.brokenLinks.join("、")}</div>}
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
        {flow && flow.nodes.length > 0 && (
          <section className="grid gap-4" aria-label="分组独立页面">
            {(["screen", "guide", "insight"] as const).map((role) => {
              const nodes = flow.nodes.filter((node) => node.pageRole === role)
              if (!nodes.length) return null
              return (
                <div key={role} className="rounded-xl border p-4">
                  <h2 className="mb-3 font-medium">{pageRoleLabel(role)}</h2>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {nodes.map((node) => (
                      <button key={node.sessionId} type="button" className="rounded-lg border p-3 text-left hover:border-primary" onClick={() => void openDesignSession(node.sessionId)}>
                        <strong className="block truncate">{node.title}</strong>
                        <span className="mt-1 block truncate text-xs text-muted-foreground">{node.routePath}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )
            })}
          </section>
        )}
        <BatchControls directory={directory} ids={items.map((item) => item.id)} />
        {items.length ? (
          items.map((item) => (
            <DesignSidebarItem key={item.id} item={item} directory={directory} overview />
          ))
        ) : (
          <p className="rounded-xl border border-dashed p-8 text-center text-muted-foreground">
            分组中暂无设计
          </p>
        )}
        <div className="flex flex-wrap gap-4 border-t pt-4 text-xs">
          <button onClick={() => directory.act({ kind: "dissolve", group })}>解散分组</button>
          <button
            className="rounded-sm bg-destructive/10 px-2 py-1 text-foreground hover:bg-destructive/15"
            onClick={() => directory.act({ kind: "cascade", group })}
          >
            删除分组及全部设计
          </button>
        </div>
      </div>
    </section>
  )
}
