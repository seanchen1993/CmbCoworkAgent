import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { GitPushOutcome, GitPushRequest } from "../../shared/git-push-recovery"
import { runGitProcessTree } from "./git-graph-process"
import { runPrivateGitTerminal } from "./git-push-terminal"
import { preparePinnedPushHooks } from "./git-push-hooks"
import { appendGitConfig, gitDirIncludeKey } from "./git-push-scoped-config"

import {
  classifyGitPushError,
  confirmedPorcelainDestination,
  errorText,
  isDryRunPush,
  missingPushDestination,
  outcome,
  porcelainRejection
} from "./git-push-errors"
export { classifyGitPushError } from "./git-push-errors"

export interface PreparedGitPublication {
  sourceSha: string
  remote: string
  destination: string
  pushUrl: string
}

interface GitPushOptions {
  cwd: string
  args: string[]
  env: NodeJS.ProcessEnv
  request?: GitPushRequest
  owner: string
  retryOwner?: string
  pushRejection?: AbortSignal
  parentHwnd?: string
  webContentsId?: number
  assertCurrent?: (phase?: "verify") => void | Promise<void>
  onPrepared?: (publication: PreparedGitPublication) => Promise<void>
  lfsCompat?: boolean
  parentRepositoryOnly?: boolean
}

interface Target {
  gitDir: string
  fingerprint: string
  configFingerprint: string
  sourceSha: string
  destination?: string
  candidateDestination?: string
  pinned?: {
    args: string[]
    hookPath: string
    hookSource?: string
    destination: string
    inferBranch: boolean
    force: boolean
    upstreamBranch?: string
    rebaseUpstream: boolean
  }
  remote: string
  pushUrls: string[]
  submoduleMode: "no" | "check" | "recursive"
  defaultSsh: boolean
}

interface Recovery {
  owner: string
  cwd: string
  args: string[]
  fingerprint: string
  pushRejection?: AbortSignal
  expiresAt: number
  skipLfs: boolean
}

const retries = new Map<string, Recovery>()
const active = new Map<
  string,
  {
    controller: AbortController
    owner: string
    operationId: string
    webContentsId?: number
  }
>()
const readTimeout = 10_000
const pushTimeout = 5 * 60_000
const interactiveTimeout = 10 * 60_000
const recoveryLifetime = 15 * 60_000
const legacyLoginMessage =
  "当前 Git 版本无法锁定交互推送地址。请先在系统 Git 中登录后重新推送，或升级到 Git 2.46 及以上版本。"

type PushMode = "quiet" | NonNullable<GitPushRequest["mode"]>

