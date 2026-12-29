import { useMemo, useState, type ReactNode } from "react"
import type { WorkspaceFileTreeNode } from "@/lib/workspace-file-tree-projection"

import { flattenExpandedFileTree } from "./expanded-file-tree"

/** Bounded rendering for trees whose folders are expanded by default. */
export function ExpandedFileTreeList({
  nodes,
  fileSnapshot,
  collapsed,
  activePath,
  renderRow,
  pageSize
}: {
  nodes: WorkspaceFileTreeNode[]
  fileSnapshot: unknown
  collapsed: ReadonlySet<string>
  activePath?: string
  renderRow: (node: WorkspaceFileTreeNode, depth: number) => ReactNode
  pageSize: number
}) {
  // The projection can update its nodes in-place; the file snapshot is the generation.
  const rows = useMemo(() => {
    void fileSnapshot
    return flattenExpandedFileTree(nodes, collapsed)
  }, [nodes, collapsed, fileSnapshot])
  const activeIndex = useMemo(
    () => (activePath ? rows.findIndex(({ node }) => node.path === activePath) : -1),
    [rows, activePath]
  )
  const initialPage = activeIndex < 0 ? 0 : Math.floor(activeIndex / pageSize)
  const [selection, setSelection] = useState({ activePath, page: initialPage })
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize))
  const page = Math.min(
    selection.activePath === activePath ? selection.page : initialPage,
    pageCount - 1
  )
  const pageStart = page * pageSize
  const pageEnd = Math.min(pageStart + pageSize, rows.length)
  return (
    <>
      {rows.slice(pageStart, pageEnd).map(({ node, depth }) => renderRow(node, depth))}
      {pageCount > 1 && (
        <div className="flex items-center justify-between gap-2 py-1.5 pr-3 pl-2 text-[11px] text-muted-foreground">
          <button
            type="button"
            disabled={page === 0}
            className="hover:text-foreground disabled:opacity-35"
            onClick={() => setSelection({ activePath, page: page - 1 })}
          >
            上一页
          </button>
          <span className="tabular-nums">
            {pageStart + 1}-{pageEnd} / {rows.length}
          </span>
          <button
            type="button"
            disabled={page >= pageCount - 1}
            className="hover:text-foreground disabled:opacity-35"
            onClick={() => setSelection({ activePath, page: page + 1 })}
          >
            下一页
          </button>
        </div>
      )}
    </>
  )
}
