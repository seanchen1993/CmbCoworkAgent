import type { DesignRequirementOrigin } from "../../../../shared/requirement-design-source"
import { classifyRequirementOrigin, inheritRequirementOrigin } from "../requirement-source"
import { designSourceDigest, readRequirementBaseline } from "../requirement-baseline"
import { resolveDesignArtifactLayout } from "../design-package"
import { materializeTweaks, readTweakDeclaration, reconcileTweaks } from "../../../../shared/design-tweaks"
import { app, dialog, type BrowserWindow } from "electron"
import { defaultDesignTitle, defaultImportTitle, validateDesignTitle } from "../../../../shared/design-title"
import { basename, join } from "node:path"
import { mkdir, mkdtemp, readdir, lstat, readFile, writeFile } from "node:fs/promises"
import type {
  CanvasDiagnostic,
  CanvasDomSource,
  CanvasDomImportRequest,
  CanvasDomImportStage,
  CanvasDomImportCommit
} from "../../../../shared/design-canvas"
import { DESIGN_CONVERSION_HTML_MAX_BYTES } from "../../../../shared/design-canvas"
import { getBuiltinBrowserSession } from "../../../browser/core/browser-profile-session"
import { abortableCapture, captureDesignPage } from "../page-capture"
import { capturePublicUrl, localizeCaptureAssets } from "../capture-assets"
import { writeLocalizedCapture } from "../url-import-service"
import {
  copyDesignPackageFiles, listPackageFilesRelative,
  prepareDesignPackageFiles,
  removeDirectoryWithRetry
} from "../design-package"
import { auditPackageDependencies } from "../package-dependencies"
import { fetchCanvasAsset } from "./dom-asset-fetch"
import { captureOfflineDom } from "./dom-capture"
import { runDomCompiler } from "./dom-compiler-host"
import { canvasCaptureFetch, publicCaptureMessage } from "./dom-origin"
import type { CompiledDomScene } from "./dom-to-scene"
import type { DesignSystemInfo } from "../../../../shared/design-system"
import type { DesignPackageService } from "../design-package"
import { prepareHtmlSessionInput, type HtmlSessionSource } from "./html-session-input"
import type { DesignSessionSnapshot } from "../../../../shared/managed-design-session"

const TTL = 10 * 60_000
type Progress = (message: string) => void
type Prepared = Awaited<ReturnType<typeof prepareDesignPackageFiles>>
interface Job {
  owner: number
  workspace: string
  directory?: string
  prepared?: Prepared
  source: "html" | "url"
  title: string
  defaultTitle?: string
  designSystem?: Pick<DesignSystemInfo, "id" | "name" | "category">
  conversion?: boolean
  requirementOrigin?: DesignRequirementOrigin
  comparisonScene?: string
  abort: AbortController
  timer: ReturnType<typeof setTimeout>
  pending?: Promise<CanvasDomImportStage>
  committing?: { fingerprint: string; promise: Promise<unknown> }
  ready?: { compiled: CompiledDomScene; preview?: Uint8Array }
  receipt?: { fingerprint: string; result: unknown }
}

export class CanvasDomImporter {
  private readonly jobs = new Map<string, Job>()
  private scratch?: Promise<string>
  private readonly cleanup = new Set<Promise<void>>()
  private closing = false

  constructor(
    private readonly options: {
      compiler?: Parameters<typeof runDomCompiler>[2]
      copyStagedEntry?: DesignPackageService["copyStagedEntry"]
    } = {}
  ) {}

