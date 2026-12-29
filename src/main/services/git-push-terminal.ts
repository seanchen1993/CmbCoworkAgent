import { BrowserWindow, webContents } from "electron"
import { execFile, fork, type ChildProcess } from "node:child_process"
import { join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import type { GitPushFailureKind } from "../../shared/git-push-recovery"
import {
  classifyGitPushError,
  confirmedPorcelainDestination,
  isDryRunPush,
  missingPushDestination,
  porcelainRejection,
  type PorcelainPushStatus
} from "./git-push-errors"
import { resolvePrivateGitExecutable } from "./git-push-executable"

const terminalPage = (
  title: string,
  cancelLabel: string
) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'">
<title>${title}</title><style>
body{margin:24px;font:14px system-ui,sans-serif;color:#18202a;background:#fff}
h1{font-size:20px;margin:0}p{color:#485461}
pre{background:#172029;color:#edf4fa;padding:12px;overflow:auto;height:130px;white-space:pre-wrap;overflow-wrap:anywhere}
form{display:flex;align-items:center;gap:8px}input,button{font:inherit;padding:7px}
input{flex:1;min-width:0}button{cursor:pointer}
</style><h1>${title}</h1><p>按终端提示输入用户名、密码或令牌，按 Enter 发送。</p>
<pre role="log" aria-label="Git 终端输出"></pre>
<form autocomplete="off"><input aria-label="终端输入" type="password" maxlength="16384" spellcheck="false" autocomplete="off">
<button type="submit">发送</button><button type="button" id="cancel">${cancelLabel}</button></form></html>`

interface PrivateGitTerminalOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  owner?: string
  operationId?: string
  cloneFailure?: (output: string) => Error
  webContentsId?: number
}

function gitTerminalText(output: string): string {
  // ConPTY may render a tab to the next tab stop as an ANSI cursor-forward command.
  // eslint-disable-next-line no-control-regex
  const text = output.replace(/\x1b\[([1-8]?)C/g, (_, width: string) =>
    " ".repeat(Number(width || 1))
  )
  // ConPTY also jumps to column one of a row instead of writing blank lines.
  // Preserve that line boundary before stripping the remaining terminal controls.
  // eslint-disable-next-line no-control-regex
  return stripVTControlCharacters(text.replace(/\x1b\[\d+;1H/g, "\n")).replaceAll("\r", "")
}

export async function runPrivateGitTerminal(
  args: string[],
  options: PrivateGitTerminalOptions,
  candidateDestination?: string
): Promise<boolean | void> {
  const { signal, webContentsId, cloneFailure } = options
  const title = cloneFailure ? "知识库 Git 认证" : "Git 推送认证"
  const cancelLabel = cloneFailure ? "取消更新" : "取消推送"
  const closedMessage = cloneFailure ? "发起更新的窗口已关闭" : "发起推送的窗口已关闭"
  signal.throwIfAborted()
  const sender = webContentsId && webContents.fromId(webContentsId)
  const parent = sender && BrowserWindow.fromWebContents(sender)
  if (!parent || parent.isDestroyed()) throw new Error(closedMessage)
  const executable = await resolvePrivateGitExecutable(options.cwd)
  signal.throwIfAborted()
  if (parent.isDestroyed() || sender.isDestroyed()) throw new Error(closedMessage)
  const dialog = new BrowserWindow({
    parent,
    width: 640,
    height: 360,
    minWidth: 480,
    minHeight: 320,
    show: false,
    autoHideMenuBar: true,
    title,
    webPreferences: {
      preload: join(__dirname, "git-push-terminal-preload.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      spellcheck: false,
      partition: "git-private-push"
    }
  })
  const page = dialog.webContents
  page.setWindowOpenHandler(() => ({ action: "deny" }))
  page.on("will-navigate", (event) => event.preventDefault())
  dialog.setMenu(null)
  dialog.setContentProtection(true)
  return new Promise<boolean | void>((resolve, reject) => {
    let host: ChildProcess | undefined
    let gitPid: number | undefined
    let cancelTimer: NodeJS.Timeout | undefined
    let cancelled = false
    let settled = false
    let tail = ""
    let lfsHookError = false
    let missingDestination = false
    let failureKind: GitPushFailureKind | undefined
    let porcelainKind: ReturnType<typeof porcelainRejection>
    const porcelainStatus: PorcelainPushStatus = { dryRun: isDryRunPush(args) }
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(cancelTimer)
      const confirmed =
        !error && candidateDestination
          ? confirmedPorcelainDestination(gitTerminalText(tail), candidateDestination)
          : undefined
      tail = ""
      signal.removeEventListener("abort", cancel)
      sender.removeListener("destroyed", cancel)
      sender.removeListener("render-process-gone", cancel)
      dialog.removeListener("closed", cancel)
      if (!dialog.isDestroyed()) dialog.destroy()
      if (error) reject(error)
      else resolve(confirmed)
    }
    function cancel(): void {
      if (cancelled || settled) return
      cancelled = true
      if (!host) {
        finish(new DOMException("用户" + cancelLabel, "AbortError"))
        return
      }
      const child = host
      if (child.connected) child.send({ cancel: true }, () => {})
      // A native ConPTY call can prevent the host from processing its IPC.
      // Keep ownership until the fallback has stopped it and emitted close.
      cancelTimer = setTimeout(() => {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
        if (process.platform === "win32") {
          execFile(
            join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
            ["/T", "/F", "/PID", String(child.pid)],
            { windowsHide: true, timeout: 3000 },
            (error) => {
              if (error && !settled) child.kill("SIGKILL")
            }
          )
        } else {
          if (gitPid) {
            try {
              process.kill(-gitPid, "SIGKILL")
            } catch {
              /* already exited */
            }
          }
          child.kill("SIGKILL")
        }
      }, 3500)
    }
    signal.addEventListener("abort", cancel, { once: true })
    sender.once("destroyed", cancel)
    sender.once("render-process-gone", cancel)
    dialog.once("closed", cancel)
    page.once("render-process-gone", cancel)
    page.ipc.on("git-push:answer", (event, value: unknown) => {
      if (
        event.senderFrame === page.mainFrame &&
        !cancelled &&
        typeof value === "string" &&
        value.length <= 16_384 &&
        // A reply is exactly one line. Control keys belong to the terminal, not pasted answers.
        // eslint-disable-next-line no-control-regex
        !/[\x00-\x1f\x7f]/.test(value)
      ) {
        if (host?.connected) host.send({ answer: value }, () => {})
      }
    })
    const html = terminalPage(title, cancelLabel)
    void dialog
      .loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html))
      .then(() => {
        if (settled || cancelled) return
        dialog.show()
        const entry = join(__dirname, "git-push-terminal-host.js").replace(
          /([\\/])app\.asar([\\/])/,
          "$1app.asar.unpacked$2"
        )
        host = fork(entry, [], {
          cwd: __dirname.replace(/([\\/])app\.asar([\\/])/, "$1app.asar.unpacked$2"),
          execArgv: [],
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
        })
        let finished = false
        host.on("error", () => {
          /* 'close' follows spawn and transport failures. */
        })
        host.on("message", (message: { pid?: number; output?: string; finished?: boolean }) => {
          if (
            typeof message.pid === "number" &&
            Number.isSafeInteger(message.pid) &&
            message.pid > 1
          )
            gitPid = message.pid
          if (message.finished) {
            finished = true
            gitPid = undefined
          }
          if (!message.output || cancelled || settled || page.isDestroyed()) return
          const combined = tail + message.output
          const transcript = gitTerminalText(combined)
          tail = combined.slice(-8192)
          if (args.includes("--porcelain"))
            porcelainKind = porcelainRejection(transcript, porcelainStatus)
          if (candidateDestination) {
            const [sha, short] = args.at(-1)!.replace(/^\+/, "").split(":")
            if (candidateDestination === "refs/heads/" + short) {
              missingDestination ||= missingPushDestination(transcript, sha, short)
            }
          }
          lfsHookError ||= /git version >= 1\.8\.2 is required for git lfs/i.test(transcript)
          const kind = classifyGitPushError(new Error(transcript)).kind
          if (kind !== "failed") failureKind = kind
          page.send("git-push:output", gitTerminalText(message.output))
        })
        host.once("close", (code) => {
          if (cancelled) finish(new DOMException("用户" + cancelLabel, "AbortError"))
          else if (code === 0 && finished) finish()
          else if (cloneFailure) finish(cloneFailure(gitTerminalText(tail)))
          else if (!porcelainKind && lfsHookError)
            finish(new Error("git version >= 1.8.2 is required for git lfs"))
          else
            finish(
              Object.assign(new Error("终端推送未完成，请核对远端状态"), {
                gitPushFailureKind: porcelainKind ?? failureKind,
                missingPushDestination: finished && missingDestination
              })
            )
        })
        host.send({ executable, cwd: options.cwd, args, env: options.env })
      })
      .catch(() => finish(new Error("无法打开专用 Git 终端")))
  })
}
