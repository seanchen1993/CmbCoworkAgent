import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import { join } from "path"
import { app } from "electron"
import type { McpCapabilityService } from "../mcp/capability-types"
import { CODE_EXEC_DEFAULT_TIMEOUT_MS } from "./constants"
import { CodeExecBridge } from "./bridge"
import type { CodeExecHelperRequest, CodeExecResult, CodeExecRunner, CodeExecSession } from "./types"

const DEFAULT_TIMEOUT_MS = CODE_EXEC_DEFAULT_TIMEOUT_MS

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

async function resolveHelperEntryPath(): Promise<string> {
  const candidates = [
    join(__dirname, "code-exec-helper.js"),
    join(__dirname, "../code-exec-helper.js"),
    join(app.getAppPath(), "out/main/code-exec-helper.js"),
    join(app.getAppPath(), "dist-electron/main/code-exec-helper.js"),
    join(process.resourcesPath, "app.asar", "out/main/code-exec-helper.js"),
    join(process.resourcesPath, "app.asar.unpacked", "out/main/code-exec-helper.js")
  ]

  const matches = await Promise.all(candidates.map(async (candidate) => (
    await pathExists(candidate) ? candidate : null
  )))
  const match = matches.find((candidate): candidate is string => Boolean(candidate))
  if (!match) {
    throw new Error("Unable to locate bundled code_exec helper entry")
  }

  return match
}

export class LocalProcessRunner implements CodeExecRunner {
  constructor(private readonly capabilityService: McpCapabilityService) {}

  async run(session: CodeExecSession): Promise<CodeExecResult> {
    const signal = session.request.signal
    const bridge = new CodeExecBridge(this.capabilityService)
    const cancel = () => {
      void bridge.close()
    }
    let timeoutId: NodeJS.Timeout | undefined
    const timeoutMs = Math.max(1_000, session.request.timeoutMs ?? DEFAULT_TIMEOUT_MS)

    try {
      signal?.throwIfAborted()
      const helperPath = await resolveHelperEntryPath()
      const bridgePayload = await bridge.start()
      signal?.throwIfAborted()
      signal?.addEventListener("abort", cancel, { once: true })
      const helperRequest: CodeExecHelperRequest = {
        ...bridgePayload,
        code: session.request.code,
        params: session.request.params,
        timeoutMs
      }

      const payload = JSON.stringify(helperRequest)
      const child = spawn(process.execPath, [helperPath], {
        signal,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1"
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      })

      let stdout = ""
      let stderr = ""
      let timedOut = false

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf-8")
      })
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf-8")
      })

      timeoutId = setTimeout(() => {
        timedOut = true
        child.kill("SIGKILL")
      }, timeoutMs + 1_500)

      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once("error", reject)
        child.once("close", (code, signal) => resolve({ code, signal }))
        // Killing the helper can also fail an outstanding pipe write. Handle
        // that independently of the ChildProcess abort/error event.
        child.stdin.on("error", (error) => {
          if (signal?.aborted || timedOut) return
          child.kill()
          reject(error)
        })
        child.stdin.end(payload)
      })

      if (timedOut) {
        return {
          ok: false,
          output: JSON.stringify({ stage: "runtime", error: `Code execution timed out after ${timeoutMs}ms`, logs: stderr ? [stderr.trim()] : [] }, null, 2),
          logs: stderr ? [stderr.trim()] : [],
          stage: "runtime",
          error: `Code execution timed out after ${timeoutMs}ms`
        }
      }

      if (!stdout.trim()) {
        const error = stderr.trim() || `Helper exited with code ${exit.code ?? "unknown"}`
        return {
          ok: false,
          output: JSON.stringify({ stage: "bootstrap", error, logs: stderr ? [stderr.trim()] : [] }, null, 2),
          logs: stderr ? [stderr.trim()] : [],
          stage: "bootstrap",
          error
        }
      }

      const parsed = JSON.parse(stdout) as CodeExecResult
      if (stderr.trim()) {
        parsed.logs = [...parsed.logs, `[helper stderr] ${stderr.trim()}`]
      }
      if (!parsed.ok && !parsed.output) {
        parsed.output = JSON.stringify({
          stage: parsed.stage,
          error: parsed.error,
          logs: parsed.logs
        }, null, 2)
      }

      return parsed
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        output: JSON.stringify({ stage: "bootstrap", error: message, logs: [] }, null, 2),
        logs: [],
        stage: "bootstrap",
        error: message
      }
    } finally {
      clearTimeout(timeoutId)
      signal?.removeEventListener("abort", cancel)
      await bridge.close()
    }
  }
}
