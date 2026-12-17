import { lazy, Suspense } from "react"
import { Loader2 } from "lucide-react"
import { ProductModeNavigation } from "./ProductModeNavigation"
import { useProductModeController } from "./useProductModeController"

const RequirementEntryView = lazy(() =>
  import("./RequirementEntryView").then((module) => ({ default: module.RequirementEntryView }))
)
const DesignModeEntryView = lazy(() =>
  import("@/components/design/DesignModeEntryView").then((module) => ({
    default: module.DesignModeEntryView
  }))
)

export function ProductModeView(): React.JSX.Element {
  const {
    activeModeTab,
    productEntryKey,
    openDesignGallery,
    productNavigationVisible,
    setProductNavigationVisible,
    selectProductModeTab
  } = useProductModeController()

  return (
    <div className="relative flex flex-1 overflow-hidden bg-grid-subtle">
      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        {productNavigationVisible && (
          <ProductModeNavigation activeTab={activeModeTab} onTabChange={selectProductModeTab} />
        )}
        <Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center">
              <Loader2 className="size-6 animate-spin text-muted-foreground" />
            </div>
          }
        >
          {/* Entering requirements mounts a fresh list and consumes the navigation intent. */}
          {activeModeTab === "requirements" ? (
            <RequirementEntryView
              key={productEntryKey}
              onListVisibilityChange={setProductNavigationVisible}
            />
          ) : (
            <DesignModeEntryView
              initialScreen={openDesignGallery ? "gallery" : "restore"}
              onListVisibilityChange={setProductNavigationVisible}
            />
          )}
        </Suspense>
      </main>
    </div>
  )
}
