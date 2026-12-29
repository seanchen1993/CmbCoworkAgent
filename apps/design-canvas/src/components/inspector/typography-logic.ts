import type { SceneNode, StyleRun } from "@open-pencil/scene-graph"

export function parseFontVariations(raw: string): SceneNode["fontVariations"] | undefined {
  if (!raw.trim()) return []
  try {
    const value: unknown = JSON.parse(raw)
    return Array.isArray(value) && value.length <= 64 && value.every((item) =>
      item && typeof item === "object" && typeof (item as { axis?: unknown }).axis === "string" &&
      (item as { axis: string }).axis.length > 0 && (item as { axis: string }).axis.length <= 8 &&
      typeof (item as { value?: unknown }).value === "number" && Number.isFinite((item as { value: number }).value)
    ) ? value.map((item) => ({ axis: (item as { axis: string }).axis, value: (item as { value: number }).value })) : undefined
  } catch { return undefined }
}

export function parseFontFeatures(raw: string): SceneNode["fontFeatures"] | undefined {
  if (!raw.trim()) return []
  try {
    const value: unknown = JSON.parse(raw)
    return Array.isArray(value) && value.length <= 128 && value.every((item) =>
      item && typeof item === "object" && typeof (item as { tag?: unknown }).tag === "string" &&
      (item as { tag: string }).tag.length > 0 && (item as { tag: string }).tag.length <= 32 &&
      typeof (item as { enabled?: unknown }).enabled === "boolean"
    ) ? value.map((item) => ({ tag: (item as { tag: string }).tag, enabled: (item as { enabled: boolean }).enabled })) : undefined
  } catch { return undefined }
}

export function updateStyleRun(
  runs: readonly StyleRun[],
  index: number,
  patch: Partial<StyleRun["style"]>
): StyleRun[] {
  if (!Number.isSafeInteger(index) || index < 0 || index >= runs.length)
    return runs.map((run) => ({ ...run, style: { ...run.style } }))
  return runs.map((run, runIndex) =>
    runIndex === index ? { ...run, style: { ...run.style, ...patch } } : { ...run, style: { ...run.style } }
  )
}

export function parseStyleRunJson<T>(raw: string, valid: (value: unknown) => value is T): T | undefined {
  try {
    const value: unknown = JSON.parse(raw)
    return valid(value) ? value : undefined
  } catch {
    return undefined
  }
}

export function isFontVariations(value: unknown): value is NonNullable<StyleRun["style"]["fontVariations"]> {
  return Array.isArray(value) && value.length <= 64 && value.every((item) =>
    item && typeof item === "object" && typeof (item as { axis?: unknown }).axis === "string" &&
    typeof (item as { value?: unknown }).value === "number" && Number.isFinite((item as { value: number }).value)
  )
}

export function isFontFeatures(value: unknown): value is NonNullable<StyleRun["style"]["fontFeatures"]> {
  return Array.isArray(value) && value.length <= 128 && value.every((item) =>
    item && typeof item === "object" && typeof (item as { tag?: unknown }).tag === "string" &&
    typeof (item as { enabled?: unknown }).enabled === "boolean"
  )
}
