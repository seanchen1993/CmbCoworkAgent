import { isAbsolute, win32 } from "node:path"
import type {
  BrowserDeviceSize,
  BrowserRecordedAction,
  BrowserRecordingDraftUpdateInput,
  BrowserRecordingEnvironment,
  BrowserRecordingSession,
  BrowserNavigationSource,
  ScriptRecordingStartOptions
} from "../../../../shared/browser-types"
import {
  parseScriptRecordingScript,
  withScriptRecordingDeviceViewport
} from "../../../../shared/browser-script-recording"
import { connectInAppBrowser, invalidateSharedBrowserConnection } from "../common/browser-connection-service"
import { JavaScriptLanguageGenerator } from "../common/playwright-codegen/codegen/javascript"
import { generateCode } from "../common/playwright-codegen/codegen/language"
import type { ActionInContext, Action, Signal } from "../common/playwright-codegen/codegen/actions"

type RecorderContext = import("playwright").BrowserContext & {
  _startRecording: (
    options: { language: string },
    sink: {
      actionAdded: (page: unknown, action: unknown, code: string) => void
      actionUpdated: (page: unknown, action: unknown, code: string) => void
      signalAdded: (page: unknown, signal: unknown, code: string) => void
    }
  ) => Promise<void>
  _stopRecording: () => Promise<void>
}

interface ActiveRecorder {
  browser: import("playwright").Browser
  context: RecorderContext
  page: import("playwright").Page
  sessionId: string
  base: string
  actions: ActionInContext[]
  lastActionIndex: number
}

let activeSession: BrowserRecordingSession | null = null
let lastSession: BrowserRecordingSession | null = null
let recorder: ActiveRecorder | null = null
let sessionNumber = 0
let pendingNavigation: { url?: string; expiresAt: number } | null = null
const listeners = new Set<(session: BrowserRecordingSession) => void>()

// npm Playwright 的 _startRecording 负责采集动作，但 sink 只返回单步代码，
// 没有公开的 API 可将选中页面的 Action[] 生成完整 Playwright Test 脚本。
// 直接拼接回调代码曾产生 page1 与测试中的 page 不匹配；因此这里复用
// 从上游复制的 Codegen 生成器。若上游提供公开的完整脚本 API，可替换此处。
function generateUpstreamTest(actions: ActionInContext[]) {
  return generateCode(actions, new JavaScriptLanguageGenerator(true), {
    browserName: "chromium",
    launchOptions: {},
    contextOptions: {}
  })
}

function filePathForRecordedUpload(value: string): string {
  if (!/^[a-z]:\\fakepath\\/iu.test(value) && (isAbsolute(value) || win32.isAbsolute(value))) return value
  return `/请填写文件的完整路径/${win32.basename(value)}`
}

function normalizeRecordedAction(action: Action): Action {
  if (action.name === "fill" && /^[a-z]:\\fakepath\\/iu.test(action.text)) {
    return {
      name: "setInputFiles",
      selector: action.selector,
      files: [filePathForRecordedUpload(action.text)]
    }
  }
  if (action.name === "setInputFiles") {
    return { ...action, files: action.files.map(filePathForRecordedUpload) }
  }
  return action
}

function normalizeViewport(value?: BrowserDeviceSize): BrowserDeviceSize | undefined {
  if (!value || !Number.isFinite(value.width) || !Number.isFinite(value.height)) return undefined
  if (value.width <= 0 || value.height <= 0) return undefined
  return { width: Math.round(value.width), height: Math.round(value.height) }
}

function view(session: BrowserRecordingSession | null): BrowserRecordingSession {
  if (!session) return { source: "script", status: "idle", actions: [], script: generateUpstreamTest([]).text }
  return {
    ...session,
    actions: session.actions.map((action) => ({
      ...action,
      locator: action.locator
        ? { ...action.locator, framePath: action.locator.framePath?.slice() }
        : undefined
    })),
    variableActionIds: session.variableActionIds?.slice(),
    variableActionNames: session.variableActionNames ? { ...session.variableActionNames } : undefined,
    script: session.script || session.scriptPrefix || generateUpstreamTest([]).text
  }
}

function emit(): void {
  if (!activeSession) return
  const current = view(activeSession)
  for (const listener of listeners) listener(current)
}

