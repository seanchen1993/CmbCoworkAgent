import { memo, useState, useCallback, useEffect, useMemo, type ComponentPropsWithoutRef } from "react"
import ReactMarkdown, { defaultUrlTransform, type Components, type ExtraProps } from "react-markdown"
import type { Root, RootContent } from "mdast"
import remarkGfm from "remark-gfm"
import remarkBreaks from "remark-breaks"
import rehypeHighlight from "rehype-highlight"
import { Copy, Check, FolderOpen, Eye, Code2, ChevronDown, ChevronUp } from "lucide-react"
import { cn } from "@/lib/utils"
import { remarkBotAutolinks } from "@/lib/bot-autolink-remark"

const REMARK_PLUGINS = [remarkGfm, remarkBreaks]
const BOT_DELIVERY_REMARK_PLUGINS = [...REMARK_PLUGINS, () => remarkBotAutolinks({ originInProseOnly: true })]
const REHYPE_PLUGINS = [rehypeHighlight]
const ALLOW_BLOB_URL_TRANSFORM = (url: string): string =>
  url.startsWith("blob:") ? url : defaultUrlTransform(url)

// Toolbar and layout updates can rerender the viewer without changing its Markdown.
const MarkdownBody = memo(ReactMarkdown)

interface MarkdownPreviewProps {
  content: string
  path?: string
  className?: string
  showHeader?: boolean
  showModeToggle?: boolean
  defaultExpanded?: boolean
  whiteBackground?: boolean
  viewMode?: "preview" | "source"
  botDelivery?: boolean
  nativeWorkspacePaths?: boolean
  /**
   * 读取本地图片（相对路径已解析为可读路径），返回 base64 内容。
   * 未提供时本地相对路径图片按原样渲染（一般会裂图）。
   */
  readBinaryFile?: (resolvedPath: string) => Promise<string | null>
  /** 读取本地 HTML 文件内容，用于在 Markdown 预览中以内嵌沙箱渲染。 */
  readHtmlFile?: (resolvedPath: string) => Promise<string | null>
  /** 打开 Markdown 中指向本地文件的相对链接。 */
  onOpenLocalFile?: (resolvedPath: string) => void
  /** 允许调用方生成的内存 Blob URL；默认仍使用 react-markdown 的安全协议白名单。 */
  allowBlobUrls?: boolean
}

/**
 * 仅完整地址（http/https/mailto）允许跳转。
 * 相对路径、盘符路径（D:/）、锚点等非完整地址一律不跳转。
 */
function isExternalHref(href: string | undefined): href is string {
  if (!href) return false
  try {
    const url = new URL(href)
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:"
  } catch {
    return false
  }
}

// Keep relative destinations inert. Delivery links open through the app's
// external-window handler so they cannot replace the conversation.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function MarkdownLink({ node: _node, href, children, openInBrowser, ...props }:
  ComponentPropsWithoutRef<"a"> & ExtraProps & { openInBrowser?: boolean }) {
  if (!isExternalHref(href)) return <span {...props}>{children}</span>
  return (
    <a href={href} {...props} {...(openInBrowser ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
      {children}
    </a>
  )
}

// Hoisted to module scope so prop identities stay stable across renders.
// Wide tables must scroll horizontally instead of overflowing the preview
// (same treatment as StreamingMarkdown).
const MARKDOWN_COMPONENTS: Components = {
  // `node` is destructured out so it isn't spread onto the DOM element.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  table({ node: _node, children, ...props }) {
    return (
      <div className="streaming-markdown-table-wrap">
        <table {...props}>{children}</table>
      </div>
    )
  },
  a: MarkdownLink
}
const BOT_DELIVERY_MARKDOWN_COMPONENTS: Components = {
  ...MARKDOWN_COMPONENTS,
  a: props => <MarkdownLink {...props} openInBrowser />
}

// 常见图片扩展名 -> MIME，用于把 base64 拼成 data URL。
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif"
}

function hasProtocol(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value) || value.startsWith("//")
}

