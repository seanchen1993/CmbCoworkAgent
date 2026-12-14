import type React from "react"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { cn } from "@/lib/utils"
import type { KnowledgeBaseListItem } from "../../../../shared/knowledge-base-types"

export function KnowledgeDepositionTarget({
  items,
  value,
  disabled,
  onChange,
  ariaInvalid,
  triggerRef
}: {
  items: KnowledgeBaseListItem[]
  value: string
  disabled: boolean
  onChange: (id: string) => void
  ariaInvalid?: boolean
  triggerRef?: React.Ref<HTMLButtonElement>
}): React.JSX.Element {
  return (
    <div className="space-y-2">
      <span className="flex items-center gap-1 text-sm font-medium">
        <span>选择要沉淀的公共系统约束</span>
        <span className="text-destructive">*</span>
      </span>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger
          ref={triggerRef}
          aria-label="选择要沉淀的公共系统约束"
          aria-invalid={ariaInvalid ? true : undefined}
          className={cn(ariaInvalid && "border-destructive focus:ring-destructive")}
        >
          <SelectValue placeholder="请选择要沉淀的公共系统约束" />
        </SelectTrigger>
        <SelectContent className="z-[70]">
          {items.map((item) => (
            <SelectItem
              key={item.idKey}
              value={item.idKey}
              disabled={
                !item.workspaces.some(
                  (workspace) =>
                    workspace.role === "write" && workspace.localValid && !workspace.syncing
                )
              }
            >
              {item.name}（{item.gitRef}）
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}
