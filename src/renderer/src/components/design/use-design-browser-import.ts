import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react"
import type { CanvasDomImportStage } from "../../../../shared/design-canvas"
import type { DesignSessionSnapshot } from "../../../../shared/managed-design-session"
import {
  clearBrowserPageConfirmation,
  controlBrowserImportRecording,
  describeCanvasImport,
  formatBrowserPageConfirmationError,
  getBrowserPageConfirmation,
  sameBrowserDocument,
  setBrowserPageConfirmation,
  subscribeBrowserPageConfirmation,
  updateBrowserPageConfirmation,
  type BrowserConfirmationDocument,
  type BrowserConfirmationTarget,
  type BrowserImportTarget
} from "@/lib/browser-page-confirmation"
import { closeResourcePanelOverlay, openResourcePanelOverlay } from "@/lib/resource-panel-overlay-events"
import { getDesignSessionClient } from "./session-client"

export type DesignBrowserImportOrigin =
  | { kind: "creation"; designSystemId: string | null; preferredModelId?: string }
  | { kind: "html"; sessionId: string; designSystemId: string | null; preferredModelId?: string }
  | { kind: "canvas"; sessionId: string }

export interface DesignBrowserImportStrategies {
  resolveWorkspace: () => Promise<string | null>
  importHtml: (options: {
    document: BrowserConfirmationDocument
    workspace: string
    origin: Exclude<DesignBrowserImportOrigin, { kind: "canvas" }>
    purpose: "edit" | "reference"
    allowRestrictedPage: boolean
    isCurrent: () => boolean
    onProgress: (message: string) => void
    setCancel: (cancel: () => void) => void
  }) => Promise<{ success: boolean; error?: string; restricted?: boolean }>
  onCreated: (snapshot: DesignSessionSnapshot, isCurrent: () => boolean) => Promise<void>
}

type ReadyStage = Extract<CanvasDomImportStage, { status: "ready" }>
export interface CanvasDomInsertAttempt { revision?: number; retriedConflict?: boolean }
interface Flow {
  id: string
  epoch: number
  workspaceAtStart: string | null
  workspace?: string
  origin: DesignBrowserImportOrigin
  targets: readonly BrowserConfirmationTarget[]
  target: BrowserConfirmationTarget
  document?: BrowserConfirmationDocument
  recordingCleanup?: Promise<unknown>
  attempt?: { id: string; cancel?: () => void; stage?: ReadyStage } & CanvasDomInsertAttempt
}

const htmlEdit = {
  id: "edit", label: "还原为 HTML", confirmLabel: "确认页面并还原", busyLabel: "正在还原…",
  hint: "保存为可编辑的 HTML 页面。可以先录制需要保留的交互。", recording: true
} as const
const reference = {
  id: "reference", label: "添加为参考", confirmLabel: "确认并添加参考", busyLabel: "正在添加参考…",
  hint: "确认后将当前网页快照添加到设计的参考附件。"
} as const
const canvas = {
  id: "canvas", label: "导入为可编辑画板", confirmLabel: "确认页面并创建画布", busyLabel: "正在创建画布…",
  hint: "新建画布。文字、图片和矢量可分别选择和编辑。"
} as const
const insert = {
  id: "insert", label: "插入网页画板", confirmLabel: "确认页面并插入画板", busyLabel: "正在插入画板…",
  hint: "将网页作为可编辑画板插入当前画布。需要时请先登录。"
} as const

function targetsFor(origin: DesignBrowserImportOrigin): readonly BrowserConfirmationTarget[] {
  if (origin.kind === "canvas") return [insert]
  return origin.kind === "creation" ? [htmlEdit, canvas, reference] : [
    { ...htmlEdit, label: "基于此页编辑", confirmLabel: "确认页面并编辑" },
    { ...reference, label: "添加为页面参考" },
    canvas
  ]
}

export async function insertImportedDom(jobId: string, sessionId: string, workspace: string,
  isCurrent: () => boolean, attempt: CanvasDomInsertAttempt
) {
  const client = getDesignSessionClient()
  const api = window.api.design.canvas
  await client.flushCanvas()
  if (!isCurrent()) throw new Error("画布会话已切换")
  const attachment = client.getCanvasAttachment(sessionId)
  if (!attachment) throw new Error("当前画布视图不可用")
  const request = {
    ...attachment, jobId, commandId: jobId, mode: "insert" as const,
    expectedWorkspacePath: workspace,
    baseRevision: attempt.revision ?? client.get(sessionId)?.state.canvas?.revision ?? 0
  }
  let result = await api.commitDomImport(request)
  if (result.status === "conflict" && isCurrent() && !attempt.retriedConflict) {
    attempt.revision = result.revision
    attempt.retriedConflict = true
    result = await api.commitDomImport({ ...request, baseRevision: result.revision })
  }
  if (result.status === "conflict" || result.status === "busy") attempt.revision = result.revision
  return result
}

