/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly MAIN_VITE_DECISION_MODEL_UAT_BASE_URL?: string
  readonly MAIN_VITE_DECISION_MODEL_UAT_API_KEY?: string
  readonly MAIN_VITE_IDLE_MODEL_PROD_BASE_URL?: string
  readonly MAIN_VITE_IDLE_MODEL_PROD_API_KEY?: string
  readonly MAIN_VITE_IDLE_MODEL_UAT_BASE_URL?: string
  readonly MAIN_VITE_IDLE_MODEL_UAT_API_KEY?: string
  readonly VITE_UNIFIED_IM_GATEWAY_WS_URL?: string
  readonly MAIN_VITE_IM_DIRECTORY_HTTP_URL?: string
  readonly MAIN_VITE_IM_DIRECTORY_ST_HTTP_URL?: string
  readonly VITE_API_BASE_URL?: string
  readonly VITE_QUALITY_CONS_SERVICE_URL?: string
  readonly VITE_ENTERPRISE_PROJECT_QUERY_URL?: string
  readonly VITE_ENTERPRISE_PROJECT_LIST?: string
  readonly VITE_DEPLOY_UNIT_QUERY_URL?: string
  readonly VITE_DEPLOY_UNIT_QUERY_MOCK?: string
  readonly VITE_PIPELINE_QUERY_URL?: string
  readonly VITE_PIPELINE_LABEL_QUERY_URL?: string
  readonly VITE_LEANSTAR_REVIEW_GATEWAY_URL?: string
  readonly VITE_LEANSTAR_PROJECT_REVIEW_URL_TEMPLATE?: string
  readonly VITE_LEANSTAR_PERSONAL_TOKEN_URL?: string
  readonly VITE_ENTERPRISE_PROJECT_QUERY_MOCK?: string
  readonly VITE_PROJECT_REQUIREMENT_CANDIDATES_MOCK?: string
  readonly VITE_ES_INDEX_SKILL_EVAL?: string
  readonly VITE_ES_INDEX_FEATURE_IMPL?: string
  readonly VITE_ES_INDEX_GITEE_PUSH_INFO?: string
  readonly VITE_ES_INDEX_PROJECT_INFO?: string
  readonly VITE_TRACE_EVOLVER_REVIEW_ADMIN_YST_IDS?: string
  readonly VITE_ADMIN_YST_IDS?: string
  readonly VITE_BUILTIN_ROBOT_DEBUG_YST_IDS?: string
  readonly VITE_DASHBOARD_AWARDS_ADMIN_YST_IDS?: string
  readonly VITE_DASHBOARD_SKILL_EVAL_YST_IDS?: string
  readonly VITE_PROJECT_ANALYSIS_AGENT_ENABLED?: string
  readonly VITE_DASHBOARD_SUSPECTED_TECHNICAL_DETAIL_YST_IDS?: string
  readonly VITE_KNOWLEDGE_COMMIT_RATE_URL?: string
  /** 知识文档入库率接口的室编号映射，JSON 对象：{"室名称": "室编号"} */
  readonly VITE_KNOWLEDGE_ROOM_ORG_IDS?: string
  readonly VITE_RENDER_URL?: string
  readonly VITE_PROJECT_MODE_MEMORY_ENABLED?: string
  readonly VITE_PROJECT_MODE_AGENT_TEAM_ENABLED?: string
  /** Smart routing Layer 3 classifier — internal fallback model (injected at build time for internal builds) */
  readonly VITE_ROUTING_CLASSIFIER_MODEL?: string
  readonly VITE_ROUTING_CLASSIFIER_API_KEY?: string
  readonly VITE_ROUTING_CLASSIFIER_BASE_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
