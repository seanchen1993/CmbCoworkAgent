import { getDb } from "../../db"
import { onDesignAuthorizationsChanged } from "../design/conversation-execution"
import { normalizeConversationSubject, type ConversationSubject } from "../../../shared/conversation-subject"
import { ImDeliveryOrder } from "./delivery-order"
import { BotImChannelService } from "./bot-channel-service"
import type { LocalBotHost } from "../../bots/host"
import { botImScopeId } from "../../bots/im-gateway-store"
import type { AgentRunDelivery } from "../../agent/agent-run-service"
import {
  deleteLegacyChatXRobotCredentials,
  getBuiltinRobotSettings,
  getBuiltinRobotSimulator as localSimulator,
  getUserInfo,
  hasLegacyChatXRobotCredentials,
  saveBuiltinRobotSettings
} from "../../storage"
import type {
  BuiltinRobotRouteStatus,
  BuiltinRobotFeatureBindingStatus,
  BuiltinRobotGrantableFeature,
  BuiltinRobotRemoteAccessOverview,
  BuiltinRobotSettings,
  BuiltinRobotStatus
} from "../../types"
import { notifyRemoteThreadChanged } from "../../agent/renderer-stream-mirror"
import { refreshEnterpriseLogin } from "../enterprise-login-refresh"
import { imCardPublisher } from "./card-publisher"
import { imCardReceiptRouter } from "./card-receipt-router"
import { imConversationStateStore } from "./conversation-state"
import { imEventStore } from "./event-store"
import { ImGatewayWsClient, type ImGatewayWsStatus } from "./gateway-ws-client"
import { directoryEndpoint, searchDirectory, type DirectoryContext } from "./user-directory"
import { USER_DIRECTORY_PATH } from "../../../shared/user-directory"
import { normalizeImGatewayUrlOverride } from "./gateway-url"
import { ImUnifiedBotService } from "./service"
import { imFeatureBindingService } from "./feature-binding-service"
import { imRemoteAccessService } from "./remote-access-service"
import type { ImGrantRouteIdentity } from "./remote-grant-store"

type StatusListener = (status: BuiltinRobotStatus) => void

const ROUTE_RECONCILIATION_ERROR = "远程会话路由自动修复失败；收到下一条招乎消息时会重试。"

function environmentGatewayUrl(): string | null {
  const env = (
    import.meta as ImportMeta & {
      env?: { VITE_UNIFIED_IM_GATEWAY_WS_URL?: string }
    }
  ).env
  return env?.VITE_UNIFIED_IM_GATEWAY_WS_URL?.trim() || null
}

function configuredGatewayUrl(): string | null {
  const simulator = localSimulator()
  if (simulator) return simulator.url
  return getBuiltinRobotSettings().gatewayUrl ?? environmentGatewayUrl()
}

function botGatewayIdentity(): string {
  return localSimulator() ? "local-dev-zhaohu" : configuredGatewayUrl() ?? ""
}

function diagnosticGatewayUrl(): string | null {
  const configured = configuredGatewayUrl()
  if (!configured) return null
  try {
    const url = new URL(configured)
    url.username = ""
    url.password = ""
    url.search = ""
    url.hash = ""
    return url.toString()
  } catch {
    return null
  }
}

function directoryContext(): DirectoryContext {
  const simulator = localSimulator()
  if (simulator) {
    return {
      url: new URL(USER_DIRECTORY_PATH, simulator.page).href,
      token: simulator.token,
      scope: botImScopeId("local-dev-zhaohu", simulator.token)
    }
  }
  const gateway = configuredGatewayUrl()
  const url = directoryEndpoint(
    gateway, import.meta.env.MAIN_VITE_IM_DIRECTORY_HTTP_URL, import.meta.env.MAIN_VITE_IM_DIRECTORY_ST_HTTP_URL
  )
  if (!url) throw new Error("当前招乎环境未配置通讯录，可先建群再邀请成员。")
  const { token, account, error } = currentIdentity()
  if (!token) throw new Error(error || "请先登录 App 再查询通讯录。")
  return { url, token, scope: botImScopeId(url, gateway ?? "", account || token) }
}

