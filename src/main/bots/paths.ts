import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs"
import { BotError } from "../../shared/bots/contracts"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { join, relative, isAbsolute, sep } from "node:path"
import { botIdentifier } from "../../shared/bots/validation"

/** Control paths are host-owned; no renderer path or model output is accepted here. */
export function botDirectory(root: string, kind: "workspaces" | "memories" | "attachments", botId: string): string {
  botIdentifier(botId)
  mkdirSync(root, { recursive: true })
  const base = realpathSync(root)
  const category = join(base, kind)
  mkdirSync(category, { recursive: true })
  if (lstatSync(category).isSymbolicLink()) throw new Error("Bot 数据目录不能是符号链接")
  const result = join(category, botId)
  mkdirSync(result, { recursive: true })
  if (lstatSync(result).isSymbolicLink()) throw new Error("Bot 工作目录不能是符号链接")
  const actual = realpathSync(result),
    fromRoot = relative(base, actual)
  if (fromRoot.startsWith("..") || isAbsolute(fromRoot)) throw new Error("Bot 数据目录超出范围")
  return actual
}

/** Default/private directories move into group storage. A live reference must be outside Bot data. */
export function groupTaskExternalDirectory(botId: string, directory: string): boolean {
  const base = join(getCmbCoworkAgentDataRoot(), "bots")
  const botsRoot = existsSync(base) ? realpathSync(base) : base
  const privateRoot = join(botsRoot, "workspaces", botIdentifier(botId))
  const inside = (root: string, child: string) => {
    const diff = relative(root, child)
    return diff !== ".." && !diff.startsWith(".." + sep) && !isAbsolute(diff)
  }
  if (inside(privateRoot, directory)) return false
  if (!isAbsolute(directory) || inside(botsRoot, directory) || inside(directory, botsRoot))
    throw new BotError("CONFLICT", "这个任务的工作目录包含 Bot 的其他数据，请选择单独的任务目录。")
  return true
}
