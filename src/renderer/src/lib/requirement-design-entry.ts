import type { RequirementDesignPageRecord } from "../../../shared/requirement-design-source"
import type { DesignPreviewVariationId } from "../../../shared/design-package"
import {
  commitRequirementRelations,
  getRequirementRelations,
  setRequirementNavigation
} from "./requirement-product-store"
import { PRODUCT_EVENTS } from "../../../shared/product-mode-operations"

export type RequirementDesignEntry = {
  origin?: "design" | "uploaded"
  source?: "local" | "space" | "remote"
  scope?: "function" | "full-prd"
  requirementId: string
  requirementName?: string
  functionName?: string
  workspacePath?: string
  preserveDesignWorkspace?: boolean
  noSyncToRequirement?: boolean
  designWorkspacePath?: string
  designPageKey?: string
  canvasPageId?: string
  variationId?: DesignPreviewVariationId
  sourcePageOnly?: boolean
  previewThreadId?: string
  requirementOverviewFilePath?: string
  requirementFilePath: string
  requirementFiles?: Array<{ name: string; filePath: string }>
  requirementContent?: string
  designSystemId?: string
  prompt: string
  htmlId: string
  htmlFile?: string
}

export function preserveRequirementDesignWorkspace(
  entry: RequirementDesignEntry,
  page: RequirementDesignPageRecord
): RequirementDesignEntry {
  return {
    ...entry,
    preserveDesignWorkspace: true,
    htmlId: page.sessionId,
    htmlFile: page.htmlFile,
    designPageKey: page.pageKey,
    ...(page.selector.kind === "canvas"
      ? { canvasPageId: page.selector.pageId }
      : { variationId: page.selector.variationId })
  }
}

export function storeUploadedRequirementHtml(entry: RequirementDesignEntry): void {
  storeActiveRequirementDesignEntry({ ...entry, origin: "uploaded" }, entry.htmlId)
}

export function isWorkspaceOnlyRequirementDesign(entry: RequirementDesignEntry): boolean {
  return entry.noSyncToRequirement === true && entry.scope === "full-prd" &&
    Boolean(entry.workspacePath) && !entry.requirementFilePath
}

export function getRequirementDesignFilePaths(entry: RequirementDesignEntry): string[] {
  return [
    entry.requirementFilePath,
    ...(entry.requirementFiles ?? []).map((item) => item.filePath)
  ].filter((filePath, index, paths) => Boolean(filePath) && paths.indexOf(filePath) === index)
}

export type RequirementDesignEntryPayload =
  | RequirementDesignEntry
  | { entries: RequirementDesignEntry[] }

export function isRequirementPrototypeComplete({
  skipped,
  allFunctionsComplete,
  fullPrdHtmlFile,
  published
}: {
  skipped: boolean
  allFunctionsComplete: boolean
  fullPrdHtmlFile?: string
  published: boolean
}): boolean {
  return skipped || allFunctionsComplete || Boolean(fullPrdHtmlFile?.trim()) || published
}

export function buildRequirementDesignPrompt(
  functionName: string,
  requirementFile: string
): string {
  const target = functionName.trim() || "当前功能"
  const coreRequirementFile = requirementFile.trim() || "当前功能需求文档"
  return [
    `请根据已附加的需求文件「${coreRequirementFile}」，为「${target}」设计高保真交互原型。`
  ].join("\n")
}

export function buildFullPrdDesignPrompt(requirementFile: string): string {
  const prdFile = requirementFile.trim() || "完整 PRD 文档"
  return [`请根据已附加的需求PRD 文档「${prdFile}」，设计高保真 UI 交互原型。`].join("\n")
}

export function buildGroupedRequirementDesignPrompt(functionNames: string[]): string {
  const targets = functionNames.map((name) => name.trim()).filter(Boolean)
  return [
    `请将「${targets.join("、") || "所选功能"}」作为一个完整体验，设计成同一个高保真交互原型。`
  ].join("\n")
}

export function buildSpaceRequirementDesignPrompt(requirementName: string): string {
  const target = requirementName.trim() || "当前需求"
  return [`请根据已附加的需求文档，为「${target}」生成高保真交互原型。`].join("\n")
}

export function openRequirementDesign(entry: RequirementDesignEntry): void {
  setRequirementNavigation({ target: "design", entries: [entry] })
}

export function openRequirementDesignBatch(entries: RequirementDesignEntry[]): void {
  if (entries.length === 0) return
  setRequirementNavigation({ target: "design", entries })
}

export function returnToRequirementConversation(requirementId: string): void {
  setRequirementNavigation(
    requirementId.startsWith("remote:")
      ? { target: "remote" }
      : { target: "requirement", requirementId }
  )
}

type RequirementEntryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

