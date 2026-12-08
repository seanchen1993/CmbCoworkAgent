import { AsyncLocalStorage } from "node:async_hooks"
import { isAbsolute, join, relative, sep } from "node:path"
import type { BotDefinition } from "../../shared/bots/contracts"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { getEnabledPluginSkillSourceMetadata, getPlugins } from "../storage"

const scope = new AsyncLocalStorage<BotDefinition | undefined>()
export function templateDirectory(id: string, kind: "resources" | "drafts") {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id))
    throw new Error("模板安装编号无效")
  return join(getCmbCoworkAgentDataRoot(), "bots", "template-" + kind, id)
}
export function withBotTemplate<T>(bot: BotDefinition, run: () => T): T {
  return scope.run(bot.templateSource ? bot : undefined, run)
}
export function templateSkills(bot = scope.getStore()): string[] {
  return bot?.templateSource?.skillKeys.length
    ? [join(templateDirectory(bot.id, "resources"), "skills")]
    : []
}
export function templateAssetGuide(
  connectors?: () => { id: string; name: string; enabled: boolean }[]
): string {
  const bot = scope.getStore()
  const selected = Object.entries(bot?.templateSource?.connections ?? {})
  const local = selected.length ? connectors?.() : undefined
  const guide = selected.length
    ? "\nUser-selected local connectors: " +
      JSON.stringify(
        selected.map(([use, id]) => ({
          use,
          connector: local?.find((c) => c.id === id && c.enabled)?.name ?? null
        }))
      )
    : ""
  return (
    guide +
    (bot?.templateSource?.assetPaths.length
      ? "\nTemplate reference files available to this Bot: " +
        JSON.stringify(
          bot.templateSource.assetPaths.map((p) => join(templateDirectory(bot.id, "resources"), p))
        )
      : "")
  )
}

/** A global installation added later cannot shadow this Bot's copy. */
export function templateSkillFilter(bot = scope.getStore()) {
  const source = bot?.templateSource
  if (!source) return undefined
  const roots = new Map<string, string[]>()
  const privateRoots = templateSkills(bot)
  for (const name of source.skillKeys) roots.set(name, privateRoots)
  if (source.pluginSkills && Object.keys(source.pluginSkills).length) {
    const plugins = getPlugins()
    const dirs = getEnabledPluginSkillSourceMetadata().filter((s) => !s.isProjectModePlugin)
    for (const [name, marketId] of Object.entries(source.pluginSkills)) {
      const plugin = plugins.find((p) => p.enabled && p.marketplace?.id === marketId)
      roots.set(
        name,
        dirs.filter((d) => d.pluginId === plugin?.id).map((d) => d.sourceDir)
      )
    }
  }
  if (!roots.size) return undefined
  return (skill: { name: string; rootDir: string }) => {
    const allowedRoots = roots.get(skill.name)
    return (
      !allowedRoots ||
      allowedRoots.some((root) => {
        const path = relative(root, skill.rootDir)
        return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path)
      })
    )
  }
}
