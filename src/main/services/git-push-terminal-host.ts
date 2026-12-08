import { execFile } from "node:child_process"
import { createRequire } from "node:module"
import path from "node:path"
import type { IPty } from "node-pty"

const appRoot = path.join(__dirname, "..", "..")
// The bundled entry runs outside ASAR, while node-pty resolves its helper inside ASAR.
const requirePty = createRequire(
  process.platform === "darwin" && path.basename(appRoot) === "app.asar.unpacked"
    ? path.join(appRoot, "..", "app.asar", "package.json")
    : __filename
)
const { spawn } = requirePty("node-pty") as typeof import("node-pty")

// One host per private terminal. Exiting also releases ConPTY's native worker
// and pipes after a normal Git exit; no terminal replay or shared PTY registry.
let pty: IPty | undefined
let stopping = false
let output = ""
let flushTimer: NodeJS.Timeout | undefined

function flush(): void {
  clearTimeout(flushTimer)
  flushTimer = undefined
  if (output && process.connected) process.send?.({ output })
  output = ""
}

function stop(): void {
  if (stopping) return
  stopping = true
  if (!pty) process.exit(1)
  const child = pty
  if (process.platform === "win32") {
    execFile(
      path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
      ["/PID", String(child.pid), "/T", "/F"],
      {
        windowsHide: true,
        timeout: 3000
      },
      (error) => {
        if (error && pty) pty.kill()
      }
    )
  } else {
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch {
      child.kill()
    }
  }
}

process.on("disconnect", stop)
process.on(
  "message",
  (message: {
    executable?: string
    cwd?: string
    args?: string[]
    env?: NodeJS.ProcessEnv
    answer?: string
    cancel?: boolean
  }) => {
    if (message.cancel) return stop()
    if (stopping) return
    if (pty) {
      if (typeof message.answer === "string") pty.write(message.answer + "\r")
      return
    }
    if (
      !message.args ||
      !message.env ||
      !message.cwd ||
      !message.executable ||
      !path.isAbsolute(message.executable)
    )
      return
    pty = spawn(message.executable, message.args, {
      cwd: message.cwd,
      env: message.env,
      name: "dumb",
      cols: 90,
      rows: 24
    })
    process.send?.({ pid: pty.pid })
    pty.onData((chunk) => {
      output += chunk
      if (output.length >= 8192) flush()
      else flushTimer ??= setTimeout(flush, 16)
    })
    pty.onExit(({ exitCode, signal }) => {
      pty = undefined
      flush()
      const code = exitCode === 0 && !signal ? 0 : 1
      if (process.connected) process.send?.({ finished: true }, () => process.exit(code))
      else process.exit(code)
    })
  }
)
