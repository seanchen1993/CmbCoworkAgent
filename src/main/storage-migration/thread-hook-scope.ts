interface ScopeReferences {
  hookActivationMoves(path: string): boolean
  hasOldRoot(value: string): boolean
}

// getPersistentHookKey in hooks/scope binds an activation to a physical hook identity,
// not to a digest of its script. Never issue a new activation for a relocated script.
function retainsHookKey(key: string, refs: ScopeReferences): boolean {
  const parts = key.split("\u001f")
  if (parts.length === 6) {
    const [, root, definition, , skill] = parts
    return ![root, definition, skill].some((path) => refs.hookActivationMoves(path))
  }
  // Older opaque keys are retained verbatim unless they identify a moved location.
  // An ID containing the separator is ambiguous. Never reassemble it as a new key.
  return !parts.some((path) => refs.hookActivationMoves(path))
}

export function migrateThreadHookScope(value: unknown, refs: ScopeReferences): unknown {
  const checkUnknown = (part: unknown) => {
    if (part !== null && refs.hasOldRoot(JSON.stringify(part))) {
      throw new Error("会话元数据含尚未识别的托管路径字段：hookScope")
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    checkUnknown(value)
    return value
  }
  const scope = value as Record<string, unknown>
  let retained: unknown[] | undefined
  for (const [name, entries] of Object.entries(scope)) {
    if (name !== "persistentHookKeys" || !Array.isArray(entries)) {
      checkUnknown([name, entries])
      continue
    }
    const keys = entries.filter((key: unknown) => {
      if (typeof key === "string") return retainsHookKey(key, refs)
      checkUnknown(key)
      return true
    })
    if (keys.length !== entries.length) retained = keys
  }
  return retained ? { ...scope, persistentHookKeys: retained } : value
}
