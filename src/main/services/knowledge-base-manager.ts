import type {
  KnowledgeBaseListItem,
  KnowledgeBaseListResult,
  KnowledgeBaseState,
  KnowledgeBaseStateItem,
  KnowledgeBaseSyncResult,
  KnowledgeBaseType,
  KnowledgeDepositionWorkspace,
  KnowledgeWorkspaceRole,
  KnowledgeWorkspaceState,
  KnowledgeWorkspaceSyncResult
} from "../../shared/knowledge-base-types"
import { knowledgeCredentialTarget, knowledgeLoginUrl } from "../../shared/knowledge-base-types"
import { join, resolve } from "node:path"
import { readdir, realpath, rm } from "node:fs/promises"
import { isGitWorktreeWriting } from "./git-worktree-write-gate"
import { stripVTControlCharacters } from "node:util"
import {
  formatKnowledgeSyncError,
  isGitMissingError,
  knowledgeAuthIssue
} from "./knowledge-sync-error"
import { formatGmt8Timestamp } from "../../shared/gmt8-time"
import { getLocalThreadRunLeases } from "../agent/thread-run-lease"
import { getThreadCore } from "../db"
import { getUserInfo } from "../storage"
import {
  KNOWLEDGE_WORKSPACE_ROLES,
  isValidKnowledgeDirectory,
  knowledgeDirectory,
  knowledgeRootDirectory,
  mergeCloudKnowledgeState,
  parseCloudKnowledgeItems,
  readKnowledgeState,
  writeKnowledgeState
} from "./knowledge-base-state"
import {
  type KnowledgeCheckout,
  type KnowledgeLoginRequest,
  isAborted,
  KnowledgeCheckoutInvalidError,
  KnowledgeLoginError,
  withKnowledgeLogin,
  KnowledgeRepositoryFallbackError,
  KnowledgeRepositoryLocalChangesError,
  knowledgeWorkspaceHasChanges,
  syncKnowledgeRepository,
  validateKnowledgeRepositorySource,
  verifyKnowledgeCheckout
} from "./knowledge-repository"

const BACKGROUND_REFRESH_DELAY_MS = 30 * 60 * 1_000
const MIN_REFRESH_INTERVAL_MS = 465 * 60 * 1_000
const REFRESH_INTERVAL_JITTER_MS = 30 * 60 * 1_000
const QUERY_PATH = "/devclaw/knowledge-config/query"
const QUERY_TIMEOUT_MS = 5_000

let refreshTimer: ReturnType<typeof setTimeout> | null = null
let backgroundRefreshTimer: ReturnType<typeof setTimeout> | null = null
let refreshing = false
let syncingId: string | null = null
let syncingRole: KnowledgeWorkspaceRole | null = null
let deletingId: string | null = null
let queryError: string | null = null
const previewRevisions = new Map<string, number>()

