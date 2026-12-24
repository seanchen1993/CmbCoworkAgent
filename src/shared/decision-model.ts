export const BUILTIN_DECISION_MODEL = "decision-model-flash"
export const BUILTIN_DECISION_ID = `builtin:${BUILTIN_DECISION_MODEL}`
export const DECISION_TIMEOUT_DEFAULT = 5000
export const DECISION_TIMEOUT_MIN = 200
export const DECISION_TIMEOUT_MAX = 10000
export const DECISION_REVIEW_TIMEOUT_MAX = 5000

export interface DecisionModel {
  id: string
  name: string
  model: string
  baseUrl: string
  timeoutMs: number
}

export interface DecisionModelDraft extends Omit<DecisionModel, "id"> {
  id?: string
  apiKey?: string
  active: boolean
}

export interface DecisionCatalog {
  models: (DecisionModel & { hasApiKey: boolean })[]
  activeId: string | null
}

export interface DecisionModelApi {
  list(): Promise<DecisionCatalog>
  save(input: DecisionModelDraft): Promise<DecisionCatalog>
  remove(id: string): Promise<DecisionCatalog>
  test(input: DecisionModelDraft): Promise<{ success: boolean; error?: string; latencyMs: number }>
}
