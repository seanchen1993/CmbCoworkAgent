import { parseBotInteractionCommand } from "./bot-interaction-parser"
import { invitedMemberRef } from "./group-member-ref"
import { groupCreationMessages, type CreateZhaohuGroupInput, type CreateZhaohuGroupResult } from "../../../shared/bots/im-create-group"
import {
  IM_GROUP_MENTIONS_UNAVAILABLE, MAX_GROUP_MENTIONS, MAX_BUSINESS_ROLE_LENGTH, MAX_BUSINESS_ROLES,
  validMentionRefs, isMemberRef, validBusinessRole, type BotImGroupMemberPage
} from "../../../shared/bots/im-mentions"
import { GroupMemberWarmup } from "./group-member-warmup"
import { BotError, type BotDefinition } from "../../../shared/bots/contracts"
import type { BotGroupContextSelection } from "../../../shared/bots/im-channel"
import type { BotProjectConfig } from "../../../shared/bots/work"
import { deliverBotImFile } from "./bot-file-delivery"
import { botImReplyText } from "./bot-reply-text"
import { buildBotGroupMention, planBotGroupMention } from "./bot-group-mention"
import { botInteractionRoutes } from "./bot-interaction-route"
import { submitFormattedImReply } from "./submit-formatted-reply"
import { conversationSwitchedToText } from "./withheld-text-notices"
import type { LocalBotHost } from "../../bots/host"
import { botImScopeId, GROUP_MEMBER_FRESHNESS_MS, type StoredBotImBinding, type StoredBotImEvent } from "../../bots/im-gateway-store"
import type {
  BotImBinding,
  BotImBindingPage,
  BotImEvent,
  BotImReplacement
} from "../../../shared/bots/im-channel"
import type { ImGatewayWsClient } from "./gateway-ws-client"
import { ImGatewayCommandError } from "./gateway-ws-client"
import { buildImProactiveReplies, buildImProactiveSegments } from "./reply-segmentation"

export type BotImGatewayClient = Pick<
  ImGatewayWsClient,
  | "getStatus"
  | "supportsBotChannel"
  | "botBindingCommand"
  | "sendAcknowledgement"
  | "acquireBotPermit"
  | "renewBotPermit"
  | "submitReply"
> &
  Partial<
    Pick<
      ImGatewayWsClient,
      | "deliveryOrder"
      | "supportsMarkdownReplies"
      | "supportsBotCards"
      | "supportsGroupCreation"
      | "groupCreationUnavailableReason"
      | "supportsGroupMentions"
      | "searchGroupMembers"
      | "supportsWorkRestart"
      | "isReconnectBlocked"
      | "supportsBotFiles"
      | "supportsParallelBotFiles"
      | "supportsBotFileReceipts"
      | "botFileCommand"
    >
  >

function roleLabel(value: string): string {
  if (!validBusinessRole(value))
    throw new BotError("INVALID_INPUT", `请输入 1 至 ${MAX_BUSINESS_ROLE_LENGTH} 字的角色名称，不含换行或尖括号。`)
  return value.trim()
}

// Transport admission only. The Bot scheduler has no shared execution budget.
const MAX_ORDINARY_EVENTS = 16
const MAX_CONTROL_REQUESTS = 4
const MAX_RENEWALS = 4

/** Authenticated IM -> local Bot adapter. Renderer has no event injection API. */
export class BotImChannelService {
  private timer?: ReturnType<typeof setInterval>
  private readonly renewing = new Set<string>()
  private readonly waitingAcks = new Map<string, string>()
  // Keep ownership of the exact task, not the entire thread. A subsequent disconnect
  // must fence a recovered task again, including a follow-up which started meanwhile.
  private readonly workWaits = new Map<string, { event: StoredBotImEvent; authorized: boolean }>()
  private readonly acknowledging = new Map<string, Promise<void>>()
  private readonly admitting = new Set<string>()
  private readonly controls = new Set<string>()
  private readonly incoming = new Set<{ id: string; revoked: boolean }>()
  private quitting = false
  private stopped = false
  private nextSync = 0
  private nextGroupSync = 0
  private readonly groupsToSync = new Set<string>()
  private syncing?: Promise<void>
  private activeUploads = 0
  private checkingReceipts = false
  private epoch = 0
  private resolvedHost?: LocalBotHost
  private unsubscribeOutbox?: () => void
  private deliveryWake?: ReturnType<typeof setImmediate>
  private readonly deliveringWorkPushes = new Set<string>()
  private getHost(): LocalBotHost {
    if (!this.resolvedHost) {
      this.resolvedHost = this.resolveHost()
      const unsubscribe = this.resolvedHost.imChannel.onEnqueued(() => this.scheduleDelivery())
      const unsubscribeHost = this.resolvedHost.subscribe(() => this.scheduleDelivery())
      this.unsubscribeOutbox = () => { unsubscribe(); unsubscribeHost() }
    }
    return this.resolvedHost
  }
  private scheduleDelivery(): void {
    if (this.stopped || this.deliveryWake) return
    // Coalesce a transaction's writes and claim only after its synchronous commit.
    this.deliveryWake = setImmediate(() => {
      this.deliveryWake = undefined
      this.deliverPending()
      void this.deliverWorkPushes().catch(this.reportError)
    })
  }
  private readonly receiving = new Map<string, Promise<void>>()
  constructor(
    private readonly client: BotImGatewayClient,
    readonly realm: string,
    private readonly resolveHost: () => LocalBotHost,
    private readonly reportError: (error: unknown) => void = console.error,
    private readonly usesTextReplies = (key: string) =>
      conversationSwitchedToText(key, console.warn)
  ) {
    this.releaseTransport = botInteractionRoutes.setTransport(
      (realm, principal) =>
        !this.stopped &&
        realm === this.realm &&
        this.client.supportsBotCards?.() === true &&
        this.client.getStatus().principalId === principal
    )
    this.releaseMembers = botInteractionRoutes.setGroupMembers({
      supported: () => !this.stopped && this.client.supportsGroupMentions?.() === true,
      search: async (id, keyword, offset, businessRole) => {
        // The role picker needs the list of local tags. The model only needs this page.
        const { members, hasMore } = await this.searchGroupMembers(id, keyword, offset, businessRole)
        return { members, hasMore }
      }
    })
    this.releaseWorkInputs = botInteractionRoutes.setWorkInputs({
      feedback: (key, principal, conversation) => this.getHost().workUserInputImFeedback(key, principal, conversation),
      reserveReference: (requestId, reference, answers) => this.getHost().reserveWorkUserInputImReference(requestId, reference, answers),
      recoverQuestion: (key, principal, conversation) => !this.stopped && this.client.getStatus().principalId === principal
        ? this.getHost().recoveredGroupQuestion(key, principal, conversation, this.realm) : undefined,
      answerRecovered: (response, principal, conversation) => !this.stopped && this.client.getStatus().principalId === principal &&
        this.getHost().answerRecoveredGroupQuestion(response, principal, conversation, this.realm),
      hasCode: code => this.resolvedHost?.hasWorkUserInputCode(code) ?? false,
      hasCard: tag => this.getHost().hasWorkUserInputCard(tag),
      sendText: (bindingId, deliveryId, text, isCurrent, refs) =>
        this.sendSpaceNotification(bindingId, deliveryId, text, isCurrent, refs)
    })
  }
  private readonly releaseTransport: () => void
  private readonly releaseWorkInputs: () => void
  private readonly releaseMembers: () => void

  private readonly memberWarmup = new GroupMemberWarmup(async (id, version, refs, offset) => {
    this.requireMemberGroup(id, version)
    const recent = this.getHost().imGateway.groupMembers(id, version, [...refs], Date.now() - GROUP_MEMBER_FRESHNESS_MS)
    for (const ref of recent.keys()) refs.delete(ref)
    if (!refs.size) return
    const page = await this.fetchMemberPage(id, version, "", offset)
    for (const { memberRef } of page.members) refs.delete(memberRef)
    return page.hasMore ? offset + page.members.length : 0
  })

  /** A cold directory is optional. Neither the inbound receipt nor the model awaits it. */
  warmGroupMembers(id: string, version: number, refs: readonly string[]): void {
    if (!this.stopped && this.client.supportsGroupMentions?.() && this.client.searchGroupMembers)
      this.memberWarmup.schedule(id, version, refs.filter(isMemberRef))
  }

  private activeMemberGroup(id: string): BotImBinding {
    const principal = this.identity()
    const route = this.getHost().imGateway.binding(id)
    if (route?.realm !== this.realm || route.principal !== principal || route.binding.kind !== "group" ||
        route.binding.state !== "active" || !route.binding.conversationKey)
      throw new Error("当前招乎群连接已变化，请重新选择群聊。")
    const local = this.getHost().imChannel.get(route.binding.botId, id)
    if (!local.online || local.revoked || local.grantVersion !== route.binding.version)
      throw new Error("群绑定已变化，请重新选择成员。")
    return route.binding
  }

  requireMemberGroup(id: string, version: number): BotImBinding {
    const binding = this.activeMemberGroup(id)
    if (binding.version !== version || binding.contextMode === "reuse_bot_thread" ||
        !this.getHost().imGateway.hasMemberDirectory(id, version))
      throw new Error("群绑定已变化，请重新选择成员。")
    return binding
  }

  private async fetchMemberPage(id: string, version: number, keyword: string, offset: number): Promise<BotImGroupMemberPage> {
    if (!this.client.supportsGroupMentions?.() || !this.client.searchGroupMembers)
      throw new Error(IM_GROUP_MENTIONS_UNAVAILABLE)
    const epoch = this.epoch
    const binding = this.activeMemberGroup(id)
    if (binding.version !== version) throw new Error("群绑定已变化，请重新选择成员。")
    // Preserve the original search behavior for project and legacy shared threads.
    const page = await this.client.searchGroupMembers(binding.id, version, keyword, offset)
    if (epoch !== this.epoch || this.activeMemberGroup(id).version !== version)
      throw new Error("群绑定已变化，请重新选择成员。")
    const host = this.getHost()
    if (binding.contextMode !== "reuse_bot_thread" && host.imGateway.hasMemberDirectory(id, version))
      host.updateImDirectory(() => host.imGateway.cacheGroupMembers(id, version, page.members))
    return page
  }

  /** Names narrow a remote lookup only. Even identical names cannot substitute for a stored ref. */
  private async verifyMembers(id: string, version: number, members: { memberRef: string; name: string }[]): Promise<void> {
    const since = Date.now() - GROUP_MEMBER_FRESHNESS_MS
    const host = this.getHost()
    const current = host.imGateway.groupMembers(id, version, members.map(m => m.memberRef), since)
    const lookups = new Map<string, Set<string>>()
    for (const member of members) {
      if (current.has(member.memberRef)) continue
      const keyword = Array.from(member.name).slice(0, 40).join("")
      const wanted = lookups.get(keyword) ?? new Set<string>()
      wanted.add(member.memberRef)
      lookups.set(keyword, wanted)
    }
    const refresh = async ([keyword, wanted]: [string, Set<string>]) => {
      for (let offset = 0; ;) {
        const page = await this.fetchMemberPage(id, version, keyword, offset)
        this.requireMemberGroup(id, version)
        for (const member of page.members) wanted.delete(member.memberRef)
        if (!wanted.size) return
        if (!page.hasMore || !page.members.length) break
        offset += page.members.length
      }
      host.updateImDirectory(() => {
        for (const ref of wanted) host.imGateway.expireGroupMember(id, version, ref, since)
      })
      throw new BotError("CONFLICT", "部分群成员已变化，请刷新成员列表后重新选择。")
    }
    // Query each distinct name once and keep refreshes bounded to the requested page.
    const entries = [...lookups]
    for (let i = 0; i < entries.length; i += 4)
      await Promise.all(entries.slice(i, i + 4).map(refresh))
  }

