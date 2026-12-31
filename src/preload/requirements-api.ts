import { ipcRenderer } from "electron"

import type { RequirementRuntimeItem } from "../main/ipc/requirements"
import type { RequirementsApi } from "./requirements-api-types"

export const requirementsApi = {
  onIndexChanged: ((listener) => {
    const handler = () => listener()
    ipcRenderer.on("requirements:index-changed", handler)
    return () => ipcRenderer.removeListener("requirements:index-changed", handler)
  }) satisfies RequirementsApi["onIndexChanged"],
  list: (knownTopicIds?: string[]): Promise<RequirementRuntimeItem[]> => ipcRenderer.invoke("requirements:list", knownTopicIds),
  sidebarSession: (() => ipcRenderer.invoke("requirements:sidebar-session")) satisfies RequirementsApi["sidebarSession"],
  sidebarPage: ((query, session) => ipcRenderer.invoke("requirements:sidebar-page", query, session)) satisfies RequirementsApi["sidebarPage"],
  create: ((payload) => ipcRenderer.invoke("requirements:create", payload)) satisfies RequirementsApi["create"],
  getDesignSourceStatus: ((payload) => ipcRenderer.invoke("requirements:get-design-source-status", payload)) satisfies RequirementsApi["getDesignSourceStatus"],
  refreshDesignSource: ((payload) => ipcRenderer.invoke("requirements:refresh-design-source", payload)) satisfies RequirementsApi["refreshDesignSource"],
  getWorkDir: (): Promise<string | null> => ipcRenderer.invoke("requirements:get-work-dir"),
  createDesignWorkspace: (payload: { requirementId: string; title: string; workspacePath?: string }) =>
    ipcRenderer.invoke("requirements:create-design-workspace", payload) as Promise<{
      success: boolean
      workspacePath?: string | null
      error?: string
    }>,
  importHtml: (payload: { requirementId: string; title: string }) =>
    ipcRenderer.invoke("requirements:import-html", payload) as Promise<{
      success: boolean
      canceled?: boolean
      htmlFile?: string
      error?: string
    }>,
  deleteImportedHtml: (htmlFile: string) =>
    ipcRenderer.invoke("requirements:delete-imported-html", htmlFile) as Promise<{
      success: boolean
      error?: string
    }>,
  selectWorkDir: (): Promise<{ success: boolean; workDir?: string | null; error?: string }> =>
    ipcRenderer.invoke("requirements:select-work-dir"),
  delete: (reqId: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke("requirements:delete", reqId),
  openWorkDir: (reqId: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke("requirements:open-work-dir", reqId),
  getSourcePreview: (reqId: string) =>
    ipcRenderer.invoke("requirements:get-source-preview", reqId) as Promise<{
      success: boolean
      content?: string
      error?: string
    }>,
  attachThread: ((payload) => ipcRenderer.invoke("requirements:attach-thread", payload)) satisfies RequirementsApi["attachThread"],
  detachThread: (payload: { reqId: string; threadId: string }) =>
    ipcRenderer.invoke("requirements:detach-thread", payload) as Promise<{
      success: boolean
      requirement?: RequirementRuntimeItem
      error?: string
    }>,
  resetDevelopment: (reqId: string) =>
    ipcRenderer.invoke("requirements:reset-development", reqId) as Promise<{
      success: boolean
      requirement?: RequirementRuntimeItem
      threadIds?: string[]
      error?: string
    }>,
  beginManifestSync: (payload: { reqId: string; threadId: string; requestId: string }) =>
    ipcRenderer.invoke("requirements:begin-manifest-sync", payload) as Promise<{
      success: boolean
      error?: string
    }>,
  rename: (payload: { reqId: string; title: string; threadId?: string }) =>
    ipcRenderer.invoke("requirements:rename", payload) as Promise<{
      success: boolean
      requirement?: RequirementRuntimeItem
      threadUpdatedAt?: number
      error?: string
    }>,
  updateSystem: (payload: { reqId: string; systemId: string; domainSelection?: { domain: { id: string; type: "DIGITAL_PRODUCT" | "IT_GROUP" | "TROOP"; name: string }; epicRequirementCode?: string; epicRequirementTitle?: string } }) =>
    ipcRenderer.invoke("requirements:update-system", payload) as Promise<{
      success: boolean
      requirement?: RequirementRuntimeItem
      error?: string
    }>,
  saveDesignState: (payload: {
    reqId: string
    needDesign: "" | "0" | "1"
    functions: Array<{
      fr: string
      file: string
      htmlFile: string
      needDesign: "" | "0" | "1"
    }>
  }) =>
    ipcRenderer.invoke("requirements:save-design-state", payload) as Promise<{
      success: boolean
      requirement?: RequirementRuntimeItem
      manifestStatus?: "updated" | "missing" | "invalid"
      manifest?: RequirementRuntimeItem["prdManifest"]
      manifestError?: string
      error?: string
    }>,
  clearDesign: (payload: {
    reqId: string
    function?: { fr: string; file: string }
    functions?: Array<{ fr: string; file: string }>
  }) =>
    ipcRenderer.invoke("requirements:clear-design", payload) as Promise<{
      success: boolean
      requirement?: RequirementRuntimeItem
      manifest?: RequirementRuntimeItem["prdManifest"]
      error?: string
    }>,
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
  }) =>
    ipcRenderer.invoke("requirements:save-prd", payload) as Promise<{
      success: boolean
      requirement?: RequirementRuntimeItem
      error?: string
    }>,
  savePrdFile: (payload: { reqId: string; filePath: string; content: string }) =>
    ipcRenderer.invoke("requirements:save-prd-file", payload) as Promise<{
      success: boolean
      error?: string
    }>,
  uploadPrdAsset: (payload: {
    reqId: string
    prdFilePath: string
    fileName: string
    bytes: ArrayBuffer
  }) =>
    ipcRenderer.invoke("requirements:upload-prd-asset", payload) as Promise<{
      success: boolean
      relativePath?: string
      error?: string
    }>,
  readPrdImage: (payload: { reqId: string; filePath: string }) =>
    ipcRenderer.invoke("requirements:read-prd-image", payload) as Promise<{
      success: boolean
      bytes?: Uint8Array<ArrayBuffer>
      mimeType?: string
      error?: string
    }>,
  readPrdHtml: (payload: { reqId: string; filePath: string }) =>
    ipcRenderer.invoke("requirements:read-prd-html", payload) as Promise<{
      success: boolean
      content?: string
      error?: string
    }>,
  syncPrototypeToPrd: ((payload) => ipcRenderer.invoke("requirements:sync-prototype-to-prd", payload)) satisfies RequirementsApi["syncPrototypeToPrd"],
  getFunctionHtml: (payload: { workspacePath: string; requirementFilePath: string }) =>
    ipcRenderer.invoke("requirements:get-function-html", payload) as Promise<{
      success: boolean
      htmlFile?: string
      htmlId?: string
      error?: string
    }>,
  updateFunctionHtml: ((payload) => ipcRenderer.invoke("requirements:update-function-html", payload)) satisfies RequirementsApi["updateFunctionHtml"],
  syncManifest: ((payload) => ipcRenderer.invoke("requirements:sync-manifest", payload)) satisfies RequirementsApi["syncManifest"],
  saveFiles: (payload: {
    workspacePath: string
    requirementId: string
    source?: { filename: string; sourcePath?: string; content?: string }
    prd?: { filename: string; content: string }
  }): Promise<{ success: boolean; sourcePath?: string; prdPath?: string; error?: string }> =>
    ipcRenderer.invoke("requirements:save-files", payload) as Promise<{
      success: boolean
      sourcePath?: string
      prdPath?: string
      error?: string
    }>
} satisfies RequirementsApi