  private scratchRoot() {
    return (this.scratch ??= (async () => {
      const root = join(app.getPath("sessionData"), "canvas-dom-import")
      await mkdir(root, { recursive: true, mode: 0o700 })
      if (!(await lstat(root)).isDirectory()) throw new Error("画布临时目录不可用")
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith("job-")) continue
        const path = join(root, entry.name)
        const stat = await lstat(path).catch(() => undefined)
        if (stat && Date.now() - stat.mtimeMs > 2 * TTL)
          await removeDirectoryWithRetry(path).catch(() => undefined)
      }
      return root
    })())
  }

  private get(owner: number, id: string) {
    const job = this.jobs.get(id)
    if (!job || job.owner !== owner || job.abort.signal.aborted)
      throw new Error("画布导入任务已过期")
    return job
  }

  stage(
    owner: BrowserWindow,
    request: CanvasDomImportRequest,
    workspace: string,
    progress: Progress,
    session?: DesignSessionSnapshot
  ): Promise<CanvasDomImportStage> {
    this.evictReceipts()
    if (
      this.closing ||
      this.jobs.size >= 8 ||
      this.jobs.has(request?.requestId) ||
      typeof request?.requestId !== "string" ||
      !/^[\w-]{1,128}$/.test(request.requestId) ||
      !["local", "url", "current-browser", "staged-package", "html-session"].includes(request?.source?.type)
    )
      throw new Error("无效的画布导入请求")
    const ownerId = owner.webContents.id
    const id = request.requestId
    const job: Job = {
      owner: ownerId,
      workspace,
      source: request.source.type === "url" || request.source.type === "current-browser" ? "url" : "html",
      title: "网页画板",
      conversion: request.source.type === "html-session",
      abort: new AbortController(),
      timer: setTimeout(() => this.cancel(ownerId, id), TTL).unref()
    }
    this.jobs.set(id, job)
    return this.run(
      id,
      job,
      async (signal) => {
        job.directory = await mkdtemp(join(await this.scratchRoot(), "job-"))
        if (request.source.type === "html-session") {
          if (!session) throw new Error("当前 HTML 设计不可用")
          return this.captureHtmlSession(id, job, session, request.source, signal, progress)
        }
        if (request.source.type === "staged-package") {
          if (!this.options.copyStagedEntry) throw new Error("本地导入暂不可用")
          progress("读取已选择的离线页面")
          const prepared = await this.options.copyStagedEntry(ownerId, request.source.stageId,
            request.source.entryPath, workspace, job.directory, signal)
          job.prepared = prepared
          job.title = prepared.title
          job.defaultTitle = defaultImportTitle(prepared.title, "HTML 页面")
          return this.captureLocal(id, job, request.source.entryPath, signal, progress)
        }
        if (request.source.type !== "local")
          return this.captureWeb(id, job, request.source, signal, progress)
        progress("选择 HTML 或 ZIP")
        const picked = await abortableCapture(
          dialog.showOpenDialog(owner, {
            properties: ["openFile"],
            filters: [{ name: "HTML / ZIP", extensions: ["html", "htm", "zip"] }]
          }),
          signal
        )
        if (picked.canceled || !picked.filePaths[0]) return { status: "cancelled" }
        signal.throwIfAborted()
        job.title = basename(picked.filePaths[0])
        job.defaultTitle = defaultImportTitle(job.title, "HTML 页面")
        progress("准备离线页面")
        const prepared = await prepareDesignPackageFiles(picked.filePaths[0], job.directory, signal)
        job.prepared = prepared
        if (prepared.pages.length > 1)
          return {
            status: "choose-entry",
            jobId: id,
            entries: prepared.pages,
            defaultEntry: prepared.defaultEntryPath
          }
        return this.captureLocal(id, job, prepared.defaultEntryPath, signal, progress)
      },
      request.source.type !== "local"
    )
  }

  render(owner: number, id: string, entry: string, progress: Progress) {
    const job = this.get(owner, id)
    if (job.pending || job.ready || !job.prepared?.pages.includes(entry))
      throw new Error("无效的离线页面入口")
    return this.run(id, job, (signal) => this.captureLocal(id, job, entry, signal, progress))
  }

  private run(
    id: string,
    job: Job,
    work: (signal: AbortSignal) => Promise<CanvasDomImportStage>,
    timed = true
  ) {
    const signal = timed
      ? AbortSignal.any([job.abort.signal, AbortSignal.timeout(60_000)])
      : job.abort.signal
    const next = Promise.resolve()
      .then(() => {
        signal.throwIfAborted()
        return work(signal)
      })
      .then(async (result) => {
        signal.throwIfAborted()
        if (result.status !== "choose-entry") await this.removeScratch(job)
        signal.throwIfAborted()
        if (result.status === "cancelled" || result.status === "needs_user_action") this.forget(id, job)
        return result
      })
      .catch(async (error) => {
        this.forget(id, job)
        await this.removeScratch(job)
        if (job.abort.signal.aborted) return { status: "cancelled" } as const
        throw new Error(
          publicCaptureMessage(error instanceof Error ? error.message : String(error))
        )
      })
      .finally(() => {
        job.pending = undefined
      })
    job.pending = next
    return next
  }

  private captureLocal(
    id: string,
    job: Job,
    entry: string,
    signal: AbortSignal,
    progress: Progress
  ) {
    const { files, missingAssets, outOfScopeAssets } = job.prepared!
    const audit = auditPackageDependencies(job.directory!, entry, files)
    const diagnostics: CanvasDiagnostic[] = [
      ...new Set([
        ...missingAssets,
        ...outOfScopeAssets,
        ...audit.missingAssets,
        ...audit.outOfScopeAssets,
        ...audit.warnings
      ])
    ]
      .slice(0, 40)
      .map((message) => ({
        code: "package_dependency",
        severity: "warning",
        message: publicCaptureMessage(message)
      }))
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
    return this.compile(id, job, { files, entry }, diagnostics, deadline, progress)
  }

  private async captureHtmlSession(
    id: string, job: Job, session: DesignSessionSnapshot, source: HtmlSessionSource,
    signal: AbortSignal, progress: Progress
  ) {
    job.title = session.meta.title
    job.defaultTitle = defaultDesignTitle(job.title, "网页画板")
    const systemId = session.state.selectedDesignSystemId ?? session.meta.designSystemId
    if (systemId) job.designSystem = {
      id: systemId, name: session.meta.designSystemName ?? systemId,
      category: session.meta.designSystemCategory ?? undefined
    }
    progress("准备当前 HTML 和本地资源")
    const input = await prepareHtmlSessionInput(session, source, job.directory!, signal)
    const parent = classifyRequirementOrigin(session)
    const selector = { kind: "html" as const, sessionId: session.id, variationId: source.variationId }
    if (parent) job.requirementOrigin = inheritRequirementOrigin(parent, selector,
      designSourceDigest(materializeTweaks(session.state.html, session.state.tweaks)))
    const diagnostics: CanvasDiagnostic[] = []
    if (/<(?:script|iframe|form|video|audio)\b/i.test(session.state.html)) {
      const message = "画布仅保留可见图层，表单、脚本和嵌入页面的交互请从原 HTML 查看"
      diagnostics.push({ code: "requirement_interaction_unavailable", severity: "warning", message })
      if (job.requirementOrigin) job.requirementOrigin.diagnostics = [message]
    }
    if (parent?.generationScope === "delta" && parent.baseline?.kind === "html") {
      try {
        const layout = resolveDesignArtifactLayout({ sessionId: session.id, workspacePath: session.workspacePath,
          fallbackRootDir: job.workspace, artifactPath: session.state.artifactPath, artifactPackage: session.state.artifactPackage })
        const original = await readRequirementBaseline(layout.artifactDir, parent.baseline, signal)
        // Keep the import immutable, including when Chromium resolves relative resources.
        const directory = join(job.directory!, "requirement-comparison")
        await mkdir(directory)
        const files = await copyDesignPackageFiles(original.root, original.files, directory, signal)
        const entry = join(directory, original.entryPath)
        const html = await readFile(entry, "utf8")
        const variantStyle = source.variationId
          ? `<style>#variation-${source.variationId === "a" ? "b" : "a"}{display:none!important;}</style>` : ""
        await writeFile(entry, materializeTweaks(html, reconcileTweaks(readTweakDeclaration(html)), false) + variantStyle)
        const { compiled } = await this.compileOffline(
          { files, entry: original.entryPath, viewport: input.viewport }, directory, job.title, true, signal
        )
        job.comparisonScene = JSON.stringify(compiled.scene)
      } catch {
        signal.throwIfAborted()
        diagnostics.push({ code: "requirement_baseline_unavailable", severity: "warning",
          message: "无法将原始 HTML 基线转换为画布，变更需求请从原 HTML 生成" })
      }
    } else if (!parent || parent.generationScope === "delta") {
      diagnostics.push({ code: "requirement_baseline_unavailable", severity: "warning",
        message: "原设计缺少可验证的导入基线或来源" })
    }
    return this.compile(id, job, input, diagnostics, signal, progress)
  }

  private async captureWeb(
    id: string,
    job: Job,
    source: Extract<CanvasDomSource, { type: "url" | "current-browser" }>,
    signal: AbortSignal,
    progress: Progress
  ) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
    const captureSession = getBuiltinBrowserSession()
    let page: Awaited<ReturnType<typeof captureDesignPage>> | undefined
    const directory = job.directory!
    try {
      page = await captureDesignPage(
        {
          requestId: id,
          source: source.type,
          url: source.type === "url" ? source.url : undefined,
          documentGeneration: source.type === "current-browser" ? source.documentGeneration : undefined,
          workspacePath: job.workspace
        },
        deadline,
        (_stage, message) => progress(publicCaptureMessage(message)),
        { canvas: true }
      )
      if (page.snapshot.restrictedReason) {
        const error = publicCaptureMessage(page.snapshot.restrictedReason.replace("，或明确选择还原此页面", ""))
        if (source.type === "url") throw new Error(error)
        if (source.allowRestrictedPage !== true) return { status: "needs_user_action", error } as const
      }
      progress("保存离线资源")
      const assets = await localizeCaptureAssets({
        html: page.snapshot.html,
        frames: page.snapshot.frames,
        pageUrl: page.snapshot.baseUrl ?? page.snapshot.url,
        directory,
        signal: deadline,
        readBlob: page.readBlob,
        optionalBudgetMs: 18_000,
        bestEffortStylesheets: true,
        fetch: canvasCaptureFetch((url, init) => fetchCanvasAsset(captureSession, url, init))
      })
      page.assertCurrent()
      const viewport = page.viewport
      const diagnostics = [...page.snapshot.warnings, ...page.warnings, ...assets.warnings].map(
        (item) => ({
          code: item.code,
          severity: "warning" as const,
          message: publicCaptureMessage(item.message)
        })
      )
      job.title = publicCaptureMessage(page.snapshot.title) || capturePublicUrl(page.snapshot.url)
      page.dispose()
      page = undefined
      await writeLocalizedCapture(directory, assets, deadline)
      return await this.compile(
        id,
        job,
        { files: listPackageFilesRelative(directory), entry: "index.html", viewport },
        diagnostics,
        deadline,
        progress
      )
    } catch (error) {
      deadline.throwIfAborted()
      throw error
    } finally {
      page?.dispose()
    }
  }

  private async compile(
    id: string,
    job: Job,
    input: Pick<Parameters<typeof captureOfflineDom>[0], "files" | "entry" | "viewport">,
    warnings: CanvasDiagnostic[],
    signal: AbortSignal,
    progress: Progress
  ): Promise<CanvasDomImportStage> {
    progress("提取离线页面图层")
    const { captured, compiled, preview, previewKind } = await this.compileOffline(input, job.directory!,
      job.title, job.conversion === true, signal, () => progress("编译可编辑画板"))
    const diagnostics = [...warnings, ...captured.diagnostics, ...compiled.diagnostics]
      .slice(0, 150)
      .map((item) => ({ ...item, message: publicCaptureMessage(item.message) }))
    compiled.diagnostics = diagnostics
    if (!job.conversion) job.title = captured.snapshot.title
    job.ready = { compiled, preview: preview ?? captured.preview }
    return {
      status: "ready",
      jobId: id,
      title: job.title,
      width: captured.snapshot.bounds.width,
      height: captured.snapshot.bounds.height,
      diagnostics,
      preview: job.ready.preview ?? new Uint8Array(),
      previewKind: preview ? previewKind ?? "canvas" : captured.preview ? "screenshot" : undefined,
      summary: compiled.summary
    }
  }

  private async compileOffline(
    input: Pick<Parameters<typeof captureOfflineDom>[0], "files" | "entry" | "viewport">,
    directory: string, title: string, conversion: boolean, signal: AbortSignal, onCaptured?: () => void
  ) {
    const captured = await captureOfflineDom({
      ...input, directory, title, maxEntryBytes: conversion ? DESIGN_CONVERSION_HTML_MAX_BYTES : undefined
    }, signal)
    if (conversion && !captured.snapshot.children.length)
      throw new Error("当前 HTML 没有可转换的可见内容，请等待预览加载后重试")
    onCaptured?.()
    const { preview, previewKind, ...compiled } = await runDomCompiler({
      type: "compile", snapshot: captured.snapshot, assets: captured.assets,
      screenshotAvailable: Boolean(captured.preview?.byteLength)
    }, signal, this.options.compiler)
    return { captured, compiled, preview, previewKind }
  }

  async commit<T extends { status: string }>(
    owner: number,
    request: CanvasDomImportCommit,
    work: (
      data: NonNullable<Job["ready"]> & Pick<Job, "source" | "workspace" | "title" | "designSystem" | "conversion" | "requirementOrigin" | "comparisonScene"> & { packageKind?: "html" | "zip" },
      signal: AbortSignal
    ) => Promise<T>
  ): Promise<T> {
    const job = this.get(owner, request.jobId)
    if (job.conversion && request.mode !== "new") throw new Error("HTML 设计只能转换为新画布")
    if (typeof request.commandId !== "string" || !/^[\w-]{1,128}$/.test(request.commandId))
      throw new Error("无效的画布命令 ID")
    const title = request.mode === "new" && request.title !== undefined
      ? validateDesignTitle(request.title)
      : job.defaultTitle ?? defaultDesignTitle(job.title, "网页画板")
    const fingerprint = JSON.stringify([
      request.commandId,
      request.mode,
      request.mode === "insert"
        ? [request.sessionId, request.attachmentId, request.expectedWorkspacePath ?? null]
        : [title, request.designSystemId ?? null, request.preferredModelId ?? null]
    ])
    if (job.receipt) {
      if (job.receipt.fingerprint !== fingerprint) throw new Error("此导入任务的设计稿名称或导入参数不同")
      return job.receipt.result as T
    }
    if (job.committing) {
      if (job.committing.fingerprint !== fingerprint) throw new Error("此导入任务的设计稿名称或导入参数不同")
      return job.committing.promise as Promise<T>
    }
    if (!job.ready || job.pending) throw new Error("画布导入任务未就绪")
    const data = { ...job.ready, source: job.source, workspace: job.workspace, title,
      designSystem: job.designSystem, conversion: job.conversion, requirementOrigin: job.requirementOrigin,
      comparisonScene: job.comparisonScene, packageKind: job.prepared?.sourceKind }
    const pending = Promise.resolve().then(() => work(data, job.abort.signal))
    job.committing = { fingerprint, promise: pending }
    try {
      const result = await pending
      if (result.status === "created" || result.status === "inserted") {
        job.receipt = { fingerprint, result }
        job.ready = undefined
      }
      return result
    } finally {
      job.committing = undefined
    }
  }

  private evictReceipts() {
    if (this.jobs.size < 8) return
    for (const [id, job] of this.jobs) {
      if (!job.receipt || job.committing) continue
      this.forget(id, job)
      break
    }
  }

  private forget(id: string, job: Job) {
    clearTimeout(job.timer)
    if (this.jobs.get(id) === job) this.jobs.delete(id)
  }

  private async removeScratch(job: Job) {
    if (!job.directory) return
    const directory = job.directory
    job.directory = undefined
    await removeDirectoryWithRetry(directory).catch(() => undefined)
  }

  cancel(owner: number, id: string) {
    const job = this.jobs.get(id)
    if (!job || job.owner !== owner) return
    job.abort.abort()
    this.forget(id, job)
    const clean = Promise.allSettled([job.pending, job.committing?.promise]).then(() =>
      this.removeScratch(job)
    )
    this.cleanup.add(clean)
    void clean.finally(() => this.cleanup.delete(clean))
  }

  cancelOwner(owner: number) {
    for (const [id, job] of this.jobs) if (job.owner === owner) this.cancel(owner, id)
  }

  async shutdown() {
    this.closing = true
    for (const [id, job] of this.jobs) this.cancel(job.owner, id)
    await Promise.allSettled(this.cleanup)
  }
}
