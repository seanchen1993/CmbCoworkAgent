import { requireHarnessFeatureWorkspace } from "../harness-board/service"
import { validateProjectDirectorySelection } from "../harness-board/project-workspace"
import {
  BrowserWindow,
  dialog,
  shell,
  type IpcMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents
} from "electron"
import { createHash } from "node:crypto"
import { gitParentHwnd } from "./git-parent-window"
import path from "node:path"
import {
  archiveHarnessArtifacts,
  archiveHarnessProject,
  cancelHarnessDetailRequestScope,
  createHarnessFeature,
  createHarnessProject,
  buildHarnessFeatureDialogTips,
  getHarnessDynamicWorkflowConfig,
  deleteHarnessProject,
  getDefaultHarnessProjectDirectoryPreview,
  getHarnessProjectDetail,
  prepareHarnessKnowledgeDeposition,
  getHarnessProjectDetails,
  getHarnessLocalAgentmdDeployUnitMappings,
  getHarnessProjectPublicAgentmdDeployUnits,
  getHarnessProjectRootPath,
  getHarnessRunDetail,
  getHarnessArchiveArtifactsOptions,
  listHarnessDeployUnitMappings,
  getHarnessLeanTokenConfig,
  saveHarnessDeployUnitMappings,
  saveHarnessLeanTokenConfig,
  setHarnessFeatureImManagement,
  skipHarnessRunNode,
  updateHarnessFeatureDeployUnits,
  updateHarnessProjectMetadata,
  resolveHarnessRunDetailCurrentStage
} from "../harness-board/service"
import {
  cancelHarnessCatalogScope,
  readHarnessCatalogPageInWorker,
  readSidebarFeatureTimesInWorker
} from "../harness-board/catalog-client"
import {
  cancelHarnessKnowledgePreviewOwner,
  readKnowledgeBasePreviewInWorker
} from "../harness-board/knowledge-preview-client"
import {
  cancelHarnessEnterpriseRequestScope,
  getEnterpriseProjectDetails,
  getProjectRequirementCandidates,
  getProjectReviews,
  queryPipelineLabels,
  queryPipelines,
  searchDeployUnits,
  searchEnterpriseProjects,
  verifyEnterpriseProjectCode
} from "../harness-board/enterprise-projects"
import {
  startHarnessWatchRefs,
  stopHarnessWatchRefs,
  stopAllHarnessWatchRefs
} from "../harness-board/watch-ref-watcher"
import { managedRunStore } from "../harness-board/managed-run-store"
import { createBrowserWindowAgentRunDelivery } from "../agent/agent-run-service"
import { managedRunScheduler } from "../harness-board/managed-run-scheduler"
import type {
  ManagedRunScheduleInput,
  ManagedRunScheduleUpdateInput,
  ManagedRunScheduleIdentity
} from "../../shared/managed-run-schedule"
import { managedRunController } from "../harness-board/managed-run-controller"
import { assertHarnessProjectCanBeDeleted } from "../harness-board/project-deletion-gate"
import { purgeProjectAnalytics } from "../services/project-analytics-purge"
import { reportProjectSnapshotNow } from "../services/harness-status-reporter"
import {
  deleteKnowledgeBase,
  listKnowledgeBases,
  refreshKnowledgeBases,
  syncKnowledgeBase
} from "../services/knowledge-base-manager"
import { materializeHarnessFeatureThreadGrant } from "../services/im/feature-thread-grant"
import { builtinRobotManager } from "../services/im/manager"
import {
  HARNESS_ADAPTER_DETAIL_MAX_IPC_BYTES,
  HARNESS_ADAPTER_DETAIL_MAX_PROJECTS_PER_BATCH
} from "../harness-board/adapter-detail-protocol"
import {
  getHarnessStageAttributionVersion,
  harnessStageWatches,
  primeHarnessStageAttribution
} from "../services/harness-stage-attribution"
import type {
  HarnessDeployUnitSearchInput,
  HarnessDeployUnitSearchResult,
  HarnessEnterpriseProjectDetailInput,
  HarnessEnterpriseProjectDetailResult,
  HarnessEnterpriseProjectSearchInput,
  HarnessEnterpriseProjectSearchResult,
  HarnessPipelineLabelQueryInput,
  HarnessPipelineLabelQueryResult,
  HarnessPipelineQueryInput,
  HarnessPipelineQueryResult,
  HarnessProjectCreateInput,
  HarnessProjectDetailViewModel,
  HarnessProjectListItem,
  HarnessProjectMetadata,
  HarnessProjectMetadataUpdateInput,
  HarnessRunDetailViewModel,
  HarnessDeployUnitMapping,
  HarnessDeployUnitConfig,
  HarnessLeanTokenConfig,
  HarnessSkipNodeInput,
  HarnessSkipNodeResult,
  HarnessAdapterRegistryItem,
  HarnessDynamicWorkflowConfig,
  HarnessKnowledgePreviewResult,
  HarnessArchiveArtifactsInput,
  HarnessRunArtifactGrantRefreshInput,
  HarnessRunArtifactGrantRefreshResult,
  HarnessRunArtifactRevealInput,
  HarnessRunArtifactRevealResult,
  HarnessFeatureDeployUnitBinding,
  HarnessFeatureImManagementUpdateInput,
  HarnessFeatureThreadGrantInput,
  HarnessFeatureThreadGrantResult,
  HarnessFeatureDeployUnitUpdateInput,
  HarnessProjectRequirementCandidatesInput,
  HarnessProjectRequirementCandidatesResult,
  HarnessProjectReviewInput,
  HarnessProjectReviewResult
} from "../../shared/harness-board-types"
import type {
  KnowledgeBaseListResult,
  KnowledgeBaseSyncResult,
  KnowledgeGitLogin
} from "../../shared/knowledge-base-types"
import {
  EXTERNAL_FILE_READ_GRANT_TTL_MS,
  issueExternalFileReadGrant,
  resolveExternalFileReadGrant,
  revokeExternalFileReadGrantsForOwner
} from "../services/external-file-read-tokens"
import { projectHarnessPluginRunArtifacts } from "../../shared/harness-plugin-run-artifacts"
import type {
  HarnessBoardCatalogPageInput,
  HarnessCatalogRequestScope,
  HarnessBoardCatalogPageResult
} from "../../shared/harness-board-types"

