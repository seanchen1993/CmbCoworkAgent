import { parentPort, workerData } from "node:worker_threads"
import { writeFile } from "node:fs/promises"
import sharp from "sharp"

async function normalizeImage() {
  const { bytes, extension, tempPath, includeData, preview } = workerData
  const source = Buffer.from(bytes)
  sharp.concurrency(1)
  const decoder = sharp(source, { limitInputPixels: 16_000_000, failOn: "warning" })
  const meta = await decoder.metadata().catch((error: unknown) => {
    if (error instanceof Error && /input image exceeds pixel limit/i.test(error.message)) {
      throw new Error("图片像素超过本地安全上限（1600 万像素），请缩小图片后重试")
    }
    throw error
  })
  const expected = extension === ".jpg" || extension === ".jpeg" ? "jpeg" : extension.slice(1)
  if (meta.format !== expected || !meta.width || !meta.height ||
    Math.max(meta.width, meta.height) > 8192 || (meta.pages ?? 1) > 1)
    throw new Error("图片类型、帧数或尺寸不受支持")
  if (meta.format === "png") {
    for (let i = 8; i + 12 <= source.length; i += source.readUInt32BE(i) + 12) {
      if (source.toString("ascii", i + 4, i + 8) === "acTL") throw new Error("请选择静态 PNG")
    }
  }
  const edges = preview?.thumbnail ? [256, 192, 128] : preview
    ? [2048, 1536, 1024, 768, 512, 256] : [2048, 1536, 1024]
  for (const edge of edges) {
    const { data, info } = await decoder.clone().rotate()
      .resize(edge, edge, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 92 }).toBuffer({ resolveWithObject: true })
    if (data.length > (preview?.maxBytes ?? 2 * 1024 * 1024)) continue
    if (tempPath) await writeFile(tempPath, data, { flag: "wx", mode: 0o600 })
    return { width: info.width, height: info.height, normalizedBytes: data.byteLength, ...(includeData ? { data } : {}) }
  }
  throw new Error("图片压缩后仍超过发送上限")
}

// Electron can abort the entire process if a worker is terminated while the
// ESM loader is resolving its entry point. Do not begin a decode before the
// owner has had a chance to discard a request cancelled during startup.
parentPort?.once("message", () => {
  void normalizeImage().then(
    result => parentPort?.postMessage(result),
    error => parentPort?.postMessage({ error: error instanceof Error ? error.message : "图片解析失败" })
  )
})
parentPort?.postMessage("ready")
