import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createHookScope, filterScopedHooks } from "../hooks/scope"
import { readPersistentHookKeysFromMetadata } from "../hooks/thread-scope-persistence"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"

describe("persistent thread hook scope during relocation", () => {
  let root: string, source: string, target: string, payload: string
  const main = "cmbcoworkagent.sqlite"

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "cmb-hookscope-")))
    source = join(root, "source")
    target = join(root, "target")
    payload = join(root, "payload")
    await mkdir(source)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const skillHook = (dir: string) => ({
    id: "one",
    skillName: "test",
    skillPath: dir,
    event: "PreToolUse" as const,
    type: "command" as const,
    enabled: true,
    command: "original",
    persistAfterInterrupt: true,
    hookSourceType: "skill" as const,
    hookSourceRoot: dir,
    hookSourcePath: join(dir, "hooks.json"),
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01"
  })

  const scopeFor = (hooks: ReturnType<typeof skillHook>[]) => {
    const scope = createHookScope()
    scope.activatePersistentHooks(hooks)
    return { persistentHookKeys: [...scope.persistentHookKeys] }
  }

  async function convert(records: Record<string, object>) {
    const db = new DatabaseSync(join(source, main))
    try {
      db.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY, metadata TEXT)")
      for (const [id, data] of Object.entries(records))
        db.prepare("INSERT INTO threads VALUES (?, ?)").run(id, JSON.stringify(data))
    } finally {
      db.close()
    }
    await copyFile(join(source, main), join(source, main + ".bak"))
    const tree = await scanStorageTree(source)
    await cp(source, payload, { recursive: true })
    await validateDataFiles(source, payload, target, tree)
  }

  function read(dir: string, name: string, id: string) {
    const db = new DatabaseSync(join(dir, name), { readOnly: true })
    try {
      const row = db.prepare("SELECT metadata FROM threads WHERE thread_id=?").get(id)
      return JSON.parse(String(row?.metadata))
    } finally {
      db.close()
    }
  }

  it("keeps external activations and requires the copied hook to activate again", async () => {
    const sourceHook = skillHook(join(source, "skills", "custom"))
    const destHook = { ...skillHook(join(target, "skills", "custom")), command: "replacement" }
    const external = skillHook(source + "-external")
    const personal = skillHook(join(source, "personal-project"))
    await mkdir(sourceHook.skillPath, { recursive: true })
    const script = "original custom hook"
    await writeFile(sourceHook.hookSourcePath, script)
    const all = scopeFor([sourceHook, external, personal])
    all.persistentHookKeys.push("legacy-key")
    const original = { hookScope: { ...all, note: "retained" } }
    // A thread with no reference to the source can still grant a hook at the future target.
    const stale = { hookScope: scopeFor([destHook]) }
    await convert({ active: original, stale })
    for (const name of [main, main + ".bak"]) {
      expect(read(source, name, "active")).toEqual(original)
      expect(read(source, name, "stale")).toEqual(stale)
      const moved = read(payload, name, "active")
      expect(moved.hookScope).toEqual({
        persistentHookKeys: [...scopeFor([external, personal]).persistentHookKeys, "legacy-key"],
        note: "retained"
      })
      expect(readPersistentHookKeysFromMetadata(read(payload, name, "stale"))).toEqual([])
      const scope = createHookScope({
        initialPersistentHookKeys: readPersistentHookKeysFromMetadata(moved)
      })
      const candidates = {
        baseHooks: [],
        pluginHooks: [],
        skillHooks: [destHook, external, personal]
      }
      expect(filterScopedHooks(candidates, {}, scope)).toEqual([external, personal])
      scope.activatePersistentHooks([destHook])
      expect(filterScopedHooks(candidates, {}, scope)).toEqual(candidates.skillHooks)
    }
    expect(await readFile(join(payload, "skills", "custom", "hooks.json"), "utf8")).toBe(script)
  })

  it("does not accept an unknown nested path just because the activation keys are supported", async () => {
    const hookScope = {
      ...scopeFor([skillHook(join(source, "skills", "custom"))]),
      futureAction: { path: join(source, "skills", "other") }
    }
    await expect(convert({ unknown: { hookScope } })).rejects.toThrow(
      "尚未识别的托管路径字段：hookScope"
    )
    expect(read(source, main, "unknown")).toEqual({ hookScope })
  })
})
