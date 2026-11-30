import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from "react"
import { diffWordsWithSpace } from "diff"
import { ChevronDown, FileDiff, Undo2 } from "lucide-react"
import type {
  TurnFileItem,
  TurnFileSummary,
  TurnRewindPreview
} from "../../../../shared/turn-file-changes"
import { Button } from "../ui/button"
import { TurnFileOpenButton } from "../ui/turn-file-open-button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "../ui/dialog"
import { VirtualList } from "../ui/virtual-list"
import { emitOpenResourcePreview, emitReloadResourcePreview } from "@/lib/resource-preview-events"
import { canPreviewRecordedWorkspacePath } from "@/lib/resource-preview-paths"
import { cn } from "@/lib/utils"
import { savedPatchReviewRows } from "@/lib/diff-utils"
import type { PreviewScrollPosition } from "@/lib/preview-scroll-position"

const REWIND_BUSY_HINT = "会话正在运行或有待处理的请求，完成后可撤销"

const COLLAPSED_FILES = 3
// The expanded list fits about eight rows. Append the next screen as it is reached.
const FILE_BATCH = 12

function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="inline-flex shrink-0 items-baseline gap-1.5 whitespace-nowrap font-medium tabular-nums">
      <span className="text-status-nominal-foreground">+{added}</span>
      <span className="text-status-critical-foreground">−{removed}</span>
    </span>
  )
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method 'turnFiles:[^']+':\s*(?:Error:\s*)?/, "")
}

type LoadResult<T> = { data: T; error?: undefined } | { data?: undefined; error: string }

function RewindFiles({ preview }: { preview: TurnRewindPreview }) {
  const safe = preview.files.filter((file) => file.state === "restore" || file.state === "delete")
  const blocked = preview.files.filter((file) => file.state === "blocked")
  const ignored = preview.files.filter((file) => file.state === "ignored")
  const groups = [
    { title: "可安全撤销", files: safe },
    { title: "不能安全撤销", files: blocked },
    { title: "已忽略", files: ignored }
  ]
  return (
    <div className="grid max-h-[50vh] gap-3 overflow-y-auto pr-1 text-sm">
      {groups.map(
        ({ title, files }) =>
          files.length > 0 && (
            <section key={title} className="grid gap-1">
              <h3 className="font-medium">
                {title} {files.length}
              </h3>
              <ul className="rounded-md border border-border px-2">
                {files.map((file) => (
                  <li
                    key={file.path}
                    className="flex flex-wrap items-baseline justify-between gap-x-2 py-1"
                  >
                    <span className="break-all">{file.path}</span>
                    <small
                      className={
                        file.state === "blocked" ? "text-destructive" : "text-muted-foreground"
                      }
                    >
                      {file.reason || (file.state === "restore" ? "恢复原文" : "删除本轮新建文件")}
                    </small>
                  </li>
                ))}
              </ul>
            </section>
          )
      )}
      {!preview.canApply && (
        <p className="text-muted-foreground">
          {blocked.length ? "有文件不能安全撤销，已记录的文件均保留。" : "当前没有可执行的撤销操作。"}
        </p>
      )}
    </div>
  )
}