function stripQueryAndHash(value: string): string {
  const queryIndex = value.indexOf("?")
  const hashIndex = value.indexOf("#")
  let end = value.length
  if (queryIndex >= 0) end = Math.min(end, queryIndex)
  if (hashIndex >= 0) end = Math.min(end, hashIndex)
  return value.slice(0, end)
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * 把 markdown 文件里的相对图片路径解析为可读取的路径。
 * - mdPath 为绝对路径时返回绝对路径（外部文件由 main 签发的 grant 约束）；
 * - mdPath 为工作区相对路径时返回工作区相对路径（走 readBinaryFile）。
 * 支持 `./`、`../`、子目录；越界（`..` 超出根）时收敛到根。
 */
type NativeImagePaths = "posix-encoded" | "windows-unc" | undefined

function resolveMarkdownImagePath(mdPath: string, src: string, nativeImagePaths: NativeImagePaths): string | null {
  const raw = stripQueryAndHash(src.trim())
  if (!raw || raw.startsWith("#") || raw.startsWith("/")) return null
  if (hasProtocol(raw)) return null

  const decoded = safeDecodeUri(raw)
  const normalized = nativeImagePaths === "posix-encoded" ? decoded : decoded.replace(/\\/g, "/")
  if (!normalized) return null

  const nativePosixPath = mdPath.startsWith("/") && !mdPath.startsWith("//") && window.electron?.process?.platform !== "win32"
  const mdNormalized = nativePosixPath ? mdPath : mdPath.replace(/\\/g, "/")
  // 绝对路径（/xxx）需要保留前导 `/`，拼回结果时补上。
  const isAbsolute = mdNormalized.startsWith("/")
  const segments = mdNormalized.split("/")
  segments.pop() // 去掉 md 文件名，剩下的都是目录段
  const baseSegments = segments.filter(Boolean)

  for (const segment of normalized.split("/")) {
    if (!segment || segment === ".") continue
    if (segment === "..") {
      baseSegments.pop()
      continue
    }
    baseSegments.push(segment)
  }

  let resolved = baseSegments.join("/")
  if (isAbsolute) resolved = (nativeImagePaths === "windows-unc" ? "//" : "/") + resolved
  return resolved || null
}

// remark-rehype encodes a raw backslash as %5C. Keep legacy relative separators
// distinct from explicit filename escapes before that conversion happens.
function remarkLegacyImageSeparators() {
  return (tree: Root) => {
    function walk(node: Root | RootContent) {
      // A local relative definition can be shared with a link, which renders
      // as a span. Leave external and absolute destinations untouched.
      if ((node.type === "image" || node.type === "definition") &&
          !node.url.startsWith("/") && !node.url.startsWith("\\") && !hasProtocol(node.url)) {
        node.url = node.url.replace(/\\/g, "/")
      }
      if ("children" in node) for (const child of node.children) walk(child)
    }
    walk(tree)
  }
}

const NATIVE_POSIX_REMARK_PLUGINS = [...REMARK_PLUGINS, remarkLegacyImageSeparators]

function MarkdownImage({
  src,
  alt,
  mdPath,
  nativeImagePaths,
  readBinaryFile,
  ...props
}: {
  src?: string
  alt?: string
  mdPath: string
  nativeImagePaths: NativeImagePaths
  readBinaryFile?: (resolvedPath: string) => Promise<string | null>
} & React.ImgHTMLAttributes<HTMLImageElement>): React.JSX.Element {
  const [loadedImage, setLoadedImage] = useState<{ src: string; url: string } | null>(null)
  const directUrl = src && (hasProtocol(src) || src.startsWith("data:")) ? src : undefined

  useEffect(() => {
    let cancelled = false
    if (!src) return

    // 远程/内联图片直接渲染，无需本地读取。
    if (hasProtocol(src) || src.startsWith("data:")) return
    if (!readBinaryFile) return

    const resolved = resolveMarkdownImagePath(mdPath, src, nativeImagePaths)
    if (!resolved) return

    readBinaryFile(resolved)
      .then((base64) => {
        if (cancelled || !base64) return
        if (hasProtocol(base64) || base64.startsWith("data:")) {
          setLoadedImage({ src, url: base64 })
          return
        }
        const ext = resolved.split(".").pop()?.toLowerCase() ?? ""
        const mime = IMAGE_MIME_BY_EXT[ext] ?? "image/png"
        setLoadedImage({ src, url: `data:${mime};base64,${base64}` })
      })
      .catch(() => {})

    return () => {
      cancelled = true
    }
  }, [src, mdPath, nativeImagePaths, readBinaryFile])

  const loadedUrl = loadedImage && loadedImage.src === src ? loadedImage.url : undefined
  return <img src={directUrl ?? loadedUrl ?? src ?? ""} alt={alt ?? ""} {...props} />
}

function MarkdownHtml({
  path,
  label,
  readHtmlFile
}: {
  path: string
  label: React.ReactNode
  readHtmlFile: (resolvedPath: string) => Promise<string | null>
}): React.JSX.Element {
  const [loaded, setLoaded] = useState<{
    path: string
    html: string | null
    failed: boolean
  } | null>(null)

  useEffect(() => {
    let cancelled = false
    void readHtmlFile(path)
      .then((content) => {
        if (cancelled) return
        setLoaded({ path, html: content, failed: content === null })
      })
      .catch(() => {
        if (!cancelled) setLoaded({ path, html: null, failed: true })
      })
    return () => {
      cancelled = true
    }
  }, [path, readHtmlFile])

  const current = loaded?.path === path ? loaded : null

  return (
    <span className="my-4 block overflow-hidden rounded-lg border border-border bg-white not-prose">
      <span className="block border-b border-border bg-muted/40 px-3 py-2 text-xs font-medium text-foreground">
        {label}
      </span>
      {current?.failed ? (
        <span className="flex h-32 items-center justify-center text-sm text-destructive">
          HTML 加载失败
        </span>
      ) : !current ? (
        <span className="flex h-32 items-center justify-center text-sm text-muted-foreground">
          正在加载 HTML
        </span>
      ) : (
        <iframe
          title={typeof label === "string" ? label : "HTML 预览"}
          srcDoc={current.html ?? ""}
          sandbox=""
          loading="lazy"
          className="block h-[360px] w-full border-0 bg-white"
        />
      )}
    </span>
  )
}

export function MarkdownPreview({
  content,
  path,
  className,
  showHeader = true,
  showModeToggle = true,
  defaultExpanded = true,
  whiteBackground = false,
  viewMode,
  readBinaryFile,
  readHtmlFile,
  onOpenLocalFile,
  botDelivery = false,
  nativeWorkspacePaths = false,
  allowBlobUrls = false
}: MarkdownPreviewProps) {
  const [copySuccess, setCopySuccess] = useState(false)
  const [isExpanded, setIsExpanded] = useState(defaultExpanded)
  const [internalViewMode, setInternalViewMode] = useState<"preview" | "source">("preview")
  const currentViewMode = viewMode ?? internalViewMode
  let nativeImagePaths: NativeImagePaths
  if (nativeWorkspacePaths && path && !botDelivery) {
    const windows = window.electron?.process?.platform === "win32"
    if (windows && /^[/\\]{2}/.test(path)) nativeImagePaths = "windows-unc"
    if (!windows && path.startsWith("/") && !path.startsWith("//") && /%5c/i.test(content)) {
      nativeImagePaths = "posix-encoded"
    }
  }
  const remarkPlugins = botDelivery ? BOT_DELIVERY_REMARK_PLUGINS
    : nativeImagePaths === "posix-encoded" && content.includes("\\") ? NATIVE_POSIX_REMARK_PLUGINS
      : REMARK_PLUGINS

  // img 需要访问当前文件的 path 和读取回调，无法用模块级常量组件，按实例组装。
  const markdownComponents = useMemo<Components>(
    () => ({
      ...(botDelivery ? BOT_DELIVERY_MARKDOWN_COMPONENTS : MARKDOWN_COMPONENTS),
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      a({ node: _node, href, children, ...props }) {
        if (isExternalHref(href)) {
          return (
            <MarkdownLink href={href} openInBrowser={botDelivery} {...props}>
              {children}
            </MarkdownLink>
          )
        }
        const resolvedPath = href && path ? resolveMarkdownImagePath(path, href, nativeImagePaths) : null
        if (resolvedPath && /\.html?$/i.test(stripQueryAndHash(resolvedPath)) && readHtmlFile) {
          return <MarkdownHtml path={resolvedPath} label={children} readHtmlFile={readHtmlFile} />
        }
        if (resolvedPath && onOpenLocalFile) {
          return (
            <button
              type="button"
              className="cursor-pointer border-0 bg-transparent p-0 text-primary underline underline-offset-2 hover:text-primary/80"
              onClick={() => onOpenLocalFile(resolvedPath)}
            >
              {children}
            </button>
          )
        }
        return <span {...props}>{children}</span>
      },
      // `node` is destructured out so it isn't spread onto the DOM element.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      img({ node: _node, src, alt, ...props }) {
        return (
          <MarkdownImage
            src={src}
            alt={alt}
            mdPath={path ?? ""}
            nativeImagePaths={nativeImagePaths}
            readBinaryFile={readBinaryFile}
            {...props}
          />
        )
      }
    }),
    [botDelivery, nativeImagePaths, onOpenLocalFile, path, readBinaryFile, readHtmlFile]
  )

  const toggleExpanded = useCallback(() => {
    setIsExpanded(!isExpanded)
  }, [isExpanded])

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(content)
      setCopySuccess(true)
      setTimeout(() => setCopySuccess(false), 2000)
    } catch (err) {
      console.error("Failed to copy:", err)
    }
  }, [content])

  const handleOpenFolder = useCallback(async () => {
    if (!path) return

    try {
      const normalizedPath = path.replace(/\\/g, "/")
      const folderPath = normalizedPath.split("/").slice(0, -1).join("/") || "."
      const platform = await window.electron.ipcRenderer.invoke("get-platform")

      if (platform === "win32") {
        const windowsPath = folderPath.replace(/\//g, "\\")
        await window.electron.ipcRenderer.invoke("open-folder", windowsPath)
      } else {
        await window.electron.ipcRenderer.invoke("open-folder", folderPath)
      }
    } catch (error) {
      console.error("Failed to open folder:", error)
    }
  }, [path])

  const modeToggle = (
    <div className="inline-flex items-center rounded-md border border-border bg-background-elevated">
      <button
        type="button"
        onClick={() => setInternalViewMode("preview")}
        aria-pressed={currentViewMode === "preview"}
        className={cn(
          "px-2 py-1 text-xs transition-colors",
          currentViewMode === "preview"
            ? "bg-background-interactive text-foreground"
            : "text-muted-foreground hover:text-foreground"
        )}
      >
        预览
      </button>
      <button
        type="button"
        onClick={() => setInternalViewMode("source")}
        aria-pressed={currentViewMode === "source"}
        className={cn(
          "border-l border-border px-2 py-1 text-xs transition-colors",
          currentViewMode === "source"
            ? "bg-background-interactive text-foreground"
            : "text-muted-foreground hover:text-foreground"
        )}
      >
        源码
      </button>
    </div>
  )

  return (
    <div className={cn("w-full", className)}>
      {/* 简化的头部 */}
      {showHeader && (
        <div className="flex items-center justify-between gap-2 border-b border-border bg-background-interactive p-3">
          <div className="flex items-center gap-2">
            <button
              onClick={toggleExpanded}
              className="rounded p-1 text-muted-foreground hover:bg-background-elevated hover:text-foreground"
              title={isExpanded ? "收起预览" : "展开预览"}
            >
              {isExpanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>
            {currentViewMode === "preview" ? (
              <Eye className="h-4 w-4 text-muted-foreground" />
            ) : (
              <Code2 className="h-4 w-4 text-muted-foreground" />
            )}
            <span className="text-sm font-medium">
              Markdown{currentViewMode === "preview" ? "预览" : "源码"}
            </span>
            {path && (
              <span className="font-mono text-xs text-muted-foreground">
                {path.split(/[/\\]/).pop()}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {showModeToggle ? modeToggle : null}
            <button
              onClick={handleCopy}
              className="rounded p-1.5 text-muted-foreground hover:bg-background-elevated hover:text-foreground"
              title="复制内容"
            >
              {copySuccess ? (
                <Check className="h-4 w-4 text-green-500" />
              ) : (
                <Copy className="h-4 w-4" />
              )}
            </button>
            {path && (
              <button
                onClick={handleOpenFolder}
                className="rounded p-1.5 text-muted-foreground hover:bg-background-elevated hover:text-foreground"
                title="打开文件夹"
              >
                <FolderOpen className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      )}
      {!showHeader && showModeToggle && (
        <div
          className={cn(
            "flex items-center justify-end border-b border-border p-2",
            whiteBackground ? "bg-background-elevated" : "bg-background-interactive"
          )}
        >
          {modeToggle}
        </div>
      )}

      {/* 简化的内容区域 */}
      {isExpanded ? (
        currentViewMode === "preview" ? (
          <div
            className={`markdown-preview max-w-none p-6 ${whiteBackground ? "bg-background-elevated prose prose-gray dark:prose-invert" : "prose prose-gray dark:prose-invert"}`}
          >
            <div className="streaming-markdown text-sm leading-relaxed overflow-auto">
              <MarkdownBody
                components={markdownComponents}
                rehypePlugins={REHYPE_PLUGINS}
                remarkPlugins={remarkPlugins}
                urlTransform={allowBlobUrls ? ALLOW_BLOB_URL_TRANSFORM : defaultUrlTransform}
              >
                {content ?? ""}
              </MarkdownBody>
            </div>
          </div>
        ) : (
          <div
            className={cn(
              "p-4",
              whiteBackground ? "bg-background-elevated" : "bg-background-interactive"
            )}
          >
            <pre className="overflow-x-auto whitespace-pre font-mono text-xs leading-relaxed text-foreground">
              {content ?? ""}
            </pre>
          </div>
        )
      ) : (
        <div className="bg-background-interactive px-4 py-2 text-sm text-muted-foreground">
          <div className="truncate">
            {content.split("\n")[0] ||
              (currentViewMode === "preview" ? "Markdown 内容已收起..." : "Markdown 源码已收起...")}
          </div>
        </div>
      )}
    </div>
  )
}

export default MarkdownPreview
