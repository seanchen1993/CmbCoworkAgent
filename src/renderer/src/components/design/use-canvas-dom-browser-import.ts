import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react"
import type { CanvasDomImportStage } from "../../../../shared/design-canvas"
import type { DesignSessionSnapshot } from "../../../../shared/managed-design-session"
import {
  clearBrowserPageConfirmation,
  formatBrowserPageConfirmationError,
  getBrowserPageConfirmation,
  setBrowserPageConfirmation,
  subscribeBrowserPageConfirmation,
  updateBrowserPageConfirmation
} from "@/lib/browser-page-confirmation"
import { closeResourcePanelOverlay, openResourcePanelOverlay } from "@/lib/resource-panel-overlay-events"
import { getDesignSessionClient } from "./session-client"

type Destination =
  | { mode: "new"; designSystemId: string | null }
  | { mode: "insert"; sessionId: string; revision: number }

interface ImportDestination {
  destination: Destination
  workspacePath: string
  originWorkspacePath: string | null
  originEpoch: number
}

type ReadyStage = Extract<CanvasDomImportStage, { status: "ready" }>
interface CaptureAttempt {
  jobId: string
  stage?: ReadyStage
  revision: number
  retriedConflict: boolean
  stopProgress?: () => void
}

interface BrowserImport {
  id: string
  target: ImportDestination
  url: string
  attempt?: CaptureAttempt
}

const confirmMessage = "请在下方打开目标网页，完成登录并确认页面后导入。"