function releaseAttempt(flow: Flow) {
  const attempt = flow.attempt
  flow.attempt = undefined
  attempt?.cancel?.()
}

function clearRecording(flow: Flow) {
  if (flow.target.recording)
    flow.recordingCleanup = controlBrowserImportRecording("clear").catch(() => undefined)
}

export function useDesignBrowserImport({
  epoch, sessionId, workspacePath, creationPageOpen, showToast
}: {
  epoch: RefObject<number>
  sessionId: string | null
  workspacePath: string | null
  creationPageOpen: boolean
  showToast: (message: string) => void
}) {
  const active = useRef<Flow | null>(null)
  const mounted = useRef(false)
  const scope = useRef({ sessionId, workspacePath, creationPageOpen })
  const [busy, setBusy] = useState(false)
  const inScope = useCallback((flow: Flow) => {
    const current = scope.current
    return mounted.current && epoch.current === flow.epoch &&
      (!flow.workspace || current.workspacePath === flow.workspaceAtStart || current.workspacePath === flow.workspace) &&
      current.creationPageOpen === (flow.origin.kind === "creation") &&
      (flow.origin.kind === "creation" || current.sessionId === flow.origin.sessionId)
  }, [epoch])

  const cancel = useCallback(({ closeDrawer = true }: { closeDrawer?: boolean } = {}) => {
    const flow = active.current
    if (!flow) return
    active.current = null
    releaseAttempt(flow)
    clearRecording(flow)
    if (mounted.current) setBusy(false)
    if (getBrowserPageConfirmation()?.id !== flow.id) return
    clearBrowserPageConfirmation(flow.id)
    if (closeDrawer) closeResourcePanelOverlay("browser")
  }, [])

  useLayoutEffect(() => {
    scope.current = { sessionId, workspacePath, creationPageOpen }
    if (active.current && !inScope(active.current)) cancel()
  }, [sessionId, workspacePath, creationPageOpen, inScope, cancel])

  useLayoutEffect(() => {
    mounted.current = true
    const unsubscribe = subscribeBrowserPageConfirmation(() => {
      const flow = active.current
      if (flow?.workspace && getBrowserPageConfirmation()?.id !== flow.id) cancel({ closeDrawer: false })
    })
    return () => {
      mounted.current = false
      unsubscribe()
      cancel()
    }
  }, [cancel])

  async function open(origin: DesignBrowserImportOrigin, strategies: DesignBrowserImportStrategies,
    initialTarget?: BrowserImportTarget) {
    if (active.current || getBrowserPageConfirmation()) {
      showToast("请先结束当前的网页操作。")
      return
    }
    const targets = targetsFor(origin)
    const flow: Flow = {
      id: crypto.randomUUID(), epoch: epoch.current, workspaceAtStart: scope.current.workspacePath,
      origin, targets, target: targets.find(target => target.id === initialTarget) ?? targets[0]
    }
    active.current = flow
    setBusy(true)
    const isCurrent = () => active.current === flow && inScope(flow)
    try {
      const workspace = await strategies.resolveWorkspace()
      if (!isCurrent()) return
      if (!workspace || getBrowserPageConfirmation()) {
        if (workspace) showToast("请先结束当前的网页操作。")
        cancel({ closeDrawer: false })
        return
      }
      flow.workspace = workspace
      const updateReady = (error?: string, restricted?: BrowserConfirmationDocument, retry = false) => {
        updateBrowserPageConfirmation(flow.id, {
          phase: "ready", message: retry ? "可重试提交已抓取的页面。" : "",
          confirmLabel: retry ? "重试导入" : undefined, error, restricted, canvasImport: flow.attempt?.stage
        })
      }
      const changeDocument = (document: BrowserConfirmationDocument) => {
        if (!isCurrent()) return
        const previous = flow.document
        flow.document = document
        if (previous && !sameBrowserDocument(previous, document)) {
          releaseAttempt(flow)
          clearRecording(flow)
          updateReady()
        }
      }
      const confirm = async (document: BrowserConfirmationDocument, allowRestrictedPage = false) => {
        if (!isCurrent() || getBrowserPageConfirmation()?.phase !== "ready") return
        const restricted = getBrowserPageConfirmation()?.restricted
        if (allowRestrictedPage && (!restricted || !sameBrowserDocument(restricted, document))) return
        changeDocument(document)
        const selected = flow.target
        const attempt = flow.attempt ?? { id: crypto.randomUUID() }
        flow.attempt = attempt
        const matches = () => isCurrent() && flow.attempt === attempt
        const phase = { phase: "capturing" as const, message: "正在读取内置浏览器当前页面…",
          error: undefined, restricted: undefined }
        updateBrowserPageConfirmation(flow.id, phase)
        const onProgress = (message: string) => {
          if (matches()) updateBrowserPageConfirmation(flow.id, { message })
        }
        try {
          await flow.recordingCleanup
          if (!matches()) return
          if (selected.id === "edit" || selected.id === "reference") {
            if (origin.kind === "canvas") return
            const result = await strategies.importHtml({
              document, workspace, origin, purpose: selected.id, allowRestrictedPage,
              isCurrent: matches, onProgress, setCancel: callback => { attempt.cancel = callback }
            })
            if (!matches()) return
            if (result.success) { flow.attempt = undefined; cancel(); return }
            releaseAttempt(flow)
            updateReady(result.error, result.restricted ? document : undefined)
            return
          }
          const api = window.api.design.canvas
          attempt.cancel = () => { void api.cancelDomImport({ jobId: attempt.id }).catch(() => undefined) }
          if (!attempt.stage) {
            const unsubscribe = api.onDomImportProgress(event => {
              if (event.jobId === attempt.id) onProgress(event.message)
            })
            const cancelJob = attempt.cancel
            attempt.cancel = () => { unsubscribe(); cancelJob?.() }
            try {
              const stage = await api.stageDomImport({ requestId: attempt.id, workspacePath: workspace,
                source: { type: "current-browser", allowRestrictedPage, documentGeneration: document.generation }
              })
              if (!matches()) return
              if (stage.status !== "ready") {
                releaseAttempt(flow)
                updateReady(stage.status === "needs_user_action" ? stage.error : undefined,
                  stage.status === "needs_user_action" ? document : undefined)
                return
              }
              attempt.stage = stage
            } finally { unsubscribe() }
          }
          updateBrowserPageConfirmation(flow.id, { canvasImport: attempt.stage })
          onProgress(selected.busyLabel)
          const result = origin.kind === "canvas"
            ? await insertImportedDom(attempt.id, origin.sessionId, workspace, matches, attempt)
            : await api.commitDomImport({ jobId: attempt.id, commandId: attempt.id, mode: "new",
                designSystemId: origin.designSystemId, preferredModelId: origin.preferredModelId })
          if (!matches()) return
          if (result.status === "busy" || result.status === "conflict") {
            updateReady(result.status === "busy" ? "请先完成画布中的编辑，再重试。" : "画布已更新，请重试插入。",
              undefined, true)
            return
          }
          flow.attempt = undefined
          cancel()
          const details = describeCanvasImport(attempt.stage)
          showToast((result.status === "created" ? "已创建画布" : "已插入画板") +
            (details ? ` · ${details}` : ""))
          if (result.status === "created") await strategies.onCreated(result.session, () => inScope(flow))
        } catch (error) {
          if (!matches()) return
          const message = formatBrowserPageConfirmationError(error, "导入网页失败，请重试")
          const retry = Boolean(attempt.stage) && message !== "画布导入任务已过期"
          if (!retry) releaseAttempt(flow)
          updateReady(message, undefined, retry)
        }
      }
      setBrowserPageConfirmation({
        id: flow.id, title: origin.kind === "canvas" ? "在内置浏览器中确认网页" : "选择当前网页的用途",
        phase: "ready", message: "", targets: flow.targets, selectedTarget: flow.target.id,
        onDocumentChange: changeDocument, onConfirm: (document, allow) => void confirm(document, allow),
        onCancel: cancel,
        onSelectTarget: (target: BrowserImportTarget) => {
          if (!isCurrent() || getBrowserPageConfirmation()?.phase !== "ready" || target === flow.target.id) return
          const next = flow.targets.find(item => item.id === target)
          if (!next) return
          releaseAttempt(flow)
          clearRecording(flow)
          flow.target = next
          updateBrowserPageConfirmation(flow.id, {
            selectedTarget: target, message: "", error: undefined, restricted: undefined, confirmLabel: undefined,
            canvasImport: undefined
          })
        }
      })
      openResourcePanelOverlay("browser")
    } catch (error) {
      if (isCurrent()) {
        cancel()
        showToast(formatBrowserPageConfirmationError(error, "打开内置浏览器失败"))
      }
    }
  }

  return { open, cancel, busy }
}
