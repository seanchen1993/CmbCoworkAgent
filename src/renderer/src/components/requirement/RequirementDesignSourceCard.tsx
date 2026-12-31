import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import {
  REQUIREMENT_DESIGN_REVIEW_CHANNEL,
  type RequirementDesignReviewResult
} from "../../../../shared/requirement-design-review"
import type {
  DesignRequirementPagePreviewResult,
  DesignRequirementPageSummary,
  RefreshRequirementDesignSourceRequest,
  RequirementDesignPageRecord,
  RequirementDesignSourceStatusResult
} from "../../../../shared/requirement-design-source"
import type { RequirementPrdManifest, RequirementRecord } from "./requirement-data"
import { designSourceStateLabel } from "./requirement-design-source-ui"

type ReviewView = "live" | "snapshot" | "changes"
type Replacement = NonNullable<RefreshRequirementDesignSourceRequest["replacements"]>[number]

type PagePreviewProps = {
  reqId: string
  page: RequirementDesignPageRecord
  view: ReviewView
  fallback?: boolean
  onOpenDesign?: () => void
}

export function RequirementDesignPagePreview(props: PagePreviewProps): React.JSX.Element {
  const key = JSON.stringify([props.reqId, props.page.pageKey, props.view, props.fallback])
  return <DesignPagePreviewContent key={key} {...props} />
}

function DesignPagePreviewContent({
  reqId,
  page,
  view,
  fallback = false,
  onOpenDesign
}: PagePreviewProps): React.JSX.Element {
  const [loadedPreview, setLoadedPreview] = useState<{
    result: DesignRequirementPagePreviewResult
    revision: "live" | "snapshot"
  }>()
  const [review, setReview] = useState<RequirementDesignReviewResult>()
  const preview = loadedPreview?.result
  useEffect(() => {
    let cancelled = false
    const tokens = new Set<string>()
    const readReview = async (kind: "changes" | "canvas-snapshot") => {
      const result = (await window.electron.ipcRenderer.invoke(REQUIREMENT_DESIGN_REVIEW_CHANNEL, {
        reqId,
        pageKey: page.pageKey,
        view: kind
      })) as RequirementDesignReviewResult
      if (!cancelled) setReview(result)
    }
    const readPreview = async (
      revision: "live" | "snapshot"
    ): Promise<DesignRequirementPagePreviewResult> => {
      const result = await window.api.design.readRequirementDesignPage({
        mode: "preview",
        reqId,
        pageKey: page.pageKey,
        revision
      })
      if (result.success && "ticket" in result) {
        if (cancelled)
          void window.api.design.releasePreviewUrl(result.ticket.token).catch(() => undefined)
        else tokens.add(result.ticket.token)
      }
      if (result.success && !("kind" in result))
        return { success: false, code: "UNAVAILABLE", error: "设计预览不可用" }
      return result
    }
    void (async () => {
      if (view === "changes") return readReview("changes")
      let revision = view
      let result = await readPreview(revision)
      if (!result.success && view === "live" && fallback && !cancelled) {
        revision = "snapshot"
        result = await readPreview(revision)
      }
      if (cancelled) return
      setLoadedPreview({ result, revision })
      if (result.success && result.kind === "canvas-archive") await readReview("canvas-snapshot")
    })().catch((error) => {
      if (!cancelled) setReview({ success: false, error: String(error) })
    })
    return () => {
      cancelled = true
      for (const token of tokens)
        void window.api.design.releasePreviewUrl(token).catch(() => undefined)
    }
  }, [fallback, page.pageKey, reqId, view])

  if (review?.success && "image" in review) {
    return <CanvasSnapshotImage title={page.title} image={review.image} />
  }
  if (review) {
    return review.success ? (
      <div className="h-full overflow-auto p-3 text-xs">
        {preview?.success && preview.kind === "canvas-archive" && (
          <p className="mb-2">已同步画布快照 · {page.title}</p>
        )}
        <pre className="whitespace-pre-wrap break-all">{review.content}</pre>
        {review.truncated && <p className="mt-2 text-muted-foreground">当前预览已截断。</p>}
      </div>
    ) : (
      <p role="alert" className="p-3 text-sm text-destructive">
        {review.error}
      </p>
    )
  }
  if (preview?.success && preview.kind === "html") {
    return (
      <div className="flex h-full flex-col">
        {loadedPreview?.revision === "snapshot" && (
          <p className="border-b px-3 py-2 text-xs text-muted-foreground">正在预览已同步快照</p>
        )}
        <iframe
          title={page.title}
          src={preview.ticket.url}
          sandbox="allow-scripts allow-same-origin"
          className="min-h-0 flex-1 border-0 bg-white"
        />
      </div>
    )
  }
  if (preview?.success && preview.kind === "canvas") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-sm">
        <p>画布页面 · {page.title}</p>
        {onOpenDesign && (
          <Button size="sm" onClick={onOpenDesign}>
            前往设计模式
          </Button>
        )}
      </div>
    )
  }
  if (preview && !preview.success)
    return (
      <p role="alert" className="p-3 text-sm text-destructive">
        {preview.error}
      </p>
    )
  return (
    <p role="status" className="p-3 text-sm text-muted-foreground">
      正在读取设计来源…
    </p>
  )
}

