import type { UserInputRequest, UserInputResponse } from "../../types"

/** Routes exist only for a live Bot run. Transport/binding/lease checks are repeated on answer. */
export interface BotInteractionRoute {
  principalId: string
  conversationKey: string
  threadId: string
  workId?: string
  prefix: string
  realm: string
  kind: "dm" | "group"
  botEventId?: string
  botBindingRef?: string
  senderId?: string
  senderName?: () => string | undefined
  addressed?: { refs: string[]; names: string[]; groupName: string; taskId: string }
  isCurrent: () => boolean
  /** Retain an in-flight question during a transport loss. Never authorizes an answer. */
  isQuestionSuspended?: (requestId: string) => boolean
  featureBindingId?: string
  durableBindingId?: string
  spaceId?: string
  onQuestionDelivered?: (requestId: string) => void
  sendAppApprovalNotice?: (requestId: string) => boolean
  sendQuestionText?: (deliveryId: string, text: string, refs?: string[]) => Promise<boolean>
  onQuestionUndeliverable?: (requestId: string) => void
  /** Present only on a project execution delegated from this Bot conversation. */
  featureGate?: {
    projectId: string
    slug: string
    projectName: string
    featureName: string
    threadTitle: string
    publicText: (value: string) => string
    onUndeliverable: (gateId: string) => void
  }
}
export type WorkInputImReference = { code: string } | { cardTag: string }
export type WorkInputProgress = { code: string; answers: UserInputResponse["answers"] }
export type RecoveredGroupQuestion = WorkInputProgress & { request: UserInputRequest; bindingId: string; title: string }

export interface DurableImWorkInputs {
  feedback(key: { requestId: string } | WorkInputImReference, principalId: string, conversationKey: string): string | null
  hasCode(code: string): boolean
  hasCard?(tag: string): boolean
  reserveReference(requestId: string, reference: WorkInputImReference, answers?: UserInputResponse["answers"]): void
  recoverQuestion?(key: { requestId: string } | WorkInputImReference, principalId: string, conversationKey: string): RecoveredGroupQuestion | undefined
  answerRecovered?(response: UserInputResponse, principalId: string, conversationKey: string): boolean
  sendText(bindingId: string, deliveryId: string, text: string, isCurrent: () => boolean, refs?: string[]): Promise<boolean>
}
interface ThreadRoutes {
  route?: BotInteractionRoute
  forQuestion?: () => BotInteractionRoute | undefined
}
interface GroupMembers {
  supported: () => boolean
  search: (bindingId: string, keyword: string, offset: number, businessRole?: string) => Promise<import("../../../shared/bots/im-mentions").BotImGroupMemberPage>
}

class BotInteractionRoutes {
  members?: GroupMembers
  setGroupMembers(handler: GroupMembers): () => void {
    this.members = handler
    return () => { if (this.members === handler) this.members = undefined }
  }

  private bindingListeners = new Set<(bindingId: string, spaceId?: string) => void>()
  onBindingInvalidated(listener: (bindingId: string, spaceId?: string) => void): () => void {
    this.bindingListeners.add(listener)
    return () => this.bindingListeners.delete(listener)
  }
  invalidateBinding(bindingId: string, spaceId?: string): void {
    for (const listener of this.bindingListeners) listener(bindingId, spaceId)
  }
  workInputs?: DurableImWorkInputs
  setWorkInputs(handler: DurableImWorkInputs): () => void {
    this.workInputs = handler
    return () => { if (this.workInputs === handler) this.workInputs = undefined }
  }
  // A single question can override the normal audience, never the thread's replies or approvals.
  private readonly questions = new Map<string, BotInteractionRoute>()
  addressQuestion(requestId: string, route: BotInteractionRoute): () => void {
    if (route.kind !== "group" || !route.addressed || !route.isCurrent() || !this.enabled() ||
        !this.members?.supported() || this.questions.has(requestId)) throw new Error("招乎群提问暂不可用，请检查本群连接。")
    this.questions.set(requestId, route)
    return () => { if (this.questions.get(requestId) === route) this.questions.delete(requestId) }
  }
  addressedQuestion(threadId: string, requestId: string): BotInteractionRoute | undefined {
    const route = this.questions.get(requestId)
    return route?.threadId === threadId ? route : undefined
  }

  private routes = new Map<string, ThreadRoutes>()
  private connected: ((realm: string, principal: string) => boolean) | null = null
  setTransport(check: (realm: string, principal: string) => boolean): () => void {
    this.connected = check
    return () => {
      if (this.connected === check) this.connected = null
    }
  }
  available(route: Pick<BotInteractionRoute, "realm" | "principalId">): boolean {
    return this.connected?.(route.realm, route.principalId) ?? false
  }
  enabled(): boolean {
    return this.connected !== null
  }
  register(route: BotInteractionRoute): () => void {
    return this.registerThread(route.threadId, { route })
  }
  registerThread(threadId: string, routes: ThreadRoutes): () => void {
    this.routes.set(threadId, routes)
    return () => {
      if (this.routes.get(threadId) === routes) this.routes.delete(threadId)
    }
  }
  private registered(threadId: string): ThreadRoutes | undefined {
    // Runtime subthreads append "__<scope>" to their owning conversation id.
    let key = threadId
    while (true) {
      const route = this.routes.get(key)
      if (route) return route
      const parent = key.lastIndexOf("__")
      if (parent < 0) return undefined
      key = key.slice(0, parent)
    }
  }
  has(threadId: string): boolean {
    return this.registered(threadId) !== undefined
  }
  /** A frozen Bot group can enqueue a text question offline. Never use this as approval authority. */
  queuedGroup(threadId: string): BotInteractionRoute | null {
    const route = this.registered(threadId)?.route
    if (route?.kind !== "group" || route.spaceId || !route.sendAppApprovalNotice) return null
    try { return route.isCurrent() ? route : null } catch { return null }
  }
  get(threadId: string): BotInteractionRoute | null {
    const route = this.registered(threadId)?.route
    if (!route || !this.available(route)) return null
    try {
      return route.isCurrent() ? route : null
    } catch {
      return null
    }
  }
  /** Resolve once per question. An existing card never changes its audience. */
  forQuestion(threadId: string): BotInteractionRoute | null {
    const routes = this.registered(threadId)
    const route = routes?.forQuestion ? routes.forQuestion() : routes?.route
    if (!route) return null
    const isCurrent = () => {
      try {
        return this.registered(threadId) === routes && this.available(route) && route.isCurrent()
      } catch {
        return false
      }
    }
    return isCurrent() ? { ...route, isCurrent } : null
  }
}
export const botInteractionRoutes = new BotInteractionRoutes()

/** A managed retry waits after its execution turn has ended. Scope its route to
 * the pending decision, not to a live runtime or to all future Feature turns. */
class BotFeatureDecisionRoutes {
  // A Bot-owned decision without a channel must stay local, even if the thread has a native grant.
  private routes = new Map<string, BotInteractionRoute | undefined>()
  register(id: string, route: BotInteractionRoute | undefined): void {
    this.routes.set(id, route)
  }
  clear(): void {
    this.routes.clear()
  }
  remove(id: string): void {
    this.routes.delete(id)
  }
  has(id: string): boolean {
    return this.routes.has(id)
  }
  get(id: string): BotInteractionRoute | null {
    const route = this.routes.get(id)
    if (!route || !botInteractionRoutes.available(route)) return null
    try {
      return route.isCurrent() ? route : null
    } catch {
      return null
    }
  }
}
export const botFeatureDecisionRoutes = new BotFeatureDecisionRoutes()
