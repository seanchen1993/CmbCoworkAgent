import * as fs from "node:fs/promises"
import { constants, existsSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { getAvailableModelConfigOrDefault } from "../models/registry"
import { randomUUID } from "node:crypto"
import { z } from "zod"
import { templateSelectionLimits } from "../../shared/bots/templates"
import type { BotDefinition } from "../../shared/bots/contracts"
import type {
  BotPackageExport,
  BotPackagePreview,
  TemplateConnectionChoice,
  TemplateMcpConfig,
  TemplateChoice
} from "../../shared/bots/templates"
import type { LocalBotHost } from "./host"
import {
  getEnabledSkillsSources,
  getEnabledPluginSkillSourceMetadata,
  getDisabledSkillRuntimePolicy,
  isStandaloneSkillDisabledByRuntimePolicy,
  getPlugins,
  getMcpConnectors,
  getUserInfo,
  upsertMcpConnector,
  deleteMcpConnector,
  getOpenworkDir
} from "../storage"
import { discoverSkills } from "../skills/discovery"
import {
  assertOriginalContent,
  assertOriginalUpload,
  protectMarketDirectory
} from "../services/market-content"
import {
  writeZipFromDirectoryStreaming,
  extractZipStreaming
} from "../services/design/streaming-zip"
import { isBotSkill } from "../../shared/bots/skill-selection"
import { templateDirectory, templateSkillFilter, templateSkills } from "./template-scope"
import {
  digest,
  inspectPackage,
  limits,
  manifestSchema,
  readTemplateManifest,
  portablePath,
  portableRoutine,
  routineReason,
  type TemplateManifest
} from "./template-package"
import {
  downloadMarket,
  marketSession,
  marketItem,
  publishMarket,
  sameArtifact
} from "./template-market"
import { parseSkillFrontmatter } from "../skills/frontmatter"
import {
  connectionApproval,
  matchTemplateConnection,
  shareableMcpConfig,
  previewConnections
} from "./template-connections"
import { invalidateGlobalMcpCapabilityService } from "../mcp/capability-service"
import { BotMemoryService } from "./memory"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { botDirectory } from "./paths"
import { makeUniqueName } from "../mcp/config-import"

type Skill = TemplateManifest["skills"][number]
type ConnectionRequirements = NonNullable<TemplateManifest["setup"]>["connections"]
type Inspected = Awaited<ReturnType<typeof inspectPackage>>
type MarketReceipt = z.infer<typeof marketItem>
type Draft = { id: string; digest: string; preview: BotPackagePreview; item?: MarketReceipt }
const temp = async <T>(use: (dir: string) => Promise<T>) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "devclaw-template-"))
  try {
    return await use(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}
async function readBounded(path: string, limit: number) {
  const handle = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > limit)
      throw new Error("文件过大或不是普通文件：" + basename(path))
    const bytes = Buffer.alloc(stat.size)
    let pos = 0
    while (pos < bytes.length) {
      const read = await handle.read(bytes, pos, bytes.length - pos, pos)
      if (!read.bytesRead) throw new Error("文件已变化，请重试")
      pos += read.bytesRead
    }
    if ((await handle.stat()).size !== bytes.length) throw new Error("文件已变化，请重试")
    return bytes
  } finally {
    await handle.close()
  }
}
type CatalogSkill = TemplateChoice & {
  root: string
  source: Skill["source"]
  plugin?: TemplateManifest["pluginDependencies"][number]
}
export async function scopedCatalog(bot: BotDefinition) {
  const pinned = bot.templateSource?.pluginSkills
  const owned = templateSkills(bot).map((dir) => discoverSkills(dir, 1))
  if (pinned && Object.keys(pinned).length) {
    const include = templateSkillFilter(bot)
    for (const s of getEnabledPluginSkillSourceMetadata().filter((s) => !s.isProjectModePlugin)) {
      owned.push(
        discoverSkills(s.sourceDir, s.maxDepth).then((list) =>
          list.filter((i) => Object.hasOwn(pinned, i.name) && include?.(i))
        )
      )
    }
  }
  return (await Promise.all(owned)).flat().filter(isBotSkill).map((s) => ({ name: s.name, path: s.skillMdPath }))
}
async function skillChoices(bot: BotDefinition): Promise<CatalogSkill[]> {
  const roots = [...(await getEnabledSkillsSources()), ...templateSkills(bot)].map((dir) => ({
    dir,
    pluginId: "",
    depth: undefined as number | undefined
  }))
  const pluginSources = getEnabledPluginSkillSourceMetadata().filter((p) => !p.isProjectModePlugin)
  roots.push(
    ...pluginSources.map((p) => ({ dir: p.sourceDir, pluginId: p.pluginId, depth: p.maxDepth }))
  )
  const plugins = getPlugins(),
    policy = getDisabledSkillRuntimePolicy()
  const all: CatalogSkill[] = []
  const allowedSource = templateSkillFilter(bot)
  for (const root of roots)
    for (const s of await discoverSkills(root.dir, root.depth)) {
      if (allowedSource && !allowedSource(s)) continue
      if (bot.allowedSkillNames != null && !bot.allowedSkillNames.includes(s.name)) continue
      if (!root.pluginId && isStandaloneSkillDisabledByRuntimePolicy(s, policy)) continue
      let source: Skill["source"] = {
        kind: "bundled",
        path: "skills/" + basename(s.rootDir)
      }
      let reason: string | undefined, plugin: CatalogSkill["plugin"]
      if (root.pluginId) {
        const p = plugins.find((p) => p.id === root.pluginId)
        if (p?.origin === "market" && p.marketplace?.id && p.artifactDigest) {
          source = { kind: "plugin", pluginId: p.marketplace.id }
          plugin = {
            id: p.marketplace.id,
            name: p.marketplace.name,
            version: p.version,
            sha256: p.artifactDigest,
            required: true
          }
        } else reason = "插件缺少可核验的市场版本，请从市场重新安装"
      } else {
        try {
          const ref = await fs.readFile(join(s.rootDir, ".cmb-bot-dependency.json"), "utf8")
          const parsed = manifestSchema.shape.skills.parse([
            { key: s.name, source: JSON.parse(ref), required: true }
          ])[0].source
          if (parsed.kind !== "market" && parsed.kind !== "organization") throw new Error()
          source = parsed
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") reason = "技能的市场来源无法核实"
          else
            try {
              assertOriginalContent(s.skillMdPath)
            } catch {
              reason = "此技能受保护，请从市场重新安装以记录版本"
            }
        }
      }
      if (!all.some((v) => v.root === s.rootDir))
        all.push({
          id: digest(s.rootDir),
          name: s.name,
          root: s.rootDir,
          source,
          plugin,
          reason,
          selected: !!bot.allowedSkillNames?.includes(s.name)
        })
    }
  for (const s of all)
    if (all.some((other) => other !== s && other.name === s.name))
      s.reason = "有多个同名技能，请先确认唯一来源"
  return all
}
const botDataRoot = () => join(getCmbCoworkAgentDataRoot(), "bots")

