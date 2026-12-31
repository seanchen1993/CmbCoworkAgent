import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

type YoloModeLoadState = "loading" | "loaded" | "failed"

export function useYoloMode(enabled = true) {
  const [yoloMode, setYoloMode] = useState(false)
  const [yoloModeLoadState, setYoloModeLoadState] = useState<YoloModeLoadState>("loading")
  const yoloModeLoadRequestRef = useRef(0)
  const [yoloModePending, setYoloModePending] = useState(false)
  const [yoloEnableConfirmOpen, setYoloEnableConfirmOpen] = useState(false)
  const yoloModeLoaded = yoloModeLoadState === "loaded"
  const yoloModeLoadFailed = yoloModeLoadState === "failed"
  const fetchYoloMode = useCallback((): void => {
    const requestId = ++yoloModeLoadRequestRef.current
    setYoloModeLoadState("loading")
    const sandbox = window.api.sandbox
    if (!sandbox?.getYoloMode) {
      setYoloModeLoadState("failed")
      return
    }
    sandbox
      .getYoloMode()
      .then((nextYoloMode) => {
        if (requestId !== yoloModeLoadRequestRef.current) return
        setYoloMode(nextYoloMode)
        setYoloModeLoadState("loaded")
      })
      .catch((e) => {
        if (requestId !== yoloModeLoadRequestRef.current) return
        setYoloModeLoadState("failed")
        console.warn("[YoloMode] Failed to fetch:", e)
      })
  }, [])

  useEffect(() => {
    if (!enabled) return
    fetchYoloMode()
    const unsubscribe = window.api.sandbox?.onChanged?.(fetchYoloMode)
    return () => {
      yoloModeLoadRequestRef.current += 1
      unsubscribe?.()
    }
  }, [fetchYoloMode, enabled])

  const handleSetYoloMode = useCallback(
    async (nextYoloMode: boolean): Promise<boolean> => {
      if (!yoloModeLoaded || yoloModePending) return false

      setYoloModePending(true)
      try {
        await window.api.sandbox.setYoloMode(nextYoloMode)
        yoloModeLoadRequestRef.current += 1
        setYoloMode(nextYoloMode)
        setYoloModeLoadState("loaded")
        toast.success(nextYoloMode ? "YOLO 模式已开启" : "YOLO 模式已关闭，审批已恢复")
        return true
      } catch (error) {
        console.error("[YoloMode] Failed to update:", error)
        toast.error("YOLO 模式切换失败，请稍后重试")
        fetchYoloMode()
        return false
      } finally {
        setYoloModePending(false)
      }
    },
    [fetchYoloMode, yoloModeLoaded, yoloModePending]
  )

  const handleToggleYoloMode = useCallback(
    (closePopover: () => void): void => {
      if (!yoloModeLoaded || yoloModePending) return
      if (yoloMode) {
        void handleSetYoloMode(false)
        return
      }
      closePopover()
      setYoloEnableConfirmOpen(true)
    },
    [handleSetYoloMode, yoloMode, yoloModeLoaded, yoloModePending]
  )

  const handleConfirmEnableYoloMode = useCallback(async (): Promise<void> => {
    const updated = await handleSetYoloMode(true)
    if (updated) setYoloEnableConfirmOpen(false)
  }, [handleSetYoloMode])

  return {
    yoloMode,
    yoloModeLoaded,
    yoloModeLoadFailed,
    yoloModeLoadState,
    yoloModePending,
    yoloEnableConfirmOpen,
    setYoloEnableConfirmOpen,
    fetchYoloMode,
    handleToggleYoloMode,
    handleConfirmEnableYoloMode
  }
}
