import { useState, useSyncExternalStore } from "react"
import { createRoot } from "react-dom/client"
import { DesignSystemLibraryDialog } from "../../src/renderer/src/components/design/DesignSystemLibraryDialog"
import { DesignModeEntryView } from "../../src/renderer/src/components/design/DesignModeEntryView"
import { installWorkspaceApi } from "./design-workspace-api"
import { BrowserPageConfirmationBar } from "../../src/renderer/src/components/browser/BrowserPageConfirmationBar"
import {
  getBrowserPageConfirmation,
  subscribeBrowserPageConfirmation
} from "../../src/renderer/src/lib/browser-page-confirmation"
import type { DesignSystemInfo } from "../../src/shared/design-system"

const { target } = installWorkspaceApi()
export function Fixture() {
  const confirmation = useSyncExternalStore(
    subscribeBrowserPageConfirmation,
    getBrowserPageConfirmation
  )
  const [systems, setSystems] = useState<DesignSystemInfo[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [dialogMode, setDialogMode] = useState<"inspect" | "manage">("inspect")
  const [marketRequested, setMarketRequested] = useState(false)
  const inspect = async () => {
    const current = target()
    if (current.kind !== "draft") throw new Error("Expected a draft")
    setSystems(await window.api.design.listSystems())
    setSelected(current.draft.state.selectedDesignSystemId)
    setDialogMode("inspect")
    setMarketRequested(false)
  }
  return (
    <>
      {confirmation && (
        <div
          data-testid="browser-confirmation"
          style={{ position: "fixed", inset: "0 0 auto", zIndex: 50 }}
        >
          <BrowserPageConfirmationBar loading={false} url="https://example.com" />
        </div>
      )}
      <button type="button" onClick={() => void inspect()}>
        查看本次规范
      </button>
      <div className="flex h-[880px]">
        <DesignModeEntryView />
      </div>
      {selected && (
        <>
          <DesignSystemLibraryDialog
            systems={systems}
            mode={dialogMode}
            initialId={selected}
            onChanged={async () => {}}
            onSelect={() => {}}
            onBrowseMarket={() => setMarketRequested(true)}
            onManage={() => setDialogMode("manage")}
            onClose={() => setSelected(null)}
          />
          {marketRequested && <output data-testid="market-requested">浏览设计市场</output>}
        </>
      )}
    </>
  )
}
createRoot(document.getElementById("root")!).render(<Fixture />)
