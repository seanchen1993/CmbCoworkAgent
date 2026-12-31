import { isMemberRef } from "../../../shared/bots/im-mentions"
import { canSkipBlankQuestions } from "../../../shared/user-input-options"
import { botInteractionRoutes, type BotInteractionRoute, type WorkInputImReference } from "./bot-interaction-route"
import { botImCardRoute, type BotImBinding } from "../../../shared/bots/im-channel"
import { randomBytes } from "node:crypto"
import { existsSync, realpathSync, statSync } from "node:fs"
import { parseStandardThreadMetadata } from "../../agent/standard-thread-turn"
import { getThread } from "../../db"
import { getBuiltinRobotSettings } from "../../storage"
import type { RemoteImCardReceiptV1, RemoteImReplyV1 } from "../../../shared/im-gateway-contract"
import type {
  UserInputAnswer,
  UserInputQuestion,
  UserInputRequest,
  UserInputResponse
} from "../../types"
import {
  getPendingUserInputForThread,
  submitUserInputResponse,
  subscribePendingUserInput,
  subscribeRemovedUserInput
} from "../user-input"
import {
  buildAnsweredCard,
  buildQuestionCard,
  QUESTION_OTHER_SUFFIX,
  type QuestionCardQuestion
} from "./card-builder"
import { imCardPublisher, type ImCardPublisher } from "./card-publisher"
import {
  imConversationStateStore,
  type ImConversationStateStore,
  type ImTargetSnapshot
} from "./conversation-state"
import { imEventStore, type ImEventStore } from "./event-store"
import {
  imRemoteInteractionRouteRegistry,
  type ImRemoteInteractionRouteRegistry
} from "./remote-interaction-route"
import { imRemoteAccessService, type ImRemoteAccessService } from "./remote-access-service"
import { imRemoteGrantStore, type ImRemoteGrantStore } from "./remote-grant-store"
import {
  imFeatureReplyPrefix,
  imInboxReplyPrefix,
  imTargetReplyPrefix,
  imThreadReplyPrefix
} from "./reply-context"
import { buildImProactiveReplies } from "./reply-segmentation"
import type { ImReplyClient } from "./reply-client"
import type { ImTextResendResult } from "./withheld-text-notices"

const REMOTE_USER_INPUT_MAX_CUSTOM_CHARACTERS = 4_000

interface RemoteUserInputRoute {
  principalId: string
  conversationKey: string
  threadId: string
  prefix: string
  kind?: "dm" | "group"
  botEventId?: string
  botBindingRef?: string
  senderId?: string
  senderName?: BotInteractionRoute["senderName"]
  addressed?: BotInteractionRoute["addressed"]
  isCurrent?: () => boolean
  isQuestionSuspended?: BotInteractionRoute["isQuestionSuspended"]
  featureBindingId?: string
  durableBindingId?: string
  spaceId?: string
  onQuestionDelivered?: (requestId: string) => void
  sendQuestionText?: BotInteractionRoute["sendQuestionText"]
  onQuestionUndeliverable?: (requestId: string) => void
}

interface RemoteUserInputSession {
  request: Readonly<UserInputRequest>
  route: RemoteUserInputRoute
  mentionLabel?: string
  deliveryUnknown?: boolean
  code: string
  questionIndex: number
  recovered?: true
  /** Keep the original short code and delivery ID when a manual send needs a retry. */
  retryText?: boolean
  answers: Record<string, UserInputAnswer>
  /**
   * The outcome this session is about to publish on its card.
   *
   * submitUserInputResponse removes the pending request synchronously, and that
   * removal calls removeSession before submitResponse has even returned. Without
   * this the answer the reader just gave would close their card as "已在桌面处理"
   * — crediting the desktop for something they did from Zhaohu.
   */
  pendingCardOutcome?: string
  /**
   * The first-question notice a live or unconfirmed card stood in for, exactly as built.
   *
   * Set only when the card may have gone out and the text did not; /文字模式 sends it
   * and clears it. Stored rather than rebuilt because the outbox rejects a
   * delivery id that comes back with different content. It carries the session's
   * first code, which is why it is never sent once answering has begun.
   */
  withheldNotice?: RemoteImReplyV1[]
}

export interface ImRemoteUserInputAnswerNotice {
  requestId: string
  threadId: string
  message: string
}

type ReplyDrainer = Pick<ImReplyClient, "sendPending">
type AnswerListener = (notice: ImRemoteUserInputAnswerNotice) => void

interface RemoteUserInputDependencies {
  conversations: ImConversationStateStore
  access: Pick<ImRemoteAccessService, "getThreadGrant">
  grants: ImRemoteGrantStore
  events: Pick<ImEventStore, "enqueueProactiveReplies" | "getEvent" | "markOutboxFailed">
  interactionRoutes: Pick<ImRemoteInteractionRouteRegistry, "get">
  cards: ImCardPublisher
  getThread: typeof getThread
  getSettings: typeof getBuiltinRobotSettings
  getPendingForThread: typeof getPendingUserInputForThread
  submitResponse: typeof submitUserInputResponse
  subscribePending: typeof subscribePendingUserInput
  subscribeRemoved: typeof subscribeRemovedUserInput
  now: () => number
  createCode: () => string
  warn: (message: string, error?: unknown) => void
}

export function remoteUserInputDesktopNotice(): string {
  return "已从招乎回答 Agent 的补充问题。"
}

function canonicalDirectory(path: string): string | null {
  try {
    if (!existsSync(path) || !statSync(path).isDirectory()) return null
    return realpathSync(path)
  } catch {
    return null
  }
}

