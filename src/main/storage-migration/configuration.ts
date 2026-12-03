import { globalCommandHooks, isGlobalHooksFile, isGlobalHookScriptName, isRegularHookScript, relocateGlobalHookCommand } from "./global-hook-commands"
import { migrateSkillEvolutionBackups } from "./skill-evolution-backups"
import { migrateRequirementFiles } from "./requirement-files"
import { readFile, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, relative } from "node:path"
import { normalizeNativePathKey as panelProjectKey } from "../utils/native-path-key"
import { normalizeWorkspacePathKey } from "../../shared/workspace-path"
import { isWithin, writeJsonAtomic } from "./filesystem"

interface Paths {
  historyPath(value: string): string
  path(value: string, key: string): string
  hasOldRoot(value: string): boolean
}

// App-owned persisted configurations with an executable consumer, as opposed to arbitrary
// JSON documents users create in their projects. Unknown operational references block release.
const configurations = new Set([
  "agent-auto-commit-settings.json",
  "agent-auto-commit-workspace-cards.json",
  "approval-rules.json",
  "browser-cdp-config.json",
  "builtin-robot-settings.json",
  "chatx-config.json",
  "code-exec-settings.json",
  "code-exec-tools.json",
  "custom-model.json",
  "custom-models.json",
  "disabled-skills.json",
  "goal-settings.json",
  "git-panel-commit-history.json",
  "harness-deployUnitId-mapping.json",
  "harness-deployUnitId-mapping.v2.json",
  "harness-board-features.json",
  "harness-board-features.v2.json",
  "heartbeat-config.json",
  "hooks.json",
  "ide-settings.json",
  "keep-awake.json",
  "lsp-config.json",
  "mcp-connectors.json",
  "memory-settings.json",
  "optimizer-candidates.json",
  "pet-settings.json",
  "plugins.json",
  "routing-settings.json",
  "sandbox-settings.json",
  "scheduled-tasks.json",
  "settings.json",
  "skill-evolution-settings.json",
  "trusted-workspace-hooks.json"
])

// These root-level JSON files have a fixed location and share a field-by-field converter.
// Grant retirement and Git history lookup keys require the destination identity and tree.
export const preflightConfigurationNames = [...configurations].filter(
  (name) => name !== "trusted-workspace-hooks.json" && name !== "git-panel-commit-history.json"
)

const literalFields = new Set([
  "prompt",
  "description",
  "title",
  "name",
  "notes",
  "useScenario",
  "lastError",
  "lastRunError",
  "template",
  "displayName"
])

function isConfig(name: string): boolean {
  const path = name.replace(/\\/g, "/")
  return (
    configurations.has(path) || isGlobalHooksFile(path) ||
    /^(?:plugins|skills)\/.+\/(?:\.mcp\.json|plugin\.json|hooks\.json)$/.test(path)
  )
}

function migratePanelHistory(history: unknown, refs: Paths): Record<string, unknown> | undefined {
  if (!history || typeof history !== "object" || Array.isArray(history))
    throw new Error("Git 面板提交历史格式异常")
  const out: Record<string, unknown> = Object.create(null)
  const keys = new Map<string, boolean>()
  let changed = false
  const move = (path: string): string => {
    if (!isAbsolute(path)) return path
    const mapped = refs.path(path, "gitRoot")
    if (mapped !== path || process.platform !== "win32") return mapped
    // Old records may use the case returned by Git, whereas their lookup keys are lowercase.
    const key = panelProjectKey(path)
    const canonical = refs.path(key, "gitRoot")
    return canonical !== key ? canonical : path
  }
  for (const [key, records] of Object.entries(history)) {
    const mapped = move(key)
    const moved = mapped !== key
    const dest = moved ? panelProjectKey(mapped) : key
    const canonical = isAbsolute(dest) ? panelProjectKey(dest) : dest
    if (keys.has(canonical) && (moved || keys.get(canonical)))
      throw new Error("Git 面板提交历史迁移产生同名仓库键")
    keys.set(canonical, moved)
    changed ||= moved
    if (!Array.isArray(records) && moved) throw new Error("Git 面板提交历史记录格式异常")
    out[dest] = Array.isArray(records)
      ? records.map((record: unknown) => {
          if (
            !record ||
            typeof record !== "object" ||
            !("projectPath" in record) ||
            typeof record.projectPath !== "string"
          )
            return record
          const projectPath = move(record.projectPath)
          if (projectPath === record.projectPath) return record
          changed = true
          return { ...record, projectPath }
        })
      : records
  }
  return changed ? out : undefined
}

