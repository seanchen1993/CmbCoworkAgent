import type { RequirementRuntimeItem } from "../../../main/ipc/requirements"
import type { RequirementRelations } from "./requirement-product-store"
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

export function storeUploadedRequirementHtml(entry: RequirementDesignEntry) {
  return storeActiveRequirementDesignEntry({ ...entry, origin: "uploaded" }, entry.htmlId)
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
    `请根据已附加的需求文件「${coreRequirementFile}」，为「${target}」设计高保真交互原型。请按真实页面拆分主屏和弹窗、抽屉、浮层、下拉菜单等交互视图，将校验文案、切换、Loading、焦点等微状态归并到对应页面的状态说明中，不要为每个微状态复制完整页面。`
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

export function openRequirementDesign(entry: RequirementDesignEntry, groupId?: string | null): void {
  setRequirementNavigation({ target: "design", entries: [entry], groupId })
}

export function openRequirementDesignBatch(entries: RequirementDesignEntry[], groupId?: string | null): void {
  if (entries.length === 0) return
  setRequirementNavigation({ target: "design", entries, groupId })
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
): Promise<void> {
  if (!entry) return removeRequirementDesignAssociations(sessionId ? [sessionId] : [], storage)
  return storeRequirementDesignEntries([entry], storage)
}

export function updateRequirementDesignWorkspace(
  sessionId: string, designWorkspacePath: string,
  artifact?: { before: string; after: string }, storage?: RequirementEntryStorage
): Promise<void> {
  const normalizePath = (path: string) => path.replaceAll("\\", "/")
  return commitRequirementRelations((current) => {
    let changed = false
    const requirements = { ...current.requirements }
    for (const [id, relation] of Object.entries(current.requirements)) {
      const entry = relation.designSessions[sessionId]
      if (!entry) continue
      const htmlFile = artifact && entry.htmlFile && normalizePath(entry.htmlFile) === normalizePath(artifact.before)
        ? artifact.after : entry.htmlFile
      if (entry.designWorkspacePath === designWorkspacePath && htmlFile === entry.htmlFile) continue
      changed = true
      requirements[id] = { ...relation, designSessions: {
        ...relation.designSessions, [sessionId]: { ...entry, designWorkspacePath, htmlFile }
      } }
    }
    return changed ? { ...current, requirements } : current
  }, storage)
}

export function storeRequirementDesignEntries(
  entries: RequirementDesignEntry[],
  storage: RequirementEntryStorage = localStorage
): Promise<void> {
  let prior: RequirementRelations
  const committed = commitRequirementRelations((current) => {
    prior = current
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
  return committed.then(() => {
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
  })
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
  await removeRequirementDesignAssociations(
    ids.filter((id) => !failedSet.has(id)),
    storage
  )
  return failedIds
}

export function removeRequirementDesignAssociations(
  sessionIds: Iterable<string>,
  storage: RequirementEntryStorage = localStorage,
  onlyRequirementId?: string
): Promise<void> {
  const ids = new Set([...sessionIds].filter(Boolean))
  if (ids.size === 0) return Promise.resolve()
  const removed: RequirementDesignEntry[] = []
  const committed = commitRequirementRelations((current) => {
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
      for (const [sessionId, entry] of Object.entries(existing.designSessions)) {
        if (ids.has(sessionId)) removed.push(entry)
      }
      if (Object.keys(designSessions).length || Object.keys(existing.developmentThreads).length || existing.remoteFeatureId || existing.topic !== undefined || existing.zhaohuGroup) {
        requirements[requirementId] = { ...existing, designSessions }
      } else delete requirements[requirementId]
    }
    return changed ? { ...current, requirements } : current
  }, storage)
  return committed.then(() => {
    for (const entry of removed) reportDesignUnlinked(entry)
  })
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

export type DesignRequirementBinding = {
  id: string
  title: string
  details: string[]
  unavailable: boolean
}

export function indexDesignRequirementBindings(
  relations: RequirementRelations,
  saved: RequirementRuntimeItem[] | undefined
): Map<string, DesignRequirementBinding[]> {
  const requirements = new Map(saved?.map((item) => [item.reqId, item]))
  const designs = new Map<string, Map<string, DesignRequirementBinding>>()
  const add = (id: string, sessionId: string, title: string, detail: string | undefined, unavailable = false) => {
    if (!sessionId || !id) return
    const matches = designs.get(sessionId) ?? new Map()
    const binding = matches.get(id) ?? { id, title, details: [], unavailable }
    if (detail && !binding.details.includes(detail)) binding.details.push(detail)
    matches.set(id, binding)
    designs.set(sessionId, matches)
  }
  for (const [id, relation] of Object.entries(relations.requirements)) {
    for (const [sessionId, entry] of Object.entries(relation.designSessions)) {
      if (!entry || entry.htmlId !== sessionId || entry.requirementId !== id || entry.origin === "uploaded") continue
      const local = entry.source !== "space" && entry.source !== "remote" &&
        !id.startsWith("space:") && !id.startsWith("remote:")
      const requirement = requirements.get(id)
      add(id, sessionId, requirement?.title || entry.requirementName || id,
        entry.functionName, Boolean(saved && local && !requirement))
    }
  }
  for (const requirement of saved ?? []) {
    const { reqId, title, source, prdManifest } = requirement
    for (const page of source.design?.pages ?? []) add(reqId, page.sessionId, title, page.title)
    if (prdManifest.prd.htmlId) add(reqId, prdManifest.prd.htmlId, title, "完整 PRD")
    for (const fn of prdManifest.functions) add(reqId, fn.htmlId, title, fn.name)
  }
  return new Map([...designs].map(([id, bindings]) => [id, [...bindings.values()]]))
}

export function repairLocalRequirementDesignRoots(
  saved: RequirementRuntimeItem[], storage?: RequirementEntryStorage
): Promise<void> {
  const normalize = (path: string) => path.replaceAll("\\", "/").replace(/\/+$|^\.\//g, "")
  const requirements = new Map(saved.map((item) => [item.reqId, item]))
  return commitRequirementRelations((current) => {
    let changed = false
    const relations = { ...current.requirements }
    for (const [id, relation] of Object.entries(current.requirements)) {
      const requirement = requirements.get(id)
      if (!requirement || requirement.workspaceMissing || requirement.coreFilesMissing) continue
      const root = normalize(requirement.requirementPath)
      const allowed = new Set([requirement.prdManifest.prd, ...requirement.prdManifest.functions]
        .map((entry) => normalize(entry.file)).filter((file) => file && !file.split("/").includes(".."))
        .map((file) => file.startsWith(root + "/") ? file : root + "/" + file.replace(/^\//, "")))
      const designSessions = { ...relation.designSessions }
      let repaired = false
      for (const [sessionId, entry] of Object.entries(designSessions)) {
        if (!entry || entry.requirementId !== id || entry.htmlId !== sessionId ||
            entry.source === "remote" || entry.source === "space" ||
            entry.workspacePath === requirement.requirementPath) continue
        const files = getRequirementDesignFilePaths(entry)
        if (!files.length || files.some((file) => !allowed.has(normalize(file)))) continue
        designSessions[sessionId] = { ...entry, workspacePath: requirement.requirementPath }
        repaired = true
      }
      if (repaired) {
        relations[id] = { ...relation, designSessions }
        changed = true
      }
    }
    return changed ? { ...current, requirements: relations } : current
  }, storage)
}
