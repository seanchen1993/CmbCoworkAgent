import { randomUUID } from "node:crypto"
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron"
import type { CommitPushPreview, CommitPushTarget } from "../../shared/dashboard-commit-push"
import { getUserInfo } from "../storage"
import { verifyEnterpriseYstId } from "../services/enterprise-login-refresh"
import {
  buildGitCommitUrl,
  gitRemoteUrlForTelemetry,
  parseGitRemoteInfo
} from "../utils/git-remote"
import { nowIsoLocal } from "../util/local-time"
import { chatWindowForSender } from "./chat-attachment-window"

// This grant is independent of general dashboard, awards and project admin roles.
const PUSH_ADMIN = "383331"
const MAX_HITS = 2000
const PREVIEW_MS = 5 * 60_000
const COMMIT = "git.commit.created"
const ADOPT = "code_adopt"
const PUSH = "git.push.executed"

type Json = Record<string, unknown>
type Request = (body: Json) => Promise<unknown>
interface Hit {
  _id: string
  _index: string
  _version: number
  _source: {
    eventId?: string
    eventName: string
    eventTime?: string
    sapId?: string
    ystId?: string
    properties: {
      commitSha?: string
      pushed?: boolean
      pushedAt?: string
      remoteUrl?: string
      pushOperationId?: string
    }
  }
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

function ownerOf(target: CommitPushTarget) {
  const key = target.sapId ? "sapId" : "ystId"
  const id = target[key]
  check(typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id), "缺少有效的提交人工号")
  return { key, id }
}

function targetFilters(target: CommitPushTarget) {
  const { key, id } = ownerOf(target)
  return [
    { term: { [key]: id } },
    { term: { "properties.commitSha": target.commitSha } },
    { terms: { eventName: [COMMIT, ADOPT] } }
  ]
}

// A single bounded lookup, only on an admin click. Never load source, patches or thread text.
async function inspect(target: CommitPushTarget, search: Request) {
  check(
    target &&
      typeof target.commitSha === "string" &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target.commitSha),
    "需要完整的 Commit SHA"
  )
  check(
    typeof target.eventId === "string" && target.eventId.length > 0 && target.eventId.length <= 256,
    "缺少提交事件 ID"
  )
  const { key, id } = ownerOf(target)
  const raw = (await search({
    track_total_hits: true,
    version: true,
    size: MAX_HITS,
    sort: ["_doc"],
    _source: {
      includes: [
        "eventId",
        "eventName",
        "eventTime",
        "sapId",
        "ystId",
        "properties.commitSha",
        "properties.pushed",
        "properties.pushedAt",
        "properties.pushOperationId",
        "properties.remoteUrl"
      ]
    },
    query: {
      bool: {
        minimum_should_match: 1,
        should: [
          { bool: { filter: targetFilters(target) } },
          {
            bool: {
              filter: [
                { term: { [key]: id } },
                { term: { eventName: PUSH } },
                { term: { "properties.pushedCommitShas": target.commitSha } }
              ]
            }
          }
        ]
      }
    }
  })) as {
    timed_out?: boolean
    _shards?: { failed?: number }
    hits: { total: number | { value: number; relation: string }; hits: Hit[] }
  }
  const { total, hits } = raw.hits
  check(
    !raw.timed_out &&
      !raw._shards?.failed &&
      (typeof total === "number"
        ? total === hits.length
        : total.relation === "eq" && total.value === hits.length),
    "查询结果不完整，请核对后重试"
  )
  check(
    hits.every(
      (h) =>
        h._source[key] === id &&
        (h._source.eventName === PUSH ||
          ([COMMIT, ADOPT].includes(h._source.eventName) &&
            h._source.properties.commitSha === target.commitSha))
    ),
    "用户或提交信息不一致，已停止补标"
  )
  const commits = hits.filter((h) => h._source.eventName === COMMIT)
  check(
    commits.length === 1 && (commits[0]._source.eventId || commits[0]._id) === target.eventId,
    "无法唯一定位该用户的提交，请刷新明细后核对"
  )
  const commit = commits[0]
  const changes = hits.filter(
    (h) => h._source.eventName !== PUSH && h._source.properties.pushed !== true
  )
  check(
    !!commit._index &&
      changes.every(
        (h) =>
          h._index === commit._index && h._id && Number.isSafeInteger(h._version) && h._version > 0
      ),
    "事件索引或版本不一致，已停止补标"
  )
  const history = hits.filter(
    (h) => h._source.eventName === PUSH || h._source.properties.pushed === true
  )
  const ops = new Set(history.map((h) => h._source.properties.pushOperationId).filter(Boolean))
  const times = new Set(
    history
      .map(
        (h) =>
          h._source.properties.pushedAt ||
          (h._source.eventName === PUSH ? h._source.eventTime : undefined)
      )
      .filter((s): s is string => !!s)
      .map((s) => Date.parse(s))
  )
  check(
    ops.size <= 1 && times.size <= 1 && !times.has(NaN),
    "已有多条不同的 Push 记录，请核对后处理"
  )
  const priorTime = [...times][0]
  const remote =
    history.find((h) => h._source.properties.remoteUrl)?._source.properties.remoteUrl ||
    commit._source.properties.remoteUrl
  return {
    target,
    changes,
    operationId: [...ops][0],
    remote,
    adoptionCount: hits.filter((h) => h._source.eventName === ADOPT).length,
    pendingAdoptions: changes.filter((h) => h._source.eventName === ADOPT).length,
    pushedAt: priorTime === undefined ? undefined : nowIsoLocal(new Date(priorTime))
  }
}

type Plan = Awaited<ReturnType<typeof inspect>>
type Ticket = { id: string; expires: number; plan: Plan }

