import { useId } from "react"
import { ArrowUpRight, Check } from "lucide-react"
import { BotAvatar } from "@/components/bots/BotAvatar"
import { cn } from "@/lib/utils"
import type { BotFeatureTarget } from "../../../../shared/bots/feature"

export const unavailableLabels = { archived: "Bot 已归档" }

export function targetKey(target: BotFeatureTarget) {
  return target.botId
}

export function TargetAvatar({
  target,
  small = false
}: {
  target: BotFeatureTarget
  small?: boolean
}) {
  const size = small ? 20 : 30
  return <BotAvatar color={target.color} shape={target.shape} size={size} animated={false} />
}

export function FeatureBotTargetList({
  targets,
  value,
  disabled,
  onSelect,
  onNavigate
}: {
  targets: BotFeatureTarget[]
  value: string
  disabled: boolean
  onSelect: (target: BotFeatureTarget | null) => void
  onNavigate: (target: BotFeatureTarget) => void
}) {
  const name = useId()
  const rowClass = "flex w-full min-w-0 items-center gap-3 rounded-md px-3 py-2 text-left"
  return (
    <>
      <fieldset disabled={disabled} className="min-h-0 px-4 pb-4">
        {targets.map((target) => {
          const key = targetKey(target)
          const text = (
            <>
              <TargetAvatar target={target} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{target.label}</span>
              </span>
            </>
          )
          if (target.linked) {
            return (
              <button
                key={key}
                type="button"
                disabled={Boolean(target.unavailable)}
                aria-label={`打开项目对话 · ${target.label}`}
                className={cn(
                  rowClass,
                  "hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                )}
                onClick={() => onNavigate(target)}
              >
                {text}
                {target.unavailable ? (
                  <span className="text-xs text-muted-foreground">
                    {unavailableLabels[target.unavailable]}
                  </span>
                ) : (
                  <ArrowUpRight
                    aria-hidden="true"
                    className="size-4 text-muted-foreground"
                  />
                )}
              </button>
            )
          }
          if (target.unavailable) return (
            <div key={key} aria-disabled="true" className={cn(rowClass, "text-muted-foreground")}>
              {text}
              <span className="max-w-28 text-right text-xs">{unavailableLabels[target.unavailable]}</span>
            </div>
          )
          const selected = key === value
          return (
            <label
              key={key}
              className={cn(
                rowClass,
                "relative cursor-pointer has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                selected
                  ? "bg-foreground/[0.045] ring-1 ring-inset ring-foreground/15"
                  : "hover:bg-muted/60"
              )}
            >
              <input
                type="radio"
                name={name}
                value={key}
                checked={selected}
                className="sr-only"
                aria-label={target.botName}
                onChange={() => onSelect(target)}
              />
              {text}
              <span
                aria-hidden="true"
                className={cn(
                  "grid size-4 shrink-0 place-items-center rounded-full border",
                  selected
                    ? "border-foreground bg-foreground text-background"
                    : "border-muted-foreground/35"
                )}
              >
                {selected && <Check className="size-3" strokeWidth={2.5} />}
              </span>
            </label>
          )
        })}
      </fieldset>
      {!targets.length && (
        <p role="status" className="px-3 py-5 text-center text-sm text-muted-foreground">
          请先为项目选择负责 Bot。
        </p>
      )}
    </>
  )
}