function pathKey(path: string): string {
  const normalized = resolve(path)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function isKnowledgeDirectoryInUse(path: string): boolean {
  for (const lease of getLocalThreadRunLeases()) {
    const thread = getThreadCore(lease.threadId)
    if (!thread?.metadata) continue
    let metadata: unknown
    try {
      metadata = JSON.parse(thread.metadata)
    } catch {
      continue
    }
    if (
      isRecord(metadata) &&
      isRecord(metadata.harnessProjectSession) &&
      metadata.harnessProjectSession.kind === "system-constraints-update" &&
      typeof metadata.workspacePath === "string" &&
      pathKey(metadata.workspacePath) === pathKey(path)
    )
      return true
  }
  return false
}

function isKnowledgeDirectoryBusy(path: string): boolean {
  return (
    (syncingId !== null &&
      syncingRole === "write" &&
      pathKey(path) === pathKey(knowledgeDirectory(syncingId, "write"))) ||
    (deletingId !== null && pathKey(path) === pathKey(knowledgeDirectory(deletingId, "write")))
  )
}

export function isKnowledgeDepositionBlocked(
  metadata: Record<string, unknown>,
  workspacePath: unknown = metadata.workspacePath
): boolean {
  return (
    isRecord(metadata.harnessProjectSession) &&
    metadata.harnessProjectSession.kind === "system-constraints-update" &&
    typeof workspacePath === "string" &&
    isKnowledgeDirectoryBusy(workspacePath)
  )
}

function apiBaseUrl(): string {
  const value = (import.meta.env.VITE_ENTERPRISE_PROJECT_QUERY_URL as string | undefined)?.trim()
  if (!value) throw new Error("VITE_ENTERPRISE_PROJECT_QUERY_URL 未配置，无法查询知识库配置")
  return new URL(value).origin
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function errorMessage(
  error: unknown,
  item?: Pick<KnowledgeBaseStateItem, "repoUrl" | "sshUrl">
): string {
  let message =
    error instanceof AggregateError
      ? errorMessage(error.errors[0], item)
      : error instanceof Error
        ? error.message
        : String(error)
  for (const source of [item?.repoUrl, item?.sshUrl]) {
    if (source) message = message.split(source).join("<knowledge-repository>")
  }
  message = message.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, "$1<credentials>@")
  return stripVTControlCharacters(message).slice(0, 4_096)
}

function gitFailureDetails(error: unknown): unknown {
  if (error instanceof AggregateError) return gitFailureDetails(error.errors[0])
  return isRecord(error) ? error.knowledgeGit : undefined
}

async function queryCloudKnowledgeBases(): Promise<ReturnType<typeof parseCloudKnowledgeItems>> {
  const startedAt = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), QUERY_TIMEOUT_MS)
  try {
    let body: unknown
    if (import.meta.env.DEV) {
      body = {
        code: 200,
        data: {
          items: [
            {
              idKey: "test-agents-main",
              name: "测试知识库",
              description: "外网调试",
              repoUrl: "https://github.com/seikou00/testAgents.git",
              sshUrl: null,
              gitRef: "main"
            },
            {
              idKey: "hello-world-master",
              knowledgeType: 1,
              name: "Hello World 测试知识库",
              description: "外网多知识库调试",
              repoUrl: "https://github.com/octocat/Hello-World.git",
              sshUrl: null,
              gitRef: "master"
            },
            {
              idKey: "test-agents-main-2",
              name: "测试知识库 2",
              description: "外网多知识库注入调试",
              repoUrl: "https://github.com/seikou00/testAgents.git",
              sshUrl: null,
              gitRef: "main"
            }
          ]
        }
      }
    } else {
      const user = getUserInfo()
      const url = `${apiBaseUrl()}${QUERY_PATH}`
      console.log("[knowledge_manage] 开始查询知识库配置", { url })
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          sapId: user?.sapId ?? "",
          pathName: user?.pathName ?? "",
          originPathId: user?.originPathId ?? ""
        }),
        signal: controller.signal
      })
      console.log("[knowledge_manage] 收到知识库配置响应", {
        status: response.status,
        elapsedMs: Date.now() - startedAt
      })
      if (response.status !== 200) throw new Error(`知识库配置查询失败：HTTP ${response.status}`)
      body = (await response.json()) as unknown
    }
    clearTimeout(timeout)
    if (!isRecord(body) || body.code !== 200 || !isRecord(body.data)) {
      const message =
        isRecord(body) && typeof body.message === "string" ? body.message : "响应格式无效"
      throw new Error(`知识库配置查询失败：${message}`)
    }
    const items = parseCloudKnowledgeItems(body.data.items)
    console.log("[knowledge_manage] 知识库配置读取完成", {
      count: items.length,
      elapsedMs: Date.now() - startedAt
    })
    return items
  } catch (error) {
    if (controller.signal.aborted)
      throw new DOMException("知识库配置查询超时（5 秒）", "TimeoutError")
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

async function validateCloudKnowledgeBases(items: ReturnType<typeof parseCloudKnowledgeItems>) {
  const validItems: typeof items = []
  const failedIds = new Set<string>()
  const errors: string[] = []
  for (const item of items) {
    const startedAt = Date.now()
    console.log(`[knowledge_manage] ${item.idKey} 开始 Git 分支配置检查`)
    try {
      await validateKnowledgeRepositorySource({
        idKey: item.idKey,
        role: "read",
        url: item.repoUrl,
        ref: item.gitRef,
        sshUrl: item.sshUrl ?? undefined
      })
      validItems.push(item)
      console.log(`[knowledge_manage] ${item.idKey} Git 分支配置检查完成`, {
        elapsedMs: Date.now() - startedAt
      })
    } catch (error) {
      failedIds.add(item.idKey)
      const git = gitFailureDetails(error)
      const details = errorMessage(error, item)
      const useDetails = !git || (error instanceof Error && error.name === "TimeoutError")
      const message = isGitMissingError(error)
        ? formatKnowledgeSyncError(error)
        : `${item.idKey} Git 分支配置检查失败：${useDetails ? details : formatKnowledgeSyncError(error)}`
      if (!errors.includes(message)) errors.push(message)
      console.warn(
        `[knowledge_manage] ${item.idKey} Git 分支配置检查失败：${details}，跳过本次更新并保留已有本地配置`,
        { elapsedMs: Date.now() - startedAt, git }
      )
    }
  }
  return { validItems, failedIds, errors }
}

async function updateWorkspace(idKey: string, workspace: KnowledgeWorkspaceState): Promise<void> {
  const state = await readKnowledgeState()
  if (!state) return
  const item = state.knowledgeBases.find((entry) => entry.idKey === idKey)
  if (!item) return
  item.workspaces = item.workspaces.map((entry) =>
    entry.role === workspace.role ? workspace : entry
  )
  await writeKnowledgeState(state)
}

async function syncWorkspace(
  item: KnowledgeBaseStateItem,
  role: KnowledgeWorkspaceRole,
  prepareCheckout?: KnowledgeCheckout,
  signal?: AbortSignal
): Promise<KnowledgeWorkspaceSyncResult> {
  const path = knowledgeDirectory(item.idKey, role)
  if (role === "write" && isKnowledgeDirectoryInUse(path)) {
    return { role, status: "paused", message: "沉淀会话运行中，暂停更新" }
  }
  syncingRole = role
  try {
    const source = {
      idKey: item.idKey,
      role,
      url: item.repoUrl,
      sshUrl: item.sshUrl ?? undefined,
      ref: item.gitRef
    }
    const gitDir = role === "write" ? await realpath(join(path, ".git")).catch(() => null) : null
    const beforeApply = (): void => {
      if (role !== "write") return
      if (isKnowledgeDirectoryInUse(path) || (gitDir && isGitWorktreeWriting(gitDir))) {
        throw new KnowledgeRepositoryLocalChangesError("沉淀工作区正在使用，已暂停更新")
      }
    }
    beforeApply()
    const result = await syncKnowledgeRepository(source, {
      prepareCheckout,
      signal,
      beforeApply
    })
    await updateWorkspace(item.idKey, { role, status: "success", lastError: null })
    return {
      role,
      status: result.updated ? "downloaded" : "up_to_date",
      message: result.updated ? "更新成功" : "已是最新"
    }
  } catch (error) {
    if (prepareCheckout && isAborted(error, signal)) throw error
    const invalid = error instanceof KnowledgeCheckoutInvalidError
    const blocked =
      role === "write" && (invalid || error instanceof KnowledgeRepositoryLocalChangesError)
    let message = invalid
      ? role === "read"
        ? "读取副本更新未完成，请稍后重试。"
        : "更新未完成，已暂停更新。请在「查看变更」中检查本地文件。"
      : error instanceof KnowledgeRepositoryLocalChangesError ||
          error instanceof KnowledgeLoginError
        ? error.message
        : formatKnowledgeSyncError(error)
    let authIssue = knowledgeAuthIssue(message)
    if (authIssue && !knowledgeLoginUrl(item.repoUrl)) {
      authIssue = undefined
      message = "当前仓库地址不支持交互登录，请联系维护人员配置不含用户名和密码的 HTTPS 地址。"
    }
    if (error instanceof KnowledgeRepositoryFallbackError) {
      const sshMessage = formatKnowledgeSyncError(error.sshError)
      const fallback = item.repoUrl.toLowerCase().startsWith("https://") ? "HTTPS" : "备用地址"
      message =
        sshMessage === message
          ? `SSH 和 ${fallback}：${message}`
          : `SSH：${sshMessage} ${fallback}：${message}`
    }
    if (!blocked || invalid) {
      const failure =
        error instanceof KnowledgeCheckoutInvalidError && error.cause ? error.cause : error
      const sshFailure =
        error instanceof KnowledgeRepositoryFallbackError
          ? `\nSSH 失败：${errorMessage(error.sshError, item)}`
          : ""
      console.warn(
        `[knowledge_manage] ${item.idKey}/${role} 同步失败：${errorMessage(failure, item)}${sshFailure}`,
        {
          git: gitFailureDetails(failure),
          sshGit:
            error instanceof KnowledgeRepositoryFallbackError
              ? gitFailureDetails(error.sshError)
              : undefined
        }
      )
    }
    await updateWorkspace(item.idKey, {
      role,
      status: blocked ? "blocked" : "failed",
      lastError: message,
      authIssue
    })
    return { role, status: blocked ? "paused" : "failed", message, authIssue }
  } finally {
    if (role === "write") {
      previewRevisions.set(item.idKey, (previewRevisions.get(item.idKey) ?? 0) + 1)
    }
    syncingRole = null
  }
}

async function syncStateItem(
  item: KnowledgeBaseStateItem,
  prepareCheckout?: KnowledgeCheckout,
  signal?: AbortSignal
): Promise<KnowledgeBaseSyncResult> {
  const workspaces: KnowledgeWorkspaceSyncResult[] = []
  try {
    for (const role of KNOWLEDGE_WORKSPACE_ROLES) {
      signal?.throwIfAborted()
      workspaces.push(await syncWorkspace(item, role, prepareCheckout, signal))
    }
  } catch (error) {
    if (!prepareCheckout || !isAborted(error, signal)) throw error
    return { idKey: item.idKey, status: "cancelled", message: "已取消知识库登录", workspaces }
  }
  const succeeded = workspaces.filter(
    (entry) => entry.status === "downloaded" || entry.status === "up_to_date"
  )
  // A busy workspace was skipped. A successful sync of its sibling supersedes
  // the old credential error, but does not mean the skipped checkout is current.
  if (succeeded.length === 1) {
    const paused = workspaces.find((workspace) => workspace.status === "paused")
    if (paused && item.workspaces.some((w) => w.role === paused.role && w.authIssue)) {
      await updateWorkspace(item.idKey, {
        role: paused.role,
        status: "blocked",
        lastError: paused.message
      })
    }
  }
  if (succeeded.length === 2) {
    const state = await readKnowledgeState()
    const current = state?.knowledgeBases.find((entry) => entry.idKey === item.idKey)
    if (state && current) {
      current.lastSuccessfulSyncAt = formatGmt8Timestamp()
      await writeKnowledgeState(state)
    }
  }
  const allLatest = workspaces.every((entry) => entry.status === "up_to_date")
  const status =
    succeeded.length === 2
      ? allLatest
        ? "up_to_date"
        : "downloaded"
      : succeeded.length > 0
        ? "partial"
        : workspaces.some((entry) => entry.status === "failed")
          ? "failed"
          : "paused"
  const message =
    succeeded.length === 2
      ? allLatest
        ? "知识库已是最新"
        : "知识库更新成功"
      : workspaces.every(
            (entry) =>
              entry.status === workspaces[0].status && entry.message === workspaces[0].message
          )
        ? `读取内容、沉淀工作区${status === "failed" ? "更新失败" : "暂停更新"}：${workspaces[0].message}`
        : workspaces
            .map(
              (entry) =>
                `${entry.role === "read" ? "读取内容" : "沉淀工作区"}${entry.status === "failed" ? "更新失败：" : entry.status === "paused" ? "暂停更新：" : ""}${entry.message}`
            )
            .join("；")
  return { idKey: item.idKey, status, message, workspaces }
}

async function listFromState(state: KnowledgeBaseState | null): Promise<KnowledgeBaseListResult> {
  const knowledgeBases = await Promise.all(
    (state?.knowledgeBases ?? []).map(async (item): Promise<KnowledgeBaseListItem> => {
      const workspaces = await Promise.all(
        item.workspaces.map(async (entry) => ({
          ...entry,
          localPath: knowledgeDirectory(item.idKey, entry.role),
          localValid: await isValidKnowledgeDirectory(item.idKey, entry.role),
          inUse:
            entry.role === "write" &&
            isKnowledgeDirectoryInUse(knowledgeDirectory(item.idKey, entry.role)),
          syncing: syncingId === item.idKey && syncingRole === entry.role
        }))
      )
      const write = workspaces.find((entry) => entry.role === "write")!
      return {
        ...item,
        workspaces,
        previewRevision: previewRevisions.get(item.idKey) ?? 0,
        localPath: write.localPath,
        localValid: write.localValid
      }
    })
  )
  return {
    ready: state !== null,
    knowledgeBases,
    refreshing,
    syncingIds: syncingId ? [syncingId] : [],
    writeSyncingIds: syncingId && syncingRole === "write" ? [syncingId] : [],
    deletingId,
    queryError
  }
}

export async function listKnowledgeBases(): Promise<KnowledgeBaseListResult> {
  return listFromState(await readKnowledgeState())
}

function hasSuccessfulSync(result: KnowledgeBaseSyncResult): boolean {
  return result.workspaces.some(
    (workspace) => workspace.status === "up_to_date" || workspace.status === "downloaded"
  )
}

// The old staging directories do not identify which library their backup belongs to.
async function canDiscardBackups(state: KnowledgeBaseState): Promise<boolean> {
  for (const item of state.knowledgeBases) {
    if (item.visibility !== "visible") continue
    for (const role of KNOWLEDGE_WORKSPACE_ROLES) {
      try {
        await verifyKnowledgeCheckout(knowledgeDirectory(item.idKey, role))
      } catch {
        return false
      }
    }
  }
  return true
}

async function cleanOldCheckouts(state: KnowledgeBaseState): Promise<void> {
  const root = knowledgeRootDirectory()
  const repositories = new Set(state.knowledgeBases.map((item) => item.idKey.toLowerCase()))
  const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (error.code !== "ENOENT") console.warn("[knowledge_manage] 临时目录读取失败")
    return []
  })
  let discardBackups: boolean | undefined
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      !/^\.(sync|login)-[a-zA-Z0-9]{6}$/.test(entry.name) ||
      repositories.has(entry.name.toLowerCase())
    )
      continue
    const path = join(root, entry.name)
    try {
      const children = await readdir(path, { withFileTypes: true })
      if (
        children.some(
          (child) => !child.isDirectory() || !["checkout", "previous"].includes(child.name)
        )
      ) {
        continue
      }
      if (children.some((child) => child.name === "previous")) {
        if (!entry.name.startsWith(".sync-")) continue
        discardBackups ??= await canDiscardBackups(state)
        if (!discardBackups) continue
      }
      await rm(path, { recursive: true, force: true })
    } catch {
      console.warn("[knowledge_manage] 临时目录清理失败", entry.name)
    }
  }
}

