import { create } from "zustand"
import { useAppStore } from "@/lib/store"
import {
  initializeRequirementProductState,
  setRequirementNavigation,
  useRequirementProductStore
} from "@/lib/requirement-product-store"
import { guardDesignNavigation } from "../design/use-design-workspace-controller"

type ProductModeTab = "design" | "requirements"

type ProductModeState = {
  activeModeTab: ProductModeTab
  productEntryKey: number
  productNavigationVisible: boolean
  setProductNavigationVisible: (visible: boolean) => void
  selectProductModeTab: (tab: ProductModeTab) => void
}

export const useProductModeController = create<ProductModeState>((set, get) => ({
  activeModeTab: "requirements",
  productEntryKey: 0,
  productNavigationVisible: true,
  setProductNavigationVisible: (visible) => set({ productNavigationVisible: visible }),
  selectProductModeTab: tab => {
    if (get().activeModeTab === tab) return
    if (tab === "requirements") return openProductRequirementHistory()
    activateDesignTab()
  }
}))

export function activateDesignTab() {
  useProductModeController.setState({ productNavigationVisible: true, activeModeTab: "design" })
  useAppStore.getState().setMainView("design")
}

export function openProductRequirementHistory(): void {
  void guardDesignNavigation(() => {
    const wasHydrated = useRequirementProductStore.getState().hydrated
    initializeRequirementProductState()
    if (wasHydrated) setRequirementNavigation(null)
    useProductModeController.setState(state => ({
      activeModeTab: "requirements",
      productNavigationVisible: true,
      productEntryKey: state.productEntryKey + 1
    }))
    useAppStore.getState().setMainView("design")
  })
}

const unsubscribeNavigation = useRequirementProductStore.subscribe((state, previous) => {
  const navigation = state.navigation
  if (navigation === previous.navigation) return
  if (navigation?.target === "design") {
    // The entry hook guards the current editor before consuming this intent.
    activateDesignTab()
  } else if (navigation?.target === "requirement" || navigation?.target === "remote") {
    const current = () => useRequirementProductStore.getState().navigation === navigation
    void guardDesignNavigation(() => {
      useProductModeController.setState(state => ({
        productNavigationVisible: false, activeModeTab: "requirements",
        productEntryKey: state.productEntryKey + 1
      }))
      useAppStore.getState().setMainView("design")
    }, current).then(accepted => { if (!accepted && current()) setRequirementNavigation(null) })
  }
})

import.meta.hot?.dispose(unsubscribeNavigation)
