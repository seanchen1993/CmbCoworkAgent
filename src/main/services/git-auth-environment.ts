import type { GitPushRequest } from "../../shared/git-push-recovery"
import { appendGitConfig } from "./git-push-scoped-config"

type GitAuthMode = "quiet" | NonNullable<GitPushRequest["mode"]>

export function gitAuthEnvironment(
  source: NodeJS.ProcessEnv,
  mode: GitAuthMode,
  hwnd?: string
): NodeJS.ProcessEnv {
  const terminal = mode === "terminal" || mode === "terminal-basic"
  const env = { ...source }
  for (const name of Object.keys(env)) {
    if (/^(GIT_TRACE.*|GIT_CURL_VERBOSE|GCM_TRACE.*|GCM_MODAL_PARENTHWND)$/i.test(name))
      delete env[name]
  }
  env.LC_ALL = "C"
  env.GIT_TERMINAL_PROMPT = terminal ? "1" : "0"
  env.GCM_INTERACTIVE = mode === "quiet" ? "0" : "auto"
  env.GCM_GUI_PROMPT = mode === "system" ? "1" : "0"
  if (mode !== "system") {
    env.GIT_ASKPASS = ""
    env.SSH_ASKPASS = ""
    env.SSH_ASKPASS_REQUIRE = "never"
  } else if (process.platform === "win32" && hwnd && /^\d+$/.test(hwnd)) {
    env.GCM_MODAL_PARENTHWND = hwnd
  }
  const overrides = [["credential.interactive", mode === "quiet" ? "false" : "true"]]
  if (mode !== "system") overrides.push(["core.askPass", ""])
  if (mode === "terminal-basic") overrides.push(["credential.helper", ""])
  return appendGitConfig(env, overrides)
}
