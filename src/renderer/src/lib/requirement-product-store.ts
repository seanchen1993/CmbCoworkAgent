import { useLayoutEffect } from "react"
import type { RequirementDomainSelection } from "@/api/leanstar-requirements"
import { create } from "zustand"

import type { RequirementZhaohuGroup } from "./requirement-zhaohu-group"
import type { RequirementDesignEntry } from "./requirement-design-entry"
import type { DesignRequirementWorkspace } from "../../../shared/managed-design-session"
import type {
  RequirementDevelopmentAssociation,
  RequirementDevelopmentOnboardingIntent
} from "./requirement-development"

export const REQUIREMENT_RELATIONS_STORAGE_KEY = "requirement:relations"
export const REQUIREMENT_SETTINGS_STORAGE_KEY = "requirement:user-settings"

const LEGACY_DESIGN_RELATIONS_KEY = "requirement-design-associations"
const LEGACY_DEVELOPMENT_RELATIONS_KEY = "requirement-development-associations"
const LEGACY_SELECTED_SYSTEM_KEY = "requirement:last-selected-system-id"
const LEGACY_CUSTOM_SYSTEMS_KEY = "requirement:custom-systems"
const LEGACY_PERSONA_KEY = "requirement:quick-start-persona"
const LEGACY_SKIP_PERSONA_KEY = "requirement:quick-start-skip-persona"
const LEGACY_DESIGN_NAVIGATION_KEY = "pending-requirement-design"
const LEGACY_REQUIREMENT_NAVIGATION_KEY = "pending-requirement-conversation"
const LEGACY_DEVELOPMENT_NAVIGATION_KEY = "requirement-development:onboarding"

export type RequirementPersona = "business" | "design" | "development"

export type RequirementUserSettings = {
  version: 1
  selectedSystemId: string | null
  lastSelectedDomainSelection?: RequirementDomainSelection
  domainHistory?: RequirementDomainSelection[]
  selectedDeployUnit?: { deployUnit: string; deployUnitName: string } | null
  deployUnits?: { deployUnit: string; deployUnitName: string }[]
  deployUnitAliases?: Record<string, string>
  lastSelectedSkillNames: string[]
  customSystems: unknown[]
  quickStart: {
    persona: RequirementPersona | null
    skipPersonaSelection: boolean
  }
}

type RequirementTopic = Pick<RequirementDomainSelection, "epicRequirementCode" | "epicRequirementTitle">

export type RequirementRelations = {
  version: 1
  requirements: Record<
    string,
    {
      designSessions: Record<string, RequirementDesignEntry>
      developmentThreads: Record<string, RequirementDevelopmentAssociation>
      remoteFeatureId?: string
      topic?: RequirementTopic | null
      zhaohuGroup?: RequirementZhaohuGroup
    }
  >
}

type RequirementProductState = {
  hydrated: boolean
  settings: RequirementUserSettings
  relations: RequirementRelations
  navigation: RequirementNavigation | null
}

export type RequirementConversationIntent = {
  bindDesignGenerationId?: string
  draftPrompt?: string
}

export type RequirementNavigation =
  | { target: "design"; entries: RequirementDesignEntry[]; groupId?: string | null; sessionId?: string; requirementWorkspace?: DesignRequirementWorkspace }
  | ({ target: "requirement"; requirementId: string; threadId?: string } & RequirementConversationIntent)
  | { target: "remote" }
  | { target: "development"; intent: RequirementDevelopmentOnboardingIntent }

const defaultSettings = (): RequirementUserSettings => ({
  version: 1,
  selectedSystemId: null,
  lastSelectedSkillNames: [],
  customSystems: [],
  quickStart: { persona: null, skipPersonaSelection: false }
})

const defaultRelations = (): RequirementRelations => ({ version: 1, requirements: {} })

export const useRequirementProductStore = create<RequirementProductState>(() => ({
  hydrated: false,
  settings: defaultSettings(),
  relations: defaultRelations(),
  navigation: null
}))

let initializing = false

function getDefaultLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null
  } catch {
    return null
  }
}

function parseObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function parsePersona(value: unknown): RequirementPersona | null {
  return value === "business" || value === "design" || value === "development" ? value : null
}

