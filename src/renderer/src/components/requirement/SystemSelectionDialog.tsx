import { useEffect, useState } from "react"
import { ArrowRight, Check, ChevronsUpDown, Loader2, Search } from "lucide-react"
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
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { getRequirementSettings } from "@/lib/requirement-product-store"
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
  description = "选择发布单元，或输入系统名称。",
  confirmLabel = "确认并开始需求沟通"
}: {
  initialSystemId: string | null
  onCancel: () => void
  onConfirm: (systemId: string) => void
  title?: string
  description?: string
  confirmLabel?: string
}): React.JSX.Element {
  const [query, setQuery] = useState("")
  const [submittedKeyword, setSubmittedKeyword] = useState("")
  const [searchAttempt, setSearchAttempt] = useState(0)
  const [history, setHistory] = useState(readDeployUnitHistory)
  const [selectOpen, setSelectOpen] = useState(false)
  const initialSystem = useRequirementStore
    .getState()
    .systemList.find((item) => item.id === initialSystemId)
  const [mode, setMode] = useState<"deployUnit" | "custom">(
    initialSystem?.category === "自定义" ? "custom" : "deployUnit"
  )
  const [customSystemName, setCustomSystemName] = useState(
    initialSystem?.category === "自定义" ? initialSystem.name : ""
  )
  const [selectedSystemId, setSelectedSystemId] = useState(
    initialSystem?.category === "发布单元" ? initialSystemId : null
  )
  const [alias, setAlias] = useState(initialSystem?.alias ?? "")
  const [results, setResults] = useState<HarnessDeployUnitSearchItem[]>([])
  const [loading, setLoading] = useState(false)
  const [searchFailed, setSearchFailed] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const upsertDeployUnit = useRequirementStore((state) => state.upsertDeployUnit)
  const addCustomSystem = useRequirementStore((state) => state.addCustomSystem)
  const setDeployUnitAlias = useRequirementStore((state) => state.setDeployUnitAlias)
  const systemList = useRequirementStore((state) => state.systemList)
  const selectedSystem = useRequirementStore((state) =>
    state.systemList.find(
      (system) => system.id === selectedSystemId && system.category === "发布单元"
    )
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
    setSelectedSystemId(unit.deployUnit)
    setAlias(systemList.find((item) => item.id === unit.deployUnit)?.alias ?? "")
    setSelectOpen(false)
    setQuery("")
    setSubmittedKeyword("")
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogHeader>
          <div className="px-6 pt-5">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="mt-1.5">{description}</DialogDescription>
          </div>
        </DialogHeader>
        <div className="px-6 pb-2 pt-5">
          <div className="mb-4 grid grid-cols-2 gap-2" role="group" aria-label="系统选择方式">
            <button
              type="button"
              aria-pressed={mode === "deployUnit"}
              onClick={() => setMode("deployUnit")}
              className={cn(
                "rounded-md border px-3 py-2 text-sm font-medium transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                mode === "deployUnit"
                  ? "border-primary bg-primary/10 text-primary"
                  : "border-border"
              )}
            >
              选择发布单元
            </button>
            <button
              type="button"
              aria-pressed={mode === "custom"}
              onClick={() => {
                setMode("custom")
                setSelectOpen(false)
              }}
              className={cn(
                "rounded-md border px-3 py-2 text-sm font-medium transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                mode === "custom" ? "border-primary bg-primary/10 text-primary" : "border-border"
              )}
            >
              自己输入系统
            </button>
          </div>
          {mode === "custom" ? (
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
              {systemList.some((system) => system.category === "自定义") && (
                <div className="mt-4">
                  <div className="mb-2 text-xs font-medium text-muted-foreground">
                    之前输入过的系统
                  </div>
                  <div className="max-h-36 space-y-1 overflow-y-auto rounded-md border border-border p-1">
                    {systemList
                      .filter((system) => system.category === "自定义")
                      .map((system) => (
                        <button
                          key={system.id}
                          type="button"
                          onClick={() => setCustomSystemName(system.name)}
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between rounded px-2.5 py-2 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            customSystemName.trim() === system.name && "bg-primary/10 text-primary"
                          )}
                        >
                          <span className="truncate">{system.name}</span>
                          {customSystemName.trim() === system.name && (
                            <Check className="size-4 shrink-0" />
                          )}
                        </button>
                      ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <>
              <label className="mb-2 block text-sm font-semibold text-foreground">发布单元</label>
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
                      className={cn(
                        "min-w-0 flex-1 truncate",
                        !selectedSystem && "text-muted-foreground"
                      )}
                    >
                      {selectedSystem
                        ? `${selectedSystem.id} · ${displayRequirementSystemName({ name: selectedSystem.name, alias: alias.trim() })}`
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
                        <div className="px-2.5 py-1.5 text-xs font-medium text-muted-foreground">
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
                              aria-selected={selectedSystemId === unit.deployUnit}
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
                              {selectedSystemId === unit.deployUnit && (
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
                          aria-selected={selectedSystemId === unit.deployUnit}
                          onClick={() => selectUnit(unit, true)}
                          className={cn(
                            "flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:outline-none",
                            selectedSystemId === unit.deployUnit && "bg-muted/70"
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
                              selectedSystemId !== unit.deployUnit && "invisible"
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
              <label
                htmlFor="deploy-unit-alias"
                className="mb-2 mt-4 block text-sm font-semibold text-foreground"
              >
                别名
              </label>
              <Input
                id="deploy-unit-alias"
                value={alias}
                onChange={(event) => setAlias(event.target.value)}
                disabled={!selectedSystem}
                placeholder="可选，为发布单元设置别名"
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
            disabled={mode === "custom" ? !customSystemName.trim() : !selectedSystem}
            onClick={() => {
              if (mode === "custom") {
                onConfirm(addCustomSystem(customSystemName).id)
                return
              }
              if (!selectedSystemId) return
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