function renderQuestion(session: RemoteUserInputSession): string {
  const question = session.request.questions[session.questionIndex]
  if (!question) throw new Error("remote user-input question index is invalid")
  const progress =
    session.request.questions.length > 1
      ? `（${session.questionIndex + 1}/${session.request.questions.length}）`
      : ""
  return [
    `${session.route.prefix}需要你确认${progress}`,
    `【${question.header}】${question.question}`,
    "",
    ...question.options.map(
      (option, index) => `${index + 1}. ${option.label} — ${option.description}`
    ),
    "",
    ...(session.route.kind === "group"
      ? ["请在本群内 @当前机器人，再发送以下回答指令："]
      : []),
    `回复 /回答 ${session.code} ${question.allowMultiple ? "<编号，可用逗号分隔，如 1,2>" : "<编号>"}`,
    `如以上选项都不合适：/回答 ${session.code} 其他 <你的回答>`,
    `短码在本轮等待期间一直有效；普通文本不会被当作回答。`
  ].join("\n")
}

function answerFor(
  question: UserInputQuestion,
  rawAnswer: string
): { answer: UserInputAnswer } | { message: string } {
  const normalized = rawAnswer.trim()
  if (question.allowMultiple && /^\d+(?:\s*[,，]\s*\d+)*$/u.test(normalized)) {
    const indices = normalized.split(/[,，]/u).map((value) => Number(value.trim()) - 1)
    if (new Set(indices).size !== indices.length || indices.some((index) => !question.options[index]))
      return { message: `请输入不重复的选项编号（1-${question.options.length}），多个编号用逗号分隔。` }
    return { answer: {
      type: "options",
      questionId: question.id,
      options: indices.map((optionIndex) => ({ optionIndex, ...question.options[optionIndex] }))
    } }
  }
  const optionMatch = normalized.match(/^(\d+)$/u)
  if (optionMatch) {
    const optionIndex = Number(optionMatch[1]) - 1
    const option = question.options[optionIndex]
    if (!option) {
      return { message: `选项编号无效，请输入 1-${question.options.length}。` }
    }
    return {
      answer: {
        type: "option",
        questionId: question.id,
        optionIndex,
        label: option.label,
        description: option.description
      }
    }
  }

  const customMatch = normalized.match(/^(?:其他|其它)\s+([\s\S]+)$/u)
  const customText = customMatch?.[1]?.trim() ?? ""
  if (!customText) {
    return {
      message: `请回复选项编号，或使用“/回答 <短码> 其他 <你的回答>”。`
    }
  }
  if (Array.from(customText).length > REMOTE_USER_INPUT_MAX_CUSTOM_CHARACTERS) {
    return {
      message: `自定义回答不能超过 ${REMOTE_USER_INPUT_MAX_CUSTOM_CHARACTERS} 个字符。`
    }
  }
  return {
    answer: {
      type: "other",
      questionId: question.id,
      text: customText
    }
  }
}

export class ImRemoteUserInputService {
  private readonly dependencies: RemoteUserInputDependencies
  private readonly codes = new Map<string, RemoteUserInputSession>()
  private readonly deliveries = new Map<string, Promise<void>>()
  private readonly sessions = new Map<string, RemoteUserInputSession>()
  private readonly answerListeners = new Set<AnswerListener>()
  private replyDrainer: ReplyDrainer | null = null
  private readonly unsubscribePending: () => void
  private readonly unsubscribeRemoved: () => void
  private readonly unsubscribeBinding: () => void

  constructor(dependencies: Partial<RemoteUserInputDependencies> = {}) {
    this.dependencies = {
      conversations: dependencies.conversations ?? imConversationStateStore,
      access: dependencies.access ?? imRemoteAccessService,
      grants: dependencies.grants ?? imRemoteGrantStore,
      events: dependencies.events ?? imEventStore,
      interactionRoutes: dependencies.interactionRoutes ?? imRemoteInteractionRouteRegistry,
      cards: dependencies.cards ?? imCardPublisher,
      getThread: dependencies.getThread ?? getThread,
      getSettings: dependencies.getSettings ?? getBuiltinRobotSettings,
      getPendingForThread: dependencies.getPendingForThread ?? getPendingUserInputForThread,
      submitResponse: dependencies.submitResponse ?? submitUserInputResponse,
      subscribePending: dependencies.subscribePending ?? subscribePendingUserInput,
      subscribeRemoved: dependencies.subscribeRemoved ?? subscribeRemovedUserInput,
      now: dependencies.now ?? Date.now,
      createCode: dependencies.createCode ?? (() => randomBytes(3).toString("hex").toUpperCase()),
      warn: dependencies.warn ?? ((message, error) => console.warn(`[IM] ${message}`, error ?? ""))
    }
    this.unsubscribePending = this.dependencies.subscribePending((request) => {
      void this.handlePending(request).catch((error) => {
        this.dependencies.warn("Failed to publish remote user-input request.", error)
      })
    })
    this.unsubscribeRemoved = this.dependencies.subscribeRemoved((requestId) => {
      this.removeSession(requestId)
    })
    this.unsubscribeBinding = botInteractionRoutes.onBindingInvalidated((bindingId, spaceId) => {
      for (const session of this.sessions.values()) {
        const route = session.route
        if ((route.featureBindingId ?? route.durableBindingId) !== bindingId || (spaceId && route.spaceId !== spaceId)) continue
        session.pendingCardOutcome = "原连接已变化"
        this.removeSession(session.request.requestId)
      }
    })
  }