function reportDesignEvent(
  eventName: string,
  entry: RequirementDesignEntry,
  properties: Record<string, string>
): void {
  if (typeof window === "undefined" || !window.electron?.ipcRenderer) return
  void window.electron.ipcRenderer.invoke("track-event", {
    eventName,
    eventCategory: "product",
    properties: {
      schemaVersion: 1,
      requirementId: entry.requirementId,
      ...(entry.source === "space" ? { requirementName: entry.requirementName } : {}),
      requirementOrigin: entry.source === "space" ? "space" : "local",
      entrySurface: entry.source === "space" ? "requirement_space" : "local_requirement",
      ...properties
    }
  })
}

function reportNewDesignAssociation(entry: RequirementDesignEntry): void {
  if (entry.origin === "uploaded") return
  reportDesignEvent(PRODUCT_EVENTS.designLinked, entry, { designSessionId: entry.htmlId })
}

function reportSpacePrototypeBinding(entry: RequirementDesignEntry): void {
  if (entry.source !== "space" || !entry.htmlFile?.trim()) return
  reportDesignEvent(PRODUCT_EVENTS.prototypeBound, entry, {
    prototypeId: `${entry.requirementId}:${entry.scope ?? "full-prd"}:${entry.htmlId}`,
    prototypeScope: entry.scope ?? "full-prd"
  })
}

function reportDesignUnlinked(entry: RequirementDesignEntry): void {
  if (entry.origin !== "uploaded") {
    reportDesignEvent(PRODUCT_EVENTS.designUnlinked, entry, { designSessionId: entry.htmlId })
  }
  if (entry.source === "space" && entry.htmlFile?.trim()) {
    reportDesignEvent(PRODUCT_EVENTS.prototypeUnbound, entry, {
      prototypeId: `${entry.requirementId}:${entry.scope ?? "full-prd"}:${entry.htmlId}`
    })
  }
}

export function storeActiveRequirementDesignEntry(
  entry: RequirementDesignEntry | null,
  sessionId: string | null,
  storage: RequirementEntryStorage = localStorage
): void {
  // entry 为空表示显式删除指定设计会话的关联。
  const associationId = entry ? entry.htmlId : sessionId
  if (!associationId) return
  const priorEntry = entry
    ? getRequirementRelations(storage).requirements[entry.requirementId]?.designSessions[
        associationId
      ]
    : undefined
  const removedEntry = entry
    ? undefined
    : Object.values(getRequirementRelations(storage).requirements)
        .map((relations) => relations.designSessions[associationId])
        .find(Boolean)
  commitRequirementRelations((current) => {
    let requirementId = entry?.requirementId
    if (!requirementId) {
      for (const [id, relations] of Object.entries(current.requirements)) {
        if (relations.designSessions[associationId]) {
          requirementId = id
          break
        }
      }
    }
    if (!requirementId) return current
    const existing = current.requirements[requirementId] ?? {
      designSessions: {},
      developmentThreads: {}
    }
    const designSessions = { ...existing.designSessions }
    if (entry) {
      const persistedEntry = { ...entry }
      delete persistedEntry.requirementContent
      designSessions[associationId] = persistedEntry
    } else delete designSessions[associationId]
    const requirements = { ...current.requirements }
    if (Object.keys(designSessions).length || Object.keys(existing.developmentThreads).length || existing.remoteFeatureId || existing.topic !== undefined) {
      requirements[requirementId] = { ...existing, designSessions }
    } else delete requirements[requirementId]
    return { ...current, requirements }
  }, storage)
  if (entry && !priorEntry) reportNewDesignAssociation(entry)
  if (entry && !priorEntry?.htmlFile?.trim() && entry.htmlFile?.trim()) {
    reportSpacePrototypeBinding(entry)
  }
  if (!entry && removedEntry) reportDesignUnlinked(removedEntry)
}

export function storeRequirementDesignEntries(
  entries: RequirementDesignEntry[],
  storage: RequirementEntryStorage = localStorage
): void {
  const prior = getRequirementRelations(storage)
  commitRequirementRelations((current) => {
    let next = current
    for (const entry of entries) {
      if (!entry.htmlId) continue
      const existing = next.requirements[entry.requirementId] ?? {
        designSessions: {},
        developmentThreads: {}
      }
      const persistedEntry = { ...entry }
      delete persistedEntry.requirementContent
      next = {
        ...next,
        requirements: {
          ...next.requirements,
          [entry.requirementId]: {
            ...existing,
            designSessions: { ...existing.designSessions, [entry.htmlId]: persistedEntry }
          }
        }
      }
    }
    return next
  }, storage)
  for (const entry of entries) {
    if (entry.htmlId && !prior.requirements[entry.requirementId]?.designSessions[entry.htmlId]) {
      reportNewDesignAssociation(entry)
    }
    if (
      entry.htmlId &&
      !prior.requirements[entry.requirementId]?.designSessions[entry.htmlId]?.htmlFile?.trim() &&
      entry.htmlFile?.trim()
    ) {
      reportSpacePrototypeBinding(entry)
    }
  }
}

