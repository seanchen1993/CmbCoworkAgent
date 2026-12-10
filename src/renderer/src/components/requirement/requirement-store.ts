import { create } from "zustand"
import type { DesignSystemInfo } from "../design/types"
import type { HarnessDeployUnitSearchItem } from "../../../../shared/harness-board-types"
import { getRequirementSettings, updateRequirementSettings } from "@/lib/requirement-product-store"
import type { RequirementDomain } from "@/api/leanstar-requirements"
import type { RequirementSourceFilter } from "./requirement-history-filter"

export const ALL_REQUIREMENT_SYSTEMS_VALUE = "all"

export type RequirementSystemInfo = DesignSystemInfo & { theme?: string; alias?: string }

export function displayRequirementSystemName(system: { name: string; alias?: string }): string {
  return system.alias ? `（${system.alias}）${system.name}` : system.name
}

function readCustomSystems(): RequirementSystemInfo[] {
  try {
    const value = getRequirementSettings().customSystems
    return Array.isArray(value)
      ? value.filter((system): system is RequirementSystemInfo => {
          if (!system || typeof system !== "object") return false
          const candidate = system as Record<string, unknown>
          return typeof candidate.id === "string" && typeof candidate.name === "string"
        })
      : []
  } catch {
    return []
  }
}

function persistCustomSystems(systems: RequirementSystemInfo[]): void {
  updateRequirementSettings((current) => ({ ...current, customSystems: systems }))
}

function mergeCustomSystems(
  systems: DesignSystemInfo[],
  customSystems: RequirementSystemInfo[] = readCustomSystems()
): RequirementSystemInfo[] {
  const ids = new Set(systems.map((system) => system.id))
  return [...systems, ...customSystems.filter((system) => !ids.has(system.id))]
}

function findSystem(systems: DesignSystemInfo[], systemId: string | null): DesignSystemInfo | null {
  if (!systemId) return null
  return systems.find((system) => system.id === systemId) ?? null
}

function deployUnitSystem(
  unit: { deployUnit: string; deployUnitName: string },
  alias?: string
): RequirementSystemInfo {
  return {
    id: unit.deployUnit,
    name: unit.deployUnitName || unit.deployUnit,
    alias,
    description: "",
    category: "发布单元",
    ownership: "user",
    path: ""
  }
}

const savedSettings = getRequirementSettings()
const savedDeployUnit = savedSettings.selectedDeployUnit
const savedDeployUnits = Array.from(
  new Map(
    [...(savedSettings.deployUnits ?? []), ...(savedDeployUnit ? [savedDeployUnit] : [])].map(
      (unit) => [unit.deployUnit, unit]
    )
  ).values()
)
const savedDeployUnitIds = new Set(savedDeployUnits.map((unit) => unit.deployUnit))

type RequirementStore = {
  systemList: RequirementSystemInfo[]
  requirementSystemOptions: Array<{ id: string; name: string }>
  systemsLoaded: boolean
  /** Last system used when creating a requirement. Persisted across sessions. */
  selectedSystemId: string | null
  /** Requirement-list filter. Deliberately independent from creation history. */
  listSystemFilterId: string | null
  listSourceFilter: RequirementSourceFilter
  setSystemList: (systems: DesignSystemInfo[]) => void
  setSelectedSystemId: (systemId: string | null) => void
  setListSystemFilterId: (systemId: string | null) => void
  setListSourceFilter: (filter: RequirementSourceFilter) => void
  setRequirementSystemOptions: (systems: Array<{ id: string; name: string }>) => void
  addCustomSystem: (name: string) => RequirementSystemInfo
  upsertDomainSystem: (domain: RequirementDomain) => RequirementSystemInfo
  upsertDeployUnit: (unit: HarnessDeployUnitSearchItem) => void
  setDeployUnitAlias: (systemId: string, alias: string) => void
}