  registerReplyDrainer(replyDrainer: ReplyDrainer): () => void {
    this.replyDrainer = replyDrainer
    return () => {
      if (this.replyDrainer === replyDrainer) this.replyDrainer = null
    }
  }

  subscribeAnswer(listener: AnswerListener): () => void {
    this.answerListeners.add(listener)
    return () => this.answerListeners.delete(listener)
  }

  dispose(): void {
    this.unsubscribePending()
    this.unsubscribeRemoved()
    this.unsubscribeBinding()
    this.codes.clear()
    this.sessions.clear()
    this.answerListeners.clear()
    this.replyDrainer = null
  }

  async resolveAnswer(input: {
    argument: string
    botSenderId?: string
    principalId: string
    conversationKey: string
  }): Promise<string> {
    const settings = this.dependencies.getSettings()
    if (!settings.enabled) return "本设备的内置机器人已断开。"
    this.pruneResolvedSessions()

    const parsed = input.argument.trim().match(/^([A-Fa-f0-9]{6})\s+([\s\S]+)$/u)
    if (!parsed) return "用法：/回答 <6位输入短码> <编号>，或 /回答 <短码> 其他 <内容>。"
    const code = parsed[1].toUpperCase()
    const session = this.codes.get(code) ?? this.recoveredSession({ code }, input.principalId, input.conversationKey)
    if (!session) return botInteractionRoutes.workInputs?.feedback({ code }, input.principalId, input.conversationKey) ??
      "输入短码不存在、已使用，或该问题已不在等待中。"
    if (
      session.route.principalId !== input.principalId ||
      session.route.conversationKey !== input.conversationKey
    ) {
      return "该输入短码不属于当前招乎会话。"
    }

    if (session.route.isCurrent && !session.route.isCurrent())
      return session.route.spaceId ? "该问题所属的项目群连接已变化，请回到桌面任务看板处理。"
        : "该问题所属的 Bot 连接已变化，请重新发起。"
    const pending = this.dependencies.getPendingForThread(session.request.threadId)
    if (!session.recovered && (!pending || pending.requestId !== session.request.requestId)) {
      this.removeSession(session.request.requestId)
      return "这项补充输入已在桌面处理或不再有效。"
    }
    // Group questions can be answered by any member of the same conversation.
    // Keep the route/grant checks above and private-route identity checks intact.
    if (
      session.request.kind === "bot_result_confirmation" && session.route.kind === "group"
        ? !session.route.senderId || input.botSenderId !== session.route.senderId
        : session.route.kind !== "group" && session.route.senderId && input.botSenderId !== session.route.senderId
    )
      return "请由提出这项问题的群成员回答。"
    const question = session.request.questions[session.questionIndex]
    if (!question) {
      this.removeSession(session.request.requestId)
      return "这项补充输入状态异常，请回到桌面处理。"
    }
    const resolved = answerFor(question, parsed[2])
    if ("message" in resolved) return resolved.message

    // Each displayed code answers exactly one question. Consume it before
    // advancing so a gateway redelivery cannot record the same answer twice.
    this.codes.delete(code)
    session.retryText = false
    session.answers[question.id] = resolved.answer
    session.questionIndex += 1

    if (session.questionIndex < session.request.questions.length) {
      session.code = this.uniqueCode(code)
      if (!session.recovered) this.codes.set(session.code, session)
      this.reserveCode(session)
      return [`已记录第 ${session.questionIndex} 题。`, "", renderQuestion(session)].join("\n")
    }

    return this.finalizeSession(session)
  }

  /**
   * Submits a completed session. Shared by the short-code path and the
   * card form so a card can never reach the runtime through weaker checks than
   * a typed answer.
   */
  private finalizeSession(session: RemoteUserInputSession, closeRecovered?: (outcome: string) => void): string {
    const skipped = Object.values(session.answers).filter(answer => answer.type === "skipped").length
    const answered = session.request.questions.length - skipped
    const outcome = !skipped ? "已回答" : !answered ? "已全部跳过" : `已回答 ${answered} 项，跳过 ${skipped} 项`
    const response: UserInputResponse = {
      requestId: session.request.requestId,
      ...(answered ? { answers: { ...session.answers } } : { ignored: true, answers: {} }),
      submittedAt: new Date(this.dependencies.now()).toISOString()
    }
    // Claimed before the call, not after: submitResponse closes the card through
    // its synchronous removal listener while still on the stack below.
    session.pendingCardOutcome = outcome
    const submitted = session.recovered
      ? botInteractionRoutes.workInputs?.answerRecovered?.(response, session.route.principalId, session.route.conversationKey)
      : this.dependencies.submitResponse(response, {
      notifyRenderer: true,
      ...(session.request.kind === "bot_result_confirmation" && session.route.kind === "group" ? { verifiedGroupSender: true as const } : {}),
      reason: skipped ? `招乎提问${outcome}。` : "已从招乎完成补充输入。"
    })
    if (!submitted) {
      session.pendingCardOutcome = undefined
      this.removeSession(session.request.requestId)
      return "这项补充输入已在桌面处理或不再有效。"
    }
    if (session.recovered) closeRecovered?.(outcome)
    else this.resolveCardFor(session, outcome)

    const notice: ImRemoteUserInputAnswerNotice = {
      requestId: session.request.requestId,
      threadId: session.route.threadId,
      message: skipped ? `招乎提问${outcome}。` : remoteUserInputDesktopNotice()
    }
    for (const listener of this.answerListeners) {
      try {
        listener(notice)
      } catch (error) {
        this.dependencies.warn("Remote user-input answer listener failed.", error)
      }
    }
    return skipped ? `${outcome}，任务将继续执行。` : "已从招乎提交回答，任务将继续执行。"
  }

