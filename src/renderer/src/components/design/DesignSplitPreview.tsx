import { useEffect, useRef, useState } from "react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { useDesignCanvasOcclusion } from "@/lib/design-canvas-visibility"
import type { CanvasDomImportStage } from "../../../../shared/design-canvas"
import {
  splitLabels,
  splitPageLimit,
  type CanvasBoardSelection,
  type CanvasSplitOptions,
  type SplitKind
} from "../../../../shared/design-canvas-split"

export type SplitPage = Extract<CanvasDomImportStage, { status: "ready" }>

export function SplitOptions({
  value,
  disabled,
  onChange
}: {
  value: CanvasSplitOptions
  disabled: boolean
  onChange: (value: CanvasSplitOptions) => void
}) {
  return (
    <fieldset disabled={disabled} className="mt-2 space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {Object.entries(splitLabels).map(([key, name]) => (
          <label key={key} className="inline-flex items-center gap-1">
            <input
              type="checkbox"
              checked={value[key as SplitKind]}
              onChange={(event) => onChange({ ...value, [key]: event.target.checked })}
            />
            {name}
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {(
          [
            ["mixed", "混合采集"],
            ["auto", "自动识别"],
            ["record", "手动录制"]
          ] as const
        ).map(([mode, name]) => (
          <label key={mode} className="inline-flex items-center gap-1">
            <input
              type="radio"
              name="split-mode"
              checked={value.mode === mode}
              onChange={() => onChange({ ...value, mode })}
            />
            {name}
          </label>
        ))}
      </div>
      <p className="leading-5 text-muted-foreground">
        {value.mode === "auto"
          ? "只在离线副本中展开已加载的浮层和标签页。"
          : value.mode === "record"
            ? "先录制需要的交互。仅提取当前页面和录制中出现的内容。"
            : "自动识别已加载的内容。动态弹窗可先录制，跳转前请先采集当前页。"}
      </p>
    </fieldset>
  )
}

function Thumbnail({ png }: { png?: Uint8Array }) {
  const image = useRef<HTMLImageElement>(null)
  useEffect(() => {
    if (!png?.length || !image.current) return
    const src = URL.createObjectURL(new Blob([Uint8Array.from(png)], { type: "image/png" }))
    image.current.src = src
    return () => URL.revokeObjectURL(src)
  }, [png])
  return png?.length ? (
    <img ref={image} className="h-full w-full object-contain" alt="" />
  ) : (
    <span className="text-xs text-muted-foreground">暂无缩略图</span>
  )
}

export function DesignSplitPreview({
  pages,
  open,
  busy,
  error,
  onBack,
  onCommit,
  onRemove,
  onCancel
}: {
  pages: SplitPage[]
  open: boolean
  busy: boolean
  error?: string
  onBack: () => void
  onCommit: (selections: CanvasBoardSelection[]) => void
  onRemove?: (id: string) => void
  onCancel: () => void
}) {
  useDesignCanvasOcclusion(open)
  const [selection, setSelection] = useState<Map<string, boolean>>(() => new Map())
  const seen = new Set<string>()
  const items = pages.flatMap((page) =>
    (page.boards ?? []).flatMap((board) => {
      if (seen.has(board.signature)) return []
      seen.add(board.signature)
      return [{ board, jobId: page.jobId }]
    })
  )
  const selected = items.filter(
    ({ board }) => selection.get(board.signature) ?? board.initiallySelected !== false
  )
  const included = new Set(selected.map(({ board }) => board.signature))
  const warnings = [
    ...new Set(
      pages.flatMap((page) =>
        page.diagnostics
          .filter((item) =>
            /^(split_|interaction_recording|missing_image|resource_missing|image_budget)/.test(
              item.code
            )
          )
          .map((item) => item.message)
      )
    )
  ]
  const change = (ids: string[], include: boolean) =>
    setSelection((prev) => {
      const next = new Map(prev)
      for (const id of ids) next.set(id, include)
      return next
    })
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value && !busy) onBack()
      }}
    >
      <DialogContent
        data-cmb-modal-dialog="true"
        className="flex max-h-[86vh] w-[92vw] max-w-4xl flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
      >
        <div className="border-b border-border px-5 py-4">
          <DialogTitle>拆稿预览</DialogTitle>
          <DialogDescription className="mt-1">
            已采集 {pages.length} 页，去重后共 {items.length}{" "}
            个画板。超出容量时自动分到新画布，可从设计历史打开。原型连线仅限同一画布。
          </DialogDescription>
          {onRemove && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
              {pages.map((page, i) => (
                <button
                  key={page.jobId}
                  type="button"
                  disabled={busy}
                  className="max-w-48 truncate rounded-md bg-muted px-2 py-1"
                  aria-label={"移除第 " + (i + 1) + " 页 " + page.title}
                  onClick={() => onRemove(page.jobId)}
                >
                  {i + 1}. {page.title} ×
                </button>
              ))}
            </div>
          )}
          {warnings.length > 0 && (
            <p className="mt-2 text-xs text-muted-foreground">{warnings.slice(0, 2).join(" · ")}</p>
          )}
        </div>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {Object.entries(splitLabels).map(([kind, name]) => {
            const group = items.filter((item) => item.board.kind === kind)
            if (!group.length) return null
            const ids = group.map(({ board }) => board.signature)
            return (
              <section key={kind}>
                <label className="mb-2 inline-flex items-center gap-2 text-sm font-medium">
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={ids.every((id) => included.has(id))}
                    onChange={(event) => change(ids, event.target.checked)}
                  />
                  {name}（{group.length}）
                </label>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                  {group.map(({ board }) => (
                    <label
                      key={board.signature}
                      className={`flex min-w-0 cursor-pointer flex-col rounded-lg border p-2 ${included.has(board.signature) ? "border-primary bg-primary/5" : "border-border opacity-60"}`}
                    >
                      <div className="flex h-28 items-center justify-center overflow-hidden rounded bg-muted p-1">
                        <Thumbnail png={board.preview} />
                      </div>
                      <span className="mt-2 flex items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          disabled={busy}
                          checked={included.has(board.signature)}
                          onChange={(event) => change([board.signature], event.target.checked)}
                        />
                        <span title={board.name} className="truncate">
                          {board.name}
                        </span>
                      </span>
                      <span className="mt-1 pl-5 text-xs text-muted-foreground">
                        {board.width} × {board.height}
                      </span>
                    </label>
                  ))}
                </div>
              </section>
            )
          })}
        </div>
        {error && (
          <p role="alert" className="px-5 py-2 text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-border px-5 py-3 text-xs">
          <button
            className="design-chrome-control"
            disabled={busy}
            onClick={() => change([...seen], true)}
          >
            全选
          </button>
          <button
            className="design-chrome-control"
            disabled={busy}
            onClick={() => change([...seen], false)}
          >
            取消全选
          </button>
          <button className="design-chrome-control ml-auto" disabled={busy} onClick={onCancel}>
            取消拆稿
          </button>
          {onRemove && pages.length < splitPageLimit && (
            <button className="design-chrome-control" disabled={busy} onClick={onBack}>
              继续采集其他页面
            </button>
          )}
          <button
            className="design-chrome-control design-chrome-primary"
            disabled={busy || !selected.length}
            onClick={() =>
              onCommit(
                pages
                  .map((page) => ({
                    jobId: page.jobId,
                    ids: selected
                      .filter((item) => item.jobId === page.jobId)
                      .map((item) => item.board.id)
                  }))
                  .filter((page) => page.ids.length)
              )
            }
          >
            {busy ? "正在导入…" : "导入选中的 " + selected.length + " 个画板"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
