import {
  relocateRequirementPath,
  type RequirementStorageMove
} from "../../../shared/requirement-storage-path"
import type { RequirementDesignEntry } from "./requirement-design-entry"
import type {
  RequirementDevelopmentAssociation,
  RequirementDevelopmentIntent
} from "./requirement-development"
import type { RequirementRelations } from "./requirement-product-store"

export function rebindDesignEntry(
  entry: RequirementDesignEntry,
  moves: RequirementStorageMove[]
): RequirementDesignEntry {
  if (!entry?.requirementId || !moves.length) return entry
  let next = entry
  const move = (value: string) => relocateRequirementPath(value, entry.requirementId, moves)
  for (const key of [
    "workspacePath",
    "requirementFilePath",
    "requirementOverviewFilePath",
    "htmlFile"
  ] as const) {
    const value = entry[key]
    if (typeof value !== "string") continue
    const path = move(value)
    if (path !== value) next = { ...next, [key]: path }
  }
  if (Array.isArray(entry.requirementFiles)) {
    const files = entry.requirementFiles.map((file) => {
      if (typeof file?.filePath !== "string") return file
      const filePath = move(file.filePath)
      return filePath === file.filePath ? file : { ...file, filePath }
    })
    if (files.some((file, i) => file !== entry.requirementFiles![i]))
      next = { ...next, requirementFiles: files }
  }
  return next
}

export function rebindDevelopmentFiles<
  T extends RequirementDevelopmentAssociation | RequirementDevelopmentIntent
>(entry: T, moves: RequirementStorageMove[]): T {
  if (
    !entry?.requirementId ||
    !moves.length ||
    typeof entry.requirementFilePath !== "string" ||
    !Array.isArray(entry.prototypeFilePaths)
  )
    return entry
  const move = (value: string) => relocateRequirementPath(value, entry.requirementId, moves)
  const requirementFilePath = move(entry.requirementFilePath)
  const prototypes = entry.prototypeFilePaths.map((path) =>
    typeof path === "string" ? move(path) : path
  )
  if (
    requirementFilePath === entry.requirementFilePath &&
    !prototypes.some((value, i) => value !== entry.prototypeFilePaths[i])
  )
    return entry
  return { ...entry, requirementFilePath, prototypeFilePaths: prototypes }
}

export function rebindRequirementRelations(
  relations: RequirementRelations,
  moves: RequirementStorageMove[],
  previous?: RequirementRelations
): RequirementRelations {
  if (!moves.length) return relations
  let next = relations
  for (const [requirementId, node] of Object.entries(relations.requirements)) {
    if (node === previous?.requirements[requirementId]) continue
    if (!node || !node.designSessions || !node.developmentThreads) continue
    let designSessions = node.designSessions
    for (const [id, entry] of Object.entries(node.designSessions)) {
      if (entry?.requirementId !== requirementId || entry.htmlId !== id) continue
      const moved = rebindDesignEntry(entry, moves)
      if (moved !== entry) {
        if (designSessions === node.designSessions) designSessions = { ...designSessions }
        designSessions[id] = moved
      }
    }
    let developmentThreads = node.developmentThreads
    for (const [id, entry] of Object.entries(node.developmentThreads)) {
      if (entry?.requirementId !== requirementId || entry.threadId !== id) continue
      const moved = rebindDevelopmentFiles(entry, moves)
      if (moved !== entry) {
        if (developmentThreads === node.developmentThreads)
          developmentThreads = { ...developmentThreads }
        developmentThreads[id] = moved
      }
    }
    if (designSessions !== node.designSessions || developmentThreads !== node.developmentThreads) {
      if (next === relations) next = { ...relations, requirements: { ...relations.requirements } }
      next.requirements[requirementId] = { ...node, designSessions, developmentThreads }
    }
  }
  return next
}
