import type { GitPushFailureKind, GitPushOutcome } from "../../shared/git-push-recovery"

const messages: Record<GitPushFailureKind, string> = {
  "auth-required": "远端需要登录。请验证身份后重试推送。",
  "auth-failed": "远端拒绝了当前凭证。请重新登录后重试推送。",
  permission: "远端拒绝写入，请检查当前账号的仓库写权限。",
  protected: "远端分支保护或服务端钩子拒绝了推送，请查看仓库的提交规则。",
  "submodule-unpublished": "请先推送父仓库引用的子模块提交，再重试推送父仓库。",
  "non-fast-forward": "远端已有新提交，请先 Pull 最新代码后再推送。",
  partial: "部分分支或标签已更新，其他更新被拒绝。请逐项核实远端状态后再决定是否重试。",
  network: "无法连接远端，请检查网络和远端地址。",
  "unknown-result": "推送结果待核实。请检查远端分支后再决定是否重试。",
  cancelled: "推送已取消。如果已开始传输，请检查远端分支。",
  stale: "仓库、分支、推送目标或授权已变化，或重试已过期。请刷新后重新发起推送。",
  busy: "此仓库已有推送正在进行，请等待操作结束。",
  failed: "Git 推送失败，请检查远端、上游分支和仓库配置。"
}

// Git's --porcelain status is flag, full source:destination, summary. A
// ConPTY can expand the field-separating tabs to spaces.
function porcelainRecords(output: string) {
  return output
    .split(/\r?\n/)
    .map((line) => /^([ *=+!-])[\t ]+([^\s:]*):([^\s:]+)[\t ]+(\S.*)$/.exec(line.trimEnd()))
    .filter((record) => record !== null)
}

export interface PorcelainPushStatus {
  updated?: boolean
  rejected?: boolean
  reason?: "non-fast-forward" | "protected"
  dryRun?: boolean
}

export function isDryRunPush(args: string[]) {
  return args
    .slice(args.indexOf("push") + 1)
    .some(
      (arg) =>
        (/^-[^-]+$/.test(arg) && arg.includes("n")) ||
        (arg.startsWith("--d") && "--dry-run".startsWith(arg))
    )
}

// Idempotent flags let a PTY report statuses in either order, across multiple
// windows of its transcript. '=' means the ref was already up to date.
export function porcelainRejection(output: string, seen: PorcelainPushStatus = {}) {
  for (const [, flag, , , summary] of porcelainRecords(output)) {
    if (flag === "!" && /^\[(?:rejected|remote rejected|remote failure|no match)\]/.test(summary)) {
      seen.rejected = true
      if (/^\[remote rejected\] +\((?:pre-receive )?hook declined\)$/.test(summary))
        seen.reason = "protected"
      if (/^\[rejected\] +\((?:non-fast-forward|fetch first)\)$/.test(summary))
        seen.reason ??= "non-fast-forward"
    } else if (
      (flag === "*" && /^\[new (?:branch|tag|reference)\]$/.test(summary)) ||
      (flag === "-" && summary === "[deleted]") ||
      (flag === " " && /^[a-f0-9]+\.{2}[a-f0-9]+$/.test(summary)) ||
      (flag === "+" &&
        /^(?:[a-f0-9]+\.{3}[a-f0-9]+ \(forced update\)|\[tag update\])$/.test(summary))
    ) {
      seen.updated = true
    }
  }
  return seen.updated && seen.rejected && !seen.dryRun ? "partial" : seen.reason
}

export function confirmedPorcelainDestination(
  output: string,
  candidate: string,
  expectedSource?: string
): boolean {
  const records = porcelainRecords(output)
  if (records.length !== 1) return false
  const [, flag, source, destination, summary] = records[0]
  return (
    Boolean(source) &&
    (expectedSource === undefined || source === expectedSource) &&
    " *=+".includes(flag) &&
    destination === candidate &&
    /^(?:\[(?:up to date|new branch|new reference)\]|[a-f0-9]{4,64}\.{2,3}[a-f0-9]{4,64}(?: \(forced update\))?)$/.test(
      summary
    )
  )
}

