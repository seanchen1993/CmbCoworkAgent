import { delimiter, dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { readPluginManifest } from "./manifest"

export function pluginPythonMode(root?: string) {
  return root ? readPluginManifest(root)?.manifest.python : undefined
}

// A skill can launch a script from a workspace or run in its own directory.
// Attribute only that command, never the next command after a SKILL.md read.
export function commandPluginRoot(
  plugins: readonly { enabled: boolean; path: string }[],
  cwd: string,
  words: string[],
  projectRoot?: string
) {
  // Do not select an interpreter for a workspace command just because it
  // references a plugin file as data or belongs to a harness project.
  const resolveOperand = (dir: string, value: string) => {
    // Git Bash passes /c/... (or /cygdrive/c/...) to the native interpreter.
    const msys =
      process.platform === "win32" && value.match(/^\/(?:cygdrive\/)?([a-z])(?:\/(.*))?$/i)
    return resolve(dir, msys ? msys[1] + ":/" + (msys[2] ?? "") : value)
  }
  let dir = cwd
  let i = 0
  if (/^(?:cd|pushd|set-location)$/i.test(words[i])) {
    i = /^(?:\/d|--|-literalpath|-path)$/i.test(words[1]) ? 2 : 1
    const target = words[i++]
    if (target) dir = resolveOperand(cwd, target)
  }
  while (/^(?:;|&&?|\||call|exec|env|\w+=.*)$/i.test(words[i])) i++
  const script = /\.(?:pyw?|sh|ps1|cmd|bat|[cm]?js)$/i
  const launcher = /^(?:python3?|bash|sh|zsh|cmd|powershell|pwsh|node)(?:\.exe)?$/i
  if (!launcher.test(words[i]) && !script.test(words[i])) return
  // Only the script operand identifies a plugin. Arguments of -c/-m/-e
  // (and arguments passed to an extensionless script) may themselves be files.
  let file = words[i]
  if (launcher.test(file)) {
    const name = file.toLowerCase().replace(/\.exe$/, "")
    i++
    if (name === "cmd") while (/^\/[dsc]$/i.test(words[i])) i++
    // Stop at inline code (-c/-e), module names (-m) and unknown options.
    // Never scan forward through arbitrary data looking for a suffix.
    while (words[i]?.startsWith("-")) {
      const flag = words[i]
      if (flag === "--" || /^-file$/i.test(flag)) {
        i++
        break
      }
      if (/^-(?:W|X|r|-require|ExecutionPolicy)$/.test(flag)) i += 2
      else if (
        /^-[WX].+/.test(flag) ||
        /^-(?:[bBdEiIOPqRsSuvx]+|NoProfile|NonInteractive|NoLogo)$/i.test(flag)
      )
        i++
      else break
    }
    file = words[i]
  }
  const target = file && script.test(file) ? resolveOperand(dir, file) : dir
  const roots = plugins.filter((p) => p.enabled && p.path).map((p) => p.path)
  if (projectRoot && !plugins.some((p) => p.path === projectRoot)) roots.push(projectRoot)
  return roots
    .sort((a, b) => b.length - a.length)
    .find((root) => {
      const rel = relative(root, target)
      return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)
    })
}

export async function builtinPython() {
  try {
    const { runtimeRoot } = await import("../file-runtime/availability")
    const { pluginInterpreter } = await import("../file-runtime/environment")
    return await pluginInterpreter(runtimeRoot())
  } catch (cause) {
    throw new Error(
      "插件指定的内置 Python 或 B/C 依赖不可用，未切换到本机 Python。请检查运行环境。",
      { cause }
    )
  }
}

export type PluginPython = Awaited<ReturnType<typeof builtinPython>>

export function pluginCommand(command: string, runtime?: PluginPython) {
  return runtime && /^python3?(?:\.exe)?$/i.test(command) ? runtime.python : command
}

// Keep explicit executable paths and the host environment intact. Child tools
// launched by bash, PowerShell or Node inherit the same Python as the plugin.
export function pluginEnv<T extends NodeJS.ProcessEnv>(env: T, runtime?: PluginPython): T {
  if (!runtime) return env
  const result = { ...env }
  function take(key: string) {
    let value = env[key]
    for (const name of Object.keys(env)) {
      if ((process.platform === "win32" ? name.toUpperCase() : name) !== key) continue
      value ??= env[name]
      delete result[name]
    }
    return value
  }
  const path = take("PATH") ?? process.env.PATH
  const modules = take("PYTHONPATH")
  for (const key of ["PYTHONHOME", "PYTHONNOUSERSITE", "PYTHONDONTWRITEBYTECODE", "CMB_PYTHON"])
    take(key)
  return Object.assign(result, {
    PATH: [dirname(runtime.python), path].filter(Boolean).join(delimiter),
    PYTHONPATH: [runtime.vendor, runtime.extra, modules].filter(Boolean).join(delimiter),
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    CMB_PYTHON: runtime.python,
    ...(process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {})
  })
}
