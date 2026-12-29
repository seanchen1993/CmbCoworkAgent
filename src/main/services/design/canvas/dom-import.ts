import {
  splitLabels,
  splitPageLimit,
  type CanvasSplitOptions,
  type DomBoard
} from "../../../../shared/design-canvas-split"
import type { DomAsset } from "../../../../shared/design-canvas-dom-snapshot"
import { planDomBoards } from "./dom-split"
import { compileDomBatches } from "./dom-batches"
import { deserialize, serialize } from "node:v8"
import type { DesignRequirementOrigin } from "../../../../shared/requirement-design-source"
import { classifyRequirementOrigin, inheritRequirementOrigin } from "../requirement-source"
import { designSourceDigest, readRequirementBaseline } from "../requirement-baseline"
import { resolveDesignArtifactLayout } from "../design-package"
import {
  materializeTweaks,
  readTweakDeclaration,
  reconcileTweaks
} from "../../../../shared/design-tweaks"
import { app, dialog, type BrowserWindow } from "electron"
import {
  DESIGN_TITLE_LIMIT,
  defaultDesignTitle,
  defaultImportTitle,
  validateDesignTitle
} from "../../../../shared/design-title"
import { basename, join } from "node:path"
import { mkdir, mkdtemp, readdir, lstat, readFile, writeFile } from "node:fs/promises"
import type {
  CanvasDiagnostic,
  CanvasDomSource,
  CanvasDomImportRequest,
  CanvasDomImportStage,
  CanvasDomImportCommit
} from "../../../../shared/design-canvas"
import type { CanvasSceneTransfer } from "../../../../shared/design-canvas"
import { DESIGN_CONVERSION_HTML_MAX_BYTES } from "../../../../shared/design-canvas"
import { getBuiltinBrowserSession } from "../../../browser/core/browser-profile-session"
import { abortableCapture, captureDesignPage } from "../page-capture"
import { capturePublicUrl, localizeCaptureAssets } from "../capture-assets"
import { writeLocalizedCapture } from "../url-import-service"
import {
  copyDesignPackageFiles,
  listPackageFilesRelative,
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
import {
  designCreationKey,
  type DesignSessionSettings,
  type DesignSessionSnapshot
} from "../../../../shared/managed-design-session"

const TTL = 10 * 60_000
type Progress = (message: string) => void
type Prepared = Awaited<ReturnType<typeof prepareDesignPackageFiles>>
type Ready = { compiled: CompiledDomScene; preview?: Uint8Array }
type Batch = () => Promise<Ready>
interface Job {
  owner: number
  workspace: string
  externalSignal?: AbortSignal
  directory?: string
  prepared?: Prepared
  source: "html" | "url"
  title: string
  defaultTitle?: string
  designSystem?: Pick<DesignSystemInfo, "id" | "name" | "category">
  split?: CanvasSplitOptions
  pageUrl?: string
  candidates?: {
    boards: DomBoard[]
    assets: Record<string, DomAsset>
    diagnostics: CanvasDiagnostic[]
  }
  conversion?: boolean
  requirementOrigin?: DesignRequirementOrigin
  comparisonScene?: CanvasSceneTransfer
  abort: AbortController
  timer: ReturnType<typeof setTimeout>
  pending?: Promise<CanvasDomImportStage>
  committing?: { fingerprint: string; promise: Promise<unknown> }
  ready?: Ready
  partial?: { fingerprint: string; results: unknown[]; batches: Batch[]; signal: AbortSignal }
  receipt?: { fingerprint: string; result: unknown }
}

type DomImportRequest = CanvasDomImportRequest & { batchSignal?: AbortSignal }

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
    request: DomImportRequest,
    workspace: string,
    progress: Progress,
    session?: DesignSessionSnapshot
  ): Promise<CanvasDomImportStage> {
    this.evictReceipts()
    if (
      this.closing ||
      this.jobs.size >= splitPageLimit ||
      this.jobs.has(request?.requestId) ||
      typeof request?.requestId !== "string" ||
      !/^[\w-]{1,128}$/.test(request.requestId) ||
      !["local", "url", "current-browser", "staged-package", "html-session"].includes(
        request?.source?.type
      )
    )
      throw new Error("无效的画布导入请求")
    const split = request.split
    if (
      split &&
      (!["html-session", "url", "current-browser"].includes(request.source.type) ||
        !["auto", "record", "mixed"].includes(split.mode) ||
        Object.keys(splitLabels).some(
          (key) => typeof split[key as keyof typeof splitLabels] !== "boolean"
        ) ||
        !Object.keys(splitLabels).some((key) => split[key as keyof typeof splitLabels]))
    )
      throw new Error("请选择有效的拆稿范围")
    const ownerId = owner.webContents.id
    const id = request.requestId
    const job: Job = {
      owner: ownerId,
      workspace,
      source:
        request.source.type === "url" || request.source.type === "current-browser" ? "url" : "html",
      title: "网页画板",
      split,
      conversion: request.source.type === "html-session",
      abort: new AbortController(),
      externalSignal: request.batchSignal,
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
          const prepared = await this.options.copyStagedEntry(
            ownerId,
            request.source.stageId,
            request.source.entryPath,
            workspace,
            job.directory,
            signal,
            request.batchSignal
          )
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

  async stagePackageAndCommit(
    owner: BrowserWindow,
    request: CanvasDomImportRequest & {
      commandId: string
      title: string
      groupId: string
      groupPosition?: number
      batchSignal?: AbortSignal
      initialSettings?: Partial<DesignSessionSettings>
      designSystemId?: string | null
      preferredModelId?: string
    },
    work: Parameters<CanvasDomImporter["commit"]>[2],
    progress: Progress
  ): Promise<{ status: "created"; session: DesignSessionSnapshot }> {
    const staged = await this.stage(owner, request, request.workspacePath!, progress)
    if (staged.status !== "ready") throw new Error("未能准备离线页面，请重试")
    return this.commit(
      owner.webContents.id,
      {
        mode: "new",
        jobId: staged.jobId,
        commandId: request.commandId,
        title: request.title,
        groupId: request.groupId,
        groupPosition: request.groupPosition,
        initialSettings: request.initialSettings,
        designSystemId: request.designSystemId,
        preferredModelId: request.preferredModelId
      },
      work,
      request.groupId
    ) as Promise<{ status: "created"; session: DesignSessionSnapshot }>
  }

  private run(
    id: string,
    job: Job,
    work: (signal: AbortSignal) => Promise<CanvasDomImportStage>,
    timed = true
  ) {
    const signals = [job.abort.signal, ...(job.externalSignal ? [job.externalSignal] : [])]
    if (timed) signals.push(AbortSignal.timeout(60_000))
    const signal = AbortSignal.any(signals)
    const next = Promise.resolve()
      .then(() => {
        signal.throwIfAborted()
        return work(signal)
      })
      .then(async (result) => {
        signal.throwIfAborted()
        if (result.status !== "choose-entry") await this.removeScratch(job)
        signal.throwIfAborted()
        if (result.status === "cancelled" || result.status === "needs_user_action")
          this.forget(id, job)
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
    id: string,
    job: Job,
    session: DesignSessionSnapshot,
    source: HtmlSessionSource,
    signal: AbortSignal,
    progress: Progress
  ) {
    job.title = session.meta.title
    job.defaultTitle = defaultDesignTitle(job.title, "网页画板")
    const systemId = session.state.selectedDesignSystemId ?? session.meta.designSystemId
    if (systemId)
      job.designSystem = {
        id: systemId,
        name: session.meta.designSystemName ?? systemId,
        category: session.meta.designSystemCategory ?? undefined
      }
    progress("准备当前 HTML 和本地资源")
    const input = await prepareHtmlSessionInput(session, source, job.directory!, signal)
    const parent = classifyRequirementOrigin(session)
    const selector = {
      kind: "html" as const,
      sessionId: session.id,
      variationId: source.variationId
    }
    if (parent)
      job.requirementOrigin = inheritRequirementOrigin(
        parent,
        selector,
        designSourceDigest(materializeTweaks(session.state.html, session.state.tweaks))
      )
    const diagnostics: CanvasDiagnostic[] = []
    if (/<(?:script|iframe|form|video|audio)\b/i.test(session.state.html)) {
      const message = "画布仅保留可见图层，表单、脚本和嵌入页面的交互请从原 HTML 查看"
      diagnostics.push({
        code: "requirement_interaction_unavailable",
        severity: "warning",
        message
      })
      if (job.requirementOrigin) job.requirementOrigin.diagnostics = [message]
    }
    if (parent?.generationScope === "delta" && parent.baseline?.kind === "html") {
      try {
        const layout = resolveDesignArtifactLayout({
          sessionId: session.id,
          workspacePath: session.workspacePath,
          fallbackRootDir: job.workspace,
          artifactPath: session.state.artifactPath,
          artifactPackage: session.state.artifactPackage
        })
        const original = await readRequirementBaseline(layout.artifactDir, parent.baseline, signal)
        // Keep the import immutable, including when Chromium resolves relative resources.
        const directory = join(job.directory!, "requirement-comparison")
        await mkdir(directory)
        const files = await copyDesignPackageFiles(original.root, original.files, directory, signal)
        const entry = join(directory, original.entryPath)
        const html = await readFile(entry, "utf8")
        const variantStyle = source.variationId
          ? `<style>#variation-${source.variationId === "a" ? "b" : "a"}{display:none!important;}</style>`
          : ""
        await writeFile(
          entry,
          materializeTweaks(html, reconcileTweaks(readTweakDeclaration(html)), false) + variantStyle
        )
        const { compiled } = await this.compileOffline(
          { files, entry: original.entryPath, viewport: input.viewport },
          directory,
          job.title,
          true,
          signal
        )
        job.comparisonScene = { json: JSON.stringify(compiled.scene), images: compiled.images ?? {} }
      } catch {
        signal.throwIfAborted()
        diagnostics.push({
          code: "requirement_baseline_unavailable",
          severity: "warning",
          message: "无法将原始 HTML 基线转换为画布，变更需求请从原 HTML 生成"
        })
      }
    } else if (!parent || parent.generationScope === "delta") {
      diagnostics.push({
        code: "requirement_baseline_unavailable",
        severity: "warning",
        message: "原设计缺少可验证的导入基线或来源"
      })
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
          documentGeneration:
            source.type === "current-browser" ? source.documentGeneration : undefined,
          workspacePath: job.workspace,
          includeInteractionRecording: Boolean(
            job.split && job.split.mode !== "auto" && source.type === "current-browser"
          )
        },
        deadline,
        (_stage, message) => progress(publicCaptureMessage(message)),
        { canvas: true }
      )
      if (page.snapshot.restrictedReason) {
        const error = publicCaptureMessage(
          page.snapshot.restrictedReason.replace("，或明确选择还原此页面", "")
        )
        if (source.type === "url") throw new Error(error)
        if (source.allowRestrictedPage !== true)
          return { status: "needs_user_action", error } as const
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
      if (job.split) job.pageUrl = page.snapshot.url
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
    if (job.split) {
      progress("识别页面区块和交互状态")
      const captured = await captureOfflineDom(
        {
          ...input,
          directory: job.directory!,
          title: job.title,
          split: job.split,
          maxEntryBytes: DESIGN_CONVERSION_HTML_MAX_BYTES
        },
        signal
      )
      if (!job.conversion) job.title = captured.snapshot.title
      const { boards, limited } = planDomBoards(captured.snapshot, job.split, id, job.pageUrl)
      job.pageUrl = undefined
      const diagnostics = [...warnings, ...captured.diagnostics].map((item) => ({
        ...item,
        message: publicCaptureMessage(item.message)
      }))
      if (limited && !captured.snapshot.splitLimited)
        diagnostics.unshift({
          code: "split_limit",
          severity: "warning",
          message: "单页最多展示 48 个画板，请缩小拆稿范围后分次采集"
        })
      if (
        captured.snapshot.splitSkippedHints &&
        job.split.menu &&
        !boards.some((board) => board.choice.kind === "menu")
      )
        diagnostics.unshift({
          code: "split_tooltips",
          severity: "info",
          message: "已过滤悬停提示，未发现可拆分的下拉菜单。动态菜单请先录制一次展开操作。"
        })
      job.candidates = { boards, assets: captured.assets, diagnostics }
      progress("生成 " + boards.length + " 个画板的预览")
      const render = (items: DomBoard[], assets: Record<string, DomAsset>) =>
        runDomCompiler(
          {
            type: "compile",
            snapshot: items[0].snapshot,
            boards: items,
            assets,
            thumbnails: true
          },
          signal,
          this.options.compiler
        )
      const thumbnails = new Map<DomBoard, Uint8Array | undefined>()
      let first: Awaited<ReturnType<typeof render>> | undefined
      let count = 0
      for await (const batch of compileDomBatches(boards, captured.assets, render, signal, true)) {
        if (!batch.result) {
          batch.boards[0].choice.initiallySelected = false
          diagnostics.unshift({
            code: "split_oversized_board",
            severity: "warning",
            message: "单张画板超出容量，已取消勾选「" + batch.boards[0].choice.name + "」。"
          })
          continue
        }
        if (!first) first = batch.result
        count++
        for (const [i, board] of batch.boards.entries())
          thumbnails.set(board, batch.result.thumbnails?.[i])
        if (thumbnails.size < boards.length)
          progress("已生成 " + thumbnails.size + " / " + boards.length + " 个画板预览")
      }
      if (!first) throw new Error("画板超出文档容量，请缩小采集范围后重试。")
      if (count > 1)
        diagnostics.unshift({
          code: "split_preview_limit",
          severity: "info",
          message: "本页全部导入预计分为 " + count + " 份画布，实际数量以勾选结果为准。"
        })
      const { preview, previewKind, ...compiled } = first
      delete compiled.thumbnails
      compiled.diagnostics = [...diagnostics, ...compiled.diagnostics]
        .slice(0, 150)
        .map((item) => ({ ...item, message: publicCaptureMessage(item.message) }))
      job.ready = { compiled, preview }
      return {
        status: "ready",
        jobId: id,
        title: job.title,
        width: captured.snapshot.bounds.width,
        height: captured.snapshot.bounds.height,
        diagnostics: compiled.diagnostics,
        preview: preview ?? new Uint8Array(),
        previewKind,
        summary: compiled.summary,
        boards: boards.map((board) => ({ ...board.choice, preview: thumbnails.get(board) }))
      }
    }
    progress("提取离线页面图层")
    const { captured, compiled, preview, previewKind } = await this.compileOffline(
      input,
      job.directory!,
      job.title,
      job.conversion === true,
      signal,
      () => progress("编译可编辑画板")
    )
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
      previewKind: preview
        ? (previewKind ?? "canvas")
        : captured.preview
          ? "screenshot"
          : undefined,
      summary: compiled.summary
    }
  }

  private async compileOffline(
    input: Pick<Parameters<typeof captureOfflineDom>[0], "files" | "entry" | "viewport">,
    directory: string,
    title: string,
    conversion: boolean,
    signal: AbortSignal,
    onCaptured?: () => void
  ) {
    const captured = await captureOfflineDom(
      {
        ...input,
        directory,
        title,
        maxEntryBytes: conversion ? DESIGN_CONVERSION_HTML_MAX_BYTES : undefined
      },
      signal
    )
    if (conversion && !captured.snapshot.children.length)
      throw new Error("当前 HTML 没有可转换的可见内容，请等待预览加载后重试")
    onCaptured?.()
    const { preview, previewKind, ...compiled } = await runDomCompiler(
      {
        type: "compile",
        snapshot: captured.snapshot,
        assets: captured.assets,
        screenshotAvailable: Boolean(captured.preview?.byteLength)
      },
      signal,
      this.options.compiler
    )
    return { captured, compiled, preview, previewKind }
  }

  private async selectedBoards(owner: number, job: Job, request: CanvasDomImportCommit) {
    const picks = request.selections
    if (
      !job.split ||
      !Array.isArray(picks) ||
      !picks.length ||
      picks.length > splitPageLimit ||
      new Set(picks.map((pick) => pick.jobId)).size !== picks.length ||
      picks[0].jobId !== request.jobId
    )
      throw new Error("拆稿选择无效，请重新选择画板")
    const boards: DomBoard[] = []
    const alternatives = new Map<string, DomBoard[]>()
    const assets: Record<string, DomAsset> = Object.create(null)
    const diagnostics: CanvasDiagnostic[] = []
    const signals: AbortSignal[] = []
    for (const pick of picks) {
      const page = this.get(owner, pick.jobId)
      if (
        !page.candidates ||
        page.pending ||
        page.receipt ||
        (page !== job &&
          (page.committing ||
            page.conversion ||
            job.conversion ||
            page.workspace !== job.workspace ||
            page.source !== job.source))
      )
        throw new Error("拆稿页面不可用，请重新采集")
      const { boards: choices } = page.candidates
      if (
        !Array.isArray(pick.ids) ||
        !pick.ids.length ||
        pick.ids.length > choices.length ||
        new Set(pick.ids).size !== pick.ids.length
      )
        throw new Error("拆稿选择无效")
      const items = choices.filter((board) => pick.ids.includes(board.choice.id))
      if (items.length !== pick.ids.length) throw new Error("选择的画板不存在")
      boards.push(...items)
      if (picks.length > 1)
        for (const board of choices) {
          const matches = alternatives.get(board.choice.signature) ?? []
          matches.push(board)
          alternatives.set(board.choice.signature, matches)
        }
      signals.push(page.abort.signal)
      Object.assign(assets, page.candidates.assets)
      diagnostics.push(
        ...page.candidates.diagnostics.filter((item) => item.code !== "split_preview_limit")
      )
    }
    const order = Object.keys(splitLabels)
    boards.sort((a, b) => order.indexOf(a.choice.kind) - order.indexOf(b.choice.kind))
    // Identical menus on two pages share one preview. Preserve both trigger locations
    // without mutating the staged boards, since a failed commit can be retried.
    const linked = boards.map((board) => {
      const aliases = alternatives
        .get(board.choice.signature)
        ?.filter((other) => other.scope !== board.scope)
        .map(({ scope, triggers, pageKey }) => ({ scope, triggers, pageKey }))
      return aliases?.length ? { ...board, aliases } : board
    })
    const signal = AbortSignal.any(signals)
    if (
      job.ready &&
      picks.length === 1 &&
      job.ready.compiled.artboardIds?.length === job.candidates?.boards.length &&
      boards.every((board, i) => board === job.candidates?.boards[i]) &&
      boards.length === job.candidates?.boards.length
    )
      return { batches: [async () => job.ready!], signal }

    // Preflight every batch before writing any design. Spill large batches into
    // the private import directory instead of retaining several scenes in the main process.
    const batches: Batch[] = []
    const render = (items: DomBoard[], selectedAssets: Record<string, DomAsset>) =>
      runDomCompiler(
        {
          type: "compile",
          snapshot: items[0].snapshot,
          boards: items,
          assets: selectedAssets
        },
        signal,
        this.options.compiler
      )
    for await (const { boards: items, result } of compileDomBatches(
      linked,
      assets,
      render,
      signal
    )) {
      if (!result) throw new Error("无法生成所选画板")
      const { preview, ...compiled } = result
      compiled.diagnostics = [...diagnostics, ...compiled.diagnostics]
        .slice(0, 150)
        .map((item) => ({ ...item, message: publicCaptureMessage(item.message) }))
      if (items.length === linked.length)
        return { batches: [async () => ({ compiled, preview })], signal }
      if (!job.directory) job.directory = await mkdtemp(join(await this.scratchRoot(), "job-"))
      const file = join(job.directory, "part-" + batches.length)
      await writeFile(file, serialize({ compiled: { ...compiled, images: compiled.images ?? {} }, preview }), { mode: 0o600, flag: "wx", signal })
      batches.push(async () => {
        const ready = deserialize(await readFile(file, { signal })) as Ready
        return { ...ready, compiled: { ...ready.compiled, images: ready.compiled.images ?? {} } }
      })
    }
    return { batches, signal }
  }

  async commit<T extends { status: string }>(
    owner: number,
    request: CanvasDomImportCommit,
    work: (
      data: NonNullable<Job["ready"]> &
        Pick<
          Job,
          | "source"
          | "workspace"
          | "title"
          | "designSystem"
          | "conversion"
          | "requirementOrigin"
          | "comparisonScene"
        > & { packageKind?: "html" | "zip"; batchIndex: number; batchCount: number },
      signal: AbortSignal
    ) => Promise<T>,
    saveAsGroupId?: string | null
  ): Promise<T> {
    const job = this.get(owner, request.jobId)
    if (job.conversion && request.mode !== "new") throw new Error("HTML 设计只能转换为新画布")
    if (typeof request.commandId !== "string" || !/^[\w-]{1,128}$/.test(request.commandId))
      throw new Error("无效的画布命令 ID")
    const title =
      request.mode === "new" && request.title !== undefined
        ? validateDesignTitle(request.title)
        : (job.defaultTitle ?? defaultDesignTitle(job.title, "网页画板"))
    const fingerprint = JSON.stringify([
      request.commandId,
      request.selections,
      request.mode,
      request.mode === "insert"
        ? [
            request.sessionId,
            request.attachmentId,
            request.expectedWorkspacePath ?? null,
            saveAsGroupId ?? null
          ]
        : [title, designCreationKey(request)]
    ])
    if (job.receipt) {
      if (job.receipt.fingerprint !== fingerprint)
        throw new Error("此导入任务的设计稿名称或导入参数不同")
      return job.receipt.result as T
    }
    if (job.committing) {
      if (job.committing.fingerprint !== fingerprint)
        throw new Error("此导入任务的设计稿名称或导入参数不同")
      return job.committing.promise as Promise<T>
    }
    if (!job.ready || job.pending) throw new Error("画布导入任务未就绪")
    const ready = job.ready
    if (job.partial && job.partial.fingerprint !== fingerprint)
      throw new Error("已有部分画布保存成功，请保持原选择继续导入剩余画板。")
    const pending = Promise.resolve().then(async () => {
      try {
        const { signal, batches } =
          job.partial ??
          (job.split || request.selections
            ? await this.selectedBoards(owner, job, request)
            : { batches: [async () => ready], signal: job.abort.signal })
        const results = (job.partial?.results ?? []) as T[]
        for (let i = results.length; i < batches.length; i++) {
          signal.throwIfAborted()
          const selected = await batches[i]()
          signal.throwIfAborted()
          const suffix = batches.length > 1 ? "（" + (i + 1) + "/" + batches.length + "）" : ""
          const batchTitle =
            Array.from(title)
              .slice(0, DESIGN_TITLE_LIMIT - suffix.length)
              .join("") + suffix
          const result = await work(
            {
              ...selected,
              source: job.source,
              workspace: job.workspace,
              title: batchTitle,
              designSystem: job.designSystem,
              conversion: job.conversion,
              requirementOrigin: job.requirementOrigin,
              comparisonScene: job.comparisonScene,
              packageKind: job.prepared?.sourceKind,
              batchIndex: i,
              batchCount: batches.length
            },
            signal
          )
          if (result.status !== "created" && result.status !== "inserted") return result
          results.push(result)
          if (results.length < batches.length)
            job.partial = { fingerprint, results, batches, signal }
        }
        job.partial = undefined
        const additionalSessions = results
          .slice(1)
          .flatMap((item) => ("session" in item ? [item.session] : []))
        return additionalSessions.length ? { ...results[0], additionalSessions } : results[0]
      } catch (error) {
        if (job.partial && !job.partial.signal.aborted)
          throw new Error(
            "已保存 " +
              job.partial.results.length +
              " 份画布，请保持原选择重试，将从下一份继续。 " +
              publicCaptureMessage(error instanceof Error ? error.message : String(error))
          )
        throw error
      } finally {
        if (!job.partial) await this.removeScratch(job)
      }
    })
    job.committing = { fingerprint, promise: pending }
    try {
      const result = await pending
      if (result.status === "created" || result.status === "inserted") {
        job.receipt = { fingerprint, result }
        job.ready = undefined
        job.candidates = undefined
        for (const page of request.selections?.slice(1) ?? []) this.cancel(owner, page.jobId)
      }
      return result
    } finally {
      job.committing = undefined
    }
  }

  private evictReceipts() {
    if (this.jobs.size < splitPageLimit) return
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
