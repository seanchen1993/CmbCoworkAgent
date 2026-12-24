import { useCallback, useEffect, useMemo, useState } from "react"

import {
  loadActiveRequirementDesignEntry,
  removeRequirementDesignAssociations, storeActiveRequirementDesignEntry
} from "@/lib/requirement-design-entry"
import { useRequirementRelations } from "@/lib/requirement-product-store"
import type { ActiveRequirementDesignEntry } from "./use-requirement-design-entry"

// Workspace targets remount the editor. Reverse bindings are intentionally window-local.
const reverseEntries = new Map<string, ActiveRequirementDesignEntry>()

export function usePersistentRequirementDesignEntry(
  sessionId: string | null
): readonly [
  ActiveRequirementDesignEntry | null,
  (entry: ActiveRequirementDesignEntry | null) => Promise<void>,
  (sessionId: string) => Promise<void>
] {
  // transientEntry 承载跨模式跳转期间尚未绑定会话的临时状态，持久化关联仍按 sessionId 读取。
  const relations = useRequirementRelations()
  const [transientEntry, setTransientEntry] = useState<{
    sessionId: string | null
    entry: ActiveRequirementDesignEntry
  } | null>(() => {
    const entry = sessionId && reverseEntries.get(sessionId)
    return entry ? { sessionId, entry } : null
  })
  const persistedEntry = useMemo(() => {
    void relations
    const restored = loadActiveRequirementDesignEntry(sessionId)
    return restored ? { ...restored, bindingReady: true } : null
  }, [relations, sessionId])
  const entry = transientEntry?.sessionId === sessionId ? transientEntry.entry : persistedEntry

  useEffect(() => {
    const current = transientEntry?.entry
    if (!current?.preserveDesignWorkspace || !current.bindingReady || current.htmlId !== sessionId) return
    let active = true
    let generation = 0
    const unsubscribe = window.api.requirements?.onIndexChanged?.(() => {
      const request = ++generation
      void window.api.requirements.list().then((requirements) => {
        if (!active || request !== generation) return
        const saved = requirements.find((item) => item.reqId === current.requirementId)
        const stillBound = current.sourcePageOnly
          ? saved?.source.design?.pages.some((page) => page.pageKey === current.designPageKey)
          : saved?.prdManifest.functions.some((entry) => entry.prototypeDesignPageKey === current.designPageKey)
        if (!stillBound) {
          if (sessionId) reverseEntries.delete(sessionId)
          setTransientEntry((value) => value === transientEntry ? null : value)
        }
      }).catch(console.error)
    })
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [sessionId, transientEntry])

  const setEntry = useCallback(
    async (nextEntry: ActiveRequirementDesignEntry | null) => {
      if (!nextEntry) {
        // 跳转失败只清除临时上下文，不能误删当前设计会话已经持久化的需求关联。
        setTransientEntry(null)
        return
      }
      const targetSessionId = nextEntry.htmlId || sessionId
      if (!nextEntry.htmlId || nextEntry.preserveDesignWorkspace || !nextEntry.bindingReady) {
        if (targetSessionId && nextEntry.preserveDesignWorkspace && nextEntry.bindingReady)
          reverseEntries.set(targetSessionId, nextEntry)
        setTransientEntry({ sessionId: targetSessionId, entry: nextEntry })
        return
      }
      // Reverse bindings live in the requirement manifest and may share a design session.
      if (nextEntry.htmlId && !nextEntry.preserveDesignWorkspace) {
        reverseEntries.delete(nextEntry.htmlId)
        await storeActiveRequirementDesignEntry(nextEntry, nextEntry.htmlId)
        setTransientEntry(null)
      }
    },
    [sessionId]
  )

  const removeEntry = useCallback(async (removedSessionId: string) => {
    // 设计会话被删除时同步移除对应映射，其他会话的关联保持不变。
    await removeRequirementDesignAssociations([removedSessionId])
    setTransientEntry((current) => (current?.sessionId === removedSessionId ? null : current))
  }, [])

  return [entry, setEntry, removeEntry] as const
}

/** Retry local cleanup independently once main has tombstoned a session. */
export async function cleanupDeletedDesigns(ids: string[]) {
  if (!ids.length) return
  await removeRequirementDesignAssociations(ids)
  for (const id of ids) {
    reverseEntries.delete(id)
    if (localStorage.getItem("design_last_session") === id) localStorage.removeItem("design_last_session")
    localStorage.removeItem("design_session_v2_" + id)
    localStorage.setItem("design_migrated_v1_" + id, "1")
  }
}
