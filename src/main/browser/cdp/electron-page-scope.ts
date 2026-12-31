import { BUILTIN_BROWSER_LOG_PREFIX } from "../../../shared/browser-types"
import { randomUUID } from "node:crypto"
import { copyFile } from "node:fs/promises"
import { join } from "node:path"
import type { Cookie, CookiesSetDetails, DownloadItem, Session, WebContents } from "electron"
import type { ConnectOverCDPTransport } from "playwright-core"

type Params = Record<string, any>
type Command = { id: number; method: string; params?: Params; sessionId?: string }
type Tab = { contents: WebContents; opener?: WebContents; group?: string }
type Attached = { tab: Tab; info: Params; sessionId: string; cleanup(): void }

const pageDomains = new Set([
  "Accessibility",
  "Animation",
  "Audits",
  "CSS",
  "DOM",
  "DOMDebugger",
  "DOMSnapshot",
  "DOMStorage",
  "Debugger",
  "Emulation",
  "Fetch",
  "Input",
  "Inspector",
  "Log",
  "Network",
  "Overlay",
  "Page",
  "Performance",
  "Profiler",
  "Runtime",
  "Schema",
  "WebAudio"
])
const debuggerUsers = new WeakMap<WebContents, { users: number; attachedHere: boolean }>()

function useDebugger(contents: WebContents): () => void {
  let entry = debuggerUsers.get(contents)
  if (!entry) {
    const attachedHere = !contents.debugger.isAttached()
    if (attachedHere) contents.debugger.attach("1.3")
    entry = { users: 0, attachedHere }
    debuggerUsers.set(contents, entry)
  }
  const owner = entry
  owner.users++
  return () => {
    if (--owner.users) return
    debuggerUsers.delete(contents)
    if (owner.attachedHere && !contents.isDestroyed() && contents.debugger.isAttached())
      contents.debugger.detach()
  }
}

export async function withPageDebugger<T>(
  contents: WebContents,
  run: (debug: Electron.Debugger) => Promise<T>
): Promise<T> {
  const release = useDebugger(contents)
  try {
    return await run(contents.debugger)
  } finally {
    release()
  }
}

const nativeIds = new WeakMap<WebContents, Promise<string>>()
export function electronPageTargetId(contents: WebContents): Promise<string> {
  const cached = nativeIds.get(contents)
  if (cached) return cached
  const result = withPageDebugger(
    contents,
    async (debug) => (await debug.sendCommand("Target.getTargetInfo")).targetInfo.targetId as string
  )
  nativeIds.set(contents, result)
  void result.catch(() => nativeIds.delete(contents))
  return result
}

function chromeCookie(cookie: Cookie) {
  return {
    ...cookie,
    domain: cookie.domain ?? "",
    path: cookie.path || "/",
    expires: cookie.expirationDate ?? -1,
    sameSite:
      cookie.sameSite === "no_restriction"
        ? "None"
        : cookie.sameSite === "strict"
          ? "Strict"
          : "Lax"
  }
}

function electronCookie(cookie: Params): CookiesSetDetails {
  const domain = String(cookie.domain ?? "").replace(/^\./, "")
  return {
    url: cookie.url ?? (cookie.secure ? "https://" : "http://") + domain + (cookie.path || "/"),
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain?.startsWith(".") ? cookie.domain : undefined,
    path: cookie.path,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    ...(cookie.expires > 0 ? { expirationDate: cookie.expires } : {}),
    sameSite:
      cookie.sameSite === "None"
        ? "no_restriction"
        : cookie.sameSite === "Strict"
          ? "strict"
          : "lax"
  }
}

/** Only explicitly registered Electron pages can be discovered or attached. No Chromium debugging port. */
export class ElectronPageScope {
  readonly tabs = new Map<WebContents, Tab>()
  readonly clients = new Set<ElectronPageConnection>()
  private watchingDownloads = false

  constructor(
    readonly profile: () => Session,
    readonly create: (url: string, group?: string, profile?: Session) => Promise<WebContents>,
    private readonly managesDownloadPath: boolean,
    readonly newProfile?: (id: string) => Session,
    readonly primary?: () => WebContents | null
  ) {}

  add(contents: WebContents, opener?: WebContents, group?: string): void {
    if (this.tabs.has(contents)) return
    const tab = { contents, opener, group }
    this.tabs.set(contents, tab)
    contents.once("destroyed", () => {
      this.tabs.delete(contents)
      for (const client of this.clients) client.remove(tab)
    })
    for (const client of this.clients) client.add(tab)
  }

  connect(): ElectronPageConnection {
    const client = new ElectronPageConnection(this)
    this.clients.add(client)
    if (!this.watchingDownloads) {
      this.profile().on("will-download", this.download)
      this.watchingDownloads = true
    }
    return client
  }

