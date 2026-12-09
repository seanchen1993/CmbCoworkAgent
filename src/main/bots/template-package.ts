import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { parseCreateBot, parseSchedule } from "../../shared/bots/validation"
import type { BotSchedule } from "../../shared/bots/contracts"
import {
  templateMcpSetupHints,
  templateSelectionLimits,
  type TemplateMcpConfig,
  type TemplateRoutine
} from "../../shared/bots/templates"
import { parseSkillFrontmatter } from "../skills/frontmatter"
import { assertOriginalUpload } from "../services/market-content"
import { extractZipStreaming } from "../services/design/streaming-zip"
import { templateRemoteSchema } from "./template-connections"

export const limits = {
  maxEntries: 1000,
  validatePath: portablePath,
  maxZipBytes: 32 << 20,
  maxFiles: 1000,
  maxTotalBytes: 50 << 20,
  maxFileBytes: 16 << 20,
  maxHtmlBytes: 4 << 20
}
export const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")
const name = z.string().trim().min(1).max(100)
export const key = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/, "模板标识只支持字母、数字、短横线和下划线")
export const version = z
  .string()
  .max(64)
  .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[a-zA-Z0-9.-]+)?$/, "版本格式如 1.0.0")
const identity = { id: name, name: key, version, sha256: z.string().regex(/^[a-f0-9]{64}$/) }
const plugin = z.object({ ...identity, required: z.boolean().default(true) }).strict()
export type PluginRequirement = z.infer<typeof plugin>
const source = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bundled"), path: z.string() }).strict(),
  z.object({ kind: z.literal("plugin"), pluginId: name }).strict(),
  z.object({ kind: z.literal("market"), ...identity }).strict(),
  z
    .object({
      kind: z.literal("organization"),
      skillId: z.number().int().positive(),
      versionId: z.number().int().positive(),
      sha256: identity.sha256
    })
    .strict()
])
const recipe = z
  .object({
    key,
    name,
    message: z.string().min(1).max(30000),
    frequency: z.enum(["daily", "weekly", "weekdays", "once", "interval"]),
    weekday: z.number().optional(),
    runAtTime: z.string().optional(),
    runAt: z.string().optional(),
    intervalMinutes: z.number().optional()
  })
  .strict()
export const manifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    template: z
      .object({ key, version, displayName: name.max(80), description: z.string().max(2000) })
      .strict(),
    bot: z
      .object({
        instructionsFile: z.literal("bot/instructions.md"),
        label: z.string().max(80).optional(),
        memoryMode: z.enum(["enabled", "disabled"]).optional(),
        color: z.string().optional(),
        shape: z.string().optional(),
        allowedSkillNames: z.array(name).max(512).nullable().optional()
      })
      .strict(),
    skills: z
      .array(z.object({ key: name, source, required: z.boolean().default(true) }).strict())
      .max(128)
      .default([]),
    assets: z
      .array(z.object({ path: z.string(), purpose: z.literal("reference") }).strict())
      .max(200)
      .default([]),
    pluginDependencies: z.array(plugin).max(32).default([]),
    setup: z
      .object({
        model: z.literal("host-default").optional(),
        project: z
          .object({ required: z.literal(false) })
          .strict()
          .optional(),
        connections: z
          .array(z.object({ kind: name, required: z.boolean() }).strict())
          .max(32)
          .default([])
      })
      .strict()
      .optional(),
    memories: z
      .array(
        z
          .object({
            name: z
              .string()
              .trim()
              .min(1)
              .max(120)
              .regex(/^[^\x00\r\n]+$/),
            content: z
              .string()
              .trim()
              .min(1)
              .max(12_000)
              .regex(/^[^\x00]+$/)
          })
          .strict()
      )
      .max(templateSelectionLimits.memories)
      .optional(),
    routines: z.array(recipe).max(100).default([])
  })
  .strict()
type PackageManifest = z.infer<typeof manifestSchema>
export type TemplateManifest = Omit<PackageManifest, "setup"> & {
  setup?: Omit<NonNullable<PackageManifest["setup"]>, "connections"> & {
    connections: ({ kind: string; required: boolean } & TemplateMcpConfig)[]
  }
}

