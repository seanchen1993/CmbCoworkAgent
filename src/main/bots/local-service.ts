import { deliveredHistoryInputs } from "./provider-input-projection"
import { pendingBotSnapshotPaths } from "./file-job-recovery"
import { sweepBotImageInputs } from "./image-import"
import { revokeQaHistory } from "../desktop-reader/history"
import { managedRunScheduler } from "../harness-board/managed-run-scheduler"
import { getDb, getFeatureThreadSummaries, getThreadCore, getThreadMessagesByIds, getThreadMessagesAfterAnyId } from "../db"
import { pendingNotificationScheduler } from "../agent/pending-notification-scheduler"
import { createBotNotificationDispatcher } from "./notification-dispatch"
import { BotError } from "../../shared/bots/contracts"
import { join } from "node:path"
import { existsSync, realpathSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { openNativeSqliteDatabase, NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "./store"
import { attachmentDisplayText, displayControls } from "../../shared/user-attachment-display"
import { BotTelemetryReporter } from "./telemetry-reporter"
import { buildEventContext, getEventReporter } from "../services/event-reporter"
import { LocalBotHost } from "./host"
import { verifyWorkConversationThread } from "./conversation-link-authority"
import { createLocalBotRunPort, prepareBotThread } from "./runtime-adapter"
import { projectResourceWorkspace } from "./project-resource"
import { announceBotResultMessage, persistScheduledBotResultMessage, restoreCombinedResultLinks } from "./work-result-publication"
import { verifiedWorkResultThread } from "./work-result-thread"
import { BotMemoryService } from "./memory"
import { computeNextRunAt } from "../storage"
import { computeNextTaskWakeupAt } from "../../shared/gmt8-time"
import { notifyAlways, notifyIfBackground } from "../services/notify"
import { emitAppAttention } from "../app-attention-events"
import { botImReplyText } from "../services/im/bot-reply-text"
import { confirmWorkOriginals, openBoardHandoff } from "./feature-window"
import { WORK_IM_MILESTONES } from "./work-im-sync"
import { BotBrowserService } from "./browser"
import { botDirectory } from "./paths"
import { createBotMemoryMaintainer } from "./memory-summary-adapter"
import { isBotMemoryEnabled } from "./memory-policy"
import type { BotMemoryMaintainer } from "./memory-maintainer"
import { splitBotInlineReasoning } from "../../shared/bots/inline-reasoning"
import { setWorkConversationLookup } from "./conversation-link-authority"
import { botHistoryDeliveryScope, botHistoryInputProjection, deleteBotThreadHistory, deliveryScopeAtOrdinal,
  setBotHistoryInputSource } from "./history-input-projection"
import { parseBotFileDelivery, parseBotHistoryFileDelivery } from "../../shared/bots/file-delivery"
import { getLocalThreadRunLease } from "../agent/thread-run-lease"
import { bindWorkUserInputResponse, getPendingUserInputForThread, submitUserInputResponse, subscribeDesktopUserInputChanges } from "../services/user-input"
import { botWorkApprovals } from "./work-approvals"
import { readForkInputProjections } from "./fork-input-projection"
import { onHarnessStageChanged } from "../services/harness-stage-attribution"
import { onHarnessFeatureCatalogChange } from "../harness-board/feature-catalog-lifecycle"
import { botFeatureDecisionRoutes } from "../services/im/bot-interaction-route"

let host: LocalBotHost | undefined
let telemetry: BotTelemetryReporter | undefined
let database: NativeSqliteAdapter | undefined
let memory: BotMemoryService | undefined
let browser: BotBrowserService | undefined
let summaries: BotMemoryMaintainer | undefined
let shutdown: Promise<void> | undefined
let stopFollowingCatalog: (() => void) | undefined
let stopFeatureStageObserver: (() => void) | undefined
let catalogRefresh = Promise.resolve()
const nextFeatureCheck = new Map<string, number>()

/** Opening several conversations should not launch duplicate plugin inspections. The board's
 * own successful inspections and project deletes still reach the host immediately. */
export function refreshBotFeatureProjects(projectIds: readonly string[], bindingIds: readonly string[] = []): Promise<void> {
  if (shutdown || (!projectIds.length && !bindingIds.length)) return Promise.resolve()
  const now = Date.now()
  for (const [id, until] of nextFeatureCheck) if (until <= now) nextFeatureCheck.delete(id)
  const due = [...new Set(projectIds)].filter((id) => !nextFeatureCheck.has(id))
  if (due.length || bindingIds.length) {
    for (const id of due) nextFeatureCheck.set(id, Infinity)
    catalogRefresh = catalogRefresh.then(async () => {
      try {
        if (!shutdown)
          await (await import("../harness-board/service")).refreshFollowedHarnessProjects(due, bindingIds)
      } catch (error) {
        console.warn("[BotFeatures] Could not refresh followed projects", error)
      } finally {
        for (const id of due) nextFeatureCheck.set(id, Date.now() + 60_000)
      }
    })
  }
  return catalogRefresh
}

/** Read-only group file access does not depend on a member's execution thread. */
export function getBotGroupFileWorkspace(groupId: string): string {
  getLocalBotHost().getGroup(groupId)
  return botDirectory(join(getCmbCoworkAgentDataRoot(), "bots"), "workspaces", `group-${groupId}`)
}

export function getBotBrowserService(): BotBrowserService {
  if (!browser) getLocalBotHost()
  return browser!
}

function createBotBrowserService(store: BotStore): BotBrowserService {
  return new BotBrowserService(
    async () => {
      const { startElectronBotBrowser } = await import("./electron-browser-engine")
      return startElectronBotBrowser(join(getCmbCoworkAgentDataRoot(), "bots", "browser-profile"))
    },
    (scope) => {
      if (scope.startsWith("project-")) {
        const [threadId, botId] = scope.slice(8).split("--")
        const current = projectResourceWorkspace(getLocalBotHost(), botId, threadId)
        return current.validateLive().then(() => current.workspace)
      }
      if (scope.startsWith("work-")) {
        const [workId, botId] = scope.slice(5).split("--")
        const work = getLocalBotHost().getWork(botId, workId),
          row = getThreadCore(work.threadId)
        if (work.conversation) {
          if (!row || work.conversation.state !== "bound")
            throw new BotError("CONFLICT", "原任务会话关联不可用")
          const metadata = JSON.parse(row.metadata || "{}")
          verifyWorkConversationThread(work, row, metadata)
          if (!work.spaceId) return metadata.workspacePath
          if (metadata.workspacePath !== work.workspace?.path)
            throw new BotError("CONFLICT", "任务工作目录已变化")
        }
        if (work.workspace) {
          const { path } = work.workspace
          return work.spaceId
            ? getLocalBotHost().assertProjectWorkspace(botId, work.parentThreadId, path).then(() => path)
            : path
        }
        if (work.spaceId) throw new BotError("CONFLICT", "项目任务工作目录不可用")
        if (work.source) {
          getLocalBotHost().browserScope(scope)
          return botDirectory(
            join(getCmbCoworkAgentDataRoot(), "bots"),
            "workspaces",
            `mock-${work.source.bindingId}`
          )
        }
      }
      if (scope.startsWith("im-")) {
        getLocalBotHost().browserScope(scope)
        return botDirectory(
          join(getCmbCoworkAgentDataRoot(), "bots"),
          "workspaces",
          `mock-${scope.slice(3).split("--")[0]}`
        )
      }
      return botDirectory(
        join(getCmbCoworkAgentDataRoot(), "bots"),
        "workspaces",
        scope.startsWith("group-")
          ? scope.split("--")[0]
          : scope.startsWith("work-")
            ? scope.split("--")[1]
            : scope
      )
    },
    (viewer, scope) => getLocalBotHost().hasPersonalBrowserScope(viewer, scope),
    undefined, undefined,
    { get: scope => store.getWorkBrowserTabs(scope), set: (scope, tabs) => store.setWorkBrowserTabs(scope, tabs) }
  )
}

export function getBotMemoryService(): BotMemoryService {
  return (memory ??= new BotMemoryService(join(getCmbCoworkAgentDataRoot(), "bots"), (botId) => {
    if (!shutdown) host?.memoryChanged(botId)
  }))
}

export function initializeBotNotificationDispatch(): void {
  const dispatch = createBotNotificationDispatcher(getThreadCore, getLocalBotHost)
  pendingNotificationScheduler.setManagedDispatcher((notice) =>
    shutdown ? Promise.resolve(true) : dispatch(notice)
  )
}

export function currentLocalBotHost(): LocalBotHost | undefined {
  return shutdown ? undefined : host
}

export function getLocalBotHost(): LocalBotHost {
  if (shutdown) throw new BotError("STOPPING", "应用正在退出，请稍后重试")
  if (host) return host
  database = openNativeSqliteDatabase(
    join(getCmbCoworkAgentDataRoot(), "bots", "control.sqlite"),
    "Bots"
  ).database
  try {
    summaries ??= createBotMemoryMaintainer(
      getBotMemoryService(),
      (id, version) => {
        if (shutdown || !host) return false
        try {
          // A settings change also invalidates an already queued/in-flight summary.
          const bot = host.getBot(id)
          return (
            !bot.archived &&
            isBotMemoryEnabled(bot) &&
            (version === undefined || bot.version === version)
          )
        } catch {
          return false
        }
      }
    )
    const store = new BotStore(
        database,
        Date.now,
        (threadId, ids, layoutOnly) => {
          const messages = new Map<string, string>()
          for (const message of getThreadMessagesByIds(threadId, ids)) {
            if (message.role !== "user") continue
            const text = layoutOnly ? attachmentDisplayText(message.content) : message.content
            if (typeof text === "string") messages.set(message.id, text)
          }
          return messages
        },
        (threadId, messageId, desktopWork) => {
          const message = getThreadMessagesByIds(threadId, [messageId])[0]
          if (
            !message ||
            (message.role !== "user" && message.role !== "assistant") ||
            !Number.isSafeInteger(message.ordinal)
          )
            return null
          const text =
            typeof message.content === "string"
              ? message.content
              : message.content
                  .filter((block) => block.type === "text")
                  .map((block) => block.text ?? "")
                  .join("\n")
          let body = message.role === "assistant" ? splitBotInlineReasoning(text).body : text
          if (message.role === "user") {
            const row = getThreadCore(threadId)
            const input = row && botHistoryInputProjection(threadId, row)
            const admitted = deliveredHistoryInputs(threadId, [messageId], ids => input?.(ids, "reply") ?? new Map()).get(messageId)
            if (admitted === null) return null
            if (admitted !== undefined) body = admitted
          }
          let preview: string | undefined
          // Quote published bytes, not the mutable working path or model-supplied arguments.
          // Receipts belong to this exact assistant batch; never follow reused ids into a later turn.
          if (message.role === "assistant" && message.tool_calls?.some(call => call.name === "bot_deliver_files")) {
            const authority = desktopWork ? botHistoryDeliveryScope(threadId, () => getThreadCore(threadId)) : undefined
            let workspace = authority?.legacyWorkspace
            if (workspace) {
              try { workspace = realpathSync(workspace) } catch { /* Missing old workspace cannot resolve an alias. */ }
            }
            const scope = authority ? deliveryScopeAtOrdinal(authority, message.ordinal, workspace) : undefined
            const calls = new Set(message.tool_calls.filter(call => call.name === "bot_deliver_files").map(call => call.id))
            const references: string[] = []
            const names: string[] = []
            let remaining = 7_000
            let omitted = 0
            const results = getThreadMessagesAfterAnyId(threadId, [messageId], message.tool_calls.length)
            for (const result of results) {
              if (result.role !== "tool") break
              const callId = result.tool_call_id
              if (result.is_error || result.name !== "bot_deliver_files" || !callId || !calls.delete(callId)) continue
              if (desktopWork && results.filter(entry => entry.role === "tool" && entry.tool_call_id === callId).length !== 1)
                continue
              const files = desktopWork ? parseBotHistoryFileDelivery(result.content, scope) : parseBotFileDelivery(result.content)
              for (const [fileIndex, file] of (files ?? []).entries()) {
                const exactSource = desktopWork === true && file.attachmentPath
                  ? { source: { threadId, assistantMessageId: message.id, callId, fileIndex } } : {}
                const reference = JSON.stringify({ name: file.name.slice(0, 200), path: file.attachmentPath ?? file.filePath,
                  size: file.size, ...(desktopWork === true ? { filePath: file.filePath,
                    ...(file.attachmentPath ? { attachmentPath: file.attachmentPath } : {}), ...exactSource } : {}) })
                if (reference.length + 1 > remaining) { omitted++; continue }
                references.push(reference)
                names.push(file.name.slice(0, 200))
                remaining -= reference.length + 1
              }
            }
            if (references.length) {
              preview = ("📎 " + names.join("、") + (omitted ? `（另${omitted}份）` : "")).slice(0, 2_000)
              const files = "已发送附件（引用资料）：\n" + references.join("\n") +
                (omitted ? `\n另有${omitted}份附件超出引用预览，请从原消息查看。` : "")
              body = files + (body ? "\n\n" + body.slice(0, 8_000 - files.length - 2) : "")
            }
          }
          return {
            id: message.id,
            ordinal: message.ordinal!,
            role: message.role,
            text: body,
            ...(message.role === "user" && attachmentDisplayText(message.content) !== undefined ? { attachmentLayoutVersion: 2 as const,
              controls: body === text ? displayControls(message.content) : undefined } : {}),
            ...(preview ? { preview } : {})
          }
        },
        (request, messageId) => {
          const message = getThreadMessagesByIds(request.threadId, [messageId])[0]
          if (
            message?.role !== "tool" ||
            message.name !== "request_user_input" ||
            typeof message.content !== "string"
          )
            return undefined
          try {
            if (JSON.parse(message.content).requestId === request.requestId)
              return { content: message.content, is_error: message.is_error }
          } catch {
            /* A malformed receipt cannot supply an answer. */
          }
          return undefined
        },
        (threadId, ids) =>
          getThreadMessagesByIds(threadId, ids).flatMap((message) => {
            if (
              (message.role !== "user" && message.role !== "assistant") ||
              !Number.isSafeInteger(message.ordinal)
            )
              return []
            const text =
              typeof message.content === "string"
                ? message.content
                : message.content
                    .filter((b) => b.type === "text")
                    .map((b) => b.text ?? "")
                    .join("\n")
            return [
              {
                id: message.id,
                ordinal: message.ordinal!,
                role: message.role,
                text: message.role === "assistant" ? splitBotInlineReasoning(text).body : text
              }
            ]
          }),
        (botId, threadId, ids, work) => {
          const row = getThreadCore(threadId)
          if (!row) return []
          let metadata: Record<string, unknown>
          try {
            const value: unknown = JSON.parse(row.metadata || "{}")
            if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error()
            metadata = value as Record<string, unknown>
          } catch {
            throw new BotError("CONFLICT", "原消息会话元数据无效")
          }
          const spaceId = work?.spaceId ?? (threadId.startsWith("bot-space-")
            ? store.projectConfigForThread(threadId, botId)?.spaceId : undefined)
          if (work?.conversation) verifyWorkConversationThread(work, row, metadata)
          else if (
            metadata.botHostId !== "local" ||
            metadata.botId !== botId ||
            metadata.botGroupId != null ||
            (metadata.botWorkId ?? undefined) !== work?.id ||
            (metadata.botSpaceId ?? null) !== (spaceId ?? null)
          )
            throw new BotError("CONFLICT", "原消息会话归属已改变")
          // Identity only: file-only messages are eligible; no transcript text is
          // copied into the control database or returned by the reaction protocol.
          return getThreadMessagesByIds(threadId, ids).flatMap((message) =>
            (message.role === "user" || message.role === "assistant") &&
            Number.isSafeInteger(message.ordinal) &&
            message.ordinal! >= 0
              ? [{ id: message.id, ordinal: message.ordinal!, role: message.role }]
              : []
          )
        },
        buildEventContext
      )
    store.restoreCombinedPublications((parent, packet) => {
      try {
        const row = getThreadCore(parent)
        const metadata = row && JSON.parse(row.metadata || "{}")
        if (!metadata || metadata.botId !== packet.botId || metadata.botHostId !== "local") return false
        for (const source of packet.sources ?? []) {
          const owner = store.getWork(packet.botId, source.workId)
          if (owner.parentThreadId !== parent || owner.threadId !== source.workThreadId ||
              verifiedWorkResultThread(owner).incarnation !== source.incarnation) return false
        }
        return restoreCombinedResultLinks(parent, packet)
      } catch {
        // A removed or changed thread must not prevent the remaining Bots from starting.
        return false
      }
    })
    store.setQaCleanup(key => revokeQaHistory(getDb(), key))
    // A single expiry may release hundreds of drafts. Coalesce a burst and
    // serialize later sweeps so one deletion cannot race another's file checks.
    let reclaiming = Promise.resolve()
    let scheduled = false
    const reclaimImageInputs = () => {
      if (!scheduled) {
        scheduled = true
        reclaiming = reclaiming.then(() => {
          scheduled = false
          return sweepBotImageInputs(root => [...store.managedImageSnapshotPaths(root), ...pendingBotSnapshotPaths()])
        }).catch(error => console.warn("[Bots] Image selection cleanup failed", error?.code))
      }
      return reclaiming
    }
    store.releaseInactiveBotDrafts()
    void reclaimImageInputs()
    browser = createBotBrowserService(store)
    host = new LocalBotHost(
      store,
      {
        ...createLocalBotRunPort(
          getBotMemoryService(),
          getLocalBotHost,
          browser,
          summaries
        ),
        ...botWorkApprovals,
        confirmWorkOriginals,
        reclaimImageInputs,
        refreshProjectFeatures: async id => {
          await (await import("../harness-board/service")).refreshFollowedHarnessProjects([id])
        },
        reportProjectBindingChange: async id => {
          await (await import("../services/harness-status-reporter")).reportProjectSnapshotNow(id)
        },
        boardProjects: async ids => {
          const { readBotBoardProjectsInWorker } = await import("../harness-board/catalog-client")
          return readBotBoardProjectsInWorker(ids)
        },
        prepareProjectMainThread: (bot, config, workspace) => {
          prepareBotThread(bot, { threadId: config.mainThreadId!, origin: { kind: "user" } },
            undefined, undefined, false, { spaceId: config.spaceId, workspacePath: workspace.path })
        },
        validateSkillSelection: async (selection, bot) => {
          const { validateExplicitSkillReference } = await import("../agent/standard-thread-turn")
          const { withBotTemplate } = await import("./template-scope")
          const error = await withBotTemplate(bot, () => validateExplicitSkillReference(selection, undefined, bot.allowedSkillNames ?? undefined, true))
          if (error) throw new BotError("CONFLICT", error)
        },
        subscribeWorkQuestionChanges: subscribeDesktopUserInputChanges,
        bindWorkUserInputResponse,
        scheduledFeatureOperationIds: () => managedRunScheduler.botOperationIds(),
        featureThreadIds: (projectId, slug) =>
          getFeatureThreadSummaries(projectId, slug).map((row) => row.thread_id),
        pendingThreadUserInput: (threadId) => getPendingUserInputForThread(threadId),
        pendingUserInput: (task) => {
          const lease = getLocalThreadRunLease(task.threadId)
          return lease?.owner === "bot" && lease.runId === task.id
            ? getPendingUserInputForThread(task.threadId)
            : null
        },
        answerUserInput: (response) => submitUserInputResponse(response, {
          notifyRenderer: true,
          desktopMainFrame: true,
          reason: "已在原交办对话处理此问题。"
        }),
        notifyBoardHandoff: event => {
          const { workId, eventId, status, threadId } = event
          const clean = (text: string) => botImReplyText(splitBotInlineReasoning(text).body)
            .split("\n")[0].replace(/[`*_#]/g, "").trim()
          const summary = clean(event.summary)
          const label = status === "in_review" ? "审核中" : WORK_IM_MILESTONES[status]
          emitAppAttention({ threadId, key: "board:" + eventId,
            kind: status === "blocked" ? "task-error" : status === "in_review" ? "interaction" : "task-complete" })
          notifyIfBackground(event.taskKey + " · " + clean(event.title).slice(0, 80),
            summary && !/^(?:\{|\[|<|bot_)/.test(summary) ? label + " · " + summary : label,
            () => openBoardHandoff(workId, eventId))
        },
        notifyTaskReminder: reminder => notifyAlways(reminder.title, reminder.message),
        scheduleObservationPublication: {
          persist: (bot, publication) => {
            if (bot.threadId !== publication.threadId) {
              const task = store.getTask(publication.taskId)
              const meta = JSON.parse(getThreadCore(publication.threadId)?.metadata || "{}")
              const project = store.projectConfigForThread(publication.threadId, bot.id)
              if (project && task.threadId === publication.threadId && task.botId === bot.id && !task.mockSource &&
                  !task.workId && meta.botId === bot.id && meta.botHostId === "local" && !meta.botWorkId &&
                  !meta.botMockBindingId && !meta.botGroupId && meta.botSpaceId === project.spaceId)
                return persistScheduledBotResultMessage(publication)
              if (task.mockSource?.transport !== "im" || task.mockSource.personal || task.workId ||
                  task.threadId !== publication.threadId || task.botId !== bot.id ||
                  meta.botId !== bot.id || meta.botHostId !== "local" || meta.botWorkId ||
                  meta.botMockBindingId !== task.mockSource.bindingId || meta.botMockGrantVersion !== task.mockSource.grantVersion ||
                  meta.botAudienceKey !== task.mockSource.audienceKey ||
                  meta.botMockConversationId !== task.mockSource.conversationId)
                throw new BotError("CONFLICT", "例行任务的原群聊身份已变化")
              return persistScheduledBotResultMessage(publication)
            }
            const thread = getThreadCore(bot.threadId)
            if (!thread) prepareBotThread(bot)
            else {
              const metadata = JSON.parse(thread.metadata || "{}")
              if (metadata?.botId !== bot.id || metadata.botHostId !== "local" ||
                  metadata.botWorkId != null || metadata.botGroupId != null || metadata.botMockBindingId != null)
                throw new BotError("CONFLICT", "工作观察的原对话身份已变化")
            }
            return persistScheduledBotResultMessage(publication)
          },
          announce: (publication) => announceBotResultMessage({
            threadId: publication.threadId, id: publication.id, content: publication.text,
            attention: publication.failed ? "task-error" : "task-complete",
            notificationTitle: publication.reminder ? "提醒" : "例行观察", notificationBody: publication.text.slice(0, 240),
            mirrorTranscript: false
          })
        }
      },
      Number.POSITIVE_INFINITY,
      console.error,
      (input, from) => input.taskWakeup ? computeNextTaskWakeupAt(input, from)
        : computeNextRunAt(
          input.frequency,
          from,
          input.runAtTime,
          input.weekday,
          input.runAt,
          input.intervalMinutes
        )
    )
    telemetry = new BotTelemetryReporter(host.telemetry, getEventReporter)
    telemetry.start()
    stopFollowingCatalog = onHarnessFeatureCatalogChange((id, slugs, change) => {
      host?.reconcileProjectFeatures(id, slugs, change === "deleted")
      // A successful board inspection also satisfies a subsequent Bot panel refresh.
      if (nextFeatureCheck.get(id) !== Infinity) nextFeatureCheck.set(id, Date.now() + 60_000)
    })
    botFeatureDecisionRoutes.clear()
    const featureHost = host
    void import("./feature-service").then(async ({ buildFeatureSnapshotSync, observeDecisions, refreshFeatureStage }) => {
      if (shutdown || host !== featureHost) return
      observeDecisions()
      featureHost.setFeatureBoardProjection((projectId, slug) => buildFeatureSnapshotSync(featureHost, projectId, slug))
      stopFeatureStageObserver = onHarnessStageChanged((projectId, slug) => {
        if (featureHost.hasLinkedFeatureWork(projectId, slug))
          void refreshFeatureStage(featureHost, projectId, slug, true).catch(console.warn)
      })
      for (const work of featureHost.listActiveFeatureWorks()) {
        if (shutdown) return
        await refreshFeatureStage(featureHost, work.projectId!, work.featureSlug!)
      }
      featureHost.featureBoardChanged()
    }).catch(console.warn)
    setWorkConversationLookup((threadId) => host?.conversationLinks.forThread(threadId) ?? null)
    setBotHistoryInputSource({
      nativeBotId(threadId, row) {
        const metadata = JSON.parse(row.metadata || "{}")
        if (metadata.botHostId !== "local" || metadata.botWorkId || metadata.botMockBindingId ||
            typeof metadata.botId !== "string") return
        const local = getLocalBotHost()
        if (typeof metadata.botGroupId === "string")
          return threadId === `group-${metadata.botGroupId}-${metadata.botId}` ?
            local.getGroupMember(metadata.botGroupId, metadata.botId).id : undefined
        const bot = local.getBot(metadata.botId)
        return bot.threadId === threadId ? bot.id : undefined
      },
      forkInputs: readForkInputProjections,
      rememberPreviewSizes: (file, sizes) => getLocalBotHost().rememberPreviewSizes(file, sizes),
      imageInputs: (bot, work, message, purpose) => getLocalBotHost().desktopMessagePreviewInputs(bot, message, work, purpose),
      legacyRequests: (...args) => host?.legacyHistoryRequests(...args) ?? [],
      origins: (threadId, incarnation, ids, row, purpose) =>
        host?.historicalMessageOrigins(threadId, incarnation, ids, true, row, purpose) ?? [],
      works: threadId => host?.desktopDeliveryWorks(threadId) ?? [],
      inputs: (botId, threadId, ids, workIds, purpose) => host?.inputProjections(botId, threadId, ids, workIds, purpose) ?? new Map()
    })
    return host
  } catch (error) {
    browser = undefined
    database.close()
    database = undefined
    throw error
  }
}

export function hasActiveBotRuns(): boolean {
  // Native window/quit callbacks can run again after Bot cleanup closed the store.
  return database ? (host?.hasActiveRuns() ?? false) : false
}

/** Post-commit native thread cleanup must never recover storage or start Bot execution. */
export function removeLocalBotMessageReactionsForThreads(threadIds: readonly string[]): void {
  const ids = [...new Set(threadIds)]
  if (!ids.length) return
  if (shutdown) throw new BotError("STOPPING", "Bot 存储正在退出，未清理消息反应")
  if (host && database) {
    host.removeMessageReactionsForThreads(ids)
    return
  }
  const path = join(getCmbCoworkAgentDataRoot(), "bots", "control.sqlite")
  if (!existsSync(path)) return
  // The normal opener performs recovery/migrations. Orphan cleanup only opens this existing DB.
  const cleanup = new NativeSqliteAdapter(new DatabaseSync(path, { timeout: 0 }))
  try {
    if (
      !cleanup.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='bot_message_reactions'"
      )[0]?.values.length
    )
      return
    cleanup.run("BEGIN IMMEDIATE")
    try {
      const archivedHistory = Boolean(cleanup.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='bot_thread_history_owners'"
      )[0]?.values.length)
      for (let offset = 0; offset < ids.length; offset += 100) {
        const batch = ids.slice(offset, offset + 100)
        if (archivedHistory) deleteBotThreadHistory(cleanup, batch)
        cleanup.run(
          `DELETE FROM bot_message_reactions WHERE scope_kind='thread' AND scope_id IN (${batch.map(() => "?").join(",")})`,
          batch
        )
      }
      cleanup.run("COMMIT")
    } catch (error) {
      try {
        cleanup.run("ROLLBACK")
      } catch {
        /* Preserve the cleanup failure. */
      }
      throw error
    }
    // No live host/observer exists; already-deleted thread rows cannot be queried as reactions.
    // Keep the control schema and its revision protocol owned by BotStore.
  } finally {
    cleanup.close({ checkpoint: false })
  }
}

export function stopLocalBotHost(): Promise<void> {
  if (shutdown) return shutdown
  stopFollowingCatalog?.()
  stopFeatureStageObserver?.()
  shutdown = Promise.resolve().then(async () => {
    const results: PromiseSettledResult<unknown>[] = []
    results.push(...(await Promise.allSettled([host?.stop()])))
    results.push(...(await Promise.allSettled([telemetry?.close()])))
    results.push(...(await Promise.allSettled([browser?.close(), summaries?.close()])))
    results.push(...(await Promise.allSettled([memory?.close()])))
    try {
      database?.close()
    } finally {
      database = undefined
      setWorkConversationLookup(undefined)
      setBotHistoryInputSource(undefined)
    }
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : []
    )
    if (errors.length) throw new AggregateError(errors, "Bot 退出清理未全部完成")
  })
  return shutdown
}