async function clearUninstalledMemories(id: string) {
  if (existsSync(join(botDataRoot(), "memories", id)))
    await fs.rm(botDirectory(botDataRoot(), "memories", id), { recursive: true, force: true })
}

function sharedMemoryChoices(botId: string) {
  return new BotMemoryService(botDataRoot())
    .list(botId)
    .filter((entry) => entry.scope?.kind === "shared")
    .map(({ id, version, name, content }) => ({
      id: id + ":" + version,
      name,
      content: content.trim(),
      selected: false
    }))
}

export async function choices(host: LocalBotHost, botId: string) {
  const bot = host.getBot(botId)
  const skills = (await skillChoices(bot)).map(({ id, name, selected, reason }) => ({
    id,
    name,
    selected,
    reason
  }))
  const routines = host
    .templateRoutines(botId)
    .map((s) => ({ id: s.id, name: s.name, selected: false, reason: routineReason(s) }))
  const assets = (bot.templateSource?.assetPaths ?? []).map((name) => ({
    id: "owned:" + name,
    name,
    selected: true
  }))
  const previous = await originalManifest(bot)
  return {
    skills,
    routines,
    assets,
    memories: sharedMemoryChoices(botId),
    suggestedKey: previous?.template.key ?? "bot-" + digest(bot.id).slice(0, 12),
    suggestedDescription: previous?.template.description.trim() || bot.label?.trim() || bot.name,
    connectionChoices: shareConnectionChoices(previous?.setup?.connections ?? [])
  }
}
async function originalManifest(bot: BotDefinition) {
  if (!bot.templateSource) return undefined
  return readTemplateManifest(templateDirectory(bot.id, "resources"))
}
function shareConnectionChoices(inherited: ConnectionRequirements): TemplateConnectionChoice[] {
  const byName = new Map<string, TemplateConnectionChoice>()
  const user = getUserInfo()
  const personalValues = [
    user?.sapId,
    user?.ystId,
    user?.userName,
    user?.ystIdToken,
    user?.ystRefreshToken,
    user?.ystAccessToken
  ]
    .filter((v): v is string => !!v?.trim())
    .map((v) => v.trim().toLowerCase())
  const containsPersonalValue = (text: string) =>
    personalValues.some((value) => text.toLowerCase().includes(value))
  const normalized = (name: string) => name.normalize("NFC").toLowerCase()
  const seen = new Set<string>()
  function choice(
    name: string,
    config: TemplateMcpConfig,
    selected: boolean
  ): TemplateConnectionChoice {
    const item = { id: name, name, selected: false }
    if (name.length > 100) return { ...item, reason: "请先将连接名称缩短至 100 个字符以内" }
    if (containsPersonalValue(name) || /:\/\/|^(?:[~/\\]|[a-z]:[\\/])/i.test(name))
      return { ...item, reason: "请先在「连接应用」中改用不含个人信息的应用名称" }
    if (config.remote && containsPersonalValue(config.remote.url)) {
      return { ...item, setupHint: "service-url", selected }
    }
    return { ...item, ...config, selected }
  }
  for (const { kind, remote, setupHint } of inherited) {
    byName.set(
      normalized(kind),
      choice(kind, { remote, setupHint: setupHint ?? (remote ? undefined : "service-url") }, true)
    )
  }
  for (const connector of getMcpConnectors().filter((c) => c.enabled)) {
    const name = connector.name.trim()
    if (!name) continue
    const key = normalized(name)
    if (seen.has(key)) {
      byName.set(key, {
        id: name,
        name,
        selected: false,
        reason: "有多个同名连接，请先在「连接应用」中为它们改名"
      })
      continue
    }
    seen.add(key)
    const previous = byName.get(key)
    const current = choice(name, shareableMcpConfig(connector), false)
    if (
      previous?.selected &&
      !current.reason &&
      current.remote?.url === previous.remote?.url &&
      current.remote?.transport === previous.remote?.transport &&
      (current.remote || current.setupHint === previous.setupHint)
    ) {
      current.selected = true
      current.setupHint ??= previous.setupHint
    }
    byName.set(key, current)
  }
  return [...byName.values()]
}
type LocalAssets = ReadonlyMap<string, string>
const selectionSchema = z
  .object({
    botId: z.string().uuid(),
    key: manifestSchema.shape.template.shape.key,
    version: manifestSchema.shape.template.shape.version,
    description: z.string().max(2000),
    memoryIds: z.array(z.string().max(256)).max(templateSelectionLimits.memories).optional(),
    skillIds: z.array(z.string()).max(templateSelectionLimits.skills),
    routineIds: z.array(z.string()).max(templateSelectionLimits.routines),
    assetIds: z.array(z.string()).max(templateSelectionLimits.assets),
    connections: z
      .array(z.string().trim().min(1).max(100))
      .max(templateSelectionLimits.connections)
      .optional(),
    expectedDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional()
  })
  .strict()