function isPathInside(parentPath: string, candidatePath: string): boolean {
  const relativePath = path.relative(parentPath, candidatePath)
  return (
    relativePath === "" ||
    (!!relativePath && !relativePath.startsWith("..") && !path.isAbsolute(relativePath))
  )
}

function issueHarnessRunArtifactPreviewGrant(
  detail: HarnessRunDetailViewModel,
  senderId: number
): { grant: string; expiresAt: number } | undefined {
  const rootPath = path.resolve(detail.project.projectRootPath)
  const trustedRelativePaths: string[] = []
  for (const artifact of projectHarnessPluginRunArtifacts(detail).files) {
    const rawPath = artifact.path.trim()
    if (!rawPath) continue
    const candidatePath = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(rootPath, rawPath)
    if (!isPathInside(rootPath, candidatePath) || candidatePath === rootPath) continue
    trustedRelativePaths.push(path.relative(rootPath, candidatePath))
  }
  if (trustedRelativePaths.length === 0) return undefined

  const identityHash = createHash("sha256")
    .update(detail.project.projectId)
    .update("\0")
    .update(detail.run.slug)
    .digest("hex")
  // Capture before issuance so the advertised expiry is conservative even if
  // hashing/allowlist work takes measurable time on a large bounded projection.
  const issuedAt = Date.now()
  const issued = issueExternalFileReadGrant(
    rootPath,
    senderId,
    trustedRelativePaths,
    `harness-run-artifacts:${identityHash}`
  )
  if ("error" in issued) {
    console.warn("[HarnessBoard] Failed to authorize run artifacts:", issued.error)
    return undefined
  }
  return {
    grant: issued.grant,
    expiresAt: issuedAt + EXTERNAL_FILE_READ_GRANT_TTL_MS
  }
}
import type {
  ManagedRunEventCursor,
  ManagedRunEventsPage,
  ManagedRunIdentity,
  ManagedRunStartInput,
  ManagedRunStartValidationInput,
  ManagedRunStopInput,
  ManagedRunSummary
} from "../../shared/harness-board-types"
import type {
  HarnessFeatureCreateInput,
  HarnessFeatureCreateResult
} from "../../shared/harness-board-types"