  private resolveCardFor(session: RemoteUserInputSession, outcome: string): void {
    const interaction = this.dependencies.cards.interactions.findByRequestRef(
      session.request.requestId
    )
    if (!interaction) return
    this.dependencies.cards.resolveDetached(
      interaction.interactionId,
      buildAnsweredCard({
        targetLabel: interaction.targetLabel,
        mentionLabel: session.mentionLabel,
        outcome,
        answers: session.request.questions.flatMap((question) => {
          const answer = session.answers[question.id]
          if (!answer) return []
          return [
            {
              header: question.header,
              answer:
                answer.type === "option"
                  ? answer.label
                  : answer.type === "options"
                    ? answer.options.map((option) => option.label).join("、")
                    : answer.type === "skipped" ? "已跳过" : answer.text
            }
          ]
        })
      })
    )
  }

  private recoveredSession(key: { requestId: string } | WorkInputImReference, principalId: string, conversationKey: string): RemoteUserInputSession | undefined {
    const saved = botInteractionRoutes.workInputs?.recoverQuestion?.(key, principalId, conversationKey)
    if (!saved) return
    return { request: saved.request, recovered: true, code: saved.code, answers: saved.answers,
      questionIndex: Object.keys(saved.answers).length,
      route: { principalId, conversationKey, threadId: saved.request.threadId, durableBindingId: saved.bindingId,
        prefix: `【${saved.title}】`, kind: "group" } }
  }

  private reserveCode(session: RemoteUserInputSession): void {
    if (!session.route.durableBindingId) return
    const resumeInGroup = session.route.kind === "group" && !session.route.spaceId && !session.request.kind
    botInteractionRoutes.workInputs?.reserveReference(session.request.requestId, { code: session.code }, resumeInGroup ? session.answers : undefined)
  }

  private static normalizeCardFeedback(
    questions: readonly UserInputQuestion[],
    feedback: RemoteImCardReceiptV1["feedback"]
  ): Map<string, string> | null {
    const fields = new Set<string>()
    for (const index of questions.keys()) {
      const key = ImRemoteUserInputService.questionKey(index)
      fields.add(key)
      fields.add(key + QUESTION_OTHER_SUFFIX)
    }
    const submitted = new Map<string, string>()
    for (const { key, value } of feedback) {
      const text = value.trim()
      if (!fields.has(key)) {
        if (text) return null
        continue
      }
      // An empty value and a selection conflict regardless of their order.
      if (submitted.has(key) && submitted.get(key) !== text) return null
      submitted.set(key, text)
    }
    // Mobile can omit every blank control. A different form cannot skip this one.
    if (feedback.length > 0 && submitted.size === 0) return null
    return submitted
  }

  /**
   * Applies a whole card form at once.
   *
   * Questions already answered by short code are ignored rather than
   * overwritten: the form was rendered before those answers landed, so its
   * values for them are stale by construction, and the recorded answer is the
   * one the reader actually gave.
   */
  async resolveCardAnswers(input: {
    requestId: string
    principalId: string
    conversationKey: string
    feedback: RemoteImCardReceiptV1["feedback"]
    closeRecovered?: (outcome: string) => void
  }): Promise<string> {
    // The typed path checks this first; a card must not become a way around a
    // switch the operator turned off.
    if (!this.dependencies.getSettings().enabled) {
      return "招乎远程回答未开启，请回到桌面处理。"
    }
    const session = this.sessions.get(input.requestId) ?? this.recoveredSession({ requestId: input.requestId }, input.principalId, input.conversationKey)
    if (!session) return botInteractionRoutes.workInputs?.feedback({ requestId: input.requestId }, input.principalId, input.conversationKey) ??
      "这项补充输入不存在、已提交，或已不在等待中。"
    if (
      session.route.principalId !== input.principalId ||
      session.route.conversationKey !== input.conversationKey
    ) {
      return "该表单不属于当前招乎会话。"
    }
    if (session.route.isCurrent && !session.route.isCurrent())
      return session.route.spaceId ? "该问题所属的项目群连接已变化，请回到桌面任务看板处理。"
        : "该问题所属的 Bot 连接已变化，请重新发起。"
    const pending = this.dependencies.getPendingForThread(session.request.threadId)
    if (!session.recovered && (!pending || pending.requestId !== session.request.requestId)) {
      this.removeSession(session.request.requestId)
      return "这项补充输入已在桌面处理或不再有效。"
    }

    if (session.request.kind === "bot_result_confirmation" && session.route.kind === "group")
      return "请由发起人使用群内的回答指令确认发送。"
    const submitted = ImRemoteUserInputService.normalizeCardFeedback(
      session.request.questions,
      input.feedback
    )
    if (!submitted) return "无法识别这次提交，问题仍在等待回答。请重新提交卡片，或切换到文字模式回答。"
    const allowSkip = canSkipBlankQuestions(session.request)
    const staged: Record<string, UserInputAnswer> = {}
    const missing: string[] = []
    for (const [index, question] of session.request.questions.entries()) {
      if (index < session.questionIndex) continue
      const key = ImRemoteUserInputService.questionKey(index)
      const custom = submitted.get(key + QUESTION_OTHER_SUFFIX) ?? ""
      const selected = submitted.get(key) ?? ""
      // Free text wins: someone who filled it in meant none of the options.
      const raw = custom ? `其他 ${custom}` : selected
        ? question.allowMultiple ? selected : String(Number(selected) + 1)
        : ""
      if (!raw) {
        if (allowSkip) staged[question.id] = { type: "skipped", questionId: question.id }
        else missing.push(`${index + 1}. ${question.header}`)
        continue
      }
      const resolved = answerFor(question, raw)
      if ("message" in resolved) {
        return `第 ${index + 1} 题（${question.header}）：${resolved.message}`
      }
      staged[question.id] = resolved.answer
    }
    if (missing.length > 0) {
      return ["还有问题没有作答：", ...missing].join("\n")
    }

    // Consume the live code before submitting, so a short-code answer racing
    // this form cannot record a second answer for the same question.
    if (this.codes.get(session.code) === session) this.codes.delete(session.code)
    Object.assign(session.answers, staged)
    session.questionIndex = session.request.questions.length
    return this.finalizeSession(session, input.closeRecovered)
  }

