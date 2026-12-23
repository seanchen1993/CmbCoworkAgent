import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { isSameGitWorkspacePath, normalizeWorkspacePathKey } from "../../../../shared/workspace-path"
import { CodeViewer } from "./CodeViewer"

const fileViewer = readFileSync(new URL("./FileViewer.tsx", import.meta.url), "utf8")
const tabbedPanel = readFileSync(new URL("./TabbedPanel.tsx", import.meta.url), "utf8")
const previewMode = readFileSync(new URL("../../lib/file-preview-mode.ts", import.meta.url), "utf8")
const codeViewer = readFileSync(new URL("./CodeViewer.tsx", import.meta.url), "utf8")
const rendererStyles = readFileSync(new URL("../../index.css", import.meta.url), "utf8")
const highlightWorker = readFileSync(new URL("./code-highlight-worker.ts", import.meta.url), "utf8")
const previewIpc = readFileSync(
  new URL("../../../../main/ipc/file-preview.ts", import.meta.url),
  "utf8"
)
const previewReader = readFileSync(
  new URL("../../../../main/workspace-file-preview/reader.ts", import.meta.url),
  "utf8"
)
const rightPanel = readFileSync(new URL("../panels/RightPanel.tsx", import.meta.url), "utf8").replaceAll("\r\n", "\n")
const resourcePreviewRequestHook = readFileSync(
  new URL("../../lib/use-resource-preview-request.ts", import.meta.url),
  "utf8"
)
const resourcePanelOverlay = readFileSync(
  new URL("../panels/ResourcePanelOverlay.tsx", import.meta.url),
  "utf8"
)
const overlayDrawer = readFileSync(new URL("../panels/OverlayDrawer.tsx", import.meta.url), "utf8")
const latestCompletedResource = readFileSync(
  new URL("../../lib/latest-completed-resource.ts", import.meta.url),
  "utf8"
)
const modelsIpc = readFileSync(new URL("../../../../main/ipc/models.ts", import.meta.url), "utf8")
const preload = readFileSync(new URL("../../../../preload/index.ts", import.meta.url), "utf8")
const harnessIpc = readFileSync(
  new URL("../../../../main/ipc/harness-board.ts", import.meta.url),
  "utf8"
)
const externalGrants = readFileSync(
  new URL("../../../../main/services/external-file-read-tokens.ts", import.meta.url),
  "utf8"
)
const trustedToolPreview = readFileSync(
  new URL("../../../../main/services/trusted-tool-file-preview.ts", import.meta.url),
  "utf8"
)
const messageBubble = readFileSync(new URL("../chat/MessageBubble.tsx", import.meta.url), "utf8")
const htmlPreview = readFileSync(
  new URL("../chat/previews/HtmlPreview.tsx", import.meta.url),
  "utf8"
)
const htmlSrcDoc = readFileSync(new URL("../../lib/html-srcdoc.ts", import.meta.url), "utf8")
const agentRuntime = readFileSync(
  new URL("../../../../main/agent/runtime.ts", import.meta.url),
  "utf8"
)
const localSandbox = readFileSync(
  new URL("../../../../main/agent/local-sandbox.ts", import.meta.url),
  "utf8"
)
const mediaProtocol = readFileSync(
  new URL("../../../../main/workspace-file-preview/media-protocol.ts", import.meta.url),
  "utf8"
)

