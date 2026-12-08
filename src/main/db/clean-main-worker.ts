import { parentPort, workerData } from "node:worker_threads"
import { certifyClosedMainDatabase } from "./native-sqlite-adapter"

const { path, transaction } = workerData as { path: string; transaction: string }
parentPort!.postMessage(certifyClosedMainDatabase(path, transaction))
