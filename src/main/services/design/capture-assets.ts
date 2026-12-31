import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { parse, serialize, type DefaultTreeAdapterMap } from "parse5"
import type { CssNode, StringNode, Url } from "css-tree"
import type { DesignImportWarning } from "../../../shared/design-url-import"

type HtmlNode = DefaultTreeAdapterMap["node"]
type HtmlElement = DefaultTreeAdapterMap["element"]
interface AssetContent {
  content: Buffer
  mime: string
  finalUrl: string
}

const imagePlaceholder =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/%3E"

function rasterMime(content: Buffer): string | undefined {
  const header = content.subarray(0, 14)
  if (header.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png"
  if (header.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg"
  if (/^GIF8[79]a/.test(header.toString("latin1"))) return "image/gif"
  if (header.toString("latin1", 0, 4) === "RIFF" && header.toString("latin1", 8, 12) === "WEBP")
    return "image/webp"
  if (
    header.toString("latin1", 4, 8) === "ftyp" &&
    ["avif", "avis"].includes(header.toString("latin1", 8, 12))
  )
    return "image/avif"
  if (header.length >= 6 && header.readUInt32BE(0) === 0x00000100 && header.readUInt16LE(4) > 0)
    return "image/x-icon"
  if (
    header.length === 14 &&
    header.toString("latin1", 0, 2) === "BM" &&
    header.readUInt32LE(6) === 0
  )
    return "image/bmp"
  return undefined
}

export interface CaptureAssetOptions {
  html: string
  frames?: Array<{ id: string; html: string; url: string; baseUrl?: string }>
  pageUrl: string
  directory: string
  signal: AbortSignal
  fetch: (url: string, init: RequestInit) => Promise<Response>
  readBlob?: (url: string, frameId?: string) => Promise<string | null>
  bestEffortStylesheets?: boolean
  preferSessionCache?: boolean
  optionalBudgetMs?: number
  onProgress?: (counts: { completed: number; total: number }) => void
  limits?: { count?: number; perFile?: number; total?: number }
}

/** Avoid persisting signed query strings, credentials or URL fragments in diagnostics. */
export function capturePublicUrl(value: string): string {
  try {
    const url = new URL(value)
    return `${url.origin}${url.pathname}`
  } catch {
    return "未知资源"
  }
}

type AssetPriority = "stylesheet" | "high" | "optional"

interface AssetBinding {
  value: string
  base: string
  owner: string
  priority: AssetPriority
  image?: boolean
  parent?: string
  replace: (file: string | null) => void
  asset?: { task: AssetTask; hash: string }
}

interface PreparedCss {
  bindings: AssetBinding[]
  render: () => string
}

interface AssetTask {
  url: URL
  owner: string
  priority: AssetPriority
  image: boolean
  other: boolean
  content?: Promise<AssetContent>
  stylesheet?: Promise<PreparedCss>
  saved?: Promise<string>
  settled?: boolean
}

class UnusableAssetError extends Error {}
class AssetLimitError extends Error {}

const extension = (mime: string) =>
  ({
    "text/css": ".css",
    "image/png": ".png",
    "image/apng": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/pjpeg": ".jpg",
    "image/gif": ".gif",
    "image/bmp": ".bmp",
    "image/x-ms-bmp": ".bmp",
    "image/svg+xml": ".svg",
    "image/webp": ".webp",
    "image/avif": ".avif",
    "image/x-icon": ".ico",
    "image/vnd.microsoft.icon": ".ico",
    "font/woff2": ".woff2",
    "font/woff": ".woff",
    "font/ttf": ".ttf",
    "font/otf": ".otf",
    "application/font-woff": ".woff"
  })[mime] ?? ".bin"

function usableImage({ content, mime }: AssetContent): boolean {
  return !!content.length && mime.startsWith("image/") && extension(mime) !== ".bin"
}

function cancelResponse(response: Response): void {
  void response.body?.cancel().catch(() => {})
}

async function waitForAsset<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let abort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
  })
  try {
    return await Promise.race([
      aborted,
      Promise.resolve().then(() => {
        signal.throwIfAborted()
        return run()
      })
    ])
  } finally {
    if (abort) signal.removeEventListener("abort", abort)
  }
}

