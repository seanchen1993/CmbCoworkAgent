import type { DesignImportBaselineRef } from "../../../shared/requirement-design-source"
import { captureHtmlRequirementBaseline, listDesignSnapshotFiles } from "./requirement-baseline"
import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { BrowserWindow } from "electron"
import { getBuiltinBrowserSession } from "../../browser/core/browser-profile-session"
import { captureDesignPage, abortableCapture, type DesignCapturedPage } from "./page-capture"
import { localizeCaptureAssets, capturePublicUrl, type CaptureAssetOptions } from "./capture-assets"
import { installSnapshotRuntime } from "./page-snapshot"
import type {
  DesignImportProgress,
  DesignImportRequest,
  DesignImportResult
} from "../../../shared/design-url-import"
import { pathToFileURL } from "node:url"

interface ImportJob {
  owner: number
  controller: AbortController
}

const fetchCaptureAsset: CaptureAssetOptions["fetch"] = (url, init) =>
  getBuiltinBrowserSession().fetch(url, init)

async function renameCaptureDirectory(
  source: string,
  target: string,
  signal: AbortSignal
): Promise<void> {
  // Antivirus scanners and Windows file handles can briefly block a directory rename.
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    try {
      await fs.rename(source, target)
      return
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : ""
      if (attempt >= 6 || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw error
      await delay(50 * 2 ** attempt, undefined, { signal })
    }
  }
}

function removeCaptureDirectory(directory: string): Promise<void> {
  // Chromium may still be releasing local files after its validation window closes.
  return fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

type PreviewIssue = { kind: "content" | "image" | "frame"; frameId?: string; imageIndex?: number }

/** Runs in the preview window. Keep this probe self-contained. */
function inspectCapturedPreview(): PreviewIssue | null {
  const rendered = (element: Element, view: Window) => {
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0 || !element.getClientRects().length) return false
    const visibility = view.getComputedStyle(element).visibility
    if (visibility === "hidden" || visibility === "collapse") return false
    for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement)
      if (view.getComputedStyle(ancestor).opacity === "0") return false
    return true
  }
  const validate = (doc: Document | null, depth = 0, frameId?: string): PreviewIssue | null => {
    if (!doc?.defaultView || depth > 4) return { kind: "frame", frameId }
    const view = doc.defaultView
    const body = doc.body
    if (!body) return { kind: "content", frameId }
    const imageIndex = [...doc.images].findIndex(
      (image) => image.getAttribute("src") && (!image.complete || image.naturalWidth <= 0)
    )
    if (imageIndex >= 0) return { kind: "image", frameId, imageIndex: imageIndex + 1 }
    const frames = [
      ...doc.querySelectorAll<HTMLIFrameElement>("iframe[data-design-capture-frame]")
    ].filter((frame) => frame.clientWidth > 0 && frame.clientHeight > 0 && rendered(frame, view))
    for (const frame of frames) {
      const issue = validate(frame.contentDocument, depth + 1, frame.dataset.designCaptureFrame)
      if (issue) return issue
    }
    const meaningful =
      !!body.innerText.trim() || !!body.querySelector("img,svg,canvas,video") || frames.length > 0
    if (!meaningful) return { kind: "content", frameId }
    if (body.getBoundingClientRect().height <= 0 && !frames.length) {
      const hasRenderedContent = [...body.querySelectorAll<HTMLElement>("*")].some(
        (node) =>
          (node.matches("img[src],svg,canvas,video") || node.innerText?.trim()) &&
          rendered(node, view)
      )
      if (!hasRenderedContent) return { kind: "content", frameId }
    }
    return null
  }
  return validate(document)
}

