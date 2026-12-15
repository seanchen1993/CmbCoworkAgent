import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import type { DesignInteractionRecordingStatus } from "../../../../shared/design-url-import"
import {
  controlBrowserImportRecording,
  describeCanvasImport,
  formatBrowserPageConfirmationError,
  getBrowserPageConfirmation,
  sameBrowserDocument,
  subscribeBrowserPageConfirmation
} from "@/lib/browser-page-confirmation"

/** This bar participates in layout so the native viewport starts below its controls. */
export function BrowserPageConfirmationBar({ loading, url, documentGeneration }: {
  loading: boolean
  url: string
  documentGeneration?: number
}) {
  const confirmation = useSyncExternalStore(subscribeBrowserPageConfirmation, getBrowserPageConfirmation)
  const [recording, setRecording] = useState<DesignInteractionRecordingStatus>({ recording: false, count: 0 })
  const [recordingBusy, setRecordingBusy] = useState(false)
  const recordingEpoch = useRef(0)
  const id = confirmation?.id
  const target = confirmation?.targets?.find(item => item.id === confirmation.selectedTarget)
  const document = { url, generation: documentGeneration }
  const onDocumentChange = confirmation?.onDocumentChange
  useEffect(() => {
    onDocumentChange?.({ url, generation: documentGeneration })
  }, [onDocumentChange, url, documentGeneration])
  useLayoutEffect(() => {
    recordingEpoch.current++
  }, [id, target, documentGeneration, url])
  useEffect(() => {
    setRecording({ recording: false, count: 0 })
    setRecordingBusy(false)
    if (!id || !target?.recording) return
    let active = true
    let polling = false
    const timer = setInterval(async () => {
      const current = getBrowserPageConfirmation()
      if (polling || current?.id !== id || current.phase !== "ready") return
      polling = true
      try {
        const status = await controlBrowserImportRecording("status")
        if (active) setRecording(status)
      } catch {
        // Navigation can destroy the document during a status probe.
      } finally {
        polling = false
      }
    }, 750)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [id, target, documentGeneration, url])

  if (!confirmation) return null
  const capturing = confirmation.phase === "capturing"
  const disabled = confirmation.phase !== "ready" || loading || !/^https?:\/\//i.test(url)
  const actionDisabled = disabled || Boolean(target?.recording && recordingBusy)
  const confirmLabel = confirmation.confirmLabel ?? target?.confirmLabel ?? "确认页面并还原"
  const canvasDetails = confirmation.canvasImport && describeCanvasImport(confirmation.canvasImport)
  return (
    <section aria-label={confirmation.title || confirmLabel}
      className="shrink-0 border-b border-border bg-background-elevated px-3 py-3 text-xs">
      <p className="font-medium text-foreground">{confirmation.title || "确认当前页面"}</p>
      {(confirmation.targets?.length ?? 0) > 1 && (
        <div role="group" aria-label="导入目标" className="mt-2 inline-flex flex-wrap rounded-md border border-border p-0.5">
          {confirmation.targets?.map(item => (
            <button key={item.id} type="button" aria-pressed={item.id === target?.id}
              disabled={confirmation.phase !== "ready"}
              onClick={() => confirmation.onSelectTarget?.(item.id)}
              className="design-chrome-control">
              {item.label}
            </button>
          ))}
        </div>
      )}
      <p role="status" aria-live="polite" className="mt-1 text-muted-foreground">
        {confirmation.message || target?.hint}
      </p>
      {canvasDetails && <p role="status" className="mt-1 text-muted-foreground">{canvasDetails}</p>}
      {confirmation.error && (
        <p role="alert" className="mt-2 design-chrome-error">{formatBrowserPageConfirmationError(confirmation.error)}</p>
      )}
      {target?.recording && (recording.recording || recording.count > 0 || recording.message) && (
        <p role="status" className="mt-2 text-muted-foreground">
          {recording.recording ? "录制中：依次操作需要保留的控件，每次等待变化完成后再继续。" : ""}
          {`已记录 ${recording.count} 次操作变化。`}
          {recording.message && formatBrowserPageConfirmationError(recording.message)}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {target?.recording && (
          <button type="button" disabled={actionDisabled} aria-pressed={recording.recording}
            onClick={async () => {
              const epoch = recordingEpoch.current
              setRecordingBusy(true)
              const stillSelected = () => {
                const current = getBrowserPageConfirmation()
                return recordingEpoch.current === epoch && current?.id === id && current?.selectedTarget === target.id
              }
              try {
                const status = await controlBrowserImportRecording(recording.recording ? "stop" : "start")
                if (stillSelected()) setRecording(status)
              } catch (error) {
                if (stillSelected()) setRecording({ recording: false, count: 0, message: String(error) })
              } finally {
                if (stillSelected()) setRecordingBusy(false)
              }
            }}
            className="design-chrome-control" aria-busy={recordingBusy}>
            {recordingBusy ? "正在准备…" : recording.recording ? "结束录制" : recording.count ? "重新录制" : "录制交互"}
          </button>
        )}
        <button type="button" disabled={actionDisabled} onClick={() => confirmation.onConfirm(document)}
          className="design-chrome-control design-chrome-primary" aria-busy={capturing}>
          {capturing ? confirmation.busyLabel ?? target?.busyLabel ?? "正在导入…" : confirmLabel}
        </button>
        {confirmation.onEditUrl && (
          <button type="button" disabled={confirmation.phase !== "ready"} onClick={confirmation.onEditUrl}
            className="design-chrome-control">修改链接</button>
        )}
        <button type="button" onClick={() => confirmation.onCancel()}
          className="design-chrome-control">
          {capturing ? confirmation.cancelLabel || "取消导入" : "取消"}
        </button>
        {confirmation.restricted && sameBrowserDocument(confirmation.restricted, document) && !capturing && (
          <button type="button" disabled={actionDisabled} onClick={() => confirmation.onConfirm(document, true)}
            className="design-chrome-control underline">仍然导入当前页面</button>
        )}
      </div>
    </section>
  )
}
