import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import { z } from "zod"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { checkDecision, decisionCheckSchema } from "../decision/check"
import { getDecisionTurn } from "../decision/config"
import { LocalCallBridge } from "../local-call-bridge"
import { collectDiff } from "./changed-files"
import type { HookContext } from "./runner"
import type { HookEvent } from "./types"

const diffSchema = z.strictObject({ files: z.array(z.string().min(1)).optional() })
let moduleDir: string | undefined

async function pythonModuleDir(): Promise<string> {
  if (moduleDir) return moduleDir
  // Scripts run directly with tsx have the Python source next to this file.
  if (!import.meta.env) return join(__dirname, "python")
  // Bundle the source with app.asar so incremental updates and rollbacks carry it.
  const { default: source } = await import("./python/devclaw_hooks.py?raw")
  if (moduleDir) return moduleDir
  const version = createHash("sha256").update(source).digest("hex").slice(0, 16)
  const dir = join(getCmbCoworkAgentDataRoot(), "hook-python", version)
  const target = join(dir, "devclaw_hooks.py")
  if (!existsSync(target)) {
    mkdirSync(dir, { recursive: true })
    const temp = target + "." + randomUUID() + ".tmp"
    try {
      writeFileSync(temp, source)
      renameSync(temp, target)
    } catch (error) {
      rmSync(temp, { force: true })
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !existsSync(target)) throw error
    }
  }
  moduleDir = dir
  return dir
}

export async function withHookBridge<T>(
  event: HookEvent,
  context: HookContext,
  env: Record<string, string>,
  timeout: number,
  parentSignal: AbortSignal | undefined,
  run: () => Promise<T>
): Promise<T> {
  // Capture before starting the HTTP server, including for detached commands.
  const turn = context.agentId || context.subagent ? undefined : getDecisionTurn(context.sessionId)
  const root = context.workspaceHookCwd ?? context.workspacePath
  const files = context.changedFiles ?? []
  const controller = new AbortController()
  const signal = parentSignal
    ? AbortSignal.any([controller.signal, parentSignal])
    : controller.signal
  const bridge = new LocalCallBridge(
    {
      async invoke(name, args) {
        if (signal.aborted) return { ok: false, reason: "cancelled" }
        const invalid = { ok: false, reason: "invalid_input" }
        if (name === "decide") {
          const input = decisionCheckSchema.safeParse(args)
          if (!input.success) return invalid
          return checkDecision(turn, input.data, "hook." + event, signal)
        }
        if (name !== "get_changed_diff") return invalid
        const input = diffSchema.safeParse(args)
        if (!input.success) return invalid
        const requested = input.data.files ?? files
        if (!requested.length) return { ok: true, diff: "", truncated: false, skipped_files: [] }
        if (!root) return { ok: false, reason: "workspace_unavailable" }
        const allowed = new Set(files)
        if (requested.some((file) => !allowed.has(file))) {
          return { ok: false, reason: "invalid_files" }
        }
        try {
          return await collectDiff(root, requested, signal)
        } catch {
          return { ok: false, reason: signal.aborted ? "cancelled" : "diff_failed" }
        }
      }
    },
    1024 * 1024
  )

  for (const key of Object.keys(env)) {
    if (/^(?:DECISION_API_KEY__|DEVCLAW_HOOK_(?:PORT|TOKEN)$)/i.test(key)) delete env[key]
  }
  try {
    const dir = await pythonModuleDir()
    const key =
      process.platform === "win32"
        ? (Object.keys(env).find((name) => name.toUpperCase() === "PYTHONPATH") ?? "PYTHONPATH")
        : "PYTHONPATH"
    env[key] = env[key] ? dir + delimiter + env[key] : dir
    const { bridgeUrl, token } = await bridge.start()
    env.DEVCLAW_HOOK_PORT = new URL(bridgeUrl).port
    env.DEVCLAW_HOOK_TOKEN = token
  } catch {
    // Commands that do not call the helper can still run.
    console.warn("[Hooks] Python helper unavailable", event)
  }
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    return await run()
  } finally {
    clearTimeout(timer)
    controller.abort()
    await bridge.close()
  }
}
