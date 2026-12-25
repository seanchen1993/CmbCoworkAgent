import { lazy, Suspense, useCallback, useRef, useState } from "react"
import { useAppStore } from "@/lib/store"
import { Loader2 } from "lucide-react"
import { ResizeHandle } from "@/components/ui/resizable"
import { ProductModeNavigation } from "./ProductModeNavigation"
import { useProductModeController } from "./useProductModeController"
import type { RequirementRecord } from "./requirement-data"

const EMPTY_REQUIREMENTS: RequirementRecord[] = []
const RequirementEntryView = lazy(() =>
  import("./RequirementEntryView").then((module) => ({ default: module.RequirementEntryView }))
)

export function ProductModeView({ sidebarWidth, sidebarCollapsed, onSidebarResize, onSidebarWidthChange }: {
  sidebarWidth?: number
  sidebarCollapsed?: boolean
  onSidebarResize?: (delta: number) => void
  onSidebarWidthChange?: (width: number) => void
} = {}): React.JSX.Element {
  const appSidebarCollapsed = useAppStore(state => state.sidebarCollapsed)
  const [localSidebarWidth, setLocalSidebarWidth] = useState(sidebarWidth ?? 280)
  const resolvedSidebarWidth = sidebarWidth ?? localSidebarWidth
  const resolvedSidebarCollapsed = sidebarCollapsed ?? appSidebarCollapsed
  const localResizeStart = useRef(resolvedSidebarWidth)
  const resolvedResize = useCallback((delta: number) => {
    if (onSidebarResize) {
      onSidebarResize(delta)
      return
    }
    const next = Math.max(220, Math.min(400, localResizeStart.current + delta))
    if (onSidebarWidthChange) onSidebarWidthChange(next)
    else setLocalSidebarWidth(next)
  }, [onSidebarResize, onSidebarWidthChange])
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

  const showProductNavigation = !resolvedSidebarCollapsed && (productNavigationVisible || activeModeTab === "space")
  return (
    <div className="relative flex flex-1 overflow-hidden bg-grid-subtle">
      {showProductNavigation && <>
        <div data-app-route-control className="shrink-0" style={{ width: resolvedSidebarWidth }}><ProductModeNavigation activeTab={activeModeTab} onTabChange={(tab) => {
            void selectProductModeTab(tab).then((accepted) => {
              if (accepted) setSelectedRequirementThreadId(null)
            })
          }} requirements={requirements} selectedThreadId={selectedRequirementThreadId}
          onRequirementUpdated={(requirement, deletedThreadId) => {
            setSnapshot(current => current?.accountRevision === accountRevision ? { ...current, items: current.items.map(item => item.id === requirement.id ? requirement : item) } : current)
            setSidebarUpdate({ accountRevision, requirement, deletedThreadId })
          }} /></div>
        <ResizeHandle
          onDragStart={() => {
            localResizeStart.current = resolvedSidebarWidth
          }}
          onDrag={resolvedResize}
        />
      </>}
      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center">
              <Loader2 className="size-6 animate-spin text-muted-foreground" />
            </div>
          }
        >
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
        </Suspense>
      </main>
    </div>
  )
}