function pushEnvironment(
  source: NodeJS.ProcessEnv,
  mode: PushMode,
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

function gitOutputLines(output: string): string[] {
  return output ? output.replace(/\r?\n$/, "").split(/\r?\n/) : []
}

function emptyForMissingConfig(error: { code?: number }): string {
  if (error.code === 1) return ""
  throw error
}

async function bindPushEndpoints(target: Target, directory: string) {
  const id = randomUUID()
  const aliases = target.pushUrls.map((_, i) => `cmb-push-${id}://${i}/`)
  const file = path.join(directory, "push.config")
  const remote = target.remote.replace(/["\\]/g, "\\$&")
  // Only the source repository sees the pushurl override. A hook may run Git in
  // another repository with a remote of the same name. URLs stay out of this file.
  await writeFile(
    file,
    [
      `[remote "${remote}"]`,
      `pushurl = cmb-push-${id}://reset-probe/`,
      "pushurl =",
      ...aliases.map((alias) => "pushurl = " + alias),
      ""
    ].join("\n"),
    { mode: 0o600, flag: "wx" }
  )
  // Each URL has already been rewritten by Git. An exact, unique insteadOf
  // prefix expands once to that final URL, even if another rule matches the URL.
  const entries = aliases.map((alias, i) => ["url." + target.pushUrls[i] + ".insteadOf", alias])
  entries.push([gitDirIncludeKey(target.gitDir), file])
  return { entries, aliases, probe: `cmb-push-${id}://reset-probe/` }
}

function gitRead(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  consume?: (chunk: Buffer) => void
) {
  return runGitProcessTree(["-C", cwd, ...args], {
    trustedGit: true,
    consume,
    cwd,
    env,
    signal,
    timeout: readTimeout,
    operation: "Git 查询",
    maxBuffer: 8 * 1024 * 1024
  })
}

async function localRefDigest(options: GitPushOptions, signal: AbortSignal) {
  const hash = createHash("sha256")
  const prefix = options.args.slice(0, options.args.indexOf("push"))
  try {
    await gitRead(
      options.cwd,
      [...prefix, "for-each-ref", "--sort=refname", "--format=%(refname) %(objectname)"],
      pushEnvironment(options.env, "quiet"),
      signal,
      (chunk) => {
        hash.update(chunk)
      }
    )
    return hash.digest("hex")
  } catch {
    // Failure to capture the optional compatibility snapshot only disables the
    // fallback. An ordinary first push can still succeed.
    signal.throwIfAborted()
    return undefined
  }
}

async function readPushHead(read: (...args: string[]) => Promise<string>): Promise<string[]> {
  try {
    return gitOutputLines(
      await read(
        "rev-parse",
        "HEAD^{commit}",
        "--git-dir",
        "--symbolic-full-name",
        "HEAD",
        "--git-path",
        "hooks/pre-push"
      )
    )
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === 128)) throw error
    // An unborn branch has a valid symbolic HEAD and a missing branch ref.
    // Other failures (including a ref pointing at a missing object) remain fatal.
    const [symref, paths] = await Promise.all([
      read("symbolic-ref", "--quiet", "HEAD"),
      read("rev-parse", "--git-dir", "--git-path", "hooks/pre-push")
    ])
    const branch = gitOutputLines(symref)[0]
    if (!branch?.startsWith("refs/heads/")) throw error
    const exists = await read("show-ref", "--verify", "--quiet", branch).then(
      () => true,
      (cause) => {
        if (cause?.code === 1) return false
        throw cause
      }
    )
    if (exists) throw error
    const [directory, ...hookPath] = gitOutputLines(paths)
    return ["", directory, branch, ...hookPath]
  }
}

async function readTarget(options: GitPushOptions, signal: AbortSignal): Promise<Target> {
  const { cwd, args } = options
  const env = pushEnvironment(options.env, "quiet")
  const pushIndex = args.indexOf("push")
  if (pushIndex < 0) throw new Error("Missing push command")
  const prefix = args.slice(0, pushIndex)
  const read = (...cmd: string[]) => gitRead(cwd, [...prefix, ...cmd], env, signal)
  const [headInfo, rawConfig] = await Promise.all([
    readPushHead(read),
    read(
      "config",
      "--null",
      "--get-regexp",
      "^(branch\\.|remote\\.|push\\.|url\\.|submodule\\.recurse$|core\\.sshcommand$|ssh\\.variant$)"
    ).catch(emptyForMissingConfig)
  ])
  const [head, directory, branch, ...hookPathLines] = headInfo
  const gitDir = await realpath(path.resolve(cwd, directory))
  const shortBranch = branch?.replace(/^refs\/heads\//, "")
  const configs = new Map<string, string[]>()
  const disabled = /^(?:no|false|off|0)?$/i
  let recursion = "no"
  for (const entry of rawConfig.split("\0")) {
    const newline = entry.indexOf("\n")
    const key = newline === -1 ? entry : entry.slice(0, newline)
    if (!key) continue
    const values = configs.get(key) ?? []
    const value = newline === -1 ? "true" : entry.slice(newline + 1)
    values.push(value)
    configs.set(key, values)
    // Git push applies both keys in configuration order, including -c overrides.
    if (key === "push.recursesubmodules") recursion = value
    if (key === "submodule.recurse") {
      recursion = disabled.test(value) ? "no" : "on-demand"
    }
  }
  const operands: string[] = []
  for (let i = pushIndex + 1; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--no-recurse-submodules") recursion = "no"
    else if (arg === "--recurse-submodules") recursion = args[++i] ?? ""
    else if (arg.startsWith("--recurse-submodules=")) recursion = arg.slice(arg.indexOf("=") + 1)
    else if (!arg.startsWith("-")) operands.push(arg)
  }
  const submoduleMode = disabled.test(recursion)
    ? "no"
    : recursion === "check" || options.parentRepositoryOnly
      ? "check"
      : "recursive"
  const get = (key: string) => configs.get(key)?.at(-1)
  const enabled = (key: string) => /^(true|on|yes|1)$/i.test(get(key) ?? "false")
  const remotes = new Set<string>()
  for (const key of configs.keys()) {
    const name = /^remote\.(.+)\.[^.]+$/.exec(key)?.[1]
    if (name) remotes.add(name)
  }
  const fetchRemote = get("branch." + shortBranch + ".remote")
  const defaultFetchRemote = fetchRemote ?? (remotes.size === 1 ? [...remotes][0] : "origin")
  const remote =
    operands[0] ??
    get("branch." + shortBranch + ".pushremote") ??
    get("remote.pushdefault") ??
    defaultFetchRemote
  if (
    /[\r\n]/.test(remote) ||
    [...configs].some(
      ([key, values]) =>
        (key.startsWith("url.") ||
          key === `remote.${remote}.url` ||
          key === `remote.${remote}.pushurl`) &&
        values.some((value) => /[\r\n]/.test(value))
    )
  ) {
    throw new Error("Git 推送目标包含无法绑定的换行符")
  }
  const urls =
    configs.has("remote." + remote + ".url") || configs.has("remote." + remote + ".pushurl")
      ? await read("remote", "get-url", "--push", "--all", "--", remote)
      : ""
  const pushUrls = gitOutputLines(urls)
  const defaultMode = get("push.default") ?? "simple"
  const mergeRef = get("branch." + shortBranch + ".merge")
  const configured = configs.get("remote." + remote + ".push")
  if (!head) {
    // A later commit on this orphan branch must not supply a missing source.
    // Preserve Git's native handling of unrelated branches, tags and patterns.
    const refspecs = operands.length > 1 ? operands.slice(1) : (configured ?? [])
    if (
      refspecs.some((spec) => {
        const refspec = spec.replace(/^\+/, "")
        const source = refspec.split(":")[0]
        return (
          (!source && refspec !== ":") ||
          source === "HEAD" ||
          source === "@" ||
          source === branch ||
          source === shortBranch
        )
      })
    )
      throw new Error("推送源尚无可用提交")
  }
  const singleConfigured =
    !operands[1] && configured?.length === 1 ? configured[0].replace(/^\+/, "") : undefined
  const literal = operands[1] ?? configured?.[0]
  let force = literal?.startsWith("+") ?? false
  const ref = operands[1]?.replace(/^\+/, "") ?? singleConfigured
  let sourceSha = head
  let sourceRef: string | undefined
  let autoUpstream = false
  let destination: string | undefined
  let candidateDestination: string | undefined
  if (ref && operands.length <= 2) {
    const [source, explicitDestination] = ref.split(":")
    if (source === "HEAD" || source === branch) {
      if (branch?.startsWith("refs/heads/")) sourceRef = branch
    } else if (source && source !== head && !source.startsWith("-") && !/[:*?[\s]/.test(source)) {
      // Git can DWIM a short branch or a tag. Only use the result when both
      // the object and the exact named branch can be identified.
      const identity = await read("rev-parse", source, "--symbolic-full-name", source).catch(
        () => ""
      )
      const [sha, fullName] = identity.trim().split(/\r?\n/)
      if (
        /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(sha) &&
        fullName?.startsWith("refs/heads/") &&
        (source === fullName || "refs/heads/" + source === fullName)
      ) {
        sourceRef = fullName
        sourceSha = sha
      }
    }
    if (explicitDestination) {
      const knownSource = sourceRef || source === head || source === "HEAD"
      if (knownSource && explicitDestination.startsWith("refs/heads/")) {
        destination = explicitDestination
      } else if (knownSource && !explicitDestination.startsWith("refs/")) {
        const candidate = "refs/heads/" + explicitDestination
        const valid = await read("check-ref-format", candidate).then(
          () => true,
          () => false
        )
        if (valid) candidateDestination = candidate
      }
    } else if (sourceRef) {
      if (!operands[1] || source === "HEAD" || force) {
        // Configured refspecs and the symbolic HEAD are used literally.
        destination = sourceRef
      } else if (configured?.length) {
        // A command-line source without a colon is first matched against
        // remote.<name>.push. Leave patterns and compound mappings to Git.
        const [from, to] = configured[0].replace(/^\+/, "").split(":")
        if (
          configured.length === 1 &&
          from === sourceRef &&
          to?.startsWith("refs/heads/") &&
          !to.includes("*")
        ) {
          destination = to
          force = configured[0].startsWith("+")
        }
      } else {
        const configKey = "branch." + sourceRef.slice("refs/heads/".length)
        const merges = configs.get(configKey + ".merge")
        // For an explicit named branch Git applies its single merge ref even
        // when pushing to a remote different from branch.<name>.remote.
        if ((defaultMode === "upstream" || defaultMode === "tracking") && merges?.length === 1) {
          // A partial upstream configuration is interpreted differently by Git versions.
          if (get(configKey + ".remote")) destination = merges[0]
        } else {
          destination = sourceRef
        }
      }
    }
  }
  if (!ref && branch?.startsWith("refs/heads/") && !configs.has("remote." + remote + ".push")) {
    const merges = configs.get("branch." + shortBranch + ".merge") ?? []
    const sameRemote = defaultFetchRemote === remote
    autoUpstream = !merges.length && enabled("push.autosetupremote")
    const upstream = autoUpstream
      ? branch
      : merges.length === 1 && fetchRemote
        ? mergeRef
        : undefined
    if (
      defaultMode === "current" ||
      (defaultMode === "simple" && (!sameRemote || upstream === branch))
    ) {
      destination = branch
    } else if ((defaultMode === "upstream" || defaultMode === "tracking") && sameRemote) {
      destination = upstream
    }
    sourceRef = branch
  }
  if (destination && !/^refs\/heads\/[^:*?[\s]+$/.test(destination)) destination = undefined
  const flags = args.slice(pushIndex + 1, args.length - operands.length)
  const knownFlags = flags.every(
    (flag) =>
      [
        "-u",
        "--set-upstream",
        "--no-follow-tags",
        "--no-recurse-submodules",
        "-f",
        "--force",
        "--porcelain"
      ].includes(flag) || flag.startsWith("--recurse-submodules=")
  )
  if (
    !knownFlags ||
    operands.length > 2 ||
    enabled("remote." + remote + ".mirror") ||
    (!args.includes("--no-follow-tags") && enabled("push.followtags")) ||
    submoduleMode === "recursive"
  ) {
    destination = undefined
    candidateDestination = undefined
  }
  const pinDestination = destination ?? candidateDestination?.slice("refs/heads/".length)
  const pinned =
    pinDestination &&
    pushUrls.length &&
    (!candidateDestination || pushUrls.length === 1) &&
    /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(sourceSha)
      ? {
          args: [
            ...args.slice(0, pushIndex + 1),
            ...flags.filter(
              (flag) => flag !== "-u" && flag !== "--set-upstream" && flag !== "--no-follow-tags"
            ),
            "--no-follow-tags",
            remote
          ],
          hookPath: path.resolve(cwd, hookPathLines.join("\n")),
          hookSource: ref?.split(":")[0] === "HEAD" ? "HEAD" : sourceRef,
          destination: pinDestination,
          inferBranch: !!candidateDestination && !!sourceRef,
          force,
          rebaseUpstream: ["always", remote === "." ? "local" : "remote"].includes(
            get("branch.autosetuprebase") ?? ""
          ),
          upstreamBranch:
            autoUpstream || flags.includes("-u") || flags.includes("--set-upstream")
              ? sourceRef?.slice("refs/heads/".length)
              : undefined
        }
      : undefined
  const configFingerprint = createHash("sha256").update(rawConfig).digest("hex")
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        gitDir,
        head,
        branch,
        args,
        remote,
        pushUrls,
        configFingerprint,
        sourceSha,
        !!options.parentRepositoryOnly
      ])
    )
    .digest("hex")
  const customSsh = options.env.GIT_SSH_COMMAND || options.env.GIT_SSH || get("core.sshcommand")
  const variant = options.env.GIT_SSH_VARIANT || get("ssh.variant") || "ssh"
  const defaultSsh =
    !customSsh &&
    /^(ssh|auto)$/i.test(variant) &&
    pushUrls.some(
      (url) =>
        /^(?:ssh|git\+ssh|ssh\+git):\/\//i.test(url) ||
        (!/^[A-Za-z]:[\\/]|:\/\/|::/.test(url) && /^[^/:\\]+:/.test(url))
    )
  return {
    gitDir,
    fingerprint,
    configFingerprint,
    sourceSha,
    destination,
    candidateDestination,
    pinned,
    remote,
    pushUrls,
    submoduleMode,
    defaultSsh
  }
}

function repoKey(cwd: string): string {
  const resolved = path.resolve(cwd)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function cleanupRetries(): void {
  for (const [id, retry] of retries) {
    if (retry.expiresAt <= Date.now()) retries.delete(id)
  }
}

function issueRetry(
  options: GitPushOptions,
  cwd: string,
  target: Target,
  skipLfs: boolean,
  pushRejection?: AbortSignal
): string {
  cleanupRetries()
  if (retries.size >= 1024) retries.delete(retries.keys().next().value!)
  const id = randomUUID()
  retries.set(id, {
    owner: options.owner,
    cwd,
    args: [...options.args],
    fingerprint: target.fingerprint,
    pushRejection,
    expiresAt: Date.now() + recoveryLifetime,
    skipLfs
  })
  return id
}

export async function getGitPushRetryArgs(
  owner: string,
  cwd: string,
  retryId: string
): Promise<string[] | undefined> {
  cleanupRetries()
  const retry = retries.get(retryId)
  if (!retry || retry.owner !== owner) return undefined
  const canonical = await realpath(cwd).catch(() => undefined)
  return canonical && !retry.pushRejection?.aborted && retry.cwd === repoKey(canonical)
    ? [...retry.args]
    : undefined
}

export function cancelRecoverableGitPush(
  owner: string,
  operationId: string,
  webContentsId?: number
): boolean {
  for (const operation of active.values()) {
    if (
      operation.owner === owner &&
      operation.operationId === operationId &&
      (webContentsId === undefined || webContentsId === operation.webContentsId)
    ) {
      operation.controller.abort(new DOMException("操作已取消", "AbortError"))
      return true
    }
  }
  return false
}

async function confirmNativePublication(
  options: GitPushOptions,
  target: Target,
  destination: string,
  stdout: string,
  signal: AbortSignal
): Promise<boolean> {
  const url = target.pushUrls[0]
  const headers = gitOutputLines(stdout).filter((line) => line.startsWith("To "))
  if (
    headers.length !== 1 ||
    headers[0] !== "To " + url ||
    /^[\w+.-]+::|^[a-z][a-z0-9+.-]*:\/\/[^/]*@|[?#=\r\n]/i.test(url) ||
    !confirmedPorcelainDestination(
      stdout,
      destination,
      target.pinned?.hookSource ?? target.sourceSha
    )
  )
    return false
  const current = await readTarget(options, signal)
  if (
    current.gitDir !== target.gitDir ||
    current.sourceSha !== target.sourceSha ||
    current.remote !== target.remote ||
    current.pushUrls.length !== 1 ||
    current.pushUrls[0] !== url ||
    (current.destination ?? current.candidateDestination) !== destination
  )
    return false
  // Old Git accepts the single-quoted config format it exports to its children.
  // Query the actual push URL, including when the remote has a different fetch
  // URL. The private alias keeps the endpoint out of command arguments.
  const alias = "cmb-push-verify-" + randomUUID() + "://endpoint/"
  const entry = ("url." + url + ".insteadOf=" + alias).replaceAll("'", "'\\''")
  const env = pushEnvironment(options.env, "quiet")
  env.GIT_CONFIG_PARAMETERS = [env.GIT_CONFIG_PARAMETERS, "'" + entry + "'"]
    .filter(Boolean)
    .join(" ")
  if (target.defaultSsh) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes"
  const expanded = await gitRead(options.cwd, ["ls-remote", "--get-url", "--", alias], env, signal)
  if (gitOutputLines(expanded)[0] !== url) return false
  const refs = await gitRead(
    options.cwd,
    ["ls-remote", "--refs", "--", alias, destination],
    env,
    signal
  )
  return gitOutputLines(refs).includes(target.sourceSha + "\t" + destination)
}

async function verifyPublished(
  options: GitPushOptions,
  target: Target,
  endpoints: Awaited<ReturnType<typeof bindPushEndpoints>>,
  signal: AbortSignal
): Promise<boolean> {
  if (!target.destination || !target.pushUrls.length) return false
  // ls-remote <remote> normally queries its fetch URL. Explicitly query each push
  // endpoint. Avoid copying URL-embedded credentials into a process argument.
  const env = appendGitConfig(pushEnvironment(options.env, "quiet"), endpoints.entries)
  if (target.defaultSsh) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes"
  for (const [i, url] of target.pushUrls.entries()) {
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@|[?#\r\n]/i.test(url) || url.includes("::")) return false
    // A push URL is already expanded. A second insteadOf rewrite (or a URL
    // matching a different remote's name) could direct ls-remote elsewhere.
    const alias = endpoints.aliases[i]
    const resolved = await gitRead(
      options.cwd,
      ["ls-remote", "--get-url", "--", alias],
      env,
      signal
    )
    if (gitOutputLines(resolved)[0] !== url) return false
    const output = await gitRead(
      options.cwd,
      ["ls-remote", "--refs", "--", alias, target.destination],
      env,
      signal
    )
    if (
      !output
        .trim()
        .split(/\r?\n/)
        .some((line) => line === target.sourceSha + "\t" + target.destination)
    )
      return false
  }
  return true
}

export async function runRecoverableGitPush(
  options: GitPushOptions
): Promise<GitPushOutcome & { pushRemoteName?: string; confirmedDestination?: string }> {
  const { cwd, request, owner, webContentsId } = options
  const mode = request?.mode ?? "quiet"
  if (
    !["quiet", "system", "terminal", "terminal-basic"].includes(mode) ||
    (mode !== "quiet" && !webContentsId)
  )
    return outcome("stale")
  const key = repoKey(cwd)
  const operationId = request?.operationId ?? randomUUID()
  if (
    active.has(key) ||
    [...active.values()].some((op) => op.owner === owner && op.operationId === operationId)
  )
    return outcome("busy")
  const controller = new AbortController()
  const operation = { controller, owner, operationId, webContentsId }
  active.set(key, operation)
  let pushRejection: AbortSignal | undefined
  const revoke = () => controller.abort(new DOMException("推送审批已撤回", "AbortError"))
  let gitDirKey: string | undefined
  let endpointDirectory: string | undefined
  const { signal } = controller
  let started = false
  async function checkCurrent(): Promise<void> {
    signal.throwIfAborted()
    try {
      await options.assertCurrent?.()
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error
      throw new Error("STALE_PUSH")
    }
    signal.throwIfAborted()
  }
  try {
    cleanupRetries()
    const canonical = repoKey(await realpath(cwd))
    const retry = request?.retryId ? retries.get(request.retryId) : undefined
    if (
      request?.retryId &&
      (!retry ||
        retry.owner !== (options.retryOwner ?? owner) ||
        retry.cwd !== canonical ||
        JSON.stringify(retry.args) !== JSON.stringify(options.args))
    ) {
      return outcome("stale")
    }
    if (request?.retryId) retries.delete(request.retryId)
    // A credential challenge may outlive ordinary approval settlement (e.g. a YOLO
    // notification). Every retry in the chain still belongs to the original approval.
    pushRejection = retry?.pushRejection ?? options.pushRejection
    if (pushRejection?.aborted) return outcome("cancelled")
    pushRejection?.addEventListener("abort", revoke, { once: true })
    await checkCurrent()
    const target = await readTarget(options, signal)
    const writesSubmodules = target.submoduleMode === "recursive"
    gitDirKey = repoKey(target.gitDir)
    if (active.has(gitDirKey) && active.get(gitDirKey) !== operation) return outcome("busy")
    active.set(gitDirKey, operation)
    if (retry && target.fingerprint !== retry.fingerprint) return outcome("stale")
    if (
      mode === "terminal-basic" &&
      (!target.pushUrls.length || !target.pushUrls.every((url) => /^https?:\/\//i.test(url)))
    ) {
      return outcome("failed", "此推送目标未使用 HTTP(S)，请使用交互终端或系统凭证登录。")
    }
    const nativeEnv = pushEnvironment(options.env, mode, options.parentHwnd)
    let env = nativeEnv
    const hookConfigCount = env.GIT_CONFIG_COUNT!
    let endpoints: Awaited<ReturnType<typeof bindPushEndpoints>> | undefined
    let pin = target.pinned
    let legacyQuiet = false
    if (!pin && mode !== "quiet") {
      // Unpinned native pushes do not run the endpoint capability probe below.
      // Apply the same minimum Git version before opening a credential UI.
      const version = await gitRead(cwd, ["--version"], nativeEnv, signal)
      const match = /^git version (\d+)\.(\d+)/.exec(version)
      if (!match || Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 46)) {
        return outcome("stale", legacyLoginMessage)
      }
    }
    if (pin) {
      endpointDirectory = await mkdtemp(path.join(tmpdir(), "cmb-git-endpoints-"))
      endpoints = await bindPushEndpoints(target, endpointDirectory)
      env = appendGitConfig(env, endpoints.entries)
      const prefix = options.args.slice(0, options.args.indexOf("push"))
      const key = `remote.${target.remote}.pushurl`
      const [configured, resolved] = await Promise.all([
        gitRead(cwd, [...prefix, "config", "--null", "--get-all", key], env, signal).catch(
          emptyForMissingConfig
        ),
        gitRead(
          cwd,
          [...prefix, "remote", "get-url", "--all", "--push", "--", target.remote],
          env,
          signal
        )
      ])
      // Verify both the exact gitdir include and native list-reset support before
      // a write. Without the include, get-url could coincidentally have the old URL.
      const suffix = [endpoints.probe, "", ...endpoints.aliases, ""].join("\0")
      const urls = gitOutputLines(resolved)
      const sameUrls = JSON.stringify(urls) === JSON.stringify(target.pushUrls)
      const scoped = configured.endsWith(suffix)
      let ignoresConfigEnvironment = false
      if (!scoped && sameUrls) {
        // Git before 2.31 ignores GIT_CONFIG_COUNT. A missing include on a
        // capable Git must never enable an unpinned push. The CLI value is a
        // positive control for this independent, operation-specific probe.
        const probeKey = "cmbpush.probe" + randomUUID()
        const values = await gitRead(
          cwd,
          [...prefix, "-c", probeKey + "=cli", "config", "--null", "--get-all", probeKey],
          appendGitConfig(env, [[probeKey, "env"]]),
          signal
        )
        ignoresConfigEnvironment = values === "cli\0"
      }
      const legacySuffix = [endpoints.probe, "", ...target.pushUrls]
      const legacyReset =
        scoped && JSON.stringify(urls.slice(-legacySuffix.length)) === JSON.stringify(legacySuffix)
      if (legacyReset || ignoresConfigEnvironment) {
        if ((await readTarget(options, signal)).fingerprint !== target.fingerprint) {
          return outcome("stale")
        }
        if (mode !== "quiet" || retry) return outcome("stale", legacyLoginMessage)
        // Preserve the ordinary first push on Git that cannot bind the endpoint.
        legacyQuiet = true
        pin = undefined
        endpoints = undefined
        env = nativeEnv
      } else if (!scoped || !sameUrls) {
        return outcome("stale", "当前 Git 无法锁定已审核的推送地址，请检查 Git 版本和远端配置。")
      }
    }
    // Only add an OpenSSH option to Git's own default transport. An explicit
    // identity, wrapper or PuTTY command must retain its own argument syntax.
    if (mode === "quiet" && target.defaultSsh) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes"
    const candidate = pin && target.pushUrls.length === 1 ? target.candidateDestination : undefined
    const nativeDestination =
      legacyQuiet && target.pushUrls.length === 1
        ? (target.destination ?? target.candidateDestination)
        : undefined
    const prepared = nativeDestination ?? (pin && (target.destination ?? candidate))
    if (
      options.onPrepared &&
      target.sourceSha &&
      prepared?.startsWith("refs/heads/") &&
      target.pushUrls.length === 1
    ) {
      await options.onPrepared({
        sourceSha: target.sourceSha,
        remote: target.remote,
        destination: prepared,
        pushUrl: target.pushUrls[0]
      })
      // The observer reads local history asynchronously. A concurrent checkout or
      // remote edit must not publish a different target under the captured attribution.
      if ((await readTarget(options, signal)).fingerprint !== target.fingerprint) {
        return outcome("stale")
      }
    }
    const hookEnv =
      pin?.hookSource && endpointDirectory
        ? await preparePinnedPushHooks(
            endpointDirectory,
            target.gitDir,
            pin.hookPath,
            pin.hookSource,
            target.sourceSha,
            env,
            hookConfigCount
          )
        : env
    let skipLfs = retry?.skipLfs ?? false
    const canRetryLfs =
      options.lfsCompat &&
      !writesSubmodules &&
      target.pushUrls.length === 1 &&
      (pin !== undefined || (mode === "quiet" && !retry))
    // An opaque native refspec may also select tags or branches other than HEAD.
    // A known single source, including one run natively on older Git, is already
    // covered by the target fingerprint.
    const needsRefSnapshot = canRetryLfs && !target.pinned
    const initialRefs = needsRefSnapshot ? await localRefDigest(options, signal) : undefined
    let confirmedDestination = pin && target.destination
    let createBranch = false
    async function push(): Promise<void> {
      await checkCurrent()
      const args = ["-C", cwd, ...(pin ? pin.args : options.args)]
      if (pin) {
        if (createBranch) {
          // The previous advertisement had no matching ref. Only create that new branch.
          const pushIndex = args.indexOf("push", 2)
          for (let i = args.length - 2; i > pushIndex; i--) {
            if (args[i] === "--force" || args[i] === "-f") args.splice(i, 1)
          }
          args.splice(pushIndex + 1, 0, "--force-with-lease=" + candidate + ":")
        }
        args.push(
          (pin.force && !createBranch ? "+" : "") +
            target.sourceSha +
            ":" +
            (createBranch ? candidate : pin.destination)
        )
      }
      // Pin the reviewed single-repository mode across the gap between preflight and spawn.
      if (options.parentRepositoryOnly) {
        const pushIndex = args.indexOf("push", 2)
        // Git honors the last option, even after a repository operand. Keep the
        // generated SHA refspec last for private-terminal destination verification.
        const separator = args.indexOf("--", pushIndex + 1)
        const index = separator >= 0 ? separator : args.length - (pin ? 1 : 0)
        args.splice(index, 0, "--recurse-submodules=" + target.submoduleMode)
      } else if (!legacyQuiet && !writesSubmodules && !args.includes("--no-recurse-submodules")) {
        args.splice(args.indexOf("push", 2) + 1, 0, "--recurse-submodules=" + target.submoduleMode)
      }
      // Native refspecs, follow-tags and matching pushes may update several
      // refs at one endpoint. Keep Git's per-ref write/rejection records.
      const nativeRefs = !target.pinned && target.pushUrls.length === 1 && !writesSubmodules
      if ((candidate || nativeDestination || nativeRefs) && !args.includes("--porcelain")) {
        args.splice(args.indexOf("push", 2) + 1, 0, "--porcelain")
      }
      const pushEnv = skipLfs ? { ...hookEnv, GIT_LFS_SKIP_PUSH: "1" } : hookEnv
      started = true
      if ((mode === "terminal" || mode === "terminal-basic") && webContentsId) {
        const timeout = AbortSignal.timeout(interactiveTimeout)
        const confirmed = await runPrivateGitTerminal(
          args,
          {
            cwd,
            env: pushEnv,
            signal: AbortSignal.any([signal, timeout]),
            owner,
            operationId,
            webContentsId
          },
          candidate
        ).catch((error) => {
          if (timeout.aborted && !signal.aborted) throw new Error("推送超时")
          throw error
        })
        if (confirmed === true) confirmedDestination = candidate
      } else {
        const stdout = await runGitProcessTree(args, {
          trustedGit: true,
          cwd,
          env: pushEnv,
          signal,
          timeout: mode === "quiet" ? pushTimeout : interactiveTimeout,
          maxBuffer: 8 * 1024 * 1024,
          operation: "推送",
          terminationGraceMs: 500,
          failureFromStdout: args.includes("--porcelain")
            ? (output) => {
                const kind = porcelainRejection(output, { dryRun: isDryRunPush(args) })
                if (kind)
                  return Object.assign(new Error("Git 推送被拒绝"), { gitPushFailureKind: kind })
                return undefined
              }
            : undefined
        })
        if (candidate && confirmedPorcelainDestination(stdout, candidate))
          confirmedDestination = candidate
        if (
          nativeDestination &&
          (await confirmNativePublication(options, target, nativeDestination, stdout, signal).catch(
            () => false
          ))
        ) {
          confirmedDestination = nativeDestination
        }
      }
    }
    async function pushReviewed(): Promise<void> {
      try {
        await push()
      } catch (error) {
        if (!candidate || !pin?.inferBranch || createBranch || signal.aborted) throw error
        const missing =
          missingPushDestination(errorText(error), target.sourceSha, pin.destination) ||
          (error instanceof Error &&
            "missingPushDestination" in error &&
            error.missingPushDestination === true)
        if (!missing) throw error
        const current = await readTarget(options, signal)
        if (
          current.configFingerprint !== target.configFingerprint ||
          current.remote !== target.remote ||
          current.gitDir !== target.gitDir ||
          JSON.stringify(current.pushUrls) !== JSON.stringify(target.pushUrls)
        ) {
          throw new Error("STALE_PUSH")
        }
        createBranch = true
        await push()
      }
    }
    async function completePublication(confirmedDestination?: string) {
      if (pin?.upstreamBranch && confirmedDestination && !signal.aborted) {
        // Git cannot install tracking from a raw SHA. Apply it to the original
        // local branch, even when the user checked out a different branch meanwhile.
        try {
          await gitRead(
            cwd,
            ["show-ref", "--verify", "--quiet", "refs/heads/" + pin.upstreamBranch],
            env,
            signal
          )
          const key = "branch." + pin.upstreamBranch + "."
          await gitRead(
            cwd,
            ["config", "--local", "--replace-all", key + "remote", target.remote],
            env,
            signal
          )
          await gitRead(
            cwd,
            ["config", "--local", "--replace-all", key + "merge", confirmedDestination],
            env,
            signal
          )
          if (pin.rebaseUpstream) {
            await gitRead(
              cwd,
              ["config", "--local", "--replace-all", key + "rebase", "true"],
              env,
              signal
            )
          }
        } catch {
          console.warn("[GitPush] Could not set upstream after successful push")
        }
      }
      return {
        success: true,
        confirmedDestination,
        pushRemoteName:
          (!legacyQuiet || confirmedDestination) &&
          !writesSubmodules &&
          target.pushUrls.length === 1
            ? target.remote
            : undefined
      }
    }
    try {
      try {
        await pushReviewed()
      } catch (error) {
        if (
          !canRetryLfs ||
          (needsRefSnapshot && !initialRefs) ||
          skipLfs ||
          !/git version >= 1\.8\.2 is required for git lfs/i.test(errorText(error))
        )
          throw error
        await checkCurrent()
        if (
          (await readTarget(options, signal)).fingerprint !== target.fingerprint ||
          (needsRefSnapshot && (await localRefDigest(options, signal)) !== initialRefs)
        ) {
          return outcome("stale")
        }
        skipLfs = true
        await pushReviewed()
      }
      return await completePublication(confirmedDestination)
    } catch (error) {
      if (errorText(error) === "STALE_PUSH") return outcome("stale")
      const failure = signal.aborted ? outcome("cancelled") : classifyGitPushError(error)
      if (failure.kind === "partial") return failure
      const cancelledAfterStart = failure.kind === "cancelled" && started
      const multiTarget = started && (target.pushUrls.length > 1 || writesSubmodules)
      const authFailure = failure.kind === "auth-failed" || failure.kind === "auth-required"
      if (authFailure && target.pushUrls.length === 1 && pin) {
        // Git supplies an embedded HTTP password directly to the transport and
        // will keep using it even after the user selects a different helper.
        const url = URL.parse(target.pushUrls[0])
        if (url?.password && (url.protocol === "http:" || url.protocol === "https:")) {
          return outcome(
            "auth-failed",
            "推送地址内的密码或令牌已被拒绝。请先从 Git 远端的推送 URL 中移除密码或令牌，再重新推送并登录。"
          )
        }
        return {
          ...failure,
          retryId: issueRetry(options, canonical, target, skipLfs, pushRejection)
        }
      }
      if (
        cancelledAfterStart ||
        failure.kind === "unknown-result" ||
        multiTarget ||
        (mode.startsWith("terminal") && failure.kind === "failed" && started)
      ) {
        const verified =
          endpoints &&
          (await (async () => {
            const deadline = AbortSignal.timeout(cancelledAfterStart ? 2500 : readTimeout)
            const verification = cancelledAfterStart
              ? deadline
              : AbortSignal.any([signal, deadline])
            verification.throwIfAborted()
            if (options.assertCurrent) {
              const expired = Promise.withResolvers<void>()
              const onAbort = () => expired.resolve()
              verification.addEventListener("abort", onAbort, { once: true })
              try {
                await Promise.race([options.assertCurrent("verify"), expired.promise])
              } finally {
                verification.removeEventListener("abort", onAbort)
              }
            }
            verification.throwIfAborted()
            // A local commit or checkout can advance during login. The source
            // sent to Git was the captured object ID, so verify that exact object.
            const current = await readTarget(options, verification)
            if (
              current.gitDir !== target.gitDir ||
              current.remote !== target.remote ||
              current.configFingerprint !== target.configFingerprint ||
              JSON.stringify(current.pushUrls) !== JSON.stringify(target.pushUrls)
            )
              return false
            return verifyPublished(options, target, endpoints, verification)
          })().catch(() => false))
        if (verified) return await completePublication(target.destination)
        if (cancelledAfterStart) return outcome("cancelled", "推送已取消，远端结果待核实。")
        if (multiTarget)
          return outcome(
            "unknown-result",
            "部分推送目标可能已收到提交，请分别核实远端分支后再决定是否重试。"
          )
        return outcome(signal.aborted ? "cancelled" : "unknown-result")
      }
      if (authFailure && !pin) {
        return {
          ...failure,
          error: legacyQuiet
            ? legacyLoginMessage
            : "此推送配置无法在应用内重试。请先在系统 Git 中登录后重新推送。"
        }
      }
      return failure
    }
  } catch (error) {
    if (errorText(error) === "STALE_PUSH") return outcome("stale")
    return signal.aborted ? outcome("cancelled") : classifyGitPushError(error)
  } finally {
    if (endpointDirectory) {
      await rm(endpointDirectory, { recursive: true, force: true }).catch(() =>
        console.warn("[GitPush] Could not remove temporary endpoint configuration")
      )
    }
    pushRejection?.removeEventListener("abort", revoke)
    active.delete(key)
    if (gitDirKey && active.get(gitDirKey) === operation) active.delete(gitDirKey)
  }
}
