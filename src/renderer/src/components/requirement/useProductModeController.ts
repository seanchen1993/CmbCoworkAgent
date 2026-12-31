import { create } from "zustand"
import { useAppStore } from "@/lib/store"
import { invalidateOpenResourcePreviewIntent } from "@/lib/resource-preview-events"
import {
  initializeRequirementProductState,
  setRequirementNavigation,
  useRequirementProductStore
} from "@/lib/requirement-product-store"
import { guardDesignNavigation } from "../design/use-design-workspace-controller"

export type ProductModeTab = "create" | "local" | "space"

type ProductModeState = {
  activeModeTab: ProductModeTab
  productEntryKey: number
  openPrdCreate: boolean
  productNavigationVisible: boolean
  setProductNavigationVisible: (visible: boolean) => void
  selectProductModeTab: (tab: ProductModeTab, openPrdCreate?: boolean) => Promise<boolean>
}

function applyProductModeTab(tab: ProductModeTab, openPrdCreate: boolean): void {
  setRequirementNavigation(null)
  useProductModeController.setState((state) => ({
    activeModeTab: tab,
    openPrdCreate: tab === "local" && openPrdCreate,
    productNavigationVisible: true,
    productEntryKey: state.productEntryKey + 1
  }))
  useAppStore.getState().setMainView("product")
}

export const useProductModeController = create<ProductModeState>(() => ({
  activeModeTab: "create",
  productEntryKey: 0,
  openPrdCreate: false,
  productNavigationVisible: true,
  setProductNavigationVisible: (visible) => useProductModeController.setState({ productNavigationVisible: visible }),
  selectProductModeTab: (tab, openPrdCreate = false) => {
    const apply = () => applyProductModeTab(tab, openPrdCreate)
    apply()
    return Promise.resolve(true)
  }
}))

export function closeDraftResourcePanel(threadId: string): void {
  const state = useAppStore.getState()
  if (state.mainView !== "product" || state.currentThreadId !== threadId) return
  invalidateOpenResourcePreviewIntent(threadId)
  if (state.rightModule === "browser") void window.api.browser.detach().catch(console.warn)
  state.setRightModule("work")
}

export function activateDesignMode(): void {
  useProductModeController.setState({
    productNavigationVisible: true,
    activeModeTab: "create",
    openPrdCreate: false
  })
  useAppStore.getState().setMainView("design")
}

export function openProductRequirementHistory(): Promise<boolean> {
  return guardDesignNavigation(() => {
    const wasHydrated = useRequirementProductStore.getState().hydrated
    initializeRequirementProductState()
    if (wasHydrated) setRequirementNavigation(null)
    useProductModeController.setState((state) => ({
      activeModeTab: "create",
      openPrdCreate: false,
      productNavigationVisible: true,
      productEntryKey: state.productEntryKey + 1
    }))
    useAppStore.getState().setMainView("product")
  })
}

const unsubscribeNavigation = useRequirementProductStore.subscribe((state, previous) => {
  const navigation = state.navigation
  if (navigation === previous.navigation) return
  if (navigation?.target === "design") {
    activateDesignMode()
  } else if (navigation?.target === "requirement" || navigation?.target === "remote") {
    const current = () => useRequirementProductStore.getState().navigation === navigation
    void guardDesignNavigation(() => {
      useProductModeController.setState((currentState) => ({
        productNavigationVisible: true,
        activeModeTab: currentState.activeModeTab === "space" ? "space" : "local",
        openPrdCreate: false,
        productEntryKey: currentState.productEntryKey + 1
      }))
      useAppStore.getState().setMainView("product")
    }, current).then((accepted) => {
      if (!accepted && current()) setRequirementNavigation(null)
    })
  }
})

import.meta.hot?.dispose(unsubscribeNavigation)
