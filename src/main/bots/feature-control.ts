import { formatGmt8Timestamp } from "../../shared/gmt8-time"
import type { BotFeatureSession } from "../../shared/bots/feature"
import type { BotWorkFeatureAttention } from "../../shared/bots/work"
import {
  cancelActiveAgentRun,
  hasActiveTopLevelAgentRun,
  inspectAgentRunControls
} from "../agent/agent-run-service"
import { getLocalThreadRunLease } from "../agent/thread-run-lease"
import { readThreadBackgroundActivity } from "../agent/thread-background-activity"
import { stopManagedRun, type BotStopSource } from "../harness-board/auto-mode-controller"
import { managedRunScheduler } from "../harness-board/managed-run-scheduler"
import { managedRunStore } from "../harness-board/managed-run-store"
import {
  buildFeatureSnapshotSync,
  projectFeatureThread,
  readFeatureSnapshotFull
} from "./feature-service"
import type { LocalBotHost } from "./host"

type Action = "start" | "schedule" | "cancel_schedule" | "send" | "stop"

export function runningFeature(projectId: string, slug: string) {
  const run = managedRunStore.findRunningRun(projectId, slug)?.snapshot
  return run?.status === "running" ? run : undefined
}

export function featureSchedule(projectId: string, slug: string, activeOnly = false) {
  const schedule = managedRunScheduler.get(projectId, slug)
  if (!schedule || (activeOnly && schedule.status !== "pending" && schedule.status !== "starting"))
    return undefined
  const { scheduleId, status, scheduledAt } = schedule
  return { scheduleId, status, scheduledAt }
}

export function hasDecision(attentions: BotWorkFeatureAttention[]) {
  return attentions.some((item) => item.kind !== "failed")
}

function statusOf(session: BotFeatureSession, waiting: boolean, backgroundShell: boolean) {
  if (session.phase === "unavailable") return "unknown"
  if (waiting || ["question", "approval", "decision"].includes(session.phase)) return "waiting"
  if (session.phase === "running" || backgroundShell) return "running"
  return session.phase
}

