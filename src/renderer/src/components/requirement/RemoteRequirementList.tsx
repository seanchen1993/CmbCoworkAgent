import { Fragment, useEffect, useMemo, useState } from "react"
import { useShallow } from "zustand/react/shallow"
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Code2,
  ExternalLink,
  FileText,
  Info,
  Loader2,
  EllipsisVertical,
  MoreHorizontal,
  PanelsTopLeft,
  RotateCcw,
  Sparkles
} from "lucide-react"
import { toast } from "sonner"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { cn } from "@/lib/utils"
import { systemTagToneClass } from "@/lib/requirement-system-tag-tone"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { RequirementStatusTags } from "./RequirementStatusTags"
import { readStoredRequirementPersona } from "./requirement-persona"
import {
  getRequirementConversationThreadIds,
  type RequirementRecord,
  type RequirementUser
} from "./requirement-data"
import { useAppStore } from "@/lib/store"
import { useAllStreamLoadingStates, useThreadStateSummaries } from "@/lib/thread-context"
import { getRequirementDevelopmentMetadata } from "@/lib/requirement-development"
import { useRequirementProductStore } from "@/lib/requirement-product-store"

export type RemoteResetTarget = "requirement" | "design" | "development"

export type RemoteFeature = {
  subjSrlId: string
  featureId: string
  featureNm: string
  sysNm?: string
  reqDocUrl?: string | null
  versionMonth?: string | null
  flwPsnId?: string | null
  flwPsnNm?: string | null
  busPerId?: string | null
  busPerNm?: string | null
  pmId?: string | null
  pmNm?: string | null
  baId?: string | null
  baNm?: string | null
  tmId?: string | null
  tmNm?: string | null
  testerId?: string | null
  testNm?: string | null
}

const mockRows: RemoteFeature[] = Array.from({ length: 23 }, (_, index) => ({
  subjSrlId: `2024051014003368948${String(index).padStart(2, "0")}`,
  featureId: `SFmock${index + 1}`,
  featureNm:
    index === 0
      ? "【工作管理】新增薪福通灵活就业代发功能管理"
      : `【远端特性】需求示例 ${index + 1}`,
  sysNm: "市场W+",
  reqDocUrl: index === 0 ? null : `https://doc.cmbchina.com/f/v?id=mock_${index + 1}`,
  versionMonth: "2026-11",
  flwPsnId: "01998273",
  flwPsnNm: "张伟",
  busPerId: "01177620",
  busPerNm: "陈继晓",
  baId: "80354992",
  baNm: "江燕芝",
  tmId: "80319167",
  tmNm: "蒲秋宇"
}))

export function remoteFeatureRelationId(feature: RemoteFeature): string {
  return `remote:${feature.featureId}`
}

function documentUrl(value?: string | null): string {
  const match = value?.match(/https?:\/\/[^\s)\]]+/)
  return match?.[0] ?? ""
}