function currentIdentity(): { token: string | null; account?: string; error: string | null } {
  const simulator = localSimulator()
  if (simulator) return { token: simulator.token, error: null }
  try {
    const user = getUserInfo()
    return {
      token: user?.ystIdToken?.trim() || null,
      account: user?.ystId || user?.sapId,
      error: null
    }
  } catch {
    return { token: null, error: "登录信息异常，请重新登录。" }
  }
}

/**
 * Single lifecycle owner for the built-in robot. Renderer and IPC code only
 * observe this manager; they never own WebSocket clients or Agent services.
 */
export class BuiltinRobotManager {
  private client: ImGatewayWsClient | null = null
  private botChannel: BotImChannelService | null = null
  private getBotHost: (() => LocalBotHost) | null = null
  setBotHostResolver(resolver: () => LocalBotHost): void {
    this.getBotHost = resolver
  }
  botChannelStatus(): Awaited<ReturnType<import("../../../shared/bots/im-channel").BotImClient["status"]>> {
    const reason = this.client?.groupCreationUnavailableReason?.()
    const realm = botGatewayIdentity()
    const { account, token } = currentIdentity()
    return {
      connected: this.client?.isAuthenticated() ?? false,
      available: this.client?.supportsBotChannel() ?? false,
      ...(this.client?.supportsGroupCreation?.() ? { groupCreation: true } : {}),
      ...(reason ? { groupCreationUnavailableReason: reason } : {}),
      scope: botImScopeId(realm, this.gatewayStatus.principalId ?? ""),
      accountScope: botImScopeId(realm, token ? account || token : ""),
      simulatorUrl: localSimulator()?.page
    }
  }
  // Directory access is independent of the IM socket and enabled/connected switches.
  searchUsers(keyword: unknown) {
    return searchDirectory(keyword, directoryContext)
  }

  directoryScope(): string {
    return directoryContext().scope
  }

  requireBotChannel(): BotImChannelService {
    if (!this.botChannel || !this.client?.supportsBotChannel())
      throw new Error("请在内置机器人设置中连接支持 Bot 接入的网关")
    return this.botChannel
  }
  private service: ImUnifiedBotService | null = null
  private appVersion = "unknown"
  private listeners = new Set<StatusListener>()
  private lifecycle: Promise<void> = Promise.resolve()
  private gatewayStatus: ImGatewayWsStatus = {
    connectionState: "offline",
    authenticationFailed: false,
    sessionId: null,
    principalId: null,
    lastConnectedAt: null,
    lastError: null,
    lastHandshakeStatus: null,
    lastCloseCode: null,
    lastCloseReason: null,
    lastTransportError: null,
    reconnectAttempt: 0,
    routes: []
  }
  private managerError: string | null = null
  private activeIdentityToken: string | null = null
  private activeAccount?: string
  private activeEndpoint?: string | null
  private confirmedRoute: ImGrantRouteIdentity | null = null
  private routeReconciliation: Promise<void> = Promise.resolve()
  private getAgentRunDelivery: () => AgentRunDelivery | null = () => null

  setAgentRunDeliveryResolver(resolver: () => AgentRunDelivery | null): void {
    this.getAgentRunDelivery = resolver
  }

  start(appVersion?: string): Promise<void> {
    if (appVersion?.trim()) this.appVersion = appVersion.trim()
    return this.enqueue(() => this.startNow())
  }

  announceAppQuit(): void {
    const principal = this.gatewayStatus.principalId
    const channel = this.botChannel
    channel?.prepareAppQuit()
    if (!channel || !principal) return
    try {
      this.client?.announceAppQuit(() => channel.quitNoticeBindings(principal))
    } catch (error) {
      console.warn("[IM] Could not announce application exit", error)
    }
  }

  stop(): Promise<void> {
    return this.enqueue(() => this.stopNow())
  }

  reconnect(): Promise<BuiltinRobotStatus> {
    return this.enqueue(async () => {
      // Use the same disconnect/resume path as a dropped socket. Replacing the
      // channel permanently closes the pending questions it owns.
      if (this.client && this.botChannel?.realm === botImScopeId(botGatewayIdentity()) &&
          getBuiltinRobotSettings().enabled && this.activeIdentityToken &&
          this.activeIdentityToken === currentIdentity().token && !this.client.isReconnectBlocked()) {
        this.client.reconnect()
      } else {
        await this.stopNow()
        await this.startNow()
      }
      return this.getStatus()
    })
  }

