import { useCallback, useMemo, useSyncExternalStore } from "react"
import { toast } from "sonner"
import { toggleStoredStringSet } from "@/lib/sidebar-pinning"

const pinsKey = "threads:pinnedProjects"

function readPins() {
  try {
    return localStorage.getItem(pinsKey)
  } catch {
    return undefined
  }
}

function subscribe(refresh: () => void) {
  function onStorage(event: StorageEvent) {
    if (event.key === null || event.key === pinsKey) refresh()
  }
  window.addEventListener("storage", onStorage)
  window.addEventListener(pinsKey, refresh)
  return () => {
    window.removeEventListener("storage", onStorage)
    window.removeEventListener(pinsKey, refresh)
  }
}

function retry() {
  window.dispatchEvent(new Event(pinsKey))
}

// All sidebar instances need the same partition membership before applying a move.
export function useWorkspacePins() {
  const raw = useSyncExternalStore(subscribe, readPins)
  const { keys, error } = useMemo(() => {
    try {
      const pins: unknown = raw === null ? [] : JSON.parse(raw ?? "")
      if (Array.isArray(pins)) {
        return { keys: new Set(pins.filter((key): key is string => typeof key === "string")) }
      }
    } catch {
      // Preserve the old value. A failed read must not enable writes to the wrong partition.
    }
    return { keys: new Set<string>(), error: "无法读取工作区置顶设置，已暂停排序" }
  }, [raw])
  const toggle = useCallback(
    (key: string) => {
      if (error || raw !== readPins()) {
        retry()
        toast.error("工作区置顶设置不可用或已变化，请重试")
        return
      }
      try {
        toggleStoredStringSet(keys, key, pinsKey)
        retry()
      } catch {
        toast.error("未能保存工作区置顶设置")
      }
    },
    [keys, raw, error]
  )

  return { raw: raw ?? null, keys, toggle, error, retry }
}
