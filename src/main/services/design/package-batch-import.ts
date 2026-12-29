import { randomUUID } from "node:crypto"
import { statfs } from "node:fs/promises"
import { CANVAS_IMPORT_BYTES } from "../../../shared/design-canvas-scene"
import {
  packageBatchLimits,
  type DesignPackageBatchCommitParams,
  type DesignPackageBatchResult,
  type DesignPackageImportProgress
} from "../../../shared/design-package"
import { validateDesignTitle } from "../../../shared/design-title"
import { normalizeDesignGroupRoutePath, type DesignPageRole } from "../../../shared/design-group-route"
import type { DesignGroupRoute } from "../../../shared/design-group-route"
import { designCreationKey, type DesignGroupMeta } from "../../../shared/managed-design-session"
import type { BatchStage, DesignPackageService } from "./design-package"
import type { DesignSessionWorkspaces } from "./session-workspace"

type Params = DesignPackageBatchCommitParams
type Result = DesignPackageBatchResult
type Created = Result["created"][number]
type Progress = DesignPackageImportProgress
type PageRecord = {
  id: string
  position: number
  title: string
  status: "pending" | "failed" | "created"
  created?: Created
  reason?: string
}
interface Receipt {
  commandId: string
  fingerprint: string
  resolvedGroupId?: string
  parent?: string
  pages: Map<string, PageRecord>
  runningPromise?: Promise<Result>
  final?: Result
  expiresAt: number
}

export interface BatchImportPage {
  stage: BatchStage
  entryPath: string
  title: string
  id: string
  groupId: string
  groupPosition: number
  parent: string
  saving: () => void
  routePath: string
  pageRole: DesignPageRole
}
type SaveResult = { sessionId: string; routePath?: string; pageRole?: DesignPageRole; warnings?: string[] }
interface Context {
  workspace: string
  parent: (group?: DesignGroupMeta) => string
  validate: () => void
  progress: (event: Progress) => void
  saveHtml: (page: BatchImportPage, workspace: string) => Promise<SaveResult>
  saveCanvas: (page: BatchImportPage) => Promise<SaveResult>
  scratch?: string
}
interface Dependencies {
  packages: DesignPackageService
  workspaces: DesignSessionWorkspaces
  createGroup: (title: string) => DesignGroupMeta
  requireGroup: (id: string) => DesignGroupMeta
  deleteEmptyGroup: (id: string) => void
  lastPosition: (id: string) => number
  withGroupCreation: <T>(id: string, work: () => Promise<T>) => Promise<T>
  listRoutes?: (groupId: string) => DesignGroupRoute[]
  freeBytes?: (directory: string) => Promise<number>
}

async function freeBytes(directory: string) {
  const { bavail, bsize } = await statfs(directory)
  return bavail * bsize
}

export function checkBatchBudget(
  target: Params["target"],
  count: number,
  bytes: number,
  files: number
) {
  const limits = packageBatchLimits(bytes, files)
  const max = target === "html" ? limits.maxHtmlPages : limits.maxCanvasPages
  if (count < 2 || count > max)
    throw new Error(
      "请勾选 2–" +
        max +
        " 个页面" +
        (target === "html" ? "（每批最多 20 页、1 GiB、50,000 个文件）" : "（画布每批最多 8 页）")
    )
}

function fingerprint(params: Params, workspace: string) {
  const { commandId, destination, target, entryPaths, stageId, designSystemId, preferredModelId } =
    params
  if (
    typeof stageId !== "string" ||
    !stageId ||
    typeof commandId !== "string" ||
    !/^[\w-]{1,128}$/.test(commandId) ||
    !["html", "canvas"].includes(target) ||
    !Array.isArray(entryPaths) ||
    entryPaths.length > 20 ||
    entryPaths.some((path) => typeof path !== "string") ||
    new Set(entryPaths).size !== entryPaths.length ||
    (designSystemId != null && typeof designSystemId !== "string") ||
    (preferredModelId !== undefined &&
      (typeof preferredModelId !== "string" || !preferredModelId.trim()))
  )
    throw new Error("批量导入参数无效、页面重复或超过 20 页")
  if (
    destination?.kind !== "new-group" &&
    (destination?.kind !== "existing-group" ||
      typeof destination.groupId !== "string" ||
      !destination.groupId)
  )
    throw new Error("请选择分组")
  const name =
    destination.kind === "new-group" ? validateDesignTitle(destination.title) : destination.groupId
  return JSON.stringify([
    commandId,
    workspace,
    target,
    [...entryPaths].sort(),
    destination.kind,
    name,
    designCreationKey({ initialSettings: params.initialSettings, designSystemId, preferredModelId })
  ])
}

