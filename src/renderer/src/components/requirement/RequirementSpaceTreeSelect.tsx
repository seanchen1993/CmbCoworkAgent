import { useState } from "react"
import { Check, ChevronDown, Layers3 } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { KanbanTroopNode } from "@/api/leanstar-requirements"

export function RequirementSpaceTreeSelect({
  namespaces,
  organizationTree,
  selectedOrgId,
  loading,
  fullWidth = false,
  onSelect
}: {
  namespaces: KanbanTroopNode[]
  organizationTree: KanbanTroopNode[]
  selectedOrgId: string
  loading: boolean
  fullWidth?: boolean
  onSelect: (id: string) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const selected = namespaces.find((node) => node.deptCode === selectedOrgId)

  const renderNodes = (nodes: KanbanTroopNode[], depth: number): (React.JSX.Element | null)[] =>
    nodes.map((node) => {
      const children = node.subOrganizationWithSpaces ?? []
      const isLeaf = children.length === 0
      if (isLeaf && !node.deptCode) return null
      return isLeaf ? (
        <button
          key={node.deptCode}
          type="button"
          role="treeitem"
          aria-level={depth + 1}
          aria-selected={selectedOrgId === node.deptCode}
          title={`${node.name}（${node.pathName}）`}
          onClick={() => {
            onSelect(node.deptCode)
            setOpen(false)
          }}
          className={`group flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs outline-none transition-colors ${selectedOrgId === node.deptCode ? "bg-primary/10 text-foreground hover:bg-primary/15 focus-visible:bg-primary/15" : "text-foreground hover:bg-muted focus-visible:bg-muted"}`}
        >
          <span className="flex min-w-0 items-start gap-2">
            <span
              className={`size-1.5 shrink-0 rounded-full ${selectedOrgId === node.deptCode ? "bg-primary" : "bg-muted-foreground/40"}`}
            />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate font-medium">{node.name}</span>
              <span
                className={`truncate text-[10px] ${selectedOrgId === node.deptCode ? "text-foreground/70" : "text-muted-foreground"}`}
              >
                （{node.pathName}）
              </span>
            </span>
          </span>
          {selectedOrgId === node.deptCode && <Check className="size-3.5 shrink-0 text-primary" />}
        </button>
      ) : (
        <div key={node.deptCode} role="treeitem" aria-level={depth + 1} aria-expanded="true">
          <div
            className={`flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium ${depth === 0 ? "bg-muted/60 text-foreground" : "text-muted-foreground"}`}
          >
            <ChevronDown className="size-3 shrink-0 opacity-60" />
            <span className="truncate" title={node.pathName}>
              {node.name}
            </span>
          </div>
          <div role="group" className="ml-3.5 border-l border-border/70 pl-2">
            {renderNodes(children, depth + 1)}
          </div>
        </div>
      )
    })

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-controls="requirement-space-tree"
          aria-label="需求列表空间筛选"
          disabled={!namespaces.length}
          className={`flex ${fullWidth ? "h-10 w-full" : "h-8 w-[200px]"} items-center justify-between gap-2 rounded-md border border-border bg-background-elevated px-2.5 text-xs font-medium transition-colors hover:border-primary focus:border-primary focus:outline-none disabled:opacity-50`}
        >
          <Layers3 className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-left" title={selected?.pathName}>
            {selected?.name || (loading ? "加载空间中..." : "暂无可访问空间")}
          </span>
          <ChevronDown className="size-3.5 shrink-0 opacity-50" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[360px] p-2 shadow-lg">
        <div className="border-b border-border px-2 pb-2.5 pt-1">
          <div className="text-xs font-semibold text-foreground">选择组织</div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">仅可选择最末级组织（最多 7 层）</div>
        </div>
        <div
          id="requirement-space-tree"
          role="tree"
          aria-label="需求空间组织"
          aria-multiselectable="false"
          className="mt-1 max-h-80 space-y-0.5 overflow-y-auto pr-1"
        >
          {renderNodes(organizationTree, 0)}
        </div>
      </PopoverContent>
    </Popover>
  )
}
