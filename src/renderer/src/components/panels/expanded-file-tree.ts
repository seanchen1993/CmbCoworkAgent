import type { WorkspaceFileTreeNode } from "@/lib/workspace-file-tree-projection"

/** Default-expanded artifact trees use one page across all directories. */
export function flattenExpandedFileTree(
  nodes: WorkspaceFileTreeNode[],
  collapsed: ReadonlySet<string>
): { node: WorkspaceFileTreeNode; depth: number }[] {
  const rows: { node: WorkspaceFileTreeNode; depth: number }[] = []
  const visit = (children: WorkspaceFileTreeNode[], depth: number): void => {
    for (const node of children) {
      rows.push({ node, depth })
      if (node.is_dir && !collapsed.has(node.path)) visit(node.children, depth + 1)
    }
  }
  visit(nodes, 0)
  return rows
}
