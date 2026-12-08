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
  type: "bot"
  name: string
  chinese_name: string
  description: string
  user_id: string
  id: string
  version: string
  bytes: number
  sha256: string
  canDelete?: boolean
}
export interface TemplateRemoteMcp {
  url: string
  transport?: "streamable-http" | "sse"
}
export interface TemplateConnectionPreview {
  key: string
  required: boolean
  remote?: TemplateRemoteMcp
  action?: "add" | "reuse" | "disabled"
  localName?: string
  approval?: string
}
export interface BotPackagePreview {
  installationId: string
  publisher?: string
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
  availableConnections?: { id: string; name: string }[]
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
export interface TemplateConnectionChoice extends TemplateChoice {
  required: boolean
  inheritedOnly?: boolean
  remote?: TemplateRemoteMcp
  shareEndpoint?: boolean
}
export interface BotPackageExport {
  botId: string
  key: string
  version: string
  description: string
  memoryIds?: string[]
  skillIds: string[]
  routineIds: string[]
  assetIds: string[]
  connections?: { kind: string; required: boolean; shareEndpoint?: boolean }[]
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
    connections?: BotPackageExport["connections"]
    connectionChoices?: TemplateConnectionChoice[]
  }>
  chooseAssets(): Promise<TemplateChoice[]>
  reviewExport(input: BotPackageExport): Promise<{ files: string[]; digest: string }>
  exportZip(input: BotPackageExport): Promise<boolean>
  chooseZip(): Promise<BotPackagePreview | null>
  pending(): Promise<BotPackagePreview[]>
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