export async function makePackage(
  host: LocalBotHost,
  input: BotPackageExport,
  assets: LocalAssets
) {
  const selection = selectionSchema.parse(input)
  const bot = host.getBot(selection.botId),
    skills = selection.skillIds.length ? await skillChoices(bot) : [],
    schedules = host.templateRoutines(bot.id)
  let connections: ({ name: string } & TemplateMcpConfig)[] = []
  if (selection.connections?.length) {
    const inherited = (await originalManifest(bot))?.setup?.connections ?? []
    const allowed = new Map(shareConnectionChoices(inherited).map((c) => [c.name, c]))
    connections = selection.connections.map((kind) => {
      const choice = allowed.get(kind)
      if (!choice || choice.reason || (!choice.remote && !choice.setupHint))
        throw new Error("MCP 连接已变更或未启用，请重新打开分享窗口并选择：" + kind)
      return { name: kind, remote: choice.remote, setupHint: choice.setupHint }
    })
  }
  const selected = selection.skillIds.map((id) => {
    const skill = skills.find((s) => s.id === id)
    if (!skill || skill.reason) throw new Error(skill?.reason ?? "所选技能已不可用")
    return skill
  })
  const memoryIds = selection.memoryIds ?? []
  const available = new Map(
    (memoryIds.length ? sharedMemoryChoices(bot.id) : []).map((m) => [m.id, m])
  )
  const memories = memoryIds.map((id) => {
    const entry = available.get(id)
    if (!entry) throw new Error("所选记忆已变化，请重新打开分享窗口并选择")
    available.delete(id)
    return { name: entry.name, content: entry.content }
  })
  const routines = selection.routineIds.map((id, i) => {
    const s = schedules.find((r) => r.id === id)
    if (!s) throw new Error("所选例行任务已变化")
    return portableRoutine(s, i)
  })
  return temp(async (dir) => {
    const root = join(dir, "contents")
    let fileCount = 0,
      total = 0
    const put = async (relative: string, bytes: Buffer | string) => {
      portablePath(relative)
      const size = Buffer.byteLength(bytes)
      if (
        ++fileCount > limits.maxFiles ||
        size > limits.maxFileBytes ||
        (total += size) > limits.maxTotalBytes
      )
        throw new Error("所选内容超过模板容量")
      const path = join(root, relative)
      await fs.mkdir(dirname(path), { recursive: true })
      await fs.writeFile(path, bytes, { flag: "wx", mode: 0o600 })
      const stable = new Date(2000, 0, 1, 0, 0, 0)
      await fs.utimes(path, stable, stable)
    }
    const copy = async (source: string, path: string) => {
      assertOriginalContent(source)
      const b = await readBounded(source, limits.maxFileBytes)
      assertOriginalUpload(b, path)
      await put(path, b)
    }
    const walk = async (source: string, path: string): Promise<void> => {
      for (const entry of await fs.readdir(source, { withFileTypes: true })) {
        if (
          [".cmb-original-upload.json", ".cmb-market-shortcut-source.json", ".DS_Store"].includes(
            entry.name
          )
        )
          continue
        const from = join(source, entry.name),
          to = portablePath(path + "/" + entry.name)
        if (entry.isDirectory()) await walk(from, to)
        else if (entry.isFile()) await copy(from, to)
        else throw new Error("请移除链接或特殊文件：" + entry.name)
      }
    }
    for (const s of selected) if (s.source.kind === "bundled") await walk(s.root, s.source.path)
    const included: TemplateManifest["assets"] = []
    for (const id of selection.assetIds) {
      const owned = bot.templateSource?.assetPaths.find((p) => "owned:" + p === id)
      const source = owned
        ? join(templateDirectory(bot.id, "resources"), portablePath(owned))
        : assets.get(id)
      if (!source) throw new Error("请重新选择要分享的资料")
      const path = owned ?? "references/" + basename(source)
      await copy(source, path)
      included.push({ path, purpose: "reference" })
    }
    if (connections.length) {
      const mcpServers = Object.fromEntries(
        connections.flatMap((c) => (c.remote ? [[c.name, c.remote]] : []))
      )
      const setup = Object.fromEntries(
        connections.flatMap((c) => (c.setupHint ? [[c.name, c.setupHint]] : []))
      )
      await put(
        ".mcp.json",
        JSON.stringify(
          { mcpServers, ...(Object.keys(setup).length ? { "x-devclaw-setup": setup } : {}) },
          null,
          2
        )
      )
    }
    const manifest = manifestSchema.parse({
      schemaVersion: 1,
      template: {
        key: selection.key,
        version: selection.version,
        displayName: bot.name,
        description: selection.description
      },
      bot: {
        instructionsFile: "bot/instructions.md",
        color: bot.color,
        shape: bot.shape,
        label: bot.label,
        memoryMode: bot.memoryMode,
        allowedSkillNames: selected.map((s) => s.name)
      },
      skills: selected.map((s) => ({ key: s.name, source: s.source, required: true })),
      assets: included,
      ...(memories.length ? { memories } : {}),
      pluginDependencies: [
        ...new Map(
          selected.flatMap((s) => (s.plugin ? [[s.plugin.id, s.plugin] as const] : []))
        ).values()
      ],
      setup: {
        model: "host-default",
        connections: connections.map(({ name }) => ({ kind: name, required: false }))
      },
      routines
    })
    await put("bot/instructions.md", bot.instructions)
    await put("bot-package.json", JSON.stringify(manifest, null, 2))
    const zip = join(dir, "template.zip")
    await writeZipFromDirectoryStreaming(root, zip)
    const { files } = await inspectPackage(zip, join(dir, "check"))
    const bytes = await readBounded(zip, limits.maxZipBytes)
    const hash = digest(bytes)
    if (selection.expectedDigest && selection.expectedDigest !== hash)
      throw new Error("模板内容已变化，请重新查看文件清单")
    return { bytes, manifest, files, digest: hash, connections }
  })
}