const ttl = 10 * 60_000
export class DesignPackageBatchImporter {
  private readonly receipts = new Map<number, Map<string, Receipt>>()
  constructor(private readonly deps: Dependencies) {}

  forgetOwner(owner: number) {
    this.receipts.delete(owner)
  }

  commit(owner: number, params: Params, context: Context): Promise<Result> {
    try {
      const key = fingerprint(params, context.workspace)
      const entries = this.receipts.get(owner) ?? new Map<string, Receipt>()
      const now = Date.now()
      for (const [id, item] of entries) if (item.expiresAt <= now) entries.delete(id)
      const { stageId, commandId } = params
      const previous = entries.get(stageId)
      if (previous) {
        if (previous.commandId !== commandId || previous.fingerprint !== key)
          throw new Error("此导入任务的页面、分组或导入参数不同，请重新选择文件")
        if (previous.runningPromise) return previous.runningPromise
        if (previous.final) return Promise.resolve(previous.final)
      } else if (entries.size >= 8) {
        const finished = [...entries].find(([, item]) => item.final)
        if (!finished) throw new Error("请先完成其他导入")
        entries.delete(finished[0])
      }
      const receipt: Receipt = previous ?? {
        fingerprint: key,
        commandId,
        pages: new Map(),
        expiresAt: Infinity
      }
      this.receipts.set(owner, entries)
      entries.set(stageId, receipt)
      receipt.expiresAt = Infinity
      const pending = this.deps.packages
        .withBatchStage(owner, stageId, (stage) => this.run(params, stage, receipt, context))
        .then(async (result) => {
          if (result.status === "success" || result.status === "canceled") {
            receipt.final = result
            await this.deps.packages.cancelStage(owner, stageId)
          }
          return result
        })
        .catch((error) => {
          if (!receipt.pages.size) entries.delete(stageId)
          throw error
        })
        .finally(() => {
          receipt.runningPromise = undefined
          receipt.expiresAt = Date.now() + ttl
        })
      receipt.runningPromise = pending
      return pending
    } catch (error) {
      return Promise.reject(error)
    }
  }

