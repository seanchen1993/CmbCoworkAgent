import { useRef, useState } from "react"
import { Ellipsis, RefreshCw, RotateCcw, Palette, Users, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { findRequirementDevelopmentThreads, findRequirementDevelopmentAssociation, removeRequirementDevelopmentAssociation } from "@/lib/requirement-development"
import { listAllRequirementDesignEntries } from "@/lib/requirement-design-entry"
import { useAppStore } from "@/lib/store"
import { cn } from "@/lib/utils"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { REQUIREMENT_GROUP_ENABLED, RequirementGroupHint, type RequirementGroupAction } from "./RequirementGroupReview"
import { RequirementResetDialog } from "./RequirementResetDialog"
import type { RequirementRecord, RequirementPrdManifest } from "./requirement-data"

const getResetAvailability = async (requirement: RequirementRecord, manifest: RequirementPrdManifest | null) => {
  const current = manifest ?? requirement.prdManifest
  const designIds = new Set([
    current.prd.htmlId,
    ...current.functions.map((entry) => entry.htmlId),
    ...listAllRequirementDesignEntries(requirement.id).map((entry) => entry.htmlId)
  ].filter(Boolean))
  const developmentIds = [...new Set([
    ...requirement.developmentThreadIds,
    ...findRequirementDevelopmentThreads(requirement.id, useAppStore.getState().threads).map((thread) => thread.thread_id),
    findRequirementDevelopmentAssociation(requirement.id)?.threadId
  ].filter((id): id is string => Boolean(id?.trim())))]
  const [design, development] = await Promise.all([
    designIds.size > 0 ? window.api.design.sessions.list().then((sessions) => sessions.some((session) => designIds.has(session.id))).catch(() => false) : false,
    Promise.all(developmentIds.map((id) => window.api.threads.get(id).catch(() => null))).then((threads) => threads.some(Boolean))
  ])
  return { design, development }
}

export type DraftRequirementAction = {
  id: string
  label: string
  icon: LucideIcon
  onSelect: () => void
  disabled?: boolean
  expanded?: boolean
}

function ResetMenuItem({ available, icon: Icon, label, hint, onSelect }: {
  available: boolean
  icon: LucideIcon
  label: string
  hint: string
  onSelect: () => void
}): React.JSX.Element {
  const [hintOpen, setHintOpen] = useState(false)
  const item = <DropdownMenuItem disabled={!available} onSelect={onSelect}><Icon />{label}</DropdownMenuItem>
  if (available) return item
  return <Popover open={hintOpen} onOpenChange={setHintOpen}>
    <PopoverAnchor asChild>
      <div className="rounded-sm hover:bg-background-interactive/30"
        onMouseEnter={() => setHintOpen(true)} onMouseLeave={() => setHintOpen(false)}>{item}</div>
    </PopoverAnchor>
    <PopoverContent side="left" className="w-auto text-xs">{hint}</PopoverContent>
  </Popover>
}

export function DraftRequirementMoreActions({ requirement, manifest, refreshing, canRefresh, onRefresh, onResetDevelopment, onResetDesign, groupAction, actions = [] }: {
  requirement: RequirementRecord
  manifest: RequirementPrdManifest | null
  refreshing: boolean
  canRefresh: boolean
  onRefresh: () => void | Promise<void>
  onResetDevelopment: () => void | Promise<void>
  onResetDesign: () => void | Promise<void>
  groupAction: RequirementGroupAction
  actions?: DraftRequirementAction[]
}): React.JSX.Element {
  const [available, setAvailable] = useState({ design: false, development: false })
  const request = useRef(0)
  const [resetKind, setResetKind] = useState<"development" | "design" | null>(null)

  const checkAvailability = (open: boolean): void => {
    const token = ++request.current
    if (!open) return
    setAvailable({ design: false, development: false })
    void getResetAvailability(requirement, manifest).then((result) => {
      if (token === request.current) setAvailable(result)
    })
  }
  return <>
    <DropdownMenu onOpenChange={checkAvailability}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" className="size-7 text-muted-foreground" title="更多操作" aria-label="更多操作">
          <Ellipsis className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {actions.map(({ id, label, icon: Icon, onSelect, disabled }) =>
          <DropdownMenuItem key={id} disabled={disabled} onSelect={onSelect}><Icon />{label}</DropdownMenuItem>
        )}
        {actions.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem disabled={!canRefresh || refreshing} onSelect={() => void onRefresh()}>
          <RefreshCw className={cn(refreshing && "animate-spin")} />刷新状态
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <ResetMenuItem available={available.development} icon={RotateCcw} label="重置开发"
          hint="当前没有可重置的开发会话" onSelect={() => setResetKind("development")} />
        <ResetMenuItem available={available.design} icon={Palette} label="重置设计"
          hint="当前没有可重置的设计会话" onSelect={() => setResetKind("design")} />
        <DropdownMenuSeparator />
        {REQUIREMENT_GROUP_ENABLED ? <DropdownMenuItem disabled={groupAction.disabled} title={groupAction.title} onSelect={groupAction.onSelect}><Users />{groupAction.label}</DropdownMenuItem> :
          <RequirementGroupHint side="left"><DropdownMenuItem disabled><Users />{groupAction.label}</DropdownMenuItem></RequirementGroupHint>}
      </DropdownMenuContent>
    </DropdownMenu>
    <RequirementResetDialog
      open={resetKind !== null}
      onOpenChange={(open) => { if (!open) setResetKind(null) }}
      kind={resetKind ?? "design"}
      preserveDesign={Boolean(requirement.designSource)}
      onReset={async () => {
        if (resetKind === "development") {
          await onResetDevelopment()
          removeRequirementDevelopmentAssociation(requirement.id)
        } else if (resetKind === "design") await onResetDesign()
      }}
    />
  </>
}
