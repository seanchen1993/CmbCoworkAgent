import { useState } from "react"
import { Check, ChevronDown, Search } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { NamespaceTreeNode } from "@/api/leanstar-requirements"

function spaceOptionParts(node: NamespaceTreeNode): { name: string; orgPath: string } {
  const segments = node.pathName.split("/").filter(Boolean)
  return { name: segments.pop() || node.devopsOrgId, orgPath: segments.join("/") }
}

export function RequirementSpaceTreeSelect({
  namespaces,
  selectedOrgId,
  loading,
  onSelect
}: {
  namespaces: NamespaceTreeNode[]
  selectedOrgId: string
  loading: boolean
  onSelect: (id: string) => void
}): React.JSX.Element {
  const [spaceSelectOpen, setSpaceSelectOpen] = useState(false)
  const [spaceQuery, setSpaceQuery] = useState("")
  const selectedSpaceName = namespaces
    .find((node) => node.devopsOrgId === selectedOrgId)
    ?.pathName.split("/")
    .pop()
  const filteredSpaceNamespaces = namespaces.filter((node) =>
    node.pathName.toLocaleLowerCase().includes(spaceQuery.trim().toLocaleLowerCase())
  )
  return (
    <Popover
      open={spaceSelectOpen}
      onOpenChange={(open) => {
        setSpaceSelectOpen(open)
        if (!open) setSpaceQuery("")
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          aria-expanded={spaceSelectOpen}
          aria-controls="requirement-space-options"
          aria-label="需求列表空间筛选"
          disabled={!namespaces.length}
          className="flex h-8 w-[180px] items-center justify-between gap-2 rounded-md border border-border bg-background-elevated px-2.5 text-xs font-medium shadow-none transition-colors hover:border-primary focus:border-primary focus:outline-none disabled:opacity-50"
        >
          <span className="min-w-0 flex-1 truncate text-left" title={selectedSpaceName}>
            {selectedSpaceName || (loading ? "加载空间中..." : "暂无可访问空间")}
          </span>
          <ChevronDown className="size-3.5 shrink-0 opacity-50" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[360px] p-1.5">
        <div className="relative mb-1.5">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            autoFocus
            type="search"
            value={spaceQuery}
            onChange={(event) => setSpaceQuery(event.target.value)}
            placeholder="搜索空间"
            aria-label="搜索需求空间"
            className="h-8 w-full rounded-md border bg-background pl-8 pr-2 text-xs outline-none focus:border-primary"
          />
        </div>
        <div id="requirement-space-options" role="listbox" className="max-h-64 overflow-y-auto">
          {filteredSpaceNamespaces.map((node) => {
            const { name, orgPath } = spaceOptionParts(node)
            return (
              <button
                key={node.devopsOrgId}
                type="button"
                role="option"
                aria-selected={selectedOrgId === node.devopsOrgId}
                onClick={() => {
                  onSelect(node.devopsOrgId)
                  setSpaceSelectOpen(false)
                  setSpaceQuery("")
                }}
                className="flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-left text-xs outline-none hover:bg-accent focus:bg-accent"
              >
                <span
                  className="flex min-w-0 flex-1 items-baseline"
                  title={orgPath ? `${name}（${orgPath}）` : name}
                >
                  <span className="max-w-[45%] shrink-0 truncate font-medium">{name}</span>
                  {orgPath && (
                    <span className="min-w-0 truncate text-muted-foreground">（{orgPath}）</span>
                  )}
                </span>
                {selectedOrgId === node.devopsOrgId ? (
                  <Check className="size-3.5 shrink-0" />
                ) : null}
              </button>
            )
          })}
          {filteredSpaceNamespaces.length === 0 && (
            <div className="px-2 py-4 text-center text-xs text-muted-foreground">
              没有匹配的空间
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
