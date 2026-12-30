import { parentPort } from "node:worker_threads"
import {
  readBotProjectPage, readBotBoardProjects, findBotProjectDirectory,
  readHarnessCatalogPage,
  readHarnessDialogTips,
  readHarnessLeanToken,
  readHarnessProjectContexts,
  readSidebarFeatureCreationTimes
} from "./catalog-reader"
import type { HarnessCatalogWorkerRequest, HarnessCatalogWorkerResponse } from "./catalog-protocol"

const workerPort = parentPort
if (!workerPort) throw new Error("Harness catalog worker requires a parent port")

workerPort.on("message", async (request: HarnessCatalogWorkerRequest) => {
  if (request.type === "shutdown") {
    workerPort.postMessage({ type: "shutdown-complete" } satisfies HarnessCatalogWorkerResponse)
    return
  }
  try {
    if (request.type === "bot-board-projects") {
      const result = readBotBoardProjects(request.projectStorePath, request.ids)
      workerPort.postMessage({ type: "bot-catalog-result", requestId: request.requestId, ok: true, result } satisfies HarnessCatalogWorkerResponse)
      return
    }
    if (request.type === "bot-project-page" || request.type === "bot-project-directory") {
      const result = request.type === "bot-project-page"
        ? readBotProjectPage(request.projectStorePath, request.pluginStorePath, request.input)
        : await findBotProjectDirectory(request.projectStorePath, request.path)
      workerPort.postMessage({ type: "bot-catalog-result", requestId: request.requestId, ok: true, result } satisfies HarnessCatalogWorkerResponse)
      return
    }
    if (request.type === "read-sidebar-feature-times") {
      if (Atomics.load(new Int32Array(request.cancelBuffer), 0)) return
      workerPort.postMessage({
        type: "read-sidebar-feature-times-result",
        requestId: request.requestId,
        ok: true,
        result: readSidebarFeatureCreationTimes(request.featureBindingStorePath)
      } satisfies HarnessCatalogWorkerResponse)
      return
    }
    if (request.type === "read-dialog-tips") {
      const result = readHarnessDialogTips(
        request.projectStorePath,
        request.pluginStorePath,
        request.leanTokenStorePath,
        request.projectId,
        request.slug,
        request.maxResponseBytes,
        new Int32Array(request.cancelBuffer)
      )
      workerPort.postMessage({
        type: "read-dialog-tips-result",
        requestId: request.requestId,
        ok: true,
        result
      } satisfies HarnessCatalogWorkerResponse)
      return
    }
    if (request.type === "read-lean-token") {
      const result = readHarnessLeanToken(
        request.leanTokenStorePath,
        request.maxResponseBytes,
        new Int32Array(request.cancelBuffer)
      )
      workerPort.postMessage({
        type: "read-lean-token-result",
        requestId: request.requestId,
        ok: true,
        result
      } satisfies HarnessCatalogWorkerResponse)
      return
    }
    if (request.type === "read-project-contexts") {
      const result = readHarnessProjectContexts(
        request.projectStorePath,
        request.pluginStorePath,
        request.projectIds,
        request.maxResponseBytes,
        new Int32Array(request.cancelBuffer),
        request.featureSlug && request.featureBindingStorePath
          ? {
              featureSlug: request.featureSlug,
              featureBindingStorePath: request.featureBindingStorePath
            }
          : undefined,
        request.leanTokenStorePath
      )
      workerPort.postMessage({
        type: "read-project-contexts-result",
        requestId: request.requestId,
        ok: true,
        result
      } satisfies HarnessCatalogWorkerResponse)
      return
    }
    const result = readHarnessCatalogPage(
      request.projectStorePath,
      request.pluginStorePath,
      request.input,
      request.maxResponseBytes,
      new Int32Array(request.cancelBuffer)
    )
    workerPort.postMessage({
      type: "read-page-result",
      requestId: request.requestId,
      ok: true,
      result
    } satisfies HarnessCatalogWorkerResponse)
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error(String(error))
    const code = (normalized as Error & { code?: unknown }).code
    workerPort.postMessage({
      type: request.type === "bot-project-page" || request.type === "bot-project-directory" || request.type === "bot-board-projects" ? "bot-catalog-result" : `${request.type}-result`,
      requestId: request.requestId,
      ok: false,
      error: {
        message: normalized.message,
        ...(normalized.stack ? { stack: normalized.stack } : {}),
        ...(typeof code === "string" ? { code } : {})
      }
    } satisfies HarnessCatalogWorkerResponse)
  }
})