export const TurnFileCard = memo(function TurnFileCard({
  thread,
  summary,
  busy,
  readOnly,
  visible = true,
  refresh
}: {
  thread: string
  summary: TurnFileSummary
  busy: boolean
  readOnly: boolean
  visible?: boolean
  refresh: (userId: string) => void
}) {
  const turn = summary.turnId
  const [fileLimit, setFileLimit] = useState(COLLAPSED_FILES)
  const open = fileLimit > COLLAPSED_FILES
  const [files, setFiles] = useState<LoadResult<TurnFileItem[]> | null>(null)
  const loaded = useRef<{ thread: string; summary: TurnFileSummary } | undefined>(undefined)
  const [dialog, setDialog] = useState(false)
  const [previewResult, setPreviewResult] = useState<LoadResult<TurnRewindPreview> | null>(null)
  const [applying, setApplying] = useState(false)
  const [applied, setApplied] = useState(false)
  const applyInFlight = useRef(false)
  const cardRef = useRef<HTMLElement>(null)
  const rewindButtonRef = useRef<HTMLButtonElement>(null)
  const reverted = summary.reverted || applied
  const preview = previewResult?.data
  const locked = readOnly || busy || reverted
  const busyHint = busy && !readOnly && !reverted ? REWIND_BUSY_HINT : undefined

  useEffect(() => {
    if (!visible || (loaded.current?.thread === thread && loaded.current.summary === summary)) return
    let current = true
    void window.api.turnFiles.files(thread, turn).then(
      (data) => {
        if (current) {
          loaded.current = { thread, summary }
          setFiles({ data })
        }
      },
      (error: unknown) => {
        if (current) setFiles({ error: errorMessage(error) })
      }
    )
    return () => {
      current = false
    }
  }, [thread, turn, summary, visible])

  useEffect(() => {
    if (!visible) {
      if (dialog) setDialog(false)
      return
    }
    if (!dialog || locked) return
    setPreviewResult(null)
    let current = true
    void window.api.turnFiles.preview(thread, turn).then(
      (data) => {
        if (current) setPreviewResult({ data })
      },
      (error: unknown) => {
        if (current) setPreviewResult({ error: errorMessage(error) })
      }
    )
    return () => {
      current = false
    }
  }, [dialog, locked, thread, turn, visible])

  async function apply() {
    if (applyInFlight.current || locked || !preview?.canApply) return
    applyInFlight.current = true
    setApplying(true)
    try {
      const result = await window.api.turnFiles.rewind(thread, turn)
      emitReloadResourcePreview(result)
      setApplied(true)
      setDialog(false)
      refresh(summary.anchorUserId ?? turn)
    } catch (error) {
      // A failed rewind can leave some files published when compensation is unsafe.
      const paths = preview.files
        .filter(({ state }) => state === "restore" || state === "delete")
        .map(({ path }) => path)
      emitReloadResourcePreview({
        workspacePath: preview.workspacePath,
        canonicalWorkspaceRoot: preview.canonicalWorkspaceRoot,
        paths
      })
      refresh(summary.anchorUserId ?? turn)
      setPreviewResult({ error: errorMessage(error) })
    } finally {
      applyInFlight.current = false
      setApplying(false)
    }
  }

  const items = files?.data ?? []
  const totals = summary.unknown && files?.data && loaded.current?.summary === summary
    ? items.reduce((sum, file) => {
        if (file.added !== null) {
          sum.added += file.added
          sum.removed += file.removed ?? 0
          sum.unknown--
        }
        return sum
      }, { added: 0, removed: 0, unknown: summary.files })
    : summary
  const firstReview = items.find((file) => file.reviewable)
  const hiddenCount = Math.max(0, items.length - COLLAPSED_FILES)
  const moreToRender = open && fileLimit < items.length
  function showNextFiles() {
    setFileLimit(Math.min(fileLimit + FILE_BATCH, items.length))
  }
  const title = summary.incomplete
    ? summary.files
      ? `已记录 ${summary.files} 个文件，记录不完整`
      : "文件变更记录不完整"
    : `已编辑 ${summary.files} 个文件`

  function previewPath({ currentPath }: TurnFileItem): string | undefined {
    return currentPath && canPreviewRecordedWorkspacePath(currentPath, window.electron.process.platform)
      ? currentPath
      : undefined
  }

  function review(file: TurnFileItem, trigger: HTMLButtonElement, wholeTurn = false) {
    emitOpenResourcePreview({
      threadId: thread,
      filePath: file.path,
      workspacePathKind: "relative",
      turnFile: {
        turn,
        id: file.id,
        trigger: new WeakRef(trigger),
        currentPath: previewPath(file),
        choices: wholeTurn
          ? items.filter((item) => item.reviewable).map((item) => ({
              id: item.id,
              path: item.path,
              currentPath: previewPath(item)
            }))
          : undefined
      }
    })
  }

  return (
    <section
      ref={cardRef}
      aria-label="本轮文件变更"
      data-chat-search-ignore
      data-turn-file-card
      tabIndex={-1}
      className="@container overflow-hidden rounded-xl border border-border/70 bg-background-elevated text-sm text-foreground"
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 @max-[210px]:px-2 @sm:px-4">
        <div
          aria-hidden
          className="grid size-10 shrink-0 place-items-center @max-[280px]:hidden rounded-[10px] bg-muted/80 text-muted-foreground"
        >
          <FileDiff className="size-5" strokeWidth={1.7} />
        </div>
        <div className="min-w-32 flex-1 @max-[210px]:min-w-0 @max-[210px]:basis-full">
          <h3 title={title} className="truncate text-[15px] font-semibold leading-5">
            {title}
          </h3>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[13px] leading-5">
            {totals.unknown < summary.files && (
              <Counts added={totals.added} removed={totals.removed} />
            )}
            {totals.unknown > 0 && (
              <small className="text-muted-foreground">
                {totals.unknown === summary.files ? "行数不可用" : "部分行数不可用"}
              </small>
            )}
          </div>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1 @max-[210px]:ml-0 @sm:gap-2">
          {reverted ? (
            <span className="px-2 text-xs text-muted-foreground">已撤销</span>
          ) : (
            !readOnly && (
              <span title={busyHint}>
                <Button
                  ref={rewindButtonRef}
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-haspopup="dialog"
                  className="gap-1 px-2 text-[13px] @max-[210px]:size-7 @max-[210px]:p-0"
                  disabled={locked || applying}
                  onClick={() => {
                    setPreviewResult(null)
                    setDialog(true)
                  }}
                >
                  <span className="@max-[210px]:sr-only">撤销</span>
                  <Undo2 aria-hidden className="size-3.5" />
                </Button>
              </span>
            )
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="rounded-lg px-2.5 text-[13px] @max-[210px]:size-7 @max-[210px]:p-0"
            disabled={!firstReview}
            onClick={(event) => {
              if (firstReview) review(firstReview, event.currentTarget, true)
            }}
          >
            <FileDiff aria-hidden className="hidden size-4 @max-[210px]:block" />
            <span className="@max-[210px]:sr-only">查看变更</span>
          </Button>
        </div>
      </header>
      <div className="border-t border-border/60 bg-background/50">
        {!files && (
          <div
            aria-busy="true"
            aria-label="正在读取文件列表"
            style={{ height: 8 + 34 * Math.min(3, Math.max(1, summary.files)) }}
          />
        )}
        {files?.error && (
          <p role="alert" className="px-3 py-2 text-destructive">
            {files.error}
          </p>
        )}
        {items.length > 0 && (
          <ul
            className="max-h-72 overflow-y-auto px-2 py-1"
            tabIndex={open && items.length > FILE_BATCH ? 0 : undefined}
            onScroll={moreToRender ? ({ currentTarget: list }) => {
              if (list.scrollHeight - list.clientHeight - list.scrollTop < list.clientHeight / 3) showNextFiles()
            } : undefined}
          >
            {items.slice(0, fileLimit).map((file, index) => {
              const win = window.electron.process.platform === "win32"
              const slash = Math.max(
                file.path.lastIndexOf("/"),
                win ? file.path.lastIndexOf("\\") : -1
              )
              const currentPath = previewPath(file)
              return (
                <li
                  key={file.id}
                  aria-posinset={index + 1}
                  aria-setsize={open ? items.length : Math.min(COLLAPSED_FILES, items.length)}
                  onFocus={moreToRender && index >= fileLimit - 2 ? showNextFiles : undefined}
                  className="relative grid min-h-[34px] grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 rounded-md px-1 focus-within:bg-background-interactive hover:bg-background-interactive @max-[280px]:grid-cols-[minmax(0,1fr)_auto] @max-[280px]:pb-1 @sm:px-2"
                >
                  <button
                    type="button"
                    aria-label={file.reviewable ? `查看本轮差异 ${file.path}` : file.path}
                    title={[file.path, file.note || (!file.reviewable ? "本轮没有可审查的差异" : "")].filter(Boolean).join(" · ")}
                    disabled={!file.reviewable}
                    onClick={(event) => review(file, event.currentTarget)}
                    className="after:absolute after:inset-0 after:z-[1] flex h-[34px] min-w-0 items-center overflow-hidden rounded text-left text-[14px] leading-5 focus-visible:outline-ring @max-[280px]:h-6"
                  >
                    <span className="truncate text-muted-foreground">
                      {file.path.slice(0, slash + 1)}
                    </span>
                    <span className="min-w-0 shrink-0 max-w-full truncate">
                      {file.path.slice(slash + 1)}
                    </span>
                  </button>
                  {file.added !== null && file.removed !== null ? (
                    <Counts added={file.added} removed={file.removed} />
                  ) : (
                    <small className="max-w-20 truncate text-muted-foreground" title={file.note}>
                      {file.note || (file.reviewable ? "行数不可用" : "差异不可用")}
                    </small>
                  )}
                  <div className="relative z-[2] flex min-w-0 max-w-full flex-wrap justify-end gap-1 @max-[280px]:col-span-full @max-[280px]:justify-self-end">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-6 rounded-md px-1.5 text-xs"
                      aria-label={`审查 ${file.path}`}
                      title={file.reviewable ? "审查本轮差异" : "本轮没有可审查的差异"}
                      disabled={!file.reviewable}
                      onClick={(event) => review(file, event.currentTarget)}
                    >
                      审查
                    </Button>
                    {visible && file.id > 0 && <TurnFileOpenButton
                      threadId={thread}
                      path={file.path}
                      currentPath={currentPath}
                      onOpen={(trigger) => {
                        if (!currentPath) return
                        emitOpenResourcePreview({
                          threadId: thread,
                          filePath: currentPath,
                          workspacePathKind: "absolute",
                          turnFileSource: { trigger: new WeakRef(trigger) }
                        })
                      }}
                    />}
                  </div>
                  {file.recoveryPath && (
                    <details className="relative z-[2] col-span-full min-w-0 pb-1 text-xs text-muted-foreground">
                      <summary className="w-fit cursor-pointer">待核对的文件位置</summary>
                      <span className="select-all break-all">{file.recoveryPath}</span>
                    </details>
                  )}
                </li>
              )
            })}
          </ul>
        )}
        {hiddenCount > 0 && (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setFileLimit(open ? COLLAPSED_FILES : FILE_BATCH)}
            className="flex min-h-9 w-full items-center gap-1.5 px-3 pb-1 text-left text-[13px] font-medium hover:bg-background-interactive focus-visible:outline-ring @sm:px-4"
          >
            <span className="truncate">{open ? "收起文件" : `再显示 ${hiddenCount} 个文件`}</span>
            <ChevronDown aria-hidden className={cn("size-3.5", open && "rotate-180")} />
          </button>
        )}
      </div>
      {visible && dialog && (
        <Dialog
          open
          onOpenChange={(value) => {
            if (!applyInFlight.current) setDialog(value)
          }}
        >
          <DialogContent
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              const button = rewindButtonRef.current
              const target = button && !button.disabled ? button : cardRef.current
              target?.focus({ preventScroll: true })
            }}
          >
            <DialogHeader>
              <DialogTitle>撤销本轮记录的文件修改？</DialogTitle>
              <DialogDescription>已有文件将恢复原文，本轮新建的文件将直接删除。聊天记录和历史差异会保留。</DialogDescription>
            </DialogHeader>
            {preview && <RewindFiles preview={preview} />}
            {!previewResult && <p role="status">{busyHint || "正在核对工作区…"}</p>}
            {previewResult?.error && (
              <p role="alert" className="break-words text-destructive">
                {previewResult.error}
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                disabled={applying}
                onClick={() => setDialog(false)}
              >
                取消
              </Button>
              <span title={preview?.canApply ? busyHint : undefined}>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={applying || locked || !preview?.canApply}
                  onClick={() => void apply()}
                >
                  {applying ? "正在撤销…" : "确认撤销"}
                </Button>
              </span>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  )
})

type ReviewRow = ReturnType<typeof savedPatchReviewRows>[number]

const PATCH_ROW_HEIGHT = 20
const patchScrollWidths = new WeakMap<PreviewScrollPosition, number>()
let patchGraphemes: Intl.Segmenter | undefined

function patchLineText(rows: ReviewRow[], index: number) {
  const row = rows[index]
  if (row.kind !== "add" && row.kind !== "del") return row.text
  const step = row.kind === "del" ? 1 : -1
  let opposite = index + step
  const neighbor = rows[opposite]
  if (neighbor?.kind === "note" && neighbor.text === "文件末尾无换行符") opposite += step
  const start = Math.min(index, opposite)
  const end = Math.max(index, opposite)
  const before = rows[start]
  const after = rows[end]
  // Only an isolated replacement pairs these lines unambiguously. Keep bulk diffs line-based.
  if (before?.kind !== "del" || after?.kind !== "add" || rows[start - 1]?.kind === "del" ||
      rows[end + 1]?.kind === "add" || before.text.length + after.text.length > 1024) return row.text
  const words = diffWordsWithSpace(before.text, after.text, { maxEditLength: 32 })
  if (!words?.some(word => !word.added && !word.removed)) return row.text

  if (/[^\p{ASCII}]/u.test(row.text)) {
    patchGraphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" })
    const graphemes = patchGraphemes.segment(row.text)
    let offset = 0
    for (const word of words) {
      if (row.kind === "add" ? word.removed : word.added) continue
      // Keep the row highlight if a word boundary would split a visible character.
      if (graphemes.containing(offset)?.index !== offset) return row.text
      offset += word.value.length
    }
  }

  return words.map((word, i) => {
    if (word.added) return row.kind === "add" && <span key={i} className="bg-status-nominal/30">{word.value}</span>
    if (word.removed) return row.kind === "del" && <span key={i} className="bg-status-critical/30">{word.value}</span>
    return word.value
  })
}

function renderPatchLine(row: ReviewRow, text: React.ReactNode): React.JSX.Element {
  if (row.kind === "note") {
    return <div className="bg-muted/50 pl-3 text-[12px] text-muted-foreground">{row.text}</div>
  }
  return <div className={cn("flex w-max min-w-full items-baseline",
    row.kind === "add" && "bg-status-nominal/10", row.kind === "del" && "bg-status-critical/10")}>
    <span aria-label="修改前行号" className="w-[6ch] shrink-0 select-none text-right tabular-nums text-muted-foreground">{row.oldLine}</span>
    <span aria-label="修改后行号" className="mr-2 w-[6ch] shrink-0 select-none text-right tabular-nums text-muted-foreground">{row.newLine}</span>
    <span aria-hidden className={cn("w-[2ch] shrink-0 select-none text-center",
      row.kind === "add" && "text-status-nominal-foreground", row.kind === "del" && "text-status-critical-foreground")}>{row.kind === "add" ? "+" : row.kind === "del" ? "−" : ""}</span>
    <pre className="pr-3">{text}</pre>
  </div>
}

const pendingTurnPatches = new Map<string, Promise<string>>()

export function createTurnPatchReader() {
  let active: { key: string; reply: Promise<string> } | undefined

  return async (thread: string, turn: string, id: number, signal: AbortSignal): Promise<string> => {
    const key = JSON.stringify([thread, turn, id])
    // A panel can have one read in progress. Only the still-mounted selection
    // can start a different read after it finishes.
    while (active && active.key !== key) {
      await active.reply.catch(() => undefined)
      signal.throwIfAborted()
    }
    if (active) return active.reply

    let reply = pendingTurnPatches.get(key)
    if (!reply) {
      reply = window.api.turnFiles.patch(thread, turn, id).finally(() => pendingTurnPatches.delete(key))
      pendingTurnPatches.set(key, reply)
    }
    active = { key, reply }
    try {
      return await reply
    } finally {
      active = undefined
    }
  }
}

export function TurnPatchView({ thread, turn, id, readPatch, scrollPosition }: {
  thread: string
  turn: string
  id: number
  readPatch: ReturnType<typeof createTurnPatchReader>
  scrollPosition?: PreviewScrollPosition
}) {
  const [result, setResult] = useState<LoadResult<ReviewRow[]> | null>(null)
  const horizontalWidth = useRef(scrollPosition ? patchScrollWidths.get(scrollPosition) ?? 0 : 0)
  const rows = result?.data
  const renderLine = useCallback((row: ReviewRow, index: number) =>
    renderPatchLine(row, rows ? patchLineText(rows, index) : row.text), [rows])
  useEffect(() => {
    const request = new AbortController()
    setResult(null)
    void readPatch(thread, turn, id, request.signal).then((patch) => {
      if (!request.signal.aborted) setResult({ data: savedPatchReviewRows(patch) })
    }).catch((error: unknown) => {
      if (!request.signal.aborted) setResult({ error: errorMessage(error) })
    })
    return () => request.abort()
  }, [thread, turn, id, readPatch])

  return (
    <div
      className="flex h-full min-w-0 flex-col overflow-hidden"
      style={{
        lineHeight: `${PATCH_ROW_HEIGHT}px`,
        "--turn-patch-scroll-width": `${horizontalWidth.current}px`
      } as CSSProperties}
      onScrollCapture={(event) => {
        const viewport = event.target
        if (!(viewport instanceof HTMLElement) || viewport.getAttribute("role") !== "list" || !viewport.scrollLeft) return
        // The 1px spacer keeps the horizontal range when long rows scroll out of the virtual list.
        const width = viewport.scrollWidth
        if (width <= horizontalWidth.current) return
        horizontalWidth.current = width
        if (scrollPosition) patchScrollWidths.set(scrollPosition, width)
        event.currentTarget.style.setProperty("--turn-patch-scroll-width", `${width}px`)
      }}
    >
      {result?.error && (
        <p role="alert" className="break-words p-3 text-sm text-destructive">
          {result.error}
        </p>
      )}
      {!result && (
        <p role="status" className="p-3 text-sm text-muted-foreground">
          正在读取差异…
        </p>
      )}
      {result?.data && (
        <VirtualList
          items={result.data}
          itemHeight={PATCH_ROW_HEIGHT}
          maxHeight="100%"
          initialViewportHeight={700}
          listClassName="overflow-x-auto font-mono text-[13px] before:pointer-events-none before:absolute before:top-0 before:left-0 before:h-px before:w-[var(--turn-patch-scroll-width)]"
          scrollPosition={scrollPosition}
          renderItem={renderLine}
        />
      )}
    </div>
  )
}
