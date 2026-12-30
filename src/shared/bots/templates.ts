import type { BotDefinition, BotScheduleInput } from "./contracts"

export interface BotTemplateSource {
  key: string
  version: string
  digest: string
  assetPaths: string[]
  skillKeys: string[]
  pluginSkills?: Record<string, string>
  connections?: Record<string, string>
  unavailable?: string[]
  marketId?: string
  marketPublisher?: string
}
export interface TemplateRoutine extends Omit<BotScheduleInput, "enabled"> {
  key: string
}
export interface TemplateMemory {
  name: string
  content: string
}
export interface BotMarketItem {
  color?: string
  shape?: BotDefinition["shape"]
  type: "bot"
  name: string
  chinese_name: string
  description: string
  user_id: string
  id: string
  version: string
  bytes: number
  sha256: string
  /** Computed by the desktop app for the signed-in account when listing templates. */
  canDelete?: boolean
}
export interface TemplateRemoteMcp {
  url: string
  transport?: "streamable-http" | "sse"
}
export const templateMcpSetupHints = ["local-command", "service-url", "credentials"] as const
export type TemplateMcpSetup = (typeof templateMcpSetupHints)[number]
export interface TemplateMcpConfig {
  remote?: TemplateRemoteMcp
  setupHint?: TemplateMcpSetup
}
export interface TemplateConnectionPreview extends TemplateMcpConfig {
  key: string
  required: boolean
  action?: "add" | "reuse" | "disabled"
  localName?: string
  approval?: string
}
export interface BotPackagePreview {
  color?: string
  shape?: BotDefinition["shape"]
  installationId: string
  publisher?: string
  /** Only the on-device installation draft stores these selections. */
  savedConnections?: Record<string, string>
  key: string
  version: string
  name: string
  description: string
  instructions: string
  memories?: TemplateMemory[]
  memoryMode?: BotDefinition["memoryMode"]
  skills: string[]
  files: string[]
  routines: TemplateRoutine[]
  connections?: TemplateConnectionPreview[]
  needs: string[]
  lastError?: string
  appliedPlugins?: string[]
}
export const templateSelectionLimits = {
  skills: 128,
  routines: 100,
  assets: 200,
  memories: 200,
  connections: 32
} as const

export interface TemplateChoice {
  id: string
  name: string
  selected: boolean
  content?: string
  reason?: string
}
export type TemplateConnectionChoice = TemplateChoice & TemplateMcpConfig
export interface BotPackageExport {
  botId: string
  key: string
  version: string
  description: string
  memoryIds?: string[]
  skillIds: string[]
  routineIds: string[]
  assetIds: string[]
  connections?: string[]
  expectedDigest?: string
}
export interface BotTemplateClient {
  choices(botId: string): Promise<{
    memories?: TemplateChoice[]
    skills: TemplateChoice[]
    routines: TemplateChoice[]
    assets: TemplateChoice[]
    suggestedKey?: string
    suggestedDescription?: string
    connectionChoices: TemplateConnectionChoice[]
  }>
  chooseAssets(): Promise<TemplateChoice[]>
  reviewExport(
    input: BotPackageExport
  ): Promise<{
    files: string[]
    digest: string
    connections: ({ name: string } & TemplateMcpConfig)[]
  }>
  exportZip(input: BotPackageExport): Promise<boolean>
  chooseZip(): Promise<BotPackagePreview | null>
  pending(): Promise<BotPackagePreview[]>
  configure(id: string, connections: Record<string, string>): Promise<BotPackagePreview>
  refreshPreview(id: string): Promise<BotPackagePreview>
  releasePreview(id: string): Promise<void>
  discard(id: string): Promise<void>
  install(
    id: string,
    connections?: Record<string, string>,
    acceptedChanges?: string[]
  ): Promise<BotDefinition>
  catalog(botId: string): Promise<{ name: string; path: string }[]>
  list(): Promise<BotMarketItem[]>
  download(item: BotMarketItem): Promise<BotPackagePreview>
  publish(input: BotPackageExport, update: boolean): Promise<BotMarketItem>
  remove(item: BotMarketItem): Promise<void>
}