export function isCanvasImportUrl(url: string): boolean {
  if (!url.trim()) return true
  try {
    const parsed = new URL(url.trim())
    return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

function releaseAttempt(flow: BrowserImport): void {
  const attempt = flow.attempt
  flow.attempt = undefined
  attempt?.stopProgress?.()
  if (attempt)
    void window.api.design.canvas.cancelDomImport({ jobId: attempt.jobId }).catch(() => undefined)
}

export function useCanvasDomBrowserImport({
  epoch,
  sessionId,
  workspacePath,
  creationPageOpen,
  showToast
}: {
  epoch: RefObject<number>
  sessionId: string | null
  workspacePath: string | null
  creationPageOpen: boolean
  showToast: (message: string) => void
}) {
  const active = useRef<BrowserImport | null>(null)
  const mounted = useRef(false)
  const scope = useRef({ workspacePath, creationPageOpen })
  const [dialog, setDialog] = useState<(ImportDestination & { url: string }) | null>(null)
  const [browserActive, setBrowserActive] = useState(false)

  const isCurrentDestination = useCallback((target: ImportDestination) =>
    mounted.current && epoch.current === target.originEpoch &&
    scope.current.workspacePath === target.originWorkspacePath &&
    scope.current.creationPageOpen === (target.destination.mode === "new") &&
    (target.destination.mode !== "insert" ||
      getDesignSessionClient().get(target.destination.sessionId)?.workspacePath === target.workspacePath),
  [epoch])

  const dispose = useCallback((closeDrawer: boolean) => {
    const flow = active.current
    if (!flow) return
    active.current = null
    releaseAttempt(flow)
    if (getBrowserPageConfirmation()?.id !== flow.id) return
    clearBrowserPageConfirmation(flow.id)
    if (closeDrawer) closeResourcePanelOverlay("browser")
  }, [])

  const cancel = useCallback(({ closeDrawer = true }: { closeDrawer?: boolean } = {}) => {
    dispose(closeDrawer)
    setDialog(null)
    setBrowserActive(false)
  }, [dispose])

  useLayoutEffect(() => {
    scope.current = { workspacePath, creationPageOpen }
    const target = active.current?.target ?? dialog
    if (!target || isCurrentDestination(target)) return
    dispose(true)
    queueMicrotask(() => {
      if (!mounted.current || active.current) return
      setBrowserActive(false)
      setDialog(current => current === dialog ? null : current)
    })
  }, [creationPageOpen, dialog, dispose, isCurrentDestination, sessionId, workspacePath])

  useLayoutEffect(() => {
    mounted.current = true
    const unsubscribe = subscribeBrowserPageConfirmation(() => {
      const flow = active.current
      if (flow && getBrowserPageConfirmation()?.id !== flow.id) cancel({ closeDrawer: false })
    })
    return () => {
      mounted.current = false
      unsubscribe()
      dispose(true)
    }
  }, [cancel, dispose])

  function showDialog(destination: Destination, path: string, originEpoch: number) {
    if (!active.current && epoch.current === originEpoch)
      setDialog({
        destination, workspacePath: path, originEpoch, url: "",
        originWorkspacePath: destination.mode === "new" ? path : scope.current.workspacePath
      })
  }

  function openBrowser(
    rawUrl: string,
    onCreated: (snapshot: DesignSessionSnapshot, isCurrent: () => boolean) => Promise<void>
  ) {
    if (!dialog || !isCurrentDestination(dialog) || !isCanvasImportUrl(rawUrl)) return
    const previous = getBrowserPageConfirmation()
    if (previous && (previous.id !== active.current?.id || previous.phase !== "editing")) {
      showToast("请先结束当前的网页操作。")
      return
    }
    dispose(false)
    const flow: BrowserImport = { id: crypto.randomUUID(), target: dialog, url: rawUrl.trim() }
    active.current = flow
    setBrowserActive(true)
    setDialog(null)

    const { destination, workspacePath } = flow.target
    const confirmLabel = destination.mode === "insert" ? "确认页面并插入画板" : "确认页面并创建画布"
    const current = () => {
      if (active.current !== flow) return false
      if (isCurrentDestination(flow.target) && getBrowserPageConfirmation()?.id === flow.id)
        return true
      cancel()
      return false
    }
    const ready = (error?: string, retryCommit = false, message = confirmMessage) => {
      if (!current()) return
      updateBrowserPageConfirmation(flow.id, {
        phase: "ready", message, error, confirmLabel: retryCommit ? "重试导入" : confirmLabel
      })
    }

    const confirm = async () => {
      if (!current() || getBrowserPageConfirmation()?.phase !== "ready") return
      const api = window.api.design.canvas
      const client = getDesignSessionClient()
      const attempt: CaptureAttempt = flow.attempt ?? {
        jobId: crypto.randomUUID(),
        revision: destination.mode === "insert"
          ? client.get(destination.sessionId)?.state.canvas?.revision ?? destination.revision
          : 0,
        retriedConflict: false
      }
      flow.attempt = attempt
      updateBrowserPageConfirmation(flow.id, {
        phase: "capturing", error: undefined,
        message: attempt.stage ? "正在导入画布…" : "正在抓取当前网页…"
      })
      try {
        if (!attempt.stage) {
          attempt.stopProgress = api.onDomImportProgress(({ jobId, message }) => {
            if (current() && flow.attempt === attempt && jobId === attempt.jobId &&
                getBrowserPageConfirmation()?.phase === "capturing")
              updateBrowserPageConfirmation(flow.id, { message })
          })
          const stage = await api.stageDomImport({
            requestId: attempt.jobId, source: { type: "current-browser" }, workspacePath
          })
          if (!current()) return
          attempt.stopProgress?.()
          attempt.stopProgress = undefined
          if (stage.status !== "ready") {
            releaseAttempt(flow)
            ready(stage.status === "cancelled" ? undefined : "未能获取当前网页，请重试。")
            return
          }
          attempt.stage = stage
          updateBrowserPageConfirmation(flow.id, { message: "正在导入画布…" })
        }

        const commit = () => {
          const command = { jobId: attempt.jobId, commandId: attempt.jobId }
          if (destination.mode === "new") return api.commitDomImport({ ...command, ...destination })
          const attachment = client.getCanvasAttachment(destination.sessionId)
          if (!attachment) throw new Error("当前画布视图不可用")
          return api.commitDomImport({
            ...command, ...attachment, mode: "insert", baseRevision: attempt.revision,
            expectedWorkspacePath: workspacePath
          })
        }
        let result = await commit()
        if (!current()) return
        if (result.status === "conflict" && !attempt.retriedConflict) {
          attempt.retriedConflict = true
          attempt.revision = result.revision
          result = await commit()
          if (!current()) return
        }
        if (result.status === "busy" || result.status === "conflict") {
          releaseAttempt(flow)
          ready(result.status === "busy"
            ? "画布正在编辑。请返回画布完成编辑，再重新插入。"
            : "画布版本再次更新，请重新确认当前网页后插入。")
          return
        }
        const diagnostics = attempt.stage.diagnostics
        const firstDiagnostic = diagnostics[0]?.message
        const summary = firstDiagnostic && firstDiagnostic.length > 80
          ? firstDiagnostic.slice(0, 80) + "…"
          : firstDiagnostic
        flow.attempt = undefined
        cancel()
        showToast((result.status === "created" ? "已创建画布" : "已插入画板") +
          (summary ? `（${diagnostics.length} 条导入诊断：${summary}）` : ""))
        if (result.status === "created")
          await onCreated(result.session, () => isCurrentDestination(flow.target))
      } catch (error) {
        if (!current()) return
        const message = formatBrowserPageConfirmationError(error, "导入网页失败，请重试。")
        const canRetryCommit = Boolean(attempt.stage) && message !== "画布导入任务已过期"
        if (!canRetryCommit) releaseAttempt(flow)
        ready(message, canRetryCommit, canRetryCommit ? "可重试提交已抓取的页面。" : confirmMessage)
      }
    }

    setBrowserPageConfirmation({
      id: flow.id,
      title: "在内置浏览器中确认网页",
      confirmLabel,
      busyLabel: "正在导入…",
      cancelLabel: "取消导入",
      allowInteractionRecording: false,
      phase: flow.url ? "opening" : "ready",
      message: flow.url ? "正在打开链接…" : confirmMessage,
      onConfirm: () => void confirm(),
      onCancel: cancel,
      onEditUrl: () => {
        if (!current() || getBrowserPageConfirmation()?.phase !== "ready") return
        releaseAttempt(flow)
        updateBrowserPageConfirmation(flow.id, { phase: "editing" })
        setDialog({ ...flow.target, url: flow.url })
      }
    })
    openResourcePanelOverlay("browser")
    if (flow.url) {
      void window.api.design.openImportBrowser(flow.url).then(
        (result) => ready(result.success ? undefined : formatBrowserPageConfirmationError(result.error, "打开内置浏览器失败")),
        (error) => ready(formatBrowserPageConfirmationError(error, "打开内置浏览器失败"))
      )
    }
  }

  return { dialog, browserActive, showDialog, openBrowser, cancel, isCurrentDestination }
}