const mcpFile = z
  .object({
    mcpServers: z.record(name, templateRemoteSchema),
    "x-devclaw-setup": z.record(name, z.enum(templateMcpSetupHints)).optional()
  })
  .strict()

export function portablePath(path: string) {
  if (path === ".mcp.json") return path
  if (
    path.split("/").length > 20 ||
    path.length > 512 ||
    path !== path.normalize("NFC") ||
    path.includes("\\") ||
    path
      .split("/")
      .some(
        (part) =>
          !part ||
          part.startsWith(".") ||
          /[. ]$|[<>:"|?*\u0000-\u001f]/.test(part) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) ||
          /^(node_modules|hooks|hooks\.json|id_rsa|id_ed25519|credentials\.json|__MACOSX)$/i.test(
            part
          )
      )
  )
    throw new Error("模板包含不可分享的路径或自动钩子：" + path)
  return path
}
export function checkText(text: string, label: string) {
  if (
    /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{20,}|(?:api[_-]?key|access[_-]?token|password)\s*[:=]\s*["']?[A-Za-z0-9+/_=-]{12,}|(?:[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/]|\/(?:Users|home)\/[^/\s]+\/))/i.test(
      text
    )
  )
    throw new Error(label + " 包含疑似凭据或个人绝对路径，请修改后分享")
}
function unique(names: string[]) {
  if (new Set(names.map((n) => n.normalize("NFC").toLowerCase())).size !== names.length)
    throw new Error("模板里有重复名称或路径")
}
export function routineReason(s: BotSchedule) {
  if (
    s.taskWakeup ||
    s.workMonitor ||
    s.fixedReminder ||
    s.groupWorkSchedule ||
    s.sourceTaskId ||
    (s.audienceKey && s.audienceKey !== "desktop") ||
    (s.workId && !s.dedicatedWork) ||
    s.delivery ||
    s.explicitSkill
  )
    return "这项安排依赖原任务、特定技能或接收方"
  return undefined
}
export function portableRoutine(schedule: BotSchedule, index: number): TemplateRoutine {
  const reason = routineReason(schedule)
  if (reason) throw new Error(reason)
  const { enabled: _enabled, ...timing } = parseSchedule(schedule)
  return { ...timing, key: "routine-" + (index + 1) }
}
export async function readTemplateManifest(dir: string): Promise<TemplateManifest> {
  const raw = await readFile(join(dir, "bot-package.json"), "utf8")
  if (raw.length > 512000) throw new Error("模板清单过大")
  let declaration: unknown
  try {
    declaration = JSON.parse(raw)
  } catch {
    throw new Error("无法读取模板清单，请检查 bot-package.json 的格式")
  }
  const parsed = manifestSchema.safeParse(declaration)
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".")
    throw new Error(
      field === "schemaVersion"
        ? "请升级 App 后再打开这个版本的 Bot 模板"
        : "模板清单含有无效或暂不支持的配置" + (field ? "（" + field + "）" : "")
    )
  }
  const manifest = parsed.data
  let rawMcp: string
  try {
    rawMcp = await readFile(join(dir, ".mcp.json"), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return manifest
    throw error
  }
  if (rawMcp.length > 65536) throw new Error("模板中的 MCP 配置过大")
  let mcpDeclaration: unknown
  try {
    mcpDeclaration = JSON.parse(rawMcp)
  } catch {
    throw new Error("无法读取模板中的 .mcp.json")
  }
  const parsedMcp = mcpFile.safeParse(mcpDeclaration)
  if (!parsedMcp.success) throw new Error("模板中的 MCP 服务配置或自行配置说明无效")
  const servers = parsedMcp.data.mcpServers
  const hints = parsedMcp.data["x-devclaw-setup"] ?? {}
  const keys = new Set([...Object.keys(servers), ...Object.keys(hints)])
  const setup = manifest.setup
  if (!setup || !keys.size || [...keys].some((k) => !setup.connections.some((c) => c.kind === k))) {
    throw new Error("模板中的 MCP 服务与声明不一致")
  }
  for (const [key, hint] of Object.entries(hints)) {
    // Manual-only entries must never acquire an executable endpoint from the same file.
    if ((hint === "credentials") !== Object.hasOwn(servers, key))
      throw new Error("模板中的 MCP 服务与自行配置说明不一致")
  }
  return {
    ...manifest,
    setup: {
      ...setup,
      connections: setup.connections.map((c) => ({
        ...c,
        ...(Object.hasOwn(servers, c.kind) ? { remote: servers[c.kind] } : {}),
        ...(Object.hasOwn(hints, c.kind) ? { setupHint: hints[c.kind] } : {})
      }))
    }
  }
}

