import { create } from "zustand"
import { useAppStore } from "@/lib/store"
import {
  initializeRequirementProductState,
  setRequirementNavigation,
  useRequirementProductStore
} from "@/lib/requirement-product-store"

type ProductModeTab = "design" | "requirements"

type ProductModeState = {
  activeModeTab: ProductModeTab
  productEntryKey: number
  openDesignGallery: boolean
  productNavigationVisible: boolean
  setProductNavigationVisible: (visible: boolean) => void
  selectProductModeTab: (tab: ProductModeTab) => void
}

export const useProductModeController = create<ProductModeState>((set) => ({
  activeModeTab: "requirements",
  productEntryKey: 0,
  openDesignGallery: false,
  productNavigationVisible: true,
  setProductNavigationVisible: (visible) => set({ productNavigationVisible: visible }),
  selectProductModeTab: (tab) => {
    if (tab === "requirements") setRequirementNavigation(null)
    set((state) => ({
      activeModeTab: tab,
      productNavigationVisible: true,
      openDesignGallery: tab === "design" ? true : state.openDesignGallery,
      productEntryKey: tab === "requirements" ? state.productEntryKey + 1 : state.productEntryKey
    }))
  }
}))

export function openProductRequirementHistory(): void {
  const wasHydrated = useRequirementProductStore.getState().hydrated
  initializeRequirementProductState()
  if (wasHydrated) setRequirementNavigation(null)
  useProductModeController.setState((state) => ({
    activeModeTab: "requirements",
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
    activeModeTab: "design"
  })
})

const unsubscribeNavigation = useRequirementProductStore.subscribe((state, previous) => {
  if (state.navigation === previous.navigation) return
  if (state.navigation?.target === "design") {
    useProductModeController.setState({
      productNavigationVisible: false,
      openDesignGallery: false,
      activeModeTab: "design"
    })
    useAppStore.getState().setMainView("design")
  } else if (state.navigation?.target === "requirement" || state.navigation?.target === "remote") {
    useProductModeController.setState((current) => ({
      productNavigationVisible: false,
      activeModeTab: "requirements",
      productEntryKey: current.productEntryKey + 1
    }))
    useAppStore.getState().setMainView("design")
  }
})

import.meta.hot?.dispose(() => {
  unsubscribeApp()
  unsubscribeNavigation()
})
