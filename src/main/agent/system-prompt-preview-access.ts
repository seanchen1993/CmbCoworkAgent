import { getUserInfo } from "../storage"

const SYSTEM_PROMPT_PREVIEW_IDS_ENV = "VITE_SYSTEM_PROMPT_PREVIEW_YST_IDS"

function splitEnvIds(value: string | undefined): Set<string> {
  return new Set(
    String(value || "")
      .split(/[,\s;]+/)
      .map((id) => id.trim())
      .filter(Boolean)
  )
}

export function canPreviewSystemPrompt(): boolean {
  if (import.meta.env.DEV) return true
  let userInfo: ReturnType<typeof getUserInfo> = null
  try {
    userInfo = getUserInfo()
  } catch {
    userInfo = null
  }
  const ids = splitEnvIds(import.meta.env[SYSTEM_PROMPT_PREVIEW_IDS_ENV] as string | undefined)
  return [userInfo?.ystId, userInfo?.sapId].some((id) => Boolean(id?.trim() && ids.has(id.trim())))
}