  disconnect(client: ElectronPageConnection): void {
    this.clients.delete(client)
    if (!this.clients.size && this.watchingDownloads) {
      this.profile().off("will-download", this.download)
      this.watchingDownloads = false
    }
  }

  watchProfile(profile: Session): () => void {
    profile.on("will-download", this.download)
    return () => profile.off("will-download", this.download)
  }

  private download = (_event: Electron.Event, item: DownloadItem, source: WebContents) => {
    if (!this.tabs.has(source)) return
    const guid = randomUUID()
    const destinations: string[] = []
    const receivers: ElectronPageConnection[] = []
    for (const client of this.clients) {
      const attachment = client.attached.get(source)
      if (!attachment) continue
      const directory = client.downloadPaths.get(attachment.tab.group)
      if (!directory) continue
      destinations.push(join(directory, guid))
      receivers.push(client)
      client.downloads.set(guid, item)
      client.emit("Browser.downloadWillBegin", {
        guid,
        frameId: attachment.info.targetId,
        url: item.getURL(),
        suggestedFilename: item.getFilename()
      })
    }
    if (!receivers.length) {
      if (this.managesDownloadPath || this.tabs.get(source)?.group) item.cancel()
      return
    }
    if (this.managesDownloadPath || this.tabs.get(source)?.group) item.setSavePath(destinations[0])
    item.once("done", (_event, state) => {
      const saved = item.getSavePath()
      void Promise.all(
        receivers.map(async (client, index) => {
          let delivered = state === "completed"
          if (delivered && saved !== destinations[index]) {
            try {
              await copyFile(saved, destinations[index])
            } catch {
              delivered = false
            }
          }
          client.downloads.delete(guid)
          client.emit("Browser.downloadProgress", {
            guid,
            state: delivered ? "completed" : "canceled"
          })
        })
      )
    })
  }
}

export class ElectronPageConnection implements ConnectOverCDPTransport {
  onmessage?: (message: object) => void
  onclose?: (reason?: string) => void
  readonly attached = new Map<WebContents, Attached>()
  readonly downloads = new Map<string, DownloadItem>()
  readonly downloadPaths = new Map<string | undefined, string>()
  private readonly manualSessions = new Set<string>()
  private readonly pending = new Map<WebContents, Promise<Attached>>()
  private readonly pages = new Map<string, Attached>()
  private readonly sessions = new Map<string, Attached>()
  private readonly browserSessions = new Set<string>()
  private readonly profiles = new Map<string, { session: Session; release: () => void }>()
  private autoAttach = false
  private closed = false
  private readonly commandTimers = new Set<ReturnType<typeof setTimeout>>()

  constructor(private readonly scope: ElectronPageScope) {}

  emit(method: string, params: Params, sessionId?: string): void {
    if (!this.closed) this.onmessage?.({ method, params, sessionId })
  }

  add(tab: Tab): void {
    if (this.autoAttach && (!tab.group || this.profiles.has(tab.group)))
      void this.attach(tab).catch(() => {})
  }

  remove(tab: Tab): void {
    const target = this.attached.get(tab.contents)
    if (!target) return
    this.attached.delete(tab.contents)
    this.pages.delete(target.info.targetId)
    for (const [id, item] of this.sessions) {
      if (item !== target) continue
      this.sessions.delete(id)
      if (
        this.manualSessions.delete(id) &&
        !tab.contents.isDestroyed() &&
        tab.contents.debugger.isAttached()
      ) {
        void tab.contents.debugger
          .sendCommand("Target.detachFromTarget", { sessionId: id })
          .catch(() => {})
      }
    }
    target.cleanup()
    this.emit("Target.detachedFromTarget", {
      sessionId: target.sessionId,
      targetId: target.info.targetId
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const timer of this.commandTimers) clearTimeout(timer)
    this.commandTimers.clear()
    this.scope.disconnect(this)
    for (const item of [...this.attached.values()]) this.remove(item.tab)
    for (const group of this.profiles.keys()) this.disposeProfile(group)
    this.browserSessions.clear()
    this.downloads.clear()
    this.downloadPaths.clear()
    this.onclose?.()
  }

  send(value: object): void {
    if (this.closed) return
    const { id, method, params = {}, sessionId } = value as Command
    const started = Date.now()
    // Log protocol names only: arguments and responses may contain page data,
    // credentials or scripts. This also covers commands blocked during attachment.
    const timer = setTimeout(() => {
      this.commandTimers.delete(timer)
      console.warn(`${BUILTIN_BROWSER_LOG_PREFIX}[CDP] command still pending`, {
        method,
        pageSession: !!sessionId,
        elapsedMs: Date.now() - started
      })
    }, 10_000)
    timer.unref?.()
    this.commandTimers.add(timer)
    const settled = (outcome: "completed" | "failed") => {
      clearTimeout(timer)
      this.commandTimers.delete(timer)
      if (Date.now() - started >= 10_000 && !this.closed) {
        console.info(`${BUILTIN_BROWSER_LOG_PREFIX}[CDP] slow command settled`, {
          method,
          pageSession: !!sessionId,
          elapsedMs: Date.now() - started,
          outcome
        })
      }
    }
    void this.command(method, params, sessionId).then(
      (result) => {
        settled("completed")
        if (!this.closed) this.onmessage?.({ id, result: result ?? {}, sessionId })
      },
      (error) => {
        settled("failed")
        if (!this.closed)
          this.onmessage?.({
            id,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : "Browser command failed"
            },
            sessionId
          })
      }
    )
  }