export function registerHarnessBoardHandlers(
  ipcMain: IpcMain,
  trustedTaskRenderer: (event: IpcMainInvokeEvent) => boolean = () => false
): void {
  console.log("[HarnessBoard] Registering harness board handlers...")

  const enterpriseCleanupSenders = new WeakSet<WebContents>()
  const desiredWatchScopesBySender = new Map<number, Set<string>>()
  const activeSingleProjectScopeBySender = new Map<number, string>()
  const activeRunScopeBySender = new Map<number, string>()
  const enterpriseScope = (senderId: number, lane: string): string =>
    `harness-enterprise:${senderId}:${lane}`
  const cancelEnterpriseSenderScopes = (senderId: number): void => {
    for (const lane of ["board-batch", "selected-project", "reviews"]) {
      cancelHarnessEnterpriseRequestScope(enterpriseScope(senderId, lane))
    }
  }
  const stopDesiredWatchScope = (senderId: number, scopeKey: string): void => {
    desiredWatchScopesBySender.get(senderId)?.delete(scopeKey)
    stopHarnessWatchRefs(scopeKey)
  }
  const desireWatchScope = (senderId: number, scopeKey: string): void => {
    const desired = desiredWatchScopesBySender.get(senderId) ?? new Set<string>()
    if (!desiredWatchScopesBySender.has(senderId)) {
      desiredWatchScopesBySender.set(senderId, desired)
    }
    desired.delete(scopeKey)
    while (desired.size >= 4) {
      const oldestScope = desired.values().next().value as string | undefined
      if (!oldestScope) break
      desired.delete(oldestScope)
      stopHarnessWatchRefs(oldestScope)
    }
    desired.add(scopeKey)
  }
  const stopDesiredWatchScopesForSender = (senderId: number): void => {
    const desired = desiredWatchScopesBySender.get(senderId)
    desiredWatchScopesBySender.delete(senderId)
    for (const scopeKey of desired ?? []) stopHarnessWatchRefs(scopeKey)
    activeSingleProjectScopeBySender.delete(senderId)
    activeRunScopeBySender.delete(senderId)
  }
  const ensureEnterpriseSenderCleanup = (event: IpcMainInvokeEvent): void => {
    if (enterpriseCleanupSenders.has(event.sender)) return
    enterpriseCleanupSenders.add(event.sender)
    const senderId = event.sender.id
    event.sender.once("destroyed", () => {
      cancelEnterpriseSenderScopes(senderId)
      cancelHarnessCatalogScope(`harness-dialog-tips:${senderId}`)
      cancelHarnessKnowledgePreviewOwner(senderId)
      cancelHarnessDetailRequestScope(`harness-run-artifact-grant:${senderId}`)
      stopDesiredWatchScopesForSender(senderId)
      revokeExternalFileReadGrantsForOwner(senderId)
    })
  }

  ipcMain.handle("harnessBoard:registry", async (event): Promise<HarnessAdapterRegistryItem[]> => {
    const result = await readHarnessCatalogPageInWorker(
      { includeProjects: false, registryLimit: 64 },
      `${event.sender.id}:registry`
    )
    return result.registry
  })

  ipcMain.handle(
    "harnessBoard:catalog",
    async (
      event
    ): Promise<{
      projects: HarnessProjectListItem[]
      registry: HarnessAdapterRegistryItem[]
    }> => {
      const result = await readHarnessCatalogPageInWorker(
        { projectLimit: 24, registryLimit: 24 },
        `${event.sender.id}:catalog`
      )
      return { projects: result.projects, registry: result.registry }
    }
  )

  ipcMain.handle("harnessBoard:listProjects", async (event): Promise<HarnessProjectListItem[]> => {
    const result = await readHarnessCatalogPageInWorker(
      { includeRegistry: false, projectLimit: 64 },
      `${event.sender.id}:projects`
    )
    return result.projects
  })

  ipcMain.handle(
    "harnessBoard:catalogPage",
    async (event, input: HarnessBoardCatalogPageInput): Promise<HarnessBoardCatalogPageResult> =>
      readHarnessCatalogPageInWorker(
        input,
        `${event.sender.id}:${input.requestScope ?? "catalog-page"}`
      )
  )

  ipcMain.handle("harnessBoard:sidebarFeatureTimes", (event) =>
    readSidebarFeatureTimesInWorker(`${event.sender.id}:board-feature-times`)
  )

  ipcMain.handle(
    "harnessBoard:cancelCatalogRequests",
    (event, requestedScope?: HarnessCatalogRequestScope): void => {
      const prefix = `${event.sender.id}:`
      const suffixes = requestedScope
        ? [requestedScope]
        : [
            "catalog",
            "registry",
            "projects",
            "catalog-page",
            "board",
            "board-registry",
            "board-sidebar",
            "board-feature-times",
            "board-settings",
            "chat-binding"
          ]
      for (const suffix of suffixes) {
        cancelHarnessCatalogScope(`${prefix}${suffix}`)
      }
    }
  )

  ipcMain.handle(
    "harnessBoard:getDeployUnitMappings",
    async (): Promise<HarnessDeployUnitConfig[]> => {
      return listHarnessDeployUnitMappings()
    }
  )

  ipcMain.handle(
    "harnessBoard:getLeanTokenConfig",
    async (event): Promise<HarnessLeanTokenConfig> => {
      return getHarnessLeanTokenConfig({ scope: `${event.sender.id}:board-settings` })
    }
  )

  ipcMain.handle(
    "harnessBoard:saveDeployUnitMappings",
    async (_event, mappings: HarnessDeployUnitConfig[]): Promise<HarnessDeployUnitConfig[]> => {
      return saveHarnessDeployUnitMappings(mappings)
    }
  )

  ipcMain.handle(
    "harnessBoard:saveLeanTokenConfig",
    async (_event, input: HarnessLeanTokenConfig): Promise<HarnessLeanTokenConfig> => {
      return saveHarnessLeanTokenConfig(input)
    }
  )

  ipcMain.handle("harnessBoard:listKnowledgeBases", (): Promise<KnowledgeBaseListResult> => {
    return listKnowledgeBases()
  })

  ipcMain.handle("harnessBoard:refreshKnowledgeBases", (): Promise<KnowledgeBaseListResult> => {
    return refreshKnowledgeBases()
  })

  ipcMain.handle("harnessBoard:deleteKnowledgeBase", (_event, idKey: string): Promise<void> => {
    return deleteKnowledgeBase(idKey)
  })

  ipcMain.handle(
    "harnessBoard:prepareKnowledgeDeposition",
    (_event, projectId: string, targetId?: string) => {
      return prepareHarnessKnowledgeDeposition(projectId, targetId)
    }
  )

  ipcMain.handle(
    "harnessBoard:syncKnowledgeBase",
    async (event, idKey: string, login?: KnowledgeGitLogin): Promise<KnowledgeBaseSyncResult> => {
      if (login === undefined) return syncKnowledgeBase(idKey)
      if (
        !trustedTaskRenderer(event) ||
        !login ||
        typeof login.operationId !== "string" ||
        !login.operationId ||
        !["system", "terminal", "terminal-basic"].includes(login.mode)
      ) {
        throw new Error("请在知识库页面发起 Git 登录")
      }
      const controller = new AbortController()
      const cancel = (): void => controller.abort()
      const sender = event.sender
      const channel = "harnessBoard:cancelKnowledgeLogin"
      const cancelLogin = (request: IpcMainEvent, operationId: string): void => {
        if (request.senderFrame === sender.mainFrame && operationId === login.operationId) cancel()
      }
      const senderIpc = sender.ipc
      senderIpc.on(channel, cancelLogin)
      sender.once("destroyed", cancel)
      sender.once("render-process-gone", cancel)
      sender.once("did-navigate", cancel)
      try {
        return await syncKnowledgeBase(idKey, {
          mode: login.mode,
          repoUrl: login.repoUrl,
          parentHwnd: login.mode === "system" ? gitParentHwnd(event) : undefined,
          webContentsId: sender.id,
          signal: controller.signal
        })
      } finally {
        senderIpc.removeListener(channel, cancelLogin)
        sender.removeListener("destroyed", cancel)
        sender.removeListener("render-process-gone", cancel)
        sender.removeListener("did-navigate", cancel)
      }
    }
  )

  ipcMain.handle(
    "harnessBoard:getKnowledgePreview",
    async (event, idKey: string): Promise<HarnessKnowledgePreviewResult> => {
      ensureEnterpriseSenderCleanup(event)
      const normalizedId = typeof idKey === "string" ? idKey.trim().slice(0, 512) : ""
      if (!normalizedId) throw new Error("知识库 idKey 不能为空")
      const item = (await listKnowledgeBases()).knowledgeBases.find(
        (candidate) => candidate.idKey === normalizedId
      )
      if (!item) throw new Error("知识库配置不存在")
      if (!item.localValid) {
        return {
          exists: false,
          path: item.localPath,
          files: []
        }
      }
      const scope = `harness-knowledge:${event.sender.id}:${normalizedId}`
      return readKnowledgeBasePreviewInWorker(
        { idKey: item.idKey, name: item.name, path: item.localPath },
        scope
      )
    }
  )

  ipcMain.handle("harnessBoard:cancelKnowledgePreviewRequests", (event): void => {
    cancelHarnessKnowledgePreviewOwner(event.sender.id)
  })

  ipcMain.handle("harnessBoard:getDefaultProjectDirectoryPreview", (_event, projectId: string) =>
    getDefaultHarnessProjectDirectoryPreview(projectId)
  )

  ipcMain.handle("harnessBoard:selectProjectDirectory", async (event) => {
    const parent = BrowserWindow.fromWebContents(event.sender)
    const options = {
      title: "选择项目工作区文件夹",
      message: "请选择空文件夹，或新建一个文件夹作为项目工作区",
      properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">
    }
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return null
    const selectedPath = result.filePaths[0]
    if (path.dirname(selectedPath) === selectedPath) {
      throw new Error("请选择具体的项目文件夹，不能使用磁盘根目录")
    }
    return validateProjectDirectorySelection(selectedPath)
  })

  ipcMain.handle(
    "harnessBoard:createProject",
    async (_event, input: HarnessProjectCreateInput): Promise<HarnessProjectMetadata> => {
      const created = await createHarnessProject(input)
      // 立即补一次快照上报，避免新建项目要等下一轮 20 分钟定时扫描才出现在运营面板。
      // 尽力而为：内部已 try/catch，不抛错、不阻断创建结果返回。
      void reportProjectSnapshotNow(created.projectId)
      return created
    }
  )

  ipcMain.handle(
    "harnessBoard:searchEnterpriseProjects",
    async (
      _event,
      input: HarnessEnterpriseProjectSearchInput
    ): Promise<HarnessEnterpriseProjectSearchResult> => {
      return searchEnterpriseProjects(input)
    }
  )

  ipcMain.handle(
    "harnessBoard:verifyEnterpriseProjectCode",
    async (_event, projectCode: string): Promise<boolean> => {
      return verifyEnterpriseProjectCode(projectCode)
    }
  )

  ipcMain.handle(
    "harnessBoard:searchDeployUnits",
    async (_event, input: HarnessDeployUnitSearchInput): Promise<HarnessDeployUnitSearchResult> => {
      return searchDeployUnits(input)
    }
  )

  ipcMain.handle(
    "harnessBoard:queryPipelines",
    async (_event, input: HarnessPipelineQueryInput): Promise<HarnessPipelineQueryResult> => {
      return queryPipelines(input)
    }
  )

  ipcMain.handle(
    "harnessBoard:queryPipelineLabels",
    async (
      _event,
      input: HarnessPipelineLabelQueryInput
    ): Promise<HarnessPipelineLabelQueryResult> => {
      return queryPipelineLabels(input)
    }
  )

  ipcMain.handle(
    "harnessBoard:getEnterpriseProjectDetails",
    async (
      event,
      input: HarnessEnterpriseProjectDetailInput
    ): Promise<HarnessEnterpriseProjectDetailResult> => {
      ensureEnterpriseSenderCleanup(event)
      const lane = input.requestScope === "board-batch" ? "board-batch" : "selected-project"
      return getEnterpriseProjectDetails(input, {
        scope: enterpriseScope(event.sender.id, lane)
      })
    }
  )

  ipcMain.handle(
    "harnessBoard:getProjectReviews",
    async (event, input: HarnessProjectReviewInput): Promise<HarnessProjectReviewResult> => {
      ensureEnterpriseSenderCleanup(event)
      return getProjectReviews(input, {
        scope: enterpriseScope(event.sender.id, "reviews")
      })
    }
  )

  ipcMain.handle(
    "harnessBoard:getProjectRequirementCandidates",
    async (
      _event,
      input: HarnessProjectRequirementCandidatesInput
    ): Promise<HarnessProjectRequirementCandidatesResult> => {
      return getProjectRequirementCandidates(input)
    }
  )

  ipcMain.handle(
    "harnessBoard:cancelEnterpriseRequests",
    (event, requestedLane: "board-batch" | "selected-project" | "reviews"): void => {
      if (!["board-batch", "selected-project", "reviews"].includes(requestedLane)) return
      cancelHarnessEnterpriseRequestScope(enterpriseScope(event.sender.id, requestedLane))
    }
  )

  ipcMain.handle(
    "harnessBoard:createFeature",
    async (_event, input: HarnessFeatureCreateInput): Promise<HarnessFeatureCreateResult> => {
      const result = await createHarnessFeature(input)
      // 新建 feature 后立即补一次该项目的快照上报，让面板尽快反映新特性，无需等定时扫描。
      void reportProjectSnapshotNow(result.projectId)
      return result
    }
  )

  ipcMain.handle(
    "harnessBoard:updateFeatureDeployUnits",
    async (
      _event,
      input: HarnessFeatureDeployUnitUpdateInput
    ): Promise<HarnessFeatureDeployUnitBinding> => {
      return updateHarnessFeatureDeployUnits(input)
    }
  )

  ipcMain.handle(
    "harnessBoard:setFeatureImManagement",
    async (
      _event,
      input: HarnessFeatureImManagementUpdateInput
    ): Promise<HarnessFeatureDeployUnitBinding> => {
      if (input.enabled) builtinRobotManager.assertFeatureImManagementAvailable()
      return setHarnessFeatureImManagement(input.projectId, input.featureId, input.enabled)
    }
  )

  ipcMain.handle(
    "harnessBoard:ensureFeatureThreadImGrant",
    async (
      _event,
      input: HarnessFeatureThreadGrantInput
    ): Promise<HarnessFeatureThreadGrantResult> => materializeHarnessFeatureThreadGrant(input)
  )

  ipcMain.handle(
    "harnessBoard:validateManagedRunStart",
    async (_event, input: ManagedRunStartValidationInput): Promise<void> => {
      // Preflight only: startManagedRun repeats this gate inside the per-feature lock.
      await requireHarnessFeatureWorkspace(input.projectId, input.featureId)
      return managedRunController.validateStart(input)
    }
  )

  ipcMain.handle(
    "harnessBoard:startManagedRun",
    async (event, input: ManagedRunStartInput): Promise<ManagedRunSummary> => {
      const window = BrowserWindow.fromWebContents(event.sender)
      if (!window) throw new Error("没有可用的应用主窗口，无法开始托管")
      return managedRunController.start({
        ...input,
        delivery: createBrowserWindowAgentRunDelivery(window)
      })
    }
  )

  ipcMain.handle("harnessBoard:getActiveManagedRunSchedules", () =>
    managedRunScheduler.listActive()
  )

  ipcMain.handle(
    "harnessBoard:getManagedRunSchedule",
    (_event, projectId: string, featureId: string) => managedRunScheduler.get(projectId, featureId)
  )
  ipcMain.handle(
    "harnessBoard:scheduleManagedRun",
    async (_event, input: ManagedRunScheduleInput) => {
      await requireHarnessFeatureWorkspace(input.projectId, input.featureId)
      managedRunController.validateStart(input)
      return managedRunScheduler.create(input)
    }
  )
  ipcMain.handle(
    "harnessBoard:cancelManagedRunSchedule",
    (_event, input: ManagedRunScheduleIdentity) => managedRunScheduler.cancel(input)
  )
  ipcMain.handle(
    "harnessBoard:updateManagedRunSchedule",
    (_event, input: ManagedRunScheduleUpdateInput) => managedRunScheduler.reschedule(input)
  )

  ipcMain.handle(
    "harnessBoard:stopManagedRun",
    async (_event, input: ManagedRunStopInput): Promise<boolean> => {
      return managedRunController.stop(input)
    }
  )

  ipcMain.handle(
    "harnessBoard:getDynamicWorkflowConfig",
    async (_event, projectId: string): Promise<HarnessDynamicWorkflowConfig | null> => {
      return await getHarnessDynamicWorkflowConfig(projectId)
    }
  )

  ipcMain.handle(
    "harnessBoard:getPublicAgentmdDeployUnits",
    async (_event, projectId: string): Promise<string[]> => {
      return getHarnessProjectPublicAgentmdDeployUnits(projectId)
    }
  )

  ipcMain.handle(
    "harnessBoard:getLocalAgentmdDeployUnitMappings",
    async (_event, mappings: HarnessDeployUnitMapping[]): Promise<string[]> => {
      return getHarnessLocalAgentmdDeployUnitMappings(mappings)
    }
  )

  ipcMain.handle(
    "harnessBoard:updateProject",
    async (
      _event,
      payload: { projectId: string; input: HarnessProjectMetadataUpdateInput }
    ): Promise<HarnessProjectMetadata> => {
      const updated = await updateHarnessProjectMetadata(payload.projectId, payload.input)
      // 编辑元数据（如 projectFromLean 切换）后立即补一次快照上报，否则改动要等下一轮
      // 20 分钟定时扫描才刷到运营面板。尽力而为：内部已 try/catch，不抛错、不阻断返回。
      void reportProjectSnapshotNow(payload.projectId)
      return updated
    }
  )

  ipcMain.handle(
    "harnessBoard:archiveProject",
    async (_event, projectId: string): Promise<HarnessProjectMetadata> => {
      const archived = await archiveHarnessProject(projectId)
      // 归档后立即补一次快照上报，让面板尽快反映「已归档」状态变更，无需等定时扫描。
      void reportProjectSnapshotNow(projectId)
      return archived
    }
  )

  ipcMain.handle(
    "harnessBoard:deleteProject",
    async (_event, projectId: string): Promise<HarnessProjectMetadata> => {
      await assertHarnessProjectCanBeDeleted(projectId)
      const projectDirectory = getHarnessProjectRootPath(projectId)
      const deleted = await deleteHarnessProject(projectId)
      managedRunStore.removeProject(projectId, projectDirectory)
      managedRunScheduler.removeProject(projectId)
      // 项目本地删除后，后台清理其在 ES 中的 trace/event 文档，使其不再出现在运营面板统计中。
      // 尽力而为（fire-and-forget）：内网部分机器无法直连 ES/后端，清理失败不应阻断或回滚删除。
      void purgeProjectAnalytics(projectId)
        .then((result) => {
          console.log(`[HarnessBoard] purged analytics for deleted project ${projectId}:`, result)
        })
        .catch((e) => {
          console.error(
            `[HarnessBoard] purgeProjectAnalytics failed for deleted project ${projectId}:`,
            e
          )
        })
      return deleted
    }
  )

  ipcMain.handle(
    "harnessBoard:getProjectDetail",
    async (event, projectId: string): Promise<HarnessProjectDetailViewModel> => {
      ensureEnterpriseSenderCleanup(event)
      const watchScopeKey = `project:${projectId}`
      desireWatchScope(event.sender.id, watchScopeKey)
      activeSingleProjectScopeBySender.set(event.sender.id, watchScopeKey)
      const detail = await getHarnessProjectDetail(projectId, {
        scope: `harness-project-detail:${event.sender.id}:single`,
        maxResponseBytes: HARNESS_ADAPTER_DETAIL_MAX_IPC_BYTES
      })
      if (desiredWatchScopesBySender.get(event.sender.id)?.has(watchScopeKey)) {
        startHarnessWatchRefs(watchScopeKey, detail.project.projectRootPath, detail.watchRefs)
      }
      return detail
    }
  )

  ipcMain.handle(
    "harnessBoard:getProjectDetails",
    async (
      event,
      payload: string[] | { projectIds: string[]; watchRefs?: boolean }
    ): Promise<Record<string, HarnessProjectDetailViewModel>> => {
      const projectIds = Array.isArray(payload) ? payload : payload.projectIds
      if (projectIds.length > HARNESS_ADAPTER_DETAIL_MAX_PROJECTS_PER_BATCH) {
        throw new Error(
          `Harness project detail request exceeds ${HARNESS_ADAPTER_DETAIL_MAX_PROJECTS_PER_BATCH} projects`
        )
      }
      const shouldWatchRefs = Array.isArray(payload) ? true : payload.watchRefs !== false
      if (shouldWatchRefs) {
        ensureEnterpriseSenderCleanup(event)
        for (const projectId of projectIds) {
          desireWatchScope(event.sender.id, `project:${projectId}`)
        }
      }
      const details = await getHarnessProjectDetails(projectIds, {
        scope: `harness-project-detail:${event.sender.id}:batch`,
        maxResponseBytes: HARNESS_ADAPTER_DETAIL_MAX_IPC_BYTES
      })
      if (shouldWatchRefs) {
        for (const [projectId, detail] of Object.entries(details)) {
          const watchScopeKey = `project:${projectId}`
          if (desiredWatchScopesBySender.get(event.sender.id)?.has(watchScopeKey)) {
            startHarnessWatchRefs(watchScopeKey, detail.project.projectRootPath, detail.watchRefs)
          }
        }
      }
      return details
    }
  )

  ipcMain.handle("harnessBoard:stopWatchRefs", (event, scopeKey?: string): void => {
    if (
      typeof scopeKey === "string" &&
      scopeKey.length <= 4_096 &&
      /^(project:[^:]+|run:[^:]+:.+)$/.test(scopeKey)
    ) {
      stopDesiredWatchScope(event.sender.id, scopeKey)
      if (scopeKey.startsWith("project:")) {
        if (activeSingleProjectScopeBySender.get(event.sender.id) === scopeKey) {
          activeSingleProjectScopeBySender.delete(event.sender.id)
          cancelHarnessDetailRequestScope(`harness-project-detail:${event.sender.id}:single`)
        }
      } else if (activeRunScopeBySender.get(event.sender.id) === scopeKey) {
        activeRunScopeBySender.delete(event.sender.id)
        cancelHarnessDetailRequestScope(`harness-run-detail:${event.sender.id}`)
      }
      return
    }
    stopDesiredWatchScopesForSender(event.sender.id)
    stopAllHarnessWatchRefs()
    cancelHarnessDetailRequestScope(`harness-project-detail:${event.sender.id}:single`)
    cancelHarnessDetailRequestScope(`harness-project-detail:${event.sender.id}:batch`)
    cancelHarnessDetailRequestScope(`harness-run-detail:${event.sender.id}`)
    cancelHarnessDetailRequestScope(`harness-run-artifact-grant:${event.sender.id}`)
    cancelHarnessCatalogScope(`harness-dialog-tips:${event.sender.id}`)
    cancelEnterpriseSenderScopes(event.sender.id)
  })

  ipcMain.handle(
    "harnessBoard:getArchiveArtifactsOptions",
    (_event, projectId: string, slug: string) => getHarnessArchiveArtifactsOptions(projectId, slug)
  )
  ipcMain.handle("harnessBoard:archiveArtifacts", (_event, input: HarnessArchiveArtifactsInput) =>
    archiveHarnessArtifacts(input)
  )

  ipcMain.handle(
    "harnessBoard:getRunDetail",
    async (
      event,
      payload: { projectId: string; slug: string }
    ): Promise<HarnessRunDetailViewModel> => {
      ensureEnterpriseSenderCleanup(event)
      const watchScopeKey = `run:${payload.projectId}:${payload.slug}`
      desireWatchScope(event.sender.id, watchScopeKey)
      activeRunScopeBySender.set(event.sender.id, watchScopeKey)
      const stageVersion = getHarnessStageAttributionVersion(payload.projectId, payload.slug)
      const detail = await getHarnessRunDetail(payload.projectId, payload.slug, {
        scope: `harness-run-detail:${event.sender.id}`
      })
      // Feature-page refreshes already paid for an authoritative feature_status
      // query, so reuse that result instead of spawning another adapter lookup
      // before the next code generation.
      primeHarnessStageAttribution(
        payload.projectId,
        payload.slug,
        resolveHarnessRunDetailCurrentStage(detail),
        stageVersion
      )
      harnessStageWatches.remember(
        payload.projectId,
        payload.slug,
        detail.project.projectRootPath,
        detail.run.watchRefs
      )
      if (desiredWatchScopesBySender.get(event.sender.id)?.has(watchScopeKey)) {
        startHarnessWatchRefs(watchScopeKey, detail.project.projectRootPath, detail.run.watchRefs, {
          projectId: payload.projectId,
          featureSlug: payload.slug
        })
      }
      const artifactPreviewGrant = issueHarnessRunArtifactPreviewGrant(detail, event.sender.id)
      return artifactPreviewGrant
        ? {
            ...detail,
            artifactPreviewGrant: artifactPreviewGrant.grant,
            artifactPreviewGrantExpiresAt: artifactPreviewGrant.expiresAt
          }
        : detail
    }
  )

  ipcMain.handle(
    "harnessBoard:refreshRunArtifactGrant",
    async (
      event,
      input: HarnessRunArtifactGrantRefreshInput
    ): Promise<HarnessRunArtifactGrantRefreshResult> => {
      ensureEnterpriseSenderCleanup(event)
      const projectId = typeof input?.projectId === "string" ? input.projectId.trim() : ""
      const slug = typeof input?.slug === "string" ? input.slug.trim() : ""
      const filePath = typeof input?.filePath === "string" ? input.filePath.trim() : ""
      if (
        !projectId ||
        !slug ||
        !filePath ||
        projectId.length > 512 ||
        slug.length > 512 ||
        filePath.length > 32_768
      ) {
        return { success: false, error: "无效的产物授权续签请求" }
      }

      try {
        // This path runs only after the renderer observes an expired/near-expiry
        // capability. Re-read the authoritative run instead of extending a stale
        // allowlist indefinitely; no periodic polling is added to the project UI.
        const detail = await getHarnessRunDetail(projectId, slug, {
          scope: `harness-run-artifact-grant:${event.sender.id}`
        })
        if (detail.project.projectId !== projectId || detail.run.slug !== slug) {
          return { success: false, error: "产物所属项目或特性已变化，请刷新后重试" }
        }
        const refreshed = issueHarnessRunArtifactPreviewGrant(detail, event.sender.id)
        if (!refreshed) {
          return { success: false, error: "当前运行没有可预览的已生成产物" }
        }

        // The refreshed grant contains the full bounded current projection. An
        // exact resolve proves this particular stale UI row is still present,
        // exists on disk, and has not escaped through a symlink.
        const resolved = await resolveExternalFileReadGrant(
          refreshed.grant,
          event.sender.id,
          filePath
        )
        if ("error" in resolved) return { success: false, error: resolved.error }
        return { success: true, grant: refreshed.grant, expiresAt: refreshed.expiresAt }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "产物授权续签失败"
        }
      }
    }
  )

  ipcMain.handle(
    "harnessBoard:revealRunArtifact",
    async (
      event,
      input: HarnessRunArtifactRevealInput
    ): Promise<HarnessRunArtifactRevealResult> => {
      ensureEnterpriseSenderCleanup(event)
      if (!input || typeof input !== "object") {
        return { success: false, error: "无效的产物打开请求" }
      }
      const resolved = await resolveExternalFileReadGrant(
        input.grant,
        event.sender.id,
        input.filePath
      )
      if ("error" in resolved) return { success: false, error: resolved.error }
      shell.showItemInFolder(resolved.filePath)
      return { success: true }
    }
  )

  ipcMain.handle(
    "harnessBoard:getManagedRunEvents",
    async (
      _event,
      input: ManagedRunIdentity & { cursor?: ManagedRunEventCursor; limit?: number }
    ): Promise<ManagedRunEventsPage> => {
      return managedRunStore.listEvents(input, input.cursor, input.limit)
    }
  )

  ipcMain.handle(
    "harnessBoard:getManagedRuns",
    (_event, projectId: string, featureId: string): ManagedRunSummary[] =>
      managedRunStore.listFeatureRunSummaries(projectId, featureId)
  )

  ipcMain.handle(
    "harnessBoard:getLatestManagedRun",
    (_event, projectId: string, featureId: string): ManagedRunSummary | null =>
      managedRunStore.getLatestRun(projectId, featureId)
  )

  ipcMain.handle(
    "harnessBoard:skipNode",
    async (_event, input: HarnessSkipNodeInput): Promise<HarnessSkipNodeResult> => {
      return skipHarnessRunNode(input)
    }
  )

  ipcMain.handle(
    "harnessBoard:getDialogTips",
    async (event, payload: { projectId: string; slug: string }): Promise<string | null> => {
      ensureEnterpriseSenderCleanup(event)
      return buildHarnessFeatureDialogTips(payload.projectId, payload.slug, {
        scope: `harness-dialog-tips:${event.sender.id}`
      })
    }
  )

  ipcMain.handle("harnessBoard:cancelDialogTips", (event): void => {
    cancelHarnessCatalogScope(`harness-dialog-tips:${event.sender.id}`)
  })
}
