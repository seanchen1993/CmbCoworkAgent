import { access, stat } from "node:fs/promises"
import { win32 } from "node:path"
import type { SyntaxNode, WordPart } from "unbash"
import { findWindowsReservedName } from "../../shared/windows-device-path"

export const BASH_NULL_GUIDANCE =
  "- Use Unix/bash commands for shell operations (ls, cat, grep, etc.). Redirect unwanted output to /dev/null. In Git Bash, >nul and 2>nul create a file."

/** Recognize Git for Windows' bin launcher or an MSYS binary beside its runtime DLL.
 * A Windows bash.exe may also launch WSL, whose filesystem has different semantics. */
export async function isWindowsMsysBash(shell: string): Promise<boolean> {
  if (!win32.isAbsolute(shell) || !/^(?:bash|sh)(?:\.exe)?$/i.test(win32.basename(shell))) {
    return false
  }
  const bin = win32.dirname(shell)
  const dll = "msys-2.0.dll"
  const probes = [win32.join(bin, dll)]
  if (win32.basename(bin).toLowerCase() === "bin") {
    probes.push(win32.join(bin, "..", "usr", "bin", dll))
  }
  return (
    await Promise.all(
      probes.map((probe) =>
        access(probe).then(
          () => true,
          () => false
        )
      )
    )
  ).includes(true)
}

/** Match the child cwd/PATH, including a WSL launcher shadowing Git Bash. Pin a
 * confirmed relative executable for the actual launch, so checking and spawning
 * use the same file, including when a background controller starts the process. */
export async function resolveMsysBash(
  shell: string,
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<string | undefined> {
  if (!/^(?:bash|sh)(?:\.exe)?$/i.test(win32.basename(shell))) return undefined
  if (win32.isAbsolute(shell)) return (await isWindowsMsysBash(shell)) ? shell : undefined
  // A same-drive relative name resolves against the child cwd.
  const drive = /^[a-z]:/i.exec(shell)?.[0]
  if (drive && drive.toLowerCase() !== cwd.slice(0, 2).toLowerCase()) return undefined
  const pathKey = Object.keys(env)
    .sort()
    .find((key) => key.toUpperCase() === "PATH")
  const search = (pathKey ? env[pathKey] : process.env.PATH) ?? ""
  const dirs = drive || /[\\/]/.test(shell)
    ? [cwd]
    : [
        ...(process.env.NoDefaultCurrentDirectoryInExePath === undefined ? [cwd] : []),
        ...search
          .split(";")
          .filter(Boolean)
          .map((dir) => win32.resolve(cwd, dir.replace(/^"|"$/g, "")))
      ]
  const names = win32.extname(shell) ? [shell] : [shell + ".com", shell + ".exe"]
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = win32.resolve(dir, name)
      if (
        await stat(candidate).then(
          (file) => file.isFile(),
          () => false
        )
      ) {
        return (await isWindowsMsysBash(candidate)) ? candidate : undefined
      }
    }
  }
  return undefined
}

function isLiteral(part: WordPart): boolean {
  return (
    part.type === "Literal" ||
    part.type === "SingleQuoted" ||
    part.type === "AnsiCQuoted" ||
    (part.type === "DoubleQuoted" && part.parts.every(isLiteral))
  )
}

