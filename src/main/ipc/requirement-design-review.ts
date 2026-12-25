import { lstat, readFile, realpath } from "node:fs/promises"
import path from "node:path"
import { BrowserWindow, type IpcMain } from "electron"
import type { CanvasDocument } from "../../shared/design-canvas"
import { CANVAS_MAX_ASSETS_BYTES } from "../../shared/design-canvas-scene"
import {
  REQUIREMENT_DESIGN_CANVAS_PAGE_CHANNEL,
  REQUIREMENT_DESIGN_HANDOFF_CHANNEL,
  REQUIREMENT_DESIGN_REVIEW_CHANNEL,
  type RequirementDesignHandoffResult,
  type RequirementDesignReviewRequest,
  type RequirementDesignReviewResult,
  type RequirementHandoffPrototype
} from "../../shared/requirement-design-review"
import type { RequirementDesignPageRecord } from "../../shared/requirement-design-source"
import { getDb } from "../db"
import { getOpenworkDir } from "../storage"
import { CanvasDocumentStore } from "../services/design/canvas/document-store"
import {
  DesignCanvasEditorHost,
  getDesignCanvasEditorHost
} from "../services/design/canvas/editor-host"
import { assertDesignPackagePath } from "../services/design/design-package"
import { designSourceDigest, readDesignSourceBundle } from "../services/design/requirement-baseline"
import {
  designReviewRoot,
  requireDesignId,
  trustedPageRecord
} from "../services/design/requirement-generation"
import {
  classifyRequirementOrigin,
  createRequirementDesignReader,
  requirementDesignPageKey
} from "../services/design/requirement-source"
import { createRequirementComparisonWorker } from "../services/design/requirement-worker-client"
import {
  readDesignConversation,
  withDesignSessionMutationLock
} from "../services/design/conversation-execution"
import { DesignSessionStore } from "../services/design/session-store"
import { assertChatAttachmentWindow } from "./chat-attachment-window"
import type { RequirementIndexItem } from "./requirements"

async function readDesignRequirement(reqId: string): Promise<RequirementIndexItem> {
  requireDesignId(reqId)
  const root = await realpath(getOpenworkDir())
  const file = path.join(root, "requirements", "index.json")
  assertDesignPackagePath(root, file)
  const index = JSON.parse(await readFile(file, "utf8")) as { list?: RequirementIndexItem[] }
  const item = index.list?.find((item) => item.reqId === reqId && item.source?.design)
  if (!item) throw new Error("未找到设计来源")
  return item
}

function validateSourcePage(page: RequirementDesignPageRecord) {
  if (
    page.sessionId !== page.selector.sessionId ||
    requirementDesignPageKey(page.selector) !== page.pageKey
  ) {
    throw new Error("设计页面标识无效")
  }
}

async function readAcceptedBundle(reqId: string, page: RequirementDesignPageRecord) {
  const reference = page.reviewSnapshot
  if (!reference) throw new Error("缺少已同步快照")
  const root = await realpath(getOpenworkDir())
  const folder = path.join(
    designReviewRoot(root, reqId, reference.generationId),
    requireDesignId(page.pageKey)
  )
  assertDesignPackagePath(root, folder)
  return readDesignSourceBundle(folder, reference.sha256)
}