export async function refreshKnowledgeBases(): Promise<KnowledgeBaseListResult> {
  if (refreshing || syncingId || deletingId) return listKnowledgeBases()
  refreshing = true
  try {
    let state = await readKnowledgeState()
    let skippedIds = new Set<string>()
    try {
      const items = await queryCloudKnowledgeBases()
      const { validItems, failedIds, errors } = await validateCloudKnowledgeBases(items)
      skippedIds = failedIds
      const previousById = new Map(state?.knowledgeBases.map((item) => [item.idKey, item]))
      state = mergeCloudKnowledgeState(state, validItems)
      state.knowledgeBases = state.knowledgeBases.map((item) =>
        failedIds.has(item.idKey) ? previousById.get(item.idKey)! : item
      )
      await writeKnowledgeState(state)
      queryError = errors.length ? errors.join("；") : null
    } catch (error) {
      queryError = errorMessage(error)
      console.warn(`[knowledge_manage] ${queryError}，保留本地配置`)
    }
    let succeeded = false
    for (const item of state?.knowledgeBases ?? []) {
      if (item.visibility !== "visible" || skippedIds.has(item.idKey)) continue
      syncingId = item.idKey
      try {
        const result = await syncStateItem(item)
        succeeded ||= hasSuccessfulSync(result)
      } finally {
        syncingId = null
      }
    }
    if (succeeded && state) await cleanOldCheckouts(state)
  } finally {
    refreshing = false
  }
  return listKnowledgeBases()
}

