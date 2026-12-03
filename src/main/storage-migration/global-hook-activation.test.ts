import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ManagedStorageMove } from "../../shared/managed-storage-path"

const state = vi.hoisted(() => ({ root: "", moves: [] as ManagedStorageMove[] }))
vi.mock("../app-data-root", () => ({ getCmbCoworkAgentDataRoot: () => state.root }))
vi.mock("./managed-paths", () => ({ activeManagedStorageMoves: () => state.moves }))
vi.mock("electron", () => ({ app: {} }))
vi.mock("electron-store", () => ({ default: class {} }))

describe("enabling global hook commands after relocation", () => {
  let storage: typeof import("../storage")
  let file: string, old: string, intermediate: string
  const oldCommand = () => 'node "' + join(old, "hooks", "audit.js") + '" && echo finished'

  beforeEach(async () => {
    state.root = await realpath(await mkdtemp(join(tmpdir(), "new-hook-root-")))
    old = state.root + "-first"
    intermediate = state.root + "-second"
    state.moves = [old, intermediate].map(source => ({ source, target: state.root }))
    file = join(state.root, "hooks.json")
    vi.resetModules()
    storage = await import("../storage")
  })
  afterEach(async () => {
    vi.resetModules()
    await rm(state.root, { recursive: true, force: true })
  })

  it("leaves the disabled Claude-format command and other hooks untouched on rejected toggles", async () => {
    const raw = JSON.stringify({ PreToolUse: [{ matcher: "*", hooks: [
      { type: "command", enabled: false, command: oldCommand() },
      { type: "command", command: "echo allowed" }
    ] }] }, null, 2)
    await writeFile(file, raw)
    const [disabled, live] = storage.getHooks()
    expect(disabled.enabled).toBe(false)
    expect(live.enabled).toBe(true)
    expect(() => storage.setHookEnabled(disabled.id, true)).toThrow("以前的数据目录")
    expect(await readFile(file, "utf8")).toBe(raw)
    expect(storage.getEnabledHooks().map(hook => hook.command)).toEqual(["echo allowed"])
  })

  it("accepts edits while disabled, checks every retired root on save, then enables a repaired hook", async () => {
    const data = { event: "PreToolUse", command: oldCommand(), enabled: false } as const
    const id = storage.upsertHook(data)
    const intermediateCommand = 'node "' + join(intermediate, "hooks", "audit.js") + '"'
    storage.upsertHook({ ...data, id, command: intermediateCommand })
    const before = await readFile(file, "utf8")
    expect(() => storage.upsertHook({ id, event: data.event, command: intermediateCommand }))
      .toThrow("以前的数据目录")
    expect(() => storage.setHookEnabled(id, true)).toThrow("以前的数据目录")
    expect(await readFile(file, "utf8")).toBe(before)
    const repaired = 'node "' + join(state.root, "hooks", "audit.js") + '"'
    storage.upsertHook({ ...data, id, command: repaired })
    storage.setHookEnabled(id, true)
    expect(storage.getHooks()[0]).toMatchObject({ id, enabled: true, command: repaired })
  })

  it("accepts portable commands and external sibling paths, including a space in the directory name", () => {
    for (const command of [
      'node "./hooks/audit.js"',
      'node "' + join(old + "-external", "audit.js") + '"',
      'node "' + join(old + " external", "audit.js") + '"'
    ]) {
      const id = storage.upsertHook({ event: "Setup", command })
      expect(storage.getHooks().find(hook => hook.id === id)).toMatchObject({ enabled: true, command })
    }
  })
})
