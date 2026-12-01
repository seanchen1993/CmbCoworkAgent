import { parentPort, workerData } from "node:worker_threads"
import { InclusionProcessor } from "./processor"
import type { WorkerConfig, WorkerRequest } from "./protocol"

if (parentPort) {
  const port = parentPort
  const processor = new InclusionProcessor(workerData as WorkerConfig, (reply) =>
    port.postMessage(reply)
  )
  port.on("message", (message: WorkerRequest) => processor.receive(message))
}
