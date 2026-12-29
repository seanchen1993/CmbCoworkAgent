import { Check, ChevronDown, Minus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import {
  EFFICIENCY_FILTER_MENU,
  EFFICIENCY_FILTER_OPTION,
  EFFICIENCY_FILTER_TRIGGER
} from "../efficiency-filter-styles"

const ALL_TYPES = "全部特性类型"
const BUSINESS_TYPES = new Set(["业务类", "报表类", "数据应用类", "指标类", "入湖类", "模型算法类"])
const TECHNICAL_TYPES = new Set(["技术类", "技术类特性", "非开发类"])

function TypeOption({
  label,
  checked,
  group = false,
  disabled = false,
  onClick
}: {
  label: string
  checked: boolean | "mixed"
  group?: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-label={group ? `${label}（大类）` : undefined}
      aria-checked={checked}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        EFFICIENCY_FILTER_OPTION,
        "flex w-full items-center gap-2 disabled:cursor-default disabled:text-muted-foreground disabled:hover:bg-transparent",
        group && "font-medium"
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "flex size-3.5 shrink-0 items-center justify-center rounded-sm border border-muted-foreground/50",
          checked && "border-primary bg-primary text-primary-foreground"
        )}
      >
        {checked === "mixed" && <Minus className="size-3" />}
        {checked === true && <Check className="size-3" />}
      </span>
      <span className="truncate">{label}</span>
    </button>
  )
}

export function FeatureTypeFilter({
  options,
  value,
  onChange
}: {
  options: string[]
  value: string[]
  onChange: (types: string[]) => void
}) {
  const groups: Record<string, string[]> = { 业务类: [], 技改类: [], 其他类: [] }
  for (const type of new Set([...options, ...value])) {
    if (BUSINESS_TYPES.has(type)) groups.业务类.push(type)
    else if (TECHNICAL_TYPES.has(type)) groups.技改类.push(type)
    else groups.其他类.push(type)
  }

  const selected = new Set(value)
  const title = value.length > 1 ? `已选 ${value.length} 种类型` : (value[0] ?? ALL_TYPES)
  const toggleTypes = (types: string[], remove: boolean): void => {
    const next = new Set(value)
    for (const type of types) {
      if (remove) next.delete(type)
      else next.add(type)
    }
    onChange([...next].sort((a, b) => a.localeCompare(b, "zh-CN")))
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          aria-label="特性类型"
          title={title}
          variant="outline"
          size="sm"
          className={cn(EFFICIENCY_FILTER_TRIGGER, "w-40")}
        >
          <span className="truncate">{title}</span>
          <ChevronDown />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="特性类型筛选"
        className={cn(EFFICIENCY_FILTER_MENU, "w-56 max-w-[calc(100vw-2rem)] p-1")}
      >
        <TypeOption label={ALL_TYPES} checked={!value.length} onClick={() => onChange([])} />
        <div className="my-1 h-px bg-border" />
        <div className="max-h-64 space-y-1 overflow-y-auto">
          {Object.entries(groups).map(([label, types]) => {
            const count = types.filter((type) => selected.has(type)).length
            const allSelected = count > 0 && count === types.length
            return (
              <div key={label} role="group" aria-label={label}>
                <TypeOption
                  label={label}
                  checked={allSelected || (count > 0 && "mixed")}
                  group
                  disabled={!types.length}
                  onClick={() => toggleTypes(types, allSelected)}
                />
                <div className="pl-4">
                  {types.map((type) => (
                    <TypeOption
                      key={type}
                      label={type}
                      checked={selected.has(type)}
                      onClick={() => toggleTypes([type], selected.has(type))}
                    />
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}
