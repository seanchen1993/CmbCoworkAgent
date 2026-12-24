import sharp from "sharp"
import { prepareOfficeDocument } from "../office-archive"
import { wordEmfBudget, type EmfRun } from "../word-emf-text"

// Replay only validated EMR_EXTTEXTOUTW commands from the visible crop. Do not
// pass an untrusted metafile to GDI, load embedded fonts or execute comments.
export async function renderWordEmf(
  bytes: Uint8Array, index: number, spent: Int32Array<SharedArrayBuffer>,
  chargeEntry: (size: number, media: boolean) => void, check: () => void
) {
  const runs: EmfRun[] = []
  const texts = new Map<number, string>()
  await prepareOfficeDocument(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length), {
    word: true, deferred: true, check, chargeEntry,
    wordLayer: { texts, reserve: wordEmfBudget(spent) },
    drawEmf: { index, visit: run => runs.push(run) }
  })
  check()
  // Do not publish partial output when a later record failed validation.
  if (!texts.has(index) || !runs.length) throw new Error("无法核实 EMF 裁剪区域")
  const [left, top, right, bottom] = runs[0].area
  const w = right - left, h = bottom - top
  const scale = Math.min(1, 2048 / Math.max(w, h))
  const width = Math.round(w * scale), height = Math.round(h * scale)
  if (width < 1 || height < 1 || runs.length > 1024) throw new Error("尺寸超限")
  const paths: string[] = []
  for (const run of runs) {
    check()
    const { color, advances, text, y } = run
    let x = run.x
    const fill = [color & 255, (color >> 8) & 255, (color >> 16) & 255].join(",")
    // EMF advances are UTF-16 units. Keep baselines and explicit spacing,
    // allowing the local font renderer to substitute unavailable glyphs.
    let offset = 0
    for (const glyph of text) {
      const value = glyph.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
      if (glyph.trim()) {
        const size = Math.max(1, Math.round(run.height * 0.88))
        paths.push(`<text x="${x - left}" y="${y - top}" font-size="${size}" fill="rgb(${fill})">${value}</text>`)
      }
      for (let i = 0; i < glyph.length; i++) x += advances[offset++]
    }
  }
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="white"/>${paths.join("")}</svg>`)
  const result = await sharp(svg, { limitInputPixels: 2048 * 2048, failOn: "warning" })
    .webp({ quality: 92 }).toBuffer()
  check()
  if (result.length > 2 * 1024 * 1024) throw new Error("尺寸超限")
  return result
}