export async function syncKnowledgeBase(
  idKey: string,
  login?: KnowledgeLoginRequest
): Promise<KnowledgeBaseSyncResult> {
  const normalizedId = typeof idKey === "string" ? idKey.trim() : ""
  if (!normalizedId) throw new Error("知识库 idKey 不能为空")
  if (deletingId) throw new Error("正在删除知识库，请稍后重试")
  if (refreshing || syncingId) throw new Error("知识库同步正在进行，请稍后重试")
  syncingId = normalizedId
  try {
    const state = await readKnowledgeState()
    const item = state?.knowledgeBases.find((entry) => entry.idKey === normalizedId)
    if (!state || !item) throw new Error("知识库配置不存在")
    if (item.visibility !== "visible") throw new Error("该知识库当前不可见，不能同步")
    if (login && (item.repoUrl !== login.repoUrl || !knowledgeCredentialTarget(item))) {
      throw new Error("知识库登录目标或状态已变化，请刷新后重试")
    }
    const { result, credentialsNotSaved } = login
      ? await withKnowledgeLogin(login, item.gitRef, (prepare) =>
          syncStateItem(item, prepare, login.signal)
        )
      : { result: await syncStateItem(item), credentialsNotSaved: false }
    if (hasSuccessfulSync(result)) {
      if (credentialsNotSaved) result.credentialsNotSaved = true
      await cleanOldCheckouts(state)
    }
    return result
  } finally {
    syncingId = null
  }
}

