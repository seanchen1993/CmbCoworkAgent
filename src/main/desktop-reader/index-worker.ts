import { createHash } from "node:crypto"
import { parentPort } from "node:worker_threads"
import {
  parseSourceProjection,
  ProjectionBudget,
  projectionLimit
} from "../attachment-reader/index-source"
import { FILE_ATTACHMENT_PARSE_TIMEOUT_MS } from "../file-attachment-parser/protocol"
import { projectionDigest, type IndexRequest, type IndexResponse } from "./index-projection"

const budget = new ProjectionBudget()
const port = parentPort!

async function index({ name, bytes }: IndexRequest) {
  try {
    const deadline = performance.now() + FILE_ATTACHMENT_PARSE_TIMEOUT_MS
    const sha256 = createHash("sha256").update(bytes).digest("hex")
    const risks: string[] = []
    let textComplete = false
    const parsed = await parseSourceProjection(name, bytes, sha256, {
      budget,
      desktopCoverage(complete) { textComplete = complete },
      check() {
        if (performance.now() > deadline) throw new Error("timeout")
      },
      risk(kind) {
        risks.push(
          kind === "pdf"
            ? "PDF 文字层可能包含页面上不可见的文字。"
            : "幻灯片使用未裁剪的嵌入原图，可能包含裁剪区域之外的内容。"
        )
      }
    })
    parsed.missing.push(...risks)
    // Sharp buffers may be marked untransferable. Move only exact-sized owned buffers.
    const transfers = parsed.figures.map((figure) => {
      const webp = Uint8Array.from(figure.webp)
      figure.webp = webp
      return webp.buffer
    })
    const projection = { ...parsed, name, sha256 }
    const digest = projectionDigest(projection)
    port.postMessage({ projection, digest, textComplete } satisfies IndexResponse, transfers)
    port.once("message", index)
  } catch (error) {
    const limit = error instanceof Error && error.message === projectionLimit
    port.postMessage({ error: limit ? "limit" : "invalid" } satisfies IndexResponse)
  }
}

port.once("message", index)