export async function readFeatureControl(
  host: LocalBotHost,
  projectId: string,
  slug: string,
  workId: string | undefined,
  projectAccess: boolean,
  writable: boolean
) {
  const snapshot = await readFeatureSnapshotFull(host, projectId, slug, workId, projectAccess)
  const run = runningFeature(projectId, slug)
  const schedule = featureSchedule(projectId, slug)
  const waiting = hasDecision(snapshot.attentions)
  const terminal = snapshot.featureStatus === "done" || snapshot.featureStatus === "archived"
  const sessions = snapshot.sessions.map((session) => {
    const { threadId, title, updatedAt, questions, activity, nodeId } = session
    const lease = getLocalThreadRunLease(threadId)
    const controls = inspectAgentRunControls(threadId)
    const managed =
      run?.currentSession?.threadId === threadId && (!lease || controls.managedRunId === run.runId)
    const status = statusOf(
      session,
      snapshot.attentions.some((a) => a.threadId === threadId && a.kind !== "failed"),
      controls.backgroundShell
    )
    const availableActions: Action[] = []
    if (writable && session.phase !== "unavailable") {
      if (
        !terminal &&
        !waiting &&
        (!run || managed) &&
        status === "running" &&
        lease &&
        controls.canSteer
      )
        availableActions.push("send")
      if (managed || (lease && hasActiveTopLevelAgentRun(threadId))) availableActions.push("stop")
    }
    return {
      threadId,
      title,
      nodeId,
      updatedAt: updatedAt == null ? undefined : formatGmt8Timestamp(new Date(updatedAt)),
      status,
      managed,
      activity,
      questions,
      availableActions
    }
  })
  let startBlockedReason: string | undefined
  if (snapshot.featureStatus === "archived") startBlockedReason = "该特性已归档"
  else if (terminal) startBlockedReason = "该特性已完成"
  else if (schedule?.status === "pending" || schedule?.status === "starting") startBlockedReason = `已预约托管，启动时间为 ${schedule.scheduledAt}（北京时间）`
  else if (waiting) startBlockedReason = "请先处理该特性的人工待办"
  else if (sessions.some((s) => s.status === "unknown")) startBlockedReason = "部分会话状态无法核实"
  else if (run) startBlockedReason = "该特性已在托管中"
  else if (snapshot.sessionRunning || sessions.some((s) => s.status === "running" || s.status === "waiting"))
    startBlockedReason = "已有运行中的会话或待汇总结果"

  const availableActions: Action[] = []
  if (writable && !startBlockedReason) {
    availableActions.push("start")
    if (!schedule) availableActions.push("schedule")
    for (const session of sessions) session.availableActions.push(...availableActions)
  }
  if (writable && workId && schedule && schedule.status !== "starting") {
    availableActions.push("cancel_schedule")
  }
  if (sessions.some((s) => s.managed && s.availableActions.includes("send")))
    availableActions.push("send")
  if (writable && run) availableActions.push("stop")
  const attentions = snapshot.attentions
    .filter(
      (item) =>
        projectAccess ||
        (item.threadId &&
          snapshot.sessions.some((s) => s.threadId === item.threadId && s.phase !== "unavailable"))
    )
    .map(({ kind, label, detail, threadId }) => ({
      kind,
      label,
      detail: projectAccess ? detail : undefined,
      threadId
    }))
  // A previous managed session may be outside this conversation's access.
  const previous = !run && snapshot.managedRun?.status !== "running" ? snapshot.managedRun : undefined
  const managedThreadId = run ? run.currentSession?.threadId : previous?.currentThreadId
  return {
    projectId,
    slug,
    title: snapshot.title,
    stageName: snapshot.stageName ?? null,
    stageStatus: snapshot.stageStatus ?? null,
    managedRunStatus: run ? "running" : previous?.status ?? "none",
    managedThreadId: snapshot.sessions.some(s => s.threadId === managedThreadId && s.phase !== "unavailable")
      ? managedThreadId : undefined,
    schedule,
    attentions,
    startBlockedReason,
    checkedAt: formatGmt8Timestamp(),
    availableActions,
    sessions
  }
}

export function checkFeatureInput(
  host: LocalBotHost,
  projectId: string,
  slug: string,
  threadId: string,
  managedRunId?: string
) {
  const current = runningFeature(projectId, slug)
  if (current?.runId !== managedRunId || (current && current.currentSession?.threadId !== threadId))
    throw new Error("当前托管会话已变化")
  if (current && inspectAgentRunControls(threadId).managedRunId !== current.runId)
    throw new Error("当前轮次不属于原托管，补充未发送")
  const snapshot = buildFeatureSnapshotSync(host, projectId, slug)
  if (snapshot.featureStatus === "done" || snapshot.featureStatus === "archived")
    throw new Error("该特性已结束，补充未发送")
  if (hasDecision(snapshot.attentions)) throw new Error("请先处理该特性的人工待办，补充要求未发送")
}