  async searchGroupMembers(id: string, keyword: string, offset = 0, businessRole?: string): Promise<BotImGroupMemberPage> {
    if (!this.client.supportsGroupMentions?.() || !this.client.searchGroupMembers)
      throw new Error(IM_GROUP_MENTIONS_UNAVAILABLE)
    if (typeof keyword !== "string" || keyword.length > 80 || !Number.isSafeInteger(offset) || offset < 0 || offset > 2147483647)
      throw new Error("群成员查询条件无效。")
    const binding = this.activeMemberGroup(id)
    const { version } = binding
    const directory = this.getHost().imGateway
    let refs: string[], hasMore: boolean
    if (businessRole === undefined) {
      const page = await this.fetchMemberPage(id, version, keyword.trim(), offset)
      if (binding.contextMode === "reuse_bot_thread" || !directory.hasMemberDirectory(id, version))
        return page
      refs = page.members.map(member => member.memberRef)
      hasMore = page.hasMore
    } else {
      this.requireMemberGroup(id, version)
      const role = roleLabel(businessRole)
      const selected = directory.groupRolePage(id, version, role, keyword.trim(), offset)
      hasMore = selected.length > 20
      const page = selected.slice(0, 20)
      const stale = page.filter(member => member.lastSeen < Date.now() - GROUP_MEMBER_FRESHNESS_MS)
      if (stale.length) {
        await this.verifyMembers(id, version, stale)
        this.requireMemberGroup(id, version)
        const current = directory.groupRolePage(id, version, role, keyword.trim(), offset)
        if (current.length !== selected.length || current.some((member, i) => member.memberRef !== selected[i].memberRef))
          throw new Error("群成员角色已变化，请重新查询。")
      }
      refs = page.map(member => member.memberRef)
    }
    const resolved = directory.groupMembers(id, version, refs)
    if (resolved.size !== refs.length) throw new Error("群成员已变化，请重新查询。")
    const availableRoles = directory.groupBusinessRoles(id, version)
    return { members: refs.map(ref => resolved.get(ref)!), hasMore, ...(availableRoles.length ? { availableRoles } : {}) }
  }

  async setMemberRoles(id: string, version: number, ref: string, roles: string[]) {
    this.requireMemberGroup(id, version)
    if (!this.client.supportsGroupMentions?.() || !this.client.searchGroupMembers)
      throw new Error(IM_GROUP_MENTIONS_UNAVAILABLE)
    if (!isMemberRef(ref) || !Array.isArray(roles) || roles.length > MAX_BUSINESS_ROLES)
      throw new BotError("INVALID_INPUT", `请选择本群成员并设置至多 ${MAX_BUSINESS_ROLES} 个角色。`)
    const normalized = [...new Set(Array.from(roles, roleLabel))]
    const host = this.getHost()
    const member = host.imGateway.groupMember(id, version, ref)
    if (!member) throw new BotError("CONFLICT", "请重新查询并选择本群成员。")
    await this.verifyMembers(id, version, [member])
    this.requireMemberGroup(id, version)
    host.updateImDirectory(() => host.imGateway.setGroupMemberRoles(id, version, ref, normalized))
    return { businessRoles: normalized, availableRoles: host.imGateway.groupBusinessRoles(id, version) }
  }

  headDeliveryOrder(conversationKey: string, source: "bot" | "notification" = "bot"): number | null {
    const principal = this.client.getStatus().principalId
    if (this.stopped || !principal || !this.client.supportsBotChannel()) return null
    const key = botImScopeId(this.realm, principal, conversationKey)
    return source === "notification"
      ? this.getHost().pendingWorkImPushes(this.realm, principal, [], key)[0]?.deliveryOrder ?? null
      : this.getHost().imChannel.headDeliveryOrder(key)
  }

