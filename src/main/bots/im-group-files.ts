import { lstat } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { BotError } from "../../shared/bots/contracts"
import type { BotImFileScope, BotImFileSource } from "../../shared/bots/im-channel"
import { BOT_IM_FILE_MAX_BYTES } from "../../shared/bots/im-file"
import { botIdentifier } from "../../shared/bots/validation"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { getThreadCore } from "../db"
import { botDirectory } from "./paths"
import { parseBotDeliveredFileSource, readImGroupDelivery } from "./delivery-receipt"
import { snapshotBotDeliveryFile } from "./file-copy"
import { resolveBotWorkspaceFile } from "./workspace-file"
import type { LocalBotHost } from "./host"

const changed = () => new BotError("CONFLICT", "群接入或文件已变化，请刷新后重试。")

export function parseImFileScope(value: BotImFileScope): BotImFileScope {
  if (!Number.isSafeInteger(value?.bindingVersion) || value.bindingVersion < 1) throw changed()
  return {
    botId: botIdentifier(value.botId),
    bindingId: botIdentifier(value.bindingId),
    threadId: botIdentifier(value.threadId),
    bindingVersion: value.bindingVersion
  }
}

export function imFileContext(host: LocalBotHost, target: BotImFileScope) {
  const scope = parseImFileScope(target)
  const lookup = () => {
    const { workspaceId } = host.imFileWorkspace(scope)
    const root = botDirectory(join(getCmbCoworkAgentDataRoot(), "bots"), "workspaces", workspaceId)
    const row = getThreadCore(scope.threadId)
    if (row) {
      const meta = JSON.parse(row.metadata || "{}")
      if (
        meta.botId !== scope.botId ||
        meta.botHostId !== "local" ||
        meta.botWorkId ||
        meta.botGroupId ||
        meta.botSpaceId ||
        meta.workspacePath !== root
      )
        throw changed()
    }
    return root
  }
  const workspace = lookup()
  const validate = () => {
    if (lookup() !== workspace) throw changed()
  }
  return { scope, workspace, validate }
}

/** Only the visible, relative library namespace is addressable. A card uses a receipt instead. */
export async function imLibraryPath(workspace: string, fileId: string) {
  if (
    typeof fileId !== "string" ||
    !fileId ||
    fileId.split(/[\\/]/).some((part) => !part || part.startsWith(".") || part.includes(":"))
  )
    throw new BotError("INVALID_INPUT", "请选择本群资料库内的文件。")
  const path = await resolveBotWorkspaceFile(workspace, fileId)
  if (resolve(workspace, fileId) !== path || (await lstat(path)).nlink !== 1) throw changed()
  return path
}

export async function sendImGroupFile(
  host: LocalBotHost,
  target: BotImFileScope,
  source: BotImFileSource,
  validateWindow: () => void
) {
  const { scope, workspace, validate } = imFileContext(host, target)
  const signal = new AbortController().signal
  if (source?.kind === "delivery") {
    const receipt = parseBotDeliveredFileSource({ ...source, threadId: scope.threadId })
    const { file, path, digest } = readImGroupDelivery(receipt, workspace)
    if (file.size > BOT_IM_FILE_MAX_BYTES)
      throw new BotError("INVALID_INPUT", "单个文件不能超过 50 MiB。")
    // Verify the digest of the retained bytes, never fall back to the edited live file.
    await snapshotBotDeliveryFile(workspace, path, signal, workspace, BOT_IM_FILE_MAX_BYTES, {
      digest,
      size: file.size
    })
    validateWindow()
    validate()
    if (readImGroupDelivery(receipt, workspace).path !== path) throw changed()
    return host.sendImGroupFile(scope, file)
  }
  if (source?.kind !== "library") throw changed()
  const filePath = await imLibraryPath(workspace, source.fileId)
  const checkFile = async () => {
    const stat = await lstat(filePath)
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size !== source.size ||
      stat.mtime.toISOString() !== source.modifiedAt
    )
      throw changed()
  }
  await checkFile()
  const snapshot = await snapshotBotDeliveryFile(
    workspace,
    filePath,
    signal,
    workspace,
    BOT_IM_FILE_MAX_BYTES
  )
  await checkFile()
  validateWindow()
  validate()
  return host.sendImGroupFile(scope, { filePath, name: basename(filePath), ...snapshot })
}