function dependencyNotes(m: TemplateManifest) {
  const notes: string[] = []
  for (const p of m.pluginDependencies) {
    const installed = getPlugins().find(
      (i) => i.marketplace?.id === p.id || i.marketplace?.name === p.name
    )
    if (!installed) notes.push("将为整个 App 安装插件 " + p.name + " " + p.version)
    else if (
      installed.artifactDigest !== p.sha256 ||
      installed.marketplace?.id !== p.id ||
      installed.version !== p.version
    )
      notes.push("插件版本冲突：" + p.name)
    else if (!installed.enabled) notes.push("将为整个 App 启用插件 " + p.name)
  }
  if (!getAvailableModelConfigOrDefault()) notes.push("请先在模型设置中连接一个可用模型")
  for (const s of m.skills)
    if (s.source.kind === "market" || s.source.kind === "organization")
      notes.push("将用你的账号取得技能 " + s.key)
  return notes
}

// A shared endpoint can have several accounts. Only a single unambiguous local
// connection can be approved here, and replacing it invalidates the preview.
function reuseApproval(
  remote: NonNullable<TemplateMcpConfig["remote"]>,
  local: ReturnType<typeof getMcpConnectors>
) {
  const matches = local.filter((c) => c.enabled && matchTemplateConnection(remote, [c]))
  if (matches.length !== 1) return
  const [match] = matches
  return (
    "mcp:reuse:" +
    digest(JSON.stringify([match.id, match.updatedAt, match.name, remote.url, remote.transport]))
  )
}

function installationConnections(requirements: Parameters<typeof previewConnections>[0]) {
  const local = getMcpConnectors()
  const result = previewConnections(requirements, local)
  for (const c of result.connections) {
    if (c.action === "reuse" && c.remote) c.approval = reuseApproval(c.remote, local)
  }
  return result
}

function preview(id: string, result: Inspected): BotPackagePreview {
  const { manifest: m, profile } = result
  return {
    installationId: id,
    key: m.template.key,
    version: m.template.version,
    name: profile.name,
    color: profile.color,
    shape: profile.shape,
    description: m.template.description,
    instructions: profile.instructions,
    memories: m.memories,
    memoryMode: profile.memoryMode,
    skills: m.skills.map((s) => s.key),
    routines: m.routines,
    files: m.assets.map((a) => a.path),
    ...(m.setup?.connections.length
      ? installationConnections(
          m.setup.connections.map(({ kind, ...config }) => ({ key: kind, ...config }))
        )
      : {}),
    needs: dependencyNotes(m)
  }
}
async function treeSignature(root: string) {
  const files: string[] = []
  let total = 0
  async function walk(path: string, relative: string) {
    for (const entry of await fs.readdir(path, { withFileTypes: true })) {
      if (
        [".cmb-original-upload.json", ".cmb-market-shortcut-source.json", ".DS_Store"].includes(
          entry.name
        )
      )
        continue
      const p = join(path, entry.name),
        r = relative + entry.name
      portablePath(r)
      if (entry.isDirectory()) await walk(p, r + "/")
      else if (entry.isFile()) {
        total += (await fs.lstat(p)).size
        if (files.length >= limits.maxFiles || total > limits.maxTotalBytes)
          throw new Error("已有技能超过可核验范围")
        files.push(r + "=" + digest(await readBounded(p, limits.maxFileBytes)))
      } else throw new Error("已有技能包含链接，无法核验")
    }
  }
  await walk(root, "")
  return digest(JSON.stringify(files.sort()))
}

async function inspectDraft(bytes: Buffer, item?: MarketReceipt): Promise<Draft> {
  const id = randomUUID()
  const info = await temp(async (dir) => {
    const zip = join(dir, "package.zip")
    await fs.writeFile(zip, bytes, { mode: 0o600 })
    return inspectPackage(zip, join(dir, "unpacked"))
  })
  if (
    item &&
    (info.manifest.template.key !== item.name || info.manifest.template.version !== item.version)
  )
    throw new Error("模板清单与市场记录不一致")
  return {
    id,
    digest: digest(bytes),
    item,
    preview: { ...preview(id, info), publisher: item?.user_id }
  }
}