function assetSource(url: URL): string {
  return url.protocol === "data:" || url.protocol === "blob:"
    ? "临时资源"
    : capturePublicUrl(url.href)
}

function publicAssetError(error: unknown, url?: URL): string {
  if (!(error instanceof Error)) return "下载失败"
  const message = url ? error.message.replaceAll(url.href, assetSource(url)) : error.message
  return message.replace(/https?:\/\/[^\s'"<>)（），,]*/g, capturePublicUrl)
}

export async function localizeCaptureAssets(options: CaptureAssetOptions): Promise<{
  html: string
  warnings: DesignImportWarning[]
  resources: Array<{ source: string; file: string; bytes: number }>
  frames?: Array<{ id: string; html: string }>
}> {
  const failure = new AbortController()
  const signal = AbortSignal.any([options.signal, failure.signal])
  const optional = new AbortController()
  const optionalSignal = AbortSignal.any([signal, optional.signal])
  const budgetExpired = new Error("非关键资源保存达到时间上限")
  const optionalDeadline = Date.now() + (options.optionalBudgetMs ?? Infinity)
  const frames = new Map((options.frames ?? []).map((frame) => [frame.id, frame]))
  if (frames.size > 32 || [...frames.keys()].some((id) => !/^f_\d+$/.test(id)))
    throw new Error("嵌入页面标识或数量无效")
  const warnings: DesignImportWarning[] = []
  const resources: Array<{ source: string; file: string; bytes: number }> = []
  const tasks = new Map<string, AssetTask>()
  const files = new Map<string, Promise<void>>()
  const dependencies = new Map<string, Set<string>>()
  const budgetSkipped = new Set<AssetTask>()
  const limit = {
    count: options.limits?.count ?? 500,
    perFile: options.limits?.perFile ?? 10 * 1024 * 1024,
    total: options.limits?.total ?? 50 * 1024 * 1024
  }
  const assetsDirectory = path.join(options.directory, "assets")
  let makeAssetsDirectory: Promise<string | undefined> | undefined
  let bytes = 0
  let completed = 0
  const report = () => options.onProgress?.({ completed, total: tasks.size })
  const settle = (task: AssetTask) => {
    if (task.settled) return
    task.settled = true
    completed++
    if (!signal.aborted) report()
  }
  const warn = (code: string, message: string) => {
    if (
      warnings.length < (options.optionalBudgetMs === undefined ? 80 : 79) &&
      !warnings.some((item) => item.code === code && item.message === message)
    )
      warnings.push({ code, message })
  }

  let active = 0
  const queue: Array<{ signal: AbortSignal; start: () => void; reject: (error: unknown) => void }> =
    []
  const pump = () => {
    // Synchronous parsing and microtasks can delay the cutoff timer.
    if (!optional.signal.aborted && Date.now() >= optionalDeadline) optional.abort(budgetExpired)
    if (optionalSignal.aborted) {
      for (let index = queue.length - 1; index >= 0; index--) {
        const item = queue[index]
        if (item.signal.aborted) {
          queue.splice(index, 1)
          item.reject(item.signal.reason)
        }
      }
    }
    while (active < 8 && queue.length) queue.shift()!.start()
  }

  const chargeBytes = (size: number, consumed: number) => {
    bytes += consumed
    if (size > limit.perFile || bytes > limit.total) throw new AssetLimitError("资源超出大小限制")
  }
  const readResponse = async (response: Response, requestSignal: AbortSignal) => {
    const reader = response.body?.getReader()
    if (!reader) return Buffer.alloc(0)
    const chunks: Buffer[] = []
    let size = 0
    const cancel = () => void reader.cancel().catch(() => {})
    requestSignal.addEventListener("abort", cancel, { once: true })
    try {
      requestSignal.throwIfAborted()
      while (true) {
        const next = await reader.read()
        requestSignal.throwIfAborted()
        if (next.done) break
        size += next.value.byteLength
        chargeBytes(size, next.value.byteLength)
        chunks.push(Buffer.from(next.value))
      }
    } catch (error) {
      cancel()
      throw error
    } finally {
      requestSignal.removeEventListener("abort", cancel)
      reader.releaseLock()
    }
    return Buffer.concat(chunks)
  }

  const checkMime = (mime: string, task: AssetTask) => {
    if (mime === "text/html" || /javascript|ecmascript/.test(mime))
      throw new UnusableAssetError("资源返回了页面或脚本")
    if (task.priority === "stylesheet" && mime !== "text/css")
      throw new UnusableAssetError("样式表返回的类型不是 CSS")
    // Only stylesheet references establish a CSS dependency graph.
    if (task.priority !== "stylesheet" && mime === "text/css")
      throw new UnusableAssetError("非样式表资源返回了 CSS")
  }
  const inferMime = (mime: string, content: Buffer) =>
    mime === "application/octet-stream" || mime === "text/plain"
      ? (rasterMime(content) ?? mime)
      : mime

  const download = async (task: AssetTask, requestSignal: AbortSignal): Promise<AssetContent> => {
    const url = task.url.href
    const frame = frames.get(task.owner)
    const attempt = async (cache?: RequestInit["cache"]): Promise<AssetContent> => {
      requestSignal.throwIfAborted()
      const response = await options.fetch(url, {
        signal: requestSignal,
        credentials: "include",
        referrer: frame?.baseUrl ?? frame?.url ?? options.pageUrl,
        referrerPolicy: "strict-origin-when-cross-origin",
        ...(cache ? { cache } : {})
      })
      try {
        requestSignal.throwIfAborted()
        if (!response.ok) throw new UnusableAssetError(`HTTP ${response.status}`)
        if (Number(response.headers.get("content-length")) > limit.perFile)
          throw new AssetLimitError("单项资源超出大小限制")
        const mime =
          response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ||
          "application/octet-stream"
        checkMime(mime, task)
        const content = await readResponse(response, requestSignal)
        return { content, mime: inferMime(mime, content), finalUrl: response.url || url }
      } catch (error) {
        cancelResponse(response)
        throw error
      }
    }
    if (!options.preferSessionCache) return attempt()
    try {
      const asset = await attempt("force-cache")
      if (task.priority !== "stylesheet" && task.image && !usableImage(asset))
        throw new UnusableAssetError("图片为空或返回的类型不受支持")
      return asset
    } catch (error) {
      requestSignal.throwIfAborted()
      if (error instanceof AssetLimitError) throw error
      if (
        error instanceof Error &&
        (error.name === "AbortError" ||
          error.name === "TimeoutError" ||
          /^net::ERR_(?:ABORTED|(?:CONNECTION_)?TIMED_OUT)$/.test(error.message))
      )
        throw error
      return attempt(error instanceof UnusableAssetError ? "reload" : "default")
    }
  }

  const loadAsset = (task: AssetTask): Promise<AssetContent> => {
    const critical = task.priority === "stylesheet"
    const taskSignal = critical ? signal : optionalSignal
    return (task.content ??= new Promise<AssetContent>((resolve, reject) => {
      const start = async () => {
        active++
        const seconds = critical ? 15 : 8
        const timeout = new AbortController()
        const timer = setTimeout(
          () => timeout.abort(new Error(`资源下载超时（${seconds} 秒）`)),
          seconds * 1000
        )
        const requestSignal = AbortSignal.any([taskSignal, timeout.signal])
        try {
          const asset = await waitForAsset(requestSignal, async () => {
            const { protocol, href } = task.url
            if (protocol === "http:" || protocol === "https:") return download(task, requestSignal)
            const data = protocol === "data:" ? href : await options.readBlob?.(href, task.owner)
            requestSignal.throwIfAborted()
            if (!data) throw new Error("临时资源无法读取")
            const match = data.match(/^data:([^;,]*)(;base64)?,([\s\S]*)$/i)
            if (!match) throw new Error("资源编码无效")
            const mime = match[1].trim().toLowerCase() || "application/octet-stream"
            checkMime(mime, task)
            if (match[3].length > limit.perFile * 4)
              throw new AssetLimitError("单项资源超出大小限制")
            const content = match[2]
              ? Buffer.from(match[3], "base64")
              : Buffer.from(decodeURIComponent(match[3]))
            chargeBytes(content.byteLength, content.byteLength)
            return { content, mime: inferMime(mime, content), finalUrl: href }
          })
          requestSignal.throwIfAborted()
          resolve(asset)
        } catch (error) {
          reject(error)
        } finally {
          clearTimeout(timer)
          active--
          pump()
        }
      }
      queue.push({ signal: taskSignal, start: () => void start(), reject })
      pump()
    }))
  }

  const missing = (binding: AssetBinding, source: string, reason: string) => {
    if (binding.priority === "stylesheet" && !options.bestEffortStylesheets)
      throw new Error(`无法保存关键样式：${source}（${reason}）`)
    warn("resource_missing", `资源未能保存：${source}（${reason}）`)
  }
  const reaches = (from: string, target: string, visited = new Set<string>()): boolean => {
    if (from === target) return true
    if (visited.has(from)) return false
    visited.add(from)
    return [...(dependencies.get(from) ?? [])].some((next) => reaches(next, target, visited))
  }
  const admit = (binding: AssetBinding) => {
    signal.throwIfAborted()
    let url: URL
    try {
      url = new URL(binding.value, binding.base)
    } catch {
      return missing(binding, "未知资源", "资源地址无效")
    }
    if (!["http:", "https:", "data:", "blob:"].includes(url.protocol))
      return missing(binding, "未知资源", "资源协议不受支持")
    if (url.username || url.password)
      return missing(binding, assetSource(url), "不支持含凭据的资源地址")
    const hash = url.hash
    url.hash = ""
    const key = url.href
    const parent = binding.parent
    if (parent && reaches(key, parent)) {
      warn("css_cycle", "已跳过循环引用的样式表。")
      return
    }
    let task = tasks.get(key)
    if (!task) {
      if (tasks.size >= limit.count) {
        if (binding.priority === "stylesheet" && !options.bestEffortStylesheets)
          throw new Error("样式资源数量超过限制，请缩小页面范围")
        warn("resource_limit", "资源数量达到上限，部分资源未保存。")
        return
      }
      task = { url, owner: binding.owner, priority: binding.priority, image: false, other: false }
      tasks.set(key, task)
      report()
    }
    if (parent) {
      if (!dependencies.has(parent)) dependencies.set(parent, new Set())
      dependencies.get(parent)!.add(key)
    }
    if (binding.image) task.image = true
    else task.other = true
    binding.asset = { task, hash }
  }

  let syntax: typeof import("css-tree") | undefined
  const discoverCss = (
    cssTree: typeof import("css-tree"),
    css: string,
    base: string,
    owner: string,
    inline = false,
    parent?: string
  ): PreparedCss => {
    let ast: CssNode
    try {
      ast = cssTree.parse(css, {
        parseCustomProperty: true,
        context: inline ? "declarationList" : "stylesheet"
      })
    } catch {
      warn("css_parse", "部分样式无法解析，已省略以避免残留远程引用。")
      return { bindings: [], render: () => "" }
    }
    const urls = new Map<Url | StringNode, (() => void) | undefined>()
    cssTree.walk(ast, {
      visit: "Atrule",
      enter(node, item, list) {
        if (node.name.toLowerCase() === "import" && node.prelude?.type === "AtrulePrelude") {
          const first = node.prelude.children.first
          if (first?.type === "String" || first?.type === "Url")
            urls.set(first, () => list.remove(item))
        }
      }
    })
    cssTree.walk(ast, {
      enter(node) {
        if (node.type === "Url" && !urls.has(node)) urls.set(node, undefined)
        if (node.type === "Function" && /^(?:-webkit-)?image-set$/i.test(node.name))
          node.children.forEach((candidate) => {
            if (candidate.type === "String") urls.set(candidate, undefined)
          })
      }
    })
    const bindings: AssetBinding[] = []
    for (const [node, removeImport] of urls) {
      if (!node.value || node.value.startsWith("#")) continue
      bindings.push({
        value: node.value,
        base,
        owner,
        parent,
        priority: removeImport ? "stylesheet" : "optional",
        replace: (file) => {
          if (!file && removeImport && options.bestEffortStylesheets) {
            removeImport()
            return
          }
          node.value = file
            ? parent
              ? path.posix.basename(file)
              : (owner === "main" ? "" : "../") + file
            : "data:,"
        }
      })
    }
    return { bindings, render: () => cssTree.generate(ast) }
  }

  const prepareStylesheets = async (bindings: AssetBinding[], owner: string) => {
    const preparations = bindings
      .filter(({ priority }) => priority === "stylesheet")
      .map(async (binding) => {
        admit(binding)
        const task = binding.asset?.task
        if (!task) return
        try {
          await (task.stylesheet ??= loadAsset(task).then(async ({ content, finalUrl }) => {
            const cssTree = (syntax ??= await import("css-tree/dist/csstree.esm"))
            const css = discoverCss(
              cssTree,
              content.toString("utf8"),
              finalUrl,
              task.owner,
              false,
              task.url.href
            )
            await prepareStylesheets(css.bindings, task.owner)
            return css
          }))
        } catch (error) {
          signal.throwIfAborted()
          settle(task)
          missing(binding, assetSource(task.url), publicAssetError(error, task.url))
          binding.asset = undefined
        }
      })
    if (owner === "main") await Promise.all(preparations)
    else {
      // Wait for a failed frame's sibling stylesheets to finish before starting optional work.
      for (const result of await Promise.allSettled(preparations))
        if (result.status === "rejected") throw result.reason
    }
  }

  const saveAsset = (task: AssetTask): Promise<string> =>
    (task.saved ??= (async () => {
      const asset = await loadAsset(task)
      const { content, mime } = asset
      const taskSignal = task.priority === "stylesheet" ? signal : optionalSignal
      taskSignal.throwIfAborted()
      if (task.image && !task.other && !usableImage(asset))
        throw new Error("图片为空或返回的类型不受支持")
      let saved = content
      if (task.stylesheet) {
        const css = await task.stylesheet
        await Promise.all(css.bindings.map(applyBinding))
        saved = Buffer.from(css.render())
      }
      const file = `assets/${createHash("sha256").update(saved).digest("hex").slice(0, 24)}${extension(mime)}`
      if (!files.has(file)) {
        await (makeAssetsDirectory ??= fs.mkdir(assetsDirectory, { recursive: true }))
        taskSignal.throwIfAborted()
        if (!files.has(file))
          files.set(file, fs.writeFile(path.join(options.directory, file), saved, { signal }))
      }
      await files.get(file)
      signal.throwIfAborted()
      resources.push({
        source:
          task.url.protocol === "data:" || task.url.protocol === "blob:"
            ? task.url.protocol
            : assetSource(task.url),
        file,
        bytes: saved.byteLength
      })
      return file
    })()
      .catch((error) => {
        if (error === budgetExpired) budgetSkipped.add(task)
        throw error
      })
      .finally(() => settle(task)))

  const applyBinding = async (binding: AssetBinding) => {
    let file: string | null = null
    if (binding.asset) {
      const { task, hash } = binding.asset
      try {
        if (binding.image && task.other && !usableImage(await loadAsset(task)))
          throw new Error("图片为空或返回的类型不受支持")
        file = (await saveAsset(task)) + hash
      } catch (error) {
        signal.throwIfAborted()
        if (error !== budgetExpired)
          missing(binding, assetSource(task.url), publicAssetError(error, task.url))
      }
    }
    binding.replace(file)
  }

  let documentBytes = 0
  const discoverDocument = async (html: string, base: string, owner: string) => {
    documentBytes += Buffer.byteLength(html)
    if (documentBytes > 15 * 1024 * 1024) throw new Error("文档总大小超过 15MB")
    const document = parse(html)
    const prefix = owner === "main" ? "" : "../"
    const bindings: AssetBinding[] = []
    const renderStyles: Array<() => void> = []
    const iframes: HtmlElement[] = []
    const addStyle = (css: PreparedCss, render: (value: string) => void) => {
      for (const binding of css.bindings) bindings.push(binding)
      renderStyles.push(() => render(css.render()))
    }
    const pending: HtmlNode[] = [document]
    const enqueueChildren = (children: HtmlNode[]) => {
      for (let index = children.length - 1; index >= 0; index--) pending.push(children[index])
    }
    while (pending.length) {
      signal.throwIfAborted()
      const node = pending.pop()!
      if ("childNodes" in node) enqueueChildren(node.childNodes)
      if ("tagName" in node) {
        const element = node as HtmlElement
        const attribute = (name: string) => element.attrs.find((item) => item.name === name)
        if (element.tagName === "iframe") iframes.push(element)
        const stylesheet =
          element.tagName === "link" &&
          attribute("rel")?.value.toLowerCase().split(/\s+/).includes("stylesheet")
        const priority = stylesheet
          ? "stylesheet"
          : attribute("fetchpriority")?.value.toLowerCase() === "high"
            ? "high"
            : "optional"
        const sheetBase = attribute("data-design-capture-sheet-base")
        for (const attr of [...element.attrs]) {
          if (
            attr === sheetBase ||
            (attr.name === "loading" && ["img", "iframe"].includes(element.tagName))
          ) {
            element.attrs = element.attrs.filter((item) => item !== attr)
            continue
          }
          if (attr.name === "style") {
            const cssTree = (syntax ??= await import("css-tree/dist/csstree.esm"))
            addStyle(discoverCss(cssTree, attr.value, base, owner, true), (value) => {
              attr.value = value
            })
          }
          if (attr.name === "srcset") attr.value = ""
          const image =
            (attr.name === "src" && ["img", "input"].includes(element.tagName)) ||
            (attr.name === "poster" && element.tagName === "video") ||
            (attr.name === "background" &&
              ["body", "table", "thead", "tbody", "tfoot", "tr", "td", "th"].includes(
                element.tagName
              ))
          if (
            !image &&
            (attr.name !== "href" ||
              (!stylesheet && !["image", "use", "feImage"].includes(element.tagName)))
          )
            continue
          const value = attr.value.trim()
          if (image && (!value || value.startsWith("#"))) {
            element.attrs = element.attrs.filter((item) => item !== attr)
            continue
          }
          if (value.startsWith("#")) continue
          bindings.push({
            value,
            base,
            owner,
            image,
            priority,
            replace: (file) => {
              if (!file && stylesheet && options.bestEffortStylesheets) {
                const parent = element.parentNode
                if (parent) parent.childNodes = parent.childNodes.filter((child) => child !== element)
                return
              }
              attr.value = file ? prefix + file : imagePlaceholder
            }
          })
        }
        if (element.tagName === "style") {
          for (const child of element.childNodes) {
            if (child.nodeName !== "#text") continue
            const node = child as DefaultTreeAdapterMap["textNode"]
            const cssTree = (syntax ??= await import("css-tree/dist/csstree.esm"))
            addStyle(discoverCss(cssTree, node.value, sheetBase?.value ?? base, owner), (value) => {
              node.value = value.replace(/<\/style/gi, "\\3c /style")
            })
          }
        }
        if (element.tagName === "template")
          enqueueChildren((element as DefaultTreeAdapterMap["template"]).content.childNodes)
      }
    }
    return {
      bindings,
      render: (availableFrames: Set<string>) => {
        renderStyles.forEach((render) => render())
        for (const element of iframes) {
          const id = element.attrs.find((attr) => attr.name === "data-design-capture-frame")?.value
          if (id && availableFrames.has(id)) {
            const src = element.attrs.find((attr) => attr.name === "src")
            if (src) src.value = `${prefix}frames/${id}.html`
          } else {
            const get = (name: string) => element.attrs.find(attr => attr.name === name)?.value
            const width = get("data-design-canvas-frame-width")
            const height = get("data-design-canvas-frame-height")
            element.tagName = element.nodeName = "div"
            element.attrs = element.attrs.filter((attr) =>
              ["id", "class", "style"].includes(attr.name)
            )
            if (width && height && /^\d{1,5}$/.test(width) && /^\d{1,5}$/.test(height)) {
              const style = element.attrs.find(attr => attr.name === "style")
              const bounds = `;box-sizing:border-box;width:${width}px;height:${height}px;`
              if (style) style.value += bounds
              else element.attrs.push({ name: "style", value: bounds })
              element.attrs.push({ name: "data-design-canvas-embedded-placeholder", value: "" })
            }
            element.childNodes = [
              { nodeName: "#text", value: "嵌入内容暂不可读取", parentNode: element }
            ]
            warn(
              "frame_unavailable",
              `嵌入页面 ${id && /^f_\d+$/.test(id) ? id : "未知"} 不可读取，已保留布局占位。`
            )
          }
        }
        return serialize(document)
      }
    }
  }

  const discoveredSheets = new Set<AssetTask>()
  const optionalBindings: AssetBinding[] = []
  const collectOptional = async (bindings: AssetBinding[]) => {
    for (const binding of bindings) {
      if (binding.priority !== "stylesheet") {
        optionalBindings.push(binding)
        continue
      }
      const task = binding.asset?.task
      if (task?.stylesheet && !discoveredSheets.has(task)) {
        discoveredSheets.add(task)
        await collectOptional((await task.stylesheet).bindings)
      }
    }
  }

  let budgetTimer: ReturnType<typeof setTimeout> | undefined
  if (options.optionalBudgetMs !== undefined) {
    const remaining = optionalDeadline - Date.now()
    if (remaining <= 0) optional.abort(budgetExpired)
    else budgetTimer = setTimeout(() => optional.abort(budgetExpired), remaining)
  }
  const warnFrameFailure = (id: string, error: unknown) =>
    warn(
      "frame_resources",
      `嵌入页面 ${id} 资源保存失败，已降级为占位（${publicAssetError(error)}）。`
    )
  signal.addEventListener("abort", pump, { once: true })
  optionalSignal.addEventListener("abort", pump, { once: true })
  try {
    signal.throwIfAborted()
    const main = await discoverDocument(options.html, options.pageUrl, "main")
    const [, preparedChildren] = await Promise.all([
      prepareStylesheets(main.bindings, "main"),
      Promise.all(
        [...frames.values()].map(async (frame) => {
          try {
            const child = await discoverDocument(frame.html, frame.baseUrl ?? frame.url, frame.id)
            await prepareStylesheets(child.bindings, frame.id)
            return { id: frame.id, ...child }
          } catch (error) {
            signal.throwIfAborted()
            warnFrameFailure(frame.id, error)
            return null
          }
        })
      )
    ])
    const children = preparedChildren.filter((child) => child !== null)

    await collectOptional(main.bindings)
    for (const child of children) await collectOptional(child.bindings)
    // Admit every reference before dispatch so duplicate URLs inherit high priority.
    const high = optionalBindings.filter(({ priority }) => priority === "high")
    high.forEach(admit)
    optionalBindings.filter(({ priority }) => priority !== "high").forEach(admit)
    for (const task of tasks.values())
      if (task.priority !== "stylesheet") void saveAsset(task).catch(() => {})

    const availableFrames = new Set<string>()
    const savedFrames: Array<{ id: string; html: string }> = []
    await Promise.all([
      Promise.all(main.bindings.map(applyBinding)),
      ...children.map(async (child) => {
        try {
          for (const result of await Promise.allSettled(child.bindings.map(applyBinding)))
            if (result.status === "rejected") throw result.reason
          availableFrames.add(child.id)
        } catch (error) {
          signal.throwIfAborted()
          warnFrameFailure(child.id, error)
        }
      })
    ])
    for (const child of children.reverse())
      if (availableFrames.has(child.id))
        savedFrames.push({ id: child.id, html: child.render(availableFrames) })
    const html = main.render(availableFrames)
    for (const task of tasks.values()) settle(task)
    if (!tasks.size) report()
    signal.throwIfAborted()
    if (budgetSkipped.size)
      warnings.push({
        code: "resource_soft_budget",
        message: `页面资源保存达到时间上限，已跳过 ${budgetSkipped.size} 项非关键资源。`
      })
    return { html, warnings, resources, frames: savedFrames }
  } catch (error) {
    failure.abort(error)
    await Promise.allSettled([
      ...[...tasks.values()].map((task) => task.saved ?? task.stylesheet ?? task.content),
      ...files.values()
    ])
    throw error
  } finally {
    clearTimeout(budgetTimer)
    signal.removeEventListener("abort", pump)
    optionalSignal.removeEventListener("abort", pump)
  }
}