function readSettings(storage: Storage): RequirementUserSettings {
  const current = parseObject(storage.getItem(REQUIREMENT_SETTINGS_STORAGE_KEY))
  if (current?.version === 1) {
    const quickStart = parseObject(JSON.stringify(current.quickStart ?? {})) ?? {}
    const lastSelection = current.lastSelectedDomainSelection as RequirementDomainSelection | undefined
    return {
      version: 1,
      selectedSystemId:
        typeof current.selectedSystemId === "string" ? current.selectedSystemId : null,
      lastSelectedDomainSelection:
        lastSelection?.domain &&
        typeof lastSelection.domain.id === "string" &&
        typeof lastSelection.domain.name === "string" &&
        ["DIGITAL_PRODUCT", "IT_GROUP", "TROOP"].includes(lastSelection.domain.type)
          ? lastSelection
          : undefined,
      domainHistory: Array.isArray(current.domainHistory)
        ? current.domainHistory.filter(
            (item): item is RequirementDomainSelection =>
              !!item &&
              typeof item === "object" &&
              typeof item.domain?.id === "string" &&
              typeof item.domain?.name === "string" &&
              ["DIGITAL_PRODUCT", "IT_GROUP", "TROOP"].includes(item.domain?.type)
          )
        : [],
      selectedDeployUnit: (() => {
        const unit = current.selectedDeployUnit
        return unit &&
          typeof unit === "object" &&
          !Array.isArray(unit) &&
          typeof (unit as Record<string, unknown>).deployUnit === "string" &&
          typeof (unit as Record<string, unknown>).deployUnitName === "string"
          ? (unit as { deployUnit: string; deployUnitName: string })
          : null
      })(),
      deployUnits: Array.isArray(current.deployUnits)
        ? current.deployUnits.filter(
            (unit): unit is { deployUnit: string; deployUnitName: string } =>
              !!unit &&
              typeof unit === "object" &&
              typeof unit.deployUnit === "string" &&
              typeof unit.deployUnitName === "string"
          )
        : [],
      deployUnitAliases:
        current.deployUnitAliases &&
        typeof current.deployUnitAliases === "object" &&
        !Array.isArray(current.deployUnitAliases)
          ? Object.fromEntries(
              Object.entries(current.deployUnitAliases).filter(
                ([id, alias]) => Boolean(id) && typeof alias === "string"
              )
            )
          : {},
      lastSelectedSkillNames: Array.isArray(current.lastSelectedSkillNames)
        ? current.lastSelectedSkillNames.filter((name): name is string => typeof name === "string")
        : [],
      customSystems: Array.isArray(current.customSystems) ? current.customSystems : [],
      quickStart: {
        persona: parsePersona(quickStart.persona),
        skipPersonaSelection: quickStart.skipPersonaSelection === true
      }
    }
  }

  const customSystems = (() => {
    try {
      const value = JSON.parse(storage.getItem(LEGACY_CUSTOM_SYSTEMS_KEY) || "[]")
      return Array.isArray(value) ? value : []
    } catch {
      return []
    }
  })()
  const migrated: RequirementUserSettings = {
    version: 1,
    selectedSystemId: storage.getItem(LEGACY_SELECTED_SYSTEM_KEY),
    lastSelectedSkillNames: [],
    customSystems,
    quickStart: {
      persona: parsePersona(storage.getItem(LEGACY_PERSONA_KEY)),
      skipPersonaSelection: storage.getItem(LEGACY_SKIP_PERSONA_KEY) === "true"
    }
  }
  storage.setItem(REQUIREMENT_SETTINGS_STORAGE_KEY, JSON.stringify(migrated))
  for (const key of [
    LEGACY_SELECTED_SYSTEM_KEY,
    LEGACY_CUSTOM_SYSTEMS_KEY,
    LEGACY_PERSONA_KEY,
    LEGACY_SKIP_PERSONA_KEY
  ])
    storage.removeItem(key)
  return migrated
}

function validRelations(value: Record<string, unknown> | null): RequirementRelations | null {
  if (value?.version !== 1 || !value.requirements || typeof value.requirements !== "object" || Array.isArray(value.requirements))
    return null
  const relations = value as RequirementRelations
  return { version: 1, requirements: Object.fromEntries(Object.entries(relations.requirements).filter(
    ([, relation]) => relation && typeof relation.designSessions === "object" && relation.designSessions &&
      typeof relation.developmentThreads === "object" && relation.developmentThreads
  )) }
}