export async function deleteKnowledgeBase(idKey: string): Promise<void> {
  const readPath = knowledgeDirectory(idKey, "read")
  const writePath = knowledgeDirectory(idKey, "write")
  if (refreshing || syncingId) throw new Error("知识库同步或刷新正在进行，请稍后删除")
  if (deletingId) throw new Error("正在删除知识库，请稍后重试")
  deletingId = idKey
  try {
    const state = await readKnowledgeState()
    if (!state?.knowledgeBases.some((item) => item.idKey === idKey)) {
      throw new Error("知识库配置不存在")
    }
    if (isKnowledgeDirectoryInUse(writePath)) {
      throw new Error("该知识库正在用于系统约束沉淀，请停止任务后再删除")
    }
    await rm(readPath, { recursive: true, force: true })
    await rm(writePath, { recursive: true, force: true })
    state.knowledgeBases = state.knowledgeBases.filter((item) => item.idKey !== idKey)
    await writeKnowledgeState(state)
    previewRevisions.delete(idKey)
    await cleanOldCheckouts(state)
  } finally {
    deletingId = null
  }
}

export async function resolveProjectKnowledgeBases(
  ids: readonly string[]
): Promise<Array<{ id: string; name: string; path: string }>> {
  if (ids.length === 0) return []
  const state = await readKnowledgeState()
  const result: Array<{ id: string; name: string; path: string }> = []
  for (const id of new Set(ids.map((id) => id.trim()).filter(Boolean))) {
    const item = state?.knowledgeBases.find((entry) => entry.idKey === id)
    if (item?.knowledgeType === 0 && (await isValidKnowledgeDirectory(id, "read"))) {
      result.push({ id: item.idKey, name: item.name, path: knowledgeDirectory(id, "read") })
    }
  }
  return result
}

