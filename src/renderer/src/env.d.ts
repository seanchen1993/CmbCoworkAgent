/// <reference types="vite/client" />

declare const __APP_VERSION__: string

declare module "virtual:design-canvas-vector-preview-runtime" {
  const source: string
  export default source
}

interface ImportMetaEnv {
  readonly VITE_QUALITY_CONS_SERVICE_URL?: string
  readonly VITE_APP_DOWNLOAD_URL?: string
  readonly VITE_BROWSER_GUIDE_URL?: string
  readonly VITE_REQUIREMENT_GUIDE_URL?: string
  readonly VITE_DESIGN_GUIDE_URL?: string
  readonly VITE_BROWSER_EXTENSION_DOWNLOAD_URL?: string
  readonly VITE_MMJ_CDN_URL?: string
  readonly VITE_CONSOLE_LOG_DEFAULT_ON?: string
  readonly VITE_PLUGIN_TEMPLATE_ZIP_DOWNLOAD_URL?: string
  readonly VITE_OPEN_ASSISTANT_HUB_GATEWAY_URL?: string
  readonly VITE_LEANSTAR_REVIEW_GATEWAY_URL?: string
  readonly VITE_DELIVERY_PLANNING_BASE_URL?: string
  readonly VITE_ZZJ_WEB_URL: string
  readonly VITE_JUMP_RECORD_SKILL_URL?: string
  readonly VITE_PROJECT_MODE_AGENT_TEAM_ENABLED?: string
  readonly VITE_PROJECT_ANALYSIS_AGENT_ENABLED?: string
  readonly VITE_BUILTIN_ROBOT_DEBUG_YST_IDS?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