export const useRequirementStore = create<RequirementStore>((set) => ({
  systemList: [
    ...readCustomSystems().filter((system) => !savedDeployUnitIds.has(system.id)),
    ...savedDeployUnits.map((unit) =>
      deployUnitSystem(unit, savedSettings.deployUnitAliases?.[unit.deployUnit])
    )
  ],
  requirementSystemOptions: [],
  systemsLoaded: false,
  selectedSystemId: savedSettings.selectedSystemId ?? savedDeployUnit?.deployUnit ?? null,
  listSystemFilterId: null,
  listSourceFilter: "local",
  setSystemList: (systems) => {
    set((state) => {
      const systemList = mergeCustomSystems(
        systems,
        state.systemList.filter((system) => system.theme === "")
      )
      for (const unit of state.systemList.filter((system) => system.category === "发布单元")) {
        if (!systemList.some((system) => system.id === unit.id)) systemList.push(unit)
      }
      const selectedSystemId = findSystem(systemList, state.selectedSystemId)?.id ?? null
      const listSystemFilterId = findSystem(systemList, state.listSystemFilterId)?.id ?? null
      return { systemList, systemsLoaded: true, selectedSystemId, listSystemFilterId }
    })
  },
  setSelectedSystemId: (systemId) => {
    set((state) => {
      const selectedSystemId = findSystem(state.systemList, systemId)?.id ?? null
      if (selectedSystemId === state.selectedSystemId) return state
      const selected = findSystem(state.systemList, selectedSystemId)
      updateRequirementSettings((current) => ({
        ...current,
        selectedSystemId,
        selectedDeployUnit:
          selected?.category === "发布单元"
            ? { deployUnit: selected.id, deployUnitName: selected.name }
            : null
      }))
      return { selectedSystemId }
    })
  },
  setListSystemFilterId: (systemId) => {
    set((state) => {
      const listSystemFilterId = systemId?.trim() || null
      return listSystemFilterId === state.listSystemFilterId ? state : { listSystemFilterId }
    })
  },
  setListSourceFilter: (filter) => {
    set((state) => (filter === state.listSourceFilter ? state : { listSourceFilter: filter }))
  },
  setRequirementSystemOptions: (requirementSystemOptions) => {
    set((state) => {
      const listSystemFilterId = requirementSystemOptions.some(
        (system) => system.id === state.listSystemFilterId
      )
        ? state.listSystemFilterId
        : null
      return { requirementSystemOptions, listSystemFilterId }
    })
  },
  addCustomSystem: (name) => {
    const trimmedName = name.trim()
    const existing = useRequirementStore
      .getState()
      .systemList.find(
        (system) =>
          system.category === "自定义" &&
          system.name.toLocaleLowerCase() === trimmedName.toLocaleLowerCase()
      )
    if (existing) return existing
    const system: RequirementSystemInfo = {
      id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: trimmedName,
      description: "用户自定义业务系统",
      category: "自定义",
      ownership: "user",
      path: "",
      theme: ""
    }
    const customSystems = [...readCustomSystems(), system]
    persistCustomSystems(customSystems)
    set((state) => ({ systemList: [...state.systemList, system] }))
    return system
  },
  upsertDomainSystem: (domain) => {
    const existing = useRequirementStore.getState().systemList.find((system) => system.id === domain.id)
    if (existing && existing.name === domain.name) return existing
    const system: RequirementSystemInfo = {
      id: domain.id,
      name: domain.name,
      description: "数字产品系统",
      category: "数字产品",
      ownership: "user",
      path: "",
      theme: ""
    }
    persistCustomSystems([...readCustomSystems().filter((item) => item.id !== domain.id), system])
    set((state) => ({ systemList: [...state.systemList.filter((item) => item.id !== domain.id), system] }))
    return system
  },
  upsertDeployUnit: (unit) =>
    set((state) => {
      const system = deployUnitSystem(
        unit,
        getRequirementSettings().deployUnitAliases?.[unit.deployUnit]
      )
      updateRequirementSettings((current) => ({
        ...current,
        deployUnits: [
          ...(current.deployUnits ?? []).filter((item) => item.deployUnit !== unit.deployUnit),
          { deployUnit: unit.deployUnit, deployUnitName: unit.deployUnitName }
        ]
      }))
      return { systemList: [...state.systemList.filter((item) => item.id !== system.id), system] }
    }),
  setDeployUnitAlias: (systemId, alias) =>
    set((state) => {
      const normalized = alias.trim()
      const system = state.systemList.find(
        (item) => item.id === systemId && item.category === "发布单元"
      )
      if (!system || (system.alias ?? "") === normalized) return state
      updateRequirementSettings((current) => {
        const deployUnitAliases = { ...current.deployUnitAliases }
        if (normalized) deployUnitAliases[systemId] = normalized
        else delete deployUnitAliases[systemId]
        return { ...current, deployUnitAliases }
      })
      return {
        systemList: state.systemList.map((item) =>
          item.id === systemId ? { ...item, alias: normalized } : item
        )
      }
    })
}))

export function getSelectedRequirementSystem(systemId: string | null): DesignSystemInfo | null {
  return findSystem(useRequirementStore.getState().systemList, systemId)
}

export function getRequirementSystemName(systemId: string): string {
  const system = findSystem(useRequirementStore.getState().systemList, systemId)
  return system ? displayRequirementSystemName(system) : systemId
}