function renderRecordedCode(recording: ActiveRecorder): void {
  const session = activeSession
  if (!session || session.id !== recording.sessionId || session.status !== "recording") return
  const generated = generateUpstreamTest(recording.actions)
  if (session.scriptPrefix) {
    const end = recording.base.lastIndexOf("\n});")
    if (end < 0) return
    session.script = `${recording.base.slice(0, end)}\n${generated.actionTexts.join("\n")}\n${recording.base.slice(end + 1)}`
  } else {
    session.script = generated.text
  }
  try {
    const parsed = parseScriptRecordingScript(session.script, "script")
    session.actions = parsed.actions
    session.variableActionIds = parsed.variableActionIds
    session.variableActionNames = parsed.variableActionNames
  } catch (error) {
    console.warn("[BrowserScriptRecording] failed to parse action metadata", error)
  }
  emit()
}

export function startScriptRecording(options: ScriptRecordingStartOptions = {}): BrowserRecordingSession {
  if (activeSession) {
    if ((activeSession.sessionId ?? "app-browser") !== (options.sessionId ?? "app-browser"))
      throw new Error("其他浏览器会话正在录制，请先结束该录制")
    return view(activeSession)
  }
  const seedScript = options.seedScript?.trim() ?? ""
  const parsed = seedScript
    ? parseScriptRecordingScript(seedScript, "script")
    : { actions: [] as BrowserRecordedAction[], variableActionIds: [], variableActionNames: {} }
  sessionNumber += 1
  const currentUrl = options.currentUrl?.trim()
  const initialActions: ActionInContext[] = !seedScript && currentUrl && currentUrl !== "about:blank"
    ? [{ pageGuid: "page", signals: [], action: { name: "navigate", url: currentUrl } }]
    : []
  activeSession = {
    id: `script-recording-${Date.now()}-${sessionNumber}`,
    sessionId: options.sessionId,
    source: "script",
    status: "recording",
    threadId: options.threadId?.trim(),
    startedAt: new Date().toISOString(),
    scriptPrefix: seedScript || undefined,
    scriptPrefixActionCount: seedScript ? parsed.actions.length : undefined,
    libraryFileName: options.libraryFileName?.trim() || undefined,
    libraryDisplayName: options.libraryDisplayName?.trim() || undefined,
    deviceViewport: normalizeViewport(options.deviceViewport),
    actions: parsed.actions,
    variableActionIds: parsed.variableActionIds,
    variableActionNames: parsed.variableActionNames,
    script: seedScript || generateUpstreamTest(initialActions).text
  }
  if (!seedScript && currentUrl && currentUrl !== "about:blank") {
    activeSession.actions.push({
      id: `script-navigation-${sessionNumber}`,
      kind: "navigate",
      source: "script",
      timestamp: new Date().toISOString(),
      url: currentUrl,
      navigationSource: "explicit"
    })
  }
  pendingNavigation = null
  lastSession = null
  return view(activeSession)
}

export async function startUpstreamScriptRecording(): Promise<void> {
  const session = activeSession
  if (!session?.id || recorder) return
  const { browser, context, page } = await connectInAppBrowser({
    sessionId: session.sessionId,
    threadId: session.threadId,
    deviceViewport: session.deviceViewport,
    isCancelled: () => activeSession !== session
  })
  if (activeSession !== session) return
  const upstream = context as RecorderContext
  if (typeof upstream._startRecording !== "function") {
    throw new Error("当前 Playwright 版本不支持程序化录制")
  }
  const next: ActiveRecorder = {
    browser,
    context: upstream,
    page,
    sessionId: session.id,
    base: view(session).script,
    actions: !session.scriptPrefix && session.actions[0]?.kind === "navigate"
      ? [{ pageGuid: "page", signals: [], action: { name: "navigate", url: session.actions[0].url } }]
      : [],
    lastActionIndex: -1
  }
  await upstream._startRecording({ language: "playwright-test" }, {
    actionAdded: (eventPage, action) => {
      if (eventPage !== next.page || activeSession?.status !== "recording") return
      next.actions.push({ pageGuid: "page", action: normalizeRecordedAction(action as Action), signals: [] })
      next.lastActionIndex = next.actions.length - 1
      renderRecordedCode(next)
    },
    actionUpdated: (eventPage, action) => {
      if (eventPage !== next.page || activeSession?.status !== "recording") return
      if (next.lastActionIndex >= 0) next.actions[next.lastActionIndex] = { pageGuid: "page", action: normalizeRecordedAction(action as Action), signals: next.actions[next.lastActionIndex].signals }
      else {
        next.actions.push({ pageGuid: "page", action: normalizeRecordedAction(action as Action), signals: [] })
        next.lastActionIndex = next.actions.length - 1
      }
      renderRecordedCode(next)
    },
    signalAdded: (eventPage, signal) => {
      if (eventPage !== next.page || activeSession?.status !== "recording") return
      if (next.lastActionIndex >= 0) next.actions[next.lastActionIndex].signals.push(signal as Signal)
      renderRecordedCode(next)
    }
  }).catch(async (error) => {
    await invalidateSharedBrowserConnection(browser)
    throw error
  })
  if (activeSession !== session) {
    await upstream._stopRecording().catch(async () => {
      await invalidateSharedBrowserConnection(browser)
    })
    return
  }
  recorder = next
}