export async function resolveKnowledgeDepositionPath(
  ids: readonly string[],
  targetId?: string
): Promise<string> {
  if (ids.length === 0) throw new Error("请先在项目设置中配置知识库")
  if (!targetId && ids.length > 1) throw new Error("请选择要沉淀的知识库")
  const id = targetId ?? ids[0]
  if (!ids.includes(id)) throw new Error("所选知识库未绑定到当前项目")
  const item = (await readKnowledgeState())?.knowledgeBases.find((entry) => entry.idKey === id)
  if (item?.knowledgeType === 1) throw new Error("所选知识库只能用于产物归档")
  return resolveKnowledgeWritePath(item)
}

async function resolveKnowledgeWritePath(item: KnowledgeBaseStateItem | undefined): Promise<string> {
  if (!item || !(await isValidKnowledgeDirectory(item.idKey, "write"))) {
    throw new Error("知识沉淀工作区不可用，请前往公共系统约束 Tab 下载或处理")
  }
  const path = knowledgeDirectory(item.idKey, "write")
  if (isKnowledgeDirectoryBusy(path)) throw new Error("知识库正在同步或删除，请稍后再发起沉淀会话")
  return path
}

export async function resolveKnowledgeGitWorkspace(idKey: string, writing = false): Promise<string> {
  if (typeof idKey !== "string" || !idKey.trim()) throw new Error("未选择知识库")
  const item = (await readKnowledgeState())?.knowledgeBases.find((entry) => entry.idKey === idKey)
  if (item?.visibility !== "visible") throw new Error("该知识库当前不可用")
  const workspacePath = await resolveKnowledgeWritePath(item)
  if (writing && isKnowledgeDirectoryInUse(workspacePath)) {
    throw new Error("沉淀会话正在使用该工作区，请在会话结束后提交")
  }
  return workspacePath
}