  /**
   * Sends as text every question in this conversation whose card stood in for
   * its notice, and returns how many went out. The card stays live; whichever
   * the reader answers first wins.
   */
  async resendPendingAsText(conversationKey: string): Promise<ImTextResendResult> {
    let resent = 0
    let failed = 0
    for (const session of [...this.sessions.values()]) {
      const notice = session.withheldNotice
      if (!notice || session.route.conversationKey !== conversationKey) continue
      if (session.questionIndex === 0 && session.route.isQuestionSuspended?.(session.request.requestId) &&
          this.isStillPending(session)) {
        // The socket is online before the original work grant is restored.
        // Keep the notice for a retry without sending on an unverified route.
        failed++
        continue
      }
      // Cleared before the first await, so nothing that runs meanwhile can
      // send the same notice a second time.
      session.withheldNotice = undefined
      // Answering has begun, so the code rotated and the question in front of
      // the reader is a later one: this notice would hand them a dead code.
      if (session.questionIndex > 0) continue
      if (!this.isStillPending(session) || session.route.isCurrent?.() === false) continue
      try {
        if (session.route.sendQuestionText) {
          const index = session.route.spaceId ? 0 : session.questionIndex
          // A manual text copy neither repeats nor confirms the card's native mentions.
          if (await session.route.sendQuestionText(`user-input-request:${session.request.requestId}:${index}`, renderQuestion(session))) {
            resent += 1
          } else {
            session.withheldNotice = notice
            failed += 1
          }
          continue
        }
        const outbox = await this.dependencies.events.enqueueProactiveReplies(notice)
        // The check the original text path makes: a question answered while
        // this was being queued must not arrive afterwards looking open.
        if (!this.isStillPending(session)) {
          await Promise.all(
            outbox.map((record) =>
              this.dependencies.events.markOutboxFailed(
                record.outboxId,
                "USER_INPUT_ALREADY_RESOLVED"
              )
            )
          )
          continue
        }
        resent += 1
      } catch (error) {
        // Put back, so the next /文字模式 开 can try this one again.
        session.withheldNotice = notice
        failed += 1
        this.dependencies.warn("Withheld user-input notice could not be resent.", error)
      }
    }
    if (resent > 0) this.drainReplies()
    return { resent, failed }
  }

  private switchedToText(conversationKey: string): boolean {
    try {
      return this.dependencies.conversations.getReplyMode(conversationKey) === "text"
    } catch (error) {
      // Kept either way; only the immediate handover is skipped.
      this.dependencies.warn("Reply mode could not be read.", error)
      return false
    }
  }

  private isStillPending(session: RemoteUserInputSession): boolean {
    const pending = this.dependencies.getPendingForThread(session.request.threadId)
    return Boolean(pending && pending.requestId === session.request.requestId)
  }

  private async handlePending(request: Readonly<UserInputRequest>): Promise<void> {
    const settings = this.dependencies.getSettings()
    if (request.questions.length === 0) return
    const addressed = botInteractionRoutes.addressedQuestion(request.threadId, request.requestId)
    if (addressed) {
      // Never re-route a directed question to a previously configured DM, another
      // group or an ordinary card if the chosen destination becomes unavailable.
      if (!request.kind && !request.originalGroupSenderOnly && settings.enabled && addressed.isCurrent() &&
          botInteractionRoutes.members?.supported())
        await this.startDelivery(request, addressed, !botInteractionRoutes.available(addressed))
      else addressed.onQuestionUndeliverable?.(request.requestId)
      return
    }
    const queue = botInteractionRoutes.queuedGroup(request.threadId)
    if (!settings.enabled) {
      const route = queue ?? botInteractionRoutes.forQuestion(request.threadId)
      route?.onQuestionUndeliverable?.(request.requestId)
      return
    }
    const offline = !!queue && !botInteractionRoutes.available(queue)
    const route = offline ? { ...queue, isCurrent: () => botInteractionRoutes.queuedGroup(request.threadId) === queue }
      : this.resolveRoute(request.threadId)
    if (!route) {
      this.dependencies.warn(
        "Remote user-input request has no authorized IM execution route.",
        new Error(`threadId=${request.threadId}, requestId=${request.requestId}`)
      )
      return
    }
    await this.startDelivery(request, route, offline)
  }

