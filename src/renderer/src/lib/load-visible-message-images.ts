import type { PreviewFigure, PreviewPixels } from "../../../shared/attachment-preview"

export type PixelReader = (query: PreviewPixels) => Promise<PreviewFigure[]>

/** Share pending reads inside one attachment or message. Completed pixels belong to the mounted view. */
export function sharePreviewReads(read: PixelReader): PixelReader {
  const pending = new Map<string, Promise<PreviewFigure[]>>()
  return query => {
    const key = JSON.stringify(query)
    const active = pending.get(key)
    if (active) return active
    const request = read(query).finally(() => pending.delete(key))
    pending.set(key, request)
    return request
  }
}

// A dense draft can legitimately show hundreds of tiny chips. Limit outstanding IPCs across galleries.
const lanes = Array.from({ length: 4 }, () => Promise.resolve())
let nextLane = 0
function scheduleThumbnail(run: () => Promise<void>) {
  const lane = nextLane
  nextLane = (lane + 1) % lanes.length
  lanes[lane] = lanes[lane].then(run, run)
}

/** Virtualized rows may be recycled while a thumbnail is queued or being decoded. */
export function loadVisibleMessageImages<T>(
  element: Element,
  read: () => Promise<T[]>,
  complete: (images: T[] | null) => void,
  rootMargin = "240px",
  thumbnail = false
): () => void {
  let active = true
  let started = false
  let visible = false
  let observer: IntersectionObserver | undefined
  const load = async () => {
    if (!active || !visible) {
      started = false
      return
    }
    observer?.disconnect()
    let images: T[] | null
    try {
      images = await read()
    } catch {
      images = null
    }
    if (active) complete(images)
  }
  const update = (intersects: boolean) => {
    visible = intersects
    if (!visible || !active || started) return
    started = true
    if (thumbnail) scheduleThumbnail(load)
    else void load()
  }
  if (typeof IntersectionObserver === "undefined") update(true)
  else {
    observer = new IntersectionObserver(entries => {
      if (entries.length) update(entries[entries.length - 1].isIntersecting)
    }, { rootMargin })
    observer.observe(element)
  }
  return () => {
    active = false
    observer?.disconnect()
  }
}
