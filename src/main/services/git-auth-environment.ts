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

export function knowledgeGitAuthEnvironment(
  source: NodeJS.ProcessEnv,
  mode: GitAuthMode,
  options: { hwnd?: string; terminalGit?: string } = {}
): NodeJS.ProcessEnv {
  const env = gitAuthEnvironment(source, mode, options.hwnd)
  // Git Credential Manager for Windows 1.x doesn't recognize "0" or GCM_GUI_PROMPT.
  env.GCM_INTERACTIVE = mode === "quiet" ? "never" : "always"
  env.GCM_MODAL_PROMPT = mode === "system" ? "true" : "false"
  if (!options.terminalGit) return env

  // On Linux let Git read fresh input, then delegate only an accepted credential
  // to the user's configured helpers. Reset these per-command overrides in the delegate.
  env.CMB_KNOWLEDGE_TERMINAL_GIT = options.terminalGit
  return appendGitConfig(env, [
    ["credential.helper", ""],
    [
      "credential.helper",
      '!f() { if [ "$1" = store ]; then GIT_CONFIG_COUNT=0 "$CMB_KNOWLEDGE_TERMINAL_GIT" credential approve; fi; }; f'
    ]
  ])
}
