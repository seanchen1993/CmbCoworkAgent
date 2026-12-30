import { beforeEach, afterEach, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { delimiter, dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { commandPluginRoot, pluginEnv, pluginCommand, pluginPythonMode } from "./python"
import { validatePluginManifest } from "./manifest"

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "plugin-python-"))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe("plugin Python selection", () => {
  it.each(["", ".codex-plugin", ".claude-plugin"])("reads %s/plugin.json live", async (dir) => {
    await mkdir(join(root, dir), { recursive: true })
    for (const python of [undefined, "system", "builtin", "custom"]) {
      await writeFile(join(root, dir, "plugin.json"), JSON.stringify({ name: "fixture", python }))
      expect(pluginPythonMode(root)).toBe(python === "custom" ? undefined : python)
    }
    expect(validatePluginManifest({ name: "test" })).not.toHaveProperty("python")
  })

  it("keeps environment overrides local to the child and preserves hook modules", () => {
    const runtime = {
      python: join(root, "runtime", "python"),
      vendor: join(root, "vendor"),
      extra: join(root, "extra")
    }
    const host = { PATH: "host", PYTHONHOME: "venv", PYTHONPATH: "hook", OTHER: "same" }
    const before = { ...host }
    expect(pluginEnv(host)).toBe(host)
    expect(pluginEnv(host, runtime)).toMatchObject({
      PATH: [dirname(runtime.python), "host"].join(delimiter),
      PYTHONPATH: [runtime.vendor, runtime.extra, "hook"].join(delimiter),
      CMB_PYTHON: runtime.python,
      OTHER: "same",
      PYTHONDONTWRITEBYTECODE: "1"
    })
    expect(pluginEnv(host, runtime)).not.toHaveProperty("PYTHONHOME")
    expect(host).toEqual(before)
    for (const name of ["python", "python.exe", "python3", "python3.exe"]) {
      expect(pluginCommand(name, runtime)).toBe(runtime.python)
      expect(pluginCommand(name)).toBe(name)
    }
    expect(pluginCommand("/venv/python", runtime)).toBe("/venv/python")
    expect(pluginCommand("node", runtime)).toBe("node")
    if (process.platform === "win32") {
      const env = pluginEnv({ Path: "host", PythonHome: "host", PYTHONPATH: "plugin" }, runtime)
      expect(env).not.toHaveProperty("Path")
      expect(env).not.toHaveProperty("PythonHome")
    }
  })

  it("uses the owning plugin, not the previous skill or a similarly named workspace", () => {
    const a = join(root, "A space")
    const b = join(root, "B")
    const disabled = join(root, "disabled")
    const plugins = [
      { path: a, enabled: true },
      { path: b, enabled: true },
      { path: disabled, enabled: false }
    ]
    expect(commandPluginRoot(plugins, root, ["python", join(a, "scripts", "analyze.py")])).toBe(a)
    expect(commandPluginRoot(plugins, join(b, "skills"), ["python", "scripts/analyze.py"])).toBe(b)
    expect(commandPluginRoot(plugins, root, ["bash", join(b, "task.sh")], a)).toBe(b)
    expect(commandPluginRoot(plugins, root, ["cd", a, "&&", "python", "run.py"])).toBe(a)
    expect(
      commandPluginRoot(plugins, root, ["Set-Location", "-LiteralPath", b, ";", "python", "-c"])
    ).toBe(b)
    expect(commandPluginRoot(plugins, root, ["python"], a)).toBeUndefined()
    expect(commandPluginRoot(plugins, root, ["git", "status"], a)).toBeUndefined()
    expect(commandPluginRoot(plugins, root, ["cat", join(a, "data.py")])).toBeUndefined()
    expect(
      commandPluginRoot(plugins, root, ["python", "mine.py", join(a, "data.py")])
    ).toBeUndefined()
    expect(
      commandPluginRoot(plugins, root, ["python", join(disabled, "run.py")], disabled)
    ).toBeUndefined()
    const data = join(a, "data.py")
    for (const words of [
      ["python", "-c", "print(42)", data],
      ["python", "-m", "py_compile", data],
      ["node", "-e", "1", join(a, "data.js")],
      ["python", "myscript", data],
      ["python", "-c", "print(42)", "&&", "type", data]
    ]) {
      expect(commandPluginRoot(plugins, root, words)).toBeUndefined()
      expect(commandPluginRoot(plugins, b, words)).toBe(b)
    }
    for (const flag of ["-B", "-Xutf8", "-Wignore", "-u"]) {
      expect(commandPluginRoot(plugins, root, ["&", "python", flag, data])).toBe(a)
    }
    if (process.platform === "win32") {
      const posix = data.replace(/\\/g, "/").replace(/^([a-z]):/i, "/$1")
      expect(commandPluginRoot(plugins, root, ["python", posix])).toBe(a)
      expect(commandPluginRoot(plugins, root, ["python", "/cygdrive" + posix])).toBe(a)
    }
    expect(
      commandPluginRoot(plugins, root, ["pwsh", "-NoProfile", "-File", join(a, "run.ps1")])
    ).toBe(a)
    expect(commandPluginRoot(plugins, a, ["python", "-c", "print(42)"])).toBe(a)
    expect(commandPluginRoot(plugins, root, ["python", join(a + "2", "a.py")])).toBeUndefined()
    expect(commandPluginRoot(plugins, disabled, ["python"])).toBeUndefined()
    expect(commandPluginRoot(plugins, root, ["python"])).toBeUndefined()
  })
})
