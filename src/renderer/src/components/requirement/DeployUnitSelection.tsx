import { useEffect, useState } from "react"
import { Check, ChevronsUpDown, History, Loader2, Search } from "lucide-react"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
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

export function DeployUnitSelection({
  initialSystemId,
  onConfirm
}: {
  initialSystemId: string | null
  onConfirm: (systemId: string) => void
}): React.JSX.Element {
  const initialSystem = useRequirementStore
    .getState()
    .systemList.find((item) => item.id === initialSystemId)
  const [query, setQuery] = useState("")
  const [submittedKeyword, setSubmittedKeyword] = useState("")
  const [searchAttempt, setSearchAttempt] = useState(0)
  const [history, setHistory] = useState(readDeployUnitHistory)
  const [selectOpen, setSelectOpen] = useState(false)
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
  const systemList = useRequirementStore((state) => state.systemList)
  const setDeployUnitAlias = useRequirementStore((state) => state.setDeployUnitAlias)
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
              title={
                selectedUnitIds.length
                  ? `${alias.trim() ? `（${alias.trim()}）` : ""}${selectedSystemId}`
                  : undefined
              }
              className={cn(
                "min-w-0 flex-1 truncate",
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
            <div className="font-semibold text-foreground">搜索发布单元 ID 时区分大小写</div>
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
                      aria-selected={
                        unit.deployUnit.includes(",")
                          ? selectedSystemId === unit.deployUnit
                          : selectedUnitIds.includes(unit.deployUnit)
                      }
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
                      {(unit.deployUnit.includes(",")
                        ? selectedSystemId === unit.deployUnit
                        : selectedUnitIds.includes(unit.deployUnit)) && (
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
                <span className="font-semibold text-foreground">搜索发布单元 ID 时区分大小写</span>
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
      <Button
        type="button"
        disabled={!selectedSystemId || (selectedUnitIds.length > 1 && !alias.trim())}
        onClick={() => {
          if (
            selectedUnitIds.length > 1 &&
            !systemList.some((item) => item.id === selectedSystemId && item.category === "发布单元")
          ) {
            const names = selectedUnitIds.map(
              (id) => systemList.find((item) => item.id === id)?.name ?? id
            )
            upsertDeployUnit({
              deployUnit: selectedSystemId,
              deployUnitName: names.join("、")
            } as HarnessDeployUnitSearchItem)
          }
          setDeployUnitAlias(selectedSystemId, alias)
          onConfirm(selectedSystemId)
        }}
      >
        确认
      </Button>
    </>
  )
}
