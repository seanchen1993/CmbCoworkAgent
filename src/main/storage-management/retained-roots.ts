import { lstatSync } from "node:fs"
import { isAbsolute, relative, sep } from "node:path"

function isDescendant(parent: string, child: string): boolean {
  const rest = relative(parent, child)
  return !!rest && rest !== ".." && !rest.startsWith(".." + sep) && !isAbsolute(rest)
}

export function assertOutsideRetainedCopies(target: string, retiredRoots: readonly string[]): void {
  for (const root of retiredRoots) {
    // Exact returns use the normal absent-target check and verified payload publication.
    // Historical paths can outlive their copies and are still needed to resolve old messages.
    if (
      (isDescendant(root, target) || isDescendant(target, root)) &&
      lstatSync(root, { throwIfNoEntry: false })
    ) {
      throw new Error("迁移目标与保留的旧副本目录重叠，请选择其他父目录：" + root)
    }
  }
}
