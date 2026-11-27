import { parentPort, workerData } from "node:worker_threads"
import { validateDataFiles } from "./validate"
import type { TreeManifest } from "./filesystem"

const request = workerData as {
  source: string
  payload: string
  target: string
  tree: TreeManifest
}
void validateDataFiles(request.source, request.payload, request.target, request.tree).then(
  () => parentPort!.postMessage({ ok: true }),
  (error: unknown) =>
    parentPort!.postMessage({
      ok: false,
      error:
        error instanceof SyntaxError
          ? "历史配置 JSON 无法解析"
          : error instanceof Error
            ? error.message
            : "离线校验失败"
    })
)
