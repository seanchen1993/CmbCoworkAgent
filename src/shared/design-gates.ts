export type DesignGateStage = "stage-minus-one" | "stage-two"
export type DesignGateStatus = "pending" | "answered" | "cancelled" | "expired" | "failed"

export interface DesignGateCheckpoint {
  sessionId: string
  stage: DesignGateStage
  runId: string
  requestId: string
  status: DesignGateStatus
  payload: unknown
  answer?: unknown
  revision: number
  createdAt: number
  updatedAt: number
  ownerWindowId?: number
}

export interface DesignGateAnswer {
  sessionId: string
  stage: DesignGateStage
  runId: string
  requestId: string
  windowId: number
  answer: unknown
}