export function pauseScriptRecording(): BrowserRecordingSession {
  if (activeSession?.status === "recording") {
    activeSession.status = "paused"
    if (recorder) recorder.lastActionIndex = -1
  }
  pendingNavigation = null
  return view(activeSession ?? lastSession)
}

export function resumeScriptRecording(): BrowserRecordingSession {
  if (activeSession?.status === "paused") activeSession.status = "recording"
  pendingNavigation = null
  return view(activeSession ?? lastSession)
}

export function updateScriptRecordingDraft(input: BrowserRecordingDraftUpdateInput): BrowserRecordingSession {
  if (!activeSession) throw new Error("当前没有可保存的录制会话")
  const script = input.script?.trim()
  if (!script) throw new Error("当前没有可保存的脚本内容")
  const parsed = parseScriptRecordingScript(script, "script")
  activeSession.script = script
  activeSession.scriptPrefix = script
  activeSession.scriptPrefixActionCount = parsed.actions.length
  activeSession.actions = parsed.actions
  activeSession.variableActionIds = parsed.variableActionIds
  activeSession.variableActionNames = parsed.variableActionNames
  if (recorder) {
    recorder.base = script
    recorder.actions = []
    recorder.lastActionIndex = -1
  }
  pendingNavigation = null
  return view(activeSession)
}

export async function stopScriptRecording(environment?: BrowserRecordingEnvironment): Promise<BrowserRecordingSession> {
  if (!activeSession) return view(lastSession)
  const stopping = activeSession
  const activeRecorder = recorder
  recorder = null
  if (activeRecorder) {
    await activeRecorder.context._stopRecording().catch(async (error) => {
      console.warn("[BrowserScriptRecording] failed to stop Playwright recorder", error)
      await invalidateSharedBrowserConnection(activeRecorder.browser)
    })
  }
  if (activeSession !== stopping) return view(lastSession ?? activeSession)
  const viewport = normalizeViewport(environment?.deviceViewport)
  if (viewport) {
    stopping.deviceViewport = viewport
    if (stopping.script) stopping.script = withScriptRecordingDeviceViewport(stopping.script, viewport)
    if (stopping.scriptPrefix) stopping.scriptPrefix = withScriptRecordingDeviceViewport(stopping.scriptPrefix, viewport)
  }
  stopping.status = "completed"
  stopping.stoppedAt = new Date().toISOString()
  lastSession = stopping
  activeSession = null
  pendingNavigation = null
  return view(lastSession)
}

export function getScriptRecording(): BrowserRecordingSession {
  return view(activeSession ?? lastSession)
}

export function onScriptRecordingChange(listener: (session: BrowserRecordingSession) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function markNextScriptNavigationExplicit(url?: string, sessionId?: string): void {
  if (activeSession?.status !== "recording" ||
    (activeSession.sessionId ?? "app-browser") !== (sessionId ?? "app-browser")
  )
    return
  pendingNavigation = { url: url?.trim(), expiresAt: Date.now() + 10_000 }
}

export function recordScriptNavigation(url: string, source: BrowserNavigationSource = "explicit",
  sessionId?: string
): void {
  if (activeSession?.status !== "recording" ||
    (activeSession.sessionId ?? "app-browser") !== (sessionId ?? "app-browser")
  )
    return
  const nextUrl = url.trim()
  if (!nextUrl || nextUrl === "about:blank") return
  if (source === "implicit") {
    if (!pendingNavigation || pendingNavigation.expiresAt < Date.now()) return
    if (pendingNavigation.url && pendingNavigation.url !== nextUrl) return
  }
  pendingNavigation = null
  if (!recorder) return
  recorder.actions.push({ pageGuid: "page", signals: [], action: { name: "navigate", url: nextUrl } })
  renderRecordedCode(recorder)
}

export function resetScriptRecordingForTests(): void {
  activeSession = null
  lastSession = null
  recorder = null
  sessionNumber = 0
  pendingNavigation = null
  listeners.clear()
}
