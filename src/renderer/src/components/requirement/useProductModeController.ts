import { create } from "zustand"
import { useAppStore } from "@/lib/store"
import {
  initializeRequirementProductState,
  setRequirementNavigation,
  useRequirementProductStore
} from "@/lib/requirement-product-store"

type ProductModeTab = "create" | "local" | "space" | "design"

type ProductModeState = {
  activeModeTab: ProductModeTab
  productEntryKey: number
  openPrdCreate: boolean
  openDesignGallery: boolean
  productNavigationVisible: boolean
  setProductNavigationVisible: (visible: boolean) => void
  selectProductModeTab: (tab: ProductModeTab, openPrdCreate?: boolean) => void
}

export const useProductModeController = create<ProductModeState>((set) => ({
  activeModeTab: "create",
  productEntryKey: 0,
  openPrdCreate: false,
  openDesignGallery: false,
  productNavigationVisible: true,
  setProductNavigationVisible: (visible) => set({ productNavigationVisible: visible }),
  selectProductModeTab: (tab, openPrdCreate = false) => {
    if (tab !== "design") setRequirementNavigation(null)
    set((state) => ({
      activeModeTab: tab,
      openPrdCreate: tab === "local" && openPrdCreate,
      productNavigationVisible: true,
      openDesignGallery: tab === "design" ? true : state.openDesignGallery,
      productEntryKey: tab !== "design" ? state.productEntryKey + 1 : state.productEntryKey
    }))
  }
}))

export function openProductRequirementHistory(): void {
  const wasHydrated = useRequirementProductStore.getState().hydrated
  initializeRequirementProductState()
  if (wasHydrated) setRequirementNavigation(null)
  useProductModeController.setState((state) => ({
    activeModeTab: "create",
    openPrdCreate: false,
    productNavigationVisible: true,
    productEntryKey: state.productEntryKey + 1
  }))
  useAppStore.getState().setMainView("design")
}

const unsubscribeApp = useAppStore.subscribe((state, previous) => {
  if (state.designMarketCreateNonce === previous.designMarketCreateNonce) return
  useProductModeController.setState({
    productNavigationVisible: false,
    openDesignGallery: false,
    activeModeTab: "design",
    openPrdCreate: false
  })
})

const unsubscribeNavigation = useRequirementProductStore.subscribe((state, previous) => {
  if (state.navigation === previous.navigation) return
  if (state.navigation?.target === "design") {
    useProductModeController.setState({
      productNavigationVisible: false,
      openDesignGallery: false,
      activeModeTab: "design",
      openPrdCreate: false
    })
    useAppStore.getState().setMainView("design")
  } else if (state.navigation?.target === "requirement" || state.navigation?.target === "remote") {
    useProductModeController.setState((current) => ({
      productNavigationVisible: true,
      openPrdCreate: false,
      activeModeTab: current.activeModeTab === "design" ? "local" : current.activeModeTab,
      productEntryKey: current.activeModeTab === "design" ? current.productEntryKey + 1 : current.productEntryKey
    }))
    useAppStore.getState().setMainView("design")
  }
})

import.meta.hot?.dispose(() => {
  unsubscribeApp()
  unsubscribeNavigation()
})
