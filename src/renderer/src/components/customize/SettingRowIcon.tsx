import type { LucideIcon } from "lucide-react"

export function SettingRowIcon({ icon: Icon }: { icon: LucideIcon }): React.JSX.Element {
  return (
    <span aria-hidden="true" className="mt-0.5 flex size-8 shrink-0 items-center justify-center self-start rounded-md bg-background/80 text-muted-foreground shadow-sm ring-1 ring-border/60">
      <Icon className="size-4" />
    </span>
  )
}
