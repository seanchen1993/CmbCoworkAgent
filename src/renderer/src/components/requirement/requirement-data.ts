import type {
  RequirementDesignSource,
  RequirementPrdManifestDesignExtension,
  RequirementPrdManifestFunctionDesignExtension
} from "../../../../shared/requirement-design-source"

export type RequirementModule = {
  moduleId: string
  name: string
  filePath: string
  description: string
  keywords: string[]
}

export type NeedDesignChoice = "" | "0" | "1"

export type RequirementPrdManifest = RequirementPrdManifestDesignExtension & {
  prd: {
    name: string
    status: "" | "init" | "draft" | "generated" | "published"
    description: string
    file: string
    prDetailUrl?: string
    needDesign: NeedDesignChoice
    htmlFile: string
    htmlId: string
  }
  functions: Array<RequirementPrdManifestFunctionDesignExtension & {
    id?: string
    fr: string
    name: string
    description: string
    file: string
    keywords: string[]
    htmlFile: string
    htmlId: string
    needDesign: NeedDesignChoice
  }>
}

export type RequirementRecord = {
  id: string
  creationEntry?: "draft" | "local"
  allowedSkillNames?: string[]
  threadIds: string[]
  developmentThreadIds: string[]
  systemId: string
  title: string
  requirementPath: string
  workspaceMissing: boolean
  coreFilesMissing: boolean
  coreFilesMissingReason: string | null
  createdAt?: string
  createdAtTimestamp?: number
  updatedAt: string
  updatedAtTimestamp?: number
  system: string
  status: string
  fileName: string
  link: string
  sourceType: "file" | "text" | "link"
  sourceName: string
  initialDescription: string
  skillInstructions?: string
  backgroundUrls?: string[]
  designSource?: RequirementDesignSource
  needDesign: NeedDesignChoice
  prdManifest: RequirementPrdManifest
  prd: "是" | "否"
  origin?: "local" | "space"
  owner?: RequirementUser
  readOnly?: boolean
  functionCount?: number
  functionTitles?: string[]
  epicCode?: string
  digitalProductName?: string
  requirementType?: string
  priority?: string
}

export function getAssignedRequirementSystem(requirement: Pick<RequirementRecord, "systemId" | "system">): string | null {
  const name = requirement.system.trim()
  return requirement.systemId.trim() && name && name !== "未分类需求" ? name : null
}

export type RequirementUser = {
  id: string
  name: string
  avatarUrl?: string
}

export function normalizeRequirementHtmlFilePath(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, "/")
  const absolutePath =
    /^[a-zA-Z]:\//.test(normalized) || normalized.startsWith("//") || normalized.startsWith("/")
  return absolutePath ? normalized : ""
}

export function isCanvasPrototypeFile(filePath?: string | null): boolean {
  return /(?:^|[\\/])canvas\.json$/i.test(filePath?.trim() ?? "")
}

export function getRequirementThreadIds(
  requirement: Pick<RequirementRecord, "threadIds">
): string[] {
  return [...new Set(requirement.threadIds.map((value) => value.trim()).filter(Boolean))]
}

/**
 * Threads opened in project mode are retained in threadIds for requirement-level
 * lifecycle operations, but they must not appear as requirement conversations.
 */
export function getRequirementConversationThreadIds(
  requirement: Pick<RequirementRecord, "threadIds" | "developmentThreadIds">
): string[] {
  const developmentThreadIds = new Set(
    requirement.developmentThreadIds.map((value) => value.trim()).filter(Boolean)
  )
  return getRequirementThreadIds(requirement).filter(
    (threadId) => !developmentThreadIds.has(threadId)
  )
}

function formatRequirementTime(value: string): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return value
  return date.toLocaleString("zh-CN", { hour12: false })
}

export function fromPersistedRequirement(
  item: Awaited<ReturnType<typeof window.api.requirements.list>>[number],
  systemName: string
): RequirementRecord {
  const generated = item.prdManifest.prd.status.trim().toLowerCase() === "generated"
  const abnormal = item.coreFilesMissing || item.workspaceMissing
  return {
    id: item.reqId,
    creationEntry: item.creationEntry === "draft" ? "draft" : "local",
    allowedSkillNames: item.allowedSkillNames,
    threadIds: getRequirementThreadIds(item),
    developmentThreadIds: [...new Set(item.developmentThreadIds ?? [])],
    systemId: item.systemId,
    title: item.title,
    requirementPath: item.requirementPath,
    workspaceMissing: item.workspaceMissing,
    coreFilesMissing: item.coreFilesMissing,
    coreFilesMissingReason: item.coreFilesMissingReason,
    createdAt: formatRequirementTime(item.createdAt),
    createdAtTimestamp: Date.parse(item.createdAt),
    updatedAt: formatRequirementTime(item.updatedAt),
    updatedAtTimestamp: Date.parse(item.updatedAt),
    system: systemName,
    status: abnormal
      ? "异常"
      : item.prdManifest.prd.status.trim().toLowerCase() === "published"
        ? "已发布"
        : generated
          ? "已生成"
          : "沟通中",
    fileName: item.source.fileName,
    link: item.source.url ?? "",
    sourceType: item.source.type,
    sourceName: item.source.fileName,
    initialDescription: item.source.initialDescription ?? "",
    skillInstructions: item.source.skillInstructions ?? "",
    backgroundUrls: item.source.backgroundUrls ?? [],
    designSource: item.source.design,
    needDesign: item.needDesign === "1" || item.needDesign === "0" ? item.needDesign : "",
    prdManifest: item.prdManifest,
    origin: "local",
    prd: generated || item.prdManifest.prd.status.trim().toLowerCase() === "published" ? "是" : "否"
  }
}

