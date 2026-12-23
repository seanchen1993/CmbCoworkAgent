import { useAppStore } from "@/lib/store"
import {
  initializeRequirementProductState,
  setRequirementNavigation
} from "@/lib/requirement-product-store"

export function openWelcomeMode(mode: "harness" | "design" | "bots"): void {
  if (mode === "design") {
    initializeRequirementProductState()
    setRequirementNavigation(null)
  }
  useAppStore.getState().setMainView(mode)
}