async function writeNewDraft(draft: Draft, bytes: Buffer) {
  const dest = templateDirectory(draft.id, "drafts")
  await fs.mkdir(dirname(dest), { recursive: true })
  const staging = await fs.mkdtemp(join(dirname(dest), ".new-"))
  try {
    await fs.writeFile(join(staging, "package.zip"), bytes, { mode: 0o600 })
    await fs.writeFile(join(staging, "draft.json"), JSON.stringify(draft), { mode: 0o600 })
    await fs.rename(staging, dest)
  } finally {
    await fs.rm(staging, { recursive: true, force: true })
  }
}

async function stage(bytes: Buffer, item?: MarketReceipt) {
  const draft = await inspectDraft(bytes, item)
  await writeNewDraft(draft, bytes)
  return draft.preview
}
export const stageLocal = async (path: string) => {
  assertOriginalContent(path)
  return stage(await readBounded(path, limits.maxZipBytes))
}
export const stageMarket = async (item: MarketReceipt) => {
  const d = await downloadMarket(item)
  d.check()
  return stage(d.bytes, d.item)
}
export const publishPackage = async (
  host: LocalBotHost,
  input: BotPackageExport,
  assets: LocalAssets,
  update: boolean
) => {
  const p = await makePackage(host, input, assets)
  return publishMarket(p.bytes, p.manifest, update)
}
async function readDraft(id: string): Promise<Draft> {
  const draft = JSON.parse(
    (await readBounded(join(templateDirectory(id, "drafts"), "draft.json"), 4 << 20)).toString()
  ) as Draft
  if (draft.id !== id || !/^[a-f0-9]{64}$/.test(draft.digest))
    throw new Error("安装记录已损坏，请重新打开模板")
  return draft
}
async function saveDraft(draft: Draft) {
  const dir = templateDirectory(draft.id, "drafts")
  const next = join(dir, "draft." + randomUUID() + ".json")
  await fs.writeFile(next, JSON.stringify(draft), { mode: 0o600 })
  await fs.rename(next, join(dir, "draft.json"))
}
async function readDrafts() {
  const root = join(getOpenworkDir(), "bots", "template-drafts")
  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return []
    throw e
  }
  const drafts: Draft[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue
    try {
      drafts.push(await readDraft(entry.name))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    }
  }
  return drafts
}

function currentPreview(draft: Draft) {
  const p = draft.preview
  return p.connections?.length ? { ...p, ...installationConnections(p.connections) } : p
}

function hasProgress(d: Draft) {
  return !!(d.preview.savedConnections || d.preview.lastError || d.preview.appliedPlugins?.length)
}

export async function pending() {
  // Older releases wrote a market draft on every card click, even without user input.
  return (await readDrafts()).filter((d) => !d.item || hasProgress(d)).map(currentPreview)
}

// The desktop IPC is restricted to one chat window. Keep only its current verified package
// while browsing, then release it on navigation. An untouched preview never enters the draft directory.
export function createTemplateBrowser() {
  let cached: { draft: Draft; bytes: Buffer; root: string; check?: () => void } | undefined
  let revision = 0
  const release = (id?: string) => {
    if (id && id !== cached?.draft.id) return
    revision++
    cached = undefined
  }
  let saved: Promise<BotPackagePreview> | undefined
  const browse = async (
    load: () => Promise<{ bytes: Buffer; item?: MarketReceipt; check?: () => void }>
  ) => {
    release()
    const sequence = revision
    const root = getOpenworkDir()
    const [pkg] = await Promise.all([load(), saved?.catch(() => {})])
    const hash = pkg.item?.sha256 ?? digest(pkg.bytes)
    const existing = (await readDrafts()).find(
      (d) =>
        d.digest === hash &&
        (pkg.item ? !!d.item && hasProgress(d) && sameArtifact(d.item, pkg.item) : !d.item)
    )
    const draft = existing ?? (await inspectDraft(pkg.bytes, pkg.item))
    pkg.check?.()
    if (sequence !== revision || root !== getOpenworkDir())
      throw new Error("模板预览已关闭，请重新打开")
    if (existing) return currentPreview(existing)
    cached = { draft, bytes: pkg.bytes, root, check: pkg.check }
    return currentPreview(cached.draft)
  }
  const checkedCache = (id: string) => {
    const c = cached
    if (!c || c.draft.id !== id) return
    if (c.root !== getOpenworkDir()) throw new Error("账号已变化，请重新打开模板")
    c.check?.()
    return c
  }
  const configure = async (id: string, choices: Record<string, string>) => {
    if (active.has(id) || discarding.has(id)) throw new Error("正在处理这次安装，请稍后再试")
    const c = checkedCache(id)
    const draft = c?.draft ?? (await readDraft(id))
    const selected = connectionChoicesSchema.parse(choices)
    if (Object.keys(selected).some((key) => !draft.preview.connections?.some((v) => v.key === key)))
      throw new Error("连接应用已变化，请重新打开模板")
    const next = { ...draft, preview: { ...draft.preview, savedConnections: selected } }
    if (c) {
      await writeNewDraft(next, c.bytes)
      if (cached === c) cached = undefined
    } else {
      await saveDraft(next)
    }
    return currentPreview(next)
  }
  return {
    release,
    market: (item: MarketReceipt) => browse(() => downloadMarket(item)),
    local: (path: string) =>
      browse(async () => {
        assertOriginalContent(path)
        return { bytes: await readBounded(path, limits.maxZipBytes) }
      }),
    refresh: async (id: string) => currentPreview(checkedCache(id)?.draft ?? (await readDraft(id))),
    configure: (id: string, choices: Record<string, string>) => {
      const operation = saved
        ? saved.catch(() => {}).then(() => configure(id, choices))
        : configure(id, choices)
      saved = operation
      const done = () => {
        if (saved === operation) saved = undefined
      }
      void operation.then(done, done)
      return operation
    }
  }
}
const connectionChoicesSchema = z
  .record(z.string().max(512), z.string().max(512))
  .refine((v) => Object.keys(v).length <= templateSelectionLimits.connections)