export async function validateCapturedArtifact(
  filePath: string,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const invalid = (cause: string) =>
    new Error(`快照预览验证失败，正文、图片或资源不完整（${cause}）`)
  const window = new BrowserWindow({
    show: false,
    width: 1440,
    height: 1000,
    webPreferences: {
      partition: `design-capture-validation-${randomUUID()}`,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false
    }
  })
  const failure: { remote?: string; load?: boolean } = {}
  const session = window.webContents.session
  session.webRequest.onBeforeRequest((details, callback) => {
    // Validation has no source-site credentials and must never fetch missing remote assets.
    if (/^https?:/i.test(details.url)) {
      failure.remote ??= `远程资源 ${details.resourceType} ${capturePublicUrl(details.url).slice(0, 240)}`
      callback({ cancel: true })
    } else callback({})
  })
  const onError = (
    _event: unknown,
    _code: number,
    _description: string,
    _url: string,
    main: boolean
  ) => {
    if (main) failure.load = true
  }
  window.webContents.on("did-fail-load", onError)
  const timeout = AbortSignal.timeout(15_000)
  const deadline = AbortSignal.any([signal, timeout])
  const abort = () => {
    if (!window.isDestroyed()) window.destroy()
  }
  deadline.addEventListener("abort", abort, { once: true })
  try {
    let issue: PreviewIssue | null
    try {
      await abortableCapture(window.loadURL(pathToFileURL(filePath).href), deadline)
      deadline.throwIfAborted()
      issue = await abortableCapture<PreviewIssue | null>(
        window.webContents.executeJavaScript(`(${inspectCapturedPreview.toString()})()`),
        deadline
      )
      deadline.throwIfAborted()
    } catch {
      signal.throwIfAborted()
      if (timeout.aborted) throw invalid("本地预览验证超时（15 秒）")
      throw invalid(failure.remote ?? "页面加载或检查失败")
    }
    if (failure.remote) throw invalid(failure.remote)
    if (failure.load) throw invalid("页面加载失败")
    if (issue) {
      const frame =
        issue.frameId && /^f_\d{1,2}$/.test(issue.frameId) ? `嵌入页面 ${issue.frameId}` : "页面"
      if (issue.kind === "image") throw invalid(`${frame}第 ${issue.imageIndex} 张图片未能解码`)
      if (issue.kind === "frame") throw invalid(`${frame}的嵌入内容不可读取`)
      throw invalid(`${frame}缺少可见内容`)
    }
  } finally {
    deadline.removeEventListener("abort", abort)
    session.webRequest.onBeforeRequest(null)
    if (!window.isDestroyed()) window.destroy()
  }
}

export async function writeLocalizedCapture(
  directory: string,
  assets: Pick<Awaited<ReturnType<typeof localizeCaptureAssets>>, "html" | "frames">,
  signal: AbortSignal,
  transform: (html: string) => string = html => html
) {
  const html = transform(assets.html)
  for (const frame of assets.frames ?? []) {
    if (!/^f_\d+$/.test(frame.id)) throw new Error("嵌入页面标识无效")
    await fs.mkdir(path.join(directory, "frames"), { recursive: true })
    await fs.writeFile(path.join(directory, "frames", `${frame.id}.html`), transform(frame.html), { signal })
  }
  await fs.writeFile(path.join(directory, "index.html"), html, { signal })
  return html
}

export class DesignUrlImportService {
  private readonly jobs = new Map<string, ImportJob>()
  private readonly pending = new Map<
    string,
    {
      owner: number
      directory: string
      timer: ReturnType<typeof setTimeout>
      preparing?: boolean
      editingDirectory?: string
      baseline?: DesignImportBaselineRef
    }
  >()
  constructor(
    private readonly dependencies = {
      capture: captureDesignPage,
      localize: localizeCaptureAssets,
      validate: validateCapturedArtifact,
      fetch: fetchCaptureAsset
    }
  ) {}

  cancel(owner: number, requestId: string): boolean {
    const job = this.jobs.get(requestId)
    if (!job) {
      if (this.pending.get(requestId)?.owner !== owner) return false
      void this.finish(owner, requestId, false).catch(() => {})
      return true
    }
    if (job.owner !== owner) return false
    job.controller.abort(new Error("页面还原已取消"))
    return true
  }

  cancelOwner(owner: number): void {
    for (const [requestId, job] of this.jobs) if (job.owner === owner) this.cancel(owner, requestId)
    for (const [requestId, result] of this.pending)
      if (result.owner === owner) void this.finish(owner, requestId, false).catch(() => {})
  }

