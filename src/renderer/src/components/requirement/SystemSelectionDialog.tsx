import { useEffect, useRef, useState } from "react"
import { leafTroops } from "@/lib/requirement-organization-tree"
import { ArrowRight, Check } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { cn } from "@/lib/utils"
import { getRequirementSettings, updateRequirementSettings } from "@/lib/requirement-product-store"
import {
  listRequirementDigitalProducts,
  listRequirementEpics,
  listRequirement2gTroops,
  listRequirement2gEpics,
  getCurrentRequirementItGroup,
  leanstarRequirementsApi,
  type KanbanTroopNode,
  type RequirementDomain,
  type RequirementDomainSelection
} from "@/api/leanstar-requirements"
import { useRequirementStore } from "./requirement-store"
import { RequirementSpaceTreeSelect } from "./RequirementSpaceTreeSelect"

type EpicOption = { code: string; title: string }

export function SystemSelectionDialog({
  initialSystemId,
  onCancel,
  onConfirm,
  title = "选择机构",
  description = "选择需求空间专题，或手动输入系统名称。",
  confirmLabel = "确认并开始需求沟通"
}: {
  initialSystemId: string | null
  onCancel: () => void
  onConfirm: (systemId: string, domainSelection?: RequirementDomainSelection) => void
  title?: string
  description?: string
  confirmLabel?: string
}): React.JSX.Element {
  const [settings] = useState(getRequirementSettings)
  const persona = settings.quickStart.persona
  const initialSystem = useRequirementStore
    .getState()
    .systemList.find((item) => item.id === initialSystemId)
  const recommendedMode =
    persona === "design" ? "custom" : persona === "development" ? "it3" : "business"
  const [mode, setMode] = useState<"business" | "it3" | "it2" | "custom">(recommendedMode)
  const [domains, setDomains] = useState<RequirementDomain[]>([])
  const [{ roots: organizationTree, leaves: organizationLeaves }, setOrganization] =
    useState<{ roots: KanbanTroopNode[]; leaves: KanbanTroopNode[] }>({ roots: [], leaves: [] })
  const [domain, setDomain] = useState<RequirementDomain | null>(null)
  const [epics, setEpics] = useState<EpicOption[] | null>(null)
  const [epicCode, setEpicCode] = useState("")
  const [domainLoading, setDomainLoading] = useState(false)
  const [domainsLoaded, setDomainsLoaded] = useState(false)
  const [epicLoading, setEpicLoading] = useState(false)
  const epicRequestId = useRef(0)
  const domainsRequestId = useRef(0)
  const domainsRequestInFlight = useRef(false)
  const [domainError, setDomainError] = useState("")
  const domainHistory = settings.domainHistory ?? []
  const recentDomainHistory = domainHistory.filter(
    (item) =>
      Boolean(item.epicRequirementCode) &&
      item.domain.type ===
        (mode === "business" ? "DIGITAL_PRODUCT" : mode === "it3" ? "IT_GROUP" : "TROOP") &&
      (mode !== "it3" || organizationLeaves.some((node) => node.deptCode === item.domain.id))
  )
  const [customSystemName, setCustomSystemName] = useState(
    initialSystem?.category === "自定义" ? initialSystem.name : ""
  )
  const addCustomSystem = useRequirementStore((state) => state.addCustomSystem)
  const upsertDomainSystem = useRequirementStore((state) => state.upsertDomainSystem)
  const systemList = useRequirementStore((state) => state.systemList)
  const customHistory = systemList.filter((system) => system.category === "自定义")
  const selectDomain = (next: RequirementDomain | null, historyEpicCode?: string): void => {
    setEpicCode("")
    setDomainError("")
    const applyEpics = (items: EpicOption[]): void => {
      setEpics(items)
      if (!next || !historyEpicCode) return
      const matched = items.find((item) => item.code === historyEpicCode)
      if (matched) void confirmDomain(next, matched.code, matched.title)
      else setDomainError("该历史专题当前不可选，请重新选择专题。")
    }
    // 已加载同一机构的可选专题时直接复用，不再请求。
    if (historyEpicCode && next && domain?.id === next.id && domain.type === next.type && epics) {
      applyEpics(epics)
      return
    }
    setDomain(next)
    setEpics(null)
    const requestId = ++epicRequestId.current
    if (!next) {
      setEpicLoading(false)
      return
    }
    setEpicLoading(true)
    void (next.type === "TROOP" ? listRequirement2gEpics(next.id) : listRequirementEpics(next))
      .then((items) => {
        if (epicRequestId.current === requestId) applyEpics(items)
      })
      .catch((error) => {
        if (epicRequestId.current === requestId)
          setDomainError(error instanceof Error ? error.message : "获取专题失败")
      })
      .finally(() => {
        if (epicRequestId.current === requestId) setEpicLoading(false)
      })
  }

  useEffect(() => {
    const cleanup = (): void => {
      ++domainsRequestId.current
      ++epicRequestId.current
    }
    if (mode !== "it3") return cleanup
    const requestId = ++domainsRequestId.current
    setDomainLoading(true)
    setDomainError("")
    void window.api.models.getUserInfo()
      .then(async (user) => ({
        userOrgId: user?.originOrgId?.trim(),
        tree: await leanstarRequirementsApi.getKanbanTroops(user?.sapId || user?.ystId || "")
      }))
      .then(({ userOrgId, tree }) => {
        if (domainsRequestId.current !== requestId) return
        const roots = tree.kanbanUserOrgList ?? []
        const leaves = leafTroops(roots)
        setOrganization({ roots, leaves })
        setDomainsLoaded(true)
        const matched = leaves.find((node) => node.deptCode === userOrgId)
        if (matched) {
          selectDomain({
            id: matched.deptCode,
            name: matched.pathName || matched.name,
            type: "IT_GROUP"
          })
        }
      })
      .catch((error) => {
        if (domainsRequestId.current === requestId)
          setDomainError(error instanceof Error ? error.message : "获取机构失败")
      })
      .finally(() => {
        if (domainsRequestId.current === requestId) setDomainLoading(false)
      })
    return cleanup
  }, [mode])

  const confirmDomain = async (
    selectedDomain: RequirementDomain,
    selectedEpicCode: string,
    selectedEpicTitle?: string
  ): Promise<void> => {
    let indexDomain = selectedDomain
    if (selectedDomain.type === "TROOP") {
      // 机构信息只用于可选的 index.json，获取失败仍保留用户选中的 2.0 专题。
      indexDomain = await getCurrentRequirementItGroup().catch(() => selectedDomain)
    }
    const historySelection = {
      domain: selectedDomain,
      epicRequirementCode: selectedEpicCode,
      ...(selectedEpicTitle ? { epicRequirementTitle: selectedEpicTitle } : {})
    }
    updateRequirementSettings((current) => ({
      ...current,
      domainHistory: [
        historySelection,
        ...(current.domainHistory ?? []).filter(
          (item) =>
            item.domain.id !== selectedDomain.id || item.epicRequirementCode !== selectedEpicCode
        )
      ].slice(0, 20)
    }))
    onConfirm(upsertDomainSystem(selectedDomain).id, { ...historySelection, domain: indexDomain })
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent
        onPointerDownOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => event.preventDefault()}
        className="w-[calc(100vw-2rem)] max-w-3xl gap-0 overflow-hidden p-0"
      >
        <DialogHeader>
          <div className="px-6 pt-5">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="mt-1.5">{description}</DialogDescription>
          </div>
        </DialogHeader>
        <div className="px-6 pb-2 pt-5">
          <div
            className="mb-5 overflow-x-auto border-b border-border"
            role="tablist"
            aria-label="系统选择方式"
          >
            <div className="flex min-w-max gap-6">
              {(
                [
                  { id: "business", label: "需求空间3.0专题（业务）" },
                  { id: "it3", label: "需求空间3.0专题（技改）" },
                  { id: "it2", label: "需求空间2.0专题（技改）" },
                  { id: "custom", label: "手动输入" }
                ] as const
              ).map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="tab"
                  aria-selected={mode === option.id}
                  onClick={() => {
                    if (mode === option.id) return
                    setMode(option.id)
                    ++epicRequestId.current
                    ++domainsRequestId.current
                    domainsRequestInFlight.current = false
                    setDomain(null)
                    setEpics(null)
                    setEpicLoading(false)
                    setEpicCode("")
                    setDomains([])
                    setOrganization({ roots: [], leaves: [] })
                    setDomainsLoaded(false)
                    setDomainLoading(false)
                    setDomainError("")
                  }}
                  className={cn(
                    "relative shrink-0 whitespace-nowrap border-b-2 px-1 pb-3 pt-1 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    mode === option.id
                      ? "border-primary text-primary"
                      : "border-transparent text-muted-foreground hover:text-foreground"
                  )}
                >
                  <span>{option.label}</span>
                  {recommendedMode === option.id && (
                    <span className="ml-1.5 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                      推荐
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
          {mode !== "custom" ? (
            <div className="space-y-4">
              {recentDomainHistory.length > 0 && (
                <div>
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <div className="shrink-0 text-sm font-semibold">最近使用的系统和专题</div>
                    <p className="truncate text-xs text-muted-foreground">点击直接使用</p>
                  </div>
                  <div className="max-h-40 divide-y divide-border/40 overflow-y-auto rounded-xl border border-border/70 bg-white px-1.5 dark:bg-background">
                    {recentDomainHistory.map((item) => (
                      <button
                        key={`${item.domain.id}-${item.epicRequirementCode ?? ""}`}
                        type="button"
                        disabled={item.domain.type !== "TROOP" && (domainLoading || epicLoading)}
                        onClick={() => {
                          if (item.domain.type === "TROOP") {
                            void confirmDomain(item.domain, item.epicRequirementCode!, item.epicRequirementTitle)
                          } else {
                            selectDomain(item.domain, item.epicRequirementCode!)
                          }
                        }}
                        className="flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left transition-colors hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                      >
                        <span className="flex min-w-0 flex-1 flex-col gap-1">
                          {mode === "business" && (
                            <span
                              className="block max-w-[420px] truncate text-sm font-medium"
                              title={item.domain.name}
                            >
                              {item.domain.name}
                            </span>
                          )}
                          <span
                            className={cn(
                              "block truncate",
                              mode === "business"
                                ? "text-xs text-muted-foreground"
                                : "text-sm font-medium text-foreground"
                            )}
                          >
                            专题：
                            {item.epicRequirementTitle
                              ? `${item.epicRequirementTitle}（${item.epicRequirementCode}）`
                              : item.epicRequirementCode || "未选择"}
                          </span>
                          {mode !== "business" && (
                            <span
                              className="block max-w-[420px] truncate text-xs text-muted-foreground"
                              title={item.domain.name}
                            >
                              {item.domain.name}
                            </span>
                          )}
                        </span>
                        <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {recentDomainHistory.length > 0 && (
                <div role="separator" className="border-t border-border" />
              )}
              <div>
                <label className="mb-2 block text-sm font-semibold">
                  {mode === "business" ? "选择业务系统" : "选择机构"}
                </label>
                {mode === "it3" ? (
                  <RequirementSpaceTreeSelect
                    fullWidth
                    namespaces={organizationLeaves}
                    organizationTree={organizationTree}
                    selectedOrgId={domain?.id ?? ""}
                    loading={domainLoading}
                    onSelect={(id) => {
                      const selected = organizationLeaves.find((node) => node.deptCode === id)
                      if (selected) selectDomain({ id, name: selected.pathName || selected.name, type: "IT_GROUP" })
                    }}
                  />
                ) : <Select
                  value={domain?.id ?? ""}
                  onOpenChange={(open) => {
                    if (!open || domainsLoaded || domainsRequestInFlight.current) return
                    const requestId = ++domainsRequestId.current
                    domainsRequestInFlight.current = true
                    setDomainLoading(true)
                    setDomainError("")
                    void (
                      mode === "business"
                        ? listRequirementDigitalProducts()
                        : listRequirement2gTroops()
                    )
                      .then((items) => {
                        if (domainsRequestId.current !== requestId) return
                        setDomains(items)
                        setDomainsLoaded(true)
                        if (mode !== "business" && items[0]) selectDomain(items[0])
                      })
                      .catch((error) => {
                        if (domainsRequestId.current === requestId)
                          setDomainError(error instanceof Error ? error.message : "获取系统失败")
                      })
                      .finally(() => {
                        if (domainsRequestId.current === requestId) {
                          domainsRequestInFlight.current = false
                          setDomainLoading(false)
                        }
                      })
                  }}
                  onValueChange={(value) => {
                    selectDomain(domains.find((item) => item.id === value) ?? null)
                  }}
                >
                  <SelectTrigger aria-label="选择系统" className="h-10 bg-background-elevated">
                    <SelectValue placeholder={domainLoading ? "加载中..." : "点击选择系统"} />
                  </SelectTrigger>
                  <SelectContent className="z-[70]">
                    {domains.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.name}
                      </SelectItem>
                    ))}
                    {domainLoading && (
                      <div className="px-2 py-2 text-sm text-muted-foreground">加载中...</div>
                    )}
                    {domainsLoaded && domains.length === 0 && (
                      <div className="px-2 py-2 text-sm text-muted-foreground">
                        暂无可选择的机构或系统，请联系负责人为你新增相关权限。
                      </div>
                    )}
                  </SelectContent>
                </Select>}
                {domainsLoaded && domains.length === 0 && !domainError && (
                  <p role="status" className="mt-2 text-sm text-muted-foreground">
                    暂无可选择的机构或系统，请联系负责人为你新增相关权限。
                  </p>
                )}
              </div>
              {domain && (
                <div>
                  <label className="mb-2 block text-sm font-semibold">专题（必选）</label>
                  <Select
                    value={epicCode}
                    onValueChange={setEpicCode}
                    disabled={epicLoading || !epics?.length}
                  >
                    <SelectTrigger aria-label="选择专题" className="h-10 bg-background-elevated">
                      <SelectValue placeholder={epicLoading ? "加载中..." : "请选择专题"} />
                    </SelectTrigger>
                    <SelectContent className="z-[70]">
                      {epics?.map((item) => (
                        <SelectItem key={item.code} value={item.code}>
                          {item.code} · {item.title}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {!epicLoading && !epics?.length && !domainError && (
                    <p role="status" className="mt-2 text-sm text-muted-foreground">
                      暂无可选择的专题，请联系负责人为你开通相关权限。
                    </p>
                  )}
                </div>
              )}
              {domainError && (
                <p role="alert" className="text-sm text-destructive">
                  {domainError}
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <div className="shrink-0 text-sm font-semibold">最近输入的系统</div>
                  <p className="truncate text-xs text-muted-foreground">点击快速填入</p>
                </div>
                <div className="max-h-40 divide-y divide-border/40 overflow-y-auto rounded-xl border border-border/70 bg-white px-1.5 dark:bg-background">
                  {customHistory.length ? (
                    customHistory.map((system) => (
                      <button
                        key={system.id}
                        type="button"
                        onClick={() => setCustomSystemName(system.name)}
                        className={cn(
                          "flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left text-sm transition-colors hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          customSystemName.trim() === system.name && "bg-primary/5 text-primary"
                        )}
                      >
                        <span className="min-w-0 flex-1 truncate font-medium" title={system.name}>
                          {system.name}
                        </span>
                        {customSystemName.trim() === system.name && (
                          <Check className="size-4 shrink-0" />
                        )}
                      </button>
                    ))
                  ) : (
                    <p className="px-3 py-3 text-sm text-muted-foreground">暂无历史记录</p>
                  )}
                </div>
              </div>
              <div role="separator" className="border-t border-border" />
              <div>
                <label
                  htmlFor="custom-system-name"
                  className="mb-2 block text-sm font-semibold text-foreground"
                >
                  系统名称
                </label>
                <Input
                  id="custom-system-name"
                  value={customSystemName}
                  onChange={(event) => setCustomSystemName(event.target.value)}
                  placeholder="例如：客户管理系统"
                  maxLength={50}
                  autoFocus
                />
                <p className="mt-2 text-xs text-muted-foreground">
                  输入名称后即可作为本次需求的系统。
                </p>
              </div>
            </div>
          )}
        </div>
        <DialogFooter className="mt-5 items-center gap-3 border-t border-border bg-background-secondary px-6 py-3">
          <Button type="button" variant="outline" onClick={onCancel}>
            取消
          </Button>
          <Button
            type="button"
            disabled={mode === "custom" ? !customSystemName.trim() : !domain || !epicCode}
            onClick={async () => {
              if (mode !== "custom") {
                if (!domain || !epicCode) return
                await confirmDomain(
                  domain,
                  epicCode,
                  epics?.find((item) => item.code === epicCode)?.title
                )
                return
              }
              onConfirm(addCustomSystem(customSystemName).id)
            }}
          >
            {confirmLabel}
            <ArrowRight className="size-4" />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
