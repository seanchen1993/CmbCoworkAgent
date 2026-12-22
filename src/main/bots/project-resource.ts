import { BotError } from "../../shared/bots/contracts"
import { getThreadCore } from "../db"
import { prepareBotThread } from "./runtime-adapter"
import type { LocalBotHost } from "./host"

/** Use only the active binding and its original thread. A missing project never falls back to private files. */
export function projectResourceWorkspace(
  host: LocalBotHost,
  botId: string,
  threadId: string,
  purpose: "library" | "composer" = "library"
) {
  function resolve() {
    const { spaceId } =
      purpose === "composer"
        ? host.requireDesktopProjectThread(botId, threadId)
        : host.requireProjectThread(botId, threadId)
    const { workspacePath } = JSON.parse(getThreadCore(threadId)?.metadata || "{}")
    if (typeof workspacePath !== "string" || !workspacePath.trim())
      throw new BotError("CONFLICT", "项目主会话工作目录无效")
    const bot = host.getBot(botId)
    const workspace = prepareBotThread(
      bot,
      { threadId, spaceId, origin: { kind: "user" } },
      undefined,
      undefined,
      true,
      { spaceId, workspacePath }
    )
    return { bot, workspace }
  }
  const { bot, workspace } = resolve()
  const validate = () => {
    const current = resolve()
    if (current.workspace !== workspace)
      throw new BotError("CONFLICT", "项目工作区已变化，请重新选择文件")
    return current.bot
  }
  const validateLive = async () => {
    await host.assertProjectWorkspace(botId, threadId, workspace)
    validate()
  }
  return { bot, workspace, validate, validateLive }
}
