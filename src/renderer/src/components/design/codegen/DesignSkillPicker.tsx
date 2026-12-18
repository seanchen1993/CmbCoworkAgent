import { useEffect, useId, useMemo, useRef, useState } from "react"
import { Check, ChevronDown, Search } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import type { SkillMetadata } from "@/types"

export function DesignSkillPicker({
  skills,
  value,
  disabled,
  onChange
}: {
  skills: SkillMetadata[]
  value: string
  disabled: boolean
  onChange: (path: string) => void
}) {
  const listId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [side, setSide] = useState<"top" | "bottom">("bottom")
  const [query, setQuery] = useState("")
  const [highlight, setHighlight] = useState(0)
  const activeOption = useRef<HTMLButtonElement>(null)
  const options = useMemo(
    () => [
      { path: "", name: "不指定技能", source: "" },
      ...skills.map(({ path, name, pluginName }) => ({ path, name, source: pluginName || "本地" }))
    ],
    [skills]
  )
  const selectedIndex = options.findIndex((option) => option.path === value)
  const selected = options[selectedIndex]
  const label = selected
    ? [selected.name, selected.source].filter(Boolean).join(" · ")
    : "所选技能已不可用"
  const keyword = query.trim().toLowerCase()
  const matches = keyword
    ? options.filter(
        (option) =>
          option.name.toLowerCase().includes(keyword) ||
          option.source.toLowerCase().includes(keyword)
      )
    : options
  const active = Math.min(highlight, matches.length - 1)

  useEffect(() => {
    if (open) activeOption.current?.scrollIntoView({ block: "nearest" })
  }, [open, active, keyword])

  function choose(path: string) {
    onChange(path)
    setOpen(false)
  }

  return (
    <div className="space-y-2 text-sm">
      <label htmlFor={listId + "-trigger"} className="block font-medium">
        技能（可选）
      </label>
      <Popover
        open={open && !disabled}
        onOpenChange={(next) => {
          setOpen(next)
          if (next) {
            const top = trigger.current?.getBoundingClientRect().top ?? 0
            setSide(top > window.innerHeight / 2 ? "top" : "bottom")
            setQuery("")
            setHighlight(Math.max(0, selectedIndex))
          }
        }}
      >
        <PopoverTrigger asChild>
          <button
            ref={trigger}
            id={listId + "-trigger"}
            type="button"
            role="combobox"
            disabled={disabled}
            className="flex w-full items-center gap-2 rounded-md border border-input bg-background px-2 py-1.5 text-left focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
          >
            <span className="flex-1 truncate" title={label}>
              {label}
            </span>
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          side={side}
          aria-label="选择技能"
          collisionPadding={12}
          onOpenAutoFocus={() => activeOption.current?.scrollIntoView({ block: "nearest" })}
          className="group z-[60] flex max-h-[var(--radix-popover-content-available-height)] w-[var(--radix-popover-trigger-width)] flex-col overflow-hidden p-0 text-sm data-[side=top]:flex-col-reverse [-webkit-app-region:no-drag]"
        >
          <div className="flex shrink-0 items-center gap-2 px-3 group-data-[side=top]:border-t group-data-[side=bottom]:border-b">
            <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <input
              type="search"
              aria-label="搜索技能"
              aria-controls={listId}
              aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
              placeholder="搜索技能名称或插件名称"
              className="h-10 min-w-0 flex-1 bg-transparent outline-none"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setHighlight(0)
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229 || active < 0) return
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault()
                  const step = event.key === "ArrowDown" ? 1 : -1
                  setHighlight((active + step + matches.length) % matches.length)
                } else if (event.key === "Enter") {
                  event.preventDefault()
                  choose(matches[active].path)
                }
              }}
            />
          </div>
          <div
            id={listId}
            role="listbox"
            aria-label="技能"
            className="max-h-64 overflow-y-auto overscroll-contain p-1"
          >
            {matches.map(({ path, name, source }, index) => (
              <button
                key={path}
                id={`${listId}-${index}`}
                ref={index === active ? activeOption : undefined}
                role="option"
                aria-selected={value === path}
                type="button"
                tabIndex={-1}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setHighlight(index)}
                onClick={() => choose(path)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-sm px-2 py-2 text-left",
                  index === active && "bg-background-interactive"
                )}
              >
                <span className="min-w-0 flex-1 truncate" title={name}>
                  {name}
                </span>
                {source && (
                  <span
                    className="max-w-[45%] truncate text-xs text-muted-foreground"
                    title={source}
                  >
                    {source}
                  </span>
                )}
                <Check
                  aria-hidden
                  className={cn("size-4 shrink-0 text-primary", value !== path && "invisible")}
                />
              </button>
            ))}
          </div>
          {!matches.length && (
            <p role="status" className="px-3 pb-4 pt-2 text-center text-muted-foreground">
              未找到匹配的技能
            </p>
          )}
        </PopoverContent>
      </Popover>
    </div>
  )
}