// Cheap rejection only: backslashes can encode any byte in an ANSI-C word,
// and adjacent quoted literals spell a single filename. Only the AST can block.
export function mayRedirectToNul(command: string): boolean {
  const redirect = command.indexOf(">")
  if (redirect < 0) return false
  const rest = command.slice(redirect + 1)
  return rest.includes("\\") || /nul(?![a-z0-9_])/i.test(rest.replace(/\r|\$?['"]/g, ""))
}

interface BashNullRedirect {
  target: string
  advice: string
}

// A tool error can enter logs and transcripts. Only echo commands whose entire
// source consists of fixed public tokens. Other commands get local guidance.
const displayableCommand =
  /^ *(?:git +status(?: +(?:--short|--branch|--porcelain|-s|-b|-sb))*|pwd|ls(?: +(?:-a|-l|-la|-al))*) *$/

function redirectAdvice(
  input: string,
  node: Extract<SyntaxNode, { type: "Redirect" }>,
  complete: boolean
): string {
  const target = node.target!
  if (target.value.toUpperCase() !== "NUL" || node.operator === "<>") {
    return "Choose a file path without a Windows reserved device name."
  }
  if (
    complete &&
    input.length <= 256 &&
    !/[^ -~]/.test(input) &&
    displayableCommand.test(input.slice(0, node.pos)) &&
    /^(?:[12]?>>?|&>>?) *$/.test(input.slice(node.pos, target.pos)) &&
    /^(?:nul|'nul'|"nul")$/i.test(input.slice(target.pos, target.end)) &&
    /^ *$/.test(input.slice(target.end))
  ) {
    const retry = input.slice(0, target.pos) + "/dev/null" + input.slice(target.end)
    return `If you intended to discard output, retry with: ${retry}`
  }
  const fd = node.descriptor
  if (
    (!fd || (fd.type === "FileDescriptor" && (fd.value === 1 || fd.value === 2))) &&
    [">", ">>", ">|", "&>", "&>>"].includes(node.operator)
  ) {
    const replacement = `${fd?.value ?? ""}${node.operator}/dev/null`
    return `If you intended to discard this stream, replace this redirection with ${replacement}.`
  }
  return "For an output target named NUL, use /dev/null if you intended to discard that stream."
}

/** Walk parsed shell syntax (including command substitutions), never interpreting
 * an argument or plain heredoc text as another shell program. */
export async function findBashNullRedirect(input: string): Promise<BashNullRedirect | undefined> {
  if (!mayRedirectToNul(input)) return undefined
  // The Windows launcher streams text to Git Bash stdin, which drops CR bytes.
  const command = input.replace(/\r/g, "")
  const { parse, forEachChild } = await import("unbash")
  let script = parse(command)
  const complete = !script.errors?.length
  if (script.errors?.length) {
    // Bash executes complete top-level input lines before parsing later lines.
    // Only trust a prefix that ends at a statement boundary and parses cleanly.
    const firstError = script.errors.reduce((pos, error) => Math.min(pos, error.pos), command.length)
    const lineEnd = /(?:[ \t]|\\\n)*(?:;(?:[ \t]|\\\n)*)?(?:#[^\n]*)?\n/y
    let end = 0
    for (const statement of script.commands) {
      let statementEnd = statement.end
      // The parser records a heredoc on its opening line. Bash must consume
      // every closing delimiter before the input unit is complete.
      const children: SyntaxNode[] = [statement]
      while (children.length) {
        const child = children.pop()!
        if (child.type === "HereDoc" && child.closing) {
          statementEnd = Math.max(statementEnd, child.closing.end)
        }
        forEachChild(child, (part) => { children.push(part) })
      }
      lineEnd.lastIndex = statementEnd
      if (statementEnd < firstError && lineEnd.test(command) && lineEnd.lastIndex <= firstError) {
        end = Math.max(end, lineEnd.lastIndex)
      }
    }
    if (!end) return undefined
    script = parse(command.slice(0, end))
  }
  const pending: SyntaxNode[] = [script]
  while (pending.length) {
    const node = pending.pop()!
    if (node.type === "Script" && node.errors?.length) continue
    if (node.type === "Redirect") {
      const fd = node.descriptor
      const stdout = !fd || (fd.type === "FileDescriptor" && fd.value === 1)
      const writesFile =
        node.operator !== "<" && node.operator !== "<&" && (node.operator !== ">&" || stdout)
      const target = node.target
      if (
        writesFile &&
        target &&
        (!target.parts || target.parts.every(isLiteral)) &&
        findWindowsReservedName(target.value, "NUL")
      )
        return { target: target.value, advice: redirectAdvice(input, node, complete) }
    }
    forEachChild(node, (child) => {
      pending.push(child)
    })
  }
  return undefined
}
