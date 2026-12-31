/** 分开保存项目、精益和个人归属，页面和工作簿使用同一次完整查询的结果。 */
export type AwardRange = { from: string; to: string }
export type AwardCode = {
  generatedLines: number
  effectiveGeneratedLines: number
  inclusiveEffectiveGeneratedLines: number
  pushedEffectiveGeneratedLines: number
  adoptedLines: number
  pushedAdoptedLines: number
  measuredAdoptionRate: number | null
  pushedAdoptionRate: number | null
  inclusiveAdoptionRate: number | null
  inclusivePushedAdoptionRate: number | null
}
export type AwardContribution = {
  skillKey: string
  crossOrgCount: number
  userCount: number
  callCount: number
  codeStats: AwardCode | null
}
export type AwardUser = {
  sapId: string
  ystId?: string
  userName: string
  upperOrgLv1?: string
  upperOrgLv0?: string
  callCount: number
  skillCount: number
  skillUsageCount: number
  toolCallCount: number
  threadCount: number
  codeStats: AwardCode | null
}
export type AwardTeam = {
  shi: string
  group?: string
  usageCount: number
  userCount: number
  perCapitaUsage: number
  aboveAvgUserCount: number
  skillUsageCount: number
  distinctSkillsUsed: number
  codeStats: AwardCode | null
  children?: AwardTeam[]
}
export interface AwardActivity {
  created: number
  projects: number
  features: number
  plugins: number
  pluginCalls: number
  pluginUsers: number
  skillUsers: number
  chatProjects: number
  chatTurns: number
}
export interface AwardBot {
  chatRuns: number
  zhaohuGroupBindings: number
  assignedWorks: number
}
export interface AwardKnowledge {
  totalNum: number
  recentNum: number
  updateActiveNum: number
  readActiveNum: number
}
export interface AwardEfficiency {
  samples: number
  points: number | null
  bugs: number | null
  density: number | null
  stDays: number | null
  stSamples: number
}
export type AwardProject = {
  id: string
  name: string
  plugin: string
  creatorId: string
  creator: string
  room: string
  group: string
  createdAt: string
  created: boolean
  executed?: boolean
  prjCode: string
  features: number
  turns: number
  codeStats: AwardCode | null
}
export type AwardLean = {
  prjCode: string
  prjName: string
  roomName: string
  groupName: string
  developmentMode: "devclaw" | "non_devclaw"
  notAdjustFuns: number | null
  bugNum: number | null
  createDate: string | null
  firstStStartDate: string | null
  testLeadDays: number | null
  creatorIds: string[]
}
export type AwardAsset = AwardContribution & {
  projects: number
  features: number
  created?: number
}
export type AwardPerson = AwardUser & {
  activity: AwardActivity
  bot: AwardBot | null
  knowledge: AwardKnowledge | null
  efficiency: AwardEfficiency
}
export type AwardOrganization = Omit<AwardTeam, "children"> & {
  activity: AwardActivity
  knowledge: AwardKnowledge | null
  smart: AwardEfficiency
  regular: AwardEfficiency
}
export interface AwardReport {
  skills: AwardAsset[]
  plugins: AwardAsset[]
  people: AwardPerson[]
  teams: AwardOrganization[]
  projects: AwardProject[]
  lean: AwardLean[]
  warnings: string[]
}