export async function removeRequirementDesignSessions(
  sessionIds: Iterable<string>,
  removeSession: (sessionId: string) => Promise<void>,
  storage: RequirementEntryStorage = localStorage
): Promise<string[]> {
  const ids = [...new Set(sessionIds)].filter(Boolean)
  const results = await Promise.allSettled(ids.map((sessionId) => removeSession(sessionId)))
  const failedIds = ids.filter((_, index) => results[index].status === "rejected")
  const failedSet = new Set(failedIds)
  removeRequirementDesignAssociations(
    ids.filter((id) => !failedSet.has(id)),
    storage
  )
  return failedIds
}

export function removeRequirementDesignAssociations(
  sessionIds: Iterable<string>,
  storage: RequirementEntryStorage = localStorage,
  onlyRequirementId?: string
): void {
  const ids = new Set([...sessionIds].filter(Boolean))
  if (ids.size === 0) return
  const removed = Object.values(getRequirementRelations(storage).requirements)
    .flatMap((relations) => Object.values(relations.designSessions))
    .filter((entry) => ids.has(entry.htmlId) && (!onlyRequirementId || entry.requirementId === onlyRequirementId))
  commitRequirementRelations((current) => {
    let changed = false
    const requirements = { ...current.requirements }
    for (const [requirementId, existing] of Object.entries(current.requirements)) {
      if (onlyRequirementId && requirementId !== onlyRequirementId) continue
      const designSessions = Object.fromEntries(
        Object.entries(existing.designSessions).filter(([sessionId]) => !ids.has(sessionId))
      )
      if (Object.keys(designSessions).length === Object.keys(existing.designSessions).length)
        continue
      changed = true
      if (Object.keys(designSessions).length || Object.keys(existing.developmentThreads).length || existing.remoteFeatureId || existing.topic !== undefined) {
        requirements[requirementId] = { ...existing, designSessions }
      } else delete requirements[requirementId]
    }
    return changed ? { ...current, requirements } : current
  }, storage)
  for (const entry of removed) reportDesignUnlinked(entry)
}

export function loadActiveRequirementDesignEntry(
  sessionId: string | null,
  storage: RequirementEntryStorage = localStorage
): RequirementDesignEntry | null {
  if (!sessionId) return null
  return readRequirementDesignAssociations(storage)[sessionId] ?? null
}

export function listRequirementDesignEntries(
  requirementId: string,
  storage: RequirementEntryStorage = localStorage,
  preferredSessionId?: string
): RequirementDesignEntry[] {
  const entriesByFunction = new Map<string, RequirementDesignEntry>()
  const entries = getRequirementRelations(storage).requirements[requirementId]?.designSessions ?? {}
  for (const entry of Object.values(entries)) {
    const keys = isWorkspaceOnlyRequirementDesign(entry)
      ? [`workspace:${entry.workspacePath}:${entry.previewThreadId ?? ""}`]
      : getRequirementDesignFilePaths(entry)
    for (const filePath of keys) {
      const existing = entriesByFunction.get(filePath)
      if (
        !existing ||
        entry.htmlId === preferredSessionId ||
        existing.htmlId !== preferredSessionId
      ) {
        entriesByFunction.set(filePath, entry)
      }
    }
  }
  return [
    ...new Map(
      [...entriesByFunction.values()].map((entry) => [entry.htmlId, entry] as const)
    ).values()
  ]
}

export function listAllRequirementDesignEntries(
  requirementId: string,
  storage: RequirementEntryStorage = localStorage
): RequirementDesignEntry[] {
  return Object.values(
    getRequirementRelations(storage).requirements[requirementId]?.designSessions ?? {}
  )
}

export function findRequirementDesignEntry(
  requirementId: string,
  storage: RequirementEntryStorage = localStorage
): RequirementDesignEntry | null {
  const matches = Object.values(
    getRequirementRelations(storage).requirements[requirementId]?.designSessions ?? {}
  )
  return matches.at(-1) ?? null
}

function readRequirementDesignAssociations(
  storage: RequirementEntryStorage
): Record<string, RequirementDesignEntry> {
  void storage
  const valid: Record<string, RequirementDesignEntry> = {}
  for (const relations of Object.values(getRequirementRelations(storage).requirements)) {
    for (const [id, entry] of Object.entries(relations.designSessions)) {
      if (
        entry?.htmlId === id &&
        entry.requirementId &&
        (entry.source === "space" || entry.source === "remote" || entry.workspacePath) &&
        (entry.requirementFilePath || isWorkspaceOnlyRequirementDesign(entry))
      ) {
        valid[id] = entry
      }
    }
  }
  return valid
}
