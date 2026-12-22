import { useId } from "react"
import { cn } from "@/lib/utils"

const DESIGN_MODES = [
  { id: "new", title: "纯新增", description: "从零开始设计新页面。" },
  { id: "existing", title: "增量设计", description: "修改已有页面或添加功能。" }
] as const

function ModeIllustration({ existing }: { existing: boolean }) {
  return (
    <svg
      aria-hidden="true"
      width="120"
      height="84"
      viewBox="0 0 120 84"
      className="h-auto w-28 max-w-full text-primary"
    >
      <g transform="rotate(-9 57 42)">
        <rect x="17" y="12" width="76" height="56" rx="7" fill="currentColor" opacity=".14" />
      </g>
      <rect
        x="24"
        y="16"
        width="76"
        height="56"
        rx="7"
        fill="var(--background-elevated)"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path d="M24 29H100" stroke="currentColor" opacity=".45" />
      <path
        d="M32 22.5h.1m5 0h.1m5 0h.1"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
      {existing ? (
        <>
          <rect x="31" y="36" width="17" height="29" rx="3" fill="currentColor" opacity=".2" />
          <path
            d="M55 39h28M55 46h18M55 53h26"
            stroke="currentColor"
            strokeWidth="3"
            strokeLinecap="round"
            opacity=".5"
          />
          <path
            d="m76 67 2-9 23-23q2-2 4 0l3 3q2 2 0 4L85 65Z"
            fill="currentColor"
            stroke="var(--background-elevated)"
            strokeWidth="2"
          />
        </>
      ) : (
        <>
          <path
            d="M62 41v18M53 50h18"
            stroke="currentColor"
            strokeWidth="3"
            strokeLinecap="round"
          />
          <path
            d="M100 2q1 12 13 13-12 1-13 13-1-12-13-13 12-1 13-13Z"
            fill="currentColor"
            stroke="var(--background-elevated)"
            strokeWidth="1.5"
          />
        </>
      )}
    </svg>
  )
}

export type DesignCreationMode = (typeof DESIGN_MODES)[number]["id"]

export function DesignCreationModePicker({
  mode,
  onChange,
  disabled
}: {
  mode: DesignCreationMode
  onChange: (mode: DesignCreationMode) => void
  disabled: boolean
}) {
  const id = useId()
  return (
    <fieldset className="mt-6 grid min-w-0 gap-3 sm:grid-cols-2 sm:gap-4" disabled={disabled}>
      <legend className="sr-only">设计方式</legend>
      {DESIGN_MODES.map(({ id: value, title, description }) => (
        <label
          key={value}
          className={cn(
            "relative flex min-w-0 cursor-pointer items-center gap-3 rounded-2xl border bg-background-elevated p-4 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-4 has-[:focus-visible]:outline-ring sm:flex-col sm:items-start sm:gap-4 sm:p-6",
            mode === value
              ? "border-primary bg-primary/5 ring-1 ring-primary"
              : "border-border-emphasis hover:border-primary/60",
            disabled && "cursor-wait"
          )}
        >
          <input
            type="radio"
            name={id}
            value={value}
            aria-label={title}
            aria-describedby={id + value}
            checked={mode === value}
            onChange={() => onChange(value)}
            className="absolute right-4 top-4 size-4 cursor-pointer appearance-none rounded-full border border-muted-foreground/60 bg-background-elevated checked:border-[5px] checked:border-primary sm:right-5 sm:top-5"
          />
          <span className="w-20 shrink-0 sm:w-auto">
            <ModeIllustration existing={value === "existing"} />
          </span>
          <span className="min-w-0 pr-4 sm:pr-0">
            <span className="block text-base font-semibold">{title}</span>
            <span id={id + value} className="mt-1 block text-sm leading-6 text-muted-foreground">
              {description}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  )
}