  private attach(tab: Tab): Promise<Attached> {
    const existing = this.attached.get(tab.contents)
    if (existing) return Promise.resolve(existing)
    const pending = this.pending.get(tab.contents)
    if (pending) return pending
    const next = this.attachPage(tab).finally(() => this.pending.delete(tab.contents))
    this.pending.set(tab.contents, next)
    return next
  }

  private async attachPage(tab: Tab): Promise<Attached> {
    const { contents } = tab
    const release = useDebugger(contents)
    const debug = contents.debugger
    try {
      const { targetInfo } = await debug.sendCommand("Target.getTargetInfo")
      const { sessionId } = await debug.sendCommand("Target.attachToTarget", {
        targetId: targetInfo.targetId,
        flatten: true
      })
      if (this.closed || contents.isDestroyed() || !this.scope.tabs.has(contents)) {
        if (!contents.isDestroyed())
          await debug.sendCommand("Target.detachFromTarget", { sessionId }).catch(() => {})
        throw new Error("浏览器页面已关闭")
      }
      const opener = tab.opener && this.attached.get(tab.opener)?.info.targetId
      const info = {
        ...targetInfo,
        type: "page",
        ...(tab.group ? { browserContextId: tab.group } : {}),
        ...(opener ? { openerId: opener } : {})
      }
      const target: Attached = {
        tab,
        info,
        sessionId,
        cleanup: () => {
          debug.off("message", receive)
          debug.off("detach", detached)
          if (!contents.isDestroyed() && debug.isAttached())
            void debug.sendCommand("Target.detachFromTarget", { sessionId }).catch(() => {})
          release()
        }
      }
      const detached = () => this.remove(tab)
      const receive = (_event: Electron.Event, method: string, params: Params, from: string) => {
        if (this.sessions.get(from) !== target) return
        if (method === "Target.attachedToTarget") {
          if (
            !["iframe", "worker", "service_worker", "shared_worker"].includes(
              params.targetInfo?.type
            )
          )
            return
          this.sessions.set(params.sessionId, target)
        } else if (method === "Target.detachedFromTarget") {
          if (this.sessions.get(params.sessionId) !== target) return
          this.sessions.delete(params.sessionId)
        } else if (method.startsWith("Target.")) return
        this.emit(method, params, from)
      }
      debug.on("message", receive)
      debug.once("detach", detached)
      this.attached.set(contents, target)
      this.sessions.set(sessionId, target)
      this.pages.set(info.targetId, target)
      this.emit("Target.attachedToTarget", {
        targetInfo: info,
        sessionId,
        waitingForDebugger: false
      })
      return target
    } catch (error) {
      release()
      throw error
    }
  }

  private disposeProfile(id: string): void {
    const profile = this.profiles.get(id)
    if (!profile) throw new Error("浏览器上下文已关闭")
    this.profiles.delete(id)
    profile.release()
    this.downloadPaths.delete(id)
    for (const tab of this.scope.tabs.values())
      if (tab.group === id && !tab.contents.isDestroyed()) tab.contents.close()
  }

  private profileFor(params: Params, target?: Attached): Session {
    const group = params.browserContextId ?? target?.tab.group
    if (!group) return this.scope.profile()
    const profile = this.profiles.get(group)
    if (!profile || (target && group !== target.tab.group)) throw new Error("登录资料范围无效")
    return profile.session
  }

