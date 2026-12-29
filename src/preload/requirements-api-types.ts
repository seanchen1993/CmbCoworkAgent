import type { SidebarQuery } from "../shared/chat-sidebar"
import type { ThreadSummaryPage } from "../main/types"
import type {
  BindRequirementDesignPrototypeRequest, CreateRequirementDesignSourceRequest, DesignRequirementPageSummary,
  DesignRequirementSourceErrorCode, RefreshRequirementDesignSourceRequest, RequirementDesignSourceStatusRequest,
  RequirementDesignSourceStatusResult, SyncBoundRequirementDesignPrototypeRequest
} from "../shared/requirement-design-source"
import type { RequirementRuntimeItem } from "../main/ipc/requirements"

type RequirementResult = {
  success: boolean
  requirement?: RequirementRuntimeItem
  error?: string
  code?: DesignRequirementSourceErrorCode
}

type RequirementManifestResult = RequirementResult & {
  manifest?: RequirementRuntimeItem["prdManifest"]
  manifestHash?: string
}

export interface RequirementsApi {
  onIndexChanged: (listener: () => void) => () => void
  list: (knownTopicIds?: string[]) => Promise<RequirementRuntimeItem[]>
  sidebarSession: () => Promise<string>
  sidebarPage: (query: SidebarQuery, session: string) => Promise<ThreadSummaryPage>
  create: (payload: {
    creationEntry?: "draft" | "local"
    systemId: string
    domainSelection?: { domain: { id: string; type: "DIGITAL_PRODUCT" | "IT_GROUP" | "TROOP"; name: string }; epicRequirementCode?: string; epicRequirementTitle?: string }
    title: string
    workDir: string
    allowedSkillNames?: string[]
    source: {
      type: "file" | "text" | "link"
      fileName: string
      sourcePath?: string
      url?: string
      content?: string
      bytes?: ArrayBuffer
      initialDescription?: string
      skillInstructions?: string
      attachments?: Array<{ fileName: string; bytes: ArrayBuffer }>
      backgroundUrls?: string[]
      design?: CreateRequirementDesignSourceRequest
    }
  }) => Promise<RequirementResult & { generationId?: string; existingRequirementIds?: string[] }>
  getDesignSourceStatus: (payload: RequirementDesignSourceStatusRequest) => Promise<RequirementDesignSourceStatusResult>
  refreshDesignSource: (payload: RefreshRequirementDesignSourceRequest) => Promise<
    RequirementResult & { generationId?: string; draft?: string; pages?: DesignRequirementPageSummary[] }
  >
  getWorkDir: () => Promise<string | null>
  createDesignWorkspace: (payload: { requirementId: string; title: string; workspacePath?: string }) => Promise<{
    success: boolean
    workspacePath?: string | null
    error?: string
  }>
  importHtml: (payload: { requirementId: string; title: string }) => Promise<{
    success: boolean
    canceled?: boolean
    htmlFile?: string
    error?: string
  }>
  deleteImportedHtml: (htmlFile: string) => Promise<{ success: boolean; error?: string }>
  selectWorkDir: () => Promise<{ success: boolean; workDir?: string | null; error?: string }>
  delete: (reqId: string) => Promise<{ success: boolean; error?: string }>
  openWorkDir: (reqId: string) => Promise<{ success: boolean; error?: string }>
  getSourcePreview: (reqId: string) => Promise<{
    success: boolean
    content?: string
    error?: string
  }>
  attachThread: (payload: {
    reqId: string
    threadId: string
    development?: boolean
    bindDesignGenerationId?: string
  }) => Promise<RequirementResult>
  detachThread: (payload: { reqId: string; threadId: string }) => Promise<RequirementResult>
  resetDevelopment: (reqId: string) => Promise<
    RequirementResult & {
      threadIds?: string[]
    }
  >
  beginManifestSync: (payload: { reqId: string; threadId: string; requestId: string }) => Promise<{
    success: boolean
    error?: string
  }>
  rename: (payload: { reqId: string; title: string; threadId?: string }) => Promise<RequirementResult & { threadUpdatedAt?: number }>
  updateSystem: (payload: { reqId: string; systemId: string; domainSelection?: { domain: { id: string; type: "DIGITAL_PRODUCT" | "IT_GROUP" | "TROOP"; name: string }; epicRequirementCode?: string; epicRequirementTitle?: string } }) => Promise<RequirementResult>
  saveDesignState: (payload: {
    reqId: string
    needDesign: "" | "0" | "1"
    functions: Array<{
      fr: string
      file: string
      htmlFile: string
      needDesign: "" | "0" | "1"
    }>
  }) => Promise<
    RequirementManifestResult & {
      manifestStatus?: "updated" | "missing" | "invalid"
      manifestError?: string
    }
  >
  clearDesign: (payload: {
    reqId: string
    function?: { fr: string; file: string }
    functions?: Array<{ fr: string; file: string }>
  }) => Promise<RequirementManifestResult>
  savePrd: (payload: {
    reqId: string
    version: string
    modules: Array<{
      moduleId: string
      name: string
      content: string
      description?: string
      keywords?: string[]
    }>
  }) => Promise<RequirementResult>
  savePrdFile: (payload: {
    reqId: string
    filePath: string
    content: string
  }) => Promise<{ success: boolean; error?: string }>
  uploadPrdAsset: (payload: {
    reqId: string
    prdFilePath: string
    fileName: string
    bytes: ArrayBuffer
  }) => Promise<{
    success: boolean
    relativePath?: string
    error?: string
  }>
  readPrdImage: (payload: { reqId: string; filePath: string }) => Promise<{
    success: boolean
    bytes?: Uint8Array<ArrayBuffer>
    mimeType?: string
    error?: string
  }>
  readPrdHtml: (payload: { reqId: string; filePath: string }) => Promise<{
    success: boolean
    content?: string
    error?: string
  }>
  syncPrototypeToPrd: (payload: {
    reqId: string
    prdFilePath: string
    prototypeFilePath: string
    workspacePath: string
  } | SyncBoundRequirementDesignPrototypeRequest) => Promise<{
    success: boolean
    relativePath?: string
    sourceRevision?: "live" | "snapshot"
    error?: string
    code?: DesignRequirementSourceErrorCode
  }>
  getFunctionHtml: (payload: { workspacePath: string; requirementFilePath: string }) => Promise<{
    success: boolean
    htmlFile?: string
    htmlId?: string
    error?: string
  }>
  updateFunctionHtml: (payload: {
    reqId: string
    workspacePath: string
    requirementFilePath: string
    requirementFilePaths?: string[]
    htmlFile?: string
    htmlId: string
    fullPrd?: boolean
  } | BindRequirementDesignPrototypeRequest) => Promise<RequirementManifestResult & {
    htmlFile?: string
    htmlId?: string
    prototypeDesignPageKey?: string
  }>
  syncManifest: (payload: {
    reqId: string
    manifest: unknown
    threadId?: string
    requestId?: string
  }) => Promise<RequirementManifestResult>
  saveFiles: (payload: {
    workspacePath: string
    requirementId: string
    source?: { filename: string; sourcePath?: string; content?: string }
    prd?: { filename: string; content: string }
  }) => Promise<{ success: boolean; sourcePath?: string; prdPath?: string; error?: string }>
}
