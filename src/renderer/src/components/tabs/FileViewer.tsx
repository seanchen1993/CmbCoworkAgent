import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState
} from "react"
import type { LocalFilePreview } from "../../../../shared/attachment-preview"
import type { BotFilePreviewTransport } from "../../../../shared/bots/contracts"
import type { BotDeliveredFileSource } from "../../../../shared/bots/file-delivery"
import { AlertCircle, ChevronLeft, ChevronRight, FileCode, Loader2 } from "lucide-react"
import {
  type WorkspaceFilePreviewMediaResult,
  type WorkspaceFilePreviewSource,
  type WorkspaceFilePreviewTextResult,
  type WorkspaceOfficePreviewData,
  type WorkspaceFilePreviewWorkspacePathKind
} from "../../../../shared/workspace-file-preview"
import { getFileType, isBinaryFile } from "@/lib/file-types"
import {
  clearWorkspaceFilePreviewCachePrefix,
  readWorkspaceFilePreviewCache,
  writeWorkspaceFilePreviewCache
} from "@/lib/workspace-file-preview-cache"
import { CodeViewer } from "./CodeViewer"
import { ImageViewer } from "./ImageViewer"
import { MediaViewer } from "./MediaViewer"
import { PDFViewer } from "./PDFViewer"
import { BinaryFileViewer } from "./BinaryFileViewer"
import MarkdownPreview from "@/components/ui/MarkdownPreview/MarkdownPreview"
import { HtmlPreview } from "@/components/chat/previews/HtmlPreview"
import { useVisualEditSubmit } from "@/components/visual-edit/useVisualEditSubmit"
import {
  getVisualEditStoreKey,
  useVisualEditAnnotations
} from "@/components/visual-edit/visual-edit-store"

// Visual edit needs a live thread to submit into, so its hooks live in a child
// that is only mounted when threadId is present. FileViewer itself is also used
// without a thread (external knowledge-base previews), where visual edit is off.
function HtmlPreviewWithVisualEdit({
  threadId,
  content,
  displayPath,
  fillHeight,
  viewMode,
  readDependencyFile
}: {
  threadId: string
  content: string
  displayPath: string
  fillHeight: boolean
  viewMode?: "preview" | "source"
  readDependencyFile: (resolvedPath: string) => Promise<string | null>
}): React.JSX.Element {
  const { submitVisualFeedback, canSubmitVisualFeedback, submitDisabledReason } =
    useVisualEditSubmit(threadId)
  const visualEditStoreKey = useMemo(
    () =>
      getVisualEditStoreKey({
        threadId,
        targetKind: "html-preview",
        targetPath: displayPath
      }),
    [displayPath, threadId]
  )
  const { annotations: visualEditAnnotations, setAnnotations: setVisualEditAnnotations } =
    useVisualEditAnnotations(visualEditStoreKey)

  return (
    <HtmlPreview
      content={content}
      path={displayPath}
      fillHeight={fillHeight}
      showHeader={false}
      showModeToggle={false}
      viewMode={viewMode}
      readDependencyFile={readDependencyFile}
      visualEdit={{
        threadId,
        targetKind: "html-preview",
        targetPath: displayPath,
        submitDisabled: !canSubmitVisualFeedback,
        submitDisabledReason,
        annotations: visualEditAnnotations,
        onAnnotationsChange: setVisualEditAnnotations,
        onSubmit: submitVisualFeedback
      }}
    />
  )
}
import {
  formatFilePreviewError,
  normalizeFilePreviewError,
  type FilePreviewErrorState
} from "@/lib/file-preview-error"
import {
  assembleBoundedTextPreview,
  shouldAssembleWebSourcePreview,
  WEB_SOURCE_PREVIEW_MAX_BYTES,
  WEB_SOURCE_PREVIEW_MAX_PAGES
} from "@/lib/text-preview-pages"
import {
  textPreviewKind,
  type FilePreviewMode,
  type HtmlPreviewPolicy
} from "@/lib/file-preview-mode"
import { normalizeGitWorkspacePathKey } from "../../../../shared/workspace-path"
import { onReloadResourcePreview } from "@/lib/resource-preview-events"
import { restorePreviewScrollPosition, type PreviewScrollPosition } from "@/lib/preview-scroll-position"
import {
  canonicalWorkspacePreviewFileKey,
  matchesRecordedWorkspacePreviewPath,
  resolveResourcePreviewPaths
} from "@/lib/resource-preview-paths"

