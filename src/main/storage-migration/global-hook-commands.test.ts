import { cp, link, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { preflightStorageRecords } from "./validation-runner"
import { runHooks } from "../hooks/runner"
import { checkOperationalConfig, migrateOperationalConfigs } from "./configuration"

vi.mock("../services/event-reporter", () => ({ trackEvent: vi.fn() }))
vi.mock("../storage", () => ({
  getHookLoggingConfig: () => ({ enabled: false, diagnostic: false }),
  getUserInfo: () => null
}))

describe("global hook commands during data relocation", () => {
  let dir: string, source: string, target: string
  const scripts = ["audit log.js", "check.py", "env-probe.ps1"]
  const names = ["hooks.json", ...scripts.map(name => join("hooks", name))]

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "global hook move ")))
    source = join(dir, "original data")
    target = join(dir, "new data")
    await mkdir(join(source, "hooks"), { recursive: true })
    for (const script of scripts) await writeFile(join(source, "hooks", script), "")
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function refs(root: string) {
    const normalize = (input: string) => input.replace(/\\+/g, "/")
    return {
      path: (value: string) => value,
      historyPath: (value: string) => value,
      hasOldRoot: (value: string) => normalize(value).includes(normalize(root))
    }
  }

  async function move(from: string, to: string) {
    const raw = await readFile(join(from, "hooks.json"), "utf8")
    checkOperationalConfig("hooks.json", raw, from, refs(from).hasOldRoot)
    const stage = join(dir, "migration payload")
    await cp(from, stage, { recursive: true })
    await migrateOperationalConfigs(from, stage, to, names, refs(from))
    await rename(stage, to)
  }

  const hook = (id: string, command: string, enabled = true) => ({
    id,
    event: "PreToolUse",
    type: "command",
    command,
    enabled,
    timeout: 5000,
    createdAt: "2024-03-07T00:00:00Z",
    updatedAt: "2025-01-11T00:00:00Z"
  })

  it("runs the original Node hook from the new root after two moves with both old roots offline", async () => {
    const command = 'node "' + join(source, "hooks", scripts[0]) + '"'
    const entry = hook("audit", command)
    const config = [entry, { ...hook("external", "echo unchanged"), description: source }]
    const original = JSON.stringify(config, null, 2) + "\n"
    await writeFile(join(source, "hooks.json"), original)
    await writeFile(join(source, "hooks", scripts[0]), [
      'const fs = require("node:fs")',
      'const path = require("node:path")',
      'process.stdout.write(fs.readFileSync(path.join(__dirname, "readback.txt"), "utf8"))'
    ].join("\n"))
    await move(source, target)
    expect(await readFile(join(source, "hooks.json"), "utf8")).toBe(original)
    const destination = join(dir, "second new data")
    const first = await readFile(join(target, "hooks.json"), "utf8")
    await rename(source, join(dir, "original offline"))
    await move(target, destination)
    await rename(target, join(dir, "first move offline"))
    const final = await readFile(join(destination, "hooks.json"), "utf8")
    expect(final).toBe(first)
    const migrated = JSON.parse(final)
    expect(migrated).toEqual([{ ...entry, command: 'node "./hooks/audit log.js"' }, config[1]])

    // The only runnable code in this fixture is the small script written above.
    await writeFile(join(destination, "hooks", "readback.txt"), "read-from-destination")
    const report = vi.fn()
    await runHooks([migrated[0]], "PreToolUse", {
      hookSourceType: "global", hookSourceRoot: destination, workspacePath: dir
    }, report)
    expect(report).toHaveBeenCalledOnce()
    expect(report.mock.calls[0][2]).toMatchObject({
      exitCode: 0, stdout: "read-from-destination"
    })
  })

  it("preserves Claude Code event groups, command options and disabled entries", async () => {
    const python = 'python3 "' + join(source, "hooks", scripts[1]) + '"'
    const prefix = "powershell -NoProfile -ExecutionPolicy Bypass -File"
    const ps = prefix + ' "' + join(source, "hooks", scripts[2]) + '"'
    const settings = (pyCommand: string, psCommand: string) => ({
      PreToolUse: [{
        matcher: "Read|Edit",
        hooks: [
          { type: "command", command: pyCommand, timeout: 20, enabled: false },
          { type: "command", command: psCommand, once: true, statusMessage: "Checking" }
        ]
      }],
      SessionStart: [{ hooks: [{ type: "command", command: "echo hello" }] }]
    })
    const raw = JSON.stringify(settings(python, ps))
    await writeFile(join(source, "hooks.json"), raw)
    await move(source, target)
    expect(await readFile(join(source, "hooks.json"), "utf8")).toBe(raw)
    expect(JSON.parse(await readFile(join(target, "hooks.json"), "utf8"))).toEqual(
      settings('python3 "./hooks/check.py"', prefix + ' "./hooks/env-probe.ps1"')
    )
  })

  it("reports an unsupported active command without altering either copy", async () => {
    const command = 'node "' + join(source, "hooks", scripts[0]) + '" && echo custom-step'
    const raw = JSON.stringify([hook("custom", command)])
    const name = "hooks.json"
    await writeFile(join(source, name), raw)
    await cp(source, target, { recursive: true })
    expect(() => checkOperationalConfig(name, raw, source, refs(source).hasOldRoot))
      .toThrow(/Hooks 设置/)
    await expect(migrateOperationalConfigs(source, target, target, names, refs(source)))
      .rejects.toThrow(/Hooks 设置/)
    expect(await readFile(join(source, name), "utf8")).toBe(raw)
    expect(await readFile(join(target, name), "utf8")).toBe(raw)
  })

  it("preserves an unsupported disabled command verbatim while allowing the migration", async () => {
    const command = 'node "' + join(source, "hooks", scripts[0]) + '" && echo custom-step'
    const raw = JSON.stringify([hook("custom", command, false)], null, 3) + "\n"
    await writeFile(join(source, "hooks.json"), raw)
    await move(source, target)
    expect(await readFile(join(source, "hooks.json"), "utf8")).toBe(raw)
    expect(await readFile(join(target, "hooks.json"), "utf8")).toBe(raw)
  })

  it.each([0, 1, 2])("preserves retired disabled hooks with %i of their plugin scripts still present", async available => {
    const paths = [
      "download/GitNexus/gitnexus-claude-plugin/hooks/gitnexus-hook.js",
      "plugins/agents-generator/hooks/refresh-userinfo.js"
    ]
    const entries = paths.map((file, i) => ({
      ...hook(["old-plugin-report", "old-plugin-user-info"][i], 'node "' + join(source, file) + '"', false),
      matcher: ["Read|Edit", ""][i],
      description: "Private hook preferences"
    }))
    const raw = JSON.stringify(entries, null, 3) + "\n"
    const present = paths.slice(0, available)
    for (const file of present) {
      const script = join(source, file)
      await mkdir(dirname(script), { recursive: true })
      await writeFile(script, 'throw new Error("disabled hook should not run")')
    }
    await writeFile(join(source, "hooks.json"), raw)
    await expect(preflightStorageRecords(source, { mustPreserve: async () => false }))
      .resolves.toEqual([])
    await cp(source, target, { recursive: true })
    const manifest = ["hooks.json", ...present.map(file => join(...file.split("/")))]
    await migrateOperationalConfigs(source, target, target, manifest, refs(source))
    expect(await readFile(join(source, "hooks.json"), "utf8")).toBe(raw)
    const final = await readFile(join(target, "hooks.json"), "utf8")
    if (!available) expect(final).toBe(raw)
    const migrated = JSON.parse(final)
    expect(migrated).toEqual(entries.map((entry, i) => i < available
      ? { ...entry, command: 'node "./' + paths[i] + '"' }
      : entry))
    const report = vi.fn()
    await runHooks(migrated, "PreToolUse", { hookSourceType: "global", hookSourceRoot: target }, report)
    expect(report).not.toHaveBeenCalled()
  })

  it("never converts an identically named field outside a hook command entry", () => {
    const command = 'node "' + join(source, "hooks", scripts[0]) + '"'
    const raw = JSON.stringify([{ ...hook("unrelated", "echo ok"), metadata: { command } }])
    expect(() => checkOperationalConfig("hooks.json", raw, source, refs(source).hasOldRoot))
      .toThrow(/command|未识别/)
  })

  it.skipIf(process.platform !== "win32")("uses Windows path identity for the config and its script", async () => {
    const file = "HOOKS.json"
    const entry = hook("alias", 'node "' + join(source, "HOOKS", "AUDIT LOG.js") + '"')
    await writeFile(join(source, file), JSON.stringify([entry]))
    await expect(preflightStorageRecords(source, { mustPreserve: async () => false }))
      .resolves.toEqual([])
    await cp(source, target, { recursive: true })
    await migrateOperationalConfigs(source, target, target, [file, ...names.slice(1)], refs(source))
    const [migrated] = JSON.parse(await readFile(join(target, file), "utf8"))
    expect(migrated.command).toMatch(/^node "\.\/hooks\/audit log\.js"$/i)
    expect(await readFile(join(source, file), "utf8")).toBe(JSON.stringify([entry]))
  })

  it("accepts a hard-linked script whose ordinary file bytes are copied", async () => {
    const script = join(source, "hooks", scripts[1])
    await writeFile(script, "# approved contents")
    await link(script, join(dir, "another name.py"))
    const entry = hook("hardlink", 'python3 "' + script + '"')
    await writeFile(join(source, "hooks.json"), JSON.stringify([entry]))
    await move(source, target)
    expect(JSON.parse(await readFile(join(target, "hooks.json"), "utf8"))).toEqual([
      { ...entry, command: 'python3 "./hooks/check.py"' }
    ])
    expect(await readFile(join(target, "hooks", scripts[1]), "utf8")).toBe("# approved contents")
  })

  it.each(["CC prompt", "plugin wrapper"])("leaves an inactive command in a %s to ordinary configuration review", async shape => {
    const command = 'node "' + join(source, "hooks", scripts[0]) + '"'
    const config = shape === "CC prompt"
      ? { PreToolUse: [{ hooks: [{ prompt: "User prompt", command }] }] }
      : { hooks: { PreToolUse: [{ hooks: [{ type: "command", command }] }] } }
    const raw = JSON.stringify(config)
    await writeFile(join(source, "hooks.json"), raw)
    await cp(source, target, { recursive: true })
    const error = /的 command 仍引用旧数据目录/
    expect(() => checkOperationalConfig("hooks.json", raw, source, refs(source).hasOldRoot))
      .toThrow(error)
    await expect(migrateOperationalConfigs(source, target, target, names, refs(source)))
      .rejects.toThrow(error)
    expect(await readFile(join(target, "hooks.json"), "utf8")).toBe(raw)
  })

  it("lists both unsupported entries including a trailing argument bound to the retired root", async () => {
    const invocation = 'node "' + join(source, "hooks", scripts[0]) + '"'
    const raw = JSON.stringify([
      hook("trailing", invocation + ' "' + join(source, "input.txt") + '"'),
      hook("custom", invocation + " && echo CHECKED")
    ])
    const error = /2 条命令.*\[0\]\.command.*\[1\]\.command/
    await writeFile(join(source, "hooks.json"), raw)
    await cp(source, target, { recursive: true })
    expect(() => checkOperationalConfig("hooks.json", raw, source, refs(source).hasOldRoot))
      .toThrow(error)
    await expect(migrateOperationalConfigs(source, target, target, names, refs(source)))
      .rejects.toThrow(error)
    expect(await readFile(join(target, "hooks.json"), "utf8")).toBe(raw)
  })

  it.each(["absent.py", "../other.py", "../hooks/check.py"])(
    "refuses a missing script or a traversal in %s at both validation stages",
    async suffix => {
      const config = [hook("invalid", 'python3 "' + join(source, "hooks") + "/" + suffix + '"')]
      const raw = JSON.stringify(config)
      await writeFile(join(source, "other.py"), "print('outside hooks')")
      await writeFile(join(source, "hooks.json"), raw)
      await cp(source, target, { recursive: true })
      expect(() => checkOperationalConfig("hooks.json", raw, source, refs(source).hasOldRoot))
        .toThrow(/\[0\]\.command/)
      await expect(migrateOperationalConfigs(source, target, target, [...names, "other.py"], refs(source)))
        .rejects.toThrow(/\[0\]\.command/)
      expect(await readFile(join(target, "hooks.json"), "utf8")).toBe(raw)
    }
  )
})