export async function resolveArtifactArchiveWorkspace(idKey: string): Promise<string> {
  const item = (await readKnowledgeState())?.knowledgeBases.find((entry) => entry.idKey === idKey)
  await assertSelectableKnowledgeBase(item, 1)
  return resolveKnowledgeWritePath(item)
}

export async function prepareKnowledgeDeposition(
  ids: readonly string[],
  targetId?: string
): Promise<KnowledgeDepositionWorkspace> {
  const path = await resolveKnowledgeDepositionPath(ids, targetId)
  const dirty = await knowledgeWorkspaceHasChanges(path)
  return {
    path,
    ...(dirty ? { warning: "知识沉淀工作区存在未提交的变更，本次会话将继续使用该工作区" } : {})
  }
}

export async function assertSelectableKnowledgeBaseIds(
  ids: unknown,
  preservedIds: readonly string[] = []
): Promise<string[]> {
  if (ids === undefined) return []
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
    throw new Error("知识库选择必须是编号数组")
  const normalized = [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
  if (normalized.length === 0 || normalized.every((id) => preservedIds.includes(id)))
    return normalized
  const state = await readKnowledgeState()
  for (const id of normalized) {
    if (preservedIds.includes(id)) continue
    const selected = state?.knowledgeBases.find((item) => item.idKey === id)
    await assertSelectableKnowledgeBase(selected, 0)
  }
  return normalized
}

async function assertSelectableKnowledgeBase(
  item: KnowledgeBaseStateItem | undefined,
  knowledgeType: KnowledgeBaseType
): Promise<void> {
  if (
    !item ||
    item.visibility !== "visible" ||
    !(await isValidKnowledgeDirectory(item.idKey, "read"))
  ) {
    throw new Error("所选知识库当前不可用，请刷新知识库列表后重试")
  }
  if (item.knowledgeType !== knowledgeType) {
    throw new Error(knowledgeType === 1 ? "请选择产物归档知识库" : "请选择代码知识库")
  }
}

function runBackgroundRefresh(): void {
  if (backgroundRefreshTimer) clearTimeout(backgroundRefreshTimer)
  backgroundRefreshTimer = null
  void refreshKnowledgeBases().catch((error) =>
    console.warn(`[knowledge_manage] 配置刷新失败：${errorMessage(error)}`)
  )
}

export function refreshKnowledgeBasesInBackground(): void {
  if (backgroundRefreshTimer) return
  backgroundRefreshTimer = setTimeout(
    runBackgroundRefresh,
    Math.random() * BACKGROUND_REFRESH_DELAY_MS
  )
  backgroundRefreshTimer.unref?.()
}

function schedulePeriodicRefresh(): void {
  const delay = MIN_REFRESH_INTERVAL_MS + Math.random() * REFRESH_INTERVAL_JITTER_MS
  refreshTimer = setTimeout(() => {
    runBackgroundRefresh()
    schedulePeriodicRefresh()
  }, delay)
  refreshTimer.unref?.()
}

export function startKnowledgeBaseManager(): void {
  if (refreshTimer) return
  refreshKnowledgeBasesInBackground()
  schedulePeriodicRefresh()
}

export function stopKnowledgeBaseManager(): void {
  if (refreshTimer) clearTimeout(refreshTimer)
  if (backgroundRefreshTimer) clearTimeout(backgroundRefreshTimer)
  refreshTimer = null
  backgroundRefreshTimer = null
}
