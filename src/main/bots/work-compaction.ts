import { randomUUID } from "node:crypto"
import { botWorkFollowsGlobalModel } from "../../shared/bots/model-policy"
import { canCompactBotWork } from "../../shared/bots/work"
import { claimLocalThreadRunLease, releaseLocalThreadRunLease } from "../agent/thread-run-lease"
import { getStoredBotContextBudget } from "../storage"
import type { ThreadIncarnationRow } from "../services/thread-incarnation"
import { providerInputProjection, type ProviderInputProjection } from "./provider-input-projection"
import { verifiedWorkResultThread } from "./work-result-thread"

interface WorkCompactionScope {
  modelId: string | undefined
  contextBudgetTokens: number
  inputs: ProviderInputProjection
  assertCurrent: () => void
}

/** Hold the same lease as the Bot scheduler, without dispatching a task or publishing a reply. */
export async function withWorkCompaction<T>(
  threadId: string,
  workId: string,
  row: ThreadIncarnationRow,
  run: (scope: WorkCompactionScope) => Promise<T>
): Promise<T> {
  const { getLocalBotHost } = await import("./local-service")
  const host = getLocalBotHost()
  const busy = "请先处理任务待办、审批、后台执行和协作结果，再压缩上下文。"
  const runId = `manual-compaction:${randomUUID()}`
  const claim = claimLocalThreadRunLease({ threadId, owner: "bot", runId })
  if (!claim.acquired) throw new Error(busy)
  try {
    await host.assertConversationLinkIdle(threadId)
    const resolve = () => {
      const work = host.conversationLinks.forThread(threadId)
      if (!work || work.id !== workId || work.threadId !== threadId || !canCompactBotWork(work))
        throw new Error("请确认独立任务仍由你控制，且已完成控制权切换。")
      const bot = host.getBot(work.botId)
      if (bot.archived || bot.deleting || bot.threadId === threadId)
        throw new Error("当前 Bot 任务不可用。")
      const { metadata, incarnation } = verifiedWorkResultThread(work)
      host.conversationLinks.assertIdle(bot.id, work.id, busy)

      // Match the execution policy for native work and conversations linked to a work.
      const modelId = work.conversation
        ? botWorkFollowsGlobalModel(metadata) || typeof metadata.model !== "string"
          ? undefined
          : metadata.model
        : (bot.modelRef ?? undefined)
      return { botId: bot.id, modelId, incarnation }
    }
    const { botId, modelId, incarnation } = resolve()
    return await run({
      modelId,
      contextBudgetTokens: getStoredBotContextBudget(),
      inputs: providerInputProjection(threadId, row, { botId, workId }, (ids) =>
        host.inputProjections(botId, threadId, ids, [workId])
      ),
      assertCurrent() {
        const current = resolve()
        if (
          current.botId !== botId ||
          current.modelId !== modelId ||
          current.incarnation !== incarnation
        )
          throw new Error("任务会话或模型配置已变化，请重新压缩。")
      }
    })
  } finally {
    releaseLocalThreadRunLease(threadId, "bot", runId)
  }
}