  isRouteConfirmed(conversation: string, principal: string): boolean {
    return (
      !this.stopped &&
      (this.resolvedHost?.imGateway.hasRoute(this.realm, principal, conversation) ?? false)
    )
  }
  prepareAppQuit(): void { this.quitting = true }
  quitNoticeBindings(principal: string) {
    return this.getHost().imGateway.quitNoticeBindings(this.realm, principal)
  }
  start(): void {
    this.timer = setInterval(() => {
      this.expirePermits()
      void this.pump()
      void this.syncBindings()
      this.deliverPending()
      void this.deliverWorkPushes().catch(this.reportError)
      void this.checkFileReceipts()
    }, 1000)
    this.timer.unref?.()
  }
  private identity(): string {
    const principal = this.client.getStatus().principalId
    if (this.stopped || !this.client.supportsBotChannel() || !principal)
      throw new Error("请先登录并连接支持 Bot 接入的 IM 网关")
    return principal
  }
  private readonly recoveringCommands = new Map<string, Promise<void>>()
  private pendingCommands(botId: string, principal: string) {
    return this.getHost()
      .threadContexts.unassigned(botId)
      .filter((row) => row.key === botImScopeId(this.realm, principal, row.command.operationId))
  }
  private async recoverCommand(
    botId: string,
    principal: string,
    key: string,
    command: { operationId: string; label: string }
  ) {
    const current = this.recoveringCommands.get(key)
    if (current) return current
    const epoch = this.epoch
    const run = (async () => {
      const host = this.getHost()
      const before = host.getBot(botId)
      if (before.archived || before.deleting) throw new BotError("CONFLICT", "请先恢复 Bot。")
      await host.prepareGroupCopy(botId, key)
      const current = host.getBot(botId)
      if (current.archived || current.deleting) throw new BotError("CONFLICT", "请先恢复 Bot。")
      if (epoch !== this.epoch || principal !== this.identity()) throw new Error("连接已变化，请刷新绑定")
      const receipt = await this.client.botBindingCommand(
        { action: "create", kind: "group", botId, label: command.label },
        command.operationId
      )
      if (
        this.epoch !== epoch ||
        principal !== this.identity() ||
        "items" in receipt ||
        receipt.botId !== botId ||
        receipt.kind !== "group"
      )
        throw new BotError("CONFLICT", "原接入回执未确认，请重试原绑定指令。")
      this.getHost().threadContexts.attach(key, botImScopeId(this.realm, principal, receipt.id))
    })().finally(() => this.recoveringCommands.delete(key))
    this.recoveringCommands.set(key, run)
    return run
  }
  private readonly revokingPersonal = new Map<string, Promise<BotImBinding>>()
  private retirePersonal(route: StoredBotImBinding): Promise<BotImBinding> {
    const { binding, principal } = route
    const key = JSON.stringify([this.epoch, route.id, binding.version])
    const current = this.revokingPersonal.get(key)
    if (current) return current
    const epoch = this.epoch
    const operation = this.client.botBindingCommand({ action: "revoke", bindingId: binding.id, expectedVersion: binding.version })
      .then(value => {
        if ("items" in value || epoch !== this.epoch || principal !== this.identity() || value.kind !== "dm" ||
            value.id !== binding.id || value.botId !== binding.botId || value.state !== "revoked")
          throw new BotError("CONFLICT", "未能确认原招乎私聊已解除，请刷新连接。")
        return this.register(value, principal)
      }).finally(() => this.revokingPersonal.delete(key))
    this.revokingPersonal.set(key, operation)
    return operation
  }
  private async register(binding: BotImBinding, principal: string): Promise<BotImBinding> {
    const host = this.getHost(), epoch = this.epoch
    host.getBot(binding.botId)
    const route = host.registerImBinding(this.realm, principal, binding)
    binding = route.binding
    let intention = binding.kind === "group" ? host.threadContexts.intent(route.id) : undefined
    if (binding.kind === "group" && !intention && binding.state === "active") {
      for (const { key, command } of this.pendingCommands(binding.botId, principal))
        await this.recoverCommand(binding.botId, principal, key, command)
      intention = host.threadContexts.intent(route.id)
    }
    if (binding.state === "active") {
      const channelKey = botImScopeId(this.realm, principal, binding.conversationKey!)
      const assertCurrent = () => {
        const current = host.imGateway.binding(route.id)?.binding
        if (!this.currentSession(epoch, principal) || current?.state !== "active" ||
            current.version !== binding.version || current.conversationKey !== binding.conversationKey)
          throw new BotError("CONFLICT", "招乎授权已变化，请刷新。")
      }
      assertCurrent()
      const install = () =>
        host.imChannel.importImBinding({
          id: route.id,
          botId: binding.botId,
          kind: binding.kind,
          label: binding.label,
          channelKey,
          version: binding.version
        })
      if (binding.kind === "group" && !intention?.target.spaceConnect &&
          host.hasSpaceImGroupConversation(binding.botId, binding.conversationKey!)) {
        await this.revokeSpaceGrant(route).catch(this.reportError)
        throw new BotError("CONFLICT", "该招乎群已接到此 Bot 的项目主对话，请先解除项目群接入。")
      }
      if (intention?.target.spaceConnect) {
        let previous: string | undefined
        try {
          previous = host.activateSpaceImGroup(route, install)
        } catch (error) {
          if (error instanceof BotError && error.code === "CONFLICT")
            await this.revokeSpaceGrant(route).catch(this.reportError)
          throw error
        }
        const replaced = previous ?? intention.target.spaceConnect.replaceBindingId
        if (replaced) {
          const old = host.imGateway.binding(replaced)
          if (old?.binding.state === "active") {
            const local = host.imChannel.get(binding.botId, replaced)
            host.revokeImBinding(binding.botId, replaced, local.grantVersion)
            for (const event of host.imGateway.outstandingForBinding(replaced)) this.cancel(event)
            await this.revokeSpaceGrant(old).catch(this.reportError)
          }
        }
      } else if (intention && !intention.ready) {
        const target = intention.target
        const bot = host.getBot(binding.botId)
        if (bot.archived || bot.deleting)
          throw new BotError("CONFLICT", "请先恢复 Bot，再激活群接入。")
        const commit = (watermark?: string) => {
          assertCurrent()
          host.activateImGroup(
            bot,
            route.id,
            channelKey,
            binding.peerLabel || "招乎群聊",
            watermark,
            install,
            (threadId, scopeId, count) => host.installGroupWorkspace(bot.id, threadId, scopeId, count)
          )
        }
        if (target.watermark !== undefined)
          await host.withContextTransition(bot, target.threadId, commit, true)
        else commit()
      } else if (binding.kind === "dm") {
        const project = host.activatePersonalIm(route, install)
        const dmGroup = host.imGateway.dmGroup(route.id)
        const group = dmGroup && host.imGateway.binding(dmGroup.id)?.binding
        binding = { ...binding, spaceProjectId: project?.projectId, dmGroup,
          label: project ? host.projectName(project.projectId) : dmGroup
            ? group?.peerLabel || "群专属会话" : host.getBot(binding.botId).name }
      } else {
        install()
      }
      // The group only replaces this Bot's personal channel after local activation.
      // Reconciliation repeats cleanup on retry, including a DM proof consumed out of order.
      if ((binding.kind === "dm" || intention?.target.mode === "connect_current") &&
          host.getBot(binding.botId).threadContext?.mode === "connect_current") {
        const dm = binding.kind === "dm" ? route : host.imGateway.personalGrant(binding.botId)
        if (dm && dm.realm === this.realm && dm.principal === principal) {
          const result = await this.retirePersonal(dm)
          if (binding.kind === "dm") return result
        }
      }
      assertCurrent()
      host.setImOnline(binding.botId, route.id, true)
    } else if (binding.state === "revoked") {
      try {
        const local = host.imChannel.get(binding.botId, route.id)
        host.revokeImBinding(binding.botId, route.id, local.grantVersion)
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "NOT_FOUND")) throw error
      }
      for (const event of host.imGateway.outstandingForBinding(route.id)) this.cancel(event)
    }
    if (binding.state === "revoked" || binding.state === "expired") {
      if (binding.kind === "dm") host.imGateway.clearProjectDmIntent(route.id)
      await host.discardPendingGroupCopy(route.id)
    }
    if (binding.kind === "dm" && binding.state === "pending") {
      const target = host.imGateway.projectDmIntent(route.id)
      if (target) binding = { ...binding, spaceProjectId: target.projectId }
      const dmGroup = host.imGateway.dmGroup(route.id)
      if (dmGroup) binding = { ...binding, dmGroup }
    }
    return intention
      ? { ...binding, ...(intention.target.spaceConnect
          ? { spaceProjectId: intention.target.spaceConnect.projectId } : { contextMode: intention.target.mode }),
          ...(intention.target.copiedPrivateHistory !== undefined ? { copiedPrivateHistory: intention.target.copiedPrivateHistory } : {}),
          ...(intention.target.copiedWorkCount !== undefined ? { copiedWorkCount: intention.target.copiedWorkCount } : {}),
          ...(intention.target.copiedWorkspaceFileCount !== undefined ? { copiedWorkspaceFileCount: intention.target.copiedWorkspaceFileCount } : {}) }
      : binding
  }
  private async revokeSpaceGrant(route: StoredBotImBinding): Promise<void> {
    const { binding, principal, realm } = route
    const epoch = this.epoch
    if (principal !== this.identity() || realm !== this.realm)
      throw new BotError("CONFLICT", "请使用绑定该渠道时的招乎账号。")
    const value = await this.client.botBindingCommand({
      action: "revoke", bindingId: binding.id, expectedVersion: binding.version
    })
    if ("items" in value || value.botId !== binding.botId || value.id !== binding.id ||
        value.kind !== binding.kind || value.state !== "revoked" || epoch !== this.epoch || principal !== this.identity())
      throw new BotError("CONFLICT", "尚未确认渠道已解绑，请刷新连接状态。")
    await this.register(value, principal)
  }

  async unbindSpaceImChannel(projectId: string, kind: "group" | "dm") {
    const host = this.getHost()
    const config = host.getProjectConfig(projectId)
    if (!config) throw new BotError("NOT_FOUND", "请先为项目指定负责 Bot。")
    const channel = config.imChannels?.find(item => item.channelType === kind && item.syncEnabled)
    const route = channel?.bindingId ? host.imGateway.binding(channel.bindingId) : null
    if (route?.binding.state === "active") {
      if (route.binding.kind !== kind || route.binding.botId !== config.defaultBotId)
        throw new BotError("CONFLICT", "项目接入已变化，请刷新后重试。")
      await this.revokeSpaceGrant(route)
    }
    return host.getProjectConfig(projectId)!
  }

  async replacementTargets(kind: "dm" | "group"): Promise<BotImBinding[]> {
    const epoch = this.epoch,
      principal = this.identity(),
      host = this.getHost()
    const targets: BotImBinding[] = []
    // Only locally known Bots can be managed. Bound concurrency avoids flooding
    // the gateway when an account has many Bots; every page is read.
    const ids = host.listBotIds()
    for (let offset = 0; offset < ids.length; offset += 4) {
      const results = await Promise.all(
        ids.slice(offset, offset + 4).map(async (id) => {
          const items: BotImBinding[] = [],
            seen = new Set<string>()
          let before: string | undefined
          do {
            const page = await this.list(id, before)
            items.push(
              ...page.items.filter((binding) => binding.kind === kind && binding.state === "active")
            )
            before = page.before ?? undefined
            if (before && seen.has(before)) throw new Error("IM 绑定分页游标重复")
            if (before) seen.add(before)
          } while (before)
          return kind === "dm" ? items : items.filter(binding => !binding.spaceProjectId)
        })
      )
      if (epoch !== this.epoch || principal !== this.identity())
        throw new Error("连接已变化，请刷新绑定")
      targets.push(...results.flat())
    }
    return targets
  }
  private currentGroup(botId: string, conversationId: string, principal: string) {
    const route = this.getHost().imGateway.binding(conversationId)
    return route?.realm === this.realm && route.principal === principal &&
      route.binding.kind === "group" && route.binding.botId === botId ? route.binding : null
  }
  async conversationBinding(botId: string, conversationId: string, receiptId?: string): Promise<BotImBinding | null> {
    const principal = this.identity()
    const source = this.currentGroup(botId, conversationId, principal)
    if (!source || !receiptId) return source
    // A reconnect issues a new grant. Only follow a receipt reserved for this original group.
    const contexts = this.getHost().threadContexts
    const intent = contexts.intent(botImScopeId(this.realm, principal, receiptId))
    if (!source.conversationKey || intent?.botId !== botId ||
      source.state !== "revoked" || intent.target.threadId !== contexts.prior(botId, conversationId).threadId ||
      intent.target.expectedGroup !== botImScopeId(this.realm, principal, source.conversationKey)) return null
    return this.findRemoteBinding(botId, receiptId)
  }
  private readonly creatingGroups = new Set<string>()

  /** A project has one group slot. Both pairing and provisioning must name the exact old grant. */
  private projectGroupTarget(
    config: BotProjectConfig | null | undefined, botId: string,
    choice: Extract<BotGroupContextSelection, { mode: "space_connect" }>, principal: string,
    expectedThreadId?: string
  ) {
    if (!config?.mainThreadId || config.projectId !== choice.projectId || config.spaceId !== choice.spaceId ||
        config.defaultBotId !== botId || (expectedThreadId !== undefined && config.mainThreadId !== expectedThreadId))
      throw new BotError("CONFLICT", "项目或负责 Bot 已变化，请重新接入招乎群。")
    const current = config.imChannels?.find(item => item.channelType === "group")
    const old = current?.bindingId ? this.getHost().imGateway.binding(current.bindingId) : undefined
    if (old?.binding.id !== choice.replaceBindingId || (current && !old) ||
        (old && (old.realm !== this.realm || old.principal !== principal || old.binding.botId !== botId ||
          old.binding.kind !== "group" || old.binding.state !== "active")))
      throw new BotError("CONFLICT", "项目群接入已变化，请刷新后重试。")
    return { threadId: config.mainThreadId, replaceBindingId: old?.id }
  }

  /** The reserved binding has no usable pairing code. Only create_group calls the platform. */
  async createGroup(input: CreateZhaohuGroupInput): Promise<CreateZhaohuGroupResult> {
    const { operationId, botId, groupName, members, selection } = input
    const receipt = { botId, operationId }
    if (!this.client.supportsGroupCreation?.()) {
      const unavailableReason = this.client.groupCreationUnavailableReason?.() ?? "GROUP_CREATE_NOT_NEGOTIATED"
      return { ...receipt, status: "failed", unavailableReason, message: groupCreationMessages[unavailableReason] }
    }
    if (selection.mode === "reconnect" || selection.mode === "reuse_bot_thread")
      throw new BotError("INVALID_INPUT", "请选择新群的上下文。")
    const project = selection.mode === "space_connect" ? selection : undefined
    if (project ? !input.expectedProjectThreadId || input.businessContext : input.expectedProjectThreadId !== undefined)
      throw new BotError("INVALID_INPUT", "建群方式与项目会话不匹配。")

    const epoch = this.epoch, principal = this.identity(), host = this.getHost()
    const key = botImScopeId(this.realm, principal, "create-group", operationId)
    const slot = project && `space:${project.spaceId}`
    if (slot && this.creatingGroups.has(slot))
      return { ...receipt, status: "failed", message: "此项目正在创建招乎群，请等待建群结果。" }
    if (this.creatingGroups.has(key) || host.threadContexts.saved(key, botId, selection))
      return { ...receipt, status: "failed", message: "已提交过这次建群请求，请先在招乎确认。" }

    this.creatingGroups.add(key)
    if (slot) this.creatingGroups.add(slot)
    let reservation: BotImBinding | undefined
    let stage: "prepare" | "create" | "activate" = "prepare"
    const current = () => epoch === this.epoch && !this.stopped && this.client.supportsGroupCreation?.() &&
      this.client.getStatus().principalId === principal
    try {
      const bot = host.getBot(botId)
      if (bot.archived || bot.deleting) throw new BotError("CONFLICT", "请先恢复 Bot。")
      // A creation draft belongs to an existing conversation. Never initialize a
      // missing or replacement project thread on behalf of a stale dialog.
      const spaceTarget = project && {
        ...this.projectGroupTarget(host.getProjectConfig(project.projectId), botId, project, principal, input.expectedProjectThreadId),
        createdGroup: true as const
      }
      if (!current()) throw new BotError("CONFLICT", "连接已变化，请刷新后重试。")
      const label = project ? `${host.projectName(project.projectId)} · ${bot.name}` : bot.name
      const pending = await this.client.botBindingCommand({
        action: "create", kind: "group", botId, label: label.slice(0, 100), provision: true
      }, key)
      if (!current() || "items" in pending || pending.botId !== botId || pending.kind !== "group" ||
          pending.state !== "pending" || pending.instruction || pending.conversationKey !== null)
        throw new BotError("CONFLICT", "未能确认新群接入，请检查招乎账号和绑定记录。")
      reservation = pending
      const conversationId = botImScopeId(this.realm, principal, pending.id)
      // Record the exact scope before any group can send an event. Do not store invitees
      // or schedule the manual-command recovery path for non-idempotent group creation.
      if (selection.mode === "space_connect") {
        host.threadContexts.reserve(key, bot, selection, undefined, undefined, undefined, undefined, spaceTarget)
      } else {
        await this.reserveGroupContext(bot, selection, key, epoch, principal)
      }
      host.threadContexts.attach(key, conversationId)
      if (input.businessContext) host.threadContexts.setGroupBackground(conversationId, input.businessContext)
      await this.register(pending, principal)
      if (project) {
        // The reservation round trip may have raced a manual bind or a project switch.
        this.projectGroupTarget(host.getProjectConfig(project.projectId), botId, project, principal, input.expectedProjectThreadId)
      } else await host.prepareGroupCopy(botId, key)
      const latest = host.getBot(botId)
      if (!current() || latest.deleting || latest.archived || latest.version !== bot.version ||
          host.imGateway.binding(conversationId)?.binding.state !== "pending" || Date.parse(pending.expiresAt) <= Date.now())
        throw new BotError("CONFLICT", "Bot 或招乎接入已变化，请重新确认。")

      stage = "create"
      const active = await this.client.botBindingCommand({
        action: "create_group", bindingId: pending.id, expectedVersion: pending.version, groupName,
        members: members.map(({ openId, name }) => ({ openId, name }))
      })
      stage = "activate"
      if (!current() || "items" in active || active.id !== pending.id || active.botId !== botId ||
          active.kind !== "group" || active.state !== "active" || !active.conversationKey ||
          active.version !== pending.version) throw new Error("群接入回执不匹配")
      const registered = await this.register(active, principal)
      if (!current() || registered.state !== "active" || !host.threadContexts.intent(conversationId)?.ready ||
          (project && (registered.spaceProjectId !== project.projectId ||
            !host.getProjectConfig(project.projectId)?.imChannels?.some(link =>
              link.channelType === "group" && link.bindingId === conversationId && link.state === "active"))))
        throw new Error("群接入状态已变化")
      const result = { ...receipt, status: "connected" as const, bindingId: active.id, conversationId }
      const notices: string[] = []
      const tagged = members.flatMap(({ openId, name, businessRoles }) => businessRoles?.length
        ? [{ memberRef: invitedMemberRef(active.id, openId), name, roles: businessRoles }] : [])
      if (tagged.length) {
        // The remote group already exists. A local role failure must never cause a second creation.
        try {
          host.updateImDirectory(() => host.imGateway.seedInvitedRoles(conversationId, active.version, tagged))
          this.warmGroupMembers(conversationId, active.version, tagged.map(item => item.memberRef))
          if (!this.client.supportsGroupMentions?.())
            notices.push("角色已保存在本机，当前网关暂不支持查询群成员。")
        } catch {
          notices.push(project ? "成员角色未能保存，请检查本机接入状态。" : "角色未保存，请在「招乎群设置 → 群成员」中重新设置。")
        }
      }
      if (input.openingMessage && !await this.sendGroupOpening(conversationId, active, input.openingMessage))
        notices.push("开场白未确认送达，请在招乎查看。")
      return notices.length ? { ...result, message: "群聊已创建并接入，" + notices.join("") } : result
    } catch (error) {
      if (reservation && current()) {
        const id = botImScopeId(this.realm, principal, reservation.id)
        // A conflicting project activation may already have revoked this grant.
        if (!host.threadContexts.intent(id)?.ready && host.imGateway.binding(id)?.binding.state !== "revoked")
          void this.releaseGroupReservation(reservation, principal, epoch).catch(this.reportError)
      }
      const code = error instanceof ImGatewayCommandError ? error.reasonCode : undefined
      if (stage === "activate" || code === "GROUP_CREATED_NOT_BOUND" || code === "GROUP_CREATED_ROBOT_MISSING")
        return { ...receipt, status: "pending", message: code === "GROUP_CREATED_ROBOT_MISSING"
          ? "群聊已创建，请在招乎邀请 @CMBDevClaw Bot 入群，再使用绑定指令接入。"
          : "群聊已创建，Bot 接入未确认。请查看招乎接入记录，必要时使用绑定指令接入，无需重新建群。" }
      if (code === "BOT_GROUP_CREATE_DISABLED")
        return { ...receipt, status: "failed", unavailableReason: code, message: groupCreationMessages[code] }
      if (stage === "prepare") throw error
      const reasons: Record<string, string> = {
        GROUP_CREATE_TIMEOUT: "创建请求超时，请先在招乎确认群聊是否已创建。",
        GROUP_CREATE_FAILED: "招乎拒绝创建群聊，请检查成员和机器人建群权限。",
        GROUP_CREATOR_UNAVAILABLE: "无法确认建群人，请重新登录招乎。",
        INVALID_PAYLOAD: "建群信息无效，请检查群名及成员信息。"
      }
      return { ...receipt, status: "failed", message: reasons[code ?? ""] ??
        "创建请求失败，请先在招乎确认群聊是否已创建，避免重复建群。" }
    } finally {
      this.creatingGroups.delete(key)
      if (slot) this.creatingGroups.delete(slot)
    }
  }

  private async releaseGroupReservation(reservation: BotImBinding, principal: string, epoch: number) {
    const result = await this.client.botBindingCommand({
      action: "revoke", bindingId: reservation.id, expectedVersion: reservation.version
    })
    if (epoch === this.epoch && !this.stopped && this.client.getStatus().principalId === principal &&
        !("items" in result) && result.id === reservation.id && result.botId === reservation.botId &&
        result.kind === "group" && result.state === "revoked") await this.register(result, principal)
  }

  /** A plain proactive delivery, never an agent input. One idempotency key per binding. */
  private async sendGroupOpening(id: string, active: BotImBinding, text: string): Promise<boolean> {
    try {
      const route = this.currentGroup(active.botId, id, this.identity())
      if (!route?.conversationKey || route.state !== "active" || route.version !== active.version ||
          route.conversationKey !== active.conversationKey) return false
      const markdown = this.client.supportsMarkdownReplies?.() && !this.usesTextReplies(route.conversationKey)
      const [reply] = buildImProactiveSegments("group-opening-" + active.id, route.conversationKey,
        [text], markdown ? "markdown" : "text")
      return (await submitFormattedImReply(this.client, reply)).state === "accepted"
    } catch {
      return false
    }
  }


  private async reserveGroupContext(
    bot: BotDefinition,
    choice: Exclude<BotGroupContextSelection, { mode: "space_connect" }>,
    key: string,
    epoch: number,
    principal: string,
    command?: { operationId: string; label: string }
  ) {
    const host = this.getHost()
    if (choice.mode === "connect_current") {
      const dm = host.imGateway.personalGrant(bot.id)
      if (dm && (dm.realm !== this.realm || dm.principal !== principal))
        throw new BotError("CONFLICT", "请使用已接入此 Bot 的招乎账号进行切换。")
    }
    if ("workIds" in choice && choice.useOriginalTaskWorkspaces && choice.workIds.length) {
      const eligible = await host.eligibleWorksForGroupImport(bot.id, choice.workIds)
      if (eligible.length !== choice.workIds.length)
        throw new BotError("CONFLICT", "所选任务已不可用或使用项目目录。请重新选择可带入本群的任务。")
    }
    if (choice.mode === "copy_private_history") await host.preparePrivateHistory(bot)
    if (choice.mode === "reuse_bot_thread")
      throw new BotError("INVALID_INPUT", "新版接群使用独立对话，请重新选择群聊的开始方式。")
    const prev =
      choice.mode === "reconnect"
        ? botImScopeId(this.realm, principal, choice.previousBindingId)
        : undefined
    const threadId = prev ? host.threadContexts.prior(bot.id, prev).threadId : bot.threadId
    const capture = (watermark?: string) => {
      if (epoch !== this.epoch || principal !== this.identity())
        throw new BotError("CONFLICT", "登录身份已变化，请重试。")
      if (choice.mode === "reconnect" || choice.mode === "connect_current") host.threadContexts.assertIdle(bot.id, threadId, true)
      const current = host.getBot(bot.id)
      if (current.archived || current.deleting) throw new BotError("CONFLICT", "请先恢复 Bot。")
      return host.threadContexts.reserve(key, current, choice, watermark, prev, command, "workIds" in choice ? () => host.groupChatCopy(current, choice) : undefined)
    }
    if (choice.mode !== "reconnect" && choice.mode !== "connect_current") capture()
    else await host.withContextTransition(bot, threadId, capture, true)
  }

  async create(
    botId: string,
    kind: "dm" | "group",
    operationId: string,
    replace?: BotImReplacement | null,
    selection?: BotGroupContextSelection,
    conversationId?: string,
    dmGroup?: import("../../../shared/bots/im-channel").BotDmGroupTarget
  ): Promise<BotImBinding> {
    const epoch = this.epoch,
      principal = this.identity(),
      bot = this.getHost().getBot(botId)
    if (bot.archived || bot.deleting) throw new Error("请先恢复 Bot")
    if (conversationId !== undefined && (kind !== "group" || replace || selection?.mode !== "reconnect" ||
      this.currentGroup(botId, conversationId, principal)?.id !== selection.previousBindingId))
      throw new BotError("CONFLICT", "本群的接入已变化，请核对招乎账号后重试。")
    if (selection?.mode === "space_connect" && (kind === "group" ? replace : selection.replaceBindingId))
      throw new BotError("INVALID_INPUT", "项目群换绑必须指定当前项目的群接入。")
    if (dmGroup && (kind !== "dm" || selection || conversationId))
      throw new BotError("INVALID_INPUT", "私聊只能指定一个群专属会话。")
    const requireUnbound = kind === "dm" && replace === null
    if (requireUnbound) {
      const existing = await this.replacementTargets("dm")
      if (epoch !== this.epoch || principal !== this.identity())
        throw new Error("连接已变化，请刷新绑定")
      // A lost response can be followed by a successful pairing. Return the
      // actual live receipt for this Bot without creating or revoking anything.
      if (existing.length === 1 && existing[0].botId === botId) {
        const active = existing[0]
        if (active.dmGroup?.id !== dmGroup?.id || active.dmGroup?.version !== dmGroup?.version ||
            active.spaceProjectId !== (selection?.mode === "space_connect" ? selection.projectId : undefined))
          throw new BotError("DM_BINDING_CHANGED", "本人私聊已接入其他会话，请确认切换。")
        return active
      }
      if (existing.length) throw new BotError("DM_BINDING_CHANGED", "私聊已接入其他 Bot，请确认当前绑定。")
    }
    if (replace) {
      await this.checkReplacement(kind, replace)
      if (epoch !== this.epoch || principal !== this.identity())
        throw new Error("连接已变化，请刷新绑定")
    }
    const host = this.getHost()
    if (kind === "dm" && bot.threadContext?.mode === "connect_current")
      throw new BotError("CONFLICT", "当前对话已接到招乎群，请先解除本群接入。")
    const key = botImScopeId(this.realm, principal, operationId)
    let commandLabel = bot.name.slice(0, 100)
    if (dmGroup) host.requireDmGroup(bot.id, dmGroup, this.realm, principal)
    if (kind === "dm" && selection?.mode === "space_connect") {
      const config = await host.ensureProjectMainThread(selection.projectId)
      if (config.spaceId !== selection.spaceId || config.defaultBotId !== bot.id ||
          !this.currentSession(epoch, principal)) throw new BotError("CONFLICT", "项目或连接已变化，请重新接入私聊。")
      commandLabel = `${host.projectName(selection.projectId)} · ${bot.name}`.slice(0, 100)
    }
    if (kind === "group") {
      const choice = selection ?? { mode: "independent" as const }
      const saved = host.threadContexts.saved(key, bot.id, choice)
      if (saved?.command) commandLabel = saved.command.label
      if (!saved && choice.mode === "space_connect") {
        const config = await host.ensureProjectMainThread(choice.projectId)
        const target = this.projectGroupTarget(config, bot.id, choice, principal)
        if (epoch !== this.epoch || principal !== this.identity()) throw new Error("连接已变化，请刷新绑定")
        commandLabel = `${host.projectName(choice.projectId)} · ${bot.name}`.slice(0, 100)
        host.threadContexts.reserve(key, bot, choice, undefined, undefined, { operationId, label: commandLabel },
          undefined, target)
      } else if (!saved && choice.mode !== "space_connect") {
        await this.reserveGroupContext(bot, choice, key, epoch, principal, { operationId, label: commandLabel })
      }
      if ("workIds" in choice || (choice.mode === "independent" && choice.includeWorkspaceFiles)) {
        await host.prepareGroupCopy(bot.id, key)
        const current = host.getBot(bot.id)
        if (current.archived || current.deleting) throw new BotError("CONFLICT", "请先恢复 Bot。")
        if (epoch !== this.epoch || principal !== this.identity()) throw new Error("连接已变化，请刷新绑定")
      }
    }
    const value = await this.client.botBindingCommand(
      { action: "create", botId, kind, label: commandLabel },
      operationId
    )
    if ("items" in value || principal !== this.identity()) throw new Error("IM 身份已变化，请刷新")
    if (epoch !== this.epoch) throw new Error("连接已变化，请刷新绑定")
    if (value.botId !== botId || value.kind !== kind)
      throw new BotError("CONFLICT", "网关返回了其他 Bot 或入口的绑定。")
    if (kind === "group")
      host.threadContexts.attach(key, botImScopeId(this.realm, principal, value.id))
    else if (dmGroup)
      host.imGateway.reserveGroupDm(botImScopeId(this.realm, principal, value.id), dmGroup)
    else if (selection?.mode === "space_connect")
      host.imGateway.reserveProjectDm(botImScopeId(this.realm, principal, value.id), selection.projectId, selection.spaceId)
    if (value.state !== "active" && ((kind === "dm" && !requireUnbound) || replace)) {
      // Generate the new proof first so a create failure leaves the old route intact.
      // Retrying uses the same create operation and the gateway's idempotent revoke.
      if (value.state !== "pending" || Date.parse(value.expiresAt) <= Date.now())
        throw new Error("换绑指令已失效，请刷新后重新生成")
      const host = this.getHost()
      await this.register(value, principal)
      const localId = botImScopeId(this.realm, principal, value.id)
      const saved = host.imGateway.replacement(localId)
      if (
        saved &&
        replace &&
        (saved.botId !== replace.botId ||
          saved.bindingId !== replace.bindingId ||
          saved.version !== replace.version)
      )
        throw new Error("同一绑定指令的替换目标已确定，请重新生成指令。")
      replace = saved ?? replace
      if (kind === "dm") {
        // Revalidate the exact target. Only legacy clients omit their expectation
        // and allow the main process to discover an existing route automatically.
        const current = await this.replacementTargets("dm")
        if (
          current.length > 1 ||
          (replace && current.some((binding) => binding.id !== replace!.bindingId))
        )
          throw new BotError("DM_BINDING_CHANGED", "私聊接入已变化，请确认当前绑定。")
        if (!replace && current[0]) {
          const binding = current[0]
          replace = { botId: binding.botId, bindingId: binding.id, version: binding.version }
        }
      }
      if (replace) {
        await this.checkReplacement(kind, replace)
        if (epoch !== this.epoch || principal !== this.identity())
          throw new Error("连接已变化，请刷新绑定")
        // The generated binding ID is stable across lost replies and restarts.
        host.imGateway.rememberReplacement(localId, replace)
        await this.revoke(replace.botId, replace.bindingId, replace.version)
      }
      if (epoch !== this.epoch || principal !== this.identity())
        throw new Error("连接已变化，请刷新绑定")
    }
    const registered = await this.register(value, principal)
    const wireBinding = { ...registered }
    delete wireBinding.contextMode
    return {
      ...wireBinding,
      ...(replace && value.state === "pending" ? { replacedBindingId: replace.bindingId } : {})
    }
  }
  private async checkReplacement(kind: "dm" | "group", replace: BotImReplacement): Promise<void> {
    const target = await this.findRemoteBinding(replace.botId, replace.bindingId)
    const conflict = (message: string) => kind === "dm" ? new BotError("DM_BINDING_CHANGED", message) : new Error(message)
    if (!target) throw conflict("绑定不属于当前 Bot")
    if (
      target.kind !== kind ||
      !(
        (target.state === "active" && target.version === replace.version) ||
        (target.state === "revoked" && target.version === replace.version + 1)
      )
    )
      throw conflict("原接入已变化，请重新生成绑定指令。")
  }
  private async findRemoteBinding(botId: string, bindingId: string): Promise<BotImBinding | null> {
    this.getHost().getBot(botId)
    let before: string | undefined
    const seen = new Set<string>()
    do {
      const page = await this.list(botId, before)
      const binding = page.items.find((item) => item.id === bindingId)
      if (binding) return binding
      before = page.before ?? undefined
      if (before && seen.has(before)) throw new Error("IM 绑定分页游标重复")
      if (before) seen.add(before)
    } while (before)
    return null
  }
  async list(botId: string, before?: string): Promise<BotImBindingPage> {
    const epoch = this.epoch,
      principal = this.identity()
    this.getHost().getBot(botId)
    const value = await this.client.botBindingCommand({
      action: "list",
      botId,
      ...(before ? { before } : {})
    })
    if (!("items" in value) || principal !== this.identity())
      throw new Error("IM 身份已变化，请刷新")
    if (epoch !== this.epoch) throw new Error("连接已变化，请刷新绑定")
    const items = await Promise.all(
      value.items.map(async (binding) => {
        if (binding.botId !== botId) throw new Error("网关返回了其他 Bot 的绑定")
        try {
          return await this.register(binding, principal)
        } catch (error) {
          // Keep management/revocation available even when local execution import fails.
          if (
            error instanceof Error &&
            (("code" in error && error.code === "CONFLICT") ||
              this.getHost().threadContexts.intent(botImScopeId(this.realm, principal, binding.id)))
          )
            return { ...binding, localError: error.message,
              spaceProjectId: this.getHost().threadContexts.intent(botImScopeId(this.realm, principal, binding.id))?.target.spaceConnect?.projectId }
          throw error
        }
      })
    )
    return {
      ...value,
      items: this.getHost().imGateway.visibleBindings(this.realm, principal, items)
    }
  }
  async revoke(botId: string, bindingId: string, expectedVersion: number, conversationId?: string): Promise<BotImBinding> {
    const epoch = this.epoch,
      principal = this.identity()
    if (conversationId !== undefined && this.currentGroup(botId, conversationId, principal)?.id !== bindingId)
      throw new BotError("CONFLICT", "本群的接入已变化，请核对招乎账号后重试。")
    const previous = await this.findRemoteBinding(botId, bindingId)
    if (!previous) throw new Error("绑定不属于当前 Bot")
    if (epoch !== this.epoch || principal !== this.identity())
      throw new Error("连接已变化，请刷新绑定")
    const value = await this.client.botBindingCommand({
      action: "revoke",
      bindingId,
      expectedVersion
    })
    if ("items" in value || principal !== this.identity()) throw new Error("IM 身份已变化，请刷新")
    if (epoch !== this.epoch) throw new Error("连接已变化，请刷新绑定")
    if (value.id !== bindingId || value.botId !== botId || value.kind !== previous.kind ||
        (value.state !== "revoked" && !(previous.state !== "active" && value.state === "expired")))
      throw new BotError("CONFLICT", "尚未确认这个接入已解除，请刷新连接状态。")
    return this.register(value, principal)
  }
  remove(botId: string, bindingId: string): void {
    const principal = this.identity()
    this.getHost().getBot(botId)
    this.getHost().imGateway.removeBinding(botId, botImScopeId(this.realm, principal, bindingId))
  }
  history(botId: string, bindingId: string, before?: string) {
    const host = this.getHost(),
      principal = this.identity()
    const known = host.imGateway.binding(botImScopeId(this.realm, principal, bindingId))
    if (!known || known.binding.botId !== botId) throw new Error("绑定不属于当前 Bot")
    if (known.binding.state === "pending" || known.binding.state === "expired")
      return { items: [], before: null }
    try {
      return host.imChannel.history(botId, known.id, before)
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "NOT_FOUND")
        return { items: [], before: null }
      throw error
    }
  }
  receive(payload: BotImEvent): Promise<void> {
    const epoch = this.epoch
    const interaction = !!parseBotInteractionCommand(payload.event.message.text)
    const key = JSON.stringify([payload.event.conversationKey, interaction])
    const entry = { id: botImScopeId(this.realm, payload.event.principalId, payload.event.eventId), revoked: false }
    this.incoming.add(entry)
    const previous = this.receiving.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(() =>
      !entry.revoked && epoch === this.epoch ? this.receiveNow(payload, epoch, interaction) : undefined
    ).finally(() => {
      this.incoming.delete(entry)
      if (this.receiving.get(key) === run) this.receiving.delete(key)
    })
    this.receiving.set(key, run)
    return run
  }
  private async receiveNow(payload: BotImEvent, epoch: number, interactionReply: boolean): Promise<void> {
    const principal = this.identity(),
      host = this.getHost(),
      wire = payload.event
    const id = botImScopeId(this.realm, principal, wire.eventId)
    const old = host.imGateway.event(id)
    // Reserve synchronously, before the first await. A replay of a busy receipt also needs a slot.
    const needsPermit = !old || old.state === "staged"
    const lane = interactionReply ? this.controls : this.admitting
    const full = () => interactionReply ? lane.size >= MAX_CONTROL_REQUESTS
      : lane.size + host.imGateway.activeCount(this.realm, principal) >= MAX_ORDINARY_EVENTS
    if (old?.state === "received" || (needsPermit && (lane.has(id) || full()))) {
      await this.client.sendAcknowledgement({ type: "busy", eventId: wire.eventId, leaseId: wire.lease.id })
      return
    }
    if (needsPermit) lane.add(id)
    try {
      await this.admit(payload, epoch, principal, old, interactionReply)
    } finally {
      if (needsPermit && epoch === this.epoch) lane.delete(id)
    }
  }
  private currentSession(epoch: number, principal: string): boolean {
    return !this.stopped && this.epoch === epoch && this.client.supportsBotChannel() &&
      this.client.getStatus().principalId === principal
  }
  private async admit(
    payload: BotImEvent, epoch: number, principal: string, old: StoredBotImEvent | null, interactionReply: boolean
  ): Promise<void> {
    const host = this.getHost(), wire = payload.event
    if (
      !old &&
      payload.route.kind === "group" &&
      !host.imGateway.binding(botImScopeId(this.realm, principal, payload.route.bindingId)) &&
      this.pendingCommands(payload.route.botId, principal).length
    ) {
      this.groupsToSync.add(payload.route.botId)
      await this.client.sendAcknowledgement({
        type: "busy",
        eventId: wire.eventId,
        leaseId: wire.lease.id
      })
      return
    }
    let receipt: StoredBotImEvent
    try {
      receipt = host.imGateway.receive(this.realm, principal, payload)
    } catch {
      await this.client.sendAcknowledgement({
        type: "failed",
        eventId: wire.eventId,
        leaseId: wire.lease.id,
        retryable: false,
        reasonCode: "BOT_BINDING_NOT_AUTHORIZED"
      })
      return
    }
    // The gateway updates peerLabel before dispatch. Refresh through the existing binding
    // protocol without delaying execution; coalesce group traffic and skip redeliveries.
    if (!old && payload.route.kind === "group") this.groupsToSync.add(payload.route.botId)
    // Keep the gateway lease retryable while a confirmed group is waiting for its local scope.
    // A pending command has no authoritative external group yet. Binding sync will confirm it.
    const intent =
      payload.route.kind === "group" ? host.threadContexts.intent(receipt.bindingId) : undefined
    if (intent && !intent.ready) {
      const known = host.imGateway.binding(receipt.bindingId)
      if (known?.binding.state === "active") {
        try {
          await this.register(known.binding, principal)
        } catch (error) {
          this.reportError(error)
        }
      }
      if (!this.currentSession(epoch, principal)) return
      if (!host.threadContexts.intent(receipt.bindingId)?.ready) {
        this.groupsToSync.add(payload.route.botId)
        await this.client.sendAcknowledgement({
          type: "busy",
          eventId: wire.eventId,
          leaseId: wire.lease.id
        })
        return
      }
    }
    if (payload.route.kind === "dm" && host.getBot(payload.route.botId).threadContext?.mode === "connect_current") {
      await this.client.sendAcknowledgement({ type: "busy", eventId: wire.eventId, leaseId: wire.lease.id })
      return
    }
    const valid = (installed: boolean) => {
      if (!this.currentSession(epoch, principal)) return false
      if (host.imGateway.authorized(receipt, installed)) return true
      this.cancel(receipt)
      return false
    }
    if (receipt.state === "staged" && !interactionReply) {
      const main = host.getBot(payload.route.botId).threadContext
      if (main?.mode === "reuse_bot_thread" && (payload.route.kind === "dm" ||
          host.threadContexts.forBinding(payload.route.botId, receipt.bindingId)?.threadId === main.threadId)) {
        await this.client.sendAcknowledgement({ type: "busy", eventId: wire.eventId, leaseId: wire.lease.id })
        return
      }
    }
    try {
      await this.client.sendAcknowledgement({
        type: "received",
        eventId: wire.eventId,
        leaseId: wire.lease.id
      })
      if (!this.currentSession(epoch, principal)) return
      if (!["staged", "active"].includes(receipt.state)) {
        await this.ackTerminal(receipt)
        return
      }
      if (!valid(receipt.state === "active")) return
      if (old?.state === "active") {
        if (old.leaseId !== wire.lease.id || old.expiresAt <= Date.now()) this.cancel(receipt)
        else
          await this.client.sendAcknowledgement({
            type: "accepted",
            eventId: wire.eventId,
            leaseId: wire.lease.id
          })
        return
      }
      // A slot, group activation or transport ACK cannot start a run. Only crossing
      // this boundary makes a disconnect ambiguous. Never acquire on a stale lease.
      if (!host.imGateway.settle(receipt, "received")) return
      receipt = { ...receipt, state: "received" }
      const permit = await this.client.acquireBotPermit({
        eventId: wire.eventId,
        leaseId: wire.lease.id
      })
      if (!valid(false)) return
      const expiry = Date.parse(permit.expiresAt ?? "")
      if (permit.status !== "granted" || !permit.leaseId || !Number.isFinite(expiry) || expiry <= Date.now()) {
        this.cancel(receipt)
        return
      }
      // An expired delivery lease can be replaced at ACQUIRE. Persist the actual grant for ACK and RENEW.
      if (permit.leaseId !== receipt.leaseId) {
        if (!host.imGateway.settle(receipt, "received", undefined, undefined, permit.leaseId)) return
        receipt = { ...receipt, leaseId: permit.leaseId }
      }
      const registration = host.imGateway.binding(receipt.bindingId)!
      await this.register(
        { ...registration.binding, state: "active", conversationKey: wire.conversationKey },
        principal
      )
      if (!valid(true)) return
      if (expiry <= Date.now()) {
        this.cancel(receipt)
        return
      }
      if (!host.imGateway.settle(receipt, "active", undefined, expiry)) return
      receipt = { ...receipt, state: "active", expiresAt: expiry }
      if (interactionReply) {
        const { handleBotImInteractionCommand } = await import("./bot-interaction-command")
        if (!valid(true)) return
        await this.client.sendAcknowledgement({
          type: "accepted",
          eventId: wire.eventId,
          leaseId: receipt.leaseId
        })
        if (!valid(true)) return
        await this.recoverPendingInteractions(wire.conversationKey)
        if (!valid(true)) return
        await handleBotImInteractionCommand(payload, principal, receipt.id, () => valid(true))
        if (valid(true) && host.imGateway.settle(receipt, "completed"))
          await this.ackTerminal(host.imGateway.event(receipt.id)!)
        return
      }
      if (!receipt.taskId) {
        const accepted = host.acceptImEvent({
          bindingId: receipt.bindingId,
          eventId: receipt.id,
          messageId: botImScopeId(this.realm, principal, wire.platformMessageId),
          senderId: botImScopeId(this.realm, principal, payload.route.senderId),
          text: wire.message.text,
          mentionsBotIds: [payload.route.botId]
        })
        if (!accepted.taskId) throw new Error("已认证的 IM 事件没有创建执行记录")
        if (!host.imGateway.settle(receipt, "active", accepted.taskId)) return
        this.admitting.delete(receipt.id)
        if (payload.route.kind === "group")
          this.warmGroupMembers(receipt.bindingId, payload.route.version, [payload.route.senderId])
      }
      await this.client.sendAcknowledgement({
        type: "accepted",
        eventId: wire.eventId,
        leaseId: receipt.leaseId
      })
    } catch (error) {
      if (epoch !== this.epoch) return
      // The gateway can redeliver an unacknowledged message with a fresh lease.
      if (receipt.state === "staged") throw error
      this.cancel(receipt)
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "CONFLICT" &&
        epoch === this.epoch &&
        !this.stopped
      ) {
        this.reportError(error)
        await this.ackTerminal(host.imGateway.event(receipt.id)!)
        return
      }
      throw error
    }
  }
  private cancel(event: StoredBotImEvent, transient = false): void {
    const host = this.getHost()
    if (!host.imGateway.settle(event, "unknown", undefined, 0)) return
    this.admitting.delete(event.id)
    this.controls.delete(event.id)
    this.waitingAcks.delete(event.id)
    for (const id of host.imGateway.pendingTasks(event.id)) {
      try {
        if (transient && host.pauseImWorkWait(id, event)) {
          this.workWaits.set(id, { event, authorized: false })
          this.groupsToSync.add(event.payload.route.botId)
          continue
        }
      } catch (error) {
        this.reportError(error)
      }
      try { host.cancel(id) } catch (error) { this.reportError(error) }
    }
  }
  private ackTerminal(event: StoredBotImEvent): Promise<void> {
    const key = JSON.stringify([event.id, event.leaseId])
    const pending = this.acknowledging.get(key)
    if (pending) return pending
    const ack = this.sendTerminal(event, this.epoch).finally(() => {
      if (this.acknowledging.get(key) === ack) this.acknowledging.delete(key)
    })
    this.acknowledging.set(key, ack)
    return ack
  }
  private async sendTerminal(event: StoredBotImEvent, epoch: number): Promise<void> {
    const wire = event.payload.event
    await this.client.sendAcknowledgement(
      event.state === "completed"
        ? { type: "completed", eventId: wire.eventId, leaseId: event.leaseId }
        : {
            type: "failed",
            eventId: wire.eventId,
            leaseId: event.leaseId,
            retryable: false,
            reasonCode: event.state === "unknown" ? "EVENT_OUTCOME_UNKNOWN" : "BOT_EXECUTION_FAILED"
          }
    )
    if (this.epoch === epoch) this.getHost().imGateway.acknowledged(event.id, event.leaseId)
  }
  async leaseRevoked(eventId: string): Promise<boolean> {
    const principal = this.client.getStatus().principalId
    if (!principal) return false
    const id = botImScopeId(this.realm, principal, eventId)
    let pending = false
    for (const entry of this.incoming) {
      if (entry.id !== id) continue
      entry.revoked = true
      pending = true
    }
    const event = this.getHost().imGateway.event(id)
    if (!event) return pending
    this.fenceWorkWaits(false, id)
    this.cancel(event)
    return true
  }
  private async sync(botIds: string[]): Promise<void> {
    for (const botId of botIds) {
      let before: string | undefined
      const seen = new Set<string>()
      do {
        const page = await this.list(botId, before)
        before = page.before ?? undefined
        if (before && seen.has(before)) throw new Error("IM 绑定分页游标重复")
        if (before) seen.add(before)
      } while (before && !this.stopped)
    }
  }
  private expirePermits(): void {
    if (this.stopped || !this.client.supportsBotChannel()) return
    // Independent from slow network requests: an expired grant must stop local execution on time.
    for (const event of this.getHost().imGateway.active(undefined, Date.now())) this.cancel(event, true)
  }
  /** Reauthorize before applying the first answer after WELCOME/SYNC, not at the next timer tick. */
  async recoverPendingInteractions(conversationKey?: string): Promise<void> {
    if (!this.workWaits.size) return
    if (!this.client.supportsBotChannel()) {
      if (this.client.getStatus().connectionState === "online") this.fenceWorkWaits(false)
      return
    }
    for (const entry of this.workWaits.values()) {
      if (entry.authorized || (conversationKey && entry.event.payload.event.conversationKey !== conversationKey)) continue
      await this.syncBindings()
      return
    }
  }

  private async syncBindings(): Promise<void> {
    if (this.syncing) return this.syncing
    const now = Date.now(),
      periodic = now >= this.nextSync
    if (
      this.stopped ||
      !this.client.supportsBotChannel() ||
      (!periodic && (!this.groupsToSync.size || now < this.nextGroupSync))
    )
      return
    const sync = this.refreshBindings(periodic, now)
    this.syncing = sync
    try { await sync } finally { if (this.syncing === sync) this.syncing = undefined }
  }

  private async refreshBindings(periodic: boolean, now: number): Promise<void> {
    try {
      const botIds = periodic
        ? this.getHost().imGateway.botIds(this.realm, this.identity())
        : [...this.groupsToSync]
      // At most one refresh every five seconds, regardless of group message volume.
      // Remove before awaiting so new messages during a request still schedule a refresh.
      for (const id of botIds) this.groupsToSync.delete(id)
      if (periodic) this.nextSync = now + 30000
      this.nextGroupSync = now + 5000
      const principal = this.identity(), epoch = this.epoch, host = this.getHost()
      await this.sync(botIds)
      if (!this.currentSession(epoch, principal)) return
      await this.restoreWorkWaits(epoch, principal)
      if (!this.currentSession(epoch, principal)) return
      for (const row of host.imGateway.pendingWorkRestarts(this.realm, principal)) {
        const granted = await this.resumeGrant(row.localBinding, row.eventId, row.version, principal)
        if (!this.currentSession(epoch, principal)) return
        host.finishImWorkRestart(row.taskId, row.localBinding, row.version, granted === "resume")
      }
    } catch (error) {
      this.reportError(error)
    }
  }

  private fenceWorkWaits(transient: boolean, eventId?: string): void {
    const host = this.getHost()
    for (const [id, entry] of this.workWaits) {
      if (eventId && entry.event.id !== eventId) continue
      if (entry.authorized) host.imGateway.releaseWaitingWork(id)
      if (!host.imGateway.pendingWaitingWork(id)) {
        this.workWaits.delete(id)
      } else if (transient && host.pauseImWorkWait(id, entry.event)) {
        entry.authorized = false
      } else {
        this.workWaits.delete(id)
        host.cancel(id)
      }
    }
  }

  /** A resume receipt is bound to the original principal, event, Bot, conversation and grant version. */
  private async resumeGrant(localId: string, eventId: string, version: number, principal: string): Promise<"resume" | "desktop" | "deny"> {
    const route = this.getHost().imGateway.binding(localId)
    if (!route || route.realm !== this.realm || route.principal !== principal ||
        route.binding.state !== "active" || route.binding.version !== version) return "deny"
    if (!this.client.supportsWorkRestart?.()) return "desktop"
    const original = route.binding
    try {
      const grant = await this.client.botBindingCommand({ action: "resume_work", bindingId: original.id,
        expectedVersion: version, eventId })
      return !("items" in grant) && grant.state === "active" && grant.id === original.id &&
        grant.version === version && grant.kind === original.kind && grant.botId === original.botId &&
        grant.conversationKey === original.conversationKey ? "resume" : "deny"
    } catch (error) {
      if (["WORK_RESUME_DENIED", "BINDING_NOT_FOUND", "BINDING_REVOKED"].includes(
        (error as { reasonCode?: string })?.reasonCode ?? "")) return "deny"
      throw error
    }
  }

  private async restoreWorkWaits(epoch: number, principal: string): Promise<void> {
    const host = this.getHost()
    // One request per original event, even when the parent opened multiple tasks.
    const groups = new Map<StoredBotImEvent, string[]>()
    for (const [id, entry] of this.workWaits) {
      if (entry.authorized) continue
      if (!host.imGateway.pendingWaitingWork(id)) {
        this.workWaits.delete(id)
        continue
      }
      const tasks = groups.get(entry.event) ?? []
      tasks.push(id)
      groups.set(entry.event, tasks)
    }
    await Promise.all(Array.from(groups, async ([event, tasks]) => {
      const { route, event: wire } = event.payload
      try {
        const decision = wire.principalId === principal
          ? await this.resumeGrant(event.bindingId, wire.eventId, route.version, principal) : "deny"
        if (!this.currentSession(epoch, principal)) return
        for (const id of tasks) {
          const entry = this.workWaits.get(id)
          if (entry?.event !== event || entry.authorized) continue
          if (host.finishImWorkWait(id, event, decision)) entry.authorized = true
          else this.workWaits.delete(id)
        }
      } catch (error) {
        if (!this.currentSession(epoch, principal)) return
        this.reportError(error)
        this.groupsToSync.add(route.botId)
      }
    }))
  }

  private async renew(event: StoredBotImEvent, epoch: number, principal: string): Promise<void> {
    const gateway = this.getHost().imGateway
    try {
      const permit = await this.client.renewBotPermit({
        eventId: event.payload.event.eventId,
        leaseId: event.leaseId
      })
      if (!this.currentSession(epoch, principal)) return
      const expiry = Date.parse(permit.expiresAt ?? ""), now = Date.now()
      if (permit.status !== "granted" || permit.leaseId !== event.leaseId || event.expiresAt <= now ||
          !Number.isFinite(expiry) || expiry <= now || !gateway.authorized(event, true)) {
        const recoverable = permit.reasonCode === "DESKTOP_OFFLINE" || permit.reasonCode === "LEASE_EXPIRED" ||
          (permit.status === "granted" && permit.leaseId === event.leaseId && event.expiresAt <= now)
        this.cancel(event, recoverable)
        return
      }
      gateway.settle(event, "active", undefined, expiry)
    } catch (error) {
      if (epoch !== this.epoch) return
      this.cancel(event, !(error instanceof ImGatewayCommandError && error.permanent))
      this.reportError(error)
    } finally {
      if (epoch === this.epoch) this.renewing.delete(event.id)
    }
  }

  private async pump(): Promise<void> {
    if (this.stopped || !this.client.supportsBotChannel()) return
    const epoch = this.epoch
    try {
      const gateway = this.getHost().imGateway, principal = this.identity()
      const due: StoredBotImEvent[] = []
      for (const id of this.workWaits.keys())
        if (!gateway.pendingWaitingWork(id)) this.workWaits.delete(id)
      for (const event of gateway.active({ realm: this.realm, principal })) {
        if (event.expiresAt <= Date.now() || !gateway.authorized(event, true)) {
          this.cancel(event, event.expiresAt <= Date.now())
          continue
        }
        const tasks = event.taskId ? gateway.pendingEventTasks(event.id) : undefined
        if (tasks && !tasks.length) {
          this.waitingAcks.delete(event.id)
          gateway.settle(event, gateway.settledTaskOutcome(event.id))
          continue
        }
        // The ACK belongs to a whole event, not a single tool. Keep renewing while online.
        if (tasks?.every(t => t.state === "waiting_user") &&
            this.waitingAcks.get(event.id) !== event.leaseId) {
          this.waitingAcks.set(event.id, event.leaseId)
          void this.client.sendAcknowledgement({ type: "waiting_desktop", eventId: event.payload.event.eventId,
            leaseId: event.leaseId }).catch(error => {
            if (this.currentSession(epoch, principal)) {
              this.waitingAcks.delete(event.id)
              this.reportError(error)
            }
          })
        }
        if (event.expiresAt - Date.now() < 60_000 && !this.renewing.has(event.id)) due.push(event)
      }
      // Workers take the next earliest expiry immediately. Slots and single-flight ownership span timer ticks.
      const next = async () => {
        while (due.length && this.currentSession(epoch, principal) && this.renewing.size < MAX_RENEWALS) {
          const event = due.shift()!
          if (this.renewing.has(event.id)) continue
          const current = gateway.event(event.id)
          if (current?.state !== "active" || event.leaseId !== current.leaseId || event.expiresAt !== current.expiresAt) continue
          if (current.expiresAt <= Date.now() || !gateway.authorized(current, true)) {
            this.cancel(current, current.expiresAt <= Date.now())
            continue
          }
          this.renewing.add(event.id)
          await this.renew(event, epoch, principal)
        }
      }
      await Promise.all([
        ...Array.from({ length: Math.min(MAX_RENEWALS - this.renewing.size, due.length) }, next),
        ...gateway.pendingAcknowledgements(this.realm, principal).map(event => this.ackTerminal(event))
      ])
    } catch (error) {
      this.reportError(error)
    }
  }
  async sendSpaceNotification(bindingId: string, deliveryId: string, text: string, isCurrent: () => boolean,
    refs?: string[]): Promise<boolean> {
    const route = this.getHost().imGateway.binding(bindingId)
    if (this.stopped || !this.client.supportsBotChannel() || !route || route.realm !== this.realm ||
        route.principal !== this.client.getStatus().principalId || route.binding.state !== "active" ||
        !route.binding.conversationKey) return false
    const epoch = this.epoch
    for (const message of buildImProactiveReplies({ deliveryId, conversationKey: route.binding.conversationKey, text })) {
      if (this.stopped || this.epoch !== epoch || !isCurrent()) return false
      if (refs && message.segment.index === 0) {
        if (route.binding.kind !== "group" || !this.client.supportsGroupMentions?.()) return false
        message.message.mentionMemberRefs = refs
      }
      const reply = await this.client.submitReply(message)
      if (reply.state === "platform_unknown") return false
    }
    return true
  }

  async deliverWorkPushes(): Promise<void> {
    if (this.stopped || !this.client.supportsBotChannel()) return
    const epoch = this.epoch, principal = this.client.getStatus().principalId
    if (!principal) return
    const host = this.getHost()
    const heads = host.pendingWorkImPushes(this.realm, principal, [...this.deliveringWorkPushes])
    await Promise.all(heads.map(async push => {
      const route = host.workImRoute(push)
      const key = route?.binding.conversationKey
      if (!route || !key) {
        host.settleWorkImPush(push.id, "revoked")
        return
      }
      if (this.deliveringWorkPushes.has(key)) return
      this.deliveringWorkPushes.add(key)
      const current = () => {
        if (!this.currentSession(epoch, principal)) return false
        const grant = host.workImRoute(push)
        if (grant?.realm !== this.realm || grant.principal !== principal || grant.binding.conversationKey !== key ||
            grant.binding.version !== route.binding.version) return false
        const local = host.imChannel.get(push.botId, push.bindingId)
        return local.online && !local.revoked && local.grantVersion === grant.binding.version
      }
      let release: (() => void) | undefined
      let claimed = false
      try {
        if (this.client.deliveryOrder)
          release = await this.client.deliveryOrder.acquire(key, "notification", push.deliveryOrder)
        // Do not claim while waiting for older messages. A claim is irreversible even on an uncertain send.
        if (!current() || !host.claimWorkImPush(push.id)) return
        claimed = true
        if (await this.sendSpaceNotification(push.bindingId, push.id, push.text, current) && current())
          host.settleWorkImPush(push.id, "sent")
      } catch (error) {
        this.reportError(error)
      } finally {
        release?.()
        if (epoch === this.epoch) {
          this.deliveringWorkPushes.delete(key)
          if (claimed) this.scheduleDelivery()
        }
      }
    }))
  }

  private deliverPending(): void {
    if (this.stopped || !this.client.supportsBotChannel()) return
    try {
      const host = this.getHost()
      // beginImDelivery atomically claims only the oldest active row of each conversation.
      // Once claimed, the next iteration can launch a different recipient immediately.
      while (true) {
        // Older gateways retain a single partial upload per desktop socket.
        const textOnly = this.activeUploads > 0 && !this.client.supportsParallelBotFiles?.()
        const reply = host.beginImDelivery(textOnly ? "text" : undefined)
        if (!reply) return
        if (reply.fileDeliveryId) this.activeUploads++
        void this.deliver(host, reply).catch(this.reportError)
      }
    } catch (error) {
      this.reportError(error)
    }
  }

  private async deliver(host: LocalBotHost, claim: NonNullable<ReturnType<LocalBotHost["beginImDelivery"]>>): Promise<void> {
    const epoch = this.epoch
    let reply = claim
    let waitingForOrder = false
    let release: (() => void) | undefined
    let groupText = false, segmentIndex = 0
    let messages: ReturnType<typeof buildImProactiveReplies> = []
    let mentionPlan: ReturnType<typeof planBotGroupMention> | undefined
    try {
      console.info("[Bot IM] reply delivery started", {
        deliveryId: reply.id,
        fileCount: reply.files?.length ?? 0,
        hasText: Boolean(reply.text.trim()),
        fileTransportAvailable: this.client.supportsBotFiles?.() === true
      })
      const registered = host.imGateway.binding(reply.bindingId)
      if (
        !registered ||
        registered.realm !== this.realm ||
        registered.principal !== this.identity() ||
        registered.binding.version !== reply.grantVersion ||
        registered.binding.state !== "active" ||
        !registered.binding.conversationKey
      ) {
        host.settleImDelivery(reply.id, "blocked")
        return
      }
      if (this.client.deliveryOrder && reply.deliveryOrder !== undefined) {
        waitingForOrder = true
        release = await this.client.deliveryOrder.acquire(registered.binding.conversationKey, "bot", reply.deliveryOrder)
        if (epoch !== this.epoch) throw new Error("IM 连接已变化")
        waitingForOrder = false
      }
      // Freeze optional publication policy once at lane admission. Every segment
      // and file chunk must still pass the live binding and cancellation checks.
      if (!host.mayDeliverImReply(reply.id)) return
      const workspace = reply.workId && !reply.textRetry
        ? host.getWork(reply.botId, reply.workId).workspace?.path
        : undefined
      // An explicit desktop post is the user’s own text, including any paths they chose to send.
      const text = reply.fromApp ? reply.text : botImReplyText(reply.text, reply.files, workspace ? [workspace] : [])
      groupText = registered.binding.kind === "group" && !reply.files?.length && !reply.fromApp
      const conversationKey = registered.binding.conversationKey
      const canUseMarkdown = () => !reply.fromApp && this.client.supportsMarkdownReplies?.() === true &&
        !this.usesTextReplies(conversationKey)
      if (groupText && (reply.queueReserved || reply.nativeAt) && !reply.textRetry) {
        const current = host.imChannel.prepareGroupDelivery(reply.id, selected => {
          const lead = selected.mentionText && botImReplyText(selected.mentionText, [], workspace ? [workspace] : [])
          return planBotGroupMention(text, lead, canUseMarkdown(), selected.replyLabels)
        })
        if (!current) return
        reply = current
      }
      if (groupText && reply.nativeAt && reply.textRetry && !reply.mentionOriginEventId) {
        mentionPlan = reply.textRetry
        // Build the whole frozen sequence before skipping accepted segments.
        // Index, count and idempotency key must survive a lost acknowledgement.
        messages = buildBotGroupMention(reply.id, conversationKey, mentionPlan)
        segmentIndex = mentionPlan.segmentOffset ?? 0
      } else {
        messages = reply.textRetry
          ? buildImProactiveSegments(`${reply.id}:retry:${reply.textRetry.attempt}`, conversationKey, reply.textRetry.segments, "markdown")
          : text.trim()
          ? buildImProactiveReplies({
              // A retained pre-upgrade reply may already have an unredacted text receipt.
              // Version only changed text; keep attachment IDs stable so files are never resent.
              deliveryId: text === reply.text ? reply.id : `${reply.id}:public-text-v1`,
              conversationKey,
              text,
              format: reply.fromApp ? "text" : "markdown"
            })
          : []
      }
      // A retry can start after an accepted first segment. Never move its mention to a later segment.
      const implicit = reply.mentionOriginEventId
      const mentions = reply.textRetry?.firstSegmentAccepted || (implicit && !this.client.supportsGroupMentions?.())
        ? undefined : reply.mentionMemberRefs
      // One combined report can join several valid selections. Each native post is
      // bounded by the gateway. Only the last batch carries the ordinary reply.
      const batches: string[][] = []
      if (mentions) {
        for (let i = 0; i < mentions.length; i += MAX_GROUP_MENTIONS)
          batches.push(mentions.slice(i, i + MAX_GROUP_MENTIONS))
      }
      if (mentions && (registered.binding.kind !== "group" || !batches.length || !batches.every(validMentionRefs) ||
          (batches.length > 1 && !mentionPlan) || new Set(mentions).size !== mentions.length ||
          !messages.length || !this.client.supportsGroupMentions?.()))
        throw new ImGatewayCommandError(IM_GROUP_MENTIONS_UNAVAILABLE, {
          permanent: true, reasonCode: "BOT_GROUP_MENTIONS_DISABLED"
        })
      const submit = async (message: typeof messages[number], recipients?: string[]) => {
        if (this.stopped || epoch !== this.epoch) throw new Error("IM 连接已变化")
        if (!host.mayDeliverImReply(reply.id, "continuation")) return false
        const markdown = message.message.type === "markdown" && canUseMarkdown()
        const result = await submitFormattedImReply(this.client, {
          ...message,
          message: { ...message.message, type: markdown ? "markdown" : "text",
            ...(recipients ? { mentionMemberRefs: recipients,
              ...(implicit ? { mentionOriginEventId: implicit } : {}) } : {}) }
        })
        if (result.state === "platform_unknown") {
          host.settleImDelivery(reply.id, "unknown")
          return false
        }
        return true
      }
      if (mentionPlan && batches.length > 1) {
        for (let i = mentionPlan.mentionOffset ?? 0; i < batches.length - 1; i++) {
          const [lead] = buildImProactiveSegments(`${messages[0].deliveryId}:notify:${i}`,
            conversationKey, ["请查看下方的任务结果。"], "text")
          if (!await submit(lead, batches[i])) return
          mentionPlan = { ...mentionPlan, mentionOffset: i + 1 }
          host.imChannel.saveMentionPlan(reply.id, mentionPlan)
        }
      }
      for (; segmentIndex < messages.length; segmentIndex++) {
        if (!await submit(messages[segmentIndex], segmentIndex === 0 ? batches.at(-1) : undefined)) return
        if (mentionPlan && segmentIndex + 1 < messages.length)
          host.imChannel.acceptMentionSegment(reply.id, messages[segmentIndex + 1].segment.index)
      }
      for (const [index, file] of (reply.files ?? []).entries()) {
        if (!this.client.supportsBotFiles?.() || !this.client.botFileCommand)
          throw new ImGatewayCommandError(
            "当前网关不支持发送附件，请升级网关；文件可在 App 中查看",
            { permanent: true }
          )
        let progressAt = 0
        const state = await deliverBotImFile(
          this.client.botFileCommand.bind(this.client),
          reply.fileDeliveryId ?? `${reply.id}:file:${index}`,
          registered.binding.conversationKey,
          file,
          () => {
            if (this.stopped || epoch !== this.epoch || !host.mayDeliverImReply(reply.id, "continuation"))
              throw new ImGatewayCommandError("附件发送已暂停，连接或绑定发生变化")
          },
          {
            windowed: this.client.supportsBotFileReceipts?.() === true,
            retryVersion:
              reply.retryRequested && this.client.supportsBotFileReceipts?.() === true
                ? reply.receiptVersion
                : undefined,
            onReceipt: (result) => {
              if (result.version !== undefined)
                host.updateImFileReceiptVersion(reply.id, result.version)
            },
            progress: (percent) => {
              if (percent === 100 || Date.now() - progressAt >= 250) {
                progressAt = Date.now()
                host.updateImFileProgress(reply.id, percent)
              }
            }
          }
        )
        if (state === "unknown" || state === "sent") {
          host.settleImDelivery(reply.id, state)
          return
        }
      }
      host.settleImDelivery(reply.id, "accepted")
    } catch (error) {
      if (waitingForOrder && claim.queueReserved && host.releaseWaitingImDelivery(claim.id)) {
        this.reportError(error)
        return
      }
      if (
        reply.files?.length &&
        error instanceof ImGatewayCommandError &&
        error.permanent &&
        !this.stopped &&
        epoch === this.epoch &&
        host.mayDeliverImReply(reply.id, "continuation")
      ) {
        const route = host.imGateway.binding(reply.bindingId)
        if (route?.binding.conversationKey) {
          const notice = buildImProactiveReplies({
            deliveryId: `${reply.id}:file-error`,
            conversationKey: route.binding.conversationKey,
            text: "附件未全部发送成功，请在 App 中查看或重新交付。"
          })
          for (const message of notice) await this.client.submitReply(message).catch(() => {})
        }
      }
      const failure = error instanceof ImGatewayCommandError ? error : undefined
      const state = failure?.resultUnknown ? "unknown"
        : !failure?.permanent ? "pending"
        : reply.fileDeliveryId || failure.reasonCode === "PLATFORM_PERMANENT_FAILURE" ? "failed" : "blocked"
      // Only a definite rejection permits a new attempt. Its suffix gets new
      // keys starting at index zero, independent of the reconnect offset.
      const rejectedText = state === "failed" && groupText && segmentIndex < messages.length ? {
        attempt: reply.textRetry?.attempt ?? 0,
        segments: messages.slice(segmentIndex).map(message => message.message.content),
        ...(mentionPlan && { mentionLayout: mentionPlan.mentionLayout, mentionOffset: mentionPlan.mentionOffset }),
        ...(reply.mentionMemberRefs && (segmentIndex > 0 || reply.textRetry?.firstSegmentAccepted)
          ? { firstSegmentAccepted: true as const } : {})
      } : undefined
      host.settleImDelivery(reply.id, state, failure?.reasonCode, rejectedText)
      this.reportError(error)
    } finally {
      release?.()
      if (reply.fileDeliveryId) this.activeUploads--
      this.scheduleDelivery()
    }
  }
  private async checkFileReceipts(): Promise<void> {
    if (
      this.checkingReceipts ||
      this.stopped ||
      !this.client.supportsBotFileReceipts?.() ||
      !this.client.botFileCommand
    )
      return
    this.checkingReceipts = true
    const epoch = this.epoch
    try {
      const host = this.getHost(),
        principal = this.identity()
      const rows = host.imChannel.receiptBatch().filter((reply) => {
        const route = host.imGateway.binding(reply.bindingId)
        return (
          route?.realm === this.realm &&
          route.principal === principal &&
          Boolean(route.binding.conversationKey)
        )
      })
      if (!rows.length) return
      const result = await this.client.botFileCommand({
        action: "status",
        deliveries: rows.map((reply) => ({
          deliveryId: reply.fileDeliveryId!,
          conversationKey: host.imGateway.binding(reply.bindingId)!.binding.conversationKey!
        }))
      })
      if (this.stopped || epoch !== this.epoch || principal !== this.identity()) return
      if (result.state !== "receipts" || !Array.isArray(result.receipts))
        throw new Error("附件送达回执无效")
      for (const receipt of result.receipts) {
        const row = rows.find((row) => row.fileDeliveryId === receipt.deliveryId)
        if (!row) continue
        if (receipt.state === "sent" || receipt.state === "failed" || receipt.state === "unknown")
          host.settleImFileReceipt(row.id, receipt.state, receipt.reasonCode, receipt.version)
        else if (receipt.state === "missing")
          host.settleImFileReceipt(row.id, "unknown", "FILE_RECEIPT_MISSING")
      }
    } catch (error) {
      this.reportError(error)
    } finally {
      this.checkingReceipts = false
    }
  }
  disconnected(permanent = false): void {
    this.epoch++
    this.deliveringWorkPushes.clear()
    this.receiving.clear()
    this.incoming.clear()
    this.renewing.clear()
    this.acknowledging.clear()
    const admitting = [...this.admitting, ...this.controls]
    this.admitting.clear()
    this.controls.clear()
    this.memberWarmup.clear()
    this.nextSync = 0
    this.nextGroupSync = 0
    this.groupsToSync.clear()
    const host = this.resolvedHost
    if (!host) return
    host.setImOffline()
    host.imGateway.releaseQueuedRestarts()
    for (const id of admitting) {
      const event = host.imGateway.event(id)
      if (event?.state === "received") this.cancel(event)
    }
    this.syncing = undefined
    this.waitingAcks.clear()
    if (!this.quitting) {
      const transient = !permanent && !this.stopped && !this.client.isReconnectBlocked?.()
      this.fenceWorkWaits(transient)
      for (const event of host.imGateway.active()) this.cancel(event, transient)
    }
  }
  stop(): void {
    this.stopped = true
    this.releaseTransport()
    this.releaseMembers()
    this.releaseWorkInputs()
    this.unsubscribeOutbox?.()
    if (this.deliveryWake) clearImmediate(this.deliveryWake)
    if (this.timer) clearInterval(this.timer)
    this.disconnected()
  }
}
