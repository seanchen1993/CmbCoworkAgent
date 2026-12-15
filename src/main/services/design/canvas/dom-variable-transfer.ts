type VariableType = "COLOR" | "FLOAT" | "BOOLEAN" | "STRING"
type RecordValue = Record<string, unknown>
type Mode = RecordValue & { modeId: string; name: string }
type Collection = RecordValue & { id: string; name: string; defaultModeId: string; modes: Mode[]; variableIds: string[] }
type Variable = RecordValue & { id: string; collectionId: string; type: VariableType; valuesByMode: RecordValue }

function record(value: unknown): value is RecordValue {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

const variableTypes = new Set<unknown>(["COLOR", "FLOAT", "BOOLEAN", "STRING"])

function literal(value: unknown, type: VariableType) {
  if (type === "FLOAT") return typeof value === "number" && Number.isFinite(value)
  if (type === "STRING") return typeof value === "string"
  if (type === "BOOLEAN") return typeof value === "boolean"
  return record(value) && ["r", "g", "b", "a"].every(key => typeof value[key] === "number" && value[key] >= 0 && value[key] <= 1)
}

export function transferDomVariables(
  collections: [string, unknown][], variables: [string, unknown][], reserve: (suffix: string) => string
) {
  const sourceCollections = new Map<string, Collection>()
  for (const [id, raw] of collections.slice(0, 64)) {
    if (!record(raw) || raw.id !== id || typeof raw.name !== "string" || !Array.isArray(raw.modes) ||
      raw.modes.length > 64 || typeof raw.defaultModeId !== "string") continue
    const modes = raw.modes.filter((mode): mode is Mode => record(mode) && typeof mode.modeId === "string" && typeof mode.name === "string")
    const ids = new Set(modes.map(mode => mode.modeId))
    if (ids.size !== modes.length || !ids.has(raw.defaultModeId)) continue
    sourceCollections.set(id, { ...raw, id, name: raw.name, defaultModeId: raw.defaultModeId, modes, variableIds: [] })
  }
  const sourceVariables = new Map<string, Variable>()
  for (const [id, raw] of variables.slice(0, 2048)) {
    if (!record(raw) || raw.id !== id || typeof raw.collectionId !== "string" || typeof raw.name !== "string" ||
      !variableTypes.has(raw.type) || !record(raw.valuesByMode)) continue
    const collection = sourceCollections.get(raw.collectionId)
    if (!collection || !Object.hasOwn(raw.valuesByMode, collection.defaultModeId)) continue
    const valuesByMode = Object.fromEntries(collection.modes.flatMap(mode => Object.hasOwn(raw.valuesByMode as RecordValue, mode.modeId)
      ? [[mode.modeId, (raw.valuesByMode as RecordValue)[mode.modeId]]] : []))
    sourceVariables.set(id, { ...raw, id, collectionId: collection.id, type: raw.type as VariableType, valuesByMode })
  }

  // Drop unsupported expressions and dangling or cyclic aliases. The graph's stored layer values remain usable.
  const valid = new Map<string, boolean>()
  const active = new Set<string>()
  function usable(variable: Variable, depth = 0): boolean {
    const previous = valid.get(variable.id)
    if (previous !== undefined) return previous
    if (depth > 128 || active.has(variable.id)) return false
    active.add(variable.id)
    const supported = Object.values(variable.valuesByMode).every(value => {
      if (record(value) && typeof value.aliasId === "string") {
        const target = sourceVariables.get(value.aliasId)
        return target?.type === variable.type && usable(target, depth + 1)
      }
      return literal(value, variable.type)
    })
    active.delete(variable.id)
    valid.set(variable.id, supported)
    return supported
  }

  const variableIds = new Map<string, string>()
  const collectionIds = new Map<string, string>()
  const modes = new Map<string, Map<string, string>>()
  const transferredCollections = new Map<string, Collection>()
  for (const variable of sourceVariables.values()) {
    if (!usable(variable)) continue
    const collection = sourceCollections.get(variable.collectionId)!
    if (!collectionIds.has(collection.id)) {
      const id = reserve(`collection_${collectionIds.size}`)
      const mapped = new Map(collection.modes.map((mode, index) => [mode.modeId, reserve(`mode_${collectionIds.size}_${index}`)]))
      collectionIds.set(collection.id, id)
      modes.set(collection.id, mapped)
      transferredCollections.set(id, { ...collection, id, modes: collection.modes.map(mode => ({ ...mode, modeId: mapped.get(mode.modeId)! })),
        defaultModeId: mapped.get(collection.defaultModeId)!, variableIds: [] })
    }
    variableIds.set(variable.id, reserve(`variable_${variableIds.size}`))
  }
  const transferredVariables = new Map<string, Variable>()
  for (const [original, id] of variableIds) {
    const variable = sourceVariables.get(original)!
    const collectionId = collectionIds.get(variable.collectionId)!
    const mappedModes = modes.get(variable.collectionId)!
    const valuesByMode = Object.fromEntries(Object.entries(variable.valuesByMode).map(([mode, value]) =>
      [mappedModes.get(mode)!, record(value) && typeof value.aliasId === "string" ? { aliasId: variableIds.get(value.aliasId)! } : value]))
    const expressions = record(variable.expressions) ? Object.fromEntries(Object.entries(variable.expressions)
      .flatMap(([mode, expression]) => mappedModes.has(mode) ? [[mappedModes.get(mode)!, expression]] : [])) : undefined
    transferredVariables.set(id, { ...variable, id, collectionId, valuesByMode, expressions })
    transferredCollections.get(collectionId)!.variableIds.push(id)
  }

  function bindings(value: unknown) {
    return record(value) ? Object.fromEntries(Object.entries(value).flatMap(([field, id]) =>
      typeof id === "string" && variableIds.has(id) ? [[field, variableIds.get(id)!]] : [])) : {}
  }
  function modeBindings(value: unknown) {
    return record(value) ? Object.fromEntries(Object.entries(value).flatMap(([id, mode]) => {
      const mapped = typeof mode === "string" ? modes.get(id)?.get(mode) : undefined
      return mapped ? [[collectionIds.get(id)!, mapped]] : []
    })) : {}
  }
  return { variableIds, collectionIds, modes, variables: transferredVariables, collections: transferredCollections, bindings, modeBindings }
}
