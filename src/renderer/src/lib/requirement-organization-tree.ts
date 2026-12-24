import type { KanbanTroopNode } from "@/api/leanstar-requirements"

const MAX_ORGANIZATION_DEPTH = 7

/** 根节点为第 1 层，各分支保留实际末级，最多到第 7 层。 */
export function limitOrganizationTree(
  nodes: KanbanTroopNode[],
  depth = 1
): KanbanTroopNode[] {
  return nodes.map((node) => {
    const children = node.subOrganizationWithSpaces
    if (!children?.length) return node
    return {
      ...node,
      subOrganizationWithSpaces:
        depth === MAX_ORGANIZATION_DEPTH ? [] : limitOrganizationTree(children, depth + 1)
    }
  })
}

/** 只从已裁剪的组织树中取可选末级节点。 */
export function leafTroops(nodes: KanbanTroopNode[]): KanbanTroopNode[] {
  return nodes.flatMap((node) => {
    const children = node.subOrganizationWithSpaces
    return children?.length ? leafTroops(children) : node.deptCode ? [node] : []
  })
}
