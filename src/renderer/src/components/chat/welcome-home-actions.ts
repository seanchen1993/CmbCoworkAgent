import { useAppStore } from "@/lib/store"
import { openProductRequirementHistory } from "@/components/requirement/useProductModeController"

export function openWelcomeMode(mode: "harness" | "product" | "design" | "bots"): void {
  if (mode === "product") {
    void openProductRequirementHistory()
    return
  }
  useAppStore.getState().setMainView(mode)
}
