import { splitPageLimit, type CanvasBoardSelection, type CanvasSplitOptions } from "../../../../shared/design-canvas-split"
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react"
import type { CanvasDomImportStage, DesignCanvasCreationOptions } from "../../../../shared/design-canvas"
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
import { beginDesignCreation } from "./use-design-workspace-controller"
import { getDesignSessionClient } from "./session-client"

export type DesignBrowserImportOrigin =
  | ({ kind: "creation"; designSystemId: string | null; workspaceParentPath?: string } & DesignCanvasCreationOptions)
  | ({ kind: "html"; sessionId: string; designSystemId: string | null } & DesignCanvasCreationOptions)
  | { kind: "canvas"; sessionId: string }

export interface DesignBrowserImportStrategies {
  resolveWorkspace: () => Promise<string | null>
  importHtml: (options: {
    document: BrowserConfirmationDocument
    workspace: string | null
    origin: Exclude<DesignBrowserImportOrigin, { kind: "canvas" }>
    purpose: "edit" | "reference"
    allowRestrictedPage: boolean
    isCurrent: () => boolean
    onProgress: (message: string) => void
    setCancel: (cancel: () => Promise<void>) => void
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
  split?: CanvasSplitOptions
  pages: ReadyStage[]
  committing?: boolean
  cancelling?: boolean
  recordingCleanup?: Promise<unknown>
  attempt?: { id: string; cancel?: () => Promise<void>; stage?: ReadyStage } & CanvasDomInsertAttempt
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
  isCurrent: () => boolean, attempt: CanvasDomInsertAttempt, selections?: CanvasBoardSelection[]
) {
  const client = getDesignSessionClient()
  const api = window.api.design.canvas
  await client.flushCanvas()
  if (!isCurrent()) throw new Error("画布会话已切换")
  const attachment = client.getCanvasAttachment(sessionId)
  if (!attachment) throw new Error("当前画布视图不可用")
  const request = {
    ...attachment, jobId, commandId: jobId, mode: "insert" as const, selections,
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
  void attempt?.cancel?.().catch(console.error)
}

function clearRecording(flow: Flow) {
  if (flow.target.recording || (flow.split && flow.split.mode !== "auto"))
    flow.recordingCleanup = controlBrowserImportRecording("clear").catch(() => undefined)
}

export function useDesignBrowserImport({
  epoch, sessionId, workspacePath, isDraft, showToast
}: {
  epoch: RefObject<number>
  sessionId: string | null
  workspacePath: string | null
  isDraft: boolean
  showToast: (message: string) => void
}) {
  const active = useRef<Flow | null>(null)
  const mounted = useRef(false)
  const scope = useRef({ sessionId, workspacePath, isDraft })
  const [busy, setBusy] = useState(false)
  const inScope = useCallback((flow: Flow) => {
    const current = scope.current
    return mounted.current && epoch.current === flow.epoch &&
      (!flow.workspace || current.workspacePath === flow.workspaceAtStart || current.workspacePath === flow.workspace) &&
      current.isDraft === (flow.origin.kind === "creation") &&
      (flow.origin.kind === "creation" || current.sessionId === flow.origin.sessionId)
  }, [epoch])

  const cancel = useCallback(({ closeDrawer = true }: { closeDrawer?: boolean } = {}) => {
    const flow = active.current
    if (!flow) return
    active.current = null
    for (const page of flow.pages) void window.api.design.canvas.cancelDomImport({ jobId: page.jobId }).catch(() => undefined)
    releaseAttempt(flow)
    clearRecording(flow)
    if (mounted.current) setBusy(false)
    if (getBrowserPageConfirmation()?.id !== flow.id) return
    clearBrowserPageConfirmation(flow.id)
    if (closeDrawer) closeResourcePanelOverlay("browser")
  }, [])

  useLayoutEffect(() => {
    scope.current = { sessionId, workspacePath, isDraft }
    if (active.current && !inScope(active.current)) cancel()
  }, [sessionId, workspacePath, isDraft, inScope, cancel])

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
      origin, targets, pages: [], target: targets.find(target => target.id === initialTarget) ?? targets[0]
    }
    active.current = flow
    setBusy(true)
    const isCurrent = () => active.current === flow && !flow.cancelling && inScope(flow)
    try {
      const workspace = await strategies.resolveWorkspace()
      if (!isCurrent()) return
      if ((!workspace && origin.kind !== "creation") || getBrowserPageConfirmation()) {
        if (workspace) showToast("请先结束当前的网页操作。")
        cancel({ closeDrawer: false })
        return
      }
      flow.workspace = workspace ?? undefined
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
        if (!flow.committing && previous && !sameBrowserDocument(previous, document)) {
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
        if (flow.split && flow.pages.length >= splitPageLimit) {
          updateReady("已达到单次采集上限，请先导入或移除部分页面。")
          return
        }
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
        let release: (() => void) | undefined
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
          attempt.cancel = () => api.cancelDomImport({ jobId: attempt.id })
          if (!attempt.stage) {
            const unsubscribe = api.onDomImportProgress(event => {
              if (event.jobId === attempt.id) onProgress(event.message)
            })
            const cancelJob = attempt.cancel
            attempt.cancel = async () => { unsubscribe(); await cancelJob?.() }
            try {
              const stage = await api.stageDomImport({ requestId: attempt.id,
                workspaceParentPath: origin.kind === "creation" ? workspace ?? undefined : undefined,
                targetSessionId: origin.kind === "canvas" ? origin.sessionId : undefined,
                expectedWorkspaceRevision: origin.kind === "canvas" ? getDesignSessionClient().get(origin.sessionId)?.workspaceRevision : undefined,
                split: flow.split,
                source: { type: "current-browser", allowRestrictedPage, documentGeneration: document.generation }
              })
              if (!matches()) return
              if (stage.status !== "ready") {
                releaseAttempt(flow)
                updateReady(stage.status === "needs_user_action" ? stage.error : undefined,
                  stage.status === "needs_user_action" ? document : undefined)
                return
              }
              if (flow.split) {
                if (!stage.boards?.length) throw new Error("未获取到拆稿画板，请重新采集")
                flow.pages = [...flow.pages, stage]
                flow.attempt = undefined
                clearRecording(flow)
                updateBrowserPageConfirmation(flow.id, {
                  splitPages: flow.pages, reviewing: true, phase: "ready", message: "", restricted: undefined
                })
                return
              }
              attempt.stage = stage
            } finally { unsubscribe() }
          }
          updateBrowserPageConfirmation(flow.id, { canvasImport: attempt.stage })
          onProgress(selected.busyLabel)
          release = beginDesignCreation()
          if (!release) throw new Error("请等待当前创建完成")
          const result = origin.kind === "canvas"
            ? await insertImportedDom(attempt.id, origin.sessionId, workspace!, matches, attempt)
            : await api.commitDomImport({ jobId: attempt.id, commandId: attempt.id, mode: "new",
                designSystemId: origin.designSystemId, preferredModelId: origin.preferredModelId,
                groupId: origin.groupId, initialSettings: origin.initialSettings })
          if (result.status === "created") getDesignSessionClient().ingest(result.session)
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
        } finally { release?.() }
      }
      const commitBoards = async (selections: CanvasBoardSelection[]) => {
        if (!isCurrent() || flow.committing || !selections.length || !flow.split ||
            getBrowserPageConfirmation()?.phase !== "ready") return
        const jobId = selections[0].jobId
        const release = beginDesignCreation()
        if (!release) return
        flow.committing = true
        updateBrowserPageConfirmation(flow.id, { phase: "capturing", message: "正在保存所选画板…", error: undefined })
        try {
          const result = origin.kind === "canvas"
            ? await insertImportedDom(jobId, origin.sessionId, workspace!, isCurrent, {}, selections)
            : await window.api.design.canvas.commitDomImport({ jobId, commandId: jobId, mode: "new", selections,
                designSystemId: origin.designSystemId, preferredModelId: origin.preferredModelId,
                groupId: origin.groupId, initialSettings: origin.initialSettings })
          if (result.status === "created") {
            getDesignSessionClient().ingest(result.session)
            for (const session of result.additionalSessions ?? []) getDesignSessionClient().ingest(session)
          }
          if (!isCurrent()) return
          if (result.status === "busy" || result.status === "conflict")
            throw new Error(result.status === "busy" ? "请先完成画布中的编辑，再重试。" : "画布已更新，请重试插入。")
          const count = selections.reduce((sum, page) => sum + page.ids.length, 0)
          flow.pages = flow.pages.filter(page => !selections.some(item => item.jobId === page.jobId))
          cancel()
          const extra = result.additionalSessions ?? []
          const detail = origin.kind === "canvas" && result.status === "created"
            ? "，当前画布容量不足，已另存为 " + (1 + extra.length) + " 份新画布"
            : extra.length ? "，分为 " + (1 + extra.length) + " 份画布，可从左侧设计列表打开" : ""
          showToast("已导入 " + count + " 个可编辑画板" + detail)
          if (result.status === "created") await strategies.onCreated(result.session, () => inScope(flow))
        } catch (error) {
          if (isCurrent()) updateReady(formatBrowserPageConfirmationError(error, "拆稿导入失败，请重试"))
        } finally { flow.committing = false; release() }
      }
      setBrowserPageConfirmation({
        id: flow.id, title: origin.kind === "canvas" ? "在内置浏览器中确认网页" : "选择当前网页的用途",
        phase: "ready", message: "", targets: flow.targets, selectedTarget: flow.target.id,
        onDocumentChange: changeDocument, onConfirm: (document, allow) => void confirm(document, allow),
        onCancel: cancel,
        onChangeSplit: split => {
          if (!isCurrent() || getBrowserPageConfirmation()?.phase !== "ready") return
          if (flow.pages.length && !split) return
          releaseAttempt(flow)
          if (flow.split && (!split || split.mode === "auto")) clearRecording(flow)
          flow.split = split
          updateBrowserPageConfirmation(flow.id, { split, message: "", error: undefined, restricted: undefined,
            confirmLabel: undefined, canvasImport: undefined })
        },
        onCommitBoards: selections => void commitBoards(selections),
        onReview: reviewing => {
          if (isCurrent() && !flow.committing) updateBrowserPageConfirmation(flow.id, { reviewing, error: undefined })
        },
        onRemovePage: jobId => {
          if (!isCurrent() || flow.committing || !flow.pages.some(page => page.jobId === jobId)) return
          flow.pages = flow.pages.filter(page => page.jobId !== jobId)
          void window.api.design.canvas.cancelDomImport({ jobId }).catch(() => undefined)
          updateBrowserPageConfirmation(flow.id, { splitPages: flow.pages, reviewing: Boolean(flow.pages.length), error: undefined })
        },
        onSelectTarget: (target: BrowserImportTarget) => {
          if (!isCurrent() || getBrowserPageConfirmation()?.phase !== "ready" || target === flow.target.id) return
          const next = flow.targets.find(item => item.id === target)
          if (!next || flow.pages.length) return
          releaseAttempt(flow)
          clearRecording(flow)
          flow.split = undefined
          flow.target = next
          updateBrowserPageConfirmation(flow.id, {
            selectedTarget: target, split: undefined, message: "", error: undefined, restricted: undefined, confirmLabel: undefined,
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

  const cancelAndWait = async () => {
    const flow = active.current
    if (!flow) return
    // A capture may resolve while the cancellation IPC is in flight. Never
    // let that result progress to the creation step after the user chose Leave.
    flow.cancelling = true
    try {
      await Promise.all([
        ...flow.pages.map(page => window.api.design.canvas.cancelDomImport({ jobId: page.jobId })),
        flow.attempt?.cancel?.()
      ])
    } catch (error) {
      flow.cancelling = false
      if (active.current === flow) updateBrowserPageConfirmation(flow.id, { phase: "ready", error: String(error) })
      throw error
    }
    if (active.current !== flow) return
    flow.pages = []
    flow.attempt = undefined
    cancel()
    await flow.recordingCleanup
  }

  return { open, cancel, busy, active: () => !!active.current, cancelAndWait }
}
