import { BotError } from "../../shared/bots/contracts"
import {
  BOT_WORK_BOARD_STATUSES, type BotBoardPage, type BotBoardQuery, type BotBoardSidebar,
  type BotWorkFeatureSnapshot, type BotWorkActiveBoardStatus, type BotWorkBoardProjection, type BotWorkBoardStatus
} from "../../shared/bots/work"
import type { BotStore } from "./store"
import type { BotBoardProject } from "./work-board-lifecycle"

const activeStatuses = ["todo", "in_progress", "in_review", "blocked"] as const
const scopes = ["all", "running", "attention", "unassigned", "project", "archived_history"] as const
type RunningWork = { id: string; projectId: string | null }

function readCursor(cursor: string | undefined, context: readonly string[]): [number, number] | undefined {
  if (cursor === undefined) return
  try {
    if (typeof cursor !== "string" || cursor.length > 4096) throw new Error()
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString())
    if (!Array.isArray(value) || value.length !== context.length + 2 ||
        context.some((part, index) => value[index] !== part)) throw new Error()
    const [time, ordinal] = value.slice(-2)
    if (!Number.isSafeInteger(time) || time < 0 || !Number.isSafeInteger(ordinal) || ordinal < 1) throw new Error()
    return [time, ordinal]
  } catch {
    throw new BotError("INVALID_INPUT", "看板分页游标无效")
  }
}

function terminal(status: BotWorkBoardStatus): status is "done" | "cancelled" {
  return status === "done" || status === "cancelled"
}

function projectPrefixes(projects: readonly BotBoardProject[]) {
  return new Map(projects.map(({ projectId, projectCode }) => [
    projectId, projectCode?.replace(/[^a-z0-9]/gi, "").toUpperCase().slice(0, 8) || "PROJ"
  ]))
}

function projectCard<T extends BotWorkBoardProjection & { id: string }>(
  work: T, ordinal: number, prefixes: ReadonlyMap<string, string>, approvals: ReadonlyMap<string, string>,
  wakeups: ReturnType<BotStore["boardNextWakeups"]>,
  featureSnapshot?: (work: BotWorkBoardProjection & { id: string }) => BotWorkFeatureSnapshot | undefined
): T {
  const prefix = work.projectId ? prefixes.get(work.projectId) ?? "PROJ" : "TASK"
  const wakeup = wakeups.get(work.id)
  return { ...work, taskKey: `${prefix}-${ordinal}`, pendingApprovalRequestId: approvals.get(work.id) ?? null,
    ...(work.projectId && work.featureSlug && featureSnapshot ? { featureSnapshot: featureSnapshot(work) } : {}),
    nextWakeupAt: wakeup?.at ?? null, nextWakeupMode: wakeup?.mode ?? null }
}

export class TaskBoardService {
  constructor(
    private readonly store: BotStore,
    private readonly projects: (ids?: readonly string[]) => Promise<readonly BotBoardProject[]>,
    private readonly running: () => readonly RunningWork[],
    private readonly pendingApprovals: () => ReadonlyMap<string, string> = () => new Map(),
    private readonly featureSnapshot?: (work: BotWorkBoardProjection & { id: string }) => BotWorkFeatureSnapshot | undefined
  ) {}

  private attentionIds(approvals: ReadonlyMap<string, string>): string[] {
    const ids = new Set(approvals.keys())
    if (this.featureSnapshot) for (const work of this.store.listActiveFeatureWorks()) {
      if (this.featureSnapshot(work)?.attentions.length) ids.add(work.id)
    }
    return [...ids]
  }

  async query(input: BotBoardQuery): Promise<BotBoardPage> {
    if (!input || typeof input !== "object" || !scopes.includes(input.scope) ||
        (input.projectId !== undefined && (typeof input.projectId !== "string" || !input.projectId.trim() || input.projectId.length > 512)) ||
        (input.scope === "project" && !input.projectId) ||
        (input.search !== undefined && (typeof input.search !== "string" || input.search.length > 160)) ||
        (input.hideChatOrigin !== undefined && typeof input.hideChatOrigin !== "boolean") ||
        (input.activeCursor !== undefined && (!input.activeCursor || typeof input.activeCursor !== "object" ||
          Array.isArray(input.activeCursor) || Object.keys(input.activeCursor).some(key => !activeStatuses.includes(key as BotWorkActiveBoardStatus)))))
      throw new BotError("INVALID_INPUT", "看板查询参数无效")
    const scopedProject = input.scope === "project" || input.scope === "archived_history"
    const ids = input.scope === "unassigned" ? [] :
      scopedProject && input.projectId ? [input.projectId] : this.store.boardHistoryProjectIds()
    const projects = ids.length ? await this.projects(ids) : []
    const prefixes = projectPrefixes(projects)
    const approvals = this.pendingApprovals()
    const projectIds = projects.filter(project => !project.archived).map(project => project.projectId)
    const kind = input.scope === "all" ? "active" : input.scope === "archived_history" ? "history" : input.scope
    const search = input.search?.trim() ?? ""
    const scope: Parameters<BotStore["boardPageRows"]>[0] = { kind, projectIds, projectId: input.projectId,
      runningIds: kind === "running" ? this.running().map(work => work.id) : [],
      approvalIds: kind === "attention" ? this.attentionIds(approvals) : [],
      projectPrefixes: prefixes, hideChatOrigin: input.hideChatOrigin }
    const columns = BOT_WORK_BOARD_STATUSES.map(status => {
      const cursor = status === "done" ? input.doneCursor : status === "cancelled" ? input.cancelledCursor : input.activeCursor?.[status]
      const context = [input.scope, input.projectId ?? "", search, status, input.hideChatOrigin ? "hide-chat" : ""]
      const before = readCursor(cursor, context)
      const limit = terminal(status) ? 30 : 50
      const excluded = kind === "running" && terminal(status)
      const rows = excluded ? [] : this.store.boardPageRows(scope, [status], limit + 1, search, before)
      const last = rows.length > limit ? rows[limit - 1] : undefined
      return [status, {
        rows: rows.slice(0, limit),
        nextCursor: last ? Buffer.from(JSON.stringify([...context, last.summary.updatedAt, last.ordinal])).toString("base64url") : null
      }] as const
    })
    const wakeups = this.store.boardNextWakeups(columns.flatMap(([, column]) => column.rows.map(row => row.summary.id)))
    return Object.fromEntries(columns.map(([status, { rows, nextCursor }]) => [status, {
      items: rows.map(row => projectCard(row.summary, row.ordinal, prefixes, approvals, wakeups, this.featureSnapshot)), nextCursor
    }])) as BotBoardPage
  }