  disconnect(): Promise<BuiltinRobotStatus> {
    return this.enqueue(async () => {
      await this.stopNow()
      return this.getStatus()
    })
  }

  refreshIdentity(): Promise<void> {
    return this.enqueue(async () => {
      const identity = currentIdentity()
      if (!getBuiltinRobotSettings().enabled) {
        this.emitStatus()
      } else if (this.client && identity.account && identity.account === this.activeAccount &&
          identity.token && this.activeIdentityToken && identity.token !== this.activeIdentityToken &&
          configuredGatewayUrl() === this.activeEndpoint && !this.client.isReconnectBlocked()) {
        // The same account can also rotate its token from the settings/enterprise login path.
        this.activeIdentityToken = identity.token
        this.client.reconnect()
      } else if (!this.client || identity.token !== this.activeIdentityToken) {
        await this.stopNow()
        await this.startNow()
      } else {
        this.emitStatus()
      }
    })
  }

  updateSettings(updates: Partial<BuiltinRobotSettings>): Promise<BuiltinRobotStatus> {
    return this.enqueue(async () => {
      const previous = getBuiltinRobotSettings()
      const normalizedUpdates = {
        ...updates,
        ...(updates.gatewayUrl !== undefined
          ? { gatewayUrl: normalizeImGatewayUrlOverride(updates.gatewayUrl) }
          : {})
      }
      const settings = saveBuiltinRobotSettings(normalizedUpdates)
      if (!settings.enabled) {
        await this.stopNow()
      } else if (!previous.enabled || previous.gatewayUrl !== settings.gatewayUrl) {
        await this.stopNow()
        await this.startNow()
      } else if (!this.client) {
        await this.startNow()
      } else {
        this.emitStatus()
      }
      return this.getStatus()
    })
  }

  hasActiveRuns(): boolean {
    return this.service?.hasActiveRuns() === true
  }

  abortThreadFromDesktop(threadId: string): boolean {
    return this.service?.abortThreadFromDesktop(threadId) ?? false
  }