export async function stopFeatureTarget(
  host: LocalBotHost,
  projectId: string,
  slug: string,
  threadId: string | undefined,
  authorize: () => void,
  stopSource: BotStopSource
) {
  const run = runningFeature(projectId, slug)
  const managed =
    !!run &&
    (!threadId ||
      (threadId === run.currentSession?.threadId &&
        (!getLocalThreadRunLease(threadId) ||
          inspectAgentRunControls(threadId).managedRunId === run.runId)))
  const capture = (id?: string) => {
    if (!id) return
    try {
      const thread = projectFeatureThread(host, projectId, slug, id)
      return { id, thread, lease: getLocalThreadRunLease(id) }
    } catch (error) {
      if (threadId) throw error
      // An inaccessible stage must not prevent stopping automatic progression.
      return { id, thread: undefined, lease: undefined }
    }
  }
  let target = capture(threadId ?? run?.currentSession?.threadId)
  let autoAdvanceStopped: boolean | "not_applicable" = "not_applicable"
  let sessionInterruptSent: boolean | "not_applicable" = "not_applicable"
  const receipt = (
    outcome:
      | "stopped"
      | "already_idle"
      | "stopping_requested"
      | "partial_background_active"
      | "unverified",
    remainingActivity?: string
  ) => ({
    action: "stop",
    projectId,
    slug,
    threadId: target?.id,
    autoAdvanceStopped,
    sessionInterruptSent,
    verifiedIdle: outcome === "stopped" || outcome === "already_idle",
    outcome,
    remainingActivity
  })
  if (run && managed) {
    autoAdvanceStopped = await stopManagedRun(
      { projectId, featureId: slug, runId: run.runId },
      (current) => {
        authorize()
        const id = current.currentSession?.threadId
        if (id === target?.id) {
          if (
            id &&
            target &&
            !target.lease &&
            inspectAgentRunControls(id).managedRunId === current.runId
          )
            target = capture(id)
          return
        }
        if (threadId) throw new Error("托管已经切换会话，请重新确认停止目标")
        target = capture(id)
      },
      stopSource
    )
    if (!autoAdvanceStopped) return receipt("unverified", "原托管状态已变化，请重新核实")
  }
  if (!target)
    return autoAdvanceStopped === true
      ? receipt("stopped")
      : receipt("already_idle", "当前没有运行中的托管")
  const { id, thread, lease } = target
  if (!thread) return receipt("unverified", "托管关联会话不可用，未中断会话")
  try {
    const sameThread = () =>
      projectFeatureThread(host, projectId, slug, id).incarnation === thread.incarnation
    if (!sameThread() || (managed && thread.feature.runId !== run?.runId))
      return receipt("unverified", "托管关联会话已变化，未中断")
    if (lease) {
      const { pendingNotificationScheduler } = await import("../agent/pending-notification-scheduler")
      const im = lease.owner === "im" ? await import("../services/im/manager") : undefined
      authorize()
      const current = getLocalThreadRunLease(id)
      if (
        current &&
        (current.runId !== lease.runId || current.owner !== lease.owner || !sameThread())
      )
        return receipt("unverified", "原轮次已结束，未中断新轮次")
      if (current) {
        if (managed && inspectAgentRunControls(id).managedRunId !== run?.runId)
          return receipt("unverified", "当前轮次无法确认为该次托管启动，未中断")
        sessionInterruptSent = cancelActiveAgentRun(id, lease.runId)
        if (im && getLocalThreadRunLease(id)?.runId === lease.runId)
          sessionInterruptSent =
            im.builtinRobotManager.abortThreadFromDesktop(id) || sessionInterruptSent
        if (sessionInterruptSent) pendingNotificationScheduler.suppressAfterStop(id)
      }
    }
    const background = await readThreadBackgroundActivity(
      id,
      thread.workspace,
      undefined,
      true,
      true
    )
    const remaining = getLocalThreadRunLease(id)
    if (!sameThread() || (remaining && remaining.runId !== lease?.runId))
      return receipt("unverified", "检测到新的执行，未中断新轮次")
    if (remaining || hasActiveTopLevelAgentRun(id) || host.featureTurns.phase(id))
      return sessionInterruptSent === true
        ? receipt("stopping_requested", "正在等待原轮次退出")
        : receipt("unverified", "未确认原执行轮次已退出")
    if (background.phase !== "idle") return receipt("partial_background_active", background.label)
    if (inspectAgentRunControls(id).backgroundShell)
      return receipt("partial_background_active", "后台命令尚未退出")
    return receipt(
      autoAdvanceStopped === true || sessionInterruptSent === true ? "stopped" : "already_idle"
    )
  } catch {
    if (autoAdvanceStopped !== true && sessionInterruptSent !== true) authorize()
    return receipt("unverified", "无法核实执行状态，请重新查看该特性")
  }
}