  async addressedQuestionStatus(request: Readonly<UserInputRequest>) {
    const route = botInteractionRoutes.addressedQuestion(request.threadId, request.requestId)
    if (!route?.addressed || route.addressed.taskId !== request.botTaskId) return
    await this.deliveries.get(request.requestId)?.catch(() => {})
    const session = this.sessions.get(request.requestId)
    const confirmed = session?.route === route && !session.deliveryUnknown && route.isCurrent()
    return { groupName: route.addressed.groupName, mentionNames: route.addressed.names,
      state: confirmed ? "sent" as const : "unconfirmed" as const }
  }

  /** Explicit desktop share grants one pending question access to its original group. */
  async shareGroupQuestion(request: Readonly<UserInputRequest>, target: {
    id: string; binding: BotImBinding; conversationKey: string; realm: string; principal: string; title: string
  }, isCurrent: () => boolean, send: boolean): Promise<"sent" | "ready" | null> {
    const allowed = () => !request.kind && !request.originalGroupSenderOnly &&
      !botInteractionRoutes.addressedQuestion(request.threadId, request.requestId) && target.binding.kind === "group" &&
      this.dependencies.getSettings().enabled && isCurrent() &&
      this.dependencies.getPendingForThread(request.threadId)?.requestId === request.requestId
    const inFlight = this.deliveries.get(request.requestId)
    if (inFlight) await inFlight
    if (!allowed()) return null
    const existing = this.sessions.get(request.requestId)
    if (existing) {
      if (existing.route.kind !== "group" || existing.route.principalId !== target.principal ||
          existing.route.conversationKey !== target.conversationKey || existing.route.isCurrent?.() === false) return null
      if (!existing.retryText) return "sent"
    }
    if (!send) return "ready"
    const route = {
      ...botImCardRoute(target.binding), kind: "group" as const,
      conversationKey: target.conversationKey, principalId: target.principal, threadId: request.threadId,
      durableBindingId: target.id, prefix: `【${target.title}】`, isCurrent,
      sendQuestionText: (id: string, text: string) =>
        botInteractionRoutes.workInputs?.sendText(target.id, id, text, allowed) ?? Promise.resolve(false)
    }
    const offline = !botInteractionRoutes.available({ realm: target.realm, principalId: target.principal })
    await this.startDelivery(request, route, offline, true)
    if (!allowed()) return null
    if (!this.sessions.has(request.requestId) || this.sessions.get(request.requestId)?.retryText) throw new Error("未能送达招乎群，请稍后重试。")
    return "sent"
  }

  private startDelivery(request: Readonly<UserInputRequest>, route: RemoteUserInputRoute, offline: boolean, manual = false) {
    const existing = this.deliveries.get(request.requestId)
    if (existing) return existing
    const previous = this.sessions.get(request.requestId)
    if (previous && !(manual && previous.retryText)) return Promise.resolve()
    const delivery = this.deliver(request, route, offline, manual, previous).finally(() => this.deliveries.delete(request.requestId))
    this.deliveries.set(request.requestId, delivery)
    return delivery
  }

  private async deliver(request: Readonly<UserInputRequest>, route: RemoteUserInputRoute, offline: boolean,
    manual: boolean, previous?: RemoteUserInputSession) {
    const session: RemoteUserInputSession = previous ?? {
      request,
      route,
      code: this.uniqueCode(),
      questionIndex: 0,
      answers: {}
    }
    if (!previous) {
      this.reserveCode(session)
      this.sessions.set(request.requestId, session)
      this.codes.set(session.code, session)
    }

    // Send one actionable question. Retain its text for an explicit switch or a failed card.
    let carded = false
    try {
      // Group card callbacks carry the Bot principal, not the clicking member. The
      // authenticated /回答 route carries the sender needed for a personal sign-off.
      if (!previous && !offline && (request.kind !== "bot_result_confirmation" || route.kind !== "group"))
        carded = await this.publishCard(session)
    } catch (error) {
      this.dependencies.warn("Remote user-input card could not be published.", error)
    }

    // Losing the send acknowledgement can leave a live card. Keep its original
    // code and answer route while the host revalidates this exact wait.
    const suspended = route.isQuestionSuspended?.(request.requestId) && this.isStillPending(session)
    if (route.isCurrent && !route.isCurrent() && !suspended) {
      if (carded) this.resolveCardFor(session, this.isStillPending(session) ? "原连接已变化" : session.pendingCardOutcome ?? "已在桌面处理")
      this.removeSession(request.requestId)
      if (this.isStillPending(session)) route.onQuestionUndeliverable?.(request.requestId)
      return
    }
    // The answer can arrive before the send acknowledgement, while the gateway is resolving a mention.
    // In that case questionIndex is already past the last question and no fallback should be sent.
    if (session.pendingCardOutcome || !this.isStillPending(session)) {
      if (carded) this.resolveCardFor(session, session.pendingCardOutcome ?? "已在桌面处理")
      this.removeSession(request.requestId)
      return
    }
    const notice = buildImProactiveReplies({
      deliveryId: `user-input-request:${request.requestId}:0`,
      conversationKey: route.conversationKey,
      text: renderQuestion(session)
    })

    // A missing acknowledgement can still leave a live card. Keep the same
    // manual short-code fallback without claiming delivery or sending another @.
    if (carded || ((suspended || route.addressed) && this.dependencies.cards.interactions.findByRequestRef(request.requestId))) {
      session.deliveryUnknown = !carded
      if (carded) route.onQuestionDelivered?.(request.requestId)
      // The card carries the question in full, so no notice follows it. The
      // pending check still runs: publishing now happens before it, so a
      // request answered while the card was in flight has to have its card
      // taken back rather than left on screen looking live.
      const pending = this.dependencies.getPendingForThread(request.threadId)
      if (!pending || pending.requestId !== request.requestId) {
        this.resolveCardFor(session, "已在桌面处理")
        this.removeSession(request.requestId)
        return
      }
      // Kept for /文字模式: the reader may find the card cut short by the
      // client and ask for this instead.
      session.withheldNotice = notice
      // Or they already have: the switch can land while this card is in
      // flight, and the resend that came with it could not see a question not
      // yet recorded. Hand it over now. Through the resend rather than the
      // text path below, because a failure there ends the session — and here
      // the card is live and still answers the question.
      if (this.switchedToText(route.conversationKey)) {
        await this.resendPendingAsText(route.conversationKey)
      }
      return
    }

    try {
      if (route.sendQuestionText) {
        const delivered = this.isStillPending(session) && await route.sendQuestionText(
          `user-input-request:${request.requestId}:0`, renderQuestion(session), ...(route.addressed ? [route.addressed.refs] : []))
        if (delivered) {
          session.retryText = false
          route.onQuestionDelivered?.(request.requestId)
        } else if (manual && this.isStillPending(session)) {
          session.retryText = true
        } else {
          this.removeSession(request.requestId)
          if (this.isStillPending(session)) route.onQuestionUndeliverable?.(request.requestId)
        }
        return
      }
      const outbox = await this.dependencies.events.enqueueProactiveReplies(notice)
      const pending = this.dependencies.getPendingForThread(request.threadId)
      if (!pending || pending.requestId !== request.requestId) {
        this.removeSession(request.requestId)
        await Promise.all(
          outbox.map((record) =>
            this.dependencies.events.markOutboxFailed(
              record.outboxId,
              "USER_INPUT_ALREADY_RESOLVED"
            )
          )
        )
        return
      }
      route.onQuestionDelivered?.(request.requestId)
      this.drainReplies()
    } catch (error) {
      if (manual && this.isStillPending(session)) session.retryText = true
      else this.removeSession(request.requestId)
      if (this.isStillPending(session)) route.onQuestionUndeliverable?.(request.requestId)
      throw error
    }
  }