function markBody(plan: Plan, hits: Hit[], fields: Json) {
  const { key, id } = ownerOf(plan.target)
  const versions = Object.fromEntries(hits.map((h) => [h._id, h._version]))
  return {
    query: {
      bool: {
        filter: [
          ...targetFilters(plan.target),
          { term: { _index: hits[0]._index } },
          { ids: { values: Object.keys(versions) } }
        ],
        must_not: [{ term: { "properties.pushed": true } }]
      }
    },
    script: {
      lang: "painless",
      source: `
        def p = ctx._source.properties;
        def version = params.versions.get(ctx._id);
        if (version == null || ctx._version != version.longValue() ||
            ctx._source[params.ownerKey] != params.ownerId ||
            p.commitSha != params.sha || p.pushed == true) {
          ctx.op = 'noop';
        } else {
          for (def entry : params.fields.entrySet()) {
            p[entry.getKey()] = entry.getValue();
          }
        }`,
      params: { sha: plan.target.commitSha, ownerKey: key, ownerId: id, versions, fields }
    }
  }
}

export function registerCommitPushAdmin(
  ipc: IpcMain,
  getMainWindow: () => BrowserWindow | null,
  search: Request,
  update: Request
): void {
  let ticket: Ticket | undefined
  let applying = false
  let previewSequence = 0
  const allowed = (event: IpcMainInvokeEvent) =>
    !!chatWindowForSender(event, getMainWindow) && getUserInfo()?.ystId?.trim() === PUSH_ADMIN
  const requireAdmin = (event: IpcMainInvokeEvent) => check(allowed(event), "没有 Push 补标权限")

  ipc.handle("dashboard:isCommitPushAdmin", (event) => allowed(event))
  ipc.handle("dashboard:previewCommitPush", async (event, target: CommitPushTarget) => {
    try {
      requireAdmin(event)
      check(!applying, "正在处理其他提交，请稍后再试")
      const sequence = ++previewSequence
      ticket = undefined
      const plan = await inspect(target, search)
      requireAdmin(event)
      check(sequence === previewSequence, "已切换提交，请重新确认")
      check(plan.changes.length, "该提交已标记为已 Push，请刷新明细")
      ticket = { id: randomUUID(), expires: Date.now() + PREVIEW_MS, plan }
      const data: CommitPushPreview = {
        ticket: ticket.id,
        adoptionCount: plan.adoptionCount,
        pendingAdoptions: plan.pendingAdoptions,
        pushedAt: plan.pushedAt
      }
      return { success: true, data }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : "读取提交失败" }
    }
  })
  ipc.handle("dashboard:markCommitPushed", async (event, id: unknown, customTime?: unknown) => {
    let started = false
    try {
      requireAdmin(event)
      check(
        !applying && ticket && ticket.id === id && Date.now() < ticket.expires,
        "确认已过期，请重新打开补标窗口"
      )
      const { plan } = ticket
      ticket = undefined
      applying = true
      started = true
      check(!plan.pushedAt || customTime === undefined, "已有 Push 时间，不能覆盖")
      if (customTime !== undefined) {
        check(
          typeof customTime === "string" &&
            /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(customTime) &&
            Number.isFinite(Date.parse(customTime)) &&
            Date.parse(customTime) <= Date.now(),
          "请选择有效的 Push 时间，不能晚于当前时间"
        )
      }
      // Local profile data alone is not evidence of the operator's identity.
      check((await verifyEnterpriseYstId()) === PUSH_ADMIN, "一事通身份校验失败，请重新登录后重试")
      requireAdmin(event)
      const markedAt = nowIsoLocal()
      const pushedAt =
        plan.pushedAt ??
        (typeof customTime === "string" ? nowIsoLocal(new Date(customTime)) : markedAt)
      const info = parseGitRemoteInfo(gitRemoteUrlForTelemetry(plan.remote || ""))
      const fields = {
        ...(info ? { ...info, commitUrl: buildGitCommitUrl(info, plan.target.commitSha) } : {}),
        pushed: true,
        pushedAt,
        pushOperationId: plan.operationId || randomUUID(),
        pushMarkedByYstId: PUSH_ADMIN,
        pushMarkedAt: markedAt
      }
      const audit = {
        operator: PUSH_ADMIN,
        owner: ownerOf(plan.target).id,
        sha: plan.target.commitSha,
        pushedAt,
        operation: fields.pushOperationId
      }
      console.info("[Dashboard] manual Push mark requested", audit)
      // Mark the row last. After a partial failure it remains available for retry.
      for (const name of [ADOPT, COMMIT]) {
        const group = plan.changes.filter((h) => h._source.eventName === name)
        if (!group.length) continue
        requireAdmin(event)
        const res = (await update(markBody(plan, group, fields))) as {
          updated?: number
          failures?: unknown[]
          version_conflicts?: number
          timed_out?: boolean
        }
        check(
          !res.timed_out &&
            !res.failures?.length &&
            !res.version_conflicts &&
            res.updated === group.length,
          "部分记录发生变化，请刷新后重新核对"
        )
      }
      const verified = await inspect(plan.target, search)
      check(
        !verified.changes.length &&
          verified.adoptionCount >= plan.adoptionCount &&
          verified.operationId === fields.pushOperationId &&
          verified.pushedAt === pushedAt,
        "补标回查不一致，请刷新后核对"
      )
      console.info("[Dashboard] manual Push mark verified", {
        ...audit,
        updated: plan.changes.length
      })
      return { success: true, data: { updated: plan.changes.length } }
    } catch (e) {
      console.warn(
        "[Dashboard] manual Push mark failed",
        e instanceof Error ? e.message : "unknown"
      )
      return {
        success: false,
        error: e instanceof Error ? e.message : "Push 补标失败，请刷新后核对"
      }
    } finally {
      if (started) applying = false
    }
  })
}
