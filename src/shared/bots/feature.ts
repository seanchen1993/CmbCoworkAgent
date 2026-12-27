export interface BotFeatureSession {
  threadId: string
  title: string
  workspacePath?: string
  phase:
    | "idle"
    | "running"
    | "question"
    | "approval"
    | "decision"
    | "interrupted"
    | "failed"
    | "unavailable"
    | "unknown"
  /** Live child execution/result-delivery detail; never inferred from transcript text. */
  activity?: string
  questions?: string[]
  nodeId?: string
  updatedAt?: number
  stageName?: string
}

export interface BotProjectChoice { id: string; name: string; projectCode?: string }
export interface BotFeatureClient {
  projects(botId: string, groupId?: string, forGroupSetup?: boolean, summaryIds?: string[]): Promise<BotProjectChoice[]>
}
