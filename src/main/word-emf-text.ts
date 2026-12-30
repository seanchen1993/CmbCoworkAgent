export type WordTextLayer = {
  texts: Map<number, string>
  // Absence means replay an already verified projection without inflating again.
  reserve?: (size: number) => boolean
}

// One independent allowance per preview or per authorized desktop document.
// The desktop counter survives worker restarts and cancellations in the same turn.
export function wordEmfBudget(usage = new Int32Array(new SharedArrayBuffer(4))) {
  const limit = 256 * 1024 * 1024
  return (size: number) => {
    if (!Number.isSafeInteger(size) || size < 88 || size > 48 * 1024 * 1024) return false
    const used = Atomics.load(usage, 0)
    if (size > limit - used) return false
    return Atomics.compareExchange(usage, 0, used, used + size) === used
  }
}

type Rect = [number, number, number, number]

export type EmfRun = {
  area: Rect
  x: number
  y: number
  height: number
  color: number
  text: string
  advances: number[]
}

/** Only plain DrawingML crops. The same media part can be placed with different crops. */
export function wordPictureCrop(blip: Element): Rect | undefined {
  const fill = blip.parentNode as Element | null
  const ns = "http://schemas.openxmlformats.org/drawingml/2006/main"
  if (
    blip.namespaceURI !== ns ||
    blip.localName !== "blip" ||
    blip.firstChild ||
    fill?.localName !== "blipFill" ||
    fill.getElementsByTagNameNS(ns, "tile").length
  )
    return
  const picture = fill.parentNode as Element | null
  if (
    picture?.localName !== "pic" ||
    !picture.namespaceURI?.endsWith("/picture") ||
    picture.getElementsByTagNameNS(ns, "custGeom").length ||
    picture.getElementsByTagNameNS(ns, "effectLst").length ||
    picture.getElementsByTagNameNS(ns, "effectDag").length ||
    Array.from(picture.getElementsByTagNameNS(ns, "prstGeom")).some(
      (shape) => shape.getAttribute("prst") !== "rect"
    ) ||
    Array.from(picture.getElementsByTagNameNS(ns, "xfrm")).some(
      (transform) => transform.attributes.length
    )
  )
    return
  const rects = fill.getElementsByTagNameNS(ns, "srcRect")
  const stretch = fill.getElementsByTagNameNS(ns, "fillRect")
  if (
    rects.length !== 1 ||
    rects[0].parentNode !== fill ||
    stretch.length !== 1 ||
    stretch[0].parentNode?.parentNode !== fill ||
    stretch[0].attributes.length
  )
    return
  const edges = ["l", "t", "r", "b"].map((key) => rects[0].getAttribute(key) ?? "")
  if (!edges.every((value) => /^\d{1,5}$/.test(value))) return
  const [l, t, r, b] = edges.map(Number)
  if (l + r < 100000 && t + b < 100000) return [l, t, 100000 - r, 100000 - b]
  return undefined
}

const contains = (a: Rect, b: Rect) => b[0] >= a[0] && b[1] >= a[1] && b[2] < a[2] && b[3] < a[3]

/** Read only complete horizontal Unicode runs in a cropped text-only region.
 * Never replay GDI, load fonts, interpret comments or extract the whole page.
 * Unsupported mapping, painting or clipping falls back to a local placeholder. */