  /** feedbackKey must be unique within one card; the index supplies that. */
  private static questionKey(index: number): string {
    return `q${index}`
  }

  private cardQuestions(session: RemoteUserInputSession): QuestionCardQuestion[] {
    return session.request.questions.map((question, index) => ({
      key: ImRemoteUserInputService.questionKey(index),
      header: question.header,
      question: question.question,
      allowMultiple: question.allowMultiple,
      options: question.options,
      answered: index < session.questionIndex
    }))
  }

  /** True only when the platform accepted the card; see the caller. */
  private async publishCard(session: RemoteUserInputSession): Promise<boolean> {
    const interaction = await this.dependencies.cards.publish({
      kind: "user_input",
      botEventId: session.route.botEventId,
      ...(session.route.addressed
        ? { mentionMemberRefs: session.route.addressed.refs, requireMentions: true }
        : session.route.kind === "group" && session.route.botEventId && !session.request.kind && isMemberRef(session.route.senderId)
          ? { mentionMemberRefs: [session.route.senderId] } : {}),
      botBindingRef: session.route.botBindingRef,
      threadId: session.route.threadId,
      principalId: session.route.principalId,
      conversationKey: session.route.conversationKey,
      // Addressed by request rather than by code: the short code rotates as the
      // reader answers question by question, so it cannot identify the card.
      requestRef: session.request.requestId,
      ...(session.route.durableBindingId ? {
        onRegistered: (tag: string) => botInteractionRoutes.workInputs?.reserveReference(session.request.requestId, { cardTag: tag })
      } : {}),
      targetLabel: session.route.prefix.replace(/[\u3010\u3011]/gu, "").trim(),
      build: (tag, mentions) => {
        if (mentions?.length) {
          try {
            const names = session.route.addressed?.names ?? [session.route.senderName?.()]
            session.mentionLabel = names.map(name => name?.replace(/[\p{Cc}\p{Cf}]/gu, "").trim())
              .filter(Boolean).map(name => "@" + name).join(" ")
          } catch {
            // A cold or unavailable directory must not suppress the original sender's native @.
          }
        }
        return buildQuestionCard({
          mentionLabel: session.mentionLabel,
          allowSkip: canSkipBlankQuestions(session.request),
          group: session.route.kind === "group",
          targetLabel: session.route.prefix.replace(/[\u3010\u3011]/gu, "").trim(),
          questions: this.cardQuestions(session),
          tag
        })
      }
    })
    return interaction !== null
  }