const active = new Map<string, Promise<BotDefinition>>()
const discarding = new Set<string>()
export async function discard(host: LocalBotHost, id: string) {
  if (active.has(id)) throw new Error("模板正在安装")
  if (discarding.has(id)) throw new Error("正在移除安装草稿")
  discarding.add(id)
  try {
    let exists = true
    try {
      host.getBot(id)
    } catch (e) {
      if ((e as { code?: string }).code !== "NOT_FOUND") throw e
      exists = false
    }
    if (!exists) {
      await fs.rm(templateDirectory(id, "resources"), { recursive: true, force: true })
      if (
        existsSync(join(templateDirectory(id, "drafts"), "draft.json")) &&
        (await readDraft(id)).preview.memories?.length
      )
        await clearUninstalledMemories(id)
    }
    await fs.rm(templateDirectory(id, "drafts"), { recursive: true, force: true })
  } finally {
    discarding.delete(id)
  }
}
export function install(
  host: LocalBotHost,
  id: string,
  connections: Record<string, string> = {},
  acceptedChanges: string[] = []
) {
  if (discarding.has(id)) throw new Error("正在移除安装草稿")
  const existing = active.get(id)
  if (existing) return existing
  const operation = apply(
    host,
    id,
    z.record(z.string(), z.string().max(512)).parse(connections),
    z.array(z.string().max(512)).max(256).parse(acceptedChanges)
  )
    .catch(async (error) => {
      const draft = await readDraft(id).catch(() => undefined)
      if (draft) {
        draft.preview.lastError =
          error instanceof Error ? error.message.slice(0, 512) : "创建未完成，请重试"
        await saveDraft(draft).catch(() => undefined)
      }
      throw error
    })
    .finally(() => active.delete(id))
  active.set(id, operation)
  return operation
}
function planConnections(
  requirements: ConnectionRequirements,
  choices: Record<string, string>,
  accepted: string[]
) {
  const configured: Record<string, string> = Object.create(null)
  const grants = new Set<string>()
  const pendingReuse = new Set(accepted.filter((token) => token.startsWith("mcp:reuse:")))
  const additions = new Map<
    string,
    { name: string; keys: string[]; remote: NonNullable<ConnectionRequirements[number]["remote"]> }
  >()
  const local = requirements.length ? getMcpConnectors() : []
  const names = new Set(local.map((c) => c.name.trim().toLowerCase()))
  for (const { kind, required, remote, setupHint } of requirements) {
    const selected = Object.hasOwn(choices, kind) ? choices[kind] : undefined
    if (selected === "" && !required) continue
    if (!remote) {
      if (setupHint && selected) throw new Error("请在「连接应用」中自行配置：" + kind)
      if (selected) {
        if (!local.some((c) => c.id === selected && c.enabled))
          throw new Error("请选择你要使用的连接器：" + kind)
        configured[kind] = selected
        grants.add(selected)
      }
      continue
    }
    if (selected !== undefined) throw new Error("工具配置已变化，请重新查看：" + kind)
    const match = matchTemplateConnection(remote, local)
    if (match) {
      // Keep the legacy mapping for disabled connections without granting access.
      const approval = reuseApproval(remote, local)
      if (approval && pendingReuse.delete(approval)) grants.add(match.id)
      if (approval || !match.enabled) configured[kind] = match.id
      continue
    }
    const approval = connectionApproval(remote)
    if (!accepted.includes(approval))
      throw new Error("需要新增 MCP 连接，请刷新连接后确认：" + kind)
    const existing = additions.get(approval)
    if (existing) existing.keys.push(kind)
    else {
      const name = makeUniqueName(kind, names)
      names.add(name.toLowerCase())
      additions.set(approval, { name, keys: [kind], remote })
    }
  }
  if (pendingReuse.size) throw new Error("本机连接已变化，请重新打开模板确认")
  return { configured, additions, grants }
}
async function apply(
  host: LocalBotHost,
  id: string,
  connections: Record<string, string>,
  acceptedChanges: string[]
) {
  const dir = templateDirectory(id, "drafts"),
    dest = templateDirectory(id, "resources")
  try {
    const ready = host.getBot(id)
    if (!ready.templateSource || ready.deleting) throw new Error("安装目标已变化")
    await fs.rm(dir, { recursive: true, force: true })
    return ready
  } catch (e) {
    if ((e as { code?: string }).code !== "NOT_FOUND") throw e
  }
  const draft = await readDraft(id)
  const zip = join(dir, "package.zip")
  const bytes = await readBounded(zip, limits.maxZipBytes)
  if (digest(bytes) !== draft.digest) throw new Error("暂存的模板已变化，请重新导入")
  const session = draft.item ? marketSession() : undefined
  if (
    draft.item &&
    !sameArtifact(draft.item, await session!.detail(draft.item.name, draft.item.version))
  )
    throw new Error("市场版本已变化")
  await fs.mkdir(dirname(dest), { recursive: true })
  const scratch = join(dir, "installing")
  await fs.rm(scratch, { recursive: true, force: true })
  try {
    const { manifest: m, profile } = await temp(async (tmp) => {
      const verified = join(tmp, "verified.zip")
      await fs.writeFile(verified, bytes, { mode: 0o600 })
      return inspectPackage(verified, scratch)
    })
    if (!getAvailableModelConfigOrDefault())
      throw new Error("请在 App 模型设置中连接一个可用模型，再继续这次安装")
    const requirements = m.setup?.connections ?? []
    planConnections(requirements, connections, acceptedChanges)
    const notes = dependencyNotes(m)
    const newGlobalChange = notes.some(
      (n) => n.startsWith("将为整个 App") && !acceptedChanges.includes(n)
    )
    if (newGlobalChange) {
      draft.preview.needs = notes
      await saveDraft(draft)
      throw new Error("本机插件状态已变化，请返回并刷新上次安装，确认新的全局变更")
    }
    const resolved = await resolveDependencies(m, scratch, acceptedChanges, async (note) => {
      draft.preview.appliedPlugins = [...new Set([...(draft.preview.appliedPlugins ?? []), note])]
      draft.preview.needs = dependencyNotes(m)
      await saveDraft(draft)
    })
    const localNames = m.skills
      .filter((s) => s.source.kind === "bundled" || resolved.privateNames.has(s.key))
      .map((s) => s.key)
    if (localNames.length) {
      const roots = [
        ...(await getEnabledSkillsSources()),
        ...getEnabledPluginSkillSourceMetadata()
          .filter((s) => !s.isProjectModePlugin)
          .map((s) => s.sourceDir)
      ]
      for (const root of new Set(roots)) {
        for (const match of (await discoverSkills(root)).filter((s) =>
          localNames.includes(s.name)
        )) {
          if (resolved.verifiedExisting.get(match.name) === match.rootDir) continue
          const entry = m.skills.find((s) => s.key === match.name)
          if (
            entry?.source.kind !== "bundled" ||
            isStandaloneSkillDisabledByRuntimePolicy(match, getDisabledSkillRuntimePolicy()) ||
            (await treeSignature(match.rootDir)) !==
              (await treeSignature(join(scratch, entry.source.path)))
          )
            throw new Error("已有同名技能，请先处理冲突：" + match.name)
        }
      }
    }
    if (profile.allowedSkillNames)
      profile.allowedSkillNames = profile.allowedSkillNames.filter((k) => !resolved.skipped.has(k))
    session?.check()
    // A directory left by a crash before the DB commit is owned solely by this installation.
    await fs.rm(dest, { recursive: true, force: true })
    await fs.rename(scratch, dest)
    session?.check()
    // The draft owns this new Bot ID until the DB commit. Rebuild any files left by an interrupted install.
    if (m.memories?.length) {
      await clearUninstalledMemories(id)
      new BotMemoryService(botDataRoot()).initializeShared(id, m.memories)
      session?.check()
    }
    resolved.checkSession?.()
    // Resolve again after all async work. Concurrent installations can now reuse the first
    // connection. Keep registration and the Bot commit synchronous for scoped rollback.
    const { configured, additions, grants } = planConnections(
      requirements,
      connections,
      acceptedChanges
    )
    const created: string[] = []
    let bot: BotDefinition
    try {
      for (const { name, keys, remote } of additions.values()) {
        const connectorId = upsertMcpConnector({
          kind: "remote",
          name,
          url: remote.url,
          enabled: true,
          advanced: remote.transport ? { transport: remote.transport } : undefined
        })
        created.push(connectorId)
        grants.add(connectorId)
        for (const key of keys) configured[key] = connectorId
      }
      bot = host.installTemplate(
        id,
        { ...profile, allowedConnectorIds: [...grants], groupConnectorIds: [] },
        {
          key: m.template.key,
          version: m.template.version,
          digest: draft.digest,
          assetPaths: m.assets.map((a) => a.path),
          skillKeys: localNames,
          pluginSkills: Object.fromEntries(
            m.skills.flatMap((s) =>
              s.source.kind === "plugin" ? [[s.key, s.source.pluginId]] : []
            )
          ),
          unavailable: [...resolved.skipped],
          connections: configured,
          marketId: draft.item?.id,
          marketPublisher: draft.item?.user_id
        },
        m.routines.map((r) => ({ ...r, enabled: false }))
      )
    } catch (error) {
      for (const connectorId of created) deleteMcpConnector(connectorId)
      throw error
    }
    if (created.length) await invalidateGlobalMcpCapabilityService("bot-template:install")
    await fs.rm(dir, { recursive: true, force: true })
    return bot
  } finally {
    await fs.rm(scratch, { recursive: true, force: true })
  }
}

