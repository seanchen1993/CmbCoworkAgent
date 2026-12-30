import type { BotBoardWorkItem } from "../../../../shared/bots/work"

export function boardWork(patch: Partial<BotBoardWorkItem> = {}): BotBoardWorkItem {
  return {
    id: "work-1", botId: "bot-1", threadId: "thread-1", parentThreadId: "parent-1",
    title: "核对项目进度", goal: "整理项目进度和待处理事项", audienceKey: "desktop",
    state: "active", version: 1, createdAt: 1000, updatedAt: 1000, threadInitialized: true,
    pendingPeers: 0, backgroundBusy: false, executionState: null, taskKey: "TASK-1",
    spaceId: null, projectId: null, boardStatus: "in_progress", boardEpoch: 1, taskOriginKind: "chat",
    completionPolicy: "chat_continuous", completionRule: null, lastCheck: null,
    allowedSkillNames: null, featureSlug: null, allowGroupInput: false, syncToGroup: true,
    allowAutonomousFollowup: false, followupEpoch: 0, dueAt: null,
    reviewInfo: null, blockedInfo: null, closedAt: null,
    ...patch
  }
}