export async function renderCanvasSnapshot(
  bundle: Awaited<ReturnType<typeof readAcceptedBundle>>,
  document: CanvasDocument
): Promise<Uint8Array> {
  const inline = document.scene.graph.images as { $canvasType?: string; entries?: unknown }
  const inlineEntries = inline?.$canvasType === "map" && Array.isArray(inline.entries) ? inline.entries : []
  if (inlineEntries.length && Object.keys(document.assets).length)
    throw new Error("Mixed scene image transports")
  const images: Record<string, Uint8Array> = Object.create(null)
  const files = new Set(bundle.files)
  let size = 0
  for (const [id, ref] of Object.entries(document.assets)) {
    const name = `assets/${ref.sha256}.${ref.ext}`
    if (
      !files.has(name) ||
      !Number.isSafeInteger(ref.bytes) ||
      ref.bytes < 0 ||
      (size += ref.bytes) > CANVAS_MAX_ASSETS_BYTES
    ) {
      throw new Error("画布快照资源无法预览")
    }
    const bytes = await readFile(path.join(bundle.root, name))
    if (bytes.length !== ref.bytes || designSourceDigest(bytes) !== `sha256:${ref.sha256}`) {
      throw new Error("画布快照资源已改变")
    }
    images[id] = Uint8Array.from(bytes)
  }
  const scene = Object.keys(images).length
    ? {
        ...document.scene,
        graph: {
          ...document.scene.graph,
          images: { $canvasType: "map", entries: [] }
        }
      }
    : document.scene
  const owner = new BrowserWindow({
    show: false,
    width: 1024,
    height: 800,
    webPreferences: { sandbox: true }
  })
  const host = new DesignCanvasEditorHost({ backgroundThrottling: false })
  try {
    await host.attach(owner)
    const signal = AbortSignal.timeout(20_000)
    await host.command(
      { type: "load_scene_json", json: JSON.stringify(scene), ...(Object.keys(images).length ? { images } : {}), durable: true },
      { signal }
    )
    const result = await host.command(
      { type: "capture_target_png", nodeId: scene.pageId },
      { signal }
    )
    if (!("bytes" in result)) throw new Error("画布快照无法渲染")
    return result.bytes
  } finally {
    try {
      await host.dispose()
    } finally {
      if (!owner.isDestroyed()) owner.destroy()
    }
  }
}

function createSavedDesignReader() {
  const sessions = new DesignSessionStore(getDb())
  const files = new CanvasDocumentStore()
  return createRequirementDesignReader({
    getSession: (id) => {
      if (!readDesignConversation(id)) throw new Error("设计会话不存在")
      const session = sessions.get(id)
      if (!session) throw new Error("设计会话不存在")
      return session
    },
    getSessionRoute: (id) => sessions.getSessionRoute(id),
    available: () => undefined,
    compare: createRequirementComparisonWorker(
      path.join(__dirname, "requirement-design-worker.js")
    ),
    readCanvas: async (id) => {
      const session = sessions.get(id)
      const head = sessions.canvasHead(id)
      if (!session?.workspacePath || !head) throw new Error("画布页面不存在")
      const workspace = await realpath(session.workspacePath)
      const document = await files.read(workspace, id, head.revision, head.sha256)
      await files.verifyRequirementAssets(workspace, document)
      const file = path.join(await files.root(workspace, id), "canvas.json")
      assertDesignPackagePath(workspace, file)
      const info = await lstat(file)
      if (
        !info.isFile() ||
        info.size !== Buffer.byteLength(JSON.stringify(document)) ||
        designSourceDigest(await readFile(file)) !== `sha256:${head.sha256}`
      ) {
        throw new Error("画布产物尚未同步到已提交修订")
      }
      const origin = classifyRequirementOrigin(session)
      const baseline = origin?.generationScope === "delta" ? origin.baseline : undefined
      let legacyBaseline
      if (
        (baseline?.kind === "canvas" && baseline.id === "revision-0") ||
        (!baseline && !session.state.requirementOrigin && head.source === "url")
      ) {
        try {
          legacyBaseline = await files.read(
            workspace,
            id,
            0,
            baseline?.sha256 ?? (head.revision === 0 ? head.sha256 : undefined)
          )
          await files.verifyRequirementAssets(workspace, legacyBaseline)
        } catch {
          legacyBaseline = undefined
        }
      }
      return {
        document,
        file,
        assetRoot: await files.assetsDirectory(workspace, id),
        legacyBaseline
      }
    }
  })
}

type ReadDesignPage = ReturnType<typeof createRequirementDesignReader>["read"]

function matchesAcceptedOrigin(
  page: RequirementDesignPageRecord,
  live: Awaited<ReturnType<ReadDesignPage>>
) {
  const record = trustedPageRecord(live)
  return (
    record.pageKey === page.pageKey &&
    record.origin === page.origin &&
    record.baselineId === page.baselineId
  )
}

