import type { CanvasBounds } from "../../../../shared/design-canvas"

export function locateCanvasSpace(
  occupied: readonly CanvasBounds[],
  width: number,
  height: number,
  padding = 48
): { x: number; y: number } | null {
  const usable = occupied.filter(
    (box) =>
      [box.x, box.y, box.width, box.height].every(Number.isFinite) &&
      box.width >= 0 &&
      box.height >= 0
  )
  let right = 0
  let bottom = 0
  for (const box of usable) {
    right = Math.max(right, box.x + box.width + padding)
    bottom = Math.max(bottom, box.y + box.height + padding)
  }
  const sorted = usable.sort((a, b) => a.y - b.y || a.x - b.x).slice(0, 64)
  const candidates = [
    { x: 0, y: 0 },
    ...sorted.flatMap((box) => [
      { x: Math.max(0, Math.ceil(box.x + box.width + padding)), y: Math.max(0, Math.floor(box.y)) },
      { x: Math.max(0, Math.floor(box.x)), y: Math.max(0, Math.ceil(box.y + box.height + padding)) }
    ]),
    { x: Math.ceil(right), y: 0 },
    { x: 0, y: Math.ceil(bottom) }
  ]
  return (
    candidates.find(
      ({ x, y }) =>
        x <= 100_000 &&
        y <= 100_000 &&
        usable.every(
          (box) =>
            x >= box.x + box.width + padding ||
            x + width + padding <= box.x ||
            y >= box.y + box.height + padding ||
            y + height + padding <= box.y
        )
    ) ?? null
  )
}