  bots() {
    return this.store.boardBotProfiles()
  }

  projectActiveCount(projectId: string): number {
    if (typeof projectId !== "string" || !projectId.trim() || projectId.length > 512)
      throw new BotError("INVALID_INPUT", "项目标识无效")
    return this.store.boardProjectActiveCount(projectId)
  }

  async hasAttention(): Promise<boolean> {
    const candidates = this.store.boardAttentionProjects(this.attentionIds(this.pendingApprovals()))
    if (candidates.includes(null)) return true
    if (!candidates.length) return false
    const ids = new Set(candidates.filter(id => id !== null))
    return (await this.projects([...ids])).some(project => ids.has(project.projectId) && !project.archived)
  }

  async sidebar(expandedProjectIds?: string[]): Promise<BotBoardSidebar> {
    if (expandedProjectIds !== undefined && (!Array.isArray(expandedProjectIds) ||
        expandedProjectIds.some(id => typeof id !== "string" || !id || id.length > 512)))
      throw new BotError("INVALID_INPUT", "展开项目列表无效")
    const projects = await this.projects()
    const prefixes = projectPrefixes(projects)
    const approvals = this.pendingApprovals()
    const active = projects.filter(project => !project.archived)
    const activeIds = new Set(active.map(project => project.projectId))
    const names = new Map(projects.map(project => [project.projectId, project.name]))
    const counts = new Map(this.store.boardActiveCounts(this.attentionIds(approvals)).map(row => [row.projectId, row]))
    const expanded = expandedProjectIds === undefined ? activeIds : new Set(expandedProjectIds)
    const previews = this.store.boardProjectPreviews([...activeIds].filter(id => expanded.has(id) && counts.has(id)))
    const unassignedCount = counts.get(null)?.active ?? 0
    const unassignedAttentionCount = counts.get(null)?.attention ?? 0
    const wakeups = this.store.boardNextWakeups([...previews.values()].flatMap(rows => rows.map(row => row.summary.id)))
    return {
      allActiveCount: active.reduce((total, project) => total + (counts.get(project.projectId)?.active ?? 0), unassignedCount),
      runningCount: this.running().filter(work => work.projectId === null || activeIds.has(work.projectId)).length,
      attentionCount: active.reduce((total, project) => total + (counts.get(project.projectId)?.attention ?? 0), unassignedAttentionCount),
      unassignedCount,
      projects: active.map(({ projectId, name }) => ({
        projectId, name, activeCount: counts.get(projectId)?.active ?? 0,
        preview: (previews.get(projectId) ?? []).map(row => projectCard(row.summary, row.ordinal, prefixes, approvals, wakeups, this.featureSnapshot))
      })),
      historyProjects: this.store.boardHistoryProjectIds().filter(id => !activeIds.has(id))
        .map(projectId => ({ projectId, name: names.get(projectId) ?? projectId, archived: names.has(projectId) }))
    }
  }

  async projectItem<T extends BotWorkBoardProjection & { id: string }>(work: T): Promise<T> {
    const prefixes = projectPrefixes(work.projectId ? await this.projects([work.projectId]) : [])
    return projectCard(work, this.store.boardWorkOrdinal(work.id), prefixes, this.pendingApprovals(),
      this.store.boardNextWakeups([work.id]), this.featureSnapshot)
  }

  async get(workId: string) {
    if (typeof workId !== "string" || !workId.trim() || workId.length > 512)
      throw new BotError("INVALID_INPUT", "任务标识无效")
    const work = this.store.getBoardWork(workId)
    const attachments = this.store.boardAttachments(work)
    return this.projectItem(attachments?.length ? { ...work, attachments } : work)
  }
}