export async function inspectPackage(zip: string, dir: string) {
  const { files } = await extractZipStreaming(zip, dir, limits)
  if (!files.includes("bot-package.json")) throw new Error("压缩包根目录缺少 bot-package.json")
  const manifest = await readTemplateManifest(dir)
  const { bot, skills, template, assets, routines, pluginDependencies } = manifest
  unique(manifest.setup?.connections.map((c) => c.kind) ?? [])
  unique(skills.map((s) => s.key))
  unique(assets.map((a) => a.path))
  unique(routines.map((r) => r.key))
  unique(pluginDependencies.map((p) => p.id))
  const selected = bot.allowedSkillNames
  if (selected) {
    unique(selected)
    if (
      selected.some((k) => !skills.some((s) => s.key === k)) ||
      skills.some((s) => !selected.includes(s.key))
    )
      throw new Error("所选技能与模板声明不一致")
  }
  const skillRoots: string[] = []
  const requiredFiles = new Set(["bot-package.json", bot.instructionsFile])
  if (manifest.setup?.connections.some((c) => c.remote || c.setupHint))
    requiredFiles.add(".mcp.json")
  for (const { key, source } of skills) {
    if (source.kind === "plugin" && !pluginDependencies.some((p) => p.id === source.pluginId))
      throw new Error("未声明插件依赖：" + key)
    if (source.kind !== "bundled") continue
    if (!/^skills\/[^/]+$/.test(portablePath(source.path)))
      throw new Error("技能应在 skills 下的独立目录中")
    skillRoots.push(source.path)
    requiredFiles.add(source.path + "/SKILL.md")
  }
  unique(skillRoots)
  unique([
    ...skillRoots,
    ...skills
      .filter((s) => s.source.kind === "market" || s.source.kind === "organization")
      .map((s) => "skills/dep-" + digest(s.key).slice(0, 16))
  ])
  for (const asset of assets) {
    if (!/^(references|templates)\/.+/.test(portablePath(asset.path)))
      throw new Error("资料应放在 references 或 templates 下")
    requiredFiles.add(asset.path)
  }
  for (const path of requiredFiles)
    if (!files.includes(path)) throw new Error("模板缺少文件：" + path)
  for (const path of files) {
    portablePath(path)
    if (
      !requiredFiles.has(path) &&
      (!skillRoots.some((root) => path.startsWith(root + "/")) || /\/skill\.md$/i.test(path))
    )
      throw new Error("未声明的模板文件：" + path)
    const bytes = await readFile(join(dir, path))
    assertOriginalUpload(bytes, path)
    if (/\.(md|txt|ya?ml|json|[cm]?js|ts|py|sh|csv|java)$/i.test(path))
      checkText(bytes.toString("utf8"), path)
  }
  for (const skill of skills) {
    if (skill.source.kind !== "bundled") continue
    const fm = parseSkillFrontmatter(
      await readFile(join(dir, skill.source.path, "SKILL.md"), "utf8")
    ).frontmatter
    if (Object.keys(fm).some((k) => /hook/i.test(k)))
      throw new Error("随包技能暂不支持自动钩子：" + skill.key)
    if ((fm.name ?? skill.source.path.slice(7)) !== skill.key)
      throw new Error("技能名称与 SKILL.md 不一致：" + skill.key)
  }
  const profile = parseCreateBot({
    ...bot,
    name: template.displayName,
    instructions: await readFile(join(dir, bot.instructionsFile), "utf8"),
    modelRef: null,
    color: bot.color ?? "#169F90"
  })
  for (const r of routines) parseSchedule({ ...r, enabled: false })
  return { manifest, profile, files }
}
