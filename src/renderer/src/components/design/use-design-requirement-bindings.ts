import { useEffect, useMemo, useState } from "react"
import {
  indexDesignRequirementBindings,
  repairLocalRequirementDesignRoots
} from "@/lib/requirement-design-entry"
import { useRequirementRelations } from "@/lib/requirement-product-store"

type SavedRequirements = Awaited<ReturnType<typeof window.api.requirements.list>>
let cachedRequirements: SavedRequirements | undefined

export function useDesignRequirementBindings() {
  const relations = useRequirementRelations()
  const [requirements, setRequirements] = useState(() => cachedRequirements)
  const [bindingLoad, setBindingLoad] = useState<"loading" | "ready" | "failed">("loading")
  const bindings = useMemo(
    () => indexDesignRequirementBindings(relations, requirements),
    [relations, requirements]
  )
  useEffect(() => {
    let active = true
    let request = 0
    const reload = () => {
      const revision = ++request
      void Promise.resolve()
        .then(() => window.api.requirements.list())
        .then((list) => {
          if (!active || revision !== request) return
          cachedRequirements = list
          setRequirements(list)
          setBindingLoad("ready")
          void repairLocalRequirementDesignRoots(list).catch(console.error)
        })
        .catch(() => {
          if (active && revision === request) setBindingLoad("failed")
        })
    }
    reload()
    const unsubscribe = window.api.requirements?.onIndexChanged?.(reload)
    window.addEventListener("focus", reload)
    return () => {
      active = false
      unsubscribe?.()
      window.removeEventListener("focus", reload)
    }
  }, [])

  return { bindings, bindingLoad }
}