  private async run(
    params: Params,
    stage: BatchStage,
    receipt: Receipt,
    ctx: Context
  ): Promise<Result> {
    const { destination, target, stageId, commandId, entryPaths } = params
    const { fileCount, totalBytes } = stage.info
    checkBatchBudget(target, entryPaths.length, totalBytes, fileCount)
    const pages = stage.pages.filter((page) => entryPaths.includes(page))
    if (pages.length !== entryPaths.length) throw new Error("选择的入口页面不存在于当前包中")
    if (stage.workspaceRoot !== ctx.workspace) throw new Error("导入任务工作目录已切换")
    ctx.validate()
    const existing =
      receipt.resolvedGroupId ??
      (destination.kind === "existing-group" ? destination.groupId : undefined)
    const group = existing ? this.deps.requireGroup(existing) : undefined
    const parent = ctx.parent(group)
    if (receipt.parent && receipt.parent !== parent)
      throw new Error("导入目标目录已切换，请重新选择文件")
    const remaining = pages.filter((path) => !receipt.pages.get(path)?.created)
    const routePaths = new Set<string>()
    for (const entryPath of pages) {
      const routePath = normalizeDesignGroupRoutePath(entryPath)
      if (routePaths.has(routePath)) throw new Error(`批次内路由重复：${routePath}`)
      routePaths.add(routePath)
    }
    const space = this.deps.freeBytes ?? freeBytes
    const needed =
      target === "html" ? totalBytes * 2 * remaining.length : CANVAS_IMPORT_BYTES * remaining.length
    if (
      (await space(parent)) < needed ||
      (target === "canvas" && ctx.scratch && (await space(ctx.scratch)) < totalBytes)
    )
      throw new Error("磁盘可用空间不足，请减少页面数量或更换目录")
    if (stage.signal.aborted)
      return { status: "canceled", groupCreated: false, created: [], failures: [] }
    ctx.validate()
    const resolved =
      group ??
      this.deps.createGroup(
        validateDesignTitle(destination.kind === "new-group" ? destination.title : undefined)
      )
    const groupId = resolved.id
    const createdGroup = destination.kind === "new-group"
    try {
      return await this.deps.withGroupCreation(groupId, async () => {
        stage.claim()
        receipt.resolvedGroupId = groupId
        receipt.parent = parent
        if (this.deps.listRoutes) {
          const existingRoutes = new Set(this.deps.listRoutes(groupId).map((route) => route.routePath))
          for (const entryPath of remaining) {
            const routePath = normalizeDesignGroupRoutePath(entryPath)
            if (existingRoutes.has(routePath))
              throw new Error(`目标分组已有同名路由：${routePath}`)
          }
        }
        if (!receipt.pages.size) {
          const titles = stage.pageTitles
          // Reserve gaps for failed pages, including overlapping imports to the same group.
          let position = this.deps.lastPosition(groupId)
          for (const entries of this.receipts.values())
            for (const other of entries.values()) {
              if (other.resolvedGroupId === groupId && !other.final)
                for (const page of other.pages.values())
                  position = Math.max(position, page.position)
            }
          for (const entry of pages)
            receipt.pages.set(entry, {
              id: "ds_" + randomUUID().replaceAll("-", ""),
              position: ++position,
              title: titles[entry],
              status: "pending"
            })
        }
        let completed = pages.length - remaining.length
        for (const entryPath of remaining) {
          if (stage.signal.aborted) break
          const record = receipt.pages.get(entryPath)!
          const progress = (phase: Progress["phase"], error?: string) => {
            ctx.progress({
              stageId,
              commandId,
              completed,
              total: pages.length,
              phase,
              entryPath,
              error
            })
          }
          progress("preparing")
          try {
            ctx.validate()
            const page = {
              stage,
              entryPath,
              title: record.title,
              id: record.id,
              groupId,
              groupPosition: record.position,
              parent,
              saving: () => progress("saving"),
              routePath: normalizeDesignGroupRoutePath(entryPath),
              pageRole: target === "canvas" ? "canvas" as const : "screen" as const
            }
            let saved: SaveResult
            if (target === "html") {
              progress("copying")
              const workspace = this.deps.workspaces.allocate(page.id, parent)
              try {
                saved = await ctx.saveHtml(page, workspace)
                this.deps.workspaces.commitAllocation(workspace)
              } catch (error) {
                this.deps.workspaces.discardEmpty(workspace)
                throw error
              }
            } else {
              progress("converting")
              saved = await ctx.saveCanvas(page)
            }
            record.created = {
              entryPath,
              title: record.title,
              routePath: page.routePath,
              pageRole: page.pageRole,
              ...saved
            }
            record.status = "created"
            record.reason = undefined
          } catch (error) {
            if (stage.signal.aborted) break
            record.status = "failed"
            record.reason = (error instanceof Error ? error.message : String(error)).slice(0, 512)
          }
          completed++
          progress("saving", record.reason)
        }
        const created = [...receipt.pages.values()].flatMap((item) =>
          item.created ? [item.created] : []
        )
        const failures = [...receipt.pages].flatMap(([entryPath, item]) =>
          item.status === "failed" ? [{ entryPath, reason: item.reason! }] : []
        )
        if (!created.length && createdGroup) {
          try {
            this.deps.deleteEmptyGroup(groupId)
            receipt.resolvedGroupId = undefined
            receipt.parent = undefined
            receipt.pages.clear()
          } catch {
            /* Another action populated the group. Never delete its designs. */
          }
        }
        return {
          status: stage.signal.aborted
            ? "canceled"
            : !created.length
              ? "failed"
              : failures.length
                ? "partial"
                : "success",
          groupId: receipt.resolvedGroupId,
          groupTitle: resolved.title,
          groupCreated: createdGroup && !!receipt.resolvedGroupId,
          primarySessionId: (
            created.find((item) => item.entryPath === stage.defaultEntryPath) ?? created[0]
          )?.sessionId,
          created,
          failures
        }
      })
    } catch (error) {
      if (createdGroup) {
        try {
          this.deps.deleteEmptyGroup(groupId)
        } catch {
          // Preserve a group that another operation populated while this batch failed.
        }
      }
      throw error
    }
  }
}