describe("persisted active file preview isolation", () => {
  it("routes the active tab through one stable latest-wins lane with generation cleanup", () => {
    expect(tabbedPanel).toContain('requestLane="active-file-tab"')
    expect(fileViewer).toContain("generationRef")
    expect(fileViewer).toContain("cancelFilePreview")
    expect(fileViewer).toContain("requestToken")
    expect(fileViewer).toContain("大文件按页预览")
  })

  it("remounts the active viewer when either the task or file path changes", () => {
    const activeViewer = tabbedPanel.match(/<FileViewer\b[\s\S]*?\/>/)?.[0]

    expect(activeViewer).toBeDefined()
    expect(activeViewer).toMatch(
      /key=\{JSON\.stringify\(\[\s*threadId,\s*activeFile\.path\s*\]\)\}/
    )
  })

  it("uses bounded IPC for files, HTML stylesheets, and Markdown dependencies", () => {
    expect(fileViewer).not.toContain("readBinaryFile(")
    expect(fileViewer).not.toContain("readExternalBinaryFile(")
    expect(fileViewer).not.toContain("base64Content")
    expect(fileViewer).toContain("openMediaPreview")
    expect(fileViewer).toContain("readFilePreview")
    expect(fileViewer).toContain("MAX_HTML_DEPENDENCY_REQUESTS")
    expect(fileViewer).toContain("MAX_HTML_DEPENDENCY_BYTES")
    expect(fileViewer).toContain("readHtmlDependencyFile")
    expect(fileViewer).toContain("budget.htmlReads.get(resolvedPath)")
    expect(fileViewer).toContain("budget.htmlReads.set(resolvedPath, pending)")
    expect(fileViewer).toContain("MAX_MARKDOWN_IMAGE_SOURCE_BYTES")
  })

  it("keeps workbench Markdown previews on the exact Bot delivery receipt", () => {
    const viewer = rightPanel.match(/<FileViewer\b[\s\S]*?\/>/)?.[0]
    expect(rightPanel).toContain("botDeliverySource?.threadId === threadId")
    expect(rightPanel).toContain("{ botDeliverySource: deliverySource, markdownBasePath }")
    expect(rightPanel).toContain("botDeliveryMarkdown={previewExternalAuthorizationForCurrentThread?.botDeliverySource}")
    expect(rightPanel).toContain("markdownBasePath={previewExternalAuthorizationForCurrentThread?.markdownBasePath}")
    expect(rightPanel).toContain("(!resolved.inWorkspace || Boolean(botDeliveryMarkdown))")
    expect(viewer).toContain("markdownBasePath={markdownBasePath}")
    expect(viewer).toContain("botDeliveryMarkdown={botDeliveryMarkdown}")
    expect(fileViewer).toContain("{ botDeliveryImage }")
  })

  it("rejects a renewed tool grant for a different literal POSIX filename", () => {
    const condition = rightPanel.match(
      /if \(\s*(current\.toolCallId &&[\s\S]+?)\s*\) \{\s*throw new Error\("工具文件预览来源已变化，已拒绝复用授权"\)/
    )?.[1]
    expect(condition).toBeDefined()
    vi.stubGlobal("window", { electron: { process: { platform: "linux" } } })
    try {
      const rejects = (previousPath: string, renewedPath: string) => runInNewContext(condition!, {
        current: { toolCallId: "read-file" },
        latest: { filePath: previousPath },
        refreshed: { filePath: renewedPath },
        isSameGitWorkspacePath,
        normalizeWorkspaceFileKey: normalizeWorkspacePathKey
      })

      const literalBackslash = "/outside/reports\\notes.txt"
      const trailingSpace = "/outside/notes.txt "
      expect(rejects(literalBackslash, literalBackslash)).toBe(false)
      expect(rejects(trailingSpace, trailingSpace)).toBe(false)
      expect(rejects(literalBackslash, "/outside/reports/notes.txt")).toBe(true)
      expect(rejects(trailingSpace, "/outside/notes.txt")).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("saves formal snapshots by their exact receipt without exposing their storage folder", async () => {
    const revealCondition = rightPanel.match(/const canRevealInFolder = ([^\n]+)/)?.[1]
    expect(revealCondition).toBeDefined()
    const receipt = { threadId: "original", assistantMessageId: "message", callId: "delivery", fileIndex: 0 }
    for (const inWorkspace of [true, false]) {
      for (const authorized of [true, false]) {
        const scope = { resolved: { inWorkspace }, hasExternalPreviewAuthorization: authorized }
        expect(runInNewContext(revealCondition!, { ...scope, botDeliveryMarkdown: receipt })).toBe(false)
        expect(runInNewContext(revealCondition!, { ...scope, botDeliveryMarkdown: undefined })).toBe(inWorkspace || authorized)
      }
    }
    const saveBody = rightPanel.match(/const saveDelivery = async \(\) => \{([\s\S]*?)\n {2}\}\n/)?.[1]
    expect(saveBody).toBeDefined()
    let finish!: () => void
    const save = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    const pending = { current: false }
    const setSaving = vi.fn()
    const handler = runInNewContext(`(async () => {${saveBody}})`, {
      window: { api: { bots: { exportDeliveredFile: save } } },
      botDeliveryMarkdown: receipt, deliverySavePending: pending, setSavingDelivery: setSaving,
      toast: { error: vi.fn() }
    }) as () => Promise<void>
    const first = handler()
    await handler()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith(receipt)
    finish()
    await first
    expect(pending.current).toBe(false)
    expect(setSaving.mock.calls).toEqual([[true], [false]])
    expect(rightPanel).toContain('{botDeliveryMarkdown ? <button')
    expect(rightPanel).toContain('data-testid="resource-preview-save-delivery"')
  })

  it("keeps Shiki parsing and highlighting off the renderer UI thread", () => {
    expect(codeViewer).not.toContain('from "shiki/')
    expect(codeViewer).toContain("requestCodeHighlight")
    expect(highlightWorker).toContain('from "shiki/core"')
    expect(highlightWorker).toContain("MAX_HIGHLIGHT_HTML_CHARS")
  })

  it("shows line numbers for opted-in short source and starts from the page's first line", () => {
    const input = { filePath: "C:\\workspace\\notes.txt", content: "first\r\nsecond\r\n" }
    const preview = renderToStaticMarkup(createElement(CodeViewer, input))
    expect(preview).not.toContain("data-source-line-number")
    expect(preview).toContain(input.filePath)

    const source = renderToStaticMarkup(createElement(CodeViewer, {
      ...input, showLineNumbers: true, firstLineNumber: 19
    }))
    expect(source).toContain('data-source-line-number="19"')
    expect(source).toContain('data-source-line-number="20"')
    expect(source).not.toContain('data-source-line-number="21"')
    expect(source).not.toContain(input.filePath)
    expect(source).not.toContain("first\r")
  })

  it("assembles bounded web-source pages and soft-wraps compact minified source", () => {
    expect(fileViewer).toContain("assembleBoundedTextPreview")
    expect(fileViewer).toContain("WEB_SOURCE_PREVIEW_MAX_BYTES")
    expect(fileViewer).toContain("textPreviewKind")
    expect(codeViewer).toContain("shouldSoftWrapCodePreview")
    expect(codeViewer).toContain("shiki-content-soft-wrap")
    expect(rendererStyles).toContain(".shiki-content-soft-wrap pre")
    expect(rendererStyles).toContain(".shiki-content.shiki-content-soft-wrap .line")
  })

  it("renders workspace-tab HTML in isolation while resource previews stay source-only", () => {
    expect(tabbedPanel).toContain("workspaceFilePreviewModeForPath(activeFile.path)")
    expect(tabbedPanel).toContain("previewMode={activeFilePreviewMode}")
    expect(tabbedPanel).toContain('activeFilePreviewMode === "preview" ? "workspace-scripted"')
    expect(fileViewer).toContain('htmlPreviewPolicy === "workspace-scripted"')
    expect(fileViewer).toContain("!externalFullPath")
    expect(fileViewer).toContain('workspacePathKind === "relative"')
    expect(fileViewer).toContain('previewKind === "html"')
    expect(fileViewer).toContain("<HtmlPreview")
    expect(previewMode).toContain('return "html"')
    expect(previewMode).toContain('input.previewMode === "preview"')
    expect(rightPanel).toContain("resourcePreviewModeForPath(filePath)")
    expect(rightPanel).not.toContain("htmlPreviewPolicy=")
    expect(rightPanel).not.toContain("onRequestBrowserMode")
    expect(rightPanel).not.toContain("browserPreviewUrl")
    const filePreviewRequest = resourcePanelOverlay.match(
      /const handlePreviewRequest = useCallback\(([\s\S]*?)\n {2}\}, \[[^\]]*\]\)/
    )?.[1]
    expect(filePreviewRequest).toContain('setMode("preview")')
    expect(filePreviewRequest).not.toContain('setMode("browser")')
    expect(htmlPreview).toContain("buildHtmlPreviewDocument")
    expect(htmlPreview).toContain('visualEditEnabled ? "allow-same-origin" : "allow-scripts"')
    expect(htmlPreview).not.toContain("setSrcDocContent(content)")
    expect(htmlPreview).not.toContain("allow-modals")
    expect(htmlSrcDoc).toContain("\"default-src 'none'\"")
    expect(htmlSrcDoc).toContain("iframe, frame, fencedframe, object, embed")
    expect(htmlSrcDoc).toContain('content.replace(/<\\/style/gi, "\\\\3C /style")')
    expect(htmlSrcDoc).toContain("serialization fixed point")
  })

  it("lets the file viewer own scrolling inside the available right-panel height", () => {
    expect(rightPanel).not.toContain("PREVIEW_MAX_HEIGHT")
    expect(rightPanel).not.toContain('height: "100vh"')
    expect(rightPanel).toContain('data-testid="resource-preview-surface"')
    expect(rightPanel).toContain('data-testid="resource-preview"')
    expect(rightPanel).toContain('data-testid="resource-preview-content"')
    expect(rightPanel).toContain(
      'className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"'
    )
    expect(rightPanel).not.toContain(
      "overflow-y-auto overflow-x-hidden right-panel-scroll bg-background flex-1 min-h-0"
    )
    expect(rightPanel).toContain("{onFullscreenChange ? (")
  })

  it("keeps an explicit overlay file request until the drawer closes", () => {
    const handledRequest = resourcePanelOverlay.match(
      /const clearHandledPreviewRequest = useCallback\(\(\) => \{([\s\S]*?)\n {2}\}, \[clearPreview\]\)/
    )?.[1]
    const closeOverlay = resourcePanelOverlay.match(
      /const close = useCallback\(\(\) => \{([\s\S]*?)\n {2}\}, \[detachBrowser, parentPreview\.clear, sidePreview\.clear\]\)/
    )?.[1]

    expect(handledRequest).toBeDefined()
    expect(handledRequest).not.toContain("setFilePreview(null)")
    expect(resourcePanelOverlay).toContain("const { clear: clearPreview } = preview")
    expect(handledRequest).toContain("clearPreview()")
    expect(closeOverlay).toBeDefined()
    expect(closeOverlay).toContain("setFilePreview(null)")
    expect(closeOverlay).toContain("setFilePreviewThreadId(null)")
    expect(resourcePanelOverlay).toContain('if (mode === "preview") return')
    expect(resourcePanelOverlay).toContain(
      "onRequestPreviewMode={handlePreviewModeRequest}"
    )
    expect(resourcePanelOverlay).not.toContain(
      'onRequestPreviewMode={() => selectMode("preview")}'
    )
  })

  it("requires a trusted-source grant instead of exposing renderer path-to-token minting", () => {
    expect(previewIpc).toContain('"externalGrant" in source')
    expect(previewIpc).toContain("resolveExternalFileReadGrant")
    expect(previewIpc).not.toMatch(/record\.externalFullPath/)
    expect(fileViewer).toContain("externalPreviewGrant")
    expect(fileViewer).toContain("await resolveExternalPreviewGrant()")
    expect(fileViewer).not.toContain("requestExternalFileRead")
    const knowledgeHandler = harnessIpc.slice(
      harnessIpc.indexOf('"harnessBoard:getKnowledgePreview"'),
      harnessIpc.indexOf('"harnessBoard:cancelKnowledgePreviewRequests"')
    )
    expect(knowledgeHandler).toContain("return readKnowledgeBasePreviewInWorker(")
    expect(knowledgeHandler).not.toContain("issueExternalFileReadGrant")
    expect(knowledgeHandler).not.toContain("authorizeKnowledgePreview")
    expect(externalGrants).toContain("realpath(entry.rootPath)")
    expect(externalGrants).toContain("realpath(candidate)")
    expect(previewIpc).toContain('"workspace:authorizeToolFilePreview"')
    expect(previewIpc).toContain("authorizeTrustedToolFilePreview(")
    expect(trustedToolPreview).toContain("AsyncLocalStorage<ActiveTrustedToolFilePreviewContext>")
    expect(trustedToolPreview).toContain("recordTrustedToolFilePreviewSource")
    expect(trustedToolPreview).toContain("threadGeneration !== currentThreadGeneration")
    expect(trustedToolPreview).toContain("external: false")
    const previewEvents = readFileSync(new URL("../../lib/resource-preview-events.ts", import.meta.url), "utf8")
    expect(messageBubble).toContain("openToolFilePreview(threadId, resolvedToolCall.id, previewPath)")
    expect(previewEvents).toContain("authorizeToolFilePreview({ threadId, toolCallId })")
    expect(previewEvents).toContain("const intentId = beginOpenResourcePreviewIntent(threadId)")
    expect(rightPanel).toContain("toolCallId: latestResourceEvent.toolCallId")
    expect(rightPanel).toContain("isCurrentOpenResourcePreviewIntent(")
    expect(resourcePreviewRequestHook).toContain("isCurrentOpenResourcePreviewIntent(")
    expect(resourcePreviewRequestHook).toContain("invalidateOpenResourcePreviewIntent(previousThreadId)")
    expect(resourcePanelOverlay).toContain('setMode("preview")')
    expect(rightPanel).toContain("const canRevealInFolder = !botDeliveryMarkdown")
    expect(rightPanel).toContain("if (!resolved.inWorkspace)")
    expect(rightPanel).toContain("if (!canRevealInFolder)")
    expect(rightPanel).toContain("disabled={!canRevealInFolder}")
    expect(rightPanel).toContain('data-testid="resource-preview-reveal"')
    expect(agentRuntime).toContain("createTrustedToolFilePreviewContextMiddleware(threadId)")
    expect(localSandbox).toContain('recordTrustedToolFilePreviewSource(resolvedPath, "read")')
    expect(localSandbox).toContain('recordTrustedToolFilePreviewSource(resolvedPath, "write")')
    expect(localSandbox).toContain('recordTrustedToolFilePreviewSource(resolvedPath, "edit")')
    for (const removedChannel of [
      "workspace:requestExternalFileRead",
      "workspace:readExternalFile",
      "workspace:readExternalBinaryFile"
    ]) {
      expect(modelsIpc).not.toContain(removedChannel)
      expect(preload).not.toContain(removedChannel)
    }
  })

  it("keeps collapsed resource drawers from inheriting standard right-panel state", () => {
    expect(resourcePanelOverlay).toContain("if (!usePreviewDrawer) return null")
    expect(resourcePanelOverlay).toContain("if (!usePreviewDrawer || !drawerInScope) close()")
    const directModeSelection = resourcePanelOverlay.match(
      /if \(standardRightPanelMounted[^\n]*\{([\s\S]*?)\n {6}\}/
    )?.[1]
    expect(directModeSelection).toContain("close()")
    expect(directModeSelection).toContain("setRightModule(nextMode)")
    expect(resourcePanelOverlay).toContain("setOpen(false)")
    expect(resourcePanelOverlay).toContain("const { clear: clearParentPreview } = parentPreview")
    expect(resourcePanelOverlay).toContain("const { clear: clearSidePreview } = sidePreview")
    expect(resourcePanelOverlay).toContain("clearParentPreview()")
    expect(resourcePanelOverlay).toContain("clearSidePreview()")
    expect(resourcePanelOverlay).toMatch(
      /const close = useCallback\(\(\) => \{[\s\S]*?setOpen\(false\)[\s\S]*?detachBrowser\(\)/
    )
  })

  it("keeps the resource drawer resizable and closes it only from the close button", () => {
    expect(overlayDrawer).toContain('role="separator"')
    expect(overlayDrawer).toContain('aria-orientation="vertical"')
    expect(overlayDrawer).toContain('document.body.style.cursor = "col-resize"')
    expect(overlayDrawer).toContain("setWidth(clampWidth(nextWidth))")
    expect(overlayDrawer).toContain("clampThreadPreviewRatio(nextWidth, available)")
    expect(overlayDrawer).toContain('className="pointer-events-none absolute inset-0')
    expect(overlayDrawer).toContain("onClick={onClose}")
    expect(overlayDrawer).not.toContain("handleBackdropClick")
    expect(overlayDrawer).not.toContain("suppressBackdropCloseRef")
  })

  it("defers ambiguous POSIX path intent until main applies the authoritative boundary", () => {
    expect(tabbedPanel).toContain('workspacePathKind="relative"')
    expect(rightPanel).toContain("workspacePathKind={previewFileSource.workspacePathKind}")
    expect(rightPanel).toContain("latestResourceEvent.workspacePathKind")
    expect(latestCompletedResource).toContain("inferWorkspacePreviewPathKind(filePath, platform)")
    expect(fileViewer).toContain("workspacePathKind")
    expect(previewIpc).toContain('workspacePathKind: source.workspacePathKind ?? "relative"')
    expect(previewIpc).toContain('workspacePathKind === "auto"')
    expect(previewReader).toContain('workspacePathKind === "absolute"')
    expect(previewReader).toContain('workspacePathKind === "auto"')
    expect(previewReader.indexOf("pathResolver.isAbsolute(filePath)")).toBeLessThan(
      previewReader.indexOf("isPathInside(root, candidate, pathResolver)")
    )
  })

  it("supports streaming Range/HEAD and hardens unknown active content", () => {
    expect(mediaProtocol).toContain('request.method !== "GET" && request.method !== "HEAD"')
    expect(mediaProtocol).toContain('request.headers.get("range")')
    expect(mediaProtocol).toContain('request.method === "HEAD" || currentSize === 0')
    expect(mediaProtocol).toContain("entry.fileHandle.createReadStream")
    expect(mediaProtocol).not.toContain("createReadStream(entry.filePath")
    expect(previewIpc).toContain("openStableFileHandle(")
    expect(previewIpc).not.toContain("workspace:filePreviewOpenExternal")
    expect(preload).not.toContain("openFilePreviewExternally")
    expect(mediaProtocol).toContain('"x-content-type-options", "nosniff"')
    expect(mediaProtocol).toContain('"content-disposition"')
    expect(previewIpc).toContain("图片超过 32 MiB，不在应用内解码")
    expect(fileViewer).toContain("!media.inlineAllowed || !mediaPreviewUrl")
    expect(previewIpc).not.toContain('svg: "image/svg+xml"')
  })
})
