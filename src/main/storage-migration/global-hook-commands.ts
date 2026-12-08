import { lstatSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, sep } from "node:path"
import { isSupportedHookEvent } from "../hooks/types"

export function isGlobalHooksFile(name: string): boolean {
  return (process.platform === "win32" ? name.toLowerCase() : name) === "hooks.json"
}

// Downloaded integrations and installed plugins can register a global hook pointing
// at their own hooks folder. The global entry still runs from the application data root.
export function isGlobalHookScriptName(name: string): boolean {
  const path = name.split(sep).join("/")
  const key = process.platform === "win32" ? path.toLowerCase() : path
  return /^(?:hooks|plugins\/[^/]+\/hooks|download\/(?:[^/]+\/)+hooks)\/.+/.test(key)
}

type Row = Record<string, unknown>
const record = (value: unknown): value is Row =>
  value !== null && typeof value === "object" && !Array.isArray(value)

// Only leaves that the global hook reader loads have the application's data root as cwd.
export function globalCommandHooks(config: unknown): Map<Row, string> {
  const hooks = new Map<Row, string>()
  function add(row: unknown, location: string) {
    if (
      record(row) &&
      (row.type === undefined || row.type === "command") &&
      typeof row.command === "string"
    )
      hooks.set(row, location)
  }
  if (Array.isArray(config)) {
    for (const [index, row] of config.entries()) {
      if (record(row) && typeof row.id === "string" && isSupportedHookEvent(row.event))
        add(row, `[${index}].command`)
    }
  } else if (record(config)) {
    // The global reader skips plugin wrappers. Only top-level CC event groups run here.
    if (record(config.hooks) && Object.keys(config.hooks).some(isSupportedHookEvent)) return hooks
    for (const [event, groups] of Object.entries(config)) {
      if (!isSupportedHookEvent(event) || !Array.isArray(groups)) continue
      for (const [groupIndex, group] of groups.entries()) {
        if (!record(group) || !Array.isArray(group.hooks)) continue
        for (const [index, row] of group.hooks.entries()) {
          if (record(row) && (row.type !== undefined || typeof row.prompt !== "string")) {
            add(row, `${event}[${groupIndex}].hooks[${index}].command`)
          }
        }
      }
    }
  }
  return hooks
}

// Match an interpreter launching one script. Keep flags and literal trailing arguments
// verbatim. Shell expressions and nested command languages need the hook owner's input.
const launcher =
  /^[ \t]*(?:(node|python3?)(?:\.exe)?|(pwsh|powershell)(?:\.exe)?(?:[ \t]+(?:-NoProfile|-NoLogo|-NonInteractive|-ExecutionPolicy[ \t]+(?:Bypass|RemoteSigned|AllSigned|Restricted|Unrestricted)))*[ \t]+-File)[ \t]+/i
const scriptArgument = /^(?:"([^"\r\n]+)"|([^\s"]+))(?=[ \t]|$)/u
const plainArguments = /^(?:[ \t]+(?:[-\p{L}\p{N}._/]+|"[-\p{L}\p{N} ._/]+"))*[ \t]*$/u
const plainPath = /^[\p{L}\p{M}\p{N} _./:\\\-]+$/u

export function relocateGlobalHookCommand(
  hook: Row,
  source: string,
  hasScript: (name: string) => boolean,
  hasOldRoot: (value: string) => boolean
): string | undefined {
  const command = hook.command as string
  const prefix = launcher.exec(command)
  const token = prefix && scriptArgument.exec(command.slice(prefix[0].length))
  if (!prefix || !token || /[\r\n]/.test(command)) return undefined
  const script = token[1] ?? token[2]
  const tail = command.slice(prefix[0].length + token[0].length)
  // A bare backslash is a shell escape in sh/bash. Quoted literal Windows paths and
  // slash-separated paths are valid for the documented global hook launchers.
  if (
    !plainPath.test(script) ||
    !isAbsolute(script) ||
    !plainArguments.test(tail) ||
    hasOldRoot(tail) ||
    (process.platform !== "win32" && script.includes("\\")) ||
    (!token[1] &&
      script.includes("\\") &&
      (process.platform !== "win32" || hook.shell === "bash" || hook.shell === "sh"))
  )
    return undefined
  // Never normalize a traversal, an NTFS stream, or an alias into an executable path.
  const parts = script.replaceAll("\\", "/").split("/")
  if (
    parts.some(
      (part, i) =>
        part === "." ||
        part === ".." ||
        /[. ]$/.test(part) ||
        (part.includes(":") && !(i === 0 && /^[a-z]:$/i.test(part)))
    )
  )
    return undefined
  const name = relative(source, script)
  const portable = name.split(sep).join("/")
  const suffix = prefix[2] ? /\.ps1$/i : /^node$/i.test(prefix[1]) ? /\.[cm]?js$/i : /\.py$/i
  if (!isGlobalHookScriptName(name) || !suffix.test(portable) || !hasScript(name)) return undefined
  return prefix[0] + '"./' + portable + '"' + tail
}

export function isRegularHookScript(root: string, name: string): boolean {
  const path = join(root, name)
  try {
    const stat = lstatSync(path)
    return stat.isFile() && relative(path, realpathSync.native(path)) === ""
  } catch {
    return false
  }
}