async function verifiedDependency(
  kind: "skill" | "plugin",
  dep: { id: string; name: string; sha256: string; version: string },
  session: ReturnType<typeof marketSession>
) {
  const rows = JSON.parse((await session.request("/list/" + kind, 4 << 20)).toString()).items
  if (
    !Array.isArray(rows) ||
    rows.filter((r) => String(r.id) === dep.id && r.name === dep.name).length !== 1
  )
    throw new Error("当前账号无法取得依赖：" + dep.name)
  const b = await session.request(
    "/download/" +
      kind +
      "/" +
      encodeURIComponent(dep.name) +
      "?version=" +
      encodeURIComponent(dep.version),
    limits.maxZipBytes
  )
  if (digest(b) !== dep.sha256) throw new Error("依赖版本与模板要求不一致：" + dep.name)
  return b
}
async function resolveDependencies(
  m: TemplateManifest,
  dir: string,
  acceptedChanges: string[],
  recordPluginChange: (note: string) => Promise<void>
) {
  const skipped = new Set<string>(),
    privateNames = new Set<string>()
  const verifiedExisting = new Map<string, string>()
  let dependencySession: ReturnType<typeof marketSession> | undefined
  let discovered: Awaited<ReturnType<typeof discoverSkills>> | undefined
  for (const s of m.skills) {
    const ref = s.source
    if (ref.kind === "bundled" || ref.kind === "plugin") continue
    const target = join(dir, "skills", "dep-" + digest(s.key).slice(0, 16))
    try {
      const session = (dependencySession ??= marketSession())
      const b =
        ref.kind === "market"
          ? await verifiedDependency("skill", ref, session)
          : await session.request(
              "/gw/mgr/open-api/skill/document/download?skillId=" +
                ref.skillId +
                "&versionId=" +
                ref.versionId,
              limits.maxZipBytes,
              undefined,
              true
            )
      if (digest(b) !== ref.sha256) throw new Error("无法核验技能版本：" + s.key)
      discovered ??= (
        await Promise.all((await getEnabledSkillsSources()).map((root) => discoverSkills(root)))
      ).flat()
      const matches = discovered.filter((i) => i.name === s.key)
      if (matches.length) {
        const match = matches[0]
        const saved = await fs
          .readFile(join(match.rootDir, ".cmb-bot-dependency.json"), "utf8")
          .catch(() => "null")
        const old = JSON.parse(saved)
        if (
          matches.length !== 1 ||
          old?.kind !== ref.kind ||
          old.sha256 !== ref.sha256 ||
          (ref.kind === "market"
            ? old.id !== ref.id || old.name !== ref.name || old.version !== ref.version
            : old.skillId !== ref.skillId || old.versionId !== ref.versionId) ||
          isStandaloneSkillDisabledByRuntimePolicy(match, getDisabledSkillRuntimePolicy())
        )
          throw new Error("已有同名技能的来源、版本或启用状态不匹配：" + s.key)
        verifiedExisting.set(s.key, match.rootDir)
      }
      await temp(async (tmp) => {
        const unpacked = join(tmp, "content")
        await fs.mkdir(unpacked)
        if (b.subarray(0, 2).toString() === "PK") {
          const zip = join(tmp, "dep.zip")
          await fs.writeFile(zip, b)
          const { files } = await extractZipStreaming(zip, unpacked, limits)
          for (const p of files) portablePath(p)
        } else await fs.writeFile(join(unpacked, "SKILL.md"), b)
        const found = await discoverSkills(unpacked)
        if (found.length !== 1 || found[0].name !== s.key)
          throw new Error("依赖中的技能名称不匹配：" + s.key)
        const data = parseSkillFrontmatter(await fs.readFile(found[0].skillMdPath, "utf8"))
        if (Object.keys(data.frontmatter).some((k) => /hook/i.test(k)))
          throw new Error("此随包技能含自动钩子：" + s.key)
        session.check()
        await fs.mkdir(dirname(target), { recursive: true })
        await fs.cp(found[0].rootDir, target, { recursive: true, errorOnExist: true, force: false })
        protectMarketDirectory(target)
        await fs.writeFile(join(target, ".cmb-bot-dependency.json"), JSON.stringify(ref))
      })
      privateNames.add(s.key)
    } catch (e) {
      if (s.required) throw e
      await fs.rm(target, { recursive: true, force: true })
      skipped.add(s.key)
    }
  }
  for (const p of m.pluginDependencies) {
    try {
      const { ensureTemplatePlugin } = await import("../ipc/plugins")
      const installed = getPlugins().some(
        (i) => i.marketplace?.id === p.id || i.marketplace?.name === p.name
      )
      const session = installed ? undefined : (dependencySession ??= marketSession())
      const bytes = session ? await verifiedDependency("plugin", p, session) : undefined
      const applied = await ensureTemplatePlugin(p, bytes, () => session?.check(), {
        install: acceptedChanges.includes("将为整个 App 安装插件 " + p.name + " " + p.version),
        enable: acceptedChanges.includes("将为整个 App 启用插件 " + p.name)
      })
      if (applied !== "reused")
        await recordPluginChange(
          (applied === "enabled" ? "已为整个 App 启用 " : "已为整个 App 安装 ") + p.name
        )
      const sources = getEnabledPluginSkillSourceMetadata().filter(
        (i) =>
          !i.isProjectModePlugin &&
          getPlugins().some((v) => v.id === i.pluginId && v.marketplace?.id === p.id)
      )
      const provided = (
        await Promise.all(sources.map((i) => discoverSkills(i.sourceDir, i.maxDepth)))
      ).flat()
      for (const s of m.skills)
        if (
          s.source.kind === "plugin" &&
          s.source.pluginId === p.id &&
          new Set(provided.filter((i) => i.name === s.key).map((i) => i.rootDir)).size !== 1
        ) {
          if (s.required) throw new Error("插件中找不到唯一匹配的技能：" + s.key)
          skipped.add(s.key)
        }
    } catch (e) {
      const supplied = m.skills.filter(
        (s) => s.source.kind === "plugin" && s.source.pluginId === p.id
      )
      if (p.required || supplied.some((s) => s.required)) throw e
      skipped.add(p.name)
      supplied.forEach((s) => skipped.add(s.key))
    }
  }
  return { skipped, privateNames, verifiedExisting, checkSession: dependencySession?.check }
}
