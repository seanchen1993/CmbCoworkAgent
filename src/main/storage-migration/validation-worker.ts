import { parentPort, workerData } from "node:worker_threads"
import { performStorageValidation, type ValidationRequest } from "./validate"

void performStorageValidation(workerData as ValidationRequest).then(
  (value) => parentPort!.postMessage({ ok: true, value }),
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