function parseReferencedConfig(name: string, raw: string, hasOldRoot: Paths["hasOldRoot"]): unknown {
  if (hasOldRoot(raw)) return JSON.parse(raw)
  if (!isGlobalHooksFile(name)) return undefined
  // JSON escaping can hide an absolute path in the raw bytes. Check the decoded command.
  // The global hook reader ignores malformed configs. Keep unrelated malformed files verbatim.
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export async function migrateOperationalConfigs(
  source: string,
  payload: string,
  target: string,
  names: string[],
  refs: Paths
): Promise<void> {
  await migrateRequirementFiles(source, payload, target, names, refs.historyPath)
  await migrateSkillEvolutionBackups(source, payload, target, names)
  const scriptKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path
  let publishedScripts: Set<string> | undefined
  const hasScript = (name: string) => {
    publishedScripts ??= new Set(names.filter(isGlobalHookScriptName).map(scriptKey))
    return publishedScripts.has(scriptKey(name)) && isRegularHookScript(payload, name)
  }
  for (const name of names.filter(isConfig)) {
    const path = join(payload, name)
    if (isGlobalHooksFile(name) && name !== "hooks.json") {
      // On a case-sensitive Windows directory, only the file the global reader opens is active.
      const active = await realpath(join(payload, "hooks.json")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined
        throw error
      })
      if (!active || relative(payload, active) !== name) continue
    }
    const raw = await readFile(path, "utf8")
    if (name === "trusted-workspace-hooks.json") {
      let grants: unknown
      try {
        grants = JSON.parse(raw)
      } catch {
        // The hook reader treats a malformed registry as having no grants.
        continue
      }
      if (!grants || typeof grants !== "object" || Array.isArray(grants)) continue
      // A grant belongs to the original workspace. Require confirmation for hooks
      // in the new physical copy, including a stale grant for the target spelling.
      const entries = Object.entries(grants)
      const retained = entries.filter(([workspace]) =>
        !isAbsolute(workspace) ||
        (refs.historyPath(workspace) === workspace && !isWithin(target, workspace))
      )
      if (retained.length !== entries.length) await writeJsonAtomic(path, Object.fromEntries(retained))
      continue
    }
    const config = parseReferencedConfig(name, raw, refs.hasOldRoot)
    if (config === undefined) continue
    if (name === "git-panel-commit-history.json") {
      const converted = migratePanelHistory(config, refs)
      if (converted) await writeJsonAtomic(path, converted)
      continue
    }
    const converted = convertOperationalConfig(name, config, source, refs, hasScript)
    if (converted !== undefined) await writeJsonAtomic(path, converted)
  }
}