/** Optional presentation and read budget; FileViewer owns bounded reads and cancellation. */
export interface TextFilePreviewAdapter {
  extensions: readonly string[]
  component: React.ComponentType<{ content: string; filePath: string }>
  readBudget?: { maxBytes: number; maxPages: number }
}

const OfficeFilePreview = lazy(() =>
  import("./OfficeFilePreview").then((module) => ({ default: module.OfficeFilePreview }))
)

function OfficePreview({
  preview,
  filePath
}: {
  preview: WorkspaceOfficePreviewData
  filePath: string
}) {
  return (
    <Suspense fallback={<div className="p-6 text-muted-foreground">正在加载文档…</div>}>
      <OfficeFilePreview preview={preview} filePath={filePath} />
    </Suspense>
  )
}

interface FileViewerProps {
  /** Already authorized content. filePath is only a display label in this mode. */
  localPreview?: LocalFilePreview
  transport?: BotFilePreviewTransport
  cacheNamespace?: string
  filePath: string
  /** Workspace-only base for relative Markdown images; content still reads filePath. */
  markdownBasePath?: string
  /** Formal Bot snapshots may resolve images against their exact bound work. */
  botDeliveryMarkdown?: BotDeliveredFileSource
  botDelivery?: boolean
  threadId?: string
  externalFullPath?: string
  knowledgeBaseId?: string
  /** How main should interpret an ungranted workspace path. Absolute remains workspace-bounded. */
  workspacePathKind?: WorkspaceFilePreviewWorkspacePathKind
  /** Opaque capability issued by a trusted main-process source. */
  externalPreviewGrant?: string
  /** Resolve a fresh capability before every external file read. */
  resolveExternalPreviewGrant?: () => Promise<string>
  reloadToken?: number
  workspacePath?: string | null
  previewMode?: FilePreviewMode
  /** Add a gutter when this surface displays file source. */
  showSourceLineNumbers?: boolean
  readingPosition?: FileViewerReadingPosition
  restoreReadingPositionOnLoad?: boolean
  /** A workspace tab can use its explicitly selected absolute path for Markdown links. */
  nativeWorkspacePaths?: boolean
  /** Fail-closed: only the workspace file tab may opt into isolated HTML/JS rendering. */
  htmlPreviewPolicy?: HtmlPreviewPolicy
  /** Stable per surface so a persisted file tab cancels the prior task's preview. */
  requestLane?: string
  textPreview?: TextFilePreviewAdapter
}

interface TextPageLocation {
  offset: number
  firstLineNumber: number
}

export interface FileViewerReadingPosition {
  scroll: PreviewScrollPosition
  page?: {
    locations: TextPageLocation[]
    index: number
    size: number
    modifiedAt: string
  }
}

const FIRST_TEXT_PAGE: TextPageLocation = { offset: 0, firstLineNumber: 1 }

function matchesTextPageVersion(
  page: NonNullable<FileViewerReadingPosition["page"]>,
  result: WorkspaceFilePreviewTextResult | null
): boolean {
  return result !== null && result.size === page.size && result.modified_at === page.modifiedAt
}

const MAX_HTML_DEPENDENCY_REQUESTS = 16
const MAX_HTML_DEPENDENCY_BYTES = 2 * 1024 * 1024
const MAX_MARKDOWN_IMAGE_REQUESTS = 32
const MAX_MARKDOWN_IMAGE_SOURCE_BYTES = 32 * 1024 * 1024

function createRequestToken(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function shortPathHash(value: string): string {
  let hash = 5381
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) + hash) ^ value.charCodeAt(index)
  }
  return (hash >>> 0).toString(36)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function LocalPdf({ pdf, filePath }: { pdf: ArrayBuffer; filePath: string }) {
  const [source, setSource] = useState<{ pdf: ArrayBuffer; url: string }>()
  const mount = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return
      const url = URL.createObjectURL(new Blob([pdf], { type: "application/pdf" }))
      setSource({ pdf, url })
      return () => URL.revokeObjectURL(url)
    },
    [pdf]
  )
  return (
    <div ref={mount} className="flex min-h-0 flex-1 flex-col">
      {source?.pdf === pdf && <PDFViewer filePath={filePath} sourceUrl={source.url} />}
    </div>
  )
}