  /** The first preview is built before the editing copy becomes a session. */
  preparedPreviewPath(owner: number, id: string): string | undefined {
    for (const pending of this.pending.values()) {
      const directory = pending.editingDirectory
      if (pending.owner === owner && !pending.preparing && directory &&
          path.basename(directory) === `${id}_design-main`) return path.join(directory, "index.html")
    }
    return undefined
  }

  async finish(owner: number, requestId: string, keep: boolean): Promise<boolean> {
    const pending = this.pending.get(requestId)
    if (!pending || pending.owner !== owner) return false
    if (keep && pending.preparing) return false
    clearTimeout(pending.timer)
    this.pending.delete(requestId)
    if (!keep || pending.editingDirectory) await removeCaptureDirectory(pending.directory)
    if (!keep && pending.editingDirectory) await removeCaptureDirectory(pending.editingDirectory)
    return true
  }

  adopt<T>(owner: number, requestId: string,
    commit: (paths: { artifactPath: string; editingPath?: string; baseline?: DesignImportBaselineRef }) => T
  ): T {
    const pending = this.pending.get(requestId)
    if (!pending || pending.owner !== owner || pending.preparing)
      throw new Error("页面还原任务已过期，请重新抓取")
    const result = commit({
      artifactPath: path.join(pending.directory, "index.html"),
      editingPath: pending.editingDirectory ? path.join(pending.editingDirectory, "index.html") : undefined,
      baseline: pending.baseline
    })
    clearTimeout(pending.timer)
    this.pending.delete(requestId)
    if (pending.editingDirectory) void removeCaptureDirectory(pending.directory).catch((error) => {
      console.warn("[DesignUrlImport] Failed to clean adopted capture:", error)
    })
    return result
  }

  /** Copy the complete capture into a new session's canonical artifact directory. */
  async prepareForEditing(owner: number, requestId: string, sessionId: string) {
    const pending = this.pending.get(requestId)
    if (!pending || pending.owner !== owner)
      return { success: false, error: "页面抓取任务已过期，请重新抓取" }
    if (typeof sessionId !== "string" || !/^ds_(?:[a-f0-9]{8}|[a-f0-9]{32})$/.test(sessionId))
      return { success: false, error: "设计会话标识无效" }
    if (pending.preparing || pending.editingDirectory)
      return { success: false, error: "页面已在准备编辑，请勿重复操作" }
    pending.preparing = true
    const directory = path.join(path.dirname(pending.directory), `${sessionId}_design-main`)
    let created = false
    try {
      // Exclusive creation keeps a captured page from replacing an existing design.
      await fs.mkdir(directory)
      created = true
      pending.editingDirectory = directory
      for (const entry of await fs.readdir(pending.directory))
        await fs.cp(path.join(pending.directory, entry), path.join(directory, entry), {
          recursive: true,
          force: false,
          errorOnExist: true
        })
      const baseline = await captureHtmlRequirementBaseline({
        artifactDirectory: directory, root: directory, entryPath: "index.html",
        files: await listDesignSnapshotFiles(directory)
      })
      if (this.pending.get(requestId) !== pending) throw new Error("页面抓取已取消，请重新抓取")
      pending.baseline = baseline.ref
      return { success: true, artifactPath: path.join(directory, "index.html") }
    } catch (error) {
      if (created) await removeCaptureDirectory(directory)
      pending.editingDirectory = undefined
      pending.baseline = undefined
      return { success: false, error: error instanceof Error ? error.message : "准备网页编辑失败" }
    } finally {
      pending.preparing = false
    }
  }

