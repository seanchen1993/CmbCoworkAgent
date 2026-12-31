const storageKey = "design-canvas.dismissed-fonts"

export function createFontNotice(storage?: Pick<Storage, "getItem" | "setItem">) {
  let documentId: string | undefined
  let visible = new Map<string, string>()
  const seen = new Set<string>()
  const dismissed = new Set<string>()

  return {
    open(id: string | undefined) {
      if (id === documentId) return
      documentId = id
      visible = new Map()
      seen.clear()
      dismissed.clear()
      if (id && storage) {
        try {
          const record = JSON.parse(storage.getItem(storageKey) ?? "null")
          if (record?.id === id && Array.isArray(record.families)) {
            for (const family of record.families.slice(0, 256)) {
              if (typeof family === "string" && family.length <= 256) {
                seen.add(family)
                dismissed.add(family)
              }
            }
          }
        } catch {
          // Dismissal is still available in memory if this renderer cannot use storage.
        }
      }
    },
    update(missing: ReadonlyMap<string, string>, pending?: ReadonlySet<string>): string[] {
      for (const key of visible.keys()) {
        if (!missing.has(key) && !pending?.has(key)) visible.delete(key)
      }
      for (const [key, family] of missing) {
        if (seen.has(key)) continue
        seen.add(key)
        visible.set(key, family)
      }
      return [...visible.values()]
    },
    dismiss() {
      for (const family of visible.keys()) dismissed.add(family)
      visible.clear()
      if (documentId && storage) {
        try {
          storage.setItem(
            storageKey,
            JSON.stringify({ id: documentId, families: [...dismissed].slice(-256) })
          )
        } catch {
          // The active renderer already recorded the dismissal.
        }
      }
    }
  }
}