function CanvasSnapshotImage({
  title,
  image
}: {
  title: string
  image: Uint8Array
}): React.JSX.Element {
  const attachImage = useCallback(
    (element: HTMLImageElement | null) => {
      if (!element) return
      const url = URL.createObjectURL(new Blob([new Uint8Array(image)], { type: "image/png" }))
      element.src = url
      return () => URL.revokeObjectURL(url)
    },
    [image]
  )
  return (
    <figure className="flex h-full flex-col items-center overflow-auto p-3">
      <figcaption className="mb-2 text-xs text-muted-foreground">
        已同步画布快照 · {title}
      </figcaption>
      <img ref={attachImage} className="max-w-full object-contain" alt={title} />
    </figure>
  )
}

export function RequirementDesignSourceCard({
  requirement,
  manifest,
  status,
  refreshing,
  onLoad,
  onRefresh,
  onOpenWorkspaceFile,
  onOpenDesign
}: {
  requirement: RequirementRecord
  manifest: RequirementPrdManifest | null
  status: RequirementDesignSourceStatusResult | null
  refreshing: boolean
  onLoad: () => Promise<void>
  onRefresh: (replacements?: Replacement[]) => Promise<void>
  onOpenWorkspaceFile: (path: string) => void
  onOpenDesign: (page: RequirementDesignPageRecord) => void
}): React.JSX.Element | null {
  const [review, setReview] = useState<{ page: RequirementDesignPageRecord; view: ReviewView }>()
  const [replacing, setReplacing] = useState<RequirementDesignPageRecord>()
  const [replacements, setReplacements] = useState<Replacement[]>([])
  if (!requirement.designSource) return null
  const checkedPages = status?.success ? status.pages : []
  const pending = status?.success
    ? status.pendingGeneration
    : requirement.designSource.pendingGeneration
  const pages = requirement.designSource.pages
  const acceptedManifest = manifest ?? requirement.prdManifest
  const unavailable = checkedPages.filter(
    (page) => !["ready", "moved", "unchanged"].includes(page.state)
  )
  const canRefresh =
    status?.success &&
    pending?.state !== "running" &&
    unavailable.every((page) =>
      replacements.some((replacement) => page.pageKey === replacement.pageKey)
    ) &&
    checkedPages.length > 0

  return (
    <section
      aria-label="设计来源"
      className="space-y-3 rounded-xl border border-border/80 bg-background-elevated p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">设计来源</h3>
        <div className="flex flex-wrap gap-1">
          <Button variant="ghost" size="sm" onClick={() => void onLoad()}>
            检查来源
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onOpenWorkspaceFile("/source/design/context.md")}
          >
            查看生成说明
          </Button>
        </div>
      </div>
      {!status && <p className="text-xs text-muted-foreground">正在检查设计来源…</p>}
      {status && !status.success && (
        <p role="alert" className="text-xs text-destructive">
          {status.error}
        </p>
      )}
      {checkedPages.some((page) => page.freshness === "changed") && (
        <p className="text-xs text-primary">设计已更新，可重新生成需求</p>
      )}
      {checkedPages.length > 0 && checkedPages.every((page) => page.state === "unchanged") && (
        <p className="text-xs text-muted-foreground">
          当前设计无净变更，已同步的需求和快照仍可查阅。
        </p>
      )}
      {pending && (
        <p className="text-xs text-muted-foreground">
          {pending.state === "running"
            ? "正在生成需求"
            : pending.state === "ready_to_sync"
              ? "本轮需求待同步"
              : "本轮生成材料已准备"}
        </p>
      )}
      <ul className="space-y-2">
        {pages.map((page) => {
          const current = checkedPages.find((item) => item.pageKey === page.pageKey)
          const state = current?.state
          const needsReplacement =
            state === "missing" || state === "replaced" || state === "origin_ambiguous"
          return (
            <li key={page.pageKey} className="space-y-1 rounded-md border p-2.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <strong>{page.title}</strong>
                <span className="rounded bg-primary/10 px-2 py-0.5 text-primary">
                  {page.generationScope === "full" ? "全部内容" : "仅变更内容"}
                </span>
                {current && (
                  <span className="text-muted-foreground">
                    {designSourceStateLabel[current.state]}
                    {current.changeCount !== undefined && ` · ${current.changeCount} 项变更`}
                  </span>
                )}
              </div>
              {current?.diagnostics?.map((text) => (
                <p key={text} className="text-xs text-muted-foreground">
                  {text}
                </p>
              ))}
              <div className="flex flex-wrap gap-1">
                {page.generationScope === "delta" && current?.changeCount !== undefined && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setReview({ page, view: "changes" })}
                  >
                    查看变更
                  </Button>
                )}
                {(current?.snapshotPreviewAvailable || (!current && page.reviewSnapshot)) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setReview({ page, view: "snapshot" })}
                  >
                    查看快照
                  </Button>
                )}
                {current?.livePreviewAvailable && (
                  <Button variant="ghost" size="sm" onClick={() => onOpenDesign(page)}>
                    打开设计页面
                  </Button>
                )}
                {state === "baseline_missing" && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      void (async () => {
                        try {
                          await window.api.design.sessions.list()
                          const result = await window.api.design.recoverRequirementBaseline({
                            sessionId: page.sessionId
                          })
                          if (!result.success) throw new Error(result.error)
                          await onLoad()
                        } catch (error) {
                          toast.error(error instanceof Error ? error.message : String(error))
                        }
                      })()
                    }
                  >
                    选择原始导入文件
                  </Button>
                )}
                {needsReplacement && (
                  <Button variant="ghost" size="sm" onClick={() => setReplacing(page)}>
                    {replacements.some((item) => item.pageKey === page.pageKey)
                      ? "已选择替换页面"
                      : "选择替换页面"}
                  </Button>
                )}
              </div>
            </li>
          )
        })}
      </ul>
      {!!acceptedManifest.excludedDesignChanges?.length && (
        <details className="text-xs">
          <summary>已排除的设计变更（{acceptedManifest.excludedDesignChanges.length}）</summary>
          <ul className="mt-2 space-y-1">
            {acceptedManifest.excludedDesignChanges.map((change) => (
              <li key={`${change.pageKey}:${change.changeId}`}>
                {pages.find((page) => page.pageKey === change.pageKey)?.title ?? change.pageKey} ·{" "}
                {change.changeId} · {change.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      <Button
        size="sm"
        disabled={refreshing || !canRefresh}
        onClick={() => void onRefresh(replacements)}
      >
        {refreshing ? "正在准备…" : "重新生成需求"}
      </Button>
      {review && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setReview(undefined)
          }}
        >
          <DialogContent className="sm:max-w-4xl">
            <DialogHeader>
              <DialogTitle>
                {review.view === "changes" ? "设计变更" : "已同步快照"} · {review.page.title}
              </DialogTitle>
              <DialogDescription>需求关联的设计页面</DialogDescription>
            </DialogHeader>
            <div className="h-[60vh] overflow-hidden rounded-md border">
              <RequirementDesignPagePreview
                reqId={requirement.id}
                page={review.page}
                view={review.view}
              />
            </div>
          </DialogContent>
        </Dialog>
      )}
      {replacing && (
        <DesignSourceReplacementDialog
          key={replacing.pageKey}
          page={replacing}
          onClose={() => setReplacing(undefined)}
          onConfirm={(replacement) => {
            setReplacements((current) => [
              ...current.filter((item) => item.pageKey !== replacement.pageKey),
              replacement
            ])
            setReplacing(undefined)
          }}
        />
      )}
    </section>
  )
}

function DesignSourceReplacementDialog({
  page,
  onClose,
  onConfirm
}: {
  page: RequirementDesignPageRecord
  onClose: () => void
  onConfirm: (replacement: Replacement) => void
}): React.JSX.Element {
  const [sessions, setSessions] = useState<Array<{ id: string; title: string }>>([])
  const [sessionId, setSessionId] = useState(page.sessionId)
  const [inspection, setInspection] = useState<{
    pages: DesignRequirementPageSummary[]
    error?: string
  }>()
  const [selectedPageKey, setSelectedPageKey] = useState<string>()
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const sessions = await window.api.design.sessions.list()
      if (cancelled) return
      setSessions(sessions)
      if (!sessions.some((session) => session.id === sessionId)) {
        setInspection({ pages: [] })
        return
      }
      const inspected = await window.api.design.readRequirementDesignPage({
        mode: "inspect",
        sessionId
      })
      if (cancelled) return
      if (!inspected.success) throw new Error(inspected.error)
      setInspection({
        pages:
          "pages" in inspected
            ? inspected.pages.filter(
                (candidate) =>
                  ["ready", "unchanged"].includes(candidate.state) && candidate.snapshotToken
              )
            : []
      })
    })().catch((error) => {
      if (!cancelled) setInspection({ pages: [], error: String(error) })
    })
    return () => {
      cancelled = true
    }
  }, [sessionId])
  const pages = inspection?.pages ?? []
  const selected =
    pages.find((item) => item.pageKey === (selectedPageKey ?? page.pageKey)) ?? pages[0]
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>替换设计来源</DialogTitle>
          <DialogDescription>
            确认「{page.title}」的新来源。重新生成时将使用所选页面和导入基线。
          </DialogDescription>
        </DialogHeader>
        <select
          aria-label="替换设计会话"
          className="rounded border bg-background p-2 text-sm"
          value={sessionId}
          onChange={(event) => {
            setInspection(undefined)
            setSelectedPageKey(undefined)
            setSessionId(event.target.value)
          }}
        >
          {!sessions.some((session) => session.id === sessionId) && (
            <option value={sessionId}>选择现存设计会话</option>
          )}
          {sessions.map((session) => (
            <option key={session.id} value={session.id}>
              {session.title}
            </option>
          ))}
        </select>
        <select
          aria-label="替换设计页面"
          className="rounded border bg-background p-2 text-sm"
          value={selected?.pageKey ?? ""}
          onChange={(event) => setSelectedPageKey(event.target.value)}
        >
          {!pages.length && <option value="">{inspection ? "没有可用页面" : "正在检查…"}</option>}
          {pages.map((page) => (
            <option key={page.pageKey} value={page.pageKey}>
              {page.title}
            </option>
          ))}
        </select>
        {inspection?.error && <p className="text-xs text-destructive">{inspection.error}</p>}
        <Button
          disabled={!selected?.snapshotToken}
          onClick={() => {
            if (selected?.snapshotToken)
              onConfirm({
                pageKey: page.pageKey,
                selector: selected.selector,
                snapshotToken: selected.snapshotToken
              })
          }}
        >
          确认替换来源
        </Button>
      </DialogContent>
    </Dialog>
  )
}