function RemotePeople({
  people
}: {
  people: Array<[string, string | null | undefined, string]>
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  if (!people.length) return null
  const tones = ["bg-blue-500", "bg-cyan-500", "bg-orange-500", "bg-emerald-500", "bg-violet-500"]
  const seenUsers = new Set<string>()
  const avatarPeople = people.filter(([name, id]) => {
    const key = id?.trim() || name.trim()
    if (seenUsers.has(key)) return false
    seenUsers.add(key)
    return true
  })
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`查看${people.length}位相关人员`}
          className="flex items-center pl-2"
          onPointerEnter={() => setOpen(true)}
          onPointerLeave={() => setOpen(false)}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
        >
          {avatarPeople.map(([name, id, role], index) => (
            <Avatar
              key={`${role}-${id}`}
              className="-ml-2 size-5 border border-background-elevated"
            >
              <AvatarFallback className={`${tones[index % tones.length]} text-[9px] text-white`}>
                {name.slice(0, 1)}
              </AvatarFallback>
            </Avatar>
          ))}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        className="w-auto min-w-40 p-2"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <div className="mb-1.5 text-xs text-muted-foreground">相关用户 · {people.length}</div>
        {people.map(([name, id, role], index) => (
          <div key={`${role}-${id}`} className="flex items-center gap-2 py-1 text-xs">
            <Avatar className="size-4">
              <AvatarFallback className={`${tones[index % tones.length]} text-[8px] text-white`}>
                {name.slice(0, 1)}
              </AvatarFallback>
            </Avatar>
            <span>
              {name}/{id || "编号暂无"}
            </span>
            <span className="text-muted-foreground">· {role}</span>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  )
}

function ExistingSessionMarker({ kind }: { kind: "需求" | "设计" | "开发" }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <span
          tabIndex={0}
          role="status"
          className="size-2 rounded-full bg-amber-400 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={`已有${kind}会话`}
          onPointerEnter={() => setOpen(true)}
          onPointerLeave={() => setOpen(false)}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
        />
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        className="w-56 p-2 text-xs"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        已有{kind}会话，点击卡片继续。
      </PopoverContent>
    </Popover>
  )
}

function currentMonth(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`
}

export function RemoteRequirementList({
  requirements,
  pageSize,
  onPageSizeChange,
  onCreate,
  onAction,
  onReset,
  onOpen,
  query,
  mineOnly,
  currentUser,
  onTotalChange,
  activeFeatureId,
  onActivateFeature,
  page,
  onPageChange,
  enabled,
  systemId
}: {
  requirements: RequirementRecord[]
  pageSize: number
  onPageSizeChange: (size: number) => void
  onCreate: (feature: RemoteFeature) => Promise<void>
  onAction: (feature: RemoteFeature, target: "design" | "development") => Promise<void>
  onReset: (feature: RemoteFeature, target: RemoteResetTarget) => Promise<void>
  onOpen: (requirement: RequirementRecord) => void
  query: string
  mineOnly: boolean
  currentUser: RequirementUser | null
  onTotalChange: (total: number) => void
  activeFeatureId: string | null
  onActivateFeature: (id: string) => void
  page: number
  onPageChange: (page: number) => void
  enabled: boolean
  systemId: string
}): React.JSX.Element {
  const [rows, setRows] = useState<RemoteFeature[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState("")
  const [retry, setRetry] = useState(0)
  const [versionMonth, setVersionMonth] = useState(() => currentMonth())
  const [pendingFeature, setPendingFeature] = useState<RemoteFeature | null>(null)
  const [missingDocumentFeature, setMissingDocumentFeature] = useState<RemoteFeature | null>(null)
  const [pendingReset, setPendingReset] = useState<{
    feature: RemoteFeature
    target: RemoteResetTarget
  } | null>(null)
  const [resetting, setResetting] = useState(false)
  const remoteRelations = useRequirementProductStore(
    useShallow((state) =>
      rows.map((feature) => state.relations.requirements[remoteFeatureRelationId(feature)])
    )
  )
  const requirementRelations = useRequirementProductStore((state) => state.relations.requirements)
  const threads = useAppStore((state) => state.threads)
  const requirementsByFeatureId = useMemo(() => {
    const byFeatureId = new Map<string, RequirementRecord>()
    for (const requirement of requirements) {
      if (requirement.origin !== "local") continue
      const featureId = requirementRelations[requirement.id]?.remoteFeatureId
      if (featureId) byFeatureId.set(featureId, requirement)
    }
    return byFeatureId
  }, [requirements, requirementRelations])
  const threadsById = useMemo(
    () => new Map(threads.map((thread) => [thread.thread_id, thread])),
    [threads]
  )
  const developmentThreadsByRequirement = useMemo(() => {
    const byRequirement = new Map<string, (typeof threads)[number]>()
    for (const thread of threads) {
      const id = getRequirementDevelopmentMetadata(thread)?.requirementId
      if (!id) continue
      const previous = byRequirement.get(id)
      if (!previous || thread.updated_at.getTime() > previous.updated_at.getTime()) {
        byRequirement.set(id, thread)
      }
    }
    return byRequirement
  }, [threads])
  const featureSessions = useMemo(
    () =>
      new Map(
        rows.map((feature, index) => {
          const relation = remoteRelations[index]
          const existing = requirementsByFeatureId.get(feature.featureId)
          const designSession = Object.values(relation?.designSessions ?? {}).at(-1)?.htmlId
          const developmentAssociation = Object.values(relation?.developmentThreads ?? {})[0]
          const developmentThread =
            developmentThreadsByRequirement.get(remoteFeatureRelationId(feature)) ??
            threadsById.get(developmentAssociation?.threadId ?? "")
          const target: RemoteResetTarget | null =
            existing && getRequirementConversationThreadIds(existing).length
              ? "requirement"
              : designSession
                ? "design"
                : developmentThread
                  ? "development"
                  : null
          return [feature.featureId, { existing, target }] as const
        })
      ),
    [rows, remoteRelations, requirementsByFeatureId, developmentThreadsByRequirement, threadsById]
  )
  const allStreamLoadingStates = useAllStreamLoadingStates()
  const threadStateSummaries = useThreadStateSummaries()
  const loadingThreadIds = useMemo(
    () =>
      new Set(
        threads
          .filter((thread) => {
            const id = thread.thread_id
            const summary = threadStateSummaries[id]
            return (
              Boolean(allStreamLoadingStates[id]) ||
              Boolean(summary?.hasRunningCoordinatorWorker) ||
              Boolean(summary?.workflowRunning) ||
              Boolean(summary?.scheduledTaskLoading)
            )
          })
          .map((thread) => thread.thread_id)
      ),
    [threads, allStreamLoadingStates, threadStateSummaries]
  )
  const loadingRequirementIds = useMemo(
    () =>
      new Set(
        threads
          .filter((thread) => loadingThreadIds.has(thread.thread_id))
          .map((thread) => getRequirementDevelopmentMetadata(thread)?.requirementId)
          .filter((id): id is string => Boolean(id))
      ),
    [threads, loadingThreadIds]
  )
  useEffect(() => {
    if (!enabled) {
      setRows([])
      setTotal(0)
      setError("")
      setLoading(false)
      onTotalChange(0)
      return
    }
    setLoading(true)
    setError("")
    const controller = new AbortController()
    const request = import.meta.env.DEV
      ? Promise.resolve({
          total: mockRows.length,
          rows: mockRows.slice(page * pageSize, (page + 1) * pageSize)
        })
      : (async (): Promise<{ total: number; rows: RemoteFeature[] }> => {
          const baseUrl = import.meta.env.VITE_QUALITY_CONS_SERVICE_URL?.trim()
          if (!baseUrl) throw new Error("未配置远端特性服务地址")
          const url = new URL(
            "services/v1/qualityconsserv/schedule/analysis/feature/info",
            baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`
          )
          const response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({
              sysTyp: "PCC",
              pageIndex: page,
              pageSize,
              versionMonthStart: versionMonth,
              versionMonthEnd: versionMonth
            }),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
          })
          if (!response.ok) throw new Error(`远端特性查询失败（${response.status}）`)
          const data = (await response.json()) as {
            success?: boolean
            message?: string
            result?: { total?: number; rows?: RemoteFeature[] }
          }
          if (!data.success || !data.result || !Array.isArray(data.result.rows)) {
            throw new Error(data.message || "远端特性返回数据无效")
          }
          return { total: data.result.total ?? 0, rows: data.result.rows }
        })()
    void request
      .then((result) => {
        if (controller.signal.aborted) return
        setRows(result.rows)
        setTotal(result.total)
        onTotalChange(result.total)
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        setRows([])
        setError(reason instanceof Error ? reason.message : "远端特性加载失败")
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => {
      controller.abort()
    }
  }, [enabled, page, pageSize, retry, onTotalChange, versionMonth])
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const visible = rows.filter((row) => {
    if (
      mineOnly &&
      ![
        row.flwPsnId,
        row.flwPsnNm,
        row.busPerId,
        row.busPerNm,
        row.pmId,
        row.pmNm,
        row.baId,
        row.baNm,
        row.tmId,
        row.tmNm,
        row.testerId,
        row.testNm
      ].some((value) => value && (value === currentUser?.id || value === currentUser?.name))
    )
      return false
    return (
      !normalizedQuery ||
      [row.featureNm, row.sysNm, row.busPerNm, row.featureId].some((value) =>
        value?.toLocaleLowerCase().includes(normalizedQuery)
      )
    )
  })
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const currentPage = page + 1
  const pageNumbers = Array.from(
    new Set(
      [1, totalPages, currentPage - 1, currentPage, currentPage + 1].filter(
        (number) => number >= 1 && number <= totalPages
      )
    )
  ).sort((a, b) => a - b)
  const openFeature = (feature: RemoteFeature): void => {
    if (busyId) return
    if (!documentUrl(feature.reqDocUrl)) {
      setMissingDocumentFeature(feature)
      return
    }
    const session = featureSessions.get(feature.featureId)
    const existing = session?.existing
    if (session?.target === "requirement" && existing) {
      onActivateFeature(feature.featureId)
      onOpen(existing)
      return
    }
    if (session?.target === "design" || session?.target === "development") {
      onActivateFeature(feature.featureId)
      void runAction(feature, session.target)
      return
    }
    onActivateFeature(feature.featureId)
    setPendingFeature(feature)
  }
  const runAction = async (
    feature: RemoteFeature,
    target: "design" | "development"
  ): Promise<void> => {
    if (!documentUrl(feature.reqDocUrl)) {
      setMissingDocumentFeature(feature)
      return
    }
    setBusyId(feature.featureId)
    try {
      await onAction(feature, target)
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "打开会话失败")
    } finally {
      setBusyId(null)
    }
  }
  const persona = pendingFeature ? readStoredRequirementPersona() : null
  const confirmCreate = async (): Promise<void> => {
    if (!pendingFeature) return
    const feature = pendingFeature
    if (!documentUrl(feature.reqDocUrl)) {
      setPendingFeature(null)
      setMissingDocumentFeature(feature)
      return
    }
    setPendingFeature(null)
    setBusyId(feature.featureId)
    try {
      await onCreate(feature)
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "创建需求失败")
    } finally {
      setBusyId(null)
    }
  }
  const startAction = async (target: "design" | "development"): Promise<void> => {
    if (!pendingFeature) return
    const feature = pendingFeature
    setPendingFeature(null)
    await runAction(feature, target)
  }
  const confirmReset = async (): Promise<void> => {
    if (!pendingReset) return
    setResetting(true)
    setBusyId(pendingReset.feature.featureId)
    try {
      await onReset(pendingReset.feature, pendingReset.target)
      toast.success(
        `${{ requirement: "需求", design: "设计", development: "开发" }[pendingReset.target]}已重置`
      )
      setPendingReset(null)
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "重置失败")
    } finally {
      setResetting(false)
      setBusyId(null)
    }
  }
  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto pr-1">
        <div className="mb-3 flex items-center gap-2.5 overflow-x-auto rounded-lg border border-primary/25 bg-primary/5 px-3.5 py-2.5 text-xs text-foreground">
          <Info className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="whitespace-nowrap">
            数据来自<span className="font-semibold text-primary">需求价值回检平台</span>
            <span className="mx-2 text-border-emphasis">·</span>
            目前仅支持<span className="font-semibold text-primary">市场W+</span>系统
          </span>
          <label htmlFor="remote-version-month" className="ml-auto shrink-0 whitespace-nowrap">
            版本月份
          </label>
          <input
            id="remote-version-month"
            type="month"
            value={versionMonth}
            onChange={(event) => {
              if (!event.target.value) return
              setVersionMonth(event.target.value)
              onPageChange(0)
            }}
            className="h-8 shrink-0 rounded-lg border border-border bg-background-elevated px-2"
          />
        </div>
        {loading ? (
          <div className="flex justify-center py-20">
            <Loader2 className="size-5 animate-spin" />
          </div>
        ) : error ? (
          <div className="py-20 text-center text-sm text-destructive">
            {error}
            <Button variant="link" onClick={() => setRetry((value) => value + 1)}>
              重试
            </Button>
          </div>
        ) : visible.length ? (
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 xl:grid-cols-3">
            {visible.map((feature) => {
              const url = documentUrl(feature.reqDocUrl)
              const { existing, target: resetTarget } = featureSessions.get(feature.featureId) ?? {
                existing: undefined,
                target: null
              }
              const sessionKind = resetTarget
                ? ({ requirement: "需求", design: "设计", development: "开发" } as const)[
                    resetTarget
                  ]
                : null
              const sessionLoading =
                busyId === feature.featureId ||
                Boolean(
                  existing &&
                  (loadingRequirementIds.has(existing.id) ||
                    existing.threadIds.some((id) => loadingThreadIds.has(id)) ||
                    existing.developmentThreadIds.some((id) => loadingThreadIds.has(id)))
                )
              const people = [
                [feature.flwPsnNm, feature.flwPsnId, "跟进人"],
                [feature.busPerNm, feature.busPerId, "业务负责人"],
                [feature.pmNm, feature.pmId, "项目经理"],
                [feature.baNm, feature.baId, "运营产品经理"],
                [feature.tmNm, feature.tmId, "技术负责人"],
                [feature.testNm, feature.testerId, "测试负责人"]
              ]
                .flatMap(([rawName, rawId, role]) => {
                  const names = rawName?.split(/[,，]/).map((value) => value.trim()) ?? []
                  const ids = rawId?.split(/[,，]/).map((value) => value.trim()) ?? []
                  return Array.from({ length: Math.max(names.length, ids.length) }, (_, index) => {
                    const name = names[index]
                    const id = ids[index]
                    return name || id
                      ? ([name || id, id, role] as [string, string | undefined, string])
                      : null
                  }).filter((person): person is [string, string | undefined, string] => person !== null)
                })
              return (
                <article
                  key={feature.featureId}
                  role="button"
                  tabIndex={0}
                  onClick={(event) => {
                    if (!(event.target as HTMLElement).closest("a, button")) openFeature(feature)
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.target === event.currentTarget &&
                      (event.key === "Enter" || event.key === " ")
                    ) {
                      event.preventDefault()
                      openFeature(feature)
                    }
                  }}
                  className={cn(
                    "flex min-h-[152px] cursor-pointer flex-col rounded-xl border border-border bg-background-elevated p-3 transition-colors hover:border-primary/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    activeFeatureId === feature.featureId && "border-primary ring-1 ring-primary/30"
                  )}
                >
                  <div className="flex items-start gap-2">
                    <span className="mt-0.5 inline-flex shrink-0 items-center gap-1.5 rounded-md bg-muted/70 px-2 py-0.5 text-[10px] font-medium text-muted-foreground ring-1 ring-inset ring-border/60">
                      <span
                        aria-hidden
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          systemTagToneClass(systemId)
                        )}
                      />
                      {feature.sysNm || "市场W+"}
                    </span>
                    <strong
                      className="min-w-0 flex-1 truncate whitespace-nowrap text-sm"
                      title={feature.featureNm}
                    >
                      {feature.featureNm}
                    </strong>
                    <RemotePeople people={people} />
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          aria-label={`${feature.featureNm} 更多操作`}
                          className="-ml-2 mb-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-background-interactive hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <EllipsisVertical className="size-4" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
                        <DropdownMenuItem
                          disabled={!resetTarget || resetting}
                          onSelect={() => {
                            if (resetTarget) setPendingReset({ feature, target: resetTarget })
                          }}
                        >
                          <RotateCcw className="size-4" />
                          重置
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                  <div className="mt-3 space-y-2 text-xs text-muted-foreground">
                    <div>
                      业务负责人：
                      {feature.busPerNm
                        ? `${feature.busPerNm}/${feature.busPerId || "编号暂无"}`
                        : feature.busPerId || "暂无"}
                    </div>
                    <div>版本月份：{feature.versionMonth || "暂无"}</div>
                    <div className="truncate">
                      需求文档：
                      {url ? (
                        <a
                          href={url}
                          className="text-primary hover:underline"
                          onClick={(event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            void window.electron
                              .openExternal(url)
                              .catch(() => toast.error("打开需求文档失败"))
                          }}
                        >
                          {feature.reqDocUrl}
                          <ExternalLink className="ml-1 inline size-3" />
                        </a>
                      ) : (
                        "暂无"
                      )}
                    </div>
                  </div>
                  <div className="mt-auto flex items-end justify-between gap-2 pt-3">
                    <RequirementStatusTags
                      standardized={Boolean(
                        existing?.prdManifest.prd.status === "generated" ||
                        existing?.prdManifest.prd.status === "published"
                      )}
                      hasPrototype={Boolean(existing?.prdManifest.prd.htmlFile)}
                      published={Boolean(existing?.prdManifest.prd.status === "published")}
                      developmentStatus={
                        existing?.developmentThreadIds.length ? "in-progress" : "not-started"
                      }
                    />
                    <div className="ml-auto flex size-5 shrink-0 items-center justify-center">
                      {sessionLoading ? (
                        <Loader2
                          className="size-4 animate-spin text-status-info"
                          aria-label="需求会话正在运行"
                        />
                      ) : sessionKind ? (
                        <ExistingSessionMarker kind={sessionKind} />
                      ) : null}
                    </div>
                  </div>
                </article>
              )
            })}
          </div>
        ) : (
          <div className="py-20 text-center text-sm text-muted-foreground">暂无远端特性</div>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 pt-5 text-xs text-muted-foreground">
        <span className="mr-2">共 {total} 条</span>
        <button
          type="button"
          disabled={page <= 0 || loading}
          onClick={() => onPageChange(page - 1)}
          className="flex size-8 items-center justify-center rounded-lg border border-border bg-background-elevated disabled:opacity-40"
          aria-label="上一页"
        >
          <ChevronLeft className="size-4" />
        </button>
        {pageNumbers.map((number, index) => (
          <Fragment key={number}>
            {index > 0 && number - pageNumbers[index - 1] > 1 ? (
              <span className="flex size-8 items-center justify-center" aria-hidden="true">
                <MoreHorizontal className="size-4" />
              </span>
            ) : null}
            <button
              type="button"
              aria-current={number === page + 1 ? "page" : undefined}
              disabled={loading}
              onClick={() => onPageChange(number - 1)}
              className={cn(
                "size-8 rounded-lg border text-xs font-semibold",
                number === page + 1
                  ? "border-primary/30 bg-primary/10 text-primary"
                  : "border-border bg-background-elevated text-muted-foreground"
              )}
            >
              {number}
            </button>
          </Fragment>
        ))}
        <button
          type="button"
          disabled={page + 1 >= totalPages || loading}
          onClick={() => onPageChange(page + 1)}
          className="flex size-8 items-center justify-center rounded-lg border border-border bg-background-elevated disabled:opacity-40"
          aria-label="下一页"
        >
          <ChevronRight className="size-4" />
        </button>
        <Select value={String(pageSize)} onValueChange={(value) => onPageSizeChange(Number(value))}>
          <SelectTrigger className="ml-1 h-8 w-[104px] rounded-lg text-xs" aria-label="每页条数">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {[15, 30, 50, 100, 200].map((size) => (
              <SelectItem key={size} value={String(size)}>
                {size} 条/页
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <Dialog
        open={Boolean(missingDocumentFeature)}
        onOpenChange={(open) => {
          if (!open) setMissingDocumentFeature(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>需求文档暂不可用</DialogTitle>
            <DialogDescription className="leading-6">
              该特性尚未提供需求文档链接，文档可能仍在准备中。请联系相关负责人确认，待链接就绪后再创建需求、设计或开发任务。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button onClick={() => setMissingDocumentFeature(null)}>知道了</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={Boolean(pendingFeature)}
        onOpenChange={(open) => {
          if (!open) setPendingFeature(null)
        }}
      >
        <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-[520px]">
          <DialogHeader className="border-b border-border/70 px-5 pb-4 pt-5 text-left">
            <div className="flex items-center gap-2">
              <span className="flex size-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Sparkles className="size-4" />
              </span>
              <div className="min-w-0">
                <DialogTitle className="text-base">
                  {persona === "development" || persona === "design"
                    ? "基于远端特性开始新任务"
                    : "发起需求 PRD 规范？"}
                </DialogTitle>
                <DialogDescription
                  className="mt-1 truncate text-xs"
                  title={pendingFeature?.featureNm}
                >
                  基于「{pendingFeature?.featureNm}」的需求文档继续工作
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>
          {persona === "development" || persona === "design" ? (
            <>
              <div className="space-y-1.5 p-3">
                {[
                  {
                    key: "clarify",
                    title: "需求澄清",
                    description: "携带需求信息，创建需求会话，梳理并规范 PRD",
                    icon: FileText,
                    action: confirmCreate
                  },
                  {
                    key: "design",
                    title: "原型设计",
                    description: "携带需求信息，进入设计模式",
                    icon: PanelsTopLeft,
                    action: () => startAction("design")
                  },
                  ...(persona === "development"
                    ? [
                        {
                          key: "development",
                          title: "直接开发",
                          description: "携带需求信息，进入项目模式",
                          icon: Code2,
                          action: () => startAction("development")
                        }
                      ]
                    : [])
                ].map((item) => {
                  const Icon = item.icon
                  return (
                    <button
                      key={item.key}
                      type="button"
                      disabled={!documentUrl(pendingFeature?.reqDocUrl)}
                      onClick={() => void item.action()}
                      className="group flex w-full items-center gap-3 rounded-xl border border-transparent px-3 py-3 text-left transition-colors hover:border-primary/30 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary transition-colors group-hover:bg-primary/15">
                        <Icon className="size-[18px]" strokeWidth={1.8} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-semibold text-foreground">
                          {item.title}
                        </span>
                        <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
                          {item.description}
                        </span>
                      </span>
                      <ArrowRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
                    </button>
                  )
                })}
              </div>
              <p className="border-t border-border/70 px-5 py-3 text-[11px] text-muted-foreground">
                选择后将使用该特性的需求文档进入对应流程。
              </p>
            </>
          ) : (
            <>
              <div className="p-5 text-sm leading-6 text-muted-foreground">
                将携带需求信息，创建需求会话并开始 PRD 规范，帮助你梳理这项特性的需求内容。
              </div>
              <DialogFooter className="border-t border-border/70 px-5 py-3">
                <Button variant="outline" onClick={() => setPendingFeature(null)}>
                  取消
                </Button>
                <Button
                  onClick={() => void confirmCreate()}
                  disabled={!documentUrl(pendingFeature?.reqDocUrl)}
                >
                  同意并开始
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
      <Dialog
        open={Boolean(pendingReset)}
        onOpenChange={(open) => {
          if (!open && !resetting) setPendingReset(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              确认重置
              {pendingReset &&
                { requirement: "需求", design: "设计", development: "开发" }[pendingReset.target]}
              ？
            </DialogTitle>
            <DialogDescription className="leading-6">
              {pendingReset?.target === "requirement"
                ? "将删除该特性对应的本地需求、需求会话和归档文件。"
                : pendingReset?.target === "design"
                  ? "将删除从远端特性直接创建的设计会话；需求模式内的设计不受影响。"
                  : "仅解除从远端特性直接创建的开发会话关联；项目会话和历史记录会保留。"}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={resetting} onClick={() => setPendingReset(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={resetting} onClick={() => void confirmReset()}>
              {resetting ? <Loader2 className="size-4 animate-spin" /> : null}
              确认重置
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}