function readRelations(storage: Storage): RequirementRelations {
  const raw = storage.getItem(REQUIREMENT_RELATIONS_STORAGE_KEY)
  const current = validRelations(parseObject(raw))
  if (current) return current
  if (raw !== null) return useRequirementProductStore.getState().relations

  const migrated = defaultRelations()
  const design = parseObject(storage.getItem(LEGACY_DESIGN_RELATIONS_KEY)) ?? {}
  for (const [sessionId, raw] of Object.entries(design)) {
    const entry = raw as RequirementDesignEntry
    if (!entry?.requirementId || entry.htmlId !== sessionId) continue
    const node = (migrated.requirements[entry.requirementId] ??= {
      designSessions: {},
      developmentThreads: {}
    })
    node.designSessions[sessionId] = entry
  }
  const development = parseObject(storage.getItem(LEGACY_DEVELOPMENT_RELATIONS_KEY)) ?? {}
  for (const [threadId, raw] of Object.entries(development)) {
    const entry = raw as RequirementDevelopmentAssociation
    if (!entry?.requirementId || entry.threadId !== threadId) continue
    const node = (migrated.requirements[entry.requirementId] ??= {
      designSessions: {},
      developmentThreads: {}
    })
    node.developmentThreads[threadId] = entry
  }
  const persist = () => {
    if (storage.getItem(REQUIREMENT_RELATIONS_STORAGE_KEY) !== null) return
    storage.setItem(REQUIREMENT_RELATIONS_STORAGE_KEY, JSON.stringify(migrated))
    storage.removeItem(LEGACY_DESIGN_RELATIONS_KEY)
    storage.removeItem(LEGACY_DEVELOPMENT_RELATIONS_KEY)
  }
  if (isDefaultStorage(storage) && typeof navigator !== "undefined" && navigator.locks) void serializeRelationWrite(persist)
  else persist()
  return migrated
}

/** Lazily hydrate once, immediately before the product mode is first shown. */
export function initializeRequirementProductState(storage?: Storage): void {
  if (useRequirementProductStore.getState().hydrated || initializing) return
  const targetStorage = storage ?? getDefaultLocalStorage()
  if (!targetStorage) return
  initializing = true
  try {
    const settings = readSettings(targetStorage)
    const relations = readRelations(targetStorage)
    let navigation: RequirementNavigation | null = null
    const designPayload = parseObject(targetStorage.getItem(LEGACY_DESIGN_NAVIGATION_KEY))
    if (designPayload) {
      const entries = Array.isArray(designPayload.entries)
        ? (designPayload.entries as RequirementDesignEntry[])
        : [designPayload as RequirementDesignEntry]
      navigation = { target: "design", entries }
    } else {
      const requirementId = targetStorage.getItem(LEGACY_REQUIREMENT_NAVIGATION_KEY)
      const developmentIntent = parseObject(
        targetStorage.getItem(LEGACY_DEVELOPMENT_NAVIGATION_KEY)
      )
      if (requirementId) navigation = { target: "requirement", requirementId }
      else if (developmentIntent) {
        navigation = {
          target: "development",
          intent: developmentIntent as RequirementDevelopmentOnboardingIntent
        }
      }
    }
    for (const key of [
      LEGACY_DESIGN_NAVIGATION_KEY,
      LEGACY_REQUIREMENT_NAVIGATION_KEY,
      LEGACY_DEVELOPMENT_NAVIGATION_KEY
    ])
      targetStorage.removeItem(key)
    useRequirementProductStore.setState({ settings, relations,
      navigation: useRequirementProductStore.getState().navigation ?? navigation, hydrated: true })
  } catch (error) {
    console.error("无法初始化需求关系", error)
  } finally {
    initializing = false
  }
}

function ensureHydrated(): RequirementProductState {
  initializeRequirementProductState()
  return useRequirementProductStore.getState()
}

export function getRequirementSettings(): RequirementUserSettings {
  return ensureHydrated().settings
}

export function updateRequirementSettings(
  updater: (current: RequirementUserSettings) => RequirementUserSettings
): void {
  const current = ensureHydrated().settings
  const next = updater(current)
  if (next === current) return
  useRequirementProductStore.setState({ settings: next })
  getDefaultLocalStorage()?.setItem(REQUIREMENT_SETTINGS_STORAGE_KEY, JSON.stringify(next))
}

function isDefaultStorage(storage: Pick<Storage, "getItem" | "setItem" | "removeItem">): boolean {
  const defaultStorage = getDefaultLocalStorage()
  return defaultStorage !== null && storage === defaultStorage
}

export function getRequirementRelations(
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">
): RequirementRelations {
  if (storage && !isDefaultStorage(storage)) {
    return (
      validRelations(parseObject(storage.getItem(REQUIREMENT_RELATIONS_STORAGE_KEY))) ??
      defaultRelations()
    )
  }
  return ensureHydrated().relations
}

export function setRequirementNavigation(navigation: RequirementNavigation | null): void {
  useRequirementProductStore.setState({ navigation })
}

export function removeRequirementRelations(requirementId: string) {
  return commitRequirementRelations((current) => {
    if (!current.requirements[requirementId]) return current
    const requirements = { ...current.requirements }
    delete requirements[requirementId]
    return { ...current, requirements }
  }).then(() => {
    try { getDefaultLocalStorage()?.removeItem(`requirement:zhaohu-group:${requirementId}`) } catch { /* 旧试用记录清理不阻塞需求删除 */ }
  })
}

