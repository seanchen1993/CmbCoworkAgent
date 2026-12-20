import {
  getJevDecisionMode,
  isJevDecisionMode,
  type JevDecisionMode
} from "../../shared/agent-runtime-limits"

export interface JevConnection {
  baseUrl: string
  apiKey: string
  model: string
}

export interface JevConfig extends JevConnection {
  mode: JevDecisionMode
}

export function getJevConfig(): JevConfig {
  const mode = process.env.CMB_JEV_MODE?.trim()
  return {
    ...getJevConnection(),
    mode: isJevDecisionMode(mode) ? mode : getJevDecisionMode()
  }
}

export function isJevConfigured(connection = getJevConnection()): boolean {
  return Boolean(connection.baseUrl && connection.apiKey)
}

export function getJevConnection(): JevConnection {
  const env = process.env
  return {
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
