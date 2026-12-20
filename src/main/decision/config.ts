import {
  getJevDecisionMode,
  isJevDecisionMode,
  type JevDecisionMode
} from "../../shared/agent-runtime-limits"

export interface JevConfig {
  mode: JevDecisionMode
  baseUrl: string
  apiKey: string
  model: string
}

export function getJevConfig(): JevConfig {
  const env = process.env
  const mode = env.CMB_JEV_MODE?.trim()
  return {
    mode: isJevDecisionMode(mode) ? mode : getJevDecisionMode(),
    baseUrl:
      env.CMB_JEV_BASE_URL?.trim() ||
      env.MAIN_VITE_JEV_BASE_URL?.trim() ||
      import.meta.env?.MAIN_VITE_JEV_BASE_URL?.trim() ||
      "",
    apiKey:
      env.CMB_JEV_API_KEY?.trim() ||
      env.MAIN_VITE_JEV_API_KEY?.trim() ||
      import.meta.env?.MAIN_VITE_JEV_API_KEY?.trim() ||
      "",
    model:
      env.CMB_JEV_MODEL?.trim() ||
      env.MAIN_VITE_JEV_MODEL?.trim() ||
      import.meta.env?.MAIN_VITE_JEV_MODEL?.trim() ||
      "jev-1.13.0"
  }
}