/** 需求对应的专题与设计、开发关联共用本地关系表；null 表示已明确无专题。 */
export function storeRequirementTopics(entries: Array<RequirementTopic & { reqId: string }>, onlyMissing = false): Promise<void> {
  return commitRequirementRelations((current) => {
    let requirements = current.requirements
    for (const { reqId, epicRequirementCode, epicRequirementTitle } of entries) {
      const existing = requirements[reqId]
      if (onlyMissing && existing?.topic !== undefined) continue
      const topic = epicRequirementCode ? { epicRequirementCode, epicRequirementTitle } : null
      if (existing?.topic !== undefined && existing.topic?.epicRequirementCode === topic?.epicRequirementCode && existing.topic?.epicRequirementTitle === topic?.epicRequirementTitle) continue
      if (requirements === current.requirements) requirements = { ...requirements }
      requirements[reqId] = { ...(existing ?? { designSessions: {}, developmentThreads: {} }), topic }
    }
    return requirements === current.requirements ? current : { ...current, requirements }
  })
}

export function linkRemoteFeatureToRequirement(requirementId: string, featureId: string): Promise<void> {
  return commitRequirementRelations((current) => {
    const existing = current.requirements[requirementId] ?? {
      designSessions: {},
      developmentThreads: {}
    }
    if (existing.remoteFeatureId === featureId) return current
    return {
      ...current,
      requirements: {
        ...current.requirements,
        [requirementId]: { ...existing, remoteFeatureId: featureId }
      }
    }
  })
}

function serializeRelationWrite(write: () => void): Promise<void> {
  const operation = typeof navigator !== "undefined" && navigator.locks
    ? navigator.locks.request(REQUIREMENT_RELATIONS_STORAGE_KEY, write)
    : Promise.resolve().then(write)
  void operation.catch((error) => console.error("无法保存需求关系", error))
  return operation
}

function reloadRequirementRelations(event?: StorageEvent): void {
  const storage = getDefaultLocalStorage()
  if (!storage || (event && (event.storageArea !== storage ||
      (event.key !== null && event.key !== REQUIREMENT_RELATIONS_STORAGE_KEY)))) return
  try {
    const raw = storage.getItem(REQUIREMENT_RELATIONS_STORAGE_KEY)
    const relations = raw === null ? defaultRelations() : validRelations(parseObject(raw))
    if (relations) useRequirementProductStore.setState({ relations })
  } catch (error) {
    console.error("无法重新读取需求关系", error)
  }
}

let relationSubscribers = 0

export function useRequirementRelations(): RequirementRelations {
  const relations = useRequirementProductStore((state) => state.relations)
  useLayoutEffect(() => {
    initializeRequirementProductState()
    if (relationSubscribers++ === 0) {
      window.addEventListener("storage", reloadRequirementRelations)
      // Re-read on subscription after an unmounted window may have missed events.
      try {
        if (getDefaultLocalStorage()?.getItem(REQUIREMENT_RELATIONS_STORAGE_KEY) != null)
          reloadRequirementRelations()
      } catch (error) {
        console.error("无法重新读取需求关系", error)
      }
    }
    return () => {
      if (--relationSubscribers === 0) window.removeEventListener("storage", reloadRequirementRelations)
    }
  }, [])
  return relations
}

export function commitRequirementRelations(
  updater: (current: RequirementRelations) => RequirementRelations,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">
): Promise<void> {
  const target = storage ?? getDefaultLocalStorage()
  if (target && !isDefaultStorage(target)) {
    const current = getRequirementRelations(target)
    const next = updater(current)
    if (next !== current) target.setItem(REQUIREMENT_RELATIONS_STORAGE_KEY, JSON.stringify(next))
    return Promise.resolve()
  }
  initializeRequirementProductState()
  const write = () => {
    const raw = target?.getItem(REQUIREMENT_RELATIONS_STORAGE_KEY)
    const current = raw ? validRelations(parseObject(raw)) : target ? defaultRelations() : useRequirementProductStore.getState().relations
    if (!current) throw new Error("需求关系存储格式无效")
    const next = updater(current)
    if (next !== current) {
      target?.setItem(REQUIREMENT_RELATIONS_STORAGE_KEY, JSON.stringify(next))
      useRequirementProductStore.setState({ relations: next })
    }
  }
  if (typeof navigator !== "undefined" && navigator.locks) return serializeRelationWrite(write)
  write()
  return Promise.resolve()
}

export function resetRequirementProductStoreForTests(): void {
  initializing = false
  useRequirementProductStore.setState({
    hydrated: false,
    settings: defaultSettings(),
    relations: defaultRelations(),
    navigation: null
  })
}
