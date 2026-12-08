import { useLayoutEffect, useRef } from "react"
import type { RightModule } from "@/lib/store"
import { getThreadPreview, hasRememberedThreadFile, updateThreadPreview } from "./thread-preview-memory"

export function useRightPanelModule({
  mainView,
  threadId,
  renderedMainView,
  renderedThreadId,
  rightModule,
  setRightModule,
  hasSelectedBtw,
  restoreThreadPreview
}: {
  mainView: string
  threadId: string | null
  renderedMainView: string
  renderedThreadId: string | null
  rightModule: RightModule
  setRightModule: (value: RightModule) => void
  hasSelectedBtw: (threadId: string) => boolean
  restoreThreadPreview: boolean
}) {
  const previous = useRef<{ mainView: string; threadId: string | null; module: RightModule } | null>(null)
  const renderedModule = useRef(rightModule)
  const routeChanged = previous.current?.mainView !== mainView || previous.current?.threadId !== threadId
  let selectedModule = rightModule
  if (routeChanged) {
    const keepBrowser = rightModule === "browser" &&
      (mainView === "thread" || mainView === "harness") &&
      previous.current?.mainView === mainView && previous.current.threadId && threadId
    if (!keepBrowser) {
      const remembered = restoreThreadPreview ? getThreadPreview(threadId) : undefined
      selectedModule = mainView === "thread" && remembered?.panelOpen && hasRememberedThreadFile(remembered)
        ? "preview"
        : mainView === "thread" && threadId && hasSelectedBtw(threadId) ? "btw" : "work"
    }
  }
  // A deferred chat can still be rendering the previous owner while navigation
  // has already changed the global module. Keep its own panel until it commits.
  const panelModule = mainView === renderedMainView && threadId === renderedThreadId
    ? selectedModule
    : renderedModule.current

  useLayoutEffect(() => {
    renderedModule.current = panelModule
    if (restoreThreadPreview && mainView === "thread" && threadId) {
      if (selectedModule === "preview") updateThreadPreview(threadId, { panelOpen: true })
      else if (!routeChanged && previous.current?.module !== selectedModule && getThreadPreview(threadId)?.panelOpen) updateThreadPreview(threadId, { panelOpen: false })
    }
    previous.current = { mainView, threadId, module: selectedModule }
    if (routeChanged && selectedModule !== rightModule) setRightModule(selectedModule)
  }, [mainView, panelModule, restoreThreadPreview, rightModule, routeChanged, selectedModule, setRightModule, threadId])

  return { panelModule, selectedModule }
}
