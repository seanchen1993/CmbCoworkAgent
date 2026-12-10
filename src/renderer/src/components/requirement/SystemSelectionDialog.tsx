import { useEffect, useRef, useState } from "react"
import { ArrowRight, Building2, Check, ChevronsUpDown, History, Layers3, Loader2, PenLine, Search } from "lucide-react"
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { getRequirementSettings, updateRequirementSettings } from "@/lib/requirement-product-store"
import { listRequirementDigitalProducts, listRequirementEpics, type RequirementDomain, type RequirementDomainSelection } from "@/api/leanstar-requirements"
import type { HarnessDeployUnitSearchItem } from "../../../../shared/harness-board-types"
import { displayRequirementSystemName, useRequirementStore } from "./requirement-store"

function readDeployUnitHistory(): { deployUnit: string; deployUnitName: string }[] {
  const { deployUnits = [], selectedDeployUnit } = getRequirementSettings()
  return Array.from(
    new Map(
      [...deployUnits, ...(selectedDeployUnit ? [selectedDeployUnit] : [])].map((unit) => [
        unit.deployUnit,
        unit
      ])
    ).values()
  )
}

export function SystemSelectionDialog({
  initialSystemId,
  onCancel,
  onConfirm,
  title = "选择系统",
  description = "选择系统和专题、发布单元，或手动输入系统名称。",
  confirmLabel = "确认并开始需求沟通"
}: {
  initialSystemId: string | null
  onCancel: () => void
  onConfirm: (systemId: string, domainSelection?: RequirementDomainSelection) => void
  title?: string
  description?: string
  confirmLabel?: string
}): React.JSX.Element {
  const persona = getRequirementSettings().quickStart.persona
  const [query, setQuery] = useState("")
  const [submittedKeyword, setSubmittedKeyword] = useState("")
  const [searchAttempt, setSearchAttempt] = useState(0)
  const [history, setHistory] = useState(readDeployUnitHistory)
  const [selectOpen, setSelectOpen] = useState(false)
  const initialSystem = useRequirementStore
    .getState()
    .systemList.find((item) => item.id === initialSystemId)
  const recommendedMode = persona === "development" ? "deployUnit" : persona === "design" ? "custom" : "domain"
  const [mode, setMode] = useState<"domain" | "deployUnit" | "custom">(recommendedMode)
  const [domains, setDomains] = useState<RequirementDomain[]>([])
  const [domain, setDomain] = useState<RequirementDomain | null>(null)
  const [epics, setEpics] = useState<Array<{ code: string; title: string }>>([])
  const [epicCode, setEpicCode] = useState("")
  const [domainLoading, setDomainLoading] = useState(false)
  const [domainsLoaded, setDomainsLoaded] = useState(false)
  const [epicLoading, setEpicLoading] = useState(false)
  const epicRequestId = useRef(0)
  const [domainError, setDomainError] = useState("")
  const domainHistory = getRequirementSettings().domainHistory ?? []
  const [customSystemName, setCustomSystemName] = useState(
    initialSystem?.category === "自定义" ? initialSystem.name : ""
  )
  const [selectedUnitIds, setSelectedUnitIds] = useState<string[]>(
    initialSystem?.category === "发布单元" && initialSystemId
      ? initialSystemId.split(",").filter(Boolean)
      : []
  )
  const selectedSystemId = selectedUnitIds.join(",")
  const [alias, setAlias] = useState(initialSystem?.alias ?? "")
  const [results, setResults] = useState<HarnessDeployUnitSearchItem[]>([])
  const [loading, setLoading] = useState(false)
  const [searchFailed, setSearchFailed] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const upsertDeployUnit = useRequirementStore((state) => state.upsertDeployUnit)
  const addCustomSystem = useRequirementStore((state) => state.addCustomSystem)
  const upsertDomainSystem = useRequirementStore((state) => state.upsertDomainSystem)
  const setDeployUnitAlias = useRequirementStore((state) => state.setDeployUnitAlias)
  const systemList = useRequirementStore((state) => state.systemList)
  const customHistory = systemList.filter((system) => system.category === "自定义")
  const selectedSystem = systemList.find(
    (system) => system.id === selectedSystemId && system.category === "发布单元"
  )

  useEffect(() => {
    const keyword = submittedKeyword
    if (keyword.length < 3) {
      setResults([])
      setHasMore(false)
      setLoading(false)
      setSearchFailed(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setSearchFailed(false)
    void window.api.harnessBoard
      .searchDeployUnits({ keyword })
      .then((result) => {
        if (cancelled) return
        setResults(result.deployUnits)
        setHasMore(result.hasMore)
      })
      .catch(() => {
        if (cancelled) return
        setResults([])
        setHasMore(false)
        setSearchFailed(true)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [submittedKeyword, searchAttempt])

  const selectUnit = (
    unit: { deployUnit: string; deployUnitName: string },
    fromSearch = false
  ): void => {
    if (fromSearch) {
      upsertDeployUnit(unit as HarnessDeployUnitSearchItem)
      setHistory(readDeployUnitHistory())
    }
    if (unit.deployUnit.includes(",")) {
      setSelectedUnitIds(unit.deployUnit.split(",").filter(Boolean))
      setAlias(systemList.find((item) => item.id === unit.deployUnit)?.alias ?? "")
      setSelectOpen(false)
      return
    }
    const nextIds = selectedUnitIds.includes(unit.deployUnit)
      ? selectedUnitIds.filter((id) => id !== unit.deployUnit)
      : [...selectedUnitIds, unit.deployUnit]
    setSelectedUnitIds(nextIds)
    setAlias(systemList.find((item) => item.id === nextIds.join(","))?.alias ?? "")
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent
        onPointerDownOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => event.preventDefault()}
        className="gap-0 overflow-hidden p-0 sm:max-w-2xl"
      >
        <DialogHeader>
          <div className="px-6 pt-5">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="mt-1.5">{description}</DialogDescription>
          </div>
        </DialogHeader>
        <div className="px-6 pb-2 pt-5">
          <div className="mb-5 grid grid-cols-1 gap-2 sm:grid-cols-3" role="group" aria-label="系统选择方式">
            {([
              { id: "domain", label: "选择系统和专题", detail: "关联精益之星", icon: Building2 },
              { id: "deployUnit", label: "选择发布单元", detail: "搜索或复用发布单元", icon: Layers3 },
              { id: "custom", label: "手动输入", detail: "输入自定义系统名称", icon: PenLine }
            ] as const).map((option) => {
              const Icon = option.icon
              const active = mode === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setMode(option.id)
                    setSelectOpen(false)
                  }}
                  className={cn(
                    "flex min-w-0 items-start gap-3 rounded-xl border px-3 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "border-primary bg-primary/5 shadow-sm"
                      : "border-border bg-background-elevated hover:border-primary/40 hover:bg-muted/40"
                  )}
                >
                  <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-lg", active ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground")}>
                    <Icon className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className={cn("text-sm font-semibold", active && "text-primary")}>{option.label}</span>
                      {recommendedMode === option.id && <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">推荐</span>}
                    </span>
                    <span className="mt-1 block text-xs text-muted-foreground">{option.detail}</span>
                  </span>
                </button>
              )
            })}
          </div>
          {mode === "domain" ? (
            <div className="space-y-4">
              <div>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <div className="shrink-0 text-sm font-semibold">最近使用的系统和专题</div>
                  <p className="truncate text-xs text-muted-foreground">点击直接使用</p>
                </div>
                <div className="max-h-40 divide-y divide-border/40 overflow-y-auto rounded-xl border border-border/70 bg-white px-1.5 dark:bg-background">
                  {domainHistory.length ? domainHistory.map((item) => (
                    <button
                      key={`${item.domain.id}-${item.epicRequirementCode ?? ""}`}
                      type="button"
                      onClick={() => {
                        ++epicRequestId.current
                        updateRequirementSettings((current) => ({
                          ...current,
                          domainHistory: [
                            item,
                            ...(current.domainHistory ?? []).filter((entry) =>
                              entry.domain.id !== item.domain.id ||
                              entry.epicRequirementCode !== item.epicRequirementCode
                            )
                          ].slice(0, 20)
                        }))
                        onConfirm(upsertDomainSystem(item.domain).id, item)
                      }}
                      className="flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left transition-colors hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block max-w-[420px] truncate text-sm font-medium" title={item.domain.name}>{item.domain.name}</span>
                        <span className="block truncate text-xs text-muted-foreground">专题：{item.epicRequirementTitle ? `${item.epicRequirementTitle}（${item.epicRequirementCode}）` : item.epicRequirementCode || "未选择"}</span>
                      </span>
                      <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
                    </button>
                  )) : <p className="px-3 py-3 text-sm text-muted-foreground">暂无历史记录</p>}
                </div>
              </div>
              <div role="separator" className="border-t border-border" />
              <div>
                <label className="mb-2 block text-sm font-semibold">选择业务系统和专题</label>
                <Select value={domain?.id ?? ""} onOpenChange={(open) => {
                  if (!open || domains.length || domainLoading) return
                  setDomainLoading(true); setDomainError("")
                  void listRequirementDigitalProducts()
                    .then((items) => { setDomains(items); setDomainsLoaded(true) })
                    .catch((error) => setDomainError(error instanceof Error ? error.message : "获取系统失败"))
                    .finally(() => setDomainLoading(false))
                }} onValueChange={(value) => {
                  const next = domains.find((item) => item.id === value) ?? null
                  setDomain(next); setEpicCode(""); setEpics([])
                  const requestId = ++epicRequestId.current
                  if (!next) return
                  setEpicLoading(true); setDomainError("")
                  void listRequirementEpics(next)
                    .then((items) => { if (epicRequestId.current === requestId) setEpics(items) })
                    .catch((error) => { if (epicRequestId.current === requestId) setDomainError(error instanceof Error ? error.message : "获取专题失败") })
                    .finally(() => { if (epicRequestId.current === requestId) setEpicLoading(false) })
                }}>
                  <SelectTrigger aria-label="选择系统" className="h-10 bg-background-elevated"><SelectValue placeholder={domainLoading ? "加载中..." : "点击选择系统"} /></SelectTrigger>
                  <SelectContent className="z-[70]">
                    {domains.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}
                    {domainLoading && <div className="px-2 py-2 text-sm text-muted-foreground">加载中...</div>}
                    {domainsLoaded && domains.length === 0 && <div className="px-2 py-2 text-sm text-muted-foreground">暂无可选择的业务系统</div>}
                  </SelectContent>
                </Select>
                {domainsLoaded && domains.length === 0 && !domainError && (
                  <p role="status" className="mt-2 text-sm text-muted-foreground">暂无可选择的业务系统，请联系负责人为你开通相关权限。</p>
                )}
              </div>
              {domain && <div>
                <label className="mb-2 block text-sm font-semibold">专题（可选）</label>
                <Select value={epicCode || "none"} onValueChange={(value) => setEpicCode(value === "none" ? "" : value)} disabled={epicLoading || epics.length === 0}>
                  <SelectTrigger aria-label="选择专题" className="h-10 bg-background-elevated"><SelectValue placeholder={epicLoading ? "加载中..." : "不选择专题"} /></SelectTrigger>
                  <SelectContent className="z-[70]">
                    <SelectItem value="none">不选择专题</SelectItem>
                    {epics.map((item) => <SelectItem key={item.code} value={item.code}>{item.code} · {item.title}</SelectItem>)}
                  </SelectContent>
                </Select>
                {!epicLoading && epics.length === 0 && !domainError && (
                  <p role="status" className="mt-2 text-sm text-muted-foreground">暂无可选择的专题，请联系负责人为你开通相关权限；也可以不选择专题继续。</p>
                )}
              </div>}
              {domainError && <p role="alert" className="text-sm text-destructive">{domainError}</p>}
            </div>
          ) : mode === "custom" ? (
            <div className="space-y-4">
              <div>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <div className="shrink-0 text-sm font-semibold">最近输入的系统</div>
                  <p className="truncate text-xs text-muted-foreground">点击快速填入</p>
                </div>
                <div className="max-h-40 divide-y divide-border/40 overflow-y-auto rounded-xl border border-border/70 bg-white px-1.5 dark:bg-background">
                  {customHistory.length ? customHistory.map((system) => (
                    <button
                      key={system.id}
                      type="button"
                      onClick={() => setCustomSystemName(system.name)}
                      className={cn(
                        "flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left text-sm transition-colors hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        customSystemName.trim() === system.name && "bg-primary/5 text-primary"
                      )}
                    >
                      <span className="min-w-0 max-w-[420px] flex-1 truncate font-medium" title={system.name}>{system.name}</span>
                      {customSystemName.trim() === system.name && <Check className="size-4 shrink-0" />}
                    </button>
                  )) : <p className="px-3 py-3 text-sm text-muted-foreground">暂无历史记录</p>}
                </div>
              </div>
              <div role="separator" className="border-t border-border" />
              <div>
                <label htmlFor="custom-system-name" className="mb-2 block text-sm font-semibold text-foreground">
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
                <p className="mt-2 text-xs text-muted-foreground">输入名称后即可作为本次需求的系统。</p>
              </div>
            </div>
          ) : (
            <>
              <label className="mb-2 block text-sm font-semibold text-foreground">发布单元（可多选）</label>
              <Popover
                open={selectOpen}
                onOpenChange={(open) => {
                  setSelectOpen(open)
                  if (!open) {
                    setQuery("")
                    setSubmittedKeyword("")
                  }
                }}
              >
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    role="combobox"
                    aria-expanded={selectOpen}
                    aria-label="选择发布单元"
                    className="flex h-10 w-full items-center gap-2 rounded-md border border-input bg-background-elevated px-3 text-left text-sm shadow-sm outline-none transition-colors hover:bg-muted/30 focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <span
                      title={selectedUnitIds.length ? `${alias.trim() ? `（${alias.trim()}）` : ""}${selectedSystemId}` : undefined}
                      className={cn(
                        "min-w-0 max-w-[420px] flex-1 truncate",
                        selectedUnitIds.length === 0 && "text-muted-foreground"
                      )}
                    >
                      {selectedUnitIds.length
                        ? `${alias.trim() ? `（${alias.trim()}）` : ""}${selectedSystemId}`
                        : "搜索并选择发布单元"}
                    </span>
                    <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
                  </button>
                </PopoverTrigger>
                <PopoverContent
                  align="start"
                  sideOffset={6}
                  className="z-[60] w-[var(--radix-popover-trigger-width)] overflow-hidden p-0"
                >
                  <div className="relative border-b border-border p-2">
                    <Search className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      value={query}
                      onChange={(event) => {
                        setQuery(event.target.value)
                        setSubmittedKeyword("")
                        setResults([])
                        setHasMore(false)
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault()
                          if (query.trim().length >= 3) {
                            setSubmittedKeyword(query.trim())
                            setSearchAttempt((attempt) => attempt + 1)
                          }
                        }
                      }}
                      placeholder="输入至少 3 个字符，按 Enter 搜索"
                      aria-label="搜索发布单元"
                      className="h-9 bg-background-elevated pl-8"
                      autoFocus
                    />
                  </div>
                  <div className="space-y-1.5 px-3 py-2 text-xs text-muted-foreground">
                    <div>发布单元示例：LQ13.11_MONITOR</div>
                    <div>对应的服务单元示例：LQ13.11@MONITOR_PRD_PRD</div>
                    <div>
                      输入至少 3 个字符后按{" "}
                      <span className="font-semibold text-foreground">Enter 查询</span>
                    </div>
                    <div className="font-semibold text-foreground">
                      搜索发布单元 ID 时区分大小写
                    </div>
                  </div>
                  <div role="listbox" className="max-h-64 overscroll-contain overflow-y-auto p-1.5">
                    {loading ? (
                      <div className="flex items-center justify-center gap-2 px-3 py-8 text-sm text-muted-foreground">
                        <Loader2 className="size-4 animate-spin" />
                        正在搜索...
                      </div>
                    ) : !submittedKeyword && history.length > 0 ? (
                      <>
                        <div className="mb-1 flex items-center gap-2 border-t border-border px-2.5 pb-1.5 pt-3 text-sm font-semibold text-foreground">
                          <History className="size-4 text-primary" aria-hidden="true" />
                          你选择过的发布单元
                        </div>
                        {[...history]
                          .reverse()
                          .filter((unit) => unit.deployUnit.includes(query.trim()))
                          .map((unit) => (
                            <button
                              key={unit.deployUnit}
                              type="button"
                              role="option"
                              aria-selected={unit.deployUnit.includes(",") ? selectedSystemId === unit.deployUnit : selectedUnitIds.includes(unit.deployUnit)}
                              onClick={() => selectUnit(unit)}
                              className="flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
                            >
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-medium">
                                  {unit.deployUnit}
                                </span>
                                <span className="block truncate text-xs text-muted-foreground">
                                  {unit.deployUnitName}
                                </span>
                              </span>
                              {(unit.deployUnit.includes(",") ? selectedSystemId === unit.deployUnit : selectedUnitIds.includes(unit.deployUnit)) && (
                                <Check className="size-4 shrink-0 text-primary" />
                              )}
                            </button>
                          ))}
                      </>
                    ) : !submittedKeyword ? (
                      <div className="px-3 py-8 text-center text-sm text-muted-foreground">
                        {query.trim().length >= 3 ? "按 " : "输入至少 3 个字符后按 "}
                        <span className="font-semibold text-foreground">Enter 查询</span>
                        <br />
                        <span className="font-semibold text-foreground">
                          搜索发布单元 ID 时区分大小写
                        </span>
                      </div>
                    ) : searchFailed ? (
                      <div className="px-3 py-8 text-center text-sm text-muted-foreground">
                        搜索失败，请按 Enter 重试
                      </div>
                    ) : results.length === 0 ? (
                      <div className="px-3 py-8 text-center text-sm text-muted-foreground">
                        没有找到匹配的发布单元
                      </div>
                    ) : (
                      results.map((unit) => (
                        <button
                          key={unit.deployUnit}
                          type="button"
                          role="option"
                          aria-selected={selectedUnitIds.includes(unit.deployUnit)}
                          onClick={() => selectUnit(unit, true)}
                          className={cn(
                            "flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:outline-none",
                            selectedUnitIds.includes(unit.deployUnit) && "bg-muted/70"
                          )}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium text-foreground">
                              {unit.deployUnit}
                            </span>
                            <span className="block truncate text-xs text-muted-foreground">
                              {displayRequirementSystemName({
                                name: unit.deployUnitName,
                                alias: systemList.find((item) => item.id === unit.deployUnit)?.alias
                              })}
                            </span>
                          </span>
                          <Check
                            className={cn(
                              "size-4 shrink-0 text-primary",
                              !selectedUnitIds.includes(unit.deployUnit) && "invisible"
                            )}
                          />
                        </button>
                      ))
                    )}
                    {hasMore && !loading && (
                      <div className="px-3 py-2 text-xs text-muted-foreground">
                        仅显示前 20 条，请输入更精确的发布单元 ID
                      </div>
                    )}
                  </div>
                </PopoverContent>
              </Popover>
              {selectedUnitIds.length > 0 && (
                <p className="mt-2 text-xs text-muted-foreground">
                  已选择 {selectedUnitIds.length} 个发布单元；再次点击可取消选择。
                </p>
              )}
              <label
                htmlFor="deploy-unit-alias"
                className="mb-2 mt-4 block text-sm font-semibold text-foreground"
              >
                别名{selectedUnitIds.length > 1 ? "（必填）" : "（选填）"}
              </label>
              <Input
                id="deploy-unit-alias"
                value={alias}
                onChange={(event) => setAlias(event.target.value)}
                disabled={selectedUnitIds.length === 0}
                placeholder={selectedUnitIds.length > 1 ? "为这组发布单元设置别名" : "为发布单元设置别名"}
                maxLength={50}
              />
            </>
          )}
        </div>
        <DialogFooter className="mt-5 items-center gap-3 border-t border-border bg-background-secondary px-6 py-3">
          <Button type="button" variant="outline" onClick={onCancel}>
            取消
          </Button>
          <Button
            type="button"
            disabled={mode === "domain" ? !domain : mode === "custom" ? !customSystemName.trim() : selectedUnitIds.length === 0 || (selectedUnitIds.length > 1 && !alias.trim())}
            onClick={() => {
              if (mode === "domain") {
                if (!domain) return
                const epicTitle = epics.find((item) => item.code === epicCode)?.title
                const selection = { domain, ...(epicCode ? { epicRequirementCode: epicCode, ...(epicTitle ? { epicRequirementTitle: epicTitle } : {}) } : {}) }
                const next = [selection, ...domainHistory.filter((item) => item.domain.id !== domain.id || item.epicRequirementCode !== (epicCode || undefined))].slice(0, 20)
                updateRequirementSettings((current) => ({ ...current, domainHistory: next }))
                onConfirm(upsertDomainSystem(domain).id, selection)
                return
              }
              if (mode === "custom") {
                onConfirm(addCustomSystem(customSystemName).id)
                return
              }
              if (!selectedSystemId) return
              if (selectedUnitIds.length > 1 && !selectedSystem) {
                const names = selectedUnitIds.map((id) =>
                  systemList.find((item) => item.id === id)?.name ?? id
                )
                upsertDeployUnit({ deployUnit: selectedSystemId, deployUnitName: names.join("、") } as HarnessDeployUnitSearchItem)
              }
              setDeployUnitAlias(selectedSystemId, alias)
              onConfirm(selectedSystemId)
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