  private resolveRoute(threadId: string): RemoteUserInputRoute | null {
    if (botInteractionRoutes.has(threadId)) {
      return botInteractionRoutes.forQuestion(threadId)
    }
    const thread = this.dependencies.getThread(threadId)
    if (!thread) return null
    const parsed = parseStandardThreadMetadata(thread.metadata)
    if (parsed.metadata.botSpaceId || !parsed.workspacePath || !canonicalDirectory(parsed.workspacePath)) return null
    const registered = this.dependencies.interactionRoutes.get(threadId)
    if (registered) {
      const event = this.dependencies.events.getEvent(registered.eventId)
      const conversation = this.dependencies.conversations.getConversation(
        registered.conversationKey
      )
      const target = this.dependencies.conversations
        .listTargets(registered.conversationKey)
        .find(
          (candidate) =>
            candidate.state === "active" &&
            candidate.snapshot.targetId === registered.targetSnapshot.targetId &&
            candidate.snapshot.threadId === threadId
        )
      if (
        event &&
        (event.state === "executing" || event.state === "waiting_desktop") &&
        event.principalId === registered.principalId &&
        event.conversationKey === registered.conversationKey &&
        event.targetSnapshot?.targetId === registered.targetSnapshot.targetId &&
        conversation?.state === "active" &&
        conversation.principalId === registered.principalId &&
        target &&
        this.registeredTargetGrantIsActive(
          registered.targetSnapshot,
          registered.principalId,
          registered.conversationKey
        )
      ) {
        return {
          principalId: registered.principalId,
          conversationKey: registered.conversationKey,
          threadId,
          prefix: imTargetReplyPrefix(registered.targetSnapshot, {
            threadTitle: thread.title
          })
        }
      }
    }

    const threadGrant = this.dependencies.access.getThreadGrant(threadId)
    if (threadGrant?.state === "active") {
      const conversation = this.dependencies.conversations.getConversation(
        threadGrant.conversationKey
      )
      if (
        conversation?.state === "active" &&
        conversation.principalId === threadGrant.principalId
      ) {
        return {
          principalId: threadGrant.principalId,
          conversationKey: threadGrant.conversationKey,
          threadId,
          prefix: imThreadReplyPrefix(thread.title?.trim() || threadGrant.titleSnapshot)
        }
      }
    }

    for (const conversation of this.dependencies.conversations.listConversations()) {
      if (conversation.state !== "active") continue
      const target = this.dependencies.conversations
        .listTargets(conversation.conversationKey)
        .find(
          (candidate) => candidate.state === "active" && candidate.snapshot.threadId === threadId
        )
      if (!target) continue
      if (target.snapshot.kind === "feature") {
        if (!target.snapshot.grantId || !target.snapshot.grantVersion) continue
        const grant = this.dependencies.grants.getFeatureGrantById(target.snapshot.grantId)
        if (
          !grant ||
          grant.state !== "active" ||
          grant.grantVersion !== target.snapshot.grantVersion ||
          grant.principalId !== conversation.principalId
        ) {
          continue
        }
        return {
          principalId: conversation.principalId,
          conversationKey: conversation.conversationKey,
          threadId,
          prefix: imFeatureReplyPrefix({
            projectName: grant.projectNameSnapshot,
            projectId: grant.projectId,
            featureTitle: grant.featureTitleSnapshot,
            featureSlug: grant.featureSlug,
            threadTitle: thread.title
          })
        }
      }
      if (target.snapshot.kind === "inbox") {
        return {
          principalId: conversation.principalId,
          conversationKey: conversation.conversationKey,
          threadId,
          prefix: imInboxReplyPrefix()
        }
      }
    }
    return null
  }

  private registeredTargetGrantIsActive(
    target: ImTargetSnapshot,
    principalId: string,
    conversationKey: string
  ): boolean {
    if (target.kind === "inbox") return true
    if (target.kind === "thread") {
      const grant = this.dependencies.access.getThreadGrant(target.threadId)
      return Boolean(
        grant &&
        grant.state === "active" &&
        grant.grantId === target.grantId &&
        grant.grantVersion === target.grantVersion &&
        grant.principalId === principalId &&
        grant.conversationKey === conversationKey
      )
    }
    if (!target.grantId || !target.grantVersion) return false
    const grant = this.dependencies.grants.getFeatureGrantById(target.grantId)
    return Boolean(
      grant &&
      grant.state === "active" &&
      grant.grantVersion === target.grantVersion &&
      grant.principalId === principalId
    )
  }

  private uniqueCode(excludedCode?: string): string {
    this.pruneResolvedSessions()
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const code = this.dependencies.createCode().trim().toUpperCase()
      if (/^[A-F0-9]{6}$/u.test(code) && code !== excludedCode && !this.codes.has(code) && !botInteractionRoutes.workInputs?.hasCode(code)) {
        return code
      }
    }
    throw new Error("unable to allocate a unique remote user-input code")
  }

  /**
   * Drops sessions whose question is no longer pending, so no code outlives
   * the request it answers.
   *
   * There is deliberately no clock here. The run waiting on this question is
   * not cancelled by elapsed time either (see remote-runner onWaitStart), so a
   * code that expired on its own would leave that run waiting with no way to
   * answer it — the one outcome worse than waiting.
   */
  private pruneResolvedSessions(): void {
    for (const [requestId, session] of this.sessions) {
      const pending = this.dependencies.getPendingForThread(session.request.threadId)
      if (!pending || pending.requestId !== session.request.requestId) {
        this.removeSession(requestId)
      }
    }
  }

  /**
   * The desktop answered, or the run was cancelled. The form in Zhaohu is still
   * showing a live submit button, so it has to be closed here too — otherwise
   * the next person to scroll back submits into a request that ended long ago.
   */
  private removeSession(requestId: string): void {
    const session = this.sessions.get(requestId)
    if (!session) return
    this.sessions.delete(requestId)
    if (this.codes.get(session.code) === session) this.codes.delete(session.code)
    this.resolveCardFor(session, session.pendingCardOutcome ?? "已在桌面处理")
  }

  private drainReplies(): void {
    const drainer = this.replyDrainer
    if (!drainer) return
    void drainer.sendPending().catch((error) => {
      this.dependencies.warn("Remote user-input notification remains queued.", error)
    })
  }
}

export const imRemoteUserInputService = new ImRemoteUserInputService()