export function croppedEmfText(
  bytes: Buffer, crop: Rect, draw?: (run: EmfRun) => void
): string | undefined {
  const int = (at: number) => bytes.readInt32LE(at)
  const rect = (at: number): Rect => [int(at), int(at + 4), int(at + 8), int(at + 12)]
  if (
    bytes.length < 88 ||
    int(0) !== 1 ||
    int(4) < 88 ||
    int(40) !== 0x464d4520 ||
    int(48) !== bytes.length ||
    int(52) < 2 ||
    int(52) > 8192 ||
    int(24) ||
    int(28)
  )
    return
  // Frame is in hundredths of a millimetre, record coordinates are device pixels.
  const [width, height, mmW, mmH] = rect(72)
  if ([width, height, mmW, mmH].some((v) => v <= 0 || v > 1000000)) return
  const w = (int(32) * width) / (100 * mmW),
    h = (int(36) * height) / (100 * mmH)
  if (w <= 0 || h <= 0 || Math.abs(width - w) > 1 || Math.abs(height - h) > 1) return
  const area = crop.map((v, i) => Math.round((v * (i % 2 ? h : w)) / 100000)) as Rect
  let clip: Rect = [0, 0, width, height]
  let transparent = false
  let aligned = false
  let color = 0
  const stack: { clip: Rect; transparent: boolean; aligned: boolean; color: number }[] = []
  let baseline: number | undefined
  let lineBottom = -1,
    previousBottom = -1,
    right = -1,
    lastStep = 0
  let text = "",
    count = 0
  for (let p = 0; p < bytes.length; ) {
    if (++count > int(52) || p + 8 > bytes.length) return
    const type = int(p),
      size = int(p + 4)
    if (size < 8 || size % 4 || p + size > bytes.length) return
    switch (type) {
      case 1:
        if (p) return
        break
      case 9: // window extent
        if (size < 16 || int(p + 8) !== width || int(p + 12) !== height) return
        break
      case 10:
        if (size < 16 || int(p + 8) || int(p + 12)) return
        break
      case 18: // SETBKMODE: an opaque run could erase earlier text.
        if (size !== 12 || int(p + 8) !== 1) return
        transparent = true
        break
      case 22:
        if (size !== 12 || int(p + 8) !== 24) return
        aligned = true
        break
      case 33:
        if (size !== 8) return
        stack.push({ clip, transparent, aligned, color })
        break
      case 34:
        if (size < 12 || int(p + 8) !== -1 || !stack.length) return
        ;({ clip, transparent, aligned, color } = stack.pop()!)
        break
      case 30: {
        if (size < 24) return
        const [l, t, r, b] = rect(p + 8)
        clip = [
          Math.max(clip[0], l),
          Math.max(clip[1], t),
          Math.min(clip[2], r),
          Math.min(clip[3], b)
        ]
        break
      }
      case 76:
      case 81:
      case 84: {
        if (size < (type === 76 ? 100 : type === 81 ? 80 : 76)) return
        const bounds = rect(p + 8)
        const [l, t, r, b] = bounds
        if (l > r || t > b) return
        if (r < area[0] || b < area[1] || l >= area[2] || t >= area[3]) break
        // EMR_EXTTEXTOUTW with explicit per-character advances and ETO_CLIPPED.
        if (
          type !== 84 ||
          !aligned ||
          !contains(area, bounds) ||
          !contains(clip, bounds) ||
          int(p + 52) !== 4 ||
          !contains(rect(p + 56), bounds) ||
          int(p + 36) !== l
        )
          return
        const y = int(p + 40),
          n = int(p + 44),
          offset = int(p + 48),
          dx = int(p + 72)
        if (
          y < t ||
          y > b ||
          n <= 0 ||
          text.length + n + Number(baseline !== undefined && y !== baseline) > 8192 ||
          offset < 76 ||
          offset % 2 ||
          dx < offset + 2 * n ||
          dx % 4 ||
          dx + 4 * n > size
        )
          return
        // Accept a small transparent kerning adjustment, never a second pass
        // over the same glyphs. Each new line must start below the previous one.
        if (baseline !== undefined && y !== baseline) {
          previousBottom = lineBottom
          right = -1
        }
        if (t <= previousBottom) return
        const overlap = right + 1 - l
        if (overlap > 0 && (!transparent || overlap * 10 > Math.min(lastStep, int(p + dx)))) return
        let end = l
        for (let i = 0; i < n; i++) {
          const step = int(p + dx + 4 * i)
          if (step <= 0) return
          lastStep = step
          end += step
        }
        if (end !== r + 1) return
        const run = bytes.toString("utf16le", p + offset, p + offset + 2 * n)
        if (/[\p{Cc}\p{Cs}]/u.test(run)) return
        if (draw) {
          const advances = Array.from({ length: n }, (_, i) => int(p + dx + 4 * i))
          draw({ area, x: l, y, height: b - t + 1, color, text: run, advances })
        }
        right = r
        lineBottom = Math.max(lineBottom, b)
        if (baseline !== undefined && y !== baseline) text += "\n"
        text += run
        baseline = y
        break
      }
      case 82: // Reject rotated and vertical fonts rather than misplacing text.
        if (size < 104 || int(p + 20) || int(p + 24)) return
        break
      case 13:
        if (size !== 16) return
        break
      case 39:
        if (size !== 24) return
        break
      case 70: // Only validate the comment envelope. Never interpret its payload.
        if (size < 12 || bytes.readUInt32LE(p + 8) > size - 12) return
        break
      case 24:
        if (size !== 12) return
        color = int(p + 8)
        break
      case 21:
      case 25:
      case 37:
      case 40:
      case 98:
        if (size !== 12) return
        break
      case 14:
        if (size < 20 || bytes.readUInt32LE(p + size - 4) !== size) return
        return p + size === bytes.length && count === int(52) && !stack.length && text.trim()
          ? text
          : undefined
      default:
        return
    }
    p += size
  }
  return undefined
}