export function getRequirementModules(requirement: RequirementRecord): RequirementModule[] {
  return requirement.prdManifest.functions.map((functionInfo) => ({
    moduleId: functionInfo.fr || functionInfo.id || "",
    name: functionInfo.name,
    filePath: functionInfo.file,
    description: functionInfo.description,
    keywords: functionInfo.keywords
  }))
}

export function isRequirementPublished(requirement: RequirementRecord): boolean {
  return requirement.prdManifest.prd.status.trim().toLowerCase() === "published"
}

export function isRequirementSpacePublished(
  manifest: RequirementPrdManifest | null | undefined
): boolean {
  return (
    manifest?.prd.status.toLowerCase() === "published" || Boolean(manifest?.prd.prDetailUrl?.trim())
  )
}

export function getRequirementPrototypeFunctionKey(functionInfo: {
  fr: string
  file: string
}): string {
  return `${functionInfo.fr}:${functionInfo.file}`
}

export function isRequirementGenerated(requirement: RequirementRecord): boolean {
  const status = requirement.prdManifest.prd.status.trim().toLowerCase()
  return status === "generated" || status === "published"
}

export function getRequirementPrototypeStatus(
  requirement: Pick<RequirementRecord, "prdManifest">,
  designSessions: Record<string, { htmlId?: string; htmlFile?: string }> = {}
): { hasPrototype: boolean; hasPrototypeDesignSession: boolean } {
  const entries = [requirement.prdManifest.prd, ...requirement.prdManifest.functions, ...Object.values(designSessions)]
  return {
    hasPrototype: entries.some((entry) => Boolean(entry.htmlFile?.trim())),
    hasPrototypeDesignSession: entries.some((entry) => Boolean(entry.htmlId?.trim()))
  }
}

/** Uses the current manifest and local design relations; never inspects or deletes files. */
export function getRequirementDeletionSummary(
  requirement: Pick<RequirementRecord, "prdManifest" | "threadIds">,
  designSessions: Record<string, { htmlId?: string; htmlFile?: string; functionName?: string }> = {}
) {
  const { prd, functions } = requirement.prdManifest
  const targets = [
    { ...prd, label: "完整 PRD" },
    ...functions.map((fn) => ({ ...fn, label: fn.fr.trim() || fn.name.trim() || "未命名功能" }))
  ].filter((entry) => entry.htmlId.trim() || entry.htmlFile.trim())
  const ids = new Set(targets.map((entry) => entry.htmlId.trim()).filter(Boolean))
  const files = new Set(targets.map((entry) => entry.htmlFile.trim()).filter(Boolean))
  const prototypeLabels = targets.map((entry) => entry.label)
  // A design can exist before the manifest is updated. Don't count the same binding twice.
  for (const entry of Object.values(designSessions)) {
    const id = entry.htmlId?.trim()
    const file = entry.htmlFile?.trim()
    if (!(id || file) || (id && ids.has(id)) || (file && files.has(file))) continue
    if (id) ids.add(id)
    if (file) files.add(file)
    prototypeLabels.push(entry.functionName?.trim() || "其他原型")
  }
  return {
    prdCount: prd.file.trim() ? 1 : 0,
    functionCount: functions.length,
    prototypeLabels,
    conversationCount: getRequirementThreadIds(requirement).length
  }
}

type RequirementTimeField = "createdAt" | "updatedAt"
export type RequirementTimeSort = { field: RequirementTimeField; direction: "asc" | "desc" }
export const DEFAULT_REQUIREMENT_TIME_SORT: RequirementTimeSort = { field: "updatedAt", direction: "desc" }