export function FileViewer(props: FileViewerProps): React.JSX.Element | null {
  // Only the path-backed component can acquire grants, touch caches or resolve dependencies.
  if (!("localPreview" in props)) return <PathFileViewer {...props} />
  const { localPreview, filePath } = props
  if (localPreview?.office) {
    return <OfficePreview preview={localPreview.office} filePath={filePath} />
  }
  const pdf = localPreview?.pdf
  if (
    pdf instanceof ArrayBuffer &&
    /^%PDF-\d\.\d/.test(new TextDecoder("latin1").decode(pdf.slice(0, 8)))
  ) {
    return <LocalPdf pdf={pdf} filePath={filePath} />
  }
  if (localPreview?.text) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {localPreview.truncated && (
          <p role="status" className="px-4 py-2 text-xs text-muted-foreground">
            仅预览部分正文
          </p>
        )}
        <CodeViewer filePath={filePath} content={localPreview.text} hideHeader />
      </div>
    )
  }
  return (
    <p role="status" className="p-5 text-sm text-muted-foreground">
      {localPreview?.unavailable ||
        (localPreview?.text === "" ? "暂无可预览的正文。" : "暂不支持预览此格式")}
    </p>
  )
}

function PathFileViewer({
  filePath,
  markdownBasePath,
  botDeliveryMarkdown,
  botDelivery,
  threadId,
  externalFullPath,
  knowledgeBaseId,
  workspacePathKind,
  externalPreviewGrant,
  resolveExternalPreviewGrant,
  reloadToken,
  workspacePath,
  previewMode,
  showSourceLineNumbers,
  readingPosition,
  restoreReadingPositionOnLoad = true,
  nativeWorkspacePaths,
  htmlPreviewPolicy,
  requestLane,
  textPreview,
  transport = window.api.workspace,
  cacheNamespace = ""
}: FileViewerProps): React.JSX.Element | null {
  const generatedLane = useId().replace(/[^a-zA-Z\d_-]/g, "")
  const lane = requestLane ?? `file-viewer-${generatedLane}`
  const displayPath = externalFullPath || filePath
  const botDeliveryImage = externalFullPath && markdownBasePath && botDeliveryMarkdown?.threadId === threadId
    ? botDeliveryMarkdown : undefined
  const sourceCachePrefix =
    cacheNamespace +
    (knowledgeBaseId
      ? `knowledge:${knowledgeBaseId}:${displayPath}\u0000`
      : externalFullPath
        ? `external:${externalFullPath}\u0000`
        : `workspace:${threadId ?? ""}:${workspacePathKind ?? "relative"}:${filePath}\u0000`)

  const workspaceKey =
    workspacePath && !externalFullPath && !knowledgeBaseId
      ? normalizeGitWorkspacePathKey(workspacePath)
      : undefined
  const fileName = displayPath.split(/[/\\]/).pop() || displayPath
  const ext = fileName.includes(".") ? (fileName.split(".").pop()?.toLowerCase() ?? "") : ""
  const markdownLike = ext === "md" || ext === "markdown" || ext === "mdx"
  const markdownViewport = useCallback((node: HTMLDivElement | null) =>
    restorePreviewScrollPosition(node, readingPosition?.scroll), [readingPosition])
  const htmlLike = ext === "html" || ext === "htm"
  const allowHtmlRender =
    htmlPreviewPolicy === "workspace-scripted" &&
    !externalFullPath &&
    workspacePathKind === "relative" &&
    Boolean(threadId)
  const webSourceLike = shouldAssembleWebSourcePreview(fileName)
  const TextPreview =
    !showSourceLineNumbers && previewMode !== "source" && textPreview?.extensions.includes(ext)
      ? textPreview.component
      : undefined
  const textPreviewReadBudget = TextPreview ? textPreview?.readBudget : undefined
  const isOffice = /^(rtf|doc[xm]?|xls[xmb]?|ppt|pp[ts][xm])$/.test(ext)
  const fileTypeInfo = useMemo(() => getFileType(fileName), [fileName])
  const isBinary = useMemo(() => isBinaryFile(fileName), [fileName])

  const [textPage, setTextPage] = useState<WorkspaceFilePreviewTextResult | null>(null)
  const [media, setMedia] = useState<WorkspaceFilePreviewMediaResult | null>(null)
  const [pageLocations, setPageLocations] = useState([FIRST_TEXT_PAGE])
  const [pageIndex, setPageIndex] = useState(0)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<FilePreviewErrorState | null>(null)
  const [workspaceReloadToken, setWorkspaceReloadToken] = useState(0)
  const generationRef = useRef(0)
  const pendingWorkspaceChanges = useRef<Set<string> | null>(null)
  const canonicalWorkspaceFile = useRef<{
    source: string
    path: string
    fileKey?: string
  } | null>(null)
  const reloadWorkspaceFile = useCallback((resetPosition = false) => {
    if (resetPosition && readingPosition) readingPosition.page = undefined
    generationRef.current += 1
    setWorkspaceReloadToken((token) => token + 1)
  }, [readingPosition])
  const acceptWorkspaceFile = useCallback(
    ({ canonicalWorkspacePath, canonicalWorkspaceRoot }: Pick<
      WorkspaceFilePreviewTextResult, "canonicalWorkspacePath" | "canonicalWorkspaceRoot"
    >) => {
      if (!canonicalWorkspacePath) return true
      const fileKey = canonicalWorkspaceRoot
        ? canonicalWorkspacePreviewFileKey(canonicalWorkspaceRoot, canonicalWorkspacePath)
        : undefined
      canonicalWorkspaceFile.current = {
        source: sourceCachePrefix,
        path: canonicalWorkspacePath,
        fileKey
      }
      const changes = pendingWorkspaceChanges.current
      pendingWorkspaceChanges.current = null
      if (fileKey !== undefined && changes?.has(fileKey)) {
        reloadWorkspaceFile(true)
        return false
      }
      return true
    },
    [reloadWorkspaceFile, sourceCachePrefix]
  )
  useEffect(() => {
    if (workspaceKey === undefined) return
    const platform = window.electron.process.platform
    const resolved = resolveResourcePreviewPaths(
      filePath,
      workspacePath ?? null,
      platform,
      workspacePathKind ?? "relative"
    )
    return onReloadResourcePreview(({ workspacePath: changedWorkspace, canonicalWorkspaceRoot, paths }) => {
      const file = canonicalWorkspaceFile.current
      const canonical = file?.source === sourceCachePrefix ? file : undefined
      const changedRoot = canonicalWorkspaceRoot ?? changedWorkspace
      const matches = canonical?.fileKey !== undefined
        ? paths.some((path) => canonical.fileKey === canonicalWorkspacePreviewFileKey(changedRoot, path))
        : normalizeGitWorkspacePathKey(changedWorkspace) === workspaceKey &&
          paths.some((path) => matchesRecordedWorkspacePreviewPath(resolved, path, platform, canonical?.path))
      if (matches) {
        reloadWorkspaceFile(true)
      } else if (pendingWorkspaceChanges.current) {
        // The first read may have opened an old inode through another workspace or alias.
        for (const path of paths) {
          pendingWorkspaceChanges.current.add(canonicalWorkspacePreviewFileKey(changedRoot, path))
        }
      }
    })
  }, [filePath, reloadWorkspaceFile, sourceCachePrefix, workspaceKey, workspacePath, workspacePathKind])
  const requestTokenRef = useRef("")
  const dependencyBudgetRef = useRef({
    htmlRequests: 0,
    htmlBytes: 0,
    htmlReads: new Map<string, Promise<string | null>>(),
    imageRequests: 0,
    imageBytes: 0
  })

  const previewSourceForPath = useCallback(
    async (resolvedPath: string): Promise<WorkspaceFilePreviewSource> => {
      if (knowledgeBaseId) return { knowledgeBaseId, filePath: resolvedPath }
      if (externalFullPath) {
        const grant = resolveExternalPreviewGrant
          ? await resolveExternalPreviewGrant()
          : externalPreviewGrant
        if (!grant) {
          throw new Error("Access denied: external file preview has no trusted source grant")
        }
        return { externalGrant: grant, filePath: resolvedPath }
      }
      return {
        threadId: threadId ?? "",
        filePath: resolvedPath,
        workspacePathKind
      }
    },
    [
      externalFullPath,
      knowledgeBaseId,
      externalPreviewGrant,
      resolveExternalPreviewGrant,
      threadId,
      workspacePathKind
    ]
  )

  const loadTextPage = useCallback(
    async (
      offset: number,
      generation: number,
      requestToken: string,
      allowCache: boolean
    ): Promise<WorkspaceFilePreviewTextResult | null> => {
      const cacheKey = `${sourceCachePrefix}${offset}`
      const cached = allowCache ? readWorkspaceFilePreviewCache(cacheKey) : undefined
      if (cached) return acceptWorkspaceFile(cached) ? cached : null

      const previewSource = await previewSourceForPath(displayPath)
      if (generation !== generationRef.current) return null
      const result = await transport.readFilePreview({
        source: previewSource,
        offset,
        lane,
        requestToken
      })
      if (generation !== generationRef.current) return null
      if (!result.success) {
        if (!result.cancelled) {
          setError({
            message: result.error || "Failed to read file",
            code: result.errorCode
          })
        }
        return null
      }
      if (!acceptWorkspaceFile(result)) return null
      writeWorkspaceFilePreviewCache(cacheKey, result, workspaceKey)
      return result
    },
    [acceptWorkspaceFile, displayPath, lane, previewSourceForPath, sourceCachePrefix, transport, workspaceKey]
  )

  const loadTextPreview = useCallback(
    async (
      offset: number,
      generation: number,
      requestToken: string,
      allowCache: boolean
    ): Promise<WorkspaceFilePreviewTextResult | null> => {
      const first = await loadTextPage(offset, generation, requestToken, allowCache)
      if (!first || generation !== generationRef.current) return null

      const result =
        webSourceLike || TextPreview
          ? await assembleBoundedTextPreview(
              first,
              (nextOffset) => loadTextPage(nextOffset, generation, requestToken, allowCache),
              {
                maxBytes: textPreviewReadBudget?.maxBytes ?? WEB_SOURCE_PREVIEW_MAX_BYTES,
                maxPages: textPreviewReadBudget?.maxPages ?? WEB_SOURCE_PREVIEW_MAX_PAGES
              }
            )
          : first
      return generation === generationRef.current ? result : null
    },
    [loadTextPage, webSourceLike, TextPreview, textPreviewReadBudget]
  )
  // Changing the tool display alone keeps the currently visible page.
  const getSavedTextPage = useEffectEvent(() => {
    if (!restoreReadingPositionOnLoad && readingPosition) readingPosition.page = undefined
    return readingPosition?.page
  })

  useEffect(() => {
    const generation = generationRef.current + 1
    generationRef.current = generation
    pendingWorkspaceChanges.current = workspaceKey === undefined ? null : new Set()
    const requestToken = createRequestToken()
    requestTokenRef.current = requestToken
    dependencyBudgetRef.current = {
      htmlRequests: 0,
      htmlBytes: 0,
      htmlReads: new Map<string, Promise<string | null>>(),
      imageRequests: 0,
      imageBytes: 0
    }
    let releasedMediaUrl: string | null = null

    setError(null)
    setTextPage(null)
    setMedia(null)
    setPageLocations([FIRST_TEXT_PAGE])
    setPageIndex(0)
    setIsLoading(true)
    const forceReload = reloadToken !== undefined || workspaceReloadToken > 0
    if (forceReload) clearWorkspaceFilePreviewCachePrefix(sourceCachePrefix)

    void (async () => {
      try {
        if (!externalFullPath && !threadId) {
          setError({ message: "Missing thread id for workspace file preview" })
          return
        }
        if (isOffice) {
          const previewSource = await previewSourceForPath(displayPath)
          if (generation !== generationRef.current) return
          // Keep structured payloads out of the ordinary text-only preview cache.
          const result = await transport.readFilePreview({
            source: previewSource,
            lane,
            requestToken,
            officePreview: true
          })
          if (generation !== generationRef.current) return
          if (!result.success) {
            if (!result.cancelled) setError({ message: result.error, code: result.errorCode })
            return
          }
          if (!result.office) {
            setError({ message: "当前应用进程尚不支持 Office 预览，请保存原文件查看" })
            return
          }
          if (acceptWorkspaceFile(result)) setTextPage(result)
        } else if (isBinary) {
          const previewSource = await previewSourceForPath(displayPath)
          if (generation !== generationRef.current) return
          const result = await transport.openMediaPreview({
            source: previewSource,
            lane,
            requestToken,
            mimeType: fileTypeInfo.mimeType
          })
          if (generation !== generationRef.current || (result.success && !acceptWorkspaceFile(result))) {
            if (result.success && result.previewUrl) {
              void transport.releaseFilePreview({ previewUrl: result.previewUrl })
            }
            return
          }
          if (!result.success) {
            if (!result.cancelled) {
              setError({
                message: result.error || "Failed to read file",
                code: result.errorCode
              })
            }
            return
          }
          releasedMediaUrl = result.previewUrl
          setMedia(result)
        } else {
          const saved = getSavedTextPage()
          const offset = saved?.locations[saved.index].offset ?? 0
          let result = await loadTextPreview(offset, generation, requestToken, !forceReload)
          if (generation !== generationRef.current) return
          if (saved && !matchesTextPageVersion(saved, result)) {
            // Stored byte offsets and line numbers are valid only for the version that produced them.
            if (readingPosition) readingPosition.page = undefined
            if (offset) {
              setError(null)
              result = await loadTextPreview(0, generation, requestToken, !forceReload)
            }
          } else if (saved) {
            setPageLocations(saved.locations)
            setPageIndex(saved.index)
          }
          if (result && generation === generationRef.current) {
            if (readingPosition && !readingPosition.page) {
              readingPosition.scroll.top = 0
              readingPosition.scroll.left = 0
              readingPosition.page = {
                locations: [FIRST_TEXT_PAGE], index: 0, size: result.size, modifiedAt: result.modified_at
              }
            }
            setTextPage(result)
          }
        }
      } catch (caught) {
        if (generation === generationRef.current) {
          setError(normalizeFilePreviewError(caught))
        }
      } finally {
        if (generation === generationRef.current) {
          pendingWorkspaceChanges.current = null
          setIsLoading(false)
        }
      }
    })()

    return () => {
      pendingWorkspaceChanges.current = null
      if (generationRef.current === generation) generationRef.current += 1
      void transport.cancelFilePreview({ lanePrefix: lane, requestToken })
      if (releasedMediaUrl) {
        void transport.releaseFilePreview({ previewUrl: releasedMediaUrl })
      }
    }
  }, [
    acceptWorkspaceFile,
    externalFullPath,
    externalPreviewGrant,
    fileTypeInfo.mimeType,
    isBinary,
    lane,
    loadTextPreview,
    isOffice,
    displayPath,
    previewSourceForPath,
    readingPosition,
    reloadToken,
    sourceCachePrefix,
    threadId,
    transport,
    workspaceKey,
    workspaceReloadToken
  ])

  const navigateToPage = useCallback(
    async (nextIndex: number, nextPages: TextPageLocation[]): Promise<void> => {
      const generation = generationRef.current
      const requestToken = requestTokenRef.current
      dependencyBudgetRef.current = {
        htmlRequests: 0,
        htmlBytes: 0,
        htmlReads: new Map<string, Promise<string | null>>(),
        imageRequests: 0,
        imageBytes: 0
      }
      void transport.cancelFilePreview({
        lanePrefix: `${lane}:html`,
        requestToken
      })
      void transport.cancelFilePreview({
        lanePrefix: `${lane}:image`,
        requestToken
      })
      setIsLoading(true)
      setError(null)
      try {
        const result = await loadTextPreview(nextPages[nextIndex].offset, generation, requestToken, true)
        if (generation !== generationRef.current) return
        if (readingPosition?.page && !matchesTextPageVersion(readingPosition.page, result)) {
          reloadWorkspaceFile(true)
          return
        }
        if (!result) return
        if (readingPosition) {
          readingPosition.scroll.top = 0
          readingPosition.scroll.left = 0
          readingPosition.page = {
            locations: nextPages, index: nextIndex, size: result.size, modifiedAt: result.modified_at
          }
        }
        setTextPage(result)
        setPageLocations(nextPages)
        setPageIndex(nextIndex)
      } catch (caught) {
        if (generation === generationRef.current) {
          setError(normalizeFilePreviewError(caught))
        }
      } finally {
        if (generation === generationRef.current) setIsLoading(false)
      }
    },
    [lane, loadTextPreview, readingPosition, reloadWorkspaceFile, transport]
  )

  const showNextPage = useCallback((): void => {
    if (!textPage?.hasMore || textPage.nextOffset === null) return
    const nextIndex = pageIndex + 1
    const nextPages = pageLocations.slice(0, nextIndex)
    // A byte-limited page can end halfway through its last line.
    const lineBreaks = textPage.lineCount - Number(textPage.lineCount > 0 && !textPage.content.endsWith("\n"))
    nextPages.push({
      offset: textPage.nextOffset,
      firstLineNumber: pageLocations[pageIndex].firstLineNumber + lineBreaks
    })
    void navigateToPage(nextIndex, nextPages)
  }, [navigateToPage, pageIndex, pageLocations, textPage])

  const showPreviousPage = useCallback((): void => {
    if (pageIndex <= 0) return
    void navigateToPage(pageIndex - 1, pageLocations)
  }, [navigateToPage, pageIndex, pageLocations])

  const readHtmlDependencyFile = useCallback(
    async (resolvedPath: string): Promise<string | null> => {
      const generation = generationRef.current
      const budget = dependencyBudgetRef.current
      const cached = budget.htmlReads.get(resolvedPath)
      if (cached) return cached
      if (budget.htmlRequests >= MAX_HTML_DEPENDENCY_REQUESTS) return null
      budget.htmlRequests += 1
      const dependencyLane = `${lane}:html:${shortPathHash(resolvedPath)}`
      const readPage = async (offset: number): Promise<WorkspaceFilePreviewTextResult | null> => {
        const previewSource = await previewSourceForPath(resolvedPath)
        if (generation !== generationRef.current) return null
        const result = await transport.readFilePreview({
          source: previewSource,
          offset,
          lane: dependencyLane,
          requestToken: requestTokenRef.current
        })
        return generation === generationRef.current && result.success ? result : null
      }
      const loadDependency = async (): Promise<string | null> => {
        const first = await readPage(0)
        if (!first) return null
        const result = await assembleBoundedTextPreview(first, readPage, {
          maxBytes: MAX_HTML_DEPENDENCY_BYTES,
          maxPages: WEB_SOURCE_PREVIEW_MAX_PAGES
        })
        if (
          generation !== generationRef.current ||
          result.truncated ||
          budget.htmlBytes + result.contentBytes > MAX_HTML_DEPENDENCY_BYTES
        ) {
          return null
        }
        budget.htmlBytes += result.contentBytes
        return result.content
      }
      // Reopening the sandbox must not consume the file generation's bounded budget again.
      const pending = loadDependency().catch(() => null)
      budget.htmlReads.set(resolvedPath, pending)
      return pending
    },
    [lane, previewSourceForPath, transport]
  )

  // Markdown images receive a short-lived protocol URL, never a base64 IPC payload.
  const readBinaryDependencyFile = useCallback(
    async (resolvedPath: string): Promise<string | null> => {
      const generation = generationRef.current
      const budget = dependencyBudgetRef.current
      if (budget.imageRequests >= MAX_MARKDOWN_IMAGE_REQUESTS) return null
      budget.imageRequests += 1
      const previewSource: WorkspaceFilePreviewSource = botDeliveryImage
        ? { threadId: botDeliveryImage.threadId, filePath: resolvedPath, workspacePathKind: "absolute" }
        : await previewSourceForPath(resolvedPath)
      if (generation !== generationRef.current) return null
      const result = await transport.openMediaPreview({
        source: previewSource,
        ...(botDeliveryImage ? { botDeliveryImage } : {}),
        lane: `${lane}:image:${shortPathHash(resolvedPath)}`,
        requestToken: requestTokenRef.current
      })
      if (generation !== generationRef.current) {
        if (result.success && result.previewUrl) {
          void transport.releaseFilePreview({ previewUrl: result.previewUrl })
        }
        return null
      }
      if (!result.success) return null
      if (!result.inlineAllowed && result.previewUrl) {
        void transport.releaseFilePreview({ previewUrl: result.previewUrl })
        return null
      }
      if (budget.imageBytes + result.size > MAX_MARKDOWN_IMAGE_SOURCE_BYTES) {
        if (result.previewUrl) {
          void transport.releaseFilePreview({ previewUrl: result.previewUrl })
        }
        return null
      }
      budget.imageBytes += result.size
      return result.previewUrl
    },
    [botDeliveryImage, lane, previewSourceForPath, transport]
  )

  if (isLoading) {
    return (
      <div className="flex flex-1 items-center justify-center text-muted-foreground">
        <Loader2 className="size-6 animate-spin mr-2" />
        <span>Loading file...</span>
      </div>
    )
  }

  if (error) {
    const friendlyError = formatFilePreviewError(error)
    return (
      <div className="flex flex-1 h-full min-h-0 items-center justify-center p-6">
        <div className="w-full max-w-[560px] rounded-2xl border border-border/60 bg-muted/20 px-5 py-4 shadow-sm">
          <div className="flex flex-col items-center gap-3 text-center">
            <div className="mt-0.5 rounded-lg bg-status-critical/10 p-2 text-status-critical">
              <AlertCircle className="size-4" />
            </div>
            <div className="min-w-0 flex-1 space-y-2">
              <div className="text-sm font-semibold text-foreground">{friendlyError.title}</div>
              <div className="text-sm text-muted-foreground leading-6">
                {friendlyError.description}
              </div>
              {friendlyError.detail ? (
                <div className="text-xs text-muted-foreground/90 leading-5">
                  {friendlyError.detail}
                </div>
              ) : null}
              {friendlyError.missingPath ? (
                <div className="rounded-md border border-border/60 bg-background/80 px-3 py-2 text-xs text-muted-foreground break-all text-left">
                  路径：{friendlyError.missingPath}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    )
  }

  if (!textPage && !media) {
    return (
      <div className="flex flex-1 items-center justify-center text-muted-foreground">
        <FileCode className="size-6 mr-2" />
        <span>No content</span>
      </div>
    )
  }

  if (media) {
    const mediaPreviewUrl = media.previewUrl
    if (!media.inlineAllowed || !mediaPreviewUrl) {
      return (
        <BinaryFileViewer
          filePath={displayPath}
          size={media.size}
          reason={media.inlineBlockedReason}
        />
      )
    }
    if (fileTypeInfo.type === "image") {
      return <ImageViewer filePath={displayPath} sourceUrl={mediaPreviewUrl} />
    }
    if (fileTypeInfo.type === "video" || fileTypeInfo.type === "audio") {
      return (
        <MediaViewer
          filePath={displayPath}
          sourceUrl={mediaPreviewUrl}
          mimeType={media.mimeType}
          mediaType={fileTypeInfo.type}
        />
      )
    }
    if (fileTypeInfo.type === "pdf") {
      return <PDFViewer filePath={displayPath} sourceUrl={mediaPreviewUrl} />
    }
    return <BinaryFileViewer filePath={displayPath} size={media.size} />
  }

  if (textPage?.office && isOffice) {
    return <OfficePreview preview={textPage.office} filePath={displayPath} />
  }

  const content = textPage?.content ?? ""
  const previewKind = textPreviewKind({
    markdownLike,
    htmlLike,
    allowHtmlRender,
    previewMode,
    truncated: textPage?.truncated ?? false
  })
  let body: React.JSX.Element
  if (previewKind === "markdown" && !(showSourceLineNumbers && previewMode === "source")) {
    body = (
      <div ref={readingPosition ? markdownViewport : undefined} className="h-full min-h-0 overflow-y-auto right-panel-scroll">
        <MarkdownPreview
          content={content}
          path={externalFullPath && !botDeliveryImage ? displayPath : (markdownBasePath ?? displayPath)}
          nativeWorkspacePaths={Boolean(nativeWorkspacePaths && workspacePathKind === "absolute" &&
            !externalFullPath && !knowledgeBaseId && !markdownBasePath && !botDelivery)}
          showHeader={false}
          showModeToggle={false}
          viewMode={previewMode}
          botDelivery={botDelivery || Boolean(externalFullPath && botDeliveryMarkdown && botDeliveryMarkdown.threadId === threadId)}
          whiteBackground
          className="markdown-preview"
          readBinaryFile={readBinaryDependencyFile}
          readHtmlFile={readHtmlDependencyFile}
        />
      </div>
    )
  } else if (previewKind === "html") {
    if (!threadId || botDelivery) {
      body = (
        <HtmlPreview
          content={content}
          path={displayPath}
          fillHeight
          showHeader={false}
          showModeToggle={false}
          viewMode="preview"
          readDependencyFile={readHtmlDependencyFile}
        />
      )
    } else {
      body = (
        <HtmlPreviewWithVisualEdit
          threadId={threadId}
          content={content}
          displayPath={displayPath}
          fillHeight
          viewMode="preview"
          readDependencyFile={readHtmlDependencyFile}
        />
      )
    }
  } else if (TextPreview && !textPage?.truncated) {
    body = <TextPreview content={content} filePath={displayPath} />
  } else {
    body = (
      <CodeViewer
        filePath={displayPath}
        content={content}
        showLineNumbers={showSourceLineNumbers}
        firstLineNumber={pageLocations[pageIndex].firstLineNumber}
        scrollPosition={readingPosition?.scroll}
      />
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {textPage?.truncated ? (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-status-warning/30 bg-status-warning/10 px-3 py-2 text-xs text-muted-foreground">
          <span>
            {htmlLike ? "HTML 文件过大，源码按页预览" : "大文件按页预览"} · 第 {pageIndex + 1} 页 ·
            文件 {formatBytes(textPage.size)}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={pageIndex <= 0}
              onClick={showPreviousPage}
              className="inline-flex items-center gap-1 rounded px-2 py-1 hover:bg-background-interactive disabled:opacity-40"
            >
              <ChevronLeft className="size-3" />
              上一页
            </button>
            <button
              type="button"
              disabled={!textPage.hasMore}
              onClick={showNextPage}
              className="inline-flex items-center gap-1 rounded px-2 py-1 hover:bg-background-interactive disabled:opacity-40"
            >
              下一页
              <ChevronRight className="size-3" />
            </button>
          </div>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{body}</div>
    </div>
  )
}