  subscribe(listener: StatusListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getStatus(): BuiltinRobotStatus {
    const settings = getBuiltinRobotSettings()
    const identity = currentIdentity()
    const summary = imEventStore.getStatusSummary()
    const routeMap = new Map<string, BuiltinRobotRouteStatus>()
    for (const conversation of imConversationStateStore.listConversations()) {
      routeMap.set(conversation.conversationKey, {
        principalId: conversation.principalId,
        conversationKey: conversation.conversationKey,
        state: conversation.state
      })
    }
    for (const route of this.gatewayStatus.routes) routeMap.set(route.conversationKey, route)
    const featureBindings: BuiltinRobotFeatureBindingStatus[] = []
    for (const conversation of imConversationStateStore.listConversations()) {
      for (const target of imConversationStateStore.listTargets(conversation.conversationKey)) {
        if (target.snapshot.kind !== "feature") continue
        featureBindings.push({
          conversationKey: conversation.conversationKey,
          bindingId: target.snapshot.bindingId,
          projectId: target.snapshot.projectId,
          featureSlug: target.snapshot.featureSlug,
          threadId: target.snapshot.threadId,
          state: target.state,
          suspendReason: target.suspendReason,
          activeTarget: conversation.activeTargetId === target.snapshot.targetId
        })
      }
    }
    const lastError = this.managerError ?? identity.error ?? this.gatewayStatus.lastError
    return {
      settings,
      connectionState: settings.enabled ? this.gatewayStatus.connectionState : "offline",
      identityState:
        identity.error || this.gatewayStatus.authenticationFailed
          ? "error"
          : this.gatewayStatus.principalId
            ? "verified"
            : identity.token
              ? "verifying"
              : "missing",
      sessionId: this.gatewayStatus.sessionId,
      principalId: this.gatewayStatus.principalId,
      lastConnectedAt: this.gatewayStatus.lastConnectedAt,
      lastError,
      legacyConfigDetected: hasLegacyChatXRobotCredentials(),
      routes: [...routeMap.values()].sort((left, right) =>
        left.conversationKey.localeCompare(right.conversationKey)
      ),
      featureBindings,
      eventCounts: summary.eventCounts,
      pendingOutboxCount: summary.pendingOutboxCount,
      diagnostics: {
        appVersion: this.appVersion,
        gatewayUrl: diagnosticGatewayUrl(),
        authenticationFailed: this.gatewayStatus.authenticationFailed,
        lastHandshakeStatus: this.gatewayStatus.lastHandshakeStatus,
        lastCloseCode: this.gatewayStatus.lastCloseCode,
        lastCloseReason: this.gatewayStatus.lastCloseReason,
        lastTransportError: this.gatewayStatus.lastTransportError,
        reconnectAttempt: this.gatewayStatus.reconnectAttempt
      }
    }
  }

  cleanupLegacyCredentials(confirmed: boolean): BuiltinRobotStatus {
    deleteLegacyChatXRobotCredentials(confirmed)
    this.emitStatus()
    return this.getStatus()
  }

  notifyDesignAuthorizationChanged(): void {
    this.emitStatus()
  }

  getRemoteAccessOverview(): BuiltinRobotRemoteAccessOverview {
    const resolvedPrincipal = this.resolveGrantPrincipal(false)
    const resolvedRoute = this.resolveGrantRoute(false)
    return {
      principalAvailable: Boolean(resolvedPrincipal.principalId),
      principalReason: resolvedPrincipal.reason,
      routeAvailable: Boolean(resolvedRoute.route),
      routeReason: resolvedRoute.reason,
      activeRoute: resolvedRoute.status,
      designConversations: !getDb().exec("SELECT 1 FROM sqlite_schema WHERE name = 'design_sessions'")[0]?.values.length
        ? [] : (getDb().exec(`SELECT id, workspace_path, json_extract(meta, '$.title')
        FROM design_sessions WHERE workspace_path IS NOT NULL AND json_valid(meta)
        ORDER BY json_extract(meta, '$.updatedAt') DESC`)[0]?.values ?? [])
        .flatMap(([id, workspacePath, title]) => typeof id === "string" && typeof workspacePath === "string"
          ? [{ id, workspacePath, title: typeof title === "string" ? title : "设计会话" }]
          : []),
      threadGrants: imRemoteAccessService.listThreadGrants().map((grant) => ({
        kind: "thread",
        grantId: grant.grantId,
        subjectKind: grant.subjectKind,
        threadId: grant.threadId,
        title: grant.titleSnapshot,
        state: grant.state,
        grantVersion: grant.grantVersion,
        conversationKey: grant.conversationKey,
        suspendReason: grant.suspendReason
      })),
      featureGrants: (resolvedPrincipal.principalId
        ? imRemoteAccessService.listFeatureGrants(resolvedPrincipal.principalId)
        : []
      ).map((grant) => ({
        kind: "feature",
        grantId: grant.grantId,
        projectId: grant.projectId,
        featureSlug: grant.featureSlug,
        projectName: grant.projectNameSnapshot,
        featureTitle: grant.featureTitleSnapshot,
        state: grant.state,
        grantVersion: grant.grantVersion,
        suspendReason: grant.suspendReason
      }))
    }
  }

  assertFeatureImManagementAvailable(): void {
    this.requireGrantPrincipal()
  }

  setThreadRemoteAccess(
    target: string | ConversationSubject,
    enabled: boolean
  ): Promise<BuiltinRobotRemoteAccessOverview> {
    return this.enqueue(async () => {
      const subject = normalizeConversationSubject(target)
      const threadId = subject.id
      if (subject.kind === "design") {
        await imRemoteAccessService.setDesignAccess(enabled ? this.requireGrantRoute() : undefined, threadId, enabled)
      } else if (enabled) {
        await imRemoteAccessService.enableThread({
          route: this.requireGrantRoute(),
          threadId
        })
      } else {
        await imRemoteAccessService.disableThread(threadId)
      }
      this.emitStatus()
      return this.getRemoteAccessOverview()
    })
  }

  setFeatureRemoteAccess(
    projectId: string,
    featureSlug: string,
    enabled: boolean
  ): Promise<BuiltinRobotRemoteAccessOverview> {
    return this.enqueue(async () => {
      if (enabled) {
        await imRemoteAccessService.enableFeature({
          principalId: this.requireGrantPrincipal(),
          projectId,
          featureSlug
        })
      } else {
        await imRemoteAccessService.disableFeature(projectId, featureSlug)
      }
      this.emitStatus()
      return this.getRemoteAccessOverview()
    })
  }

  listGrantableFeatures(): Promise<BuiltinRobotGrantableFeature[]> {
    return this.enqueue(async () => {
      const principalId = this.gatewayStatus.principalId
      const projectFeatures = await imFeatureBindingService.listRemoteFeatureCatalog()
      const result: BuiltinRobotGrantableFeature[] = []
      for (const { project, features } of projectFeatures) {
        for (const feature of features) {
          const grant = imRemoteAccessService.getFeatureGrant(project.id, feature.slug)
          result.push({
            projectId: project.id,
            projectName: project.name,
            featureSlug: feature.slug,
            featureTitle: feature.title,
            featureStatus: feature.status,
            granted: Boolean(
              principalId && grant?.state === "active" && grant.principalId === principalId
            )
          })
        }
      }
      return result
    })
  }

  private async startNow(): Promise<void> {
    const settings = getBuiltinRobotSettings()
    if (!settings.enabled || this.client) {
      this.emitStatus()
      return
    }
    const identity = currentIdentity()
    this.managerError = null
    const client = new ImGatewayWsClient({
      deliveryOrder: new ImDeliveryOrder((source, key) => {
        if (source === "switch") return imEventStore.sessionLinks.headCardOrder(key)
        if (source === "reply") return imEventStore.headDeliveryOrder(key)
        return this.botChannel?.headDeliveryOrder(key, source) ?? null
      }),
      url: configuredGatewayUrl,
      token: () => currentIdentity().token,
      appVersion: this.appVersion,
      onAuthenticationRequired: async (rejectedToken) => {
        if (localSimulator() || this.client !== client) return false
        const latestStoredToken = currentIdentity().token
        if (latestStoredToken && latestStoredToken !== rejectedToken) {
          this.activeIdentityToken = latestStoredToken
          return true
        }
        const refreshedUser = await refreshEnterpriseLogin()
        const refreshedToken = refreshedUser?.ystIdToken?.trim() || currentIdentity().token
        if (this.client !== client || !refreshedToken || refreshedToken === rejectedToken) return false
        this.activeIdentityToken = refreshedToken
        return true
      },
      ...(this.getBotHost
        ? {
            onBotEvent: async (event: import("../../../shared/bots/im-channel").BotImEvent) => {
              if (this.botChannel) await this.botChannel.receive(event)
            }
          }
        : {}),
      onRemoteEvent: async (event) => {
        const service = this.service
        if (!service) return
        // When an older gateway reports more than one ACTIVE route, the sync
        // payload cannot identify which one belongs to the current robot. A
        // real inbound event can: its route has just been used by the platform
        // to reach this desktop session. Reconcile before routing the message
        // so grants and safe, definitively rejected proactive replies follow it.
        await this.confirmAuthoritativeRoute({
          principalId: event.principalId,
          conversationKey: event.conversationKey
        })
        await service.receiveEvent(event)
        notifyRemoteThreadChanged()
        this.emitStatus()
      },
      onLeaseRevoked: async (payload) => {
        const eventId = typeof payload.eventId === "string" ? payload.eventId.trim() : ""
        const reasonCode =
          typeof payload.reasonCode === "string" && payload.reasonCode.trim()
            ? payload.reasonCode.trim()
            : "LEASE_REVOKED"
        if (eventId && !(await this.botChannel?.leaseRevoked(eventId)) && this.service)
          await this.service.handleLeaseRevoked(eventId, reasonCode)
        this.emitStatus()
      },
      onCardReceipt: async (receipt) => {
        const session = client.getStatus().sessionId
        await this.botChannel?.recoverPendingInteractions(receipt.conversationKey)
        if (this.client !== client || !session || client.getStatus().sessionId !== session) return
        await imCardReceiptRouter.handle(receipt)
      },
      onRoutesSynchronized: async (routes, principalId, defaultConversationKey) => {
        if (localSimulator()) return
        // The session is authoritative again, so re-send any terminal card whose
        // outcome was never confirmed. Left unsent, a decided request keeps live
        // buttons and the next press can only mark the card dead.
        void imCardPublisher.retryPendingClosures()
        const activeRoutes = routes.filter(
          (route) => route.principalId === principalId && route.state === "active"
        )
        if (defaultConversationKey) {
          await this.confirmAuthoritativeRoute({
            principalId,
            conversationKey: defaultConversationKey
          })
          return
        }
        if (activeRoutes.length === 1) {
          await this.confirmAuthoritativeRoute({
            principalId,
            conversationKey: activeRoutes[0].conversationKey
          })
          return
        }

        // Keep a route learned from a real inbound event across a transport
        // reconnect only while the gateway still advertises it. Otherwise fail
        // closed until the next inbound message confirms the current route.
        const confirmed = this.confirmedRoute
        if (
          !confirmed ||
          confirmed.principalId !== principalId ||
          !activeRoutes.some((route) => route.conversationKey === confirmed.conversationKey)
        ) {
          this.confirmedRoute = null
        }
      },
      isProactiveRouteConfirmed: (conversationKey, principalId) =>
        (this.confirmedRoute?.principalId === principalId &&
          this.confirmedRoute.conversationKey === conversationKey) ||
        (this.botChannel?.isRouteConfirmed(conversationKey, principalId) ?? false),
      onStatusChange: (status) => {
        if (this.client !== client) return
        const wasOnline = this.gatewayStatus.connectionState === "online"
        const fenced = status.authenticationFailed || client.isReconnectBlocked()
        if (status.connectionState !== "online" && (wasOnline || fenced))
          this.botChannel?.disconnected(fenced)
        this.gatewayStatus = status
        if (!wasOnline && status.connectionState === "online")
          void this.botChannel?.recoverPendingInteractions()
        this.emitStatus()
        if (status.connectionState === "online") {
          const activeService = this.service
          void activeService
            ?.resumeQueued()
            .then(() => {
              if (this.service !== activeService) return
              this.managerError = null
              this.emitStatus()
            })
            .catch(() => {
              if (this.service !== activeService) return
              this.managerError = "恢复远程消息队列失败，请重连后重试。"
              this.emitStatus()
            })
        }
      }
    })
    // Only Bot channels are simulated. Leave the real unified robot's recovery queue at rest.
    const service = localSimulator() ? null : new ImUnifiedBotService(client, {
      getAgentRunDelivery: this.getAgentRunDelivery
    })
    // Cards travel outside the durable reply outbox: they are an enhancement
    // over a notice that is already queued, so they follow the live transport
    // and are simply skipped while it is down.
    if (service) imCardPublisher.setGateway(client)
    this.client = client
    this.service = service
    if (this.getBotHost) {
      this.botChannel = new BotImChannelService(
        client,
        botImScopeId(botGatewayIdentity()),
        this.getBotHost
      )
      this.botChannel.start()
    }
    this.activeIdentityToken = identity.token
    this.activeAccount = identity.account
    this.activeEndpoint = configuredGatewayUrl()
    try {
      await service?.recoverAndStart()
      client.start()
    } catch (error) {
      console.error("[IM] Builtin robot local state recovery failed:", error)
      await service?.stop().catch(() => undefined)
      client.stop()
      this.botChannel?.stop()
      this.botChannel = null
      this.client = null
      this.service = null
      this.activeIdentityToken = null
      this.managerError = "统一机器人本地状态恢复失败。"
      this.gatewayStatus = { ...this.gatewayStatus, connectionState: "error", sessionId: null }
    }
    this.emitStatus()
  }

  private async stopNow(): Promise<void> {
    this.botChannel?.stop()
    this.botChannel = null
    const service = this.service
    const client = this.client
    this.service = null
    this.client = null
    this.activeIdentityToken = null
    this.activeAccount = undefined
    this.activeEndpoint = undefined
    this.confirmedRoute = null
    this.routeReconciliation = Promise.resolve()
    const stopping = service?.stop()
    client?.stop()
    await stopping?.catch(() => undefined)
    this.gatewayStatus = {
      ...this.gatewayStatus,
      connectionState: "offline",
      sessionId: null,
      principalId: null,
      routes: []
    }
    this.emitStatus()
  }

  private emitStatus(): void {
    if (this.listeners.size === 0) return
    let status: BuiltinRobotStatus
    try {
      status = this.getStatus()
    } catch {
      return
    }
    for (const listener of this.listeners) listener(status)
  }

  private requireGrantRoute(): ImGrantRouteIdentity {
    const resolved = this.resolveGrantRoute(true)
    if (!resolved.route) throw new Error(resolved.reason ?? "当前没有可用的招乎单聊路由")
    return resolved.route
  }

  private requireGrantPrincipal(): string {
    const resolved = this.resolveGrantPrincipal(true)
    if (!resolved.principalId) {
      throw new Error(resolved.reason ?? "当前没有可用的登录身份")
    }
    return resolved.principalId
  }

  private resolveGrantPrincipal(requireOnline: boolean): {
    principalId: string | null
    reason: string | null
  } {
    if (requireOnline && this.gatewayStatus.connectionState !== "online") {
      return { principalId: null, reason: "统一机器人尚未连接。" }
    }
    const principalId = this.gatewayStatus.principalId
    if (!principalId) {
      return { principalId: null, reason: "登录验证尚未完成。" }
    }
    return { principalId, reason: null }
  }

  private resolveGrantRoute(requireOnline: boolean): {
    route: ImGrantRouteIdentity | null
    status: BuiltinRobotRouteStatus | null
    reason: string | null
  } {
    const resolvedPrincipal = this.resolveGrantPrincipal(requireOnline)
    const principalId = resolvedPrincipal.principalId
    if (!principalId) return { route: null, status: null, reason: resolvedPrincipal.reason }
    const candidates = this.gatewayStatus.routes.filter(
      (route) => route.principalId === principalId && route.state === "active"
    )
    const confirmed = this.confirmedRoute
    if (confirmed?.principalId === principalId) {
      const status = candidates.find(
        (route) => route.conversationKey === confirmed.conversationKey
      ) ?? {
        ...confirmed,
        state: "active" as const
      }
      return { route: { ...confirmed }, status: { ...status }, reason: null }
    }
    if (candidates.length === 0) {
      return {
        route: null,
        status: null,
        reason: "网关尚未建立默认远程会话，请检查机器人 OpenID 配置后重连。"
      }
    }
    if (candidates.length > 1) {
      return { route: null, status: null, reason: "存在多个招乎单聊路由，当前无法安全消歧。" }
    }
    const status = candidates[0]
    return {
      route: {
        principalId,
        conversationKey: status.conversationKey
      },
      status: { ...status },
      reason: null
    }
  }

  private confirmAuthoritativeRoute(route: ImGrantRouteIdentity): Promise<void> {
    const operation = this.routeReconciliation.then(async () => {
      this.confirmedRoute = { ...route }
      const staleConversationKeys = imConversationStateStore
        .listConversations()
        .filter(
          (conversation) =>
            conversation.principalId === route.principalId &&
            conversation.conversationKey !== route.conversationKey
        )
        .map((conversation) => conversation.conversationKey)
      await imRemoteAccessService.reconcileAuthoritativeRoute(route)
      await imEventStore.rerouteUnacceptedProactiveReplies({
        fromConversationKeys: staleConversationKeys,
        toConversationKey: route.conversationKey
      })
      if (this.managerError === ROUTE_RECONCILIATION_ERROR) this.managerError = null
    })
    this.routeReconciliation = operation.catch(() => {
      this.managerError = ROUTE_RECONCILIATION_ERROR
      this.emitStatus()
    })
    return this.routeReconciliation
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycle.then(operation, operation)
    this.lifecycle = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
}

export const builtinRobotManager = new BuiltinRobotManager()
onDesignAuthorizationsChanged(() => builtinRobotManager.notifyDesignAuthorizationChanged())
