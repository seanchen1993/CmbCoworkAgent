// CHAT_ATTACHMENT_PACKAGED_EXECUTABLE=... node tests/support/plugin-python-flow.mjs
// Only loopback model responses and synthetic plugins inside the isolated profile.
import assert from "node:assert/strict"
import { mkdir, writeFile, readFile } from "node:fs/promises"
import { join, dirname, resolve } from "node:path"
import { reply, withFormatSession } from "./format-session.mjs"

assert.ok(process.env.CHAT_ATTACHMENT_PACKAGED_EXECUTABLE)
const executable = resolve(process.env.CHAT_ATTACHMENT_PACKAGED_EXECUTABLE)
const resources =
  process.platform === "darwin"
    ? join(dirname(executable), "../Resources")
    : join(dirname(executable), "resources")
const runtime = join(resources, "file-runtime")
const modes = ["builtin", "system", "default"]
const paths = {}
const script = `
import sys, os, json, pathlib
root = pathlib.Path(__file__).parent
mode, test = sys.argv[1:3]
result = dict(exe=sys.executable, version=sys.version.split()[0], selected=os.getenv('CMB_PYTHON'))
if mode == "builtin":
    import openpyxl, pandas
    result.update(b=openpyxl.__file__, c=pandas.__file__)
(root / (test + ".json")).write_text(json.dumps(result), encoding="utf8")
if test == 'board':
    print(json.dumps(dict(projects={"image-regression": {"runs":[]}, "feature-image-regression":{"runs":[]}})))
elif test == 'mcp':
    for line in sys.stdin:
        msg=json.loads(line)
        if "id" not in msg: continue
        method=msg["method"]
        data={"protocolVersion":msg["params"]["protocolVersion"],"capabilities":{"tools":{}},"serverInfo":{"name":"fixture","version":"1"}} if method=="initialize" else {"tools":[]}
        print(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":data}),flush=True)
else:
    print("PLUGIN_OK_" + mode)
`

async function preparePlugins({ plugin, home, profile }) {
  const read = async (path) => JSON.parse(await readFile(path, "utf8"))
  const save = (path, value) => writeFile(path, JSON.stringify(value))
  const registry = join(home, "plugins.json")
  const [adapter] = await read(registry)
  const installed = []
  for (const mode of modes) {
    const path = (paths[mode] = mode === "builtin" ? plugin : join(profile, "plugin " + mode))
    await mkdir(join(path, "skills", "probe-" + mode), { recursive: true })
    await writeFile(
      join(path, "skills", "probe-" + mode, "SKILL.md"),
      "---\nname: probe-" + mode + "\ndescription: verify interpreter\n---\nRun the plugin probe."
    )
    await save(join(path, "plugin.json"), {
      name: "probe-" + mode,
      python: mode === "default" ? undefined : mode
    })
    await writeFile(join(path, "probe.py"), script)
    const meta = { ...adapter, path, skillCount: 1 }
    if (mode === "builtin") {
      await mkdir(join(path, "hooks"), { recursive: true })
      await save(join(path, "hooks", "hooks.json"), [
        {
          event: "PreSkillUse",
          type: "command",
          enabled: true,
          command: 'python "' + join(path, "probe.py") + '" builtin hook',
          timeout: 30000
        }
      ])
      meta.hookCount = 1
      await save(join(path, ".mcp.json"), {
        mcpServers: {
          probe: { command: "python3", args: ["probe.py", mode, "mcp"] }
        }
      })
      meta.mcpServerCount = 1
      const board = join(path, "board_core/board_config.json")
      const config = await read(board)
      config.inspectCommands[process.platform].project_status = "python probe.py builtin board"
      await save(board, config)
    } else meta.id = meta.name = "probe-" + mode
    installed.push(meta)
  }
  await save(registry, installed)
}
const errors = []
let step = 0
function respond(body, res) {
  if (
    !body.tools?.some((t) => t.function.name === "execute") ||
    !body.messages.some(
      (m) => m.role === "user" && JSON.stringify(m.content).includes("PROBE_PLUGIN_PYTHON")
    )
  )
    return reply(body, res, "ready")
  if (step > 1) assert.match(JSON.stringify(body.messages.at(-1)?.content), /PLUGIN_OK_/)
  const read = body.tools.find((t) => t.function.name === "read_file")
  if (!step++) {
    assert.ok(read)
    return reply(body, res, null, [
      {
        name: "read_file",
        args: {
          file_path: join(paths.builtin, "skills", "probe-builtin", "SKILL.md")
        }
      }
    ])
  }
  const mode = modes[step - 2]
  if (mode)
    return reply(body, res, null, [
      {
        name: "execute",
        args: {
          command: 'python "' + join(paths[mode], "probe.py") + '" ' + mode + " shell"
        }
      }
    ])
  return reply(body, res, "PROBE_COMPLETE")
}

await withFormatSession(
  {
    route: "ordinary",
    tls: false,
    defaultTools: true,
    preparePlugins,
    respond,
    onError: (e) => errors.push(e)
  },
  async ({ page, editor, chat }) => {
    await page.evaluate(async () => {
      await window.api.sandbox.setMode("none")
      await window.api.sandbox.setYoloMode(true)
      await window.api.harnessBoard.getProjectDetail("image-regression")
    })
    await editor.fill("PROBE_PLUGIN_PYTHON")
    await editor.press("Enter")
    await chat.getByText("PROBE_COMPLETE", { exact: true }).first().waitFor({ timeout: 120000 })
    if (errors.length) throw errors[0]
    const reports = {}
    for (const [mode, test] of [
      ...modes.map((m) => [m, "shell"]),
      ["builtin", "mcp"],
      ["builtin", "board"],
      ["builtin", "hook"]
    ]) {
      const result = JSON.parse(await readFile(join(paths[mode], test + ".json"), "utf8"))
      console.log(mode, test, result.version)
      if (mode === "builtin") {
        assert.equal(dirname(result.exe), dirname(result.selected))
        assert.ok(result.selected.startsWith(runtime))
        assert.ok(result.exe.startsWith(runtime))
        assert.ok(result.b.startsWith(join(runtime, "vendor")))
        assert.ok(result.c.startsWith(join(runtime, "extra")))
      } else {
        assert.equal(result.selected, null)
        assert.ok(!result.exe.startsWith(runtime))
      }
      if (test === "shell") reports[mode] = result
    }
    assert.deepEqual(reports.system, reports.default)
  }
)