  private async command(method: string, params: Params, sessionId?: string): Promise<unknown> {
    if (this.closed) throw new Error("浏览器连接已关闭")
    const target = sessionId ? this.sessions.get(sessionId) : undefined
    if (sessionId && !target && !this.browserSessions.has(sessionId))
      throw new Error("页面已关闭或不属于当前浏览器")
    const selected = params.targetId ? this.pages.get(params.targetId) : target
    if (params.targetId && !selected) throw new Error("页面已关闭或不属于当前浏览器")
    const rootInfo = { type: "browser", targetId: "browser", title: "", url: "", attached: true }
    switch (method) {
      case "Browser.getVersion":
        return {
          protocolVersion: "1.3",
          product: "Chrome/" + process.versions.chrome,
          revision: "",
          userAgent: this.scope.profile().getUserAgent(),
          jsVersion: process.versions.v8
        }
      case "Target.getBrowserContexts":
        return { browserContextIds: [...this.profiles.keys()] }
      case "Target.createBrowserContext": {
        if (target || !this.scope.newProfile) throw new Error("当前浏览器不支持创建临时上下文")
        const id = randomUUID()
        const profile = this.scope.newProfile(id)
        this.profiles.set(id, { session: profile, release: this.scope.watchProfile(profile) })
        return { browserContextId: id }
      }
      case "Target.disposeBrowserContext":
        if (target) throw new Error("无权关闭上下文")
        this.disposeProfile(params.browserContextId)
        return {}
      case "Target.getTargets":
        return { targetInfos: [...this.pages.values()].map((p) => p.info) }
      case "Target.getTargetInfo":
        return { targetInfo: selected?.info ?? rootInfo }
      case "Target.setDiscoverTargets":
        return {}
      case "Target.attachToBrowserTarget": {
        const id = randomUUID()
        this.browserSessions.add(id)
        return { sessionId: id }
      }
      case "Target.setAutoAttach":
        if (target) return target.tab.contents.debugger.sendCommand(method, params, sessionId)
        this.autoAttach = params.autoAttach === true
        if (this.autoAttach) {
          const primaryPage = this.scope.primary?.()
          const primary = primaryPage && this.scope.tabs.get(primaryPage)
          if (primary) await this.attach(primary)
          const others = [...this.scope.tabs.values()].filter(
            (tab) => tab !== primary && (!tab.group || this.profiles.has(tab.group))
          )
          await Promise.all(others.map((tab) => this.attach(tab)))
        }
        return {}
      case "Target.attachToTarget": {
        if (!selected || (target && selected !== target)) throw new Error("无权连接此页面")
        const result = await selected.tab.contents.debugger.sendCommand(method, {
          targetId: selected.info.targetId,
          flatten: true
        })
        if (this.closed || this.attached.get(selected.tab.contents) !== selected) {
          if (!selected.tab.contents.isDestroyed())
            await selected.tab.contents.debugger
              .sendCommand("Target.detachFromTarget", result)
              .catch(() => {})
          throw new Error("浏览器页面已关闭")
        }
        this.manualSessions.add(result.sessionId)
        this.sessions.set(result.sessionId, selected)
        return result
      }
      case "Target.detachFromTarget": {
        if (this.browserSessions.delete(params.sessionId)) return {}
        const child = this.sessions.get(params.sessionId)
        if (!child || (target && child !== target)) throw new Error("无权断开此页面")
        if (params.sessionId === child.sessionId) throw new Error("主页面连接仍在使用")
        this.sessions.delete(params.sessionId)
        this.manualSessions.delete(params.sessionId)
        return child.tab.contents.debugger.sendCommand(method, { sessionId: params.sessionId })
      }
      case "Target.createTarget": {
        if (target) throw new Error("无权在此浏览器上下文新建页面")
        const profile = this.profileFor(params)
        const contents = await this.scope.create(
          params.url ?? "about:blank",
          params.browserContextId,
          profile
        )
        const tab = this.scope.tabs.get(contents)
        if (!tab) throw new Error("新页面未就绪")
        return { targetId: (await this.attach(tab)).info.targetId }
      }
      case "Target.closeTarget":
        if (!selected || (target && selected !== target)) throw new Error("无权关闭此页面")
        selected.tab.contents.close()
        return { success: true }
      case "Target.activateTarget":
        if (!selected || (target && selected !== target)) throw new Error("无权切换此页面")
        selected.tab.contents.focus()
        return {}
      case "Browser.setDownloadBehavior":
        if (target) throw new Error("下载范围无效")
        this.profileFor(params)
        if (params.behavior === "allowAndName" && typeof params.downloadPath === "string")
          this.downloadPaths.set(params.browserContextId, params.downloadPath)
        else this.downloadPaths.delete(params.browserContextId)
        return {}
      case "Browser.cancelDownload":
        this.downloads.get(params.guid)?.cancel()
        return {}
      case "Storage.getCookies":
        return {
          cookies: (await this.profileFor(params, target).cookies.get({})).map(chromeCookie)
        }
      case "Storage.setCookies":
        await Promise.all(
          params.cookies.map((cookie: Params) =>
            this.profileFor(params, target).cookies.set(electronCookie(cookie))
          )
        )
        return {}
      case "Storage.clearCookies":
        await this.profileFor(params, target).clearStorageData({ storages: ["cookies"] })
        return {}
    }
    if (!target || !pageDomains.has(method.split(".")[0]))
      throw new Error("此操作不属于当前浏览器页面")
    return target.tab.contents.debugger.sendCommand(method, params, sessionId)
  }
}
