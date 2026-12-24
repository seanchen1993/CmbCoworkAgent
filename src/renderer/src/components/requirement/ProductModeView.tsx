import { lazy, Suspense, useCallback, useRef, useState } from "react"
import { useAppStore } from "@/lib/store"
import { Loader2 } from "lucide-react"
import { ResizeHandle } from "@/components/ui/resizable"
import { DesignTitlebarControls } from "@/components/design/DesignTitlebarControls"
import { ProductModeNavigation } from "./ProductModeNavigation"
import { useProductModeController } from "./useProductModeController"
import type { RequirementRecord } from "./requirement-data"

const EMPTY_REQUIREMENTS: RequirementRecord[] = []
const RequirementEntryView = lazy(() =>
  import("./RequirementEntryView").then((module) => ({ default: module.RequirementEntryView }))
)
const DesignModeEntryView = lazy(() =>
  import("@/components/design/DesignModeEntryView").then((module) => ({
    default: module.DesignModeEntryView
  }))
)

export function ProductModeView({ sidebarWidth, sidebarCollapsed, onSidebarResize }: {
  sidebarWidth: number
  sidebarCollapsed: boolean
  onSidebarResize: (delta: number) => void
}): React.JSX.Element {
  const accountRevision = useAppStore(state => state.accountRevision)
  const [snapshot, setSnapshot] = useState<{ accountRevision: number; items: RequirementRecord[]; loaded: boolean }>()
  const requirements = snapshot?.accountRevision === accountRevision ? snapshot.items : EMPTY_REQUIREMENTS
  const loadRef = useRef<{ accountRevision: number; promise: Promise<RequirementRecord[]> } | null>(null)
  const loadLocalRequirements = useCallback((load: () => Promise<RequirementRecord[]>) => {
    if (loadRef.current?.accountRevision === accountRevision) return loadRef.current.promise
    const promise = load().then(items => {
      if (useAppStore.getState().accountRevision === accountRevision) setSnapshot({ accountRevision, items, loaded: true })
      return items
    }).finally(() => { if (loadRef.current?.promise === promise) loadRef.current = null })
    loadRef.current = { accountRevision, promise }
    return promise
  }, [accountRevision])
  const updateLocalRequirements = useCallback((items: RequirementRecord[]) => {
    if (useAppStore.getState().accountRevision !== accountRevision) return
    setSnapshot(current => {
      if (current?.accountRevision === accountRevision && current.items.length === items.length && current.items.every((item, i) => item === items[i])) return current
      return { accountRevision, items, loaded: current?.accountRevision === accountRevision && current.loaded }
    })
  }, [accountRevision])
  const [sidebarUpdate, setSidebarUpdate] = useState<{ accountRevision: number; requirement: RequirementRecord; deletedThreadId?: string } | null>(null)
  const consumeSidebarUpdate = useCallback(() => setSidebarUpdate(null), [])
  const [selectedRequirementThreadId, setSelectedRequirementThreadId] = useState<string | null>(null)
  const {
    activeModeTab,
    productEntryKey,
    productNavigationVisible,
    setProductNavigationVisible,
    selectProductModeTab
  } = useProductModeController()

  const showProductNavigation = !sidebarCollapsed && (productNavigationVisible || activeModeTab === "space")
  return (
    <div className="relative flex flex-1 overflow-hidden bg-grid-subtle">
      {showProductNavigation && <>
        <div data-app-route-control className="shrink-0" style={{ width: sidebarWidth }}><ProductModeNavigation activeTab={activeModeTab} onTabChange={(tab) => {
            void selectProductModeTab(tab).then((accepted) => {
              if (accepted) setSelectedRequirementThreadId(null)
            })
          }} requirements={requirements} selectedThreadId={selectedRequirementThreadId}
          onRequirementUpdated={(requirement, deletedThreadId) => {
            setSnapshot(current => current?.accountRevision === accountRevision ? { ...current, items: current.items.map(item => item.id === requirement.id ? requirement : item) } : current)
            setSidebarUpdate({ accountRevision, requirement, deletedThreadId })
          }} /></div>
        <ResizeHandle onDrag={onSidebarResize} />
      </>}
      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        {activeModeTab === "design" && (
          <div className="flex h-11 shrink-0 items-center border-b border-border px-3">
            <DesignTitlebarControls />
          </div>
        )}
        <Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center">
              <Loader2 className="size-6 animate-spin text-muted-foreground" />
            </div>
          }
        >
          {activeModeTab !== "design" ? (
            <RequirementEntryView
              key={`${accountRevision}:${productEntryKey}`}
              initialRequirements={snapshot?.accountRevision === accountRevision && snapshot.loaded ? snapshot.items : null}
              loadLocalRequirements={loadLocalRequirements}
              initialSourceFilter={activeModeTab === "space" ? "space" : "local"}
              openCreateOnMount={activeModeTab === "create"}
              onListVisibilityChange={setProductNavigationVisible}
              onRequirementsChange={updateLocalRequirements}
              sidebarUpdate={sidebarUpdate?.accountRevision === accountRevision ? sidebarUpdate : null}
              onSidebarUpdateConsumed={consumeSidebarUpdate}
              onActiveThreadChange={setSelectedRequirementThreadId}
            />
          ) : (
            <DesignModeEntryView />
          )}
        </Suspense>
      </main>
    </div>
  )
}