export async function resolveDesignHandoffPrototypes(
  item: RequirementIndexItem,
  read: ReadDesignPage,
  readBundle = readAcceptedBundle
): Promise<RequirementHandoffPrototype[]> {
  const bound = new Set(
    item.prdManifest?.functions.flatMap((fn) =>
      fn.prototypeDesignPageKey ? [`${fn.prototypeDesignPageKey}:${fn.htmlId}`] : []
    )
  )
  const pages =
    item.source.design?.pages.filter((page) => bound.has(`${page.pageKey}:${page.sessionId}`)) ?? []
  const result: RequirementHandoffPrototype[] = []
  for (const page of pages) {
    const entry = { pageKey: page.pageKey, title: page.title }
    let state: "missing" | "replaced" = "missing"
    try {
      validateSourcePage(page)
      const live = await read(page.selector, { previewOnly: true })
      if (matchesAcceptedOrigin(page, live)) {
        result.push({ ...entry, revision: "live", path: live.htmlFile })
        continue
      }
      state = "replaced"
    } catch {
      // Fall back to the accepted archive for this bound page.
    }
    try {
      validateSourcePage(page)
      const bundle = await readBundle(item.reqId, page)
      result.push({
        ...entry,
        revision: "snapshot",
        path: path.join(bundle.root, bundle.entryPath)
      })
    } catch {
      result.push({ ...entry, revision: "missing", state })
    }
  }
  return result
}

export function registerRequirementDesignReviewHandlers(
  ipcMain: IpcMain,
  getMainWindow: () => BrowserWindow | null
): void {
  let reader: ReturnType<typeof createSavedDesignReader> | undefined
  let renderingCanvas = false
  const getReader = () => (reader ??= createSavedDesignReader())
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
  ipcMain.handle(
    REQUIREMENT_DESIGN_HANDOFF_CHANNEL,
    async (event, reqId: string): Promise<RequirementDesignHandoffResult> => {
      try {
        assertChatAttachmentWindow(event, getMainWindow)
        const prototypes = await resolveDesignHandoffPrototypes(
          await readDesignRequirement(reqId),
          (selector, options) =>
            withDesignSessionMutationLock(selector.sessionId, () =>
              getReader().read(selector, options)
            )
        )
        assertChatAttachmentWindow(event, getMainWindow)
        return { success: true, prototypes }
      } catch (error) {
        return { success: false, error: message(error) }
      }
    }
  )
  ipcMain.handle(
    REQUIREMENT_DESIGN_REVIEW_CHANNEL,
    async (
      event,
      request: RequirementDesignReviewRequest
    ): Promise<RequirementDesignReviewResult> => {
      try {
        assertChatAttachmentWindow(event, getMainWindow)
        const item = await readDesignRequirement(request.reqId)
        const page = item.source.design?.pages.find((page) => page.pageKey === request.pageKey)
        if (!page) throw new Error("设计页面不属于当前需求")
        validateSourcePage(page)
        let content: string
        if (request.view === "canvas-snapshot" && page.selector.kind === "canvas") {
          const bundle = await readAcceptedBundle(item.reqId, page)
          if (bundle.entryPath !== "canvas.json") throw new Error("画布快照无效")
          content = await readFile(path.join(bundle.root, bundle.entryPath), "utf8")
          if (renderingCanvas) throw new Error("正在渲染其他画布快照，请稍后重试")
          renderingCanvas = true
          try {
            const document = JSON.parse(content) as CanvasDocument
            if (
              document.sessionId !== page.sessionId ||
              document.scene.pageId !== page.selector.pageId
            ) {
              throw new Error("画布快照页面不匹配")
            }
            const image = await renderCanvasSnapshot(bundle, document)
            assertChatAttachmentWindow(event, getMainWindow)
            return { success: true, image }
          } catch {
            // The verified document remains available when this machine cannot render it.
          } finally {
            renderingCanvas = false
          }
        } else if (request.view === "changes") {
          const current = await withDesignSessionMutationLock(page.sessionId, () =>
            getReader().read(page.selector)
          )
          if (!matchesAcceptedOrigin(page, current))
            throw new Error("设计页面已替换，请确认来源后重新生成")
          content = JSON.stringify(
            {
              title: current.summary.title,
              diagnostics: current.summary.diagnostics,
              changes: current.changes
            },
            null,
            2
          )
        } else {
          throw new Error("设计来源预览类型无效")
        }
        assertChatAttachmentWindow(event, getMainWindow)
        const limit = 256 * 1024
        return {
          success: true,
          content: content.slice(0, limit),
          truncated: content.length > limit
        }
      } catch (error) {
        return { success: false, error: message(error) }
      }
    }
  )
  ipcMain.handle(
    REQUIREMENT_DESIGN_CANVAS_PAGE_CHANNEL,
    async (
      event,
      request: {
        sessionId: string
        attachmentId: string
        pageId?: string
      }
    ) => {
      const owner = assertChatAttachmentWindow(event, getMainWindow)
      return getDesignCanvasEditorHost().selectRequirementPage(owner, request)
    }
  )
}
