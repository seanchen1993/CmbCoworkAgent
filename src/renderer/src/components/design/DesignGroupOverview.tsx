import { useEffect, useState } from "react"
import { PenTool, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { setRequirementNavigation } from "@/lib/requirement-product-store"
import { BatchControls, DesignSidebarItem, type DesignDirectory } from "./DesignSidebarItem"
import { getDesignSessionClient } from "./session-client"
import { newDesignDraft, reportDesignError } from "./use-design-workspace-controller"
import type { DesignGroupSummary, DesignSystemInfo } from "./types"
import type { DesignGroupDefaults } from "../../../../shared/managed-design-session"
import { validateDesignTitle } from "../../../../shared/design-title"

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
        </div>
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