  async run(
    owner: number,
    request: DesignImportRequest,
    send: (event: DesignImportProgress) => void
  ): Promise<DesignImportResult> {
    const result = (
      status: DesignImportResult["status"],
      extra: Partial<DesignImportResult> = {}
    ): DesignImportResult => ({
      success: status === "completed",
      requestId: request.requestId,
      status,
      warnings: [],
      ...extra
    })
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(request.requestId))
      return result("failed", { error: "抓取任务标识无效" })
    if (
      this.jobs.has(request.requestId) ||
      this.pending.has(request.requestId) ||
      [...this.pending.values()].some((result) => result.owner === owner) ||
      [...this.jobs.values()].some((job) => job.owner === owner)
    )
      return result("failed", { error: "已有页面还原任务正在运行" })
    const startedAt = Date.now()
    const controller = new AbortController()
    const stageLabels: Partial<Record<DesignImportProgress["stage"], string>> = {
      loading: "加载页面",
      waiting_render: "等待渲染",
      extracting: "提取页面",
      saving_assets: "保存资源",
      validating: "验证快照"
    }
    let activeStage: DesignImportProgress["stage"] = "loading"
    const deadline = setTimeout(
      () =>
        controller.abort(
          new Error(
            `页面还原超过 60 秒（${stageLabels[activeStage] ?? activeStage}），请重试或抓取浏览器当前页`
          )
        ),
      60_000
    )
    this.jobs.set(request.requestId, { owner, controller })
    const { signal } = controller
    const progress = (stage: DesignImportProgress["stage"], message: string) => {
      activeStage = stage
      try {
        send({ requestId: request.requestId, stage, message })
      } catch {
        controller.abort(new Error("导入窗口已关闭"))
      }
    }
    type AssetCounts = Parameters<NonNullable<CaptureAssetOptions["onProgress"]>>[0]
    let assetProgressTimer: ReturnType<typeof setTimeout> | undefined
    let latestAssetCounts: AssetCounts | undefined
    let lastAssetMessage: string | undefined
    let lastAssetProgressAt = -Infinity
    let savingAssets = false
    const publishAssetProgress = () => {
      clearTimeout(assetProgressTimer)
      assetProgressTimer = undefined
      if (!savingAssets || signal.aborted || !latestAssetCounts) return
      const { completed, total } = latestAssetCounts
      const message = `正在保存页面资源（${completed}/${total}）`
      if (message === lastAssetMessage) return
      lastAssetMessage = message
      lastAssetProgressAt = Date.now()
      progress("saving_assets", message)
    }
    const onAssetProgress = (counts: AssetCounts) => {
      if (!savingAssets || signal.aborted) return
      latestAssetCounts = counts
      if (assetProgressTimer !== undefined) return
      const remaining = 250 - (Date.now() - lastAssetProgressAt)
      if (remaining <= 0) publishAssetProgress()
      else assetProgressTimer = setTimeout(publishAssetProgress, remaining)
    }
    const stopAssetProgress = () => {
      savingAssets = false
      clearTimeout(assetProgressTimer)
      assetProgressTimer = undefined
    }
    signal.addEventListener("abort", stopAssetProgress, { once: true })
    let page: DesignCapturedPage | undefined
    let staging: string | undefined
    let installed: string | undefined
    try {
      if (!["url", "current-browser"].includes(request.source)) throw new Error("抓取来源无效")
      if (request.source === "url") {
        const parsed = new URL(request.url || "")
        if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password)
          throw new Error("请输入有效的 HTTP 或 HTTPS 网页链接")
      }
      // Keep the selected path spelling for the existing artifact IPC's path checks.
      const workspace = path.resolve(request.workspacePath)
      const canonicalWorkspace = await fs.realpath(workspace)
      if (!(await fs.stat(workspace)).isDirectory()) throw new Error("工作目录不可用")
      if (
        request.viewport &&
        ![request.viewport.width, request.viewport.height].every(
          (value) => Number.isInteger(value) && value >= 320 && value <= 3840
        )
      )
        throw new Error("抓取视口应在 320 到 3840 像素之间")
      page = await this.dependencies.capture(request, signal, progress)
      signal.throwIfAborted()
      if (page.snapshot.restrictedReason && !request.allowRestrictedPage) {
        progress("needs_user_action", page.snapshot.restrictedReason)
        return result("needs_user_action", {
          finalUrl: capturePublicUrl(page.snapshot.url),
          title: page.snapshot.title,
          error: page.snapshot.restrictedReason,
          screenshotDataUrl: `data:image/png;base64,${page.screenshot.toString("base64")}`,
          warnings: page.snapshot.warnings
        })
      }
      const root = path.join(workspace, ".cmb-design")
      await fs.mkdir(root, { recursive: true })
      // realpath prevents a pre-existing .cmb-design symlink from escaping the chosen workspace.
      if ((await fs.realpath(root)) !== path.join(canonicalWorkspace, ".cmb-design"))
        throw new Error("设计产物目录不能是符号链接")
      staging = await fs.mkdtemp(path.join(root, ".capture-"))
      progress("saving_assets", "保存样式、图片和字体资源")
      signal.throwIfAborted()
      savingAssets = true
      const assets = await this.dependencies
        .localize({
          html: page.snapshot.html,
          pageUrl: page.snapshot.baseUrl ?? page.snapshot.url,
          frames: page.snapshot.frames,
          directory: staging,
          signal,
          fetch: this.dependencies.fetch,
          readBlob: page.readBlob,
          preferSessionCache: this.dependencies.fetch === fetchCaptureAsset,
          optionalBudgetMs: Math.max(0, 40_000 - (Date.now() - startedAt)),
          onProgress: onAssetProgress
        })
        .then((assets) => {
          publishAssetProgress()
          return assets
        })
        .finally(stopAssetProgress)
      signal.throwIfAborted()
      page.assertCurrent()
      const warnings = [...page.snapshot.warnings, ...page.warnings, ...assets.warnings]
      const html = await writeLocalizedCapture(staging, assets, signal, installSnapshotRuntime)
      await fs.writeFile(path.join(staging, "source-preview.png"), page.screenshot, { signal })
      await fs.writeFile(
        path.join(staging, "capture-manifest.json"),
        JSON.stringify(
          {
            version: 1,
            source: capturePublicUrl(page.snapshot.url),
            capturedAt: new Date().toISOString(),
            viewport: request.viewport ?? null,
            warnings,
            frames: (assets.frames ?? []).map(frame => ({ id: frame.id, file: `frames/${frame.id}.html` })),
            resources: assets.resources
          },
          null,
          2
        ),
        { signal }
      )
      // Move before opening local assets in Chromium: its font/image handles can
      // outlive window.destroy() on Windows and prevent renaming the parent directory.
      // The final path is only returned to the renderer after validation succeeds.
      const directory = path.join(root, `capture-${randomUUID()}`)
      await renameCaptureDirectory(staging, directory, signal)
      installed = directory
      staging = undefined
      signal.throwIfAborted()
      progress("validating", "验证页面快照和本地资源")
      await this.dependencies.validate(path.join(installed, "index.html"), signal)
      page.assertCurrent()
      signal.throwIfAborted()
      progress("completed", "页面和资源已还原")
      signal.throwIfAborted()
      const timer = setTimeout(() => {
        void this.finish(owner, request.requestId, false).catch(() => {})
      }, 5 * 60_000)
      timer.unref()
      this.pending.set(request.requestId, { owner, directory: installed, timer })
      return result("completed", {
        html,
        artifactPath: path.join(installed, "index.html"),
        finalUrl: capturePublicUrl(page.snapshot.url),
        title: page.snapshot.title,
        warnings
      })
    } catch (error) {
      if (installed)
        await removeCaptureDirectory(installed).catch((cleanupError) => {
          console.warn("[DesignUrlImport] Failed to remove capture directory:", cleanupError)
        })
      const cancelled =
        signal.aborted &&
        signal.reason instanceof Error &&
        signal.reason.message === "页面还原已取消"
      const rawMessage = signal.aborted
        ? String(signal.reason?.message || "页面还原已终止")
        : error instanceof Error
          ? error.message
          : "页面还原失败"
      const message = rawMessage.replace(/https?:\/\/[^\s'"<>)（），,]*/g, capturePublicUrl)
      progress(cancelled ? "cancelled" : "failed", message)
      return result(cancelled ? "cancelled" : "failed", { error: message })
    } finally {
      clearTimeout(deadline)
      stopAssetProgress()
      signal.removeEventListener("abort", stopAssetProgress)
      page?.dispose()
      if (staging) await removeCaptureDirectory(staging).catch(() => {})
      this.jobs.delete(request.requestId)
    }
  }
}