function convertOperationalConfig(
  name: string,
  config: unknown,
  source: string,
  refs: Pick<Paths, "hasOldRoot"> & Partial<Pick<Paths, "path">>,
  hasScript: (name: string) => boolean
): unknown {
  const hooks = isGlobalHooksFile(name) ? globalCommandHooks(config) : undefined
  const unresolved: string[] = []
  const featureBindings = /^harness-board-features(?:\.v2)?\.json$/.test(name)
  const deploymentMappings = /^harness-deployUnitId-mapping(?:\.v2)?\.json$/.test(name)
  const cards = name === "agent-auto-commit-workspace-cards.json"
  if (name === "plugins.json" && !Array.isArray(config)) throw new Error("插件登记列表格式异常")
  let changed = false
  const map = (value: unknown, key: string, depth: number): unknown => {
    if (typeof value === "string") {
      if (!refs.hasOldRoot(value) || literalFields.has(key)) return value
      let next = value
      if (
        (["scheduled-tasks.json", "heartbeat-config.json"].includes(name) && key === "workDir") ||
        (cards && key === "workspacePath") ||
        ((featureBindings || deploymentMappings) && key === "localRepoPath") ||
        (name === "settings.json" &&
          ["workDir", "workspacePath", "workingDirectory", "cwd", "filePath"].includes(key))
      ) {
        next = refs.path?.(value, key === "localRepoPath" ? "workspacePath" : key) ?? value
      } else if (name === "plugins.json" && key === "path" && depth === 2) {
        if (!isAbsolute(value) || relative(dirname(value), join(source, "plugins"))) {
          throw new Error("插件登记的安装目录不是应用托管插件，无法确认卸载边界")
        }
        next = refs.path?.(value, "installedPluginPath") ?? value
      } else if (isAbsolute(value) && !isWithin(source, value)) {
        return value
      } else {
        const field = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key) ? key : "未识别字段"
        throw new Error("配置 " + name + " 的 " + field + " 仍引用旧数据目录，请先更新对应配置")
      }
      changed ||= value !== next
      return next
    }
    if (Array.isArray(value)) return value.map((item) => map(item, key, depth + 1))
    if (!value || typeof value !== "object") return value
    const out: Record<string, unknown> = Object.create(null)
    for (const [field, fieldValue] of Object.entries(value)) {
      let dest = field
      if (refs.hasOldRoot(field)) {
        if (!cards || depth !== 0 || !isAbsolute(field)) {
          throw new Error("配置 " + name + " 有尚未迁移的路径键，已保全原始配置")
        }
        if (refs.path) dest = normalizeWorkspacePathKey(refs.path(field, "workspace_key"))
        changed ||= dest !== field
      }
      if (Object.prototype.hasOwnProperty.call(out, dest))
        throw new Error("配置迁移产生同名路径键：" + name)
      const hook = value as Record<string, unknown>
      const commandLocation = field === "command" ? hooks?.get(hook) : undefined
      if (commandLocation && typeof fieldValue === "string" && refs.hasOldRoot(fieldValue)) {
        const command = relocateGlobalHookCommand(hook, source, hasScript, refs.hasOldRoot)
        if (command === undefined && hook.enabled !== false) unresolved.push(commandLocation)
        out[dest] = command ?? fieldValue
        changed ||= command !== undefined
      } else if (featureBindings && key === "sessionWorkspace" && field === "path" &&
        "source" in value && value.source === "directory" && typeof fieldValue === "string") {
        out[dest] = refs.path?.(fieldValue, "workspacePath") ?? fieldValue
        changed ||= out[dest] !== fieldValue
      } else {
        out[dest] = map(fieldValue, field, depth + 1)
      }
    }
    return out
  }
  const converted = map(config, "", 0)
  if (unresolved.length) {
    const fields = unresolved.slice(0, 6).join("、")
    throw new Error(
      `配置 ${name} 有 ${unresolved.length} 条命令仍引用旧数据目录（${fields}）。` +
      "请撤回未提交的迁移，在原应用的 Hooks 设置中核对这些命令和脚本是否存在。" +
      '全局脚本可使用相对路径，例如 node "./hooks/audit.js"。'
    )
  }
  return changed ? converted : undefined
}

export function checkOperationalConfig(
  name: string,
  raw: string,
  source: string,
  hasOldRoot: Paths["hasOldRoot"]
): void {
  const config = parseReferencedConfig(name, raw, hasOldRoot)
  if (config !== undefined) {
    convertOperationalConfig(name, config, source, { hasOldRoot },
      (script) => isRegularHookScript(source, script))
  }
}