export function sortRequirementsByTime(
  requirements: RequirementRecord[],
  field: RequirementTimeField = "updatedAt",
  direction: "asc" | "desc" = "desc"
): RequirementRecord[] {
  return requirements
    .map((requirement) => {
      const timestamp =
        field === "createdAt" ? requirement.createdAtTimestamp : requirement.updatedAtTimestamp
      const time = typeof timestamp === "number" && Number.isFinite(timestamp)
        ? timestamp : Date.parse(requirement[field] ?? "")
      return { requirement, time }
    })
    .sort((left, right) => {
      const leftValid = Number.isFinite(left.time)
      const rightValid = Number.isFinite(right.time)
      if (leftValid !== rightValid) return leftValid ? -1 : 1
      return ((direction === "asc" ? 1 : -1) * (left.time - right.time)) || 0
    })
    .map(({ requirement }) => requirement)
}

export function sortRequirementsByUpdatedAt(requirements: RequirementRecord[]): RequirementRecord[] {
  return sortRequirementsByTime(requirements)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function normalizeNeedDesign(value: unknown): NeedDesignChoice {
  if (value === "1" || value === "0") return value
  return ""
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function normalizePrdStatus(value: unknown): RequirementPrdManifest["prd"]["status"] {
  const status = asText(value).trim().toLowerCase()
  return status === "init" || status === "draft" || status === "generated" || status === "published"
    ? status
    : ""
}

export function normalizeRequirementSpaceManifest(value: unknown): RequirementPrdManifest {
  const parsed = asRecord(value) ?? {}
  const prd = asRecord(parsed.prd) ?? {}
  const functions = Array.isArray(parsed.functions) ? parsed.functions : []
  const status = normalizePrdStatus(prd.status)
  const designGenerationId = asText(parsed.designGenerationId)
  const excluded = Array.isArray(parsed.excludedDesignChanges) ? parsed.excludedDesignChanges : undefined
  return {
    ...(designGenerationId && { designGenerationId }),
    ...(excluded && { excludedDesignChanges: excluded.flatMap(value => {
      const row = asRecord(value)
      const pageKey = asText(row?.pageKey)
      const changeId = asText(row?.changeId)
      const reason = asText(row?.reason)
      return pageKey && changeId && reason ? [{ pageKey, changeId, reason }] : []
    }) }),
    prd: {
      name: asText(prd.name),
      status,
      description: asText(prd.description),
      file: asText(prd.file),
      needDesign: normalizeNeedDesign(prd.needDesign),
      htmlFile: asText(prd.htmlFile),
      htmlId: asText(prd.htmlId),
      ...(asText(prd.prDetailUrl) ? { prDetailUrl: asText(prd.prDetailUrl) } : {})
    },
    functions: functions.map((item) => {
      const functionInfo = asRecord(item) ?? {}
      const id = asText(functionInfo.id)
      const sourcePage = asText(functionInfo.sourcePage)
      const prototypeDesignPageKey = asText(functionInfo.prototypeDesignPageKey)
      const evidence = Array.isArray(functionInfo.designEvidence) ? functionInfo.designEvidence : undefined
      return {
        ...(id ? { id } : {}),
        ...(sourcePage && { sourcePage }),
        ...(prototypeDesignPageKey && { prototypeDesignPageKey }),
        ...(evidence && { designEvidence: evidence.flatMap(value => {
          const row = asRecord(value)
          const pageKey = asText(row?.pageKey)
          if (!pageKey) return []
          const changeIds = Array.isArray(row?.changeIds)
            ? row.changeIds.filter((id): id is string => typeof id === "string")
            : undefined
          return [{ pageKey, ...(changeIds && { changeIds }) }]
        }) }),
        fr: asText(functionInfo.fr),
        name: asText(functionInfo.name),
        description: asText(functionInfo.description),
        file: asText(functionInfo.file),
        htmlFile: asText(functionInfo.htmlFile),
        htmlId: asText(functionInfo.htmlId),
        needDesign: normalizeNeedDesign(functionInfo.needDesign),
        keywords:
          Array.isArray(functionInfo.keywords) &&
          functionInfo.keywords.every((keyword) => typeof keyword === "string")
            ? [...functionInfo.keywords]
            : []
      }
    })
  }
}

export function getRequirementSourceDocumentFiles<T extends { path: string; is_dir?: boolean }>(
  files: readonly T[]
): T[] {
  return files.filter(file => {
    const path = file.path.replace(/\\/g, "/").replace(/^\/+/, "")
    return !file.is_dir && path.startsWith("source/") &&
      path !== "source/design" && !path.startsWith("source/design/")
  })
}

export async function deleteOwnedRequirementDesignSessions(
  requirement: Pick<RequirementRecord, "designSource">,
  sessionIds: Iterable<string>,
  deleteSession: (sessionId: string) => Promise<unknown>
): Promise<void> {
  if (requirement.designSource) return
  for (const sessionId of sessionIds) {
    try {
      await deleteSession(sessionId)
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("设计会话不存在")) throw error
    }
  }
}