export function outcome(kind: GitPushFailureKind, error = messages[kind]): GitPushOutcome {
  return { success: false, kind, error }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : ""
}

// Git emits this diagnostic before sending an update when neither a remote ref
// nor a local ref namespace can resolve SHA:short. Remote hook output is prefixed.
export function missingPushDestination(output: string, sha: string, short: string): boolean {
  const lines = output.split(/\r?\n/)
  return (
    lines.includes("error: The destination you provided is not a full refname (i.e.,") &&
    lines.includes(`- Looking for a ref that matches '${short}' on the remote side.`) &&
    lines.includes(`- Checking if the <src> being pushed ('${sha}')`) &&
    lines.includes("Neither worked, so we gave up. You must fully qualify the ref.")
  )
}

// Only fixed messages cross the IPC boundary. Git, SSH and remote hooks may print
// credentials in arbitrary places, including URLs and prose.
export function classifyGitPushError(error: unknown): GitPushOutcome {
  if (error instanceof Error && "gitPushFailureKind" in error) {
    const kind = error.gitPushFailureKind
    if (typeof kind === "string" && Object.hasOwn(messages, kind)) {
      return outcome(kind as GitPushFailureKind)
    }
  }
  // Repository names and URL credentials can themselves contain Git diagnostics.
  const text = errorText(error).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, "<remote>")
  if (
    (error instanceof Error && error.name === "AbortError") ||
    /user (?:cancelled|canceled|aborted)|authentication (?:cancelled|canceled)/i.test(text)
  ) {
    return outcome("cancelled")
  }
  if (
    /^The following submodule paths contain changes that can\s*not be found on any remote:/m.test(
      text
    )
  ) {
    return outcome("submodule-unpublished")
  }
  if (
    /protected branch|protected ref|branch protection|pre-receive hook declined|GH006|GH013/i.test(
      text
    )
  ) {
    return outcome("protected")
  }
  if (/non-fast-forward|fetch first|tip of your current branch is behind/i.test(text)) {
    return outcome("non-fast-forward")
  }
  if (
    /returned error: 403|write access .*not granted|not allowed to push|permission to .+ denied to/i.test(
      text
    )
  ) {
    return outcome("permission")
  }
  if (
    /permission denied \([a-z0-9@._-]+(?:,[a-z0-9@._-]+)*\)/i.test(text) ||
    /authentication failed|authentication denied|invalid (?:username|password|credentials)|HTTP Basic: Access denied|returned error: 401/i.test(
      text
    )
  ) {
    return outcome("auth-failed")
  }
  if (
    /terminal prompts disabled|could not read (?:username|password)|credential.*interactiv|interactiv(?:ity|e).*disabled|cannot prompt|unable to get password from user/i.test(
      text
    )
  ) {
    return outcome("auth-required")
  }
  if (/\bforbidden\b/i.test(text)) return outcome("permission")
  if (
    /could not resolve (?:host|hostname|proxy)|failed to connect|connection refused|network is unreachable/i.test(
      text
    )
  ) {
    return outcome("network")
  }
  if (
    /超时|timed? ?out|connection (?:reset|closed)|unexpected disconnect|remote end hung up|broken pipe|RPC failed|curl (?:18|28|52|55|56)|early EOF/i.test(
      text
    )
  ) {
    return outcome("unknown-result")
  }
  if (/has no upstream branch/i.test(text)) {
    return outcome("failed", "当前分支没有上游分支，请先设置推送目标。")
  }
  if (/no configured push destination|does not appear to be a git repository/i.test(text)) {
    return outcome("failed", "找不到可用推送目标，请检查远端配置。")
  }
  if (/dubious ownership/i.test(text)) return outcome("failed", "Git safe.directory 校验失败。")
  if (/host key verification failed/i.test(text)) {
    return outcome("failed", "SSH 主机密钥验证失败，请核实远端主机身份。")
  }
  return outcome("failed")
}
